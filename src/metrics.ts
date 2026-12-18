/**
 * Loop-quality metrics (issue #21): everything is computed LOCALLY from the
 * tasks table — no telemetry, nothing leaves the server. This is the
 * measurement instrument the roadmap's quality work (deploy checks, agent
 * self-verification) is judged by: success rate, failure causes, first-try
 * rate and cumulative spend.
 */

import type { TaskRecord, FailKind } from './types.js';

/** Map a task's error text to a failure class. Anchored to the exact wording
 *  our own layers produce (agent CLI wrapper, engine, secret guard). The
 *  SPECIFIC contexts are matched BEFORE the generic timeout — a deploy-check or
 *  smoke failure whose detail happens to mention a fetch timeout must bucket as
 *  'checks'/'smoke', not 'timeout', or /costs would blame the wrong thing. */
export function classifyFailure(error?: string): FailKind {
  if (!error) return 'other';
  if (/deploy check .*failed|check failed:/i.test(error)) return 'checks';
  if (/smoke-?check/i.test(error)) return 'smoke';
  // Our secret-guard wording specifically — not any error mentioning "secrets".
  if (/hardcoded secrets|secrets in the code/i.test(error)) return 'secrets';
  if (/docker build|no application source|Migrations? (failed|timed out)/i.test(error)) return 'build';
  if (/turn cap|max.?turns|turn limit/i.test(error)) return 'turns';
  if (/timed out|timeout/i.test(error)) return 'timeout';
  return 'other';
}

/** Tasks that count toward loop quality: the agent actually generated code. */
const LOOP_KINDS = new Set(['create', 'edit', 'resume']);

/** An edit landing within this window after a previous task on the same
 *  project counts as a FOLLOW-UP FIX of it (the first-try-rate proxy). */
export const FOLLOWUP_WINDOW_MS = 30 * 60 * 1000;

export interface LoopSummary {
  tasks: number;
  succeeded: number;
  /** Succeeded tasks with no follow-up edit within FOLLOWUP_WINDOW_MS. */
  firstTry: number;
  failsByKind: Partial<Record<FailKind, number>>;
  costUsd: number;
  costByProject: Record<string, number>;
}

/**
 * Fold a window of finished tasks into the /costs numbers. First-try is an
 * honest PROXY: a success followed by another edit of the same project within
 * 30 minutes is counted as "needed a follow-up" — imperfect, but computable
 * without asking the user to grade every change.
 */
export function summarizeTasks(tasks: TaskRecord[]): LoopSummary {
  const loop = tasks.filter((t) => LOOP_KINDS.has(t.kind));
  const failsByKind: Partial<Record<FailKind, number>> = {};
  const costByProject: Record<string, number> = {};
  let costUsd = 0;
  for (const t of tasks) {
    if (t.costUsd) {
      costUsd += t.costUsd;
      costByProject[t.projectSlug] = (costByProject[t.projectSlug] ?? 0) + t.costUsd;
    }
  }
  let succeeded = 0;
  let firstTry = 0;
  for (const t of loop) {
    if (t.status !== 'done') {
      const kind = (t.failKind ?? classifyFailure(t.error ?? undefined)) as FailKind;
      failsByKind[kind] = (failsByKind[kind] ?? 0) + 1;
      continue;
    }
    succeeded++;
    const finished = t.finishedAt ? Date.parse(t.finishedAt) : NaN;
    // A follow-up EDIT or a ROLLBACK of the same project shortly after is the
    // "that deploy wasn't right" signal — a rollback is the strongest one, and
    // exactly the action the down-alert card offers. Scan ALL tasks, not just
    // loop kinds, so rollbacks count.
    const followedUp = tasks.some(
      (u) =>
        u.id !== t.id &&
        (u.kind === 'edit' || u.kind === 'rollback') &&
        u.projectSlug === t.projectSlug &&
        Date.parse(u.createdAt) > finished &&
        Date.parse(u.createdAt) - finished <= FOLLOWUP_WINDOW_MS,
    );
    if (!followedUp) firstTry++;
  }
  return { tasks: loop.length, succeeded, firstTry, failsByKind, costUsd, costByProject };
}

const FAIL_LABELS: Record<FailKind, string> = {
  timeout: 'agent timeout',
  turns: 'agent turn limit',
  smoke: 'smoke check',
  checks: 'deploy checks',
  secrets: 'secret scan',
  build: 'build/migrations',
  other: 'other',
};

/** The /costs report: cumulative spend + the loop-quality block. Markdown. */
export function formatCostsReport(opts: { today: LoopSummary; month: LoopSummary }): string {
  const { today, month } = opts;
  const lines: string[] = ['💸 *Costs & loop quality* (local data only)'];
  lines.push('', `Last 24h: ≈$${today.costUsd.toFixed(2)} · Last 30 days: ≈$${month.costUsd.toFixed(2)}`);
  const perProject = Object.entries(month.costByProject).sort((a, b) => b[1] - a[1]).slice(0, 10);
  if (perProject.length) {
    lines.push('', '*By project (30d):*');
    for (const [slug, usd] of perProject) lines.push(`• ${slug} — ≈$${usd.toFixed(2)}`);
  }
  lines.push('', '*Build/edit quality (30d):*');
  if (month.tasks === 0) {
    lines.push('(no builds yet)');
  } else {
    const pct = (n: number, d: number) => (d ? Math.round((100 * n) / d) : 0);
    lines.push(`Tasks: ${month.tasks} · succeeded: ${pct(month.succeeded, month.tasks)}%`);
    lines.push(
      `First-try (no follow-up edit within 30 min): ${pct(month.firstTry, month.succeeded)}% of successes`,
    );
    const fails = Object.entries(month.failsByKind) as Array<[FailKind, number]>;
    if (fails.length) {
      lines.push('Failure causes: ' + fails.map(([k, n]) => `${FAIL_LABELS[k]} ×${n}`).join(', '));
    }
  }
  return lines.join('\n');
}
