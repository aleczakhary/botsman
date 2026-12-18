import { describe, it, expect } from 'vitest';
import { classifyFailure, summarizeTasks, formatCostsReport, FOLLOWUP_WINDOW_MS } from '../src/metrics.js';
import type { TaskRecord } from '../src/types.js';

describe('classifyFailure', () => {
  it('maps the layers\' own error wording to causes', () => {
    expect(classifyFailure('The agent run timed out after 12 minutes')).toBe('timeout');
    expect(classifyFailure('Agent hit the 60-turn cap without finishing')).toBe('turns'); // real wording
    expect(classifyFailure('Stopped: max turns reached')).toBe('turns');
    expect(classifyFailure('Smoke-check failed after 12 attempts (no response)')).toBe('smoke');
    expect(classifyFailure('Deploy check GET /api failed: expected 200, got 500')).toBe('checks');
    expect(classifyFailure('Generated code still contains hardcoded secrets: a.js')).toBe('secrets');
    expect(classifyFailure('cannot read secrets.json')).toBe('other'); // not a secret-scan failure
    // Specific context beats the generic timeout word:
    expect(classifyFailure('Deploy check GET /api failed: The operation was aborted due to timeout')).toBe('checks');
    expect(classifyFailure('Smoke-check failed after 12 attempts (timed out)')).toBe('smoke');
    expect(classifyFailure('Migrations timed out (10 min cap)')).toBe('build');
    expect(classifyFailure('docker build: COPY failed')).toBe('build');
    expect(classifyFailure('Migrations failed (exit 1)')).toBe('build');
    expect(classifyFailure('something odd')).toBe('other');
    expect(classifyFailure(undefined)).toBe('other');
  });
});

let nextId = 1;
function task(over: Partial<TaskRecord>): TaskRecord {
  return {
    id: nextId++, projectSlug: 'todo', kind: 'edit', instruction: 'x', status: 'done',
    summary: null, error: null, createdAt: '2026-07-03T10:00:00.000Z',
    finishedAt: '2026-07-03T10:05:00.000Z', costUsd: null, failKind: null,
    ...over,
  };
}

describe('summarizeTasks', () => {
  it('sums cost across ALL kinds but scores quality on create/edit/resume only', () => {
    const s = summarizeTasks([
      task({ kind: 'create', costUsd: 1.5 }),
      task({ kind: 'redeploy', costUsd: 0.5 }), // costs count…
      task({ kind: 'rollback' }),               // …but neither affects loop quality
    ]);
    expect(s.costUsd).toBeCloseTo(2.0);
    expect(s.tasks).toBe(1);
    expect(s.succeeded).toBe(1);
  });

  it('first-try proxy: a follow-up edit within 30 min marks the previous success', () => {
    const doneAt = Date.parse('2026-07-03T10:05:00.000Z');
    const s = summarizeTasks([
      task({ id: 1, kind: 'create', finishedAt: new Date(doneAt).toISOString() }),
      task({ id: 2, kind: 'edit', createdAt: new Date(doneAt + FOLLOWUP_WINDOW_MS - 1000).toISOString(),
             finishedAt: new Date(doneAt + FOLLOWUP_WINDOW_MS).toISOString() }),
    ]);
    expect(s.succeeded).toBe(2);
    expect(s.firstTry).toBe(1); // the create needed a follow-up; the edit did not
  });

  it('a later edit OUTSIDE the window does not count as a follow-up', () => {
    const doneAt = Date.parse('2026-07-03T10:05:00.000Z');
    const s = summarizeTasks([
      task({ id: 1, kind: 'create', finishedAt: new Date(doneAt).toISOString() }),
      task({ id: 2, kind: 'edit', createdAt: new Date(doneAt + FOLLOWUP_WINDOW_MS + 60_000).toISOString() }),
    ]);
    expect(s.firstTry).toBe(2);
  });

  it('a rollback shortly after a success marks it as not-first-try', () => {
    const doneAt = Date.parse('2026-07-03T10:05:00.000Z');
    const s = summarizeTasks([
      task({ id: 1, kind: 'edit', finishedAt: new Date(doneAt).toISOString() }),
      task({ id: 2, kind: 'rollback', createdAt: new Date(doneAt + 60_000).toISOString() }),
    ]);
    expect(s.succeeded).toBe(1);   // the rollback isn't a loop kind, not scored as a success
    expect(s.firstTry).toBe(0);    // but it flags the preceding edit as needing a fix
  });

  it('failures are bucketed by kind (stored failKind wins over re-classification)', () => {
    const s = summarizeTasks([
      task({ status: 'failed', failKind: 'smoke' }),
      task({ status: 'failed', error: 'The agent run timed out' }),
    ]);
    expect(s.failsByKind).toEqual({ smoke: 1, timeout: 1 });
  });
});

describe('formatCostsReport', () => {
  it('renders totals, per-project spend and the quality block', () => {
    const month = summarizeTasks([
      task({ kind: 'create', costUsd: 2, projectSlug: 'shop' }),
      task({ kind: 'edit', status: 'failed', error: 'Smoke-check failed', projectSlug: 'shop' }),
    ]);
    const text = formatCostsReport({ today: summarizeTasks([]), month });
    expect(text).toContain('Last 30 days: ≈$2.00');
    expect(text).toContain('shop — ≈$2.00');
    expect(text).toContain('succeeded: 50%');
    expect(text).toContain('smoke check ×1');
  });
  it('handles an empty history', () => {
    const empty = summarizeTasks([]);
    expect(formatCostsReport({ today: empty, month: empty })).toContain('(no builds yet)');
  });
});
