/**
 * Shared between the daemon (screenshot.ts) and the in-container worker
 * (screenshotWorker.ts). Kept dependency-free: importing it must never pull
 * Playwright into the daemon or Dockerode into the worker.
 */

/** Prefix of the single stdout line that carries the base64 PNG. */
export const SCREENSHOT_MARKER = 'BOTSMAN_SCREENSHOT_PNG:';

/** Hard cap on the decoded PNG — a page can't make the daemon buffer more. */
export const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Only plain http(s) URLs are rendered — no file:, data:, chrome: etc. */
export function isScreenshotUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Extract the PNG from the worker's stdout. The worker runs untrusted page code
 * in the same process tree, so its output is treated as hostile: the payload
 * must be a single marker line of strict base64 that decodes to a real PNG
 * within the size cap. Returns null otherwise.
 */
export function parseScreenshotOutput(stdout: string): Buffer | null {
  const line = stdout.split('\n').find((l) => l.startsWith(SCREENSHOT_MARKER));
  if (!line) return null;
  const b64 = line.slice(SCREENSHOT_MARKER.length).trim();
  // base64 of MAX bytes is 4/3 the size; reject before decoding anything bigger.
  if (!b64 || b64.length > Math.ceil(MAX_SCREENSHOT_BYTES / 3) * 4) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  const png = Buffer.from(b64, 'base64');
  if (png.length > MAX_SCREENSHOT_BYTES) return null;
  if (png.length < PNG_SIGNATURE.length || !png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    return null;
  }
  return png;
}
