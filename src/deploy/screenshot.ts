import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type Dockerode from 'dockerode';
import { paths } from '../paths.js';
import { logger } from '../logger.js';
import {
  MAX_SCREENSHOT_BYTES,
  SCREENSHOT_MARKER,
  isScreenshotUrl,
  parseScreenshotOutput,
} from './screenshotProtocol.js';

/**
 * Newest stored screenshot for a project, or null. Exact-match on the
 * `<slug>-<ms>.png` pattern — a bare prefix test would let "todo" pick up
 * "todo-list" shots. Millisecond stamps are fixed-width for centuries, so
 * lexicographic max = newest (single pass, no sort — the dir accumulates).
 */
export function latestScreenshot(slug: string): string | null {
  const re = new RegExp(`^${slug}-\\d+\\.png$`);
  try {
    let newest: string | null = null;
    for (const n of fs.readdirSync(paths.screenshotsDir())) {
      if (re.test(n) && (!newest || n > newest)) newest = n;
    }
    return newest ? path.join(paths.screenshotsDir(), newest) : null;
  } catch {
    return null;
  }
}

/** Remove all of a project's screenshots — called on delete, so a future
 *  project reusing the slug can never share the dead project's screenshot. */
export function removeScreenshots(slug: string): void {
  const re = new RegExp(`^${slug}-\\d+\\.png$`);
  try {
    for (const n of fs.readdirSync(paths.screenshotsDir())) {
      if (re.test(n)) fs.rmSync(path.join(paths.screenshotsDir(), n), { force: true });
    }
  } catch { /* nothing to clean */ }
}

/** Where the image keeps the compiled worker (Dockerfile: WORKDIR /opt/botsman, tsc → dist). */
export const SCREENSHOT_WORKER = '/opt/botsman/dist/deploy/screenshotWorker.js';

export interface ScreenshotRun {
  /** Image holding Node, Playwright's Chromium and the compiled worker (the botsman image). */
  image: string;
  /** The project's private network — the only place the service is reachable. */
  network: string;
  url: string;
  slug: string;
  /** Labels for cleanup (project delete + startup sweep find the container by them). */
  labels: Record<string, string>;
  timeoutMs?: number;
}

/**
 * Container spec for one screenshot. Chromium renders untrusted page code with
 * --no-sandbox, so THIS spec is the sandbox, and every line of it is load-bearing:
 *  - no Binds: no Docker socket, no ~/.botsman (config.json, SQLite, repos, tokens);
 *  - Env carries nothing secret — only HOME; image-level ENV is not secret, and the
 *    daemon's compose-level env (PG password etc.) is NOT inherited by new containers;
 *  - unprivileged uid, all capabilities dropped, no-new-privileges, read-only rootfs
 *    with a size-capped tmpfs for Chromium's scratch;
 *  - only the project's own network (never `botsman`, never another project's);
 *  - RAM/CPU/PID caps so a hostile page can't starve the host.
 * Exported so tests pin these properties down.
 */
export function screenshotContainerSpec(name: string, run: ScreenshotRun): Dockerode.ContainerCreateOptions {
  return {
    name,
    Image: run.image,
    // The image's entrypoint is the daemon — run the worker instead.
    Entrypoint: ['node'],
    Cmd: [SCREENSHOT_WORKER, run.url],
    WorkingDir: '/tmp',
    User: '1000:1000',
    Env: ['HOME=/tmp'],
    Labels: run.labels,
    HostConfig: {
      NetworkMode: run.network,
      Binds: [],
      ReadonlyRootfs: true,
      Tmpfs: { '/tmp': 'rw,nosuid,nodev,size=512m' },
      Memory: 1024 * 1024 * 1024,
      NanoCpus: 1_000_000_000,
      PidsLimit: 512,
      SecurityOpt: ['no-new-privileges:true'],
      CapDrop: ['ALL'],
      Privileged: false,
    },
  };
}

/**
 * AC-B3 screenshot, taken in a throwaway hardened container (see
 * screenshotContainerSpec / screenshotWorker.ts) — the daemon itself never
 * launches a browser: it holds the Docker socket (= root on the host) and every
 * secret, so a renderer exploit there would own the server. Failure to
 * screenshot never fails a deploy: returns null and logs why.
 */
export async function takeScreenshot(docker: Dockerode, run: ScreenshotRun): Promise<string | null> {
  if (!isScreenshotUrl(run.url)) {
    logger.warn('screenshot skipped: not an http(s) url', { url: run.url });
    return null;
  }
  const timeoutMs = run.timeoutMs ?? 60_000;
  const name = `botsman-shot-${run.slug}-${Date.now()}`;
  let container: Dockerode.Container | null = null;
  try {
    container = await docker.createContainer(screenshotContainerSpec(name, run));

    // Collect output with hard caps: the worker shares a process tree with the
    // page, so its output volume is attacker-influenced.
    const maxStdout = Math.ceil(MAX_SCREENSHOT_BYTES / 3) * 4 + SCREENSHOT_MARKER.length + 1024;
    let stdout = '';
    let stderr = '';
    const outPT = new PassThrough().on('data', (c: Buffer) => {
      if (stdout.length < maxStdout) stdout += c.toString('utf8');
    });
    const errPT = new PassThrough().on('data', (c: Buffer) => {
      stderr = (stderr + c.toString('utf8')).slice(-2000);
    });
    const stream = await container.attach({ stream: true, stdout: true, stderr: true });
    docker.modem.demuxStream(stream, outPT, errPT);
    const streamEnded = new Promise<void>((resolve) => {
      stream.on('end', resolve);
      stream.on('close', resolve);
      stream.on('error', () => resolve());
    });

    await container.start();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void container!.kill().catch(() => {});
    }, timeoutMs);
    let status: { StatusCode?: number };
    try {
      status = await container.wait();
    } finally {
      clearTimeout(timer);
    }
    // wait() can resolve a beat before the last attached chunk is delivered.
    await Promise.race([streamEnded, new Promise((r) => setTimeout(r, 2_000))]);

    if (timedOut) {
      logger.warn('screenshot timed out', { url: run.url, timeoutMs });
      return null;
    }
    if (status.StatusCode !== 0) {
      logger.warn('screenshot failed', { url: run.url, exitCode: status.StatusCode, stderr: stderr.trim() });
      return null;
    }
    const png = parseScreenshotOutput(stdout);
    if (!png) {
      logger.warn('screenshot failed: worker output is not a valid PNG', { url: run.url });
      return null;
    }
    fs.mkdirSync(paths.screenshotsDir(), { recursive: true });
    const file = path.join(paths.screenshotsDir(), `${run.slug}-${Date.now()}.png`);
    fs.writeFileSync(file, png);
    return file;
  } catch (e) {
    logger.warn('screenshot failed', { url: run.url, error: (e as Error).message });
    return null;
  } finally {
    if (container) await container.remove({ force: true }).catch(() => {});
  }
}
