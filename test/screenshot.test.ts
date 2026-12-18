import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import {
  latestScreenshot,
  removeScreenshots,
  screenshotContainerSpec,
  takeScreenshot,
  SCREENSHOT_WORKER,
  type ScreenshotRun,
} from '../src/deploy/screenshot.js';
import {
  SCREENSHOT_MARKER,
  MAX_SCREENSHOT_BYTES,
  isScreenshotUrl,
  parseScreenshotOutput,
} from '../src/deploy/screenshotProtocol.js';
import { paths } from '../src/paths.js';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'botsman-shot-'));
  process.env.BOTSMAN_HOME = home;
  fs.mkdirSync(paths.screenshotsDir(), { recursive: true });
});
afterEach(() => {
  delete process.env.BOTSMAN_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('latestScreenshot', () => {
  it('returns the newest shot for the slug', () => {
    fs.writeFileSync(path.join(paths.screenshotsDir(), 'todo-1000.png'), 'a');
    fs.writeFileSync(path.join(paths.screenshotsDir(), 'todo-2000.png'), 'b');
    expect(latestScreenshot('todo')).toBe(path.join(paths.screenshotsDir(), 'todo-2000.png'));
  });

  it('never lets "todo" pick up "todo-list" shots (exact pattern, not prefix)', () => {
    fs.writeFileSync(path.join(paths.screenshotsDir(), 'todo-list-9999.png'), 'x');
    expect(latestScreenshot('todo')).toBeNull();
    expect(latestScreenshot('todo-list')).toBe(path.join(paths.screenshotsDir(), 'todo-list-9999.png'));
  });

  it('removeScreenshots deletes only the slug\'s shots (delete must not leave stale share material)', () => {
    fs.writeFileSync(path.join(paths.screenshotsDir(), 'todo-1000.png'), 'a');
    fs.writeFileSync(path.join(paths.screenshotsDir(), 'todo-list-1000.png'), 'b');
    removeScreenshots('todo');
    expect(latestScreenshot('todo')).toBeNull();
    expect(latestScreenshot('todo-list')).not.toBeNull(); // untouched
  });

  it('returns null with no shots or no directory', () => {
    expect(latestScreenshot('nope')).toBeNull();
    fs.rmSync(paths.screenshotsDir(), { recursive: true, force: true });
    expect(latestScreenshot('todo')).toBeNull();
  });
});

// A minimal real PNG: signature + IHDR is enough for the signature check.
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('0000000d49484452000000010000000108060000001f15c489', 'hex'),
]);
const okLine = `${SCREENSHOT_MARKER}${PNG.toString('base64')}\n`;

describe('screenshot protocol', () => {
  it('accepts only http(s) urls', () => {
    expect(isScreenshotUrl('http://botsman-app-todo-abc:3000/')).toBe(true);
    expect(isScreenshotUrl('https://todo.example.com/')).toBe(true);
    expect(isScreenshotUrl('file:///data/config.json')).toBe(false);
    expect(isScreenshotUrl('javascript:alert(1)')).toBe(false);
    expect(isScreenshotUrl('not a url')).toBe(false);
  });

  it('extracts the PNG from the marker line, ignoring other stdout noise', () => {
    const png = parseScreenshotOutput(`some log line\n${okLine}trailing\n`);
    expect(png?.equals(PNG)).toBe(true);
  });

  it('rejects output without the marker, non-PNG payloads and malformed base64', () => {
    expect(parseScreenshotOutput('hello\n')).toBeNull();
    expect(parseScreenshotOutput(`${SCREENSHOT_MARKER}${Buffer.from('GIF89a....').toString('base64')}\n`)).toBeNull();
    expect(parseScreenshotOutput(`${SCREENSHOT_MARKER}%%%not-base64%%%\n`)).toBeNull();
    expect(parseScreenshotOutput(`${SCREENSHOT_MARKER}\n`)).toBeNull();
  });

  it('rejects a payload over the size cap before decoding it', () => {
    const huge = 'A'.repeat(Math.ceil(MAX_SCREENSHOT_BYTES / 3) * 4 + 4);
    expect(parseScreenshotOutput(`${SCREENSHOT_MARKER}${huge}\n`)).toBeNull();
  });
});

const RUN: ScreenshotRun = {
  image: 'botsman',
  network: 'botsman-svc-todo',
  url: 'http://botsman-app-todo-abc:3000/',
  slug: 'todo',
  labels: { 'botsman.job': 'todo' },
};

describe('screenshotContainerSpec — the container IS the sandbox', () => {
  const spec = screenshotContainerSpec('botsman-shot-todo-1', RUN);
  const hc = spec.HostConfig!;

  it('mounts nothing: no Docker socket, no Botsman state', () => {
    expect(hc.Binds ?? []).toEqual([]);
    expect((spec as { Volumes?: unknown }).Volumes).toBeUndefined();
    expect(JSON.stringify(spec)).not.toContain('docker.sock');
    expect(JSON.stringify(spec)).not.toContain('/data');
  });

  it('passes no secrets in env — only HOME', () => {
    expect(spec.Env).toEqual(['HOME=/tmp']);
  });

  it('runs unprivileged with every capability dropped and a read-only rootfs', () => {
    expect(spec.User).toBe('1000:1000');
    expect(hc.Privileged).toBe(false);
    expect(hc.CapDrop).toEqual(['ALL']);
    expect(hc.CapAdd).toBeUndefined();
    expect(hc.SecurityOpt).toContain('no-new-privileges:true');
    expect(hc.ReadonlyRootfs).toBe(true);
    expect(Object.keys(hc.Tmpfs ?? {})).toEqual(['/tmp']);
  });

  it('joins only the project network and is resource-capped', () => {
    expect(hc.NetworkMode).toBe('botsman-svc-todo');
    expect(hc.Memory).toBeGreaterThan(0);
    expect(hc.NanoCpus).toBeGreaterThan(0);
    expect(hc.PidsLimit).toBeGreaterThan(0);
  });

  it('runs the worker instead of the daemon entrypoint, labelled for cleanup', () => {
    expect(spec.Entrypoint).toEqual(['node']);
    expect(spec.Cmd).toEqual([SCREENSHOT_WORKER, RUN.url]);
    expect(spec.Labels).toEqual({ 'botsman.job': 'todo' });
  });
});

/** Fake Dockerode: the "container" emits `stdout` and exits with `exitCode`. */
function fakeDocker(o: { stdout?: string; exitCode?: number; hang?: boolean; createThrows?: boolean }) {
  const calls = { created: [] as unknown[], killed: 0, removed: 0 };
  const stream = new PassThrough();
  // Created up-front: start() may "exit" the container before wait() is called.
  let resolveWait: (v: { StatusCode: number }) => void = () => {};
  const exited = new Promise<{ StatusCode: number }>((r) => { resolveWait = r; });
  const container = {
    attach: async () => stream,
    start: async () => {
      if (o.stdout) stream.write(o.stdout);
      if (!o.hang) {
        stream.end();
        resolveWait({ StatusCode: o.exitCode ?? 0 });
      }
    },
    wait: () => exited,
    kill: async () => {
      calls.killed++;
      stream.end();
      resolveWait({ StatusCode: 137 });
    },
    remove: async () => { calls.removed++; },
  };
  const docker = {
    createContainer: async (spec: unknown) => {
      if (o.createThrows) throw new Error('no such image: botsman');
      calls.created.push(spec);
      return container;
    },
    // Raw passthrough instead of Docker's multiplexed framing.
    modem: { demuxStream: (s: PassThrough, out: PassThrough) => s.on('data', (c) => out.write(c)) },
  };
  return { docker: docker as never, calls };
}

describe('takeScreenshot (isolated container)', () => {
  it('stores the PNG the worker produced and removes the container', async () => {
    const { docker, calls } = fakeDocker({ stdout: okLine });
    const file = await takeScreenshot(docker, RUN);
    expect(file).not.toBeNull();
    expect(fs.readFileSync(file!).equals(PNG)).toBe(true);
    expect(latestScreenshot('todo')).toBe(file);
    expect(calls.created).toHaveLength(1);
    expect(calls.removed).toBe(1);
  });

  it('returns null (deploy unaffected) when the worker fails, and still cleans up', async () => {
    const { docker, calls } = fakeDocker({ stdout: okLine, exitCode: 1 });
    expect(await takeScreenshot(docker, RUN)).toBeNull();
    expect(latestScreenshot('todo')).toBeNull();
    expect(calls.removed).toBe(1);
  });

  it('never stores a payload that is not a PNG', async () => {
    const { docker } = fakeDocker({ stdout: `${SCREENSHOT_MARKER}${Buffer.from('<script>').toString('base64')}\n` });
    expect(await takeScreenshot(docker, RUN)).toBeNull();
    expect(latestScreenshot('todo')).toBeNull();
  });

  it('kills a hung worker at the deadline', async () => {
    const { docker, calls } = fakeDocker({ hang: true });
    expect(await takeScreenshot(docker, { ...RUN, timeoutMs: 20 })).toBeNull();
    expect(calls.killed).toBe(1);
    expect(calls.removed).toBe(1);
  });

  it('returns null when the container cannot be created (e.g. image missing)', async () => {
    const { docker } = fakeDocker({ createThrows: true });
    expect(await takeScreenshot(docker, RUN)).toBeNull();
  });

  it('refuses non-http(s) urls without starting anything', async () => {
    const { docker, calls } = fakeDocker({ stdout: okLine });
    expect(await takeScreenshot(docker, { ...RUN, url: 'file:///data/config.json' })).toBeNull();
    expect(calls.created).toHaveLength(0);
  });
});
