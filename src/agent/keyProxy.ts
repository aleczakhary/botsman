/**
 * Anthropic credential proxy — runs in its OWN throwaway container next to each
 * coding-agent run (see keyProxySidecar.ts). The agent container never holds
 * the real API key / subscription token: it gets a same-shaped placeholder and
 * ANTHROPIC_BASE_URL pointing here; this proxy swaps the placeholder for the
 * real credential and forwards to api.anthropic.com.
 *
 * Why: the agent runs arbitrary code (npm install of whatever it picked, pages
 * it reads, attached files) with --dangerously-skip-permissions. Anything in
 * its environment can be read and sent anywhere. With this proxy a compromised
 * run can at most spend tokens WHILE it runs — it can't walk away with the key.
 *
 * Deliberately tiny and dependency-free: it is the one process that holds the
 * secret alongside agent-reachable code, so its surface stays minimal.
 * Only POST /v1/messages and /v1/messages/count_tokens are forwarded.
 */
import http from 'node:http';
import https from 'node:https';
import { PROXY_READY_LINE, isAllowedProxyPath, upstreamHeaders, type ProxyKind } from './keyProxyCore.js';

const kind = process.env.BOTSMAN_PROXY_KIND as ProxyKind;
const secret = process.env.BOTSMAN_PROXY_SECRET ?? '';
const upstream = new URL(process.env.BOTSMAN_PROXY_UPSTREAM ?? 'https://api.anthropic.com');
const port = Number(process.env.BOTSMAN_PROXY_PORT ?? 8080);
// Keep the secret in this closure only — nothing spawned later inherits it.
delete process.env.BOTSMAN_PROXY_SECRET;

if ((kind !== 'oauth' && kind !== 'apikey') || !secret) {
  process.stderr.write('key proxy: BOTSMAN_PROXY_KIND (oauth|apikey) and BOTSMAN_PROXY_SECRET are required\n');
  process.exit(2);
}

const client = upstream.protocol === 'https:' ? https : http;

const server = http.createServer((req, res) => {
  if (req.method !== 'POST' || !isAllowedProxyPath(req.url ?? '')) {
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end('{"type":"error","error":{"type":"permission_error","message":"botsman key proxy: endpoint not allowed"}}');
    req.resume();
    return;
  }
  const target = new URL(req.url!, upstream);
  const up = client.request(
    target,
    { method: 'POST', headers: upstreamHeaders(req.headers, kind, secret, target.host) },
    (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(res);
    },
  );
  up.on('error', (e) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `botsman key proxy: upstream unreachable (${e.message})` } }));
    } else {
      res.destroy();
    }
  });
  req.pipe(up);
});

// Long agent turns stream for minutes; never cut them off here (the agent run
// has its own wall-clock cap).
server.requestTimeout = 0;
server.listen(port, '0.0.0.0', () => {
  process.stdout.write(`${PROXY_READY_LINE}\n`);
});
