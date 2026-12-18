/**
 * Downtime alerts: a background health loop over live projects. Docker's
 * RestartPolicy (on-failure×3) is the first line of defense, but after it gives
 * up the container just lies there — and nothing tells the owner. This loop
 * notices the transition and pushes a Telegram card with one-tap actions
 * (restart / logs / rollback); the diagnostics themselves are the same checks
 * /doctor runs on demand.
 *
 * Policy, deliberately boring:
 *  - alert only after N CONSECUTIVE failed checks (a restarting container or a
 *    slow probe must not page anyone);
 *  - one alert per incident, then one "back up" notice on recovery — the
 *    alerted flag lives in kv so a daemon restart can't re-spam a known-down
 *    service;
 *  - the whole tick is skipped while a task runs (a deploy/rollback swaps
 *    containers mid-flight — probing through that window is noise);
 *  - zero LLM calls; the tick costs two cheap Docker/HTTP probes per project.
 *
 * Pure decision logic is exported for tests; the daemon wires IO in index.ts
 * (same split as update.ts).
 */

import { logger } from './logger.js';
import type { KvStore } from './update.js';

/** How often the loop wakes. Detection latency is TICK×THRESHOLD ≈ 3 min. */
export const MONITOR_TICK_MS = 90 * 1000;
/** Consecutive failed checks before the owner is paged. */
export const FAILURES_BEFORE_ALERT = 2;
/** Consecutive healthy checks before "back up" is announced — symmetric
 *  debounce, so a flapping service can't page on every oscillation. */
export const RECOVERIES_BEFORE_NOTICE = 2;
/** kv key prefix: '1' while an incident for the slug has been alerted. */
export const DOWN_KEY_PREFIX = 'monitor_down:';

export type MonitorAction = 'alert' | 'recover' | 'none';

/** Pure alert policy for one check result (unit-tested without timers/docker). */
export function decideAction(opts: {
  healthy: boolean;
  /** Consecutive failures INCLUDING this check (0 when healthy). */
  consecutiveFails: number;
  /** Consecutive healthy checks INCLUDING this check (0 when unhealthy). */
  consecutiveOks: number;
  alreadyAlerted: boolean;
  threshold: number;
  recoveryThreshold: number;
}): MonitorAction {
  if (opts.healthy) {
    return opts.alreadyAlerted && opts.consecutiveOks >= opts.recoveryThreshold ? 'recover' : 'none';
  }
  if (!opts.alreadyAlerted && opts.consecutiveFails >= opts.threshold) return 'alert';
  return 'none';
}

export interface MonitorDeps {
  store: KvStore;
  /** Slugs worth watching: projects whose status is 'live'. Read fresh each tick. */
  listLiveSlugs: () => string[];
  containerRunning: (slug: string) => Promise<boolean>;
  probeInternal: (slug: string) => Promise<{ ok: boolean; detail: string }>;
  /** True while a task is running/queued — the tick skips entirely (deploys
   *  swap containers; probing through that window would false-alarm). */
  busy: () => boolean;
  /** Deliver the down-page. Must THROW when nothing was delivered, so the
   *  monitor can re-arm and retry next tick instead of losing the incident. */
  notifyDown: (slug: string, detail: string) => Promise<void>;
  notifyRecovered: (slug: string) => Promise<void>;
  tickMs?: number;
  threshold?: number;
  recoveryThreshold?: number;
}

export class ServiceMonitor {
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Reentrancy guard: with many projects a tick's probes can outlast the
   *  interval; an overlapping tick would double-count failures and defeat the
   *  consecutive-failure debounce. */
  private ticking = false;
  /** In-memory consecutive-failure counters. Lost on restart by design: after a
   *  reboot a still-down service re-earns its alert in THRESHOLD ticks, and the
   *  kv alerted-flag keeps that from becoming a duplicate page. */
  private fails = new Map<string, number>();
  /** Consecutive healthy checks per slug (the recovery-side debounce). */
  private oks = new Map<string, number>();

  constructor(private deps: MonitorDeps) {}

  start(): void {
    this.timer = setInterval(() => void this.tick(), this.deps.tickMs ?? MONITOR_TICK_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One pass over the live projects. Never throws (a monitor that crashes the
   *  daemon would be worse than no monitor). */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      if (this.deps.busy()) return;
      const slugs = this.deps.listLiveSlugs();
      for (const slug of slugs) {
        await this.checkOne(slug);
      }
      // Deleted/renamed projects must not pin stale counters forever.
      const live = new Set(slugs);
      for (const map of [this.fails, this.oks]) {
        for (const known of map.keys()) {
          if (!live.has(known)) map.delete(known);
        }
      }
    } catch (e) {
      logger.warn('monitor tick failed', { error: (e as Error).message });
    } finally {
      this.ticking = false;
    }
  }

  private async checkOne(slug: string): Promise<void> {
    const running = await this.deps.containerRunning(slug).catch(() => false);
    const probe = running
      ? await this.deps.probeInternal(slug).catch((e) => ({ ok: false, detail: `probe failed: ${(e as Error).message}` }))
      : { ok: false, detail: 'the container is not running' };
    const healthy = running && probe.ok;

    const consecutiveFails = healthy ? 0 : (this.fails.get(slug) ?? 0) + 1;
    const consecutiveOks = healthy ? (this.oks.get(slug) ?? 0) + 1 : 0;
    this.fails.set(slug, consecutiveFails);
    this.oks.set(slug, consecutiveOks);

    const key = DOWN_KEY_PREFIX + slug;
    const alreadyAlerted = this.deps.store.kvGet(key) === '1';
    const action = decideAction({
      healthy,
      consecutiveFails,
      consecutiveOks,
      alreadyAlerted,
      threshold: this.deps.threshold ?? FAILURES_BEFORE_ALERT,
      recoveryThreshold: this.deps.recoveryThreshold ?? RECOVERIES_BEFORE_NOTICE,
    });

    if (action === 'alert') {
      // Flag BEFORE sending so a partially-failed send can't page twice — but
      // if NOTHING was delivered (notifyDown throws), re-arm so the next tick
      // retries: an incident must not be silently lost to one Telegram hiccup.
      this.deps.store.kvSet(key, '1');
      logger.warn('service down — alerting owner', { slug, detail: probe.detail });
      try {
        await this.deps.notifyDown(slug, probe.detail);
      } catch (e) {
        this.deps.store.kvSet(key, '');
        logger.warn('down-alert delivery failed — will retry next tick', { slug, error: (e as Error).message });
      }
    } else if (action === 'recover') {
      this.deps.store.kvSet(key, '');
      logger.info('service recovered', { slug });
      await this.deps.notifyRecovered(slug);
    }
  }
}
