import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { latestScreenshot, removeScreenshots } from '../src/deploy/screenshot.js';
import { paths } from '../src/paths.js';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'botsman-shot-'));
  process.env.BOTSMAN_HOME = home;
  fs.mkdirSync(paths.screenshotsDir(), { recursive: true });
});
afterEach(() => {
  delete process.env.BOTSMAN_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('latestScreenshot', () => {
  it('returns the newest shot for the slug', () => {
    fs.writeFileSync(path.join(paths.screenshotsDir(), 'todo-1000.png'), 'a');
    fs.writeFileSync(path.join(paths.screenshotsDir(), 'todo-2000.png'), 'b');
    expect(latestScreenshot('todo')).toBe(path.join(paths.screenshotsDir(), 'todo-2000.png'));
  });

  it('never lets "todo" pick up "todo-list" shots (exact pattern, not prefix)', () => {
    fs.writeFileSync(path.join(paths.screenshotsDir(), 'todo-list-9999.png'), 'x');
    expect(latestScreenshot('todo')).toBeNull();
    expect(latestScreenshot('todo-list')).toBe(path.join(paths.screenshotsDir(), 'todo-list-9999.png'));
  });

  it('removeScreenshots deletes only the slug\'s shots (delete must not leave stale share material)', () => {
    fs.writeFileSync(path.join(paths.screenshotsDir(), 'todo-1000.png'), 'a');
    fs.writeFileSync(path.join(paths.screenshotsDir(), 'todo-list-1000.png'), 'b');
    removeScreenshots('todo');
    expect(latestScreenshot('todo')).toBeNull();
    expect(latestScreenshot('todo-list')).not.toBeNull(); // untouched
  });

  it('returns null with no shots or no directory', () => {
    expect(latestScreenshot('nope')).toBeNull();
    fs.rmSync(paths.screenshotsDir(), { recursive: true, force: true });
    expect(latestScreenshot('todo')).toBeNull();
  });
});
