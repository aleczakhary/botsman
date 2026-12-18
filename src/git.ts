import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.js';

const execFileP = promisify(execFile);

export const AGENT_COMMIT_PREFIX = 'botsman:';
// safe.directory=*: the root daemon must operate on repos whose files the
// unprivileged agent (uid 1000) created — git would refuse "dubious ownership".
const GIT_AUTHOR = [
  '-c', 'user.name=botsman',
  '-c', 'user.email=botsman@localhost',
  '-c', 'safe.directory=*',
];

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileP('git', [...GIT_AUTHOR, ...args], {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout.trim();
}

export async function initProjectRepo(slug: string): Promise<string> {
  const dir = paths.projectDir(slug);
  fs.mkdirSync(dir, { recursive: true });
  await git(dir, 'init', '-b', 'main');
  // Secrets must never land in the repo (§5).
  fs.writeFileSync(path.join(dir, '.gitignore'), ['.env', 'node_modules/', '*.log', ''].join('\n'));
  return dir;
}

/** Commit everything in the working tree as an agent commit. Returns commit hash or null if nothing changed. */
export async function commitAll(slug: string, message: string, agent = true): Promise<string | null> {
  const dir = paths.projectDir(slug);
  await git(dir, 'add', '-A');
  const status = await git(dir, 'status', '--porcelain');
  if (!status) return null;
  const prefix = agent ? `${AGENT_COMMIT_PREFIX} ` : '';
  await git(dir, 'commit', '-m', `${prefix}${message}`.slice(0, 500));
  return git(dir, 'rev-parse', 'HEAD');
}

export async function headCommit(slug: string): Promise<string | null> {
  try {
    return await git(paths.projectDir(slug), 'rev-parse', 'HEAD');
  } catch {
    return null;
  }
}

export async function checkoutCommit(slug: string, commit: string): Promise<void> {
  const dir = paths.projectDir(slug);
  await git(dir, 'reset', '--hard', commit);
  // Drop untracked leftovers (e.g. from a failed agent run); keep ignored files (.env).
  await git(dir, 'clean', '-fd');
}

/**
 * Roll back to `target` WITHOUT rewriting history (#23 fix): restore that
 * commit's tree into the working tree and record it as a NEW commit on top of
 * HEAD. Unlike reset --hard this never orphans the commits in between — the
 * picker keeps showing them, rolling "forward" works, and a pushed clone never
 * diverges. Returns the new HEAD sha, or null when the tree is already
 * identical (nothing to roll back to). Throws on an unknown commit.
 */
export async function rollbackToCommit(slug: string, target: string): Promise<string | null> {
  const dir = paths.projectDir(slug);
  await git(dir, 'cat-file', '-e', `${target}^{commit}`); // throws on unknown commit
  // Restore the whole tree to target (adds/modifies/deletes), then commit it.
  await git(dir, 'restore', '--source', target, '--staged', '--worktree', '--', '.');
  await git(dir, 'clean', '-fd');
  return commitAll(slug, `rollback to ${target.slice(0, 12)}`);
}

export async function log(slug: string, limit = 10): Promise<string> {
  return git(paths.projectDir(slug), 'log', '--oneline', `-${limit}`);
}

/** Recent commits as structured entries (newest first) — the /rollback picker.
 *  `from` (a commit-ish) lists history from THAT commit down, so the picker can
 *  start at the deployed commit rather than a working tree that's run ahead. */
export async function commits(slug: string, limit = 6, from = 'HEAD'): Promise<Array<{ sha: string; subject: string }>> {
  const out = await git(paths.projectDir(slug), 'log', `--format=%h%x09%s`, `-${limit}`, from);
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha, ...rest] = line.split('\t');
      return { sha, subject: rest.join('\t') };
    });
}

/** A file's content AT a given commit (`git show <commit>:<path>`), or null.
 *  Lets callers read what is actually DEPLOYED rather than the working tree,
 *  which can be ahead after a failed deploy or behind after a rollback. */
export async function fileAtCommit(slug: string, commit: string, filePath: string): Promise<string | null> {
  try {
    return await git(paths.projectDir(slug), 'show', `${commit}:${filePath}`);
  } catch {
    return null; // file absent at that commit, or unknown commit
  }
}

// --- push-to-deploy: bare repo + post-receive hook (EPIC C / AC-E1) ---

/**
 * Creates a bare repo for `git push` from the user's machine. The post-receive
 * hook notifies the daemon's control API, which syncs the working tree and
 * redeploys. The hook carries the control token and is 0700 — other host
 * users must not read it.
 */
export async function ensureBareRepo(slug: string, controlUrl: string, token: string): Promise<string> {
  const bare = paths.bareRepo(slug);
  if (!fs.existsSync(bare)) {
    fs.mkdirSync(bare, { recursive: true });
    await git(bare, 'init', '--bare', '-b', 'main');
  }
  const hook = path.join(bare, 'hooks', 'post-receive');
  fs.writeFileSync(
    hook,
    `#!/bin/sh
# Installed by botsman: notify the daemon that ${slug} received a push.
# The daemon's own bare-repo syncs set BOTSMAN_INTERNAL_PUSH — without this
# guard every agent deploy would echo a phantom push-to-deploy of itself.
[ -n "$BOTSMAN_INTERNAL_PUSH" ] && exit 0
curl -fsS -m 10 -X POST -H "X-Botsman-Token: ${token}" "${controlUrl}/hooks/push/${slug}" || \
  echo "botsman daemon unreachable at ${controlUrl}; deploy will not start" >&2
`,
  );
  fs.chmodSync(hook, 0o700);
  return bare;
}

/**
 * Pick up commits the user pushed while no deploy was running, BEFORE an agent
 * task starts — shrinks the window in which syncToBare's force-push could
 * discard manual work. Returns 'diverged' when histories conflict; the caller
 * must abort the task and tell the user.
 */
export async function syncFromBareIfAhead(slug: string): Promise<'none' | 'fast-forwarded' | 'diverged'> {
  const dir = paths.projectDir(slug);
  const bare = paths.bareRepo(slug);
  if (!fs.existsSync(bare)) return 'none';
  try {
    await git(dir, 'fetch', bare, 'main');
  } catch {
    return 'none'; // empty bare repo
  }
  const head = await git(dir, 'rev-parse', 'HEAD');
  const fetched = await git(dir, 'rev-parse', 'FETCH_HEAD');
  if (head === fetched) return 'none';
  try {
    await git(dir, 'merge-base', '--is-ancestor', 'HEAD', 'FETCH_HEAD');
    await git(dir, 'reset', '--hard', 'FETCH_HEAD');
    await git(dir, 'clean', '-fd');
    return 'fast-forwarded';
  } catch {
    try {
      await git(dir, 'merge-base', '--is-ancestor', 'FETCH_HEAD', 'HEAD');
      return 'none'; // bare is behind; syncToBare will fast-forward it later
    } catch {
      return 'diverged';
    }
  }
}

/**
 * State of the push-to-deploy bare repo relative to the working tree — the
 * thing `git clone`/`git push` actually talk to. Drives /doctor's git check and
 * the self-heal decision (only `missing`/`invalid`/`empty`/`behind` are safe to
 * repopulate from the tree; `ahead` means the user pushed commits the tree
 * hasn't picked up yet, so force-pushing over it would be data-loss).
 */
export type BareRepoState =
  | 'missing' // repos/<slug>.git does not exist — clone fails outright
  | 'invalid' // the directory exists but isn't a usable bare repo (partial/corrupt)
  | 'empty' // valid bare repo but no main branch — a clone would have no code
  | 'in-sync' // bare main == working tree HEAD
  | 'behind' // bare main is an ancestor of HEAD — a clone would miss deployed code
  | 'ahead' // HEAD is an ancestor of bare main — user pushed; a deploy is pending
  | 'diverged' // histories share no ancestor line — needs a manual pull/rebase
  | 'no-tree'; // working tree has no commits yet (pre-agent) — nothing to clone

/**
 * Classify the bare repo against the working tree. Read-only (only writes
 * FETCH_HEAD via a fetch, like syncFromBareIfAhead). Never throws — an
 * unreadable bare comes back as 'missing'/'invalid' so callers can repair it.
 */
export async function bareRepoStatus(slug: string): Promise<BareRepoState> {
  const dir = paths.projectDir(slug);
  const bare = paths.bareRepo(slug);
  if (!fs.existsSync(bare)) return 'missing';
  try {
    await git(bare, 'rev-parse', '--is-bare-repository');
  } catch {
    return 'invalid'; // exists but not a git bare repo (e.g. a half-created dir)
  }
  try {
    await git(bare, 'rev-parse', '--verify', 'refs/heads/main');
  } catch {
    return 'empty'; // valid bare, but nothing on main yet
  }
  const treeHead = await headCommit(slug);
  if (!treeHead) return 'no-tree';
  let fetched: string;
  try {
    await git(dir, 'fetch', bare, 'main');
    fetched = await git(dir, 'rev-parse', 'FETCH_HEAD');
  } catch {
    return 'empty'; // couldn't read bare's main into the tree — treat as unpopulated
  }
  if (treeHead === fetched) return 'in-sync';
  try {
    await git(dir, 'merge-base', '--is-ancestor', fetched, 'HEAD');
    return 'behind'; // bare is an ancestor of HEAD → the tree is ahead of bare
  } catch { /* not an ancestor */ }
  try {
    await git(dir, 'merge-base', '--is-ancestor', 'HEAD', fetched);
    return 'ahead'; // HEAD is an ancestor of bare → bare is ahead (pending deploy)
  } catch { /* not an ancestor */ }
  return 'diverged';
}

/**
 * Self-heal the clone/push remote: (re)create the bare repo and its post-receive
 * hook, then repopulate it from the working tree — but ONLY when that's a safe
 * fast-forward (bare missing/invalid/empty/behind). Never force-pushes over a
 * bare that is AHEAD of the tree: that would discard a `git push` the tree
 * hasn't synced yet. `diverged` is likewise left for the user to pull/rebase.
 */
export async function healBareRepo(
  slug: string,
  controlUrl: string,
  token: string,
): Promise<{ before: BareRepoState; healed: boolean }> {
  const before = await bareRepoStatus(slug).catch(() => 'missing' as BareRepoState);
  // A partial/corrupt bare (no hooks/ dir) would make ensureBareRepo's hook
  // write throw — clear it so the re-init below starts from a clean slate.
  if (before === 'invalid') {
    fs.rmSync(paths.bareRepo(slug), { recursive: true, force: true });
  }
  await ensureBareRepo(slug, controlUrl, token);
  const repopulate =
    before === 'missing' || before === 'invalid' || before === 'empty' || before === 'behind';
  if (repopulate && (await headCommit(slug))) {
    await syncToBare(slug);
    return { before, healed: true };
  }
  return { before, healed: false };
}

/** Push the working tree's main to the bare repo so clones see agent commits. */
export async function syncToBare(slug: string): Promise<void> {
  const dir = paths.projectDir(slug);
  const bare = paths.bareRepo(slug);
  if (!fs.existsSync(bare)) return;
  // BOTSMAN_INTERNAL_PUSH: the post-receive hook must NOT treat our own sync
  // as a user push (it would echo a redeploy of the commit just deployed).
  await execFileP('git', [...GIT_AUTHOR, 'push', '--force', bare, 'main'], {
    cwd: dir,
    maxBuffer: 10 * 1024 * 1024,
    env: { ...process.env, BOTSMAN_INTERNAL_PUSH: '1' },
  });
}

/**
 * Pull pushed changes from the bare repo into the working tree (post-receive flow).
 *
 * A blind `reset --hard FETCH_HEAD` is data-loss when the WORKING TREE is ahead
 * of bare — e.g. an agent committed its own work that was never syncToBare'd
 * (the silent-no-deploy bug leaves exactly this state). Resetting there would
 * throw those commits away and re-serve stale code. So: if bare is an ancestor
 * of HEAD (tree ahead), advance bare and KEEP the tree; otherwise take bare's
 * HEAD as before (the normal push-to-deploy case, and the rare diverged case).
 */
export async function syncFromBare(slug: string): Promise<string | null> {
  const dir = paths.projectDir(slug);
  const bare = paths.bareRepo(slug);
  await git(dir, 'fetch', bare, 'main');
  const head = await git(dir, 'rev-parse', 'HEAD').catch(() => null);
  const fetched = await git(dir, 'rev-parse', 'FETCH_HEAD');
  if (head === fetched) return head;
  if (head) {
    try {
      // bare (FETCH_HEAD) is an ancestor of HEAD → the tree has commits bare
      // lacks. Don't reset backwards; push forward so bare matches the tree.
      await git(dir, 'merge-base', '--is-ancestor', 'FETCH_HEAD', 'HEAD');
      await syncToBare(slug);
      return head;
    } catch {
      // Not an ancestor → bare is ahead (normal push) or histories diverged.
    }
  }
  await git(dir, 'reset', '--hard', 'FETCH_HEAD');
  return headCommit(slug);
}
