import os from 'node:os';
import path from 'node:path';

/**
 * All Botsman state lives under one root (default ~/.botsman), overridable via
 * BOTSMAN_HOME — used by the Docker image (mounted volume) and by tests.
 */
export function botsmanHome(): string {
  return process.env.BOTSMAN_HOME ?? path.join(os.homedir(), '.botsman');
}

export const paths = {
  home: () => botsmanHome(),
  configFile: () => path.join(botsmanHome(), 'config.json'),
  dbFile: () => path.join(botsmanHome(), 'botsman.db'),
  projectsDir: () => path.join(botsmanHome(), 'projects'),
  reposDir: () => path.join(botsmanHome(), 'repos'),
  logsDir: () => path.join(botsmanHome(), 'logs'),
  screenshotsDir: () => path.join(botsmanHome(), 'screenshots'),
  projectDir: (slug: string) => path.join(botsmanHome(), 'projects', slug),
  bareRepo: (slug: string) => path.join(botsmanHome(), 'repos', `${slug}.git`),
  backupsDir: (slug: string) => path.join(botsmanHome(), 'backups', slug),
};

/**
 * Map a daemon-side path under BOTSMAN_HOME to the host-side path the owner
 * actually sees (compose mounts host ${BOTSMAN_HOST_DIR:-~/.botsman} at /data).
 * Used wherever a path is shown in chat (backup locations); non-home paths
 * pass through unchanged.
 */
export function hostDisplayPath(p: string): string {
  const home = botsmanHome();
  const hostHome = process.env.BOTSMAN_HOST_DIR ?? '~/.botsman';
  return p === home || p.startsWith(home + path.sep) ? hostHome + p.slice(home.length) : p;
}
