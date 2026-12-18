/**
 * Declarative deploy checks (issue #20): the agent ships blind unless the
 * deploy exercises more than `GET / → 200`. A project declares up to 8 checks
 * in package.json —
 *
 *   "botsman": { "checks": [
 *     { "path": "/api/items", "status": 200, "contains": "[" },
 *     { "path": "/healthz" }
 *   ] }
 *
 * — and the engine runs them against the NEW container after the base smoke
 * check, BEFORE the route switches: a failing check aborts the deploy and the
 * live version keeps serving. GET-only by design (a deploy must never mutate
 * state), fast, and the failure detail names the exact check so the retry
 * (agent or owner) knows what broke.
 */

export interface DeployCheck {
  path: string;
  /** Expected HTTP status; default 200. */
  status: number;
  /** Substring the response body must contain (optional). */
  contains?: string;
}

export const MAX_CHECKS = 8;
const PATH_MAX = 200;
const CONTAINS_MAX = 200;

/** Parse + validate the checks declared in a package.json SOURCE. Malformed
 *  entries are dropped (a bad declaration must not brick deploys); the list is
 *  capped at MAX_CHECKS. Empty/absent → []. */
export function parseChecks(pkgSource: string): DeployCheck[] {
  let raw: unknown;
  try {
    raw = (JSON.parse(pkgSource) as { botsman?: { checks?: unknown } }).botsman?.checks;
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const checks: DeployCheck[] = [];
  for (const entry of raw) {
    if (checks.length >= MAX_CHECKS) break; // cap VALID checks, not raw slots
    if (typeof entry !== 'object' || entry === null) continue;
    const e = entry as Record<string, unknown>;
    // A single path segment starting with '/', no scheme/host/'//' and no
    // path traversal — checks probe the app's OWN routes, never an arbitrary
    // URL (with redirect:'manual' below, this is the whole SSRF surface).
    if (typeof e.path !== 'string' || !/^\/[^/]/.test(e.path) || e.path.includes('..') || e.path.length > PATH_MAX) continue;
    const status = typeof e.status === 'number' && Number.isInteger(e.status) && e.status >= 100 && e.status <= 599
      ? e.status
      : 200;
    const contains = typeof e.contains === 'string' && e.contains.length <= CONTAINS_MAX ? e.contains : undefined;
    checks.push({ path: e.path, status, contains });
  }
  return checks;
}

export type ChecksResult =
  | { ok: true; ran: number }
  | { ok: false; ran: number; failed: DeployCheck; detail: string };

/** Run the checks (GET only) against the new container's base URL. Stops at
 *  the first failure — its detail is what the owner/agent needs to see. */
export async function runChecks(
  baseUrl: string,
  checks: DeployCheck[],
  fetchFn: typeof fetch = fetch,
): Promise<ChecksResult> {
  let ran = 0;
  for (const check of checks) {
    ran++;
    try {
      // redirect:'manual' — NEVER follow a redirect out of the app container.
      // The agent controls the app; a followed 3xx to postgres:5432, the
      // control API or a cloud metadata endpoint would be blind SSRF from the
      // daemon's privileged network position. A redirect counts as its own 3xx
      // status, which the agent can assert directly.
      const res = await fetchFn(`${baseUrl}${check.path}`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status !== check.status) {
        return { ok: false, ran, failed: check, detail: `expected ${check.status}, got ${res.status}` };
      }
      if (check.contains !== undefined) {
        const body = await res.text();
        if (!body.includes(check.contains)) {
          return { ok: false, ran, failed: check, detail: `response does not contain "${check.contains}"` };
        }
      }
    } catch (e) {
      return { ok: false, ran, failed: check, detail: (e as Error).message };
    }
  }
  return { ok: true, ran };
}
