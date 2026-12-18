import { describe, it, expect } from 'vitest';
import { parseChecks, runChecks, MAX_CHECKS } from '../src/deploy/checks.js';

describe('parseChecks', () => {
  const pkg = (checks: unknown) => JSON.stringify({ botsman: { checks } });

  it('parses valid checks and defaults status to 200', () => {
    expect(parseChecks(pkg([{ path: '/api', status: 201, contains: '[' }, { path: '/healthz' }]))).toEqual([
      { path: '/api', status: 201, contains: '[' },
      { path: '/healthz', status: 200, contains: undefined },
    ]);
  });

  it('drops malformed entries (incl. SSRF-shaped paths) instead of bricking deploys', () => {
    expect(parseChecks(pkg([
      { path: 'no-slash' },
      { path: '//evil.com' },   // protocol-relative → rejected
      { path: '/../etc' },      // traversal → rejected
      { path: '/ok' },
      { status: 200 },          // no path
      'garbage',
      { path: '/bad-status', status: 9000 }, // status out of range → default 200
    ]))).toEqual([
      { path: '/ok', status: 200, contains: undefined },
      { path: '/bad-status', status: 200, contains: undefined },
    ]);
  });

  it('caps VALID checks at MAX_CHECKS — junk entries do not consume slots', () => {
    // 3 junk (dropped) then 10 valid → still MAX_CHECKS valid ones kept.
    const mixed = [{ path: 'x' }, { path: 'y' }, { path: 'z' },
      ...Array.from({ length: 10 }, (_, i) => ({ path: `/p${i}` }))];
    expect(parseChecks(pkg(mixed))).toHaveLength(MAX_CHECKS);
    const many = Array.from({ length: 20 }, (_, i) => ({ path: `/p${i}` }));
    expect(parseChecks(pkg(many))).toHaveLength(MAX_CHECKS);
    expect(parseChecks('{}')).toEqual([]);
    expect(parseChecks('{oops')).toEqual([]);
    expect(parseChecks(JSON.stringify({ botsman: { checks: 'nope' } }))).toEqual([]);
  });
});

describe('runChecks', () => {
  const fetchStub = (routes: Record<string, { status: number; body?: string }>) =>
    (async (url: string | URL) => {
      const path = String(url).replace('http://svc:3000', '');
      const r = routes[path];
      if (!r) throw new Error('connection refused');
      return { status: r.status, text: async () => r.body ?? '' };
    }) as unknown as typeof fetch;

  it('passes when every check matches status and contains', async () => {
    const res = await runChecks('http://svc:3000', [
      { path: '/api', status: 200, contains: '[' },
      { path: '/healthz', status: 200 },
    ], fetchStub({ '/api': { status: 200, body: '[]' }, '/healthz': { status: 200 } }));
    expect(res).toEqual({ ok: true, ran: 2 });
  });

  it('fails fast with the exact check and detail', async () => {
    const res = await runChecks('http://svc:3000', [
      { path: '/api', status: 200 },
      { path: '/never-reached', status: 200 },
    ], fetchStub({ '/api': { status: 500 } }));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.failed.path).toBe('/api');
      expect(res.detail).toBe('expected 200, got 500');
      expect(res.ran).toBe(1);
    }
  });

  it('a missing substring and a network error both fail with detail', async () => {
    const miss = await runChecks('http://svc:3000', [{ path: '/api', status: 200, contains: 'hello' }],
      fetchStub({ '/api': { status: 200, body: 'nope' } }));
    expect(miss.ok).toBe(false);
    const down = await runChecks('http://svc:3000', [{ path: '/gone', status: 200 }], fetchStub({}));
    expect(down.ok).toBe(false);
    if (!down.ok) expect(down.detail).toContain('refused');
  });

  it('no checks → trivially ok, ran 0', async () => {
    expect(await runChecks('http://svc:3000', [], fetchStub({}))).toEqual({ ok: true, ran: 0 });
  });
});
