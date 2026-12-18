/**
 * Pure logic of the Anthropic credential proxy (keyProxy.ts), split out so it
 * is unit-testable and shared with the daemon side (keyProxySidecar.ts).
 */
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';

export type ProxyKind = 'oauth' | 'apikey';

/** The proxy prints exactly this line on stdout once it is listening. */
export const PROXY_READY_LINE = 'BOTSMAN_KEY_PROXY_READY';

/**
 * What the AGENT container gets instead of the real credential. Same shape as
 * the real thing so Claude Code picks the same auth mode (subscription mode
 * adds the oauth beta header itself), but short enough that deploy-time
 * secretScan (sk-ant- + 20 chars) never mistakes it for a leaked key.
 */
export const PLACEHOLDER_OAUTH_TOKEN = 'sk-ant-oat01-placeholder';
export const PLACEHOLDER_API_KEY = 'sk-ant-placeholder';

/** Only the Messages API (and its token counter) — nothing else of the account. */
export function isAllowedProxyPath(url: string): boolean {
  const pathOnly = url.split('?')[0];
  return pathOnly === '/v1/messages' || pathOnly === '/v1/messages/count_tokens';
}

// Hop-by-hop headers (RFC 9110 §7.6.1) plus everything we must set ourselves.
const DROP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'host',
  // Whatever credential the agent sent is discarded — only the real one goes upstream.
  'authorization', 'x-api-key',
]);

/**
 * Headers for the upstream request: the agent's headers minus hop-by-hop and
 * ANY credential it supplied, plus the real credential for this kind.
 */
export function upstreamHeaders(
  incoming: IncomingHttpHeaders,
  kind: ProxyKind,
  secret: string,
  upstreamHost: string,
): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (v === undefined || DROP.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  out.host = upstreamHost;
  if (kind === 'oauth') out.authorization = `Bearer ${secret}`;
  else out['x-api-key'] = secret;
  return out;
}

/** Env for the agent container: placeholder credential + where to send it. */
export function agentAuthEnv(kind: ProxyKind, proxyUrl: string): string[] {
  return [
    `ANTHROPIC_BASE_URL=${proxyUrl}`,
    kind === 'oauth'
      ? `CLAUDE_CODE_OAUTH_TOKEN=${PLACEHOLDER_OAUTH_TOKEN}`
      : `ANTHROPIC_API_KEY=${PLACEHOLDER_API_KEY}`,
  ];
}
