/**
 * Daemon side of the credential proxy: per agent run, a private network with
 * exactly two members — the agent and a keyProxy container that holds the real
 * Anthropic credential. See keyProxy.ts for why.
 */
import { PassThrough } from 'node:stream';
import type Dockerode from 'dockerode';
import { PROXY_READY_LINE, type ProxyKind } from './keyProxyCore.js';

export const KEY_PROXY_PORT = 8080;
/** Where the image keeps the compiled proxy (Dockerfile: WORKDIR /opt/botsman, tsc → dist). */
export const KEY_PROXY_SCRIPT = '/opt/botsman/dist/agent/keyProxy.js';

export interface KeyProxyRun {
  image: string;
  /** Unique per run — names the network and the proxy container. */
  runId: string;
  kind: ProxyKind;
  secret: string;
  /** Labels on the network and the container (startup sweep finds leftovers by them). */
  labels: Record<string, string>;
  /** Override for tests only (a mock Anthropic); production is api.anthropic.com. */
  upstream?: string;
  readyTimeoutMs?: number;
}

export interface KeyProxyHandle {
  /** Network the agent container must join (it is the agent's only network). */
  network: string;
  /** Base URL the agent's Claude Code uses (ANTHROPIC_BASE_URL). */
  proxyUrl: string;
  /** Removes the proxy container and the network. Never throws. */
  cleanup(): Promise<void>;
}

export function keyProxyNames(runId: string): { network: string; container: string } {
  return { network: `botsman-agent-${runId}`, container: `botsman-keyproxy-${runId}` };
}

/**
 * The proxy container: the credential lives in its env (visible only to Docker
 * socket holders — i.e. the daemon, which has it anyway). Otherwise as locked
 * down as the screenshot container: no mounts, uid 1000, no capabilities,
 * read-only rootfs, small RAM/PID caps, no published ports.
 */
export function keyProxyContainerSpec(run: KeyProxyRun): Dockerode.ContainerCreateOptions {
  const { network, container } = keyProxyNames(run.runId);
  return {
    name: container,
    Image: run.image,
    Entrypoint: ['node'],
    Cmd: [KEY_PROXY_SCRIPT],
    WorkingDir: '/tmp',
    User: '1000:1000',
    Env: [
      `BOTSMAN_PROXY_KIND=${run.kind}`,
      `BOTSMAN_PROXY_SECRET=${run.secret}`,
      `BOTSMAN_PROXY_PORT=${KEY_PROXY_PORT}`,
      ...(run.upstream ? [`BOTSMAN_PROXY_UPSTREAM=${run.upstream}`] : []),
    ],
    Labels: run.labels,
    HostConfig: {
      NetworkMode: network,
      Binds: [],
      ReadonlyRootfs: true,
      Memory: 256 * 1024 * 1024,
      NanoCpus: 500_000_000,
      PidsLimit: 64,
      SecurityOpt: ['no-new-privileges:true'],
      CapDrop: ['ALL'],
      Privileged: false,
    },
  };
}

/**
 * Create the per-run network and proxy, and wait until the proxy listens.
 * Throws (after cleaning up) if it doesn't come up — the caller must then FAIL
 * the run, never fall back to handing the agent the real credential.
 */
export async function startKeyProxy(docker: Dockerode, run: KeyProxyRun): Promise<KeyProxyHandle> {
  const { network, container: name } = keyProxyNames(run.runId);
  let container: Dockerode.Container | null = null;
  const cleanup = async (): Promise<void> => {
    if (container) await container.remove({ force: true }).catch(() => {});
    await docker.getNetwork(network).remove().catch(() => {});
  };
  try {
    // Not Internal: the agent needs the internet (npm install), and the proxy
    // needs api.anthropic.com. What matters is who ELSE is on it: nobody.
    await docker.createNetwork({ Name: network, Driver: 'bridge', Internal: false, Labels: run.labels });
    container = await docker.createContainer(keyProxyContainerSpec(run));

    let out = '';
    let err = '';
    const outPT = new PassThrough().on('data', (c: Buffer) => { out = (out + c.toString('utf8')).slice(-4000); });
    const errPT = new PassThrough().on('data', (c: Buffer) => { err = (err + c.toString('utf8')).slice(-2000); });
    const stream = await container.attach({ stream: true, stdout: true, stderr: true });
    docker.modem.demuxStream(stream, outPT, errPT);
    await container.start();

    const timeoutMs = run.readyTimeoutMs ?? 15_000;
    const started = Date.now();
    while (!out.includes(PROXY_READY_LINE)) {
      if (Date.now() - started > timeoutMs) {
        throw new Error(`credential proxy did not start within ${Math.round(timeoutMs / 1000)}s${err ? `: ${err.trim()}` : ''}`);
      }
      const state = await container.inspect().catch(() => null);
      if (state && !state.State.Running && !out.includes(PROXY_READY_LINE)) {
        throw new Error(`credential proxy exited (code ${state.State.ExitCode})${err ? `: ${err.trim()}` : ''}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return { network, proxyUrl: `http://${name}:${KEY_PROXY_PORT}`, cleanup };
  } catch (e) {
    await cleanup();
    throw e;
  }
}
