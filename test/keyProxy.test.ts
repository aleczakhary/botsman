import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import type { AddressInfo } from 'node:net';
import {
  PLACEHOLDER_API_KEY,
  PLACEHOLDER_OAUTH_TOKEN,
  PROXY_READY_LINE,
  agentAuthEnv,
  isAllowedProxyPath,
  upstreamHeaders,
} from '../src/agent/keyProxyCore.js';
import { keyProxyContainerSpec, keyProxyNames, KEY_PROXY_SCRIPT } from '../src/agent/keyProxySidecar.js';
import { ClaudeCodeAgent, AGENT_LABEL } from '../src/agent/ClaudeCodeAgent.js';
import { scanForSecrets } from '../src/deploy/secretScan.js';

const REAL_OAUTH = 'sk-ant-oat01-REALREALREALREALREALREALREALREAL';
const REAL_KEY = 'sk-ant-api03-REALREALREALREALREALREALREALREAL';

describe('keyProxyCore', () => {
  it('forwards only the Messages API', () => {
    expect(isAllowedProxyPath('/v1/messages')).toBe(true);
    expect(isAllowedProxyPath('/v1/messages?beta=true')).toBe(true);
    expect(isAllowedProxyPath('/v1/messages/count_tokens?beta=true')).toBe(true);
    for (const p of ['/v1/models', '/v1/files', '/api/oauth/profile', '/v1/messages/batches', '/', '/v1/messages/../files', '//evil.example/v1/messages', 'http://evil.example/v1/messages']) {
      expect(isAllowedProxyPath(p)).toBe(false);
    }
  });

  it('drops every credential the agent sent and injects the real one (oauth → Bearer)', () => {
    const h = upstreamHeaders(
      {
        authorization: `Bearer ${PLACEHOLDER_OAUTH_TOKEN}`,
        'x-api-key': 'attacker-supplied',
        'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20',
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
        connection: 'keep-alive',
        'transfer-encoding': 'chunked',
        host: 'botsman-keyproxy-x:8080',
      },
      'oauth', REAL_OAUTH, 'api.anthropic.com',
    );
    expect(h.authorization).toBe(`Bearer ${REAL_OAUTH}`);
    expect(h['x-api-key']).toBeUndefined();
    expect(h.host).toBe('api.anthropic.com');
    expect(h['anthropic-beta']).toBe('claude-code-20250219,oauth-2025-04-20'); // passed through untouched
    expect(h['anthropic-version']).toBe('2023-06-01');
    expect(h.connection).toBeUndefined();
    expect(h['transfer-encoding']).toBeUndefined();
  });

  it('API-key mode sends x-api-key and no Authorization', () => {
    const h = upstreamHeaders({ 'x-api-key': PLACEHOLDER_API_KEY, authorization: 'Bearer junk' }, 'apikey', REAL_KEY, 'api.anthropic.com');
    expect(h['x-api-key']).toBe(REAL_KEY);
    expect(h.authorization).toBeUndefined();
  });

  it('agent env carries a placeholder of the same kind and the proxy URL — never a real secret', () => {
    expect(agentAuthEnv('oauth', 'http://p:8080')).toEqual([
      'ANTHROPIC_BASE_URL=http://p:8080',
      `CLAUDE_CODE_OAUTH_TOKEN=${PLACEHOLDER_OAUTH_TOKEN}`,
    ]);
    expect(agentAuthEnv('apikey', 'http://p:8080')).toEqual([
      'ANTHROPIC_BASE_URL=http://p:8080',
      `ANTHROPIC_API_KEY=${PLACEHOLDER_API_KEY}`,
    ]);
  });

  it('placeholders are not flagged by the deploy secret scan (an agent echoing its env must not block deploys)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'botsman-ph-'));
    try {
      fs.writeFileSync(path.join(dir, 'env.txt'), `${PLACEHOLDER_OAUTH_TOKEN}\n${PLACEHOLDER_API_KEY}\n`);
      expect(scanForSecrets(dir)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('keyProxyContainerSpec', () => {
  const run = { image: 'botsman', runId: 'todo-abc', kind: 'oauth' as const, secret: REAL_OAUTH, labels: { [AGENT_LABEL]: 'todo' } };
  const spec = keyProxyContainerSpec(run);
  const hc = spec.HostConfig!;

  it('holds the secret in its own env, on the per-run network only', () => {
    expect(spec.Env).toContain(`BOTSMAN_PROXY_SECRET=${REAL_OAUTH}`);
    expect(spec.Env).toContain('BOTSMAN_PROXY_KIND=oauth');
    expect(hc.NetworkMode).toBe(keyProxyNames('todo-abc').network);
    expect(spec.Cmd).toEqual([KEY_PROXY_SCRIPT]);
    expect(spec.Labels).toEqual({ [AGENT_LABEL]: 'todo' });
  });

  it('is locked down: no mounts, no ports, unprivileged, no capabilities, read-only', () => {
    expect(hc.Binds ?? []).toEqual([]);
    expect(hc.PortBindings).toBeUndefined();
    expect(spec.User).toBe('1000:1000');
    expect(hc.CapDrop).toEqual(['ALL']);
    expect(hc.Privileged).toBe(false);
    expect(hc.ReadonlyRootfs).toBe(true);
    expect(hc.SecurityOpt).toContain('no-new-privileges:true');
  });

  it('has no upstream override unless a test asks for one', () => {
    expect(spec.Env!.some((e) => e.startsWith('BOTSMAN_PROXY_UPSTREAM='))).toBe(false);
  });
});

// --- the real proxy process against a mock Anthropic ---------------------------

interface Seen { url: string; auth?: string; xApiKey?: string; beta?: string; body: string }

describe('keyProxy process (real HTTP)', () => {
  let upstream: http.Server;
  let proxy: ChildProcess;
  let proxyPort: number;
  const seen: Seen[] = [];

  beforeAll(async () => {
    upstream = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push({
          url: req.url!, body,
          auth: req.headers.authorization, xApiKey: req.headers['x-api-key'] as string | undefined,
          beta: req.headers['anthropic-beta'] as string | undefined,
        });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
        setTimeout(() => res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n'), 20);
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const upPort = (upstream.address() as AddressInfo).port;

    proxyPort = 20000 + Math.floor(Math.random() * 20000);
    proxy = spawn(process.execPath, ['--import', 'tsx', 'src/agent/keyProxy.ts'], {
      env: {
        PATH: process.env.PATH,
        BOTSMAN_PROXY_KIND: 'oauth',
        BOTSMAN_PROXY_SECRET: REAL_OAUTH,
        BOTSMAN_PROXY_UPSTREAM: `http://127.0.0.1:${upPort}`,
        BOTSMAN_PROXY_PORT: String(proxyPort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('proxy did not start')), 15_000);
      proxy.stdout!.on('data', (d) => {
        if (String(d).includes(PROXY_READY_LINE)) { clearTimeout(t); resolve(); }
      });
      proxy.on('exit', (c) => reject(new Error(`proxy exited ${c}`)));
    });
  }, 30_000);

  afterAll(() => {
    proxy?.kill('SIGKILL');
    upstream?.close();
  });

  function post(p: string, headers: Record<string, string>, body: string): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxyPort, path: p, method: 'POST', headers }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode!, text }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  it('swaps the placeholder for the real token and streams the response back', async () => {
    const r = await post('/v1/messages?beta=true', {
      authorization: `Bearer ${PLACEHOLDER_OAUTH_TOKEN}`,
      'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20',
      'content-type': 'application/json',
    }, '{"stream":true,"messages":[]}');
    expect(r.status).toBe(200);
    expect(r.text).toContain('message_start');
    expect(r.text).toContain('message_stop'); // full SSE stream relayed
    const last = seen.at(-1)!;
    expect(last.url).toBe('/v1/messages?beta=true');
    expect(last.auth).toBe(`Bearer ${REAL_OAUTH}`);
    expect(last.xApiKey).toBeUndefined();
    expect(last.beta).toBe('claude-code-20250219,oauth-2025-04-20');
    expect(last.body).toBe('{"stream":true,"messages":[]}');
  });

  it('refuses any other endpoint without contacting upstream', async () => {
    const before = seen.length;
    const r = await post('/v1/files', { authorization: 'Bearer x' }, '{}');
    expect(r.status).toBe(403);
    expect(r.text).not.toContain(REAL_OAUTH);
    expect(seen.length).toBe(before);
  });
});

// --- ClaudeCodeAgent wiring (fake Docker) -------------------------------------

function fakeDocker(o: { proxyFails?: boolean } = {}) {
  const log: string[] = [];
  const specs: Record<string, { Env?: string[]; HostConfig?: { NetworkMode?: string } }> = {};
  const docker = {
    createNetwork: async (n: { Name: string }) => { log.push(`net+ ${n.Name}`); },
    getNetwork: (name: string) => ({ remove: async () => { log.push(`net- ${name}`); } }),
    createContainer: async (spec: { name?: string; Entrypoint?: string[]; Env?: string[]; HostConfig?: { NetworkMode?: string } }) => {
      const isProxy = spec.Entrypoint?.[0] === 'node';
      const id = isProxy ? 'proxy' : 'agent';
      specs[id] = spec;
      log.push(`create ${id}`);
      const out = new PassThrough();
      let exit: (v: { StatusCode: number }) => void = () => {};
      const exited = new Promise<{ StatusCode: number }>((r) => { exit = r; });
      return {
        attach: async () => out,
        start: async () => {
          if (isProxy) {
            if (!o.proxyFails) out.write(`${PROXY_READY_LINE}\n`);
          } else {
            out.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', num_turns: 1 }));
            out.end();
            exit({ StatusCode: 0 });
          }
        },
        inspect: async () => ({ State: { Running: !o.proxyFails, ExitCode: o.proxyFails ? 2 : 0 } }),
        wait: () => exited,
        kill: async () => {},
        remove: async () => { log.push(`rm ${id}`); },
      };
    },
    modem: { demuxStream: (s: PassThrough, out: PassThrough) => s.on('data', (c) => out.write(c)) },
  };
  return { docker: docker as never, log, specs };
}

function agentFor(docker: never, cred: { oauthToken?: string; apiKey?: string }) {
  return new ClaudeCodeAgent({
    docker, ...cred, image: 'botsman', hostProjectsDir: '/host/projects',
    port: 3000, dbEnv: {}, timeoutMs: 5_000,
  });
}

describe('ClaudeCodeAgent + credential proxy', () => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'botsman-agentproj-'));

  it('the agent container gets only a placeholder + proxy URL, on the per-run network', async () => {
    const { docker, specs, log } = fakeDocker();
    const res = await agentFor(docker, { oauthToken: REAL_OAUTH }).run({ projectDir, instruction: 'hi', mode: 'ask' });
    expect(res.ok).toBe(true);
    const agentEnv = specs.agent.Env!.join('\n');
    expect(agentEnv).not.toContain(REAL_OAUTH);
    expect(agentEnv).toContain(`CLAUDE_CODE_OAUTH_TOKEN=${PLACEHOLDER_OAUTH_TOKEN}`);
    expect(agentEnv).toMatch(/ANTHROPIC_BASE_URL=http:\/\/botsman-keyproxy-.+:8080/);
    expect(specs.proxy.Env).toContain(`BOTSMAN_PROXY_SECRET=${REAL_OAUTH}`);
    expect(specs.agent.HostConfig!.NetworkMode).toBe(specs.proxy.HostConfig!.NetworkMode);
    expect(specs.agent.HostConfig!.NetworkMode).toMatch(/^botsman-agent-/);
    // Cleanup order: agent, then proxy, then the network.
    const tail = log.slice(-3).map((l) => l.split(' ')[0] + ' ' + l.split(' ')[1].replace(/botsman-agent-.*/, 'net'));
    expect(tail).toEqual(['rm agent', 'rm proxy', 'net- net']);
  });

  it('API-key mode: same isolation, API-key-shaped placeholder', async () => {
    const { docker, specs } = fakeDocker();
    await agentFor(docker, { apiKey: REAL_KEY }).run({ projectDir, instruction: 'hi', mode: 'ask' });
    expect(specs.agent.Env!.join('\n')).not.toContain(REAL_KEY);
    expect(specs.agent.Env).toContain(`ANTHROPIC_API_KEY=${PLACEHOLDER_API_KEY}`);
    expect(specs.proxy.Env).toContain('BOTSMAN_PROXY_KIND=apikey');
  });

  it('if the proxy fails to start, the run fails and the agent is never created with the key', async () => {
    const { docker, specs, log } = fakeDocker({ proxyFails: true });
    const res = await agentFor(docker, { oauthToken: REAL_OAUTH }).run({ projectDir, instruction: 'hi', mode: 'ask' });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('credential proxy');
    expect(specs.agent).toBeUndefined();
    expect(log.some((l) => l.startsWith('net- '))).toBe(true); // network cleaned up
  });
});
