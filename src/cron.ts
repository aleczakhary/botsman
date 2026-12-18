/**
 * The scheduling primitive (issue #19): a project declares periodic work with
 * a "cron" script in package.json plus an interval —
 *
 *   { "scripts": { "cron": "node jobs/check.js" },
 *     "botsman": { "cron": "30m" } }
 *
 * — and the daemon runs `npm run cron` on that schedule as a one-shot
 * container (the exact mechanism migrations already use) with the full service
 * env (DB + /env vars). No long-lived worker processes, no in-process
 * setInterval hacks: jobs are idempotent, short, and isolated.
 *
 * Policy mirrors the downtime monitor deliberately: skip ticks while a task
 * runs, in-memory consecutive-failure counter + kv alerted-flag (alert once
 * per failing streak, recover notice when it heals), record-before-run so a
 * restart or a slow job can't double-fire a schedule slot.
 */

import fs from 'node:fs';
import path from 'node:path';
import { logger } from './logger.js';
import type { KvStore } from './update.js';
import type { JobResult } from './deploy/engine.js';

/** How often the runner wakes to check schedules — also the effective
 *  granularity of intervals (declaring "90s" is not supported; minimum 1m). */
export const CRON_TICK_MS = 60 * 1000;
export const CRON_MIN_INTERVAL_MS = 60 * 1000;
export const CRON_MAX_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000; // one week
/** Consecutive failed runs before the owner is alerted (transient flakes heal). */
export const CRON_FAILS_BEFORE_ALERT = 2;
/** kv: last STARTED run (ms epoch) per slug — record-before-run. */
export const CRON_LAST_PREFIX = 'cron_last:';
/** kv: '1' while a failing-streak alert for the slug is outstanding. */
export const CRON_ALERTED_PREFIX = 'cron_alerted:';

/** Parse a declared interval: "30m", "2h", "1d" (also plain minutes: "45").
 *  Returns milliseconds clamped to [1m, 7d]. Zero/negative means "no cron"
 *  (null) — clamping 0 up to a minute would turn a disable into every-minute. */
export function parseCronInterval(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 0 ? clamp(raw * 60_000) : null; // plain minutes
  }
  if (typeof raw !== 'string') return null;
  const m = raw.trim().toLowerCase().match(/^(\d+)\s*([mhd]?)$/);
  if (!m) return null;
  const n = Number(m[1]);
  if (!n) return null;
  const unit = m[2] || 'm';
  const ms = unit === 'd' ? n * 86_400_000 : unit === 'h' ? n * 3_600_000 : n * 60_000;
  return clamp(ms);
}

/** "every 30m" / "every 2h" — for the deploy card, so a scheduled job is
 *  visible the moment it ships rather than only when it starts failing. */
export function humanizeInterval(ms: number): string {
  if (ms % 86_400_000 === 0) return `every ${ms / 86_400_000}d`;
  if (ms % 3_600_000 === 0) return `every ${ms / 3_600_000}h`;
  return `every ${Math.round(ms / 60_000)}m`;
}

function clamp(ms: number): number {
  return Math.min(CRON_MAX_INTERVAL_MS, Math.max(CRON_MIN_INTERVAL_MS, Math.round(ms)));
}

export interface CronConfig {
  intervalMs: number;
}

/** Parse a cron declaration out of package.json SOURCE: requires BOTH a
 *  `scripts.cron` entry and a `botsman.cron` interval. Null = no cron.
 *  Callers feed it the package.json of the DEPLOYED commit (git show), not the
 *  working tree — after a failed deploy or a rollback the tree diverges from
 *  the image the job would actually run in, and scheduling off the tree would
 *  run "missing script: cron" containers into a false failure alert. */
export function parseCronPkg(source: string): CronConfig | null {
  try {
    const pkg = JSON.parse(source) as {
      scripts?: Record<string, unknown>;
      botsman?: { cron?: unknown };
    };
    if (typeof pkg.scripts?.cron !== 'string') return null;
    const intervalMs = parseCronInterval(pkg.botsman?.cron);
    return intervalMs ? { intervalMs } : null;
  } catch {
    return null;
  }
}

/** Working-tree convenience wrapper (used where the tree IS the deployed
 *  state, e.g. right after a successful deploy). */
export function readCronConfig(dir: string): CronConfig | null {
  try {
    return parseCronPkg(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

/** Is a run due? Never-ran (null) is due immediately — a fresh deploy of a
 *  cron project gets fast feedback instead of waiting a full interval. */
export function isDue(lastRunMs: number | null, intervalMs: number, now: number): boolean {
  if (lastRunMs === null) return true;
  return now - lastRunMs >= intervalMs;
}

export interface CronDeps {
  store: KvStore;
  /** Slugs worth scheduling: live projects with a deployed image. */
  listLiveSlugs: () => string[];
  /** The project's cron declaration — read from the DEPLOYED commit. */
  cronConfigFor: (slug: string) => Promise<CronConfig | null>;
  /** Run `npm run cron` once — wired to DeployEngine.runJob. */
  runJob: (slug: string) => Promise<JobResult>;
  /** True while a task runs/queues — deploys swap images mid-flight. */
  busy: () => boolean;
  /** Alert once per failing streak. A throw re-arms (retried next failure). */
  notifyFailing: (slug: string, detail: string) => Promise<void>;
  notifyRecovered: (slug: string) => Promise<void>;
  now?: () => number;
  tickMs?: number;
  failThreshold?: number;
}

export class CronRunner {
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Reentrancy guard — a job can outlast the tick interval. */
  private ticking = false;
  /** In-memory consecutive-failure counters (same semantics as the monitor's). */
  private fails = new Map<string, number>();

  constructor(private deps: CronDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), this.deps.tickMs ?? CRON_TICK_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One pass over the schedulable projects. Never throws. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      if (this.deps.busy()) return;
      const slugs = this.deps.listLiveSlugs();
      for (const slug of slugs) {
        await this.runOne(slug);
      }
      const live = new Set(slugs);
      for (const known of this.fails.keys()) {
        if (!live.has(known)) this.fails.delete(known);
      }
    } catch (e) {
      logger.warn('cron tick failed', { error: (e as Error).message });
    } finally {
      this.ticking = false;
    }
  }

  private async runOne(slug: string): Promise<void> {
    // Re-check per project, not just per tick: a previous job in this same
    // loop can run for minutes, during which a deploy may have been enqueued.
    if (this.deps.busy()) return;
    const cfg = await this.deps.cronConfigFor(slug);
    if (!cfg) return;
    const lastRaw = this.deps.store.kvGet(CRON_LAST_PREFIX + slug);
    const last = lastRaw ? Number(lastRaw) || null : null;
    const now = this.now();
    if (!isDue(last, cfg.intervalMs, now)) return;

    // Record BEFORE running: a job that hangs into the next tick (or a daemon
    // restart mid-job) must occupy its schedule slot, not double-fire it.
    this.deps.store.kvSet(CRON_LAST_PREFIX + slug, String(now));
    const result = await this.deps.runJob(slug).catch((e): JobResult => ({
      ok: false, exitCode: -1, timedOut: false, logs: (e as Error).message,
    }));

    const alertedKey = CRON_ALERTED_PREFIX + slug;
    if (result.ok) {
      this.fails.set(slug, 0);
      if (this.deps.store.kvGet(alertedKey) === '1') {
        this.deps.store.kvSet(alertedKey, '');
        await this.deps.notifyRecovered(slug).catch(() => {});
      }
      return;
    }

    const fails = (this.fails.get(slug) ?? 0) + 1;
    this.fails.set(slug, fails);
    logger.warn('cron job failed', { slug, exitCode: result.exitCode, timedOut: result.timedOut, fails });
    if (fails >= (this.deps.failThreshold ?? CRON_FAILS_BEFORE_ALERT) && this.deps.store.kvGet(alertedKey) !== '1') {
      // Flag before sending (anti-spam ordering); a failed delivery re-arms.
      this.deps.store.kvSet(alertedKey, '1');
      const detail = result.timedOut ? 'the job timed out' : `exit ${result.exitCode}`;
      try {
        await this.deps.notifyFailing(slug, `${detail}\n${result.logs.slice(-800)}`);
      } catch (e) {
        this.deps.store.kvSet(alertedKey, '');
        logger.warn('cron-failure alert delivery failed — will retry', { slug, error: (e as Error).message });
      }
    }
  }
}
