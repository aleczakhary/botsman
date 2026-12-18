import fs from 'node:fs';
import path from 'node:path';
import type Dockerode from 'dockerode';
import { paths, hostDisplayPath } from './paths.js';
import { logger } from './logger.js';
import { Store } from './db.js';
import { slugFromDescription, uniqueSlug } from './slug.js';
import {
  initProjectRepo, commitAll, headCommit, checkoutCommit, rollbackToCommit,
  ensureBareRepo, syncToBare, syncFromBare, syncFromBareIfAhead, log as gitLog,
  healBareRepo, type BareRepoState,
} from './git.js';
import { AGENT_LABEL } from './agent/ClaudeCodeAgent.js';
import { HOSTEXEC_LABEL } from './hostExec.js';
import { serverPublicIp } from './doctor.js';
import { cloneUrl } from './clone.js';
import { scanForSecrets } from './deploy/secretScan.js';
import { dbNamesForSlug, generatePassword, dbEnvFor, type PostgresAdmin } from './deploy/postgres.js';
import type { ProjectBackup } from './deploy/backup.js';
import { SERVICE_PORT, JOB_LABEL, type DeployEngine } from './deploy/engine.js';
import type { CodingAgent } from './agent/CodingAgent.js';
import { DOWN_KEY_PREFIX } from './monitor.js';
import { classifyFailure } from './metrics.js';
import { CRON_LAST_PREFIX, CRON_ALERTED_PREFIX, readCronConfig, humanizeInterval } from './cron.js';
import { removeScreenshots } from './deploy/screenshot.js';
import type { ProjectMeta, StageReporter, TaskKind } from './types.js';
import type { Telemetry } from './telemetry.js';

export interface TaskOutcome {
  ok: boolean;
  slug: string;
  url?: string;
  screenshotPath?: string | null;
  summary?: string;
  /** Non-fatal issue worth telling the user (e.g. public URL not answering yet). */
  warning?: string;
  /** API spend reported by the coding agent. */
  costUsd?: number;
  error?: string;
  /** True when the task was cancelled while still queued (never ran). */
  cancelled?: boolean;
  /**
   * Whether this task actually promoted a NEW image to production. True after a
   * real build+deploy; false on the "nothing to ship" path (agent made no
   * change, or HEAD is already the live commit). The gateway uses this to keep
   * the "deployed" banner honest — an unchanged run must not claim a deploy.
   * Undefined where the notion doesn't apply (delete, cancel, error).
   */
  deployed?: boolean;
  /** Human interval ("every 1h") when the deployed version declares a cron job
   *  — surfaced on the result card so a scheduled job is visible the moment it
   *  ships, not only when it starts failing. */
  cronEvery?: string;
  /** Declared deploy checks that ran and passed (#20), for the result card. */
  checksRun?: number;
}

/** A file the owner attached (image mockup / bug screenshot) to be written into
 *  the project dir before the agent runs, so the agent can Read it (it's
 *  referenced by name in the instruction). Text documents don't use this — their
 *  text is folded into the instruction itself. */
export interface TaskAttachment {
  /** In-repo file name, e.g. "reference.png" (matches the instruction's ./ref). */
  name: string;
  bytes: Buffer;
}

interface QueueItem {
  id: number;
  kind: TaskKind;
  slug?: string;
  instruction: string;
  report: StageReporter;
  resolve: (o: TaskOutcome) => void;
  /** Reference files to drop into the repo before the agent runs (e.g. an album
   *  of screenshots). Empty/undefined for text-only tasks. */
  attachments?: TaskAttachment[];
}

/**
 * Orchestrator (§2): owns the project lifecycle. Tasks run strictly one at a
 * time — a single-user system doesn't need more, and serialization avoids
 * docker/caddy races.
 */
export class Orchestrator {
  private queue: QueueItem[] = [];
  private running = false;
  private seq = 0;

  constructor(
    private store: Store,
    private agent: CodingAgent,
    private deployEngine: DeployEngine,
    private pgAdmin: PostgresAdmin,
    private baseDomain: string,
    private controlUrl: string,
    private controlToken: string,
    private telemetry: Telemetry,
    /** Optional LLM-based namer; falls back to the transliteration heuristic. */
    private suggestName?: (description: string) => Promise<string | null>,
    /** Pre-destructive-op database dumps (#12). Optional so tests that never
     *  reach a destructive path don't need to fake it. */
    private backup?: ProjectBackup,
  ) {}

  get queueLength(): number {
    return this.queue.length + (this.running ? 1 : 0);
  }

  /**
   * Enqueue a task. `onEnqueued` (if given) is invoked synchronously with a
   * cancel function the caller can wire to a button. The cancel ONLY works while
   * the task is still queued (not yet started): a running task can't be aborted
   * without corrupting repo/DB invariants, so cancelling it is a no-op → false.
   */
  enqueue(
    kind: TaskKind,
    instruction: string,
    report: StageReporter,
    slug?: string,
    onEnqueued?: (cancel: () => boolean) => void,
    attachments?: TaskAttachment[],
  ): Promise<TaskOutcome> {
    return new Promise((resolve) => {
      const id = ++this.seq;
      this.queue.push({ id, kind, slug, instruction, report, resolve, attachments });
      onEnqueued?.(() => this.cancelQueued(id, slug));
      void this.drain();
    });
  }

  /** Remove a not-yet-started item from the queue and resolve it as cancelled.
   *  Returns false if it's already running or finished (can't abort in-flight). */
  private cancelQueued(id: number, slug?: string): boolean {
    const idx = this.queue.findIndex((q) => q.id === id);
    if (idx === -1) return false;
    const [item] = this.queue.splice(idx, 1);
    item.resolve({ ok: false, slug: slug ?? item.slug ?? '', error: 'Cancelled before it started.', cancelled: true });
    return true;
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        const item = this.queue.shift()!;
        let outcome: TaskOutcome;
        try {
          outcome = await this.execute(item);
        } catch (e) {
          logger.error('task crashed', { error: (e as Error).stack });
          outcome = { ok: false, slug: item.slug ?? '?', error: (e as Error).message };
        }
        item.resolve(outcome);
      }
    } finally {
      this.running = false;
    }
  }

  private async execute(item: QueueItem): Promise<TaskOutcome> {
    switch (item.kind) {
      case 'create': return this.createProject(item.instruction, item.report, item.attachments);
      case 'resume': return this.resumeCreate(item.slug!, item.report);
      case 'edit': return this.editProject(item.slug!, item.instruction, item.report, item.attachments);
      case 'rollback': {
        // The instruction doubles as the optional TARGET: a commit-ish means
        // "rebuild that commit" (#23); anything else is the classic one-step
        // prev-image swap. Explicit shape check, not a magic constant.
        const target = /^[0-9a-f]{7,40}$/i.test(item.instruction) ? item.instruction : undefined;
        return this.rollbackProject(item.slug!, item.report, target);
      }
      case 'delete': return this.deleteProject(item.slug!);
      case 'redeploy': return this.redeployFromPush(item.slug!, item.report);
      case 'recreate': return this.recreateService(item.slug!, item.report);
    }
  }

  /** Write attached reference files into the project dir (host side) so they
   *  appear at /work/<name> inside the agent container via the existing mount.
   *  Best-effort per file: one write failure shouldn't abort the build or drop
   *  the others. */
  private writeAttachments(slug: string, attachments?: TaskAttachment[]): void {
    for (const a of attachments ?? []) {
      try {
        fs.writeFileSync(path.join(paths.projectDir(slug), a.name), a.bytes);
      } catch (e) {
        logger.warn('failed to write attachment', { slug, name: a.name, error: (e as Error).message });
      }
    }
  }

  // --- create (§1 happy path) ---

  private async createProject(description: string, report: StageReporter, attachments?: TaskAttachment[]): Promise<TaskOutcome> {
    const suggested = this.suggestName ? await this.suggestName(description).catch(() => null) : null;
    const base = suggested ?? slugFromDescription(description);
    const slug = uniqueSlug(base, (s) => this.store.projectExists(s));

    const { dbName, dbUser } = dbNamesForSlug(slug);
    const project = this.store.createProject({
      slug,
      name: slug,
      description,
      status: 'creating',
      domain: `${slug}.${this.baseDomain}`,
      internalPort: SERVICE_PORT,
      currentCommit: null, currentImage: null, prevCommit: null, prevImage: null,
      dbName, dbUser, dbPassword: generatePassword(),
    });
    return this.buildNewProject(project, description, report, attachments);
  }

  /**
   * Resume a create that a daemon restart interrupted. The project row, repo and
   * database already exist; we rebuild from the ORIGINAL description stored on
   * the project — so the agent gets the real request, not whatever the user
   * happened to type after the restart (which is how the original intent got
   * lost and a wrong app got built).
   */
  async resumeCreate(slug: string, report: StageReporter): Promise<TaskOutcome> {
    const project = this.store.getProject(slug);
    if (!project) return { ok: false, slug, error: `Project ${slug} not found.` };
    return this.buildNewProject(project, project.description, report);
  }

  /** The create build pipeline, shared by a fresh create and a resumed one. */
  private async buildNewProject(
    project: ProjectMeta,
    description: string,
    report: StageReporter,
    attachments?: TaskAttachment[],
  ): Promise<TaskOutcome> {
    const slug = project.slug;
    const task = this.store.createTask(slug, 'create', description);
    this.store.setStatus(slug, 'creating');
    report('accepted', slug);

    try {
      await initProjectRepo(slug);
      seedProjectMemory(slug, description);
      // Drop any attached reference images into the repo BEFORE the agent runs,
      // so they're visible at /work/<name> and get committed with the project.
      this.writeAttachments(slug, attachments);
      await this.pgAdmin.ensureProjectDb(project);

      report('generating');
      const gen = await this.runAgentWithSecretGuard(slug, description, 'create', report);
      if (!gen.ok) {
        this.store.setStatus(slug, 'failed');
        this.store.finishTask(task.id, 'failed', undefined, gen.error, { costUsd: gen.costUsd, failKind: classifyFailure(gen.error) });
        return { ok: false, slug, error: gen.error, costUsd: gen.costUsd };
      }

      report('committing');
      // Whether the commit is ours or the agent's own (a headless run can commit
      // its work itself, leaving the tree clean), what matters is that the repo
      // now has a HEAD to build. Gate on HEAD, not on "did WE create a commit".
      await commitAll(slug, description);
      const commit = await headCommit(slug);
      // The agent reported success but left only the seeded .gitignore/CLAUDE.md
      // — it produced no application files at all. A HEAD may still exist (the
      // seeds are committed), so check the tree contents, not just the commit.
      if (!commit || !agentProducedAppFiles(slug, attachments?.map((a) => a.name))) {
        const err =
          'The agent finished without creating any application files. ' +
          'Try rephrasing the request with a bit more detail about what to build.';
        this.store.setStatus(slug, 'failed');
        this.store.finishTask(task.id, 'failed', gen.summary, err, { costUsd: gen.costUsd, failKind: 'other' });
        return { ok: false, slug, error: err, summary: gen.summary, costUsd: gen.costUsd };
      }
      await ensureBareRepo(slug, this.controlUrl, this.controlToken);
      await syncToBare(slug);

      const deployed = await this.deployCommit(project, commit, report);
      if (!deployed.ok) {
        this.store.finishTask(task.id, 'failed', gen.summary, deployed.error, { costUsd: gen.costUsd, failKind: classifyFailure(deployed.error) });
        return { ok: false, slug, error: deployed.error, summary: gen.summary, costUsd: gen.costUsd };
      }
      this.store.finishTask(task.id, 'done', gen.summary, undefined, { costUsd: gen.costUsd });
      await this.telemetry.onFirstDeploy();
      report('done');
      return {
        ok: true, slug, url: deployed.url, screenshotPath: deployed.screenshotPath,
        summary: gen.summary, warning: deployed.warning, costUsd: gen.costUsd, deployed: true,
        cronEvery: this.cronNote(slug), checksRun: deployed.checksRun,
      };
    } catch (e) {
      this.store.setStatus(slug, 'failed');
      this.store.finishTask(task.id, 'failed', undefined, (e as Error).message);
      return { ok: false, slug, error: (e as Error).message };
    }
  }

  // --- edit (§1 iteration) ---

  private async editProject(slug: string, instruction: string, report: StageReporter, attachments?: TaskAttachment[]): Promise<TaskOutcome> {
    const project = this.store.getProject(slug);
    if (!project) return { ok: false, slug, error: `Project ${slug} not found.` };
    const task = this.store.createTask(slug, 'edit', instruction);
    report('accepted', slug);

    // Pick up commits the user pushed since the last deploy; refuse to work on
    // top of a diverged history (the force-push later would discard their work).
    const sync = await syncFromBareIfAhead(slug).catch(() => 'none' as const);
    if (sync === 'diverged') {
      const err =
        'Git history has diverged: the repo has both your commits and mine that the other side is missing. ' +
        'Run git pull/rebase and git push in the project repo, then retry.';
      this.store.finishTask(task.id, 'failed', undefined, err);
      return { ok: false, slug, error: err };
    }

    const commitBefore = await headCommit(slug);
    try {
      // Make any attached reference images visible to the agent before it runs.
      this.writeAttachments(slug, attachments);
      report('generating');
      const gen = await this.runAgentWithSecretGuard(slug, instruction, 'edit', report);
      if (!gen.ok) {
        // Working tree may be half-edited: restore the deployed state.
        if (commitBefore) await checkoutCommit(slug, commitBefore);
        this.store.finishTask(task.id, 'failed', undefined, gen.error, { costUsd: gen.costUsd, failKind: classifyFailure(gen.error) });
        return { ok: false, slug, error: gen.error, costUsd: gen.costUsd };
      }

      report('committing');
      // commitAll may return null even when the agent DID change things: a
      // headless Claude Code run can commit its own work, leaving the tree clean.
      // So we can't gate the deploy on "did WE create a commit" — we gate it on
      // "is the working tree's HEAD ahead of what's actually live". This is the
      // fix for the silent-no-deploy bug: an agent self-commit still ships.
      await commitAll(slug, instruction);
      const head = await headCommit(slug);
      if (!head || head === project.currentCommit) {
        // Genuinely nothing new to ship (no file change, or HEAD already live).
        this.store.finishTask(task.id, 'done', gen.summary ?? 'No changes were needed.', undefined, { costUsd: gen.costUsd });
        return {
          ok: true, slug, url: `https://${project.domain}/`, deployed: false,
          summary: gen.summary ?? 'The agent made no changes.', costUsd: gen.costUsd,
        };
      }
      await syncToBare(slug);

      const deployed = await this.deployCommit(project, head, report);
      if (!deployed.ok) {
        // AC-C2: failed deploy must not kill the live version — the engine
        // never switched the route; just record the failure.
        this.store.setStatus(slug, project.currentImage ? 'live' : 'failed');
        this.store.finishTask(task.id, 'failed', gen.summary, deployed.error, { costUsd: gen.costUsd, failKind: classifyFailure(deployed.error) });
        return {
          ok: false, slug, summary: gen.summary, costUsd: gen.costUsd,
          error: `${deployed.error}\n\nThe live version is untouched and still serving.`,
        };
      }
      this.store.finishTask(task.id, 'done', gen.summary, undefined, { costUsd: gen.costUsd });
      report('done');
      return {
        ok: true, slug, url: deployed.url, screenshotPath: deployed.screenshotPath,
        summary: gen.summary, warning: deployed.warning, costUsd: gen.costUsd, deployed: true,
        cronEvery: this.cronNote(slug), checksRun: deployed.checksRun,
      };
    } catch (e) {
      this.store.finishTask(task.id, 'failed', undefined, (e as Error).message, { failKind: classifyFailure((e as Error).message) });
      return { ok: false, slug, error: (e as Error).message };
    }
  }

  // --- rollback (AC-C3) ---

  private async rollbackProject(slug: string, report: StageReporter, target?: string): Promise<TaskOutcome> {
    const project = this.store.getProject(slug);
    if (!project) return { ok: false, slug, error: `Project ${slug} not found.` };
    if (target && project.currentCommit?.startsWith(target)) {
      return { ok: true, slug, url: `https://${project.domain}/`, deployed: false, summary: 'That commit is already live.' };
    }
    const task = this.store.createTask(slug, 'rollback', target ?? 'rollback');
    // Rollback reverts code/image but NOT data — snapshot the DB first (#12) so
    // whatever the rolled-back code did to the schema stays recoverable. A dump
    // failure aborts: the live version keeps serving, nothing is lost.
    let dumpFile: string | null = null;
    try {
      dumpFile = (await this.backup?.dump(project, 'rollback')) ?? null;
    } catch (e) {
      const err = `Rollback aborted: the pre-rollback database backup failed (${(e as Error).message}). The live version is untouched.`;
      this.store.finishTask(task.id, 'failed', undefined, err);
      return { ok: false, slug, error: err };
    }
    // Deep rollback (#23): restore the target commit's TREE as a NEW commit on
    // top of HEAD (never a history rewrite — the commits in between stay
    // reachable, so a rollback can itself be rolled back and no pushed clone
    // diverges), then rebuild it through the NORMAL deploy pipeline (build →
    // dump → smoke → declared checks → route switch). A failed rebuild restores
    // the working tree and leaves the live version serving.
    if (target) {
      const before = project.currentCommit;
      let full: string | null;
      try {
        full = await rollbackToCommit(slug, target);
      } catch {
        const err = `Unknown commit \`${target}\` — see /status ${slug} for recent commits.`;
        this.store.finishTask(task.id, 'failed', undefined, err);
        return { ok: false, slug, error: err };
      }
      if (!full) {
        // The tree already matches target — nothing to roll back to.
        this.store.finishTask(task.id, 'done', 'already at that version');
        return { ok: true, slug, url: `https://${project.domain}/`, deployed: false, summary: 'That version is already live.' };
      }
      await syncToBare(slug).catch(() => {});
      const deployed = await this.deployCommit(project, full, report);
      if (!deployed.ok) {
        if (before) {
          await checkoutCommit(slug, before).catch(() => {});
          await syncToBare(slug).catch(() => {});
        }
        this.store.finishTask(task.id, 'failed', undefined, deployed.error, { failKind: classifyFailure(deployed.error) });
        return { ok: false, slug, error: `${deployed.error}\n\nThe live version is untouched and still serving.` };
      }
      this.store.finishTask(task.id, 'done', `rolled back to ${target}`, undefined, { costUsd: undefined });
      report('done');
      const envNoteDeep = this.store.envNames(slug).length
        ? ' The container starts with the CURRENT /env values.'
        : '';
      return {
        ok: true, slug, url: deployed.url, deployed: true,
        screenshotPath: deployed.screenshotPath, warning: deployed.warning, checksRun: deployed.checksRun,
        summary: `Rolled back to \`${target}\` (restored as a new commit and rebuilt through the full deploy check, so this rollback can itself be rolled back).` +
          ` Note: the database is NOT rolled back${dumpFile ? ` (a pre-rollback dump is at ${hostDisplayPath(dumpFile)})` : ''}.` +
          envNoteDeep,
      };
    }

    const res = await this.deployEngine.rollback(project, report);
    if (!res.ok) {
      this.store.finishTask(task.id, 'failed', undefined, res.error);
      return { ok: false, slug, error: res.error };
    }
    if (project.prevCommit) await checkoutCommit(slug, project.prevCommit).catch(() => {});
    await syncToBare(slug).catch(() => {});
    this.store.updateProject(slug, {
      status: 'live',
      currentCommit: project.prevCommit,
      currentImage: project.prevImage,
      prevCommit: project.currentCommit,
      prevImage: project.currentImage,
    });
    this.store.finishTask(task.id, 'done', 'rolled back');
    // Honesty about what rollback does NOT revert: data — and, when the owner
    // has /env vars, the environment either (the restored code starts with the
    // CURRENT values, not the ones it last ran with).
    const envNote = this.store.envNames(slug).length
      ? ' The container starts with the CURRENT /env values.'
      : '';
    return {
      ok: true, slug, url: res.url,
      summary: 'Rolled back to the previous working version.' +
        ` Note: the database is NOT rolled back${dumpFile ? ` (a pre-rollback dump is at ${hostDisplayPath(dumpFile)})` : ''}.` +
        envNote,
    };
  }

  // --- delete ---

  private async deleteProject(slug: string): Promise<TaskOutcome> {
    const project = this.store.getProject(slug);
    if (!project) return { ok: false, slug, error: `Project ${slug} not found.` };
    // Delete drops the database irreversibly — take the final dump FIRST (#12).
    // If the dump fails, abort: nothing has been removed yet and the owner can
    // retry (or dump manually). The dump itself outlives the project on purpose.
    let dumpFile: string | null = null;
    try {
      dumpFile = (await this.backup?.dump(project, 'delete')) ?? null;
    } catch (e) {
      return {
        ok: false, slug,
        error: `Not deleted: the final database backup failed (${(e as Error).message}). Retry, or dump the database manually first.`,
      };
    }
    await this.deployEngine.remove(project);
    await this.pgAdmin.dropProjectDb(project).catch((e) =>
      logger.warn('db drop failed', { slug, error: String(e) }));
    fs.rmSync(paths.projectDir(slug), { recursive: true, force: true });
    fs.rmSync(paths.bareRepo(slug), { recursive: true, force: true });
    // Screenshots die with the project: 📤 Share on a future project reusing
    // this slug must never forward the dead project's page.
    removeScreenshots(slug);
    this.store.deleteProject(slug);
    // The monitor's and cron runner's per-slug state must die with the project —
    // a future project reusing the slug would otherwise inherit an incident
    // flag or a schedule slot.
    this.store.kvSet(DOWN_KEY_PREFIX + slug, '');
    this.store.kvSet(CRON_LAST_PREFIX + slug, '');
    this.store.kvSet(CRON_ALERTED_PREFIX + slug, '');
    // Archive the dumps dir: a future project reusing the freed slug rotates
    // its OWN dumps and must never evict the deleted project's final one
    // ("the dump outlives the project" is a promise, not a default).
    let keptDump = dumpFile;
    if (dumpFile) {
      const stamp = path.basename(dumpFile).replace(/-delete\.sql$/, '');
      const archived = `${paths.backupsDir(slug)}-deleted-${stamp}`;
      try {
        fs.renameSync(paths.backupsDir(slug), archived);
        keptDump = path.join(archived, path.basename(dumpFile));
      } catch { /* keep reporting the original path */ }
    }
    return {
      ok: true, slug,
      summary: `Project ${slug} stopped and removed.` +
        (keptDump ? ` A final database dump is kept at ${hostDisplayPath(keptDump)}.` : ''),
    };
  }

  // --- push-to-deploy (AC-E1) ---

  private async redeployFromPush(slug: string, report: StageReporter): Promise<TaskOutcome> {
    const project = this.store.getProject(slug);
    if (!project) return { ok: false, slug, error: `Project ${slug} not found.` };
    const task = this.store.createTask(slug, 'redeploy', 'git push');
    report('accepted', slug);
    try {
      const commit = await syncFromBare(slug);
      if (!commit) throw new Error('Could not read the pushed commit from the bare repository.');
      // A push with no new commits (or a re-push of the deployed commit) is a no-op.
      if (commit === project.currentCommit && await this.deployEngine.containerRunning(slug)) {
        this.store.finishTask(task.id, 'done', 'already up to date');
        return { ok: true, slug, url: `https://${project.domain}/`, deployed: false, summary: 'Already up to date — the pushed commit is live.' };
      }
      const deployed = await this.deployCommit(project, commit, report);
      this.store.finishTask(task.id, deployed.ok ? 'done' : 'failed', undefined, deployed.error);
      return deployed.ok
        ? { ok: true, slug, url: deployed.url, screenshotPath: deployed.screenshotPath, deployed: true, summary: 'Redeployed from git push.' }
        : { ok: false, slug, error: deployed.error };
    } catch (e) {
      this.store.finishTask(task.id, 'failed', undefined, (e as Error).message);
      return { ok: false, slug, error: (e as Error).message };
    }
  }

  // --- recreate (apply /env changes) ---

  /**
   * Recreate the live container from the CURRENT image — how /env changes are
   * applied. Deliberately NOT the push-redeploy pipeline: no bare-repo sync (an
   * "apply env" tap must never ship someone's undeployed pushed commit), no
   * build, no migrations, and no rollback-pointer shift (a same-commit deploy
   * would overwrite prevImage with the current one, destroying the real
   * rollback target and letting the image GC delete it).
   */
  private async recreateService(slug: string, report: StageReporter): Promise<TaskOutcome> {
    const project = this.store.getProject(slug);
    if (!project) return { ok: false, slug, error: `Project ${slug} not found.` };
    const task = this.store.createTask(slug, 'recreate', 'apply env');
    report('accepted', slug);
    const res = await this.deployEngine.recreate(project, report);
    this.store.finishTask(task.id, res.ok ? 'done' : 'failed', undefined, res.error);
    return res.ok
      ? { ok: true, slug, url: res.url, summary: 'Container recreated with the current environment.' }
      : { ok: false, slug, error: res.error };
  }

  // --- shared pipeline pieces ---

  /** "every 1h" when the just-deployed tree declares a cron job (right after a
   *  successful deploy the working tree IS the deployed commit). */
  private cronNote(slug: string): string | undefined {
    const cfg = readCronConfig(paths.projectDir(slug));
    return cfg ? humanizeInterval(cfg.intervalMs) : undefined;
  }

  /** Agent run + secret scan with ONE corrective retry, then hard fail (AC-B5). */
  private async runAgentWithSecretGuard(
    slug: string,
    instruction: string,
    mode: 'create' | 'edit',
    report: StageReporter,
  ): Promise<{ ok: boolean; summary?: string; error?: string; costUsd?: number }> {
    const project = this.store.getProject(slug)!;
    const dir = paths.projectDir(slug);
    const context = [
      `Project slug: ${slug}. Public URL after deploy: https://${project.domain}/`,
      `Postgres is available; env vars at runtime: ${Object.keys(dbEnvFor(project)).join(', ')}.`,
    ];
    // Owner-set /env vars: the agent gets NAMES only — values are injected
    // into the container at deploy time and never enter the agent's context.
    const envNames = this.store.envNames(slug);
    if (envNames.length) {
      context.push(`Owner-set env vars available at runtime (names only): ${envNames.join(', ')}.`);
    }
    // Layer-2 continuity: hand the agent its last completed change so it has
    // immediate context even before reading CLAUDE.md (cheap, ~1 line).
    const lastDone = this.store.tasksForProject(slug).find((t) => t.status === 'done' && t.summary);
    if (lastDone?.summary) {
      context.push(`Most recent completed change: ${lastDone.summary.slice(0, 500)}`);
    }
    const run = await this.agent.run({ projectDir: dir, instruction, mode, context });
    let costUsd = run.costUsd ?? 0;
    if (!run.ok) return { ok: false, error: run.error, costUsd: costUsd || undefined };

    let findings = scanForSecrets(dir);
    if (findings.length) {
      report('generating', 'hardcoded secrets found, asking the agent to remove them');
      const fixRun = await this.agent.run({
        projectDir: dir,
        mode: 'edit',
        instruction:
          'Security check failed: hardcoded secrets were detected in these files: ' +
          findings.map((f) => `${f.file} (${f.pattern})`).join(', ') +
          '. Remove them and read these values from environment variables instead. Do not change anything else.',
      });
      costUsd += fixRun.costUsd ?? 0;
      if (!fixRun.ok) {
        return { ok: false, error: `Secrets in the code and the automatic fix failed: ${fixRun.error}`, costUsd: costUsd || undefined };
      }
      findings = scanForSecrets(dir);
      if (findings.length) {
        return {
          ok: false,
          error: 'Generated code still contains hardcoded secrets: ' +
            findings.map((f) => f.file).join(', ') + '. Deploy cancelled.',
          costUsd: costUsd || undefined,
        };
      }
    }
    capProjectMemory(slug); // keep CLAUDE.md from growing unbounded (soft, never fails)
    return { ok: true, summary: run.summary, costUsd: costUsd || undefined };
  }

  private async deployCommit(
    project: ProjectMeta,
    commit: string,
    report: StageReporter,
  ): Promise<{ ok: boolean; url?: string; screenshotPath?: string | null; warning?: string; error?: string; checksRun?: number }> {
    this.store.setStatus(project.slug, 'building');
    const res = await this.deployEngine.deploy(project, commit, report);
    if (!res.ok) {
      this.store.setStatus(project.slug, project.currentImage ? 'live' : 'failed');
      return { ok: false, error: res.error };
    }
    this.store.updateProject(project.slug, {
      status: 'live',
      prevCommit: project.currentCommit,
      prevImage: project.currentImage,
      currentCommit: commit,
      currentImage: res.image ?? null,
    });
    // GC per-commit images: keep only the new current and the rollback target.
    await this.deployEngine
      .cleanupImages(project.slug, [res.image, project.currentImage])
      .catch((e) => logger.warn('image gc failed', { slug: project.slug, error: String(e) }));
    return { ok: true, url: res.url, screenshotPath: res.screenshotPath, warning: res.publicWarning, checksRun: res.checksRun };
  }

  // --- startup reconciliation (a daemon restart must not leave ghosts) ---

  /**
   * Called once at startup: fail tasks interrupted by the restart, normalize
   * stuck project statuses (creating/building/deploying → live or failed),
   * refresh post-receive hooks (control token may have rotated) and remove
   * orphaned agent containers. Returns human-readable notes for the owner.
   */
  async reconcileOnStartup(
    docker: Dockerode,
  ): Promise<{ notes: string[]; resumable: Array<{ slug: string; instruction: string }> }> {
    const notes: string[] = [];
    const interrupted = this.store.failInterruptedTasks();
    if (interrupted.length > 0) {
      notes.push(`tasks interrupted by the restart: ${interrupted.length}`);
    }
    for (const p of this.store.listProjects()) {
      if (p.status === 'creating' || p.status === 'building' || p.status === 'deploying') {
        const next = p.currentImage ? 'live' : 'failed';
        this.store.setStatus(p.slug, next);
        // Don't claim "live" if the container isn't actually up — surface it so
        // the owner can /doctor it instead of trusting a stale promotion.
        const running = next === 'live'
          ? await this.deployEngine.containerRunning(p.slug).catch(() => false)
          : false;
        const suffix = next === 'live' && !running ? ' (container down — run /doctor)' : '';
        notes.push(`${p.slug}: status ${p.status} → ${next}${suffix}`);
      }
      // Refresh the post-receive hook AND self-heal a missing/empty/stale bare
      // repo — a create interrupted by a restart (or a since-deleted bare) can
      // leave a live project whose clone/push remote is broken. healBareRepo
      // repopulates it from the working tree when that's a safe fast-forward.
      try {
        const r = await healBareRepo(p.slug, this.controlUrl, this.controlToken);
        if (r.healed) {
          notes.push(`${p.slug}: repaired the clone/push remote (was ${r.before})`);
        } else if (r.before === 'diverged') {
          notes.push(`${p.slug}: git history diverged — run git pull/rebase then push, or /doctor → Repair`);
        }
      } catch (e) {
        logger.warn('bare repo heal failed', { slug: p.slug, error: String(e) });
        notes.push(`${p.slug}: could NOT repair the clone/push remote (${(e as Error).message}) — see /doctor`);
      }
    }
    // An interrupted CREATE whose project row still exists can be resumed from
    // its original instruction — the caller offers the owner a one-tap resume.
    const resumable = interrupted
      .filter((t) => t.kind === 'create' && !!this.store.getProject(t.projectSlug))
      .map((t) => ({ slug: t.projectSlug, instruction: t.instruction }));
    // Stale one-off containers, force-removed: the throwaway agent containers,
    // the privileged host-exec helpers (a self-update's foreground `up -d`
    // recreates the daemon before its own finally can remove the helper), and
    // cron/migration job containers a crash mid-job left behind.
    for (const label of [AGENT_LABEL, HOSTEXEC_LABEL, JOB_LABEL]) {
      try {
        const orphans = await docker.listContainers({ all: true, filters: { label: [label] } });
        for (const c of orphans) {
          await docker.getContainer(c.Id).remove({ force: true }).catch(() => {});
        }
        if (orphans.length) notes.push(`removed stale ${label} containers: ${orphans.length}`);
      } catch (e) {
        logger.warn('container cleanup failed', { label, error: String(e) });
      }
    }
    // Per-run agent networks (agent + credential proxy) a crash left behind —
    // after the containers above, since a network with members can't go.
    try {
      const nets = await docker.listNetworks({ filters: { label: [AGENT_LABEL] } });
      for (const n of nets) await docker.getNetwork(n.Id).remove().catch(() => {});
      if (nets.length) notes.push(`removed stale agent networks: ${nets.length}`);
    } catch (e) {
      logger.warn('network cleanup failed', { error: String(e) });
    }
    return { notes, resumable };
  }

  /**
   * On-demand repair of a project's clone/push remote (the /doctor → "Repair git
   * remote" button). Recreates the bare repo and repopulates it from the working
   * tree when safe — see healBareRepo. Returns what it did, or an error string.
   */
  async repairRepo(
    slug: string,
  ): Promise<{ before: BareRepoState; healed: boolean } | { error: string }> {
    if (!this.store.getProject(slug)) return { error: `Project ${slug} not found.` };
    try {
      return await healBareRepo(slug, this.controlUrl, this.controlToken);
    } catch (e) {
      return { error: (e as Error).message };
    }
  }

  // --- queries used by the gateway ---

  /**
   * Answer a QUESTION about a project (project-room chat). Runs the agent in
   * read-only 'ask' mode and returns its text — NEVER commits or deploys. Runs
   * outside the serialized task queue (no write race), so questions stay snappy
   * even while a deploy is in flight.
   */
  async askProject(slug: string, question: string, history?: string): Promise<{ ok: boolean; answer: string; costUsd?: number }> {
    const project = this.store.getProject(slug);
    if (!project) return { ok: false, answer: `Project ${slug} not found.` };
    const logs = await this.deployEngine.containerLogs(slug, 40).catch(() => '');
    const context = [
      // Prior dialogue first, so a follow-up ("explain what's here") is read in
      // context of what was just shown/asked rather than answered from scratch.
      history ? `Recent conversation in this chat (oldest first); the user may be following up:\n${history}` : '',
      `Project slug: ${slug}. Public URL: https://${project.domain}/`,
      logs ? `Recent container logs (last lines):\n${logs.slice(-2000)}` : '',
    ].filter(Boolean);
    const run = await this.agent.run({
      projectDir: paths.projectDir(slug),
      instruction: question,
      mode: 'ask',
      context,
    });
    return run.ok
      ? { ok: true, answer: run.summary, costUsd: run.costUsd }
      : { ok: false, answer: run.error ?? 'Could not answer the question.' };
  }

  async statusText(slug: string): Promise<string | null> {
    const p = this.store.getProject(slug);
    if (!p) return null;
    const running = await this.deployEngine.containerRunning(slug).catch(() => false);
    const history = await gitLog(slug, 5).catch(() => '(no history)');
    // Fill in the SSH user + public IP so the clone command is (almost)
    // copy-paste — same builder as the 💻 Claude Code flow. '~/.botsman' (NOT
    // the container's /data) when the host path isn't set.
    const hostHome = process.env.BOTSMAN_HOST_DIR ?? '~/.botsman';
    const host = (await serverPublicIp()) ?? '<server>';
    const clone = cloneUrl({ slug, hostHome, host });
    return [
      `*${p.slug}* — ${p.status}${p.status === 'live' && !running ? ' ⚠️ container is down' : ''}`,
      `URL: https://${p.domain}/`,
      `Commit: ${p.currentCommit?.slice(0, 8) ?? '—'}`,
      `Created: ${p.createdAt.slice(0, 16).replace('T', ' ')}`,
      '',
      'Recent commits:',
      '```', history, '```',
      `Clone: \`git clone ${clone}\``,
      'A `git push` redeploys the project automatically.',
    ].join('\n');
  }
}

export const MEMORY_FILE = 'CLAUDE.md';
const MEMORY_MAX_LINES = 300;
const MEMORY_MAX_BYTES = 16 * 1024;

/**
 * Did the agent produce any application files, or just the seeds the
 * orchestrator wrote before it ran (.gitignore, CLAUDE.md)? A tree that is
 * exactly the seeds means the agent created nothing — deploying it would build
 * an empty project. The narrower "no package.json/Dockerfile" case is caught
 * later by the deploy engine with its own clear message.
 */
function agentProducedAppFiles(slug: string, extraSeeds?: string[]): boolean {
  const seeds = new Set(['.git', '.gitignore', MEMORY_FILE]);
  for (const s of extraSeeds ?? []) seeds.add(s); // reference images we dropped in aren't app files
  try {
    return fs.readdirSync(paths.projectDir(slug)).some((name) => !seeds.has(name));
  } catch {
    return false;
  }
}

/**
 * Seed the project's memory file so it exists from the very first agent run
 * (claude -p auto-loads /work/CLAUDE.md). The agent enriches/prunes it per the
 * PROJECT MEMORY system-prompt section; commitAll persists it in git.
 */
function seedProjectMemory(slug: string, description: string): void {
  const file = path.join(paths.projectDir(slug), MEMORY_FILE);
  if (fs.existsSync(file)) return; // never clobber an existing memory
  const body = [
    `# ${slug}`,
    '',
    "Botsman project memory. Auto-loaded into the coding agent's context every run.",
    'Keep it concise and current; never put secrets, credentials or connection strings here.',
    '',
    '## What this service is',
    description.trim() || '(to be filled in)',
    '',
    '## Decisions & constraints',
    '(none yet)',
    '',
    '## Conventions & preferences',
    '(none yet)',
    '',
  ].join('\n');
  try {
    fs.writeFileSync(file, body);
  } catch (e) {
    logger.warn('failed to seed project memory', { slug, error: (e as Error).message });
  }
}

/**
 * Soft cap on memory size: if the agent let CLAUDE.md grow too large, truncate
 * it (never fail the deploy — memory is not safety-critical and self-heals when
 * the agent re-curates next run).
 */
function capProjectMemory(slug: string): void {
  const file = path.join(paths.projectDir(slug), MEMORY_FILE);
  try {
    if (!fs.existsSync(file)) return;
    const content = fs.readFileSync(file, 'utf8');
    const lines = content.split('\n');
    if (content.length <= MEMORY_MAX_BYTES && lines.length <= MEMORY_MAX_LINES) return;
    const trimmed = lines.slice(0, MEMORY_MAX_LINES).join('\n').slice(0, MEMORY_MAX_BYTES);
    fs.writeFileSync(file, trimmed + '\n\n<!-- truncated by botsman: keep CLAUDE.md concise -->\n');
    logger.warn('project memory truncated', { slug, lines: lines.length, bytes: content.length });
  } catch (e) {
    logger.warn('failed to cap project memory', { slug, error: (e as Error).message });
  }
}
