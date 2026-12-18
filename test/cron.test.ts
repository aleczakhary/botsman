import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseCronInterval, parseCronPkg, readCronConfig, humanizeInterval, isDue, CronRunner,
  CRON_LAST_PREFIX, CRON_ALERTED_PREFIX, CRON_MIN_INTERVAL_MS, CRON_MAX_INTERVAL_MS,
  type CronDeps,
} from '../src/cron.js';
import type { JobResult } from '../src/deploy/engine.js';

describe('parseCronInterval', () => {
  it('parses m/h/d and bare minutes', () => {
    expect(parseCronInterval('30m')).toBe(30 * 60_000);
    expect(parseCronInterval('2h')).toBe(2 * 3_600_000);
    expect(parseCronInterval('1d')).toBe(86_400_000);
    expect(parseCronInterval('45')).toBe(45 * 60_000);
    expect(parseCronInterval(15)).toBe(15 * 60_000); // plain number = minutes
  });
  it('clamps to [1m, 7d]', () => {
    expect(parseCronInterval('0m')).toBeNull(); // zero is "no", not "1m"
    expect(parseCronInterval('30d')).toBe(CRON_MAX_INTERVAL_MS);
    expect(parseCronInterval(0.1)).toBe(CRON_MIN_INTERVAL_MS);
    expect(parseCronInterval(0)).toBeNull();   // numeric zero disables, like '0m'
    expect(parseCronInterval(-5)).toBeNull();
  });
  it('rejects garbage', () => {
    expect(parseCronInterval('hourly')).toBeNull();
    expect(parseCronInterval('*/5 * * * *')).toBeNull(); // crontab syntax unsupported
    expect(parseCronInterval(undefined)).toBeNull();
    expect(parseCronInterval({})).toBeNull();
  });
});

describe('readCronConfig', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'botsman-cron-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const write = (pkg: unknown) => fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));

  it('requires BOTH scripts.cron and botsman.cron', () => {
    write({ scripts: { cron: 'node job.js' }, botsman: { cron: '30m' } });
    expect(readCronConfig(dir)).toEqual({ intervalMs: 30 * 60_000 });
    write({ scripts: { cron: 'node job.js' } });
    expect(readCronConfig(dir)).toBeNull(); // no interval
    write({ botsman: { cron: '30m' } });
    expect(readCronConfig(dir)).toBeNull(); // no script
  });
  it('null on a missing or unparseable package.json', () => {
    expect(readCronConfig(dir)).toBeNull();
    fs.writeFileSync(path.join(dir, 'package.json'), '{not json');
    expect(readCronConfig(dir)).toBeNull();
  });
});

describe('isDue', () => {
  it('never-ran is due immediately; then due once the interval elapses', () => {
    expect(isDue(null, 60_000, 1_000_000)).toBe(true);
    expect(isDue(1_000_000, 60_000, 1_030_000)).toBe(false);
    expect(isDue(1_000_000, 60_000, 1_060_000)).toBe(true);
  });
});

function makeWorld() {
  const kv = new Map<string, string>();
  const world = {
    kv,
    runs: 0,
    jobOk: true,
    busy: false,
    now: 10_000_000,
    intervalMs: 60_000,
    hasCron: true,
    failures: [] as string[],
    recoveries: [] as string[],
    failDelivery: false,
  };
  const deps: CronDeps = {
    store: { kvGet: (k) => kv.get(k) ?? null, kvSet: (k, v) => void kv.set(k, v) },
    listLiveSlugs: () => ['todo'],
    cronConfigFor: async () => (world.hasCron ? { intervalMs: world.intervalMs } : null),
    runJob: async (): Promise<JobResult> => {
      world.runs++;
      return world.jobOk
        ? { ok: true, exitCode: 0, timedOut: false, logs: '' }
        : { ok: false, exitCode: 1, timedOut: false, logs: 'boom' };
    },
    busy: () => world.busy,
    notifyFailing: async (slug) => {
      if (world.failDelivery) throw new Error('telegram down');
      world.failures.push(slug);
    },
    notifyRecovered: async (slug) => void world.recoveries.push(slug),
    now: () => world.now,
  };
  return { world, runner: new CronRunner(deps) };
}

describe('CronRunner.tick', () => {
  it('runs a never-ran job immediately, then respects the interval', async () => {
    const { world, runner } = makeWorld();
    await runner.tick();
    expect(world.runs).toBe(1);
    world.now += 30_000;
    await runner.tick(); // half the interval — not due
    expect(world.runs).toBe(1);
    world.now += 30_000;
    await runner.tick(); // full interval — due
    expect(world.runs).toBe(2);
  });

  it('records the slot BEFORE running (a restart mid-job must not double-fire)', async () => {
    const { world, runner } = makeWorld();
    await runner.tick();
    expect(Number(world.kv.get(CRON_LAST_PREFIX + 'todo'))).toBe(world.now);
  });

  it('projects without a cron declaration never run', async () => {
    const { world, runner } = makeWorld();
    world.hasCron = false;
    await runner.tick();
    expect(world.runs).toBe(0);
  });

  it('skips ticks while a task is running', async () => {
    const { world, runner } = makeWorld();
    world.busy = true;
    await runner.tick();
    expect(world.runs).toBe(0);
  });

  it('alerts once after the failure threshold, recovers once, re-arms', async () => {
    const { world, runner } = makeWorld();
    world.jobOk = false;
    await runner.tick(); // fail #1 — no alert yet
    expect(world.failures).toHaveLength(0);
    world.now += 60_000;
    await runner.tick(); // fail #2 — alert
    world.now += 60_000;
    await runner.tick(); // fail #3 — still one alert
    expect(world.failures).toEqual(['todo']);
    expect(world.kv.get(CRON_ALERTED_PREFIX + 'todo')).toBe('1');
    world.jobOk = true;
    world.now += 60_000;
    await runner.tick(); // success — recovery notice
    expect(world.recoveries).toEqual(['todo']);
    expect(world.kv.get(CRON_ALERTED_PREFIX + 'todo')).toBe('');
    world.jobOk = false;
    world.now += 60_000;
    await runner.tick();
    world.now += 60_000;
    await runner.tick(); // a NEW failing streak alerts again
    expect(world.failures).toHaveLength(2);
  });

  it('a failed alert delivery re-arms and retries on the next failure', async () => {
    const { world, runner } = makeWorld();
    world.jobOk = false;
    world.failDelivery = true;
    await runner.tick();
    world.now += 60_000;
    await runner.tick(); // alert attempted, delivery failed → re-armed
    expect(world.failures).toHaveLength(0);
    expect(world.kv.get(CRON_ALERTED_PREFIX + 'todo')).toBe('');
    world.failDelivery = false;
    world.now += 60_000;
    await runner.tick(); // retried and delivered
    expect(world.failures).toEqual(['todo']);
  });
});

describe('parseCronPkg / humanizeInterval', () => {
  it('parses the deployed package.json source directly (git show path)', () => {
    expect(parseCronPkg('{"scripts":{"cron":"node j.js"},"botsman":{"cron":"1h"}}')).toEqual({ intervalMs: 3_600_000 });
    expect(parseCronPkg('{not json')).toBeNull();
  });
  it('humanizes intervals for the deploy card', () => {
    expect(humanizeInterval(3_600_000)).toBe('every 1h');
    expect(humanizeInterval(30 * 60_000)).toBe('every 30m');
    expect(humanizeInterval(86_400_000)).toBe('every 1d');
  });
});
