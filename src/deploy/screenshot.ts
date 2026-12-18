import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../paths.js';
import { logger } from '../logger.js';

/**
 * AC-B3: screenshot of the real deployed page via headless Chromium.
 * Hits the container directly over the project network — works even before
 * public DNS propagates. Failure to screenshot never fails a deploy.
 */
/**
 * Newest stored screenshot for a project, or null. Exact-match on the
 * `<slug>-<ms>.png` pattern — a bare prefix test would let "todo" pick up
 * "todo-list" shots. Millisecond stamps are fixed-width for centuries, so
 * lexicographic max = newest (single pass, no sort — the dir accumulates).
 */
export function latestScreenshot(slug: string): string | null {
  const re = new RegExp(`^${slug}-\\d+\\.png$`);
  try {
    let newest: string | null = null;
    for (const n of fs.readdirSync(paths.screenshotsDir())) {
      if (re.test(n) && (!newest || n > newest)) newest = n;
    }
    return newest ? path.join(paths.screenshotsDir(), newest) : null;
  } catch {
    return null;
  }
}

/** Remove all of a project's screenshots — called on delete, so a future
 *  project reusing the slug can never share the dead project's screenshot. */
export function removeScreenshots(slug: string): void {
  const re = new RegExp(`^${slug}-\\d+\\.png$`);
  try {
    for (const n of fs.readdirSync(paths.screenshotsDir())) {
      if (re.test(n)) fs.rmSync(path.join(paths.screenshotsDir(), n), { force: true });
    }
  } catch { /* nothing to clean */ }
}

export async function takeScreenshot(url: string, slug: string): Promise<string | null> {
  try {
    const { chromium } = await import('playwright');
    fs.mkdirSync(paths.screenshotsDir(), { recursive: true });
    const file = path.join(paths.screenshotsDir(), `${slug}-${Date.now()}.png`);
    const browser = await chromium.launch({ args: ['--no-sandbox'] });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.goto(url, { waitUntil: 'networkidle', timeout: 30_000 });
      await page.screenshot({ path: file });
    } finally {
      await browser.close();
    }
    return file;
  } catch (e) {
    logger.warn('screenshot failed', { url, error: (e as Error).message });
    return null;
  }
}
