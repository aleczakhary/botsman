import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  initProjectRepo, commitAll, headCommit, checkoutCommit,
  ensureBareRepo, syncToBare, syncFromBare, syncFromBareIfAhead, AGENT_COMMIT_PREFIX,
  commits, rollbackToCommit, bareRepoStatus, healBareRepo,
} from '../src/git.js';
import { paths } from '../src/paths.js';

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'botsman-git-'));
  process.env.BOTSMAN_HOME = home;
});
afterEach(() => {
  delete process.env.BOTSMAN_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('project git lifecycle (EPIC C)', () => {
  it('init creates repo with .gitignore covering .env', async () => {
    const dir = await initProjectRepo('todo');
    expect(fs.existsSync(path.join(dir, '.git'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8')).toContain('.env');
  });

  it('agent commits are prefixed, manual ones are not', async () => {
    const dir = await initProjectRepo('todo');
    fs.writeFileSync(path.join(dir, 'a.js'), 'console.log(1)');
    const c1 = await commitAll('todo', 'сделай todo сервис');
    expect(c1).toMatch(/^[0-9a-f]{40}$/);
    const subject = execFileSync('git', ['log', '-1', '--format=%s'], { cwd: dir }).toString().trim();
    expect(subject.startsWith(AGENT_COMMIT_PREFIX)).toBe(true);
  });

  it('commitAll returns null when nothing changed', async () => {
    const dir = await initProjectRepo('todo');
    fs.writeFileSync(path.join(dir, 'a.js'), 'x');
    await commitAll('todo', 'first');
    expect(await commitAll('todo', 'noop')).toBeNull();
  });

  it('checkoutCommit restores state and drops untracked leftovers', async () => {
    const dir = await initProjectRepo('todo');
    fs.writeFileSync(path.join(dir, 'a.js'), 'v1');
    const c1 = (await commitAll('todo', 'v1'))!;
    fs.writeFileSync(path.join(dir, 'a.js'), 'v2');
    fs.writeFileSync(path.join(dir, 'junk.tmp'), 'leftover');
    await commitAll('todo', 'v2');
    await checkoutCommit('todo', c1);
    expect(fs.readFileSync(path.join(dir, 'a.js'), 'utf8')).toBe('v1');
    expect(fs.existsSync(path.join(dir, 'junk.tmp'))).toBe(false);
    expect(await headCommit('todo')).toBe(c1);
  });

  it('bare repo round-trip: agent → bare → clone → push → working tree (AC-E1)', async () => {
    const dir = await initProjectRepo('todo');
    fs.writeFileSync(path.join(dir, 'a.js'), 'v1');
    await commitAll('todo', 'v1');
    const bare = await ensureBareRepo('todo', 'http://127.0.0.1:8366', 'sekret');
    await syncToBare('todo');

    // post-receive hook installed, executable, owner-only, carries the token
    const hook = path.join(bare, 'hooks', 'post-receive');
    expect(fs.statSync(hook).mode & 0o111).toBeTruthy();
    expect(fs.statSync(hook).mode & 0o077).toBe(0); // not readable by group/other
    const hookBody = fs.readFileSync(hook, 'utf8');
    expect(hookBody).toContain('/hooks/push/todo');
    expect(hookBody).toContain('X-Botsman-Token: sekret');
    // the daemon's own syncs must not echo a phantom push-to-deploy
    expect(hookBody).toContain('BOTSMAN_INTERNAL_PUSH');

    // user clones, commits, pushes
    const clone = path.join(home, 'clone');
    execFileSync('git', ['clone', '-q', bare, clone]);
    fs.writeFileSync(path.join(clone, 'manual.js'), 'manual change');
    const env = { ...process.env, GIT_AUTHOR_NAME: 'u', GIT_AUTHOR_EMAIL: 'u@x', GIT_COMMITTER_NAME: 'u', GIT_COMMITTER_EMAIL: 'u@x' };
    execFileSync('git', ['add', '-A'], { cwd: clone, env });
    execFileSync('git', ['commit', '-qm', 'manual: add file'], { cwd: clone, env });
    execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: clone, env });

    // daemon syncs working tree from bare
    const head = await syncFromBare('todo');
    expect(fs.existsSync(path.join(paths.projectDir('todo'), 'manual.js'))).toBe(true);
    const subjects = execFileSync('git', ['log', '--format=%s'], { cwd: dir }).toString();
    expect(subjects).toContain('manual: add file');
    expect(subjects).toContain('botsman: v1');
    expect(head).toMatch(/^[0-9a-f]{40}$/);
  });

  it('syncFromBare keeps working-tree commits that bare lacks (no data loss on redeploy)', async () => {
    // The silent-no-deploy state: an agent committed its work but it was never
    // syncToBare'd, so the WORKING TREE is ahead of bare. A blind reset --hard
    // would discard that commit and re-serve stale code; syncFromBare must not.
    const dir = await initProjectRepo('todo');
    fs.writeFileSync(path.join(dir, 'a.js'), 'v1');
    await commitAll('todo', 'v1');
    await ensureBareRepo('todo', 'http://127.0.0.1:8366', 'tok');
    await syncToBare('todo'); // bare == v1

    const env = { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x' };
    fs.writeFileSync(path.join(dir, 'footer.js'), 'built with botsman');
    execFileSync('git', ['add', '-A'], { cwd: dir, env });
    execFileSync('git', ['commit', '-qm', 'agent: footer'], { cwd: dir, env });
    const ahead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir }).toString().trim();

    const head = await syncFromBare('todo');

    // The footer commit survives — HEAD is unchanged, not reset back to bare.
    expect(head).toBe(ahead);
    expect(await headCommit('todo')).toBe(ahead);
    expect(fs.existsSync(path.join(dir, 'footer.js'))).toBe(true);
    // ...and bare was fast-forwarded to match, so a fresh clone sees the footer.
    const clone = path.join(home, 'clone-ahead');
    execFileSync('git', ['clone', '-q', paths.bareRepo('todo'), clone]);
    expect(fs.existsSync(path.join(clone, 'footer.js'))).toBe(true);
  });

  it('syncFromBare still pulls bare forward on a normal push (bare ahead)', async () => {
    const dir = await initProjectRepo('todo');
    fs.writeFileSync(path.join(dir, 'a.js'), 'v1');
    await commitAll('todo', 'v1');
    const bare = await ensureBareRepo('todo', 'http://127.0.0.1:8366', 'tok');
    await syncToBare('todo');

    // User pushes a commit the working tree hasn't seen (bare ahead).
    const clone = path.join(home, 'clone-push');
    const env = { ...process.env, GIT_AUTHOR_NAME: 'u', GIT_AUTHOR_EMAIL: 'u@x', GIT_COMMITTER_NAME: 'u', GIT_COMMITTER_EMAIL: 'u@x' };
    execFileSync('git', ['clone', '-q', bare, clone]);
    fs.writeFileSync(path.join(clone, 'pushed.js'), 'user work');
    execFileSync('git', ['add', '-A'], { cwd: clone, env });
    execFileSync('git', ['commit', '-qm', 'manual: user work'], { cwd: clone, env });
    execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: clone, env });

    await syncFromBare('todo');
    expect(fs.existsSync(path.join(dir, 'pushed.js'))).toBe(true);
  });

  it('syncFromBareIfAhead fast-forwards user pushes before an agent task', async () => {
    const dir = await initProjectRepo('todo');
    fs.writeFileSync(path.join(dir, 'a.js'), 'v1');
    await commitAll('todo', 'v1');
    const bare = await ensureBareRepo('todo', 'http://127.0.0.1:8366', 'tok');
    await syncToBare('todo');

    expect(await syncFromBareIfAhead('todo')).toBe('none');

    // user pushes a commit the daemon hasn't seen
    const clone = path.join(home, 'clone-ff');
    const env = { ...process.env, GIT_AUTHOR_NAME: 'u', GIT_AUTHOR_EMAIL: 'u@x', GIT_COMMITTER_NAME: 'u', GIT_COMMITTER_EMAIL: 'u@x' };
    execFileSync('git', ['clone', '-q', bare, clone]);
    fs.writeFileSync(path.join(clone, 'pushed.js'), 'user work');
    execFileSync('git', ['add', '-A'], { cwd: clone, env });
    execFileSync('git', ['commit', '-qm', 'manual: user work'], { cwd: clone, env });
    execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: clone, env });

    expect(await syncFromBareIfAhead('todo')).toBe('fast-forwarded');
    expect(fs.existsSync(path.join(dir, 'pushed.js'))).toBe(true);
  });
});

describe('commits (the /rollback picker)', () => {
  it('returns structured newest-first entries', async () => {
    const slug = 'picker-test';
    await initProjectRepo(slug);
    fs.writeFileSync(path.join(paths.projectDir(slug), 'a.txt'), '1');
    await commitAll(slug, 'first change');
    fs.writeFileSync(path.join(paths.projectDir(slug), 'a.txt'), '2');
    await commitAll(slug, 'second change');
    const list = await commits(slug, 5);
    expect(list.length).toBeGreaterThanOrEqual(2);
    expect(list[0].subject).toContain('second change');
    expect(list[0].sha).toMatch(/^[0-9a-f]{7,}$/);
  });
});

describe('rollbackToCommit (history-preserving rollback #23)', () => {
  it('restores an old tree as a NEW commit, keeping every commit reachable', async () => {
    const { execFileSync } = await import('node:child_process');
    const slug = 'rb-history';
    await initProjectRepo(slug);
    const dir = paths.projectDir(slug);
    fs.writeFileSync(path.join(dir, 'app.js'), 'v1');
    const v1 = await commitAll(slug, 'v1');
    fs.writeFileSync(path.join(dir, 'app.js'), 'v2');
    const v2 = await commitAll(slug, 'v2');

    const rolled = await rollbackToCommit(slug, v1!);
    expect(rolled).not.toBeNull();
    expect(rolled).not.toBe(v1);        // a NEW commit, not a reset to v1
    expect(rolled).toBe(await headCommit(slug));
    // The working tree matches v1…
    expect(fs.readFileSync(path.join(dir, 'app.js'), 'utf8')).toBe('v1');
    // …and BOTH v1 and v2 are still in the log (nothing orphaned).
    const log = execFileSync('git', ['log', '--format=%H'], { cwd: dir }).toString();
    expect(log).toContain(v1);
    expect(log).toContain(v2);
  });

  it('returns null when the tree already matches (nothing to roll back to)', async () => {
    const slug = 'rb-noop';
    await initProjectRepo(slug);
    fs.writeFileSync(path.join(paths.projectDir(slug), 'a.js'), 'x');
    const c1 = await commitAll(slug, 'c1');
    expect(await rollbackToCommit(slug, c1!)).toBeNull();
  });

  it('throws on an unknown commit', async () => {
    const slug = 'rb-bad';
    await initProjectRepo(slug);
    fs.writeFileSync(path.join(paths.projectDir(slug), 'a.js'), 'x');
    await commitAll(slug, 'c1');
    await expect(rollbackToCommit(slug, 'deadbee')).rejects.toThrow();
  });
});

describe('bare repo status + self-heal (missing/empty/stale clone remote)', () => {
  const CTRL = 'http://127.0.0.1:8366';
  const pushEnv = { ...process.env, GIT_AUTHOR_NAME: 'u', GIT_AUTHOR_EMAIL: 'u@x', GIT_COMMITTER_NAME: 'u', GIT_COMMITTER_EMAIL: 'u@x' };

  async function treeWithCommit(): Promise<string> {
    const dir = await initProjectRepo('todo');
    fs.writeFileSync(path.join(dir, 'a.js'), 'v1');
    await commitAll('todo', 'v1');
    return dir;
  }

  it('reports missing when the bare repo does not exist', async () => {
    await treeWithCommit();
    expect(await bareRepoStatus('todo')).toBe('missing');
  });

  it('reports empty for a bare repo with no main branch', async () => {
    await treeWithCommit();
    await ensureBareRepo('todo', CTRL, 'tok'); // init --bare, nothing pushed
    expect(await bareRepoStatus('todo')).toBe('empty');
  });

  it('reports in-sync / behind / ahead against the working tree', async () => {
    const dir = await treeWithCommit();
    await ensureBareRepo('todo', CTRL, 'tok');
    await syncToBare('todo');
    expect(await bareRepoStatus('todo')).toBe('in-sync');

    // Agent commits again but never syncs → tree ahead, bare behind.
    fs.writeFileSync(path.join(dir, 'b.js'), 'v2');
    await commitAll('todo', 'v2');
    expect(await bareRepoStatus('todo')).toBe('behind');
    await syncToBare('todo');
    expect(await bareRepoStatus('todo')).toBe('in-sync');

    // User pushes a commit the tree hasn't picked up → bare ahead.
    const clone = path.join(home, 'clone-ahead');
    execFileSync('git', ['clone', '-q', paths.bareRepo('todo'), clone]);
    fs.writeFileSync(path.join(clone, 'pushed.js'), 'user work');
    execFileSync('git', ['add', '-A'], { cwd: clone, env: pushEnv });
    execFileSync('git', ['commit', '-qm', 'manual: user work'], { cwd: clone, env: pushEnv });
    execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: clone, env: pushEnv });
    expect(await bareRepoStatus('todo')).toBe('ahead');
  });

  it('heals a MISSING bare repo from the working tree (the troupe-os bug)', async () => {
    await treeWithCommit();
    expect(fs.existsSync(paths.bareRepo('todo'))).toBe(false);

    const res = await healBareRepo('todo', CTRL, 'tok');
    expect(res).toEqual({ before: 'missing', healed: true });

    // A fresh clone now carries the agent's code — not an empty repo.
    const clone = path.join(home, 'clone-healed');
    execFileSync('git', ['clone', '-q', paths.bareRepo('todo'), clone]);
    expect(fs.existsSync(path.join(clone, 'a.js'))).toBe(true);
    expect(await bareRepoStatus('todo')).toBe('in-sync');
  });

  it('heals an EMPTY bare repo (reconcile created it but never populated)', async () => {
    await treeWithCommit();
    await ensureBareRepo('todo', CTRL, 'tok'); // empty, exactly what the old reconcile left
    const res = await healBareRepo('todo', CTRL, 'tok');
    expect(res).toEqual({ before: 'empty', healed: true });
    const clone = path.join(home, 'clone-empty-healed');
    execFileSync('git', ['clone', '-q', paths.bareRepo('todo'), clone]);
    expect(fs.existsSync(path.join(clone, 'a.js'))).toBe(true);
  });

  it('heals an INVALID bare dir by re-initialising it', async () => {
    await treeWithCommit();
    fs.mkdirSync(paths.bareRepo('todo'), { recursive: true });
    fs.writeFileSync(path.join(paths.bareRepo('todo'), 'garbage'), 'not a git repo');
    expect(await bareRepoStatus('todo')).toBe('invalid');

    const res = await healBareRepo('todo', CTRL, 'tok');
    expect(res).toEqual({ before: 'invalid', healed: true });
    const clone = path.join(home, 'clone-invalid-healed');
    execFileSync('git', ['clone', '-q', paths.bareRepo('todo'), clone]);
    expect(fs.existsSync(path.join(clone, 'a.js'))).toBe(true);
  });

  it('does NOT force-push over a bare that is ahead of the tree (no data loss)', async () => {
    await treeWithCommit();
    await ensureBareRepo('todo', CTRL, 'tok');
    await syncToBare('todo');

    // User pushes work the daemon's tree hasn't synced — bare is ahead.
    const clone = path.join(home, 'clone-guard');
    execFileSync('git', ['clone', '-q', paths.bareRepo('todo'), clone]);
    fs.writeFileSync(path.join(clone, 'pushed.js'), 'precious user work');
    execFileSync('git', ['add', '-A'], { cwd: clone, env: pushEnv });
    execFileSync('git', ['commit', '-qm', 'manual: user work'], { cwd: clone, env: pushEnv });
    execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: clone, env: pushEnv });

    const res = await healBareRepo('todo', CTRL, 'tok');
    expect(res).toEqual({ before: 'ahead', healed: false });

    // The user's pushed commit is still in the bare — heal left it untouched.
    const verify = path.join(home, 'clone-guard-verify');
    execFileSync('git', ['clone', '-q', paths.bareRepo('todo'), verify]);
    expect(fs.existsSync(path.join(verify, 'pushed.js'))).toBe(true);
  });

  it('refreshes the post-receive hook when the bare is already in sync', async () => {
    await treeWithCommit();
    await ensureBareRepo('todo', CTRL, 'oldtoken');
    await syncToBare('todo');
    const res = await healBareRepo('todo', CTRL, 'newtoken');
    expect(res).toEqual({ before: 'in-sync', healed: false });
    const hook = fs.readFileSync(path.join(paths.bareRepo('todo'), 'hooks', 'post-receive'), 'utf8');
    expect(hook).toContain('X-Botsman-Token: newtoken'); // token rotation still applied
  });
});
