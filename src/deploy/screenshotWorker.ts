/**
 * Screenshot worker — runs INSIDE a throwaway, hardened container (see
 * screenshot.ts → screenshotContainerSpec), never in the daemon.
 *
 * Why a separate process in a separate container: the page being rendered is
 * agent-written code plus whatever third-party scripts it loads. Chromium in a
 * container cannot use its own sandbox (user namespaces are blocked by Docker's
 * default seccomp profile, and we drop every capability), so it runs with
 * --no-sandbox — which is only acceptable when the CONTAINER is the sandbox:
 * no Docker socket, no Botsman state, no secrets in env, read-only rootfs,
 * unprivileged user. A renderer exploit here owns nothing worth having.
 *
 * Protocol: argv[2] is the URL. On success the PNG is written to stdout as one
 * line `SCREENSHOT_MARKER<base64>`; anything else on stdout is ignored by the
 * daemon. Exit code 0 = success, non-zero = failure (reason on stderr).
 */
import { SCREENSHOT_MARKER, isScreenshotUrl } from './screenshotProtocol.js';

async function main(): Promise<number> {
  const url = process.argv[2] ?? '';
  if (!isScreenshotUrl(url)) {
    process.stderr.write(`refusing non-http(s) url: ${url}\n`);
    return 2;
  }
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({
    // The container is the sandbox (see header). /dev/shm is tiny in Docker;
    // let Chromium use /tmp (a tmpfs) instead.
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(url, { waitUntil: 'networkidle', timeout: 30_000 });
    const png = await page.screenshot();
    process.stdout.write(`${SCREENSHOT_MARKER}${png.toString('base64')}\n`);
    return 0;
  } finally {
    await browser.close();
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`screenshot failed: ${(e as Error).message}\n`);
    process.exit(1);
  },
);
