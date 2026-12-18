import { describe, it, expect } from 'vitest';
import {
  decideAction, ServiceMonitor, DOWN_KEY_PREFIX, FAILURES_BEFORE_ALERT, RECOVERIES_BEFORE_NOTICE,
  type MonitorDeps,
} from '../src/monitor.js';

describe('decideAction', () => {
  const threshold = FAILURES_BEFORE_ALERT;
  const recoveryThreshold = RECOVERIES_BEFORE_NOTICE;
  it('healthy + never alerted → nothing', () => {
    expect(decideAction({ healthy: true, consecutiveFails: 0, consecutiveOks: 5, alreadyAlerted: false, threshold, recoveryThreshold })).toBe('none');
  });
  it('one failure is not an incident (debounce)', () => {
    expect(decideAction({ healthy: false, consecutiveFails: 1, consecutiveOks: 0, alreadyAlerted: false, threshold, recoveryThreshold })).toBe('none');
  });
  it('threshold consecutive failures → alert once', () => {
    expect(decideAction({ healthy: false, consecutiveFails: 2, consecutiveOks: 0, alreadyAlerted: false, threshold, recoveryThreshold })).toBe('alert');
    expect(decideAction({ healthy: false, consecutiveFails: 3, consecutiveOks: 0, alreadyAlerted: true, threshold, recoveryThreshold })).toBe('none'); // no re-page
  });
  it('recovery is debounced too — one healthy blip after an alert is not "back up"', () => {
    expect(decideAction({ healthy: true, consecutiveFails: 0, consecutiveOks: 1, alreadyAlerted: true, threshold, recoveryThreshold })).toBe('none');
    expect(decideAction({ healthy: true, consecutiveFails: 0, consecutiveOks: 2, alreadyAlerted: true, threshold, recoveryThreshold })).toBe('recover');
  });
});

/** In-memory kv + scriptable health for driving whole ticks. */
function makeWorld(opts: { slugs?: string[] } = {}) {
  const kv = new Map<string, string>();
  const downs: Array<{ slug: string; detail: string }> = [];
  const recoveries: string[] = [];
  const world = {
    kv,
    downs,
    recoveries,
    running: true,
    probeOk: true,
    busy: false,
    failDelivery: false,
    slugs: opts.slugs ?? ['todo'],
  };
  const deps: MonitorDeps = {
    store: {
      kvGet: (k) => kv.get(k) ?? null,
      kvSet: (k, v) => void kv.set(k, v),
    },
    listLiveSlugs: () => world.slugs,
    containerRunning: async () => world.running,
    probeInternal: async () => (world.probeOk ? { ok: true, detail: 'HTTP 200' } : { ok: false, detail: 'no response' }),
    busy: () => world.busy,
    notifyDown: async (slug, detail) => {
      if (world.failDelivery) throw new Error('telegram down');
      downs.push({ slug, detail });
    },
    notifyRecovered: async (slug) => void recoveries.push(slug),
  };
  return { world, monitor: new ServiceMonitor(deps), deps };
}

describe('ServiceMonitor.tick', () => {
  it('a healthy service never pages', async () => {
    const { world, monitor } = makeWorld();
    await monitor.tick();
    await monitor.tick();
    expect(world.downs).toHaveLength(0);
    expect(world.recoveries).toHaveLength(0);
  });

  it('pages exactly once after the failure threshold, then stays quiet', async () => {
    const { world, monitor } = makeWorld();
    world.running = false;
    await monitor.tick(); // fail #1 — debounced
    expect(world.downs).toHaveLength(0);
    await monitor.tick(); // fail #2 — page
    await monitor.tick(); // still down — no re-page
    expect(world.downs).toHaveLength(1);
    expect(world.downs[0]).toEqual({ slug: 'todo', detail: 'the container is not running' });
    expect(world.kv.get(DOWN_KEY_PREFIX + 'todo')).toBe('1');
  });

  it('announces recovery once (debounced) and re-arms for the next incident', async () => {
    const { world, monitor } = makeWorld();
    world.running = false;
    await monitor.tick();
    await monitor.tick(); // alerted
    world.running = true;
    await monitor.tick(); // healthy #1 — debounced, no notice yet
    expect(world.recoveries).toHaveLength(0);
    await monitor.tick(); // healthy #2 — recovery
    await monitor.tick(); // healthy — quiet
    expect(world.recoveries).toEqual(['todo']);
    expect(world.kv.get(DOWN_KEY_PREFIX + 'todo')).toBe('');
    world.running = false;
    await monitor.tick();
    await monitor.tick(); // a NEW incident pages again
    expect(world.downs).toHaveLength(2);
  });

  it('a running container that fails its HTTP probe also counts as down', async () => {
    const { world, monitor } = makeWorld();
    world.probeOk = false;
    await monitor.tick();
    await monitor.tick();
    expect(world.downs).toHaveLength(1);
    expect(world.downs[0].detail).toBe('no response');
  });

  it('skips the whole tick while a task is running (deploys swap containers)', async () => {
    const { world, monitor } = makeWorld();
    world.running = false;
    world.busy = true;
    await monitor.tick();
    await monitor.tick();
    await monitor.tick();
    expect(world.downs).toHaveLength(0);
  });

  it('a single blip between good checks never accumulates to an alert', async () => {
    const { world, monitor } = makeWorld();
    world.probeOk = false;
    await monitor.tick(); // fail #1
    world.probeOk = true;
    await monitor.tick(); // healthy — counter resets
    world.probeOk = false;
    await monitor.tick(); // fail #1 again, not #2
    expect(world.downs).toHaveLength(0);
  });

  it('a failed alert delivery re-arms and retries next tick — the incident is not lost', async () => {
    const { world, monitor } = makeWorld();
    world.running = false;
    world.failDelivery = true;
    await monitor.tick();
    await monitor.tick(); // page attempted, delivery failed → flag cleared
    expect(world.downs).toHaveLength(0);
    expect(world.kv.get(DOWN_KEY_PREFIX + 'todo')).toBe('');
    world.failDelivery = false;
    await monitor.tick(); // retried and delivered
    expect(world.downs).toHaveLength(1);
    expect(world.kv.get(DOWN_KEY_PREFIX + 'todo')).toBe('1');
  });

  it('the kv alerted-flag survives a "restart" (new monitor instance): no duplicate page', async () => {
    const { world, monitor, deps } = makeWorld();
    world.running = false;
    await monitor.tick();
    await monitor.tick(); // alerted, flag in kv
    // Fresh instance over the same kv — as after a daemon restart.
    const restarted = new ServiceMonitor(deps);
    await restarted.tick();
    await restarted.tick();
    await restarted.tick();
    expect(world.downs).toHaveLength(1); // still just the original page
  });
});
