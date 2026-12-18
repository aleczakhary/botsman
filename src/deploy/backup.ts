import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../paths.js';
import { logger } from '../logger.js';
import type { PostgresAdmin } from './postgres.js';

/**
 * Data-safety contract: never destroy or mutate a project's database without a
 * local dump first. Every destructive path (delete, rollback, migrations) takes
 * a pg_dump into ~/.botsman/backups/<slug>/ before touching anything; a real
 * dump failure ABORTS the operation (the caller reports it), because "we tried"
 * is not a safety net. Dumps are rotated per project so disk use stays bounded.
 *
 * Restore (documented in docs/install.md): pipe a dump back through psql in the
 * postgres container. Rollback intentionally does NOT auto-restore — reverting
 * data is a decision only the owner can make.
 */

/** Why a dump was taken — part of the file name so the owner can tell a
 *  pre-delete snapshot from a pre-migration one at a glance. */
export type BackupReason = 'delete' | 'rollback' | 'migrate';

/** Newest dumps kept per project; older ones are removed after each new dump. */
export const BACKUP_KEEP = 5;

/** `2026-07-02T15-04-05-delete.sql` — ISO stamp with fs-safe separators, so
 *  lexicographic order IS chronological order (rotation relies on this). */
export function backupFileName(reason: BackupReason, now = new Date()): string {
  const stamp = now.toISOString().slice(0, 19).replace(/:/g, '-');
  return `${stamp}-${reason}.sql`;
}

/** Remove all but the newest `keep` dumps in `dir` (by file name — the ISO
 *  stamp makes name order chronological). Missing dir is a no-op. */
export function rotateBackups(dir: string, keep = BACKUP_KEEP): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.sql'));
  } catch {
    return;
  }
  names.sort(); // ISO-stamped names: ascending = oldest first
  for (const stale of names.slice(0, Math.max(0, names.length - keep))) {
    try {
      fs.unlinkSync(path.join(dir, stale));
    } catch (e) {
      logger.warn('backup rotation failed', { dir, file: stale, error: (e as Error).message });
    }
  }
}

export class ProjectBackup {
  constructor(private pgAdmin: PostgresAdmin, private keep = BACKUP_KEEP) {}

  /**
   * Dump the project's database before a destructive operation. Returns the
   * dump's path, or null when the database doesn't exist yet (a create that
   * failed before the DB was provisioned — nothing to save). THROWS on a real
   * dump/write failure: callers must abort the destructive operation.
   */
  async dump(project: { slug: string; dbName: string }, reason: BackupReason): Promise<string | null> {
    if (!(await this.pgAdmin.databaseExists(project.dbName))) return null;
    const dir = paths.backupsDir(project.slug);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, backupFileName(reason));
    await this.pgAdmin.dumpDatabaseTo(project.dbName, file); // streamed, 0600
    rotateBackups(dir, this.keep);
    logger.info('database dumped', { slug: project.slug, reason, file });
    return file;
  }
}
