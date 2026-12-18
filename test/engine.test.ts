import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DockerDeployEngine, serviceEnvVars, redactSecrets } from '../src/deploy/engine.js';
import { paths } from '../src/paths.js';
import type { ProjectMeta } from '../src/types.js';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'botsman-eng-'));
  process.env.BOTSMAN_HOME = home;
});
afterEach(() => {
  delete process.env.BOTSMAN_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

function project(slug: string): ProjectMeta {
  return {
    slug, name: slug, description: '', status: 'building',
    domain: `${slug}.apps.test`, internalPort: 3000,
    currentCommit: null, currentImage: null, prevCommit: null, prevImage: null,
    dbName: 'app', dbUser: 'u', dbPassword: 'p', createdAt: '', updatedAt: '',
  };
}

describe('DockerDeployEngine build guard', () => {
  it('fails with a clear message — not a cryptic docker COPY error — when there is no Dockerfile or package.json', async () => {
    // docker/caddy are never touched: the guard throws before the build starts.
    const engine = new DockerDeployEngine({} as never, {} as never, 'apps.test');
    const slug = 'empty-proj';
    fs.mkdirSync(paths.projectDir(slug), { recursive: true });
    // Only a seeded file, nothing buildable — the incident's failing tree.
    fs.writeFileSync(path.join(paths.projectDir(slug), 'CLAUDE.md'), '# memory');

    const res = await engine.deploy(project(slug), 'deadbeefcafe1234', () => {});
    expect(res.ok).toBe(false);
    expect(res.error).toContain('no application source');
  });
});

describe('DockerDeployEngine.changeDomain', () => {
  it('reports live=false and never touches the proxy when nothing is running', async () => {
    let upserts = 0;
    const docker = { listContainers: async () => [] } as never;
    const caddy = { upsertRoute: async () => { upserts++; } } as never;
    const engine = new DockerDeployEngine(docker, caddy, 'apps.test');

    const res = await engine.changeDomain(project('todo'), 'shop.apps.test');
    expect(res).toEqual({ ok: true, live: false });
    expect(upserts).toBe(0); // no container → no route switch
  });

  it('re-points the live route to the running container on the new host', async () => {
    const calls: Array<{ slug: string; host: string; upstream: string }> = [];
    const docker = {
      listContainers: async () => [{ Names: ['/botsman-app-todo-abc'], Id: 'abc' }],
    } as never;
    const caddy = {
      upsertRoute: async (slug: string, host: string, upstream: string) => { calls.push({ slug, host, upstream }); },
    } as never;
    const engine = new DockerDeployEngine(docker, caddy, 'apps.test');

    // Tiny smoke window: the test host won't answer, so we get a publicWarning
    // fast instead of waiting the production 45s.
    const res = await engine.changeDomain(project('todo'), 'shop.apps.test', { timeoutMs: 30, intervalMs: 10 });
    expect(res.ok).toBe(true);
    expect(res.live).toBe(true);
    expect(res.publicWarning).toBeTruthy(); // unreachable test host
    expect(calls).toEqual([{ slug: 'todo', host: 'shop.apps.test', upstream: 'botsman-app-todo-abc:3000' }]);
  });
});

describe('serviceEnvVars (/env injection)', () => {
  const db = { dbName: 'app_x', dbUser: 'u_x', dbPassword: 'pw' };
  it('merges owner vars but platform vars always win', () => {
    const env = serviceEnvVars(db, { STRIPE_KEY: 'sk', PORT: '9999', PGPASSWORD: 'evil' });
    expect(env.STRIPE_KEY).toBe('sk');
    expect(env.PORT).toBe('3000');       // reserved: platform wins
    expect(env.PGPASSWORD).toBe('pw');   // reserved: platform wins
    expect(env.NODE_ENV).toBe('production');
    expect(env.DATABASE_URL).toContain('app_x');
  });
  it('no owner vars → the classic platform set', () => {
    const env = serviceEnvVars(db);
    expect(Object.keys(env).sort()).toEqual(
      ['DATABASE_URL', 'NODE_ENV', 'PGDATABASE', 'PGHOST', 'PGPASSWORD', 'PGPORT', 'PGUSER', 'PORT'],
    );
  });
});

describe('redactSecrets (env values must never leak via logs)', () => {
  it('replaces every occurrence of each value with [NAME]', () => {
    const out = redactSecrets(
      'connecting with sk_live_12345... retry sk_live_12345\npg pass=hunter22',
      { STRIPE_KEY: 'sk_live_12345', PGPASSWORD: 'hunter22' },
    );
    expect(out).not.toContain('sk_live_12345');
    expect(out).not.toContain('hunter22');
    expect(out).toContain('[STRIPE_KEY]');
    expect(out).toContain('[PGPASSWORD]');
  });
  it('skips trivial values that would shred the text', () => {
    expect(redactSecrets('status 1 ok', { FLAG: '1' })).toBe('status 1 ok');
  });
});

describe('swap failure surfaces the crashed container logs (recreate / rollback)', () => {
  // A fake docker whose freshly-created container "crashes" — logs() returns a
  // boot trace, and the smoke-check can't reach it (tiny timeout). Records the
  // order of logs() vs remove() to prove logs are read BEFORE teardown.
  function crashingDocker(crashLog: string) {
    const events: string[] = [];
    const docker = {
      listContainers: async () => [],
      createContainer: async () => ({ start: async () => { events.push('start'); } }),
      getContainer: (name: string) => ({
        logs: async () => { events.push('logs'); return Buffer.from(crashLog); },
        stop: async () => {},
        remove: async () => { events.push(`remove:${name}`); },
      }),
    } as never;
    return { docker, events };
  }
  const caddy = { upsertRoute: async () => { throw new Error('route must NOT be touched on a failed swap'); } } as never;

  it('recreate: turns an opaque "fetch failed" into the crash trace, with secrets redacted', async () => {
    const secret = 'sup3r-s3cret-value';
    const { docker, events } = crashingDocker(
      `Error: auth gate init failed while deriving the cookie secret from ${secret}\n    at boot (app.js:12)`,
    );
    const engine = new DockerDeployEngine(docker, caddy, 'apps.test', undefined, () => ({ AUTH_PASSWORD: secret }));
    const proj = { ...project('troupe-os'), currentImage: 'botsman/troupe-os:img', currentCommit: 'deadbeefcafe' };

    // Tiny smoke window: the fake container is unreachable, so we fail fast.
    const res = await engine.recreate(proj, () => {}, { timeoutMs: 30, intervalMs: 10 });

    expect(res.ok).toBe(false);
    expect(res.error).toContain('Recreate failed the smoke-check');
    expect(res.error).toContain('Last container logs:');
    expect(res.error).toContain('auth gate init failed'); // the actual crash reason is surfaced
    expect(res.error).not.toContain(secret); // ...but the secret value is redacted
    expect(res.error).toContain('[AUTH_PASSWORD]');
    // Evidence read BEFORE the crashed container is torn down (the whole fix).
    expect(events.some((e) => e.startsWith('remove:'))).toBe(true);
    expect(events.indexOf('logs')).toBeLessThan(events.findIndex((e) => e.startsWith('remove:')));
  });

  it('recreate: no "Last container logs:" line when the crashed container had no output', async () => {
    const { docker } = crashingDocker('');
    const engine = new DockerDeployEngine(docker, caddy, 'apps.test', undefined, () => ({}));
    const proj = { ...project('troupe-os'), currentImage: 'botsman/troupe-os:img', currentCommit: 'deadbeefcafe' };
    const res = await engine.recreate(proj, () => {}, { timeoutMs: 30, intervalMs: 10 });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('Recreate failed the smoke-check');
    expect(res.error).not.toContain('Last container logs:');
  });
});
