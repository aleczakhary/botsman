import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backupFileName, rotateBackups, ProjectBackup, BACKUP_KEEP } from '../src/deploy/backup.js';
import { paths, hostDisplayPath } from '../src/paths.js';
import type { PostgresAdmin } from '../src/deploy/postgres.js';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'botsman-backup-'));
  process.env.BOTSMAN_HOME = home;
});
afterEach(() => {
  delete process.env.BOTSMAN_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('backupFileName', () => {
  it('is an fs-safe ISO stamp + reason, so name order is time order', () => {
    const name = backupFileName('delete', new Date('2026-07-02T15:04:05Z'));
    expect(name).toBe('2026-07-02T15-04-05-delete.sql');
    const later = backupFileName('migrate', new Date('2026-07-02T15:04:06Z'));
    expect([name, later].sort()).toEqual([name, later]);
  });
});

describe('rotateBackups', () => {
  it('keeps only the newest N dumps (by name = by time)', () => {
    const dir = path.join(home, 'rot');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 1; i <= 8; i++) {
      fs.writeFileSync(path.join(dir, `2026-07-0${i}T00-00-00-delete.sql`), 'x');
    }
    rotateBackups(dir, 5);
    const left = fs.readdirSync(dir).sort();
    expect(left).toHaveLength(5);
    expect(left[0]).toContain('2026-07-04'); // 1..3 rotated away
  });
  it('ignores non-.sql files and a missing dir', () => {
    const dir = path.join(home, 'rot2');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'README.txt'), 'keep me');
    rotateBackups(dir, 0);
    expect(fs.existsSync(path.join(dir, 'README.txt'))).toBe(true);
    expect(() => rotateBackups(path.join(home, 'nope'))).not.toThrow();
  });
});

function fakePg(overrides: Partial<Record<'databaseExists' | 'dumpDatabaseTo', unknown>> = {}): PostgresAdmin {
  return {
    databaseExists: async () => true,
    dumpDatabaseTo: async (_db: string, file: string) =>
      void fs.writeFileSync(file, '-- PostgreSQL database dump\nCREATE TABLE t ();\n'),
    ...overrides,
  } as unknown as PostgresAdmin;
}

describe('ProjectBackup.dump', () => {
  const project = { slug: 'todo', dbName: 'app_todo' };

  it('writes the dump under backups/<slug>/ and returns its path', async () => {
    const backup = new ProjectBackup(fakePg());
    const file = await backup.dump(project, 'delete');
    expect(file).not.toBeNull();
    expect(file!.startsWith(paths.backupsDir('todo'))).toBe(true);
    expect(fs.readFileSync(file!, 'utf8')).toContain('CREATE TABLE');
  });

  it('returns null (and writes nothing) when the database does not exist', async () => {
    const backup = new ProjectBackup(fakePg({ databaseExists: async () => false }));
    expect(await backup.dump(project, 'delete')).toBeNull();
    expect(fs.existsSync(paths.backupsDir('todo'))).toBe(false);
  });

  it('throws on a real dump failure — callers must abort the destructive op', async () => {
    const backup = new ProjectBackup(fakePg({
      dumpDatabaseTo: async () => { throw new Error('pg_dump failed (1): boom'); },
    }));
    await expect(backup.dump(project, 'rollback')).rejects.toThrow('pg_dump failed');
  });

  it('rotates old dumps after each new one', async () => {
    const backup = new ProjectBackup(fakePg(), 2);
    const dir = paths.backupsDir('todo');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '2020-01-01T00-00-00-delete.sql'), 'old');
    fs.writeFileSync(path.join(dir, '2020-01-02T00-00-00-delete.sql'), 'old');
    await backup.dump(project, 'migrate');
    const left = fs.readdirSync(dir).sort();
    expect(left).toHaveLength(2);
    expect(left[0]).toBe('2020-01-02T00-00-00-delete.sql'); // oldest rotated away
  });

  it('default retention is sane', () => {
    expect(BACKUP_KEEP).toBeGreaterThanOrEqual(3);
  });
});

describe('hostDisplayPath', () => {
  afterEach(() => { delete process.env.BOTSMAN_HOST_DIR; });

  it('maps a daemon-side path under BOTSMAN_HOME to the host-side dir', () => {
    process.env.BOTSMAN_HOST_DIR = '/home/john_doe/.botsman';
    expect(hostDisplayPath(path.join(home, 'backups', 'todo')))
      .toBe('/home/john_doe/.botsman/backups/todo');
    expect(hostDisplayPath(home)).toBe('/home/john_doe/.botsman');
  });

  it('defaults to ~/.botsman when BOTSMAN_HOST_DIR is unset', () => {
    expect(hostDisplayPath(path.join(home, 'backups'))).toBe('~/.botsman/backups');
  });

  it('passes non-home paths through unchanged (incl. a sibling prefix)', () => {
    expect(hostDisplayPath('/var/log/x')).toBe('/var/log/x');
    expect(hostDisplayPath(home + '-other/file')).toBe(home + '-other/file'); // prefix, not under home
  });
});
