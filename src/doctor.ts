import dns from 'node:dns/promises';
import { isSslipDomain } from './domain.js';
import type { Store } from './db.js';
import type { DeployEngine } from './deploy/engine.js';
import { bareRepoStatus } from './git.js';

/**
 * In-chat diagnostics (/doctor): the owner should not need a console for
 * typical failures. Each check explains itself and maps to a one-tap fix
 * where one exists (restart proxy to retry TLS issuance, restart the app).
 */

/** Cloudflare IPv4 ranges — a proxied (orange cloud) record resolves here instead of the origin. */
const CF_CIDRS = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22',
  '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20',
  '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
];

function ipToInt(ip: string): number {
  return ip.split('.').reduce((acc, octet) => ((acc << 8) | Number(octet)) >>> 0, 0);
}

const CF_RANGES: Array<[number, number]> = CF_CIDRS.map((cidr) => {
  const [ip, bitsStr] = cidr.split('/');
  const bits = Number(bitsStr);
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  const start = (ipToInt(ip) & mask) >>> 0;
  return [start, (start | (~mask >>> 0)) >>> 0];
});

export function isCloudflareIp(ip: string): boolean {
  if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) return false;
  const n = ipToInt(ip);
  return CF_RANGES.some(([start, end]) => n >= start && n <= end);
}

export function classifyPublicError(message: string): 'tls' | 'unreachable' | 'other' {
  if (/certificate|\bcert\b|ssl|tls|handshake|alert/i.test(message)) return 'tls';
  if (/refused|timed?\s*out|timeout|ENOTFOUND|EHOSTUNREACH|ECONNRESET|network|fetch failed/i.test(message)) {
    return 'unreachable';
  }
  return 'other';
}

let cachedPublicIp: string | undefined;
/** This server's public IPv4 (cached); null when undetectable. Only SUCCESS is
 *  memoized: a boot-time ipify blip must not pin null for the process lifetime —
 *  the no-domain (sslip.io) onboarding door depends on this value existing. */
export async function serverPublicIp(): Promise<string | null> {
  if (cachedPublicIp !== undefined) return cachedPublicIp;
  try {
    const res = await fetch('https://api.ipify.org', { signal: AbortSignal.timeout(5_000) });
    const ip = (await res.text()).trim();
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) cachedPublicIp = ip;
    return cachedPublicIp ?? null;
  } catch {
    return null; // transient — retry on the next call
  }
}

/** TLS-readiness classification of a host's resolved A-records. */
export type DnsStatus = 'ok' | 'no-dns' | 'cloudflare' | 'wrong-ip';

/**
 * Classify resolved IPs for TLS-readiness (pure, so it's unit-tested without
 * real DNS): does the host resolve at all, is it behind a Cloudflare proxy
 * (orange cloud — breaks Let's Encrypt issuance), and does it point at THIS
 * server? Shared by /doctor, onboarding's domain step and the change-domain flow.
 */
export function classifyDnsIps(ips: string[], serverIp: string | null): DnsStatus {
  if (!ips.length) return 'no-dns';
  if (ips.some(isCloudflareIp)) return 'cloudflare';
  if (serverIp && !ips.includes(serverIp)) return 'wrong-ip';
  return 'ok';
}

export interface HostDnsProbe {
  status: DnsStatus;
  /** Resolved A-records (empty when the host doesn't resolve). */
  ips: string[];
  /** This server's public IP, or null when undetectable. */
  serverIp: string | null;
}

/** Resolve `host` and classify it for TLS-readiness (the IO wrapper around
 *  classifyDnsIps). Never throws — an unresolvable host comes back as 'no-dns'. */
export async function probeHostDns(host: string): Promise<HostDnsProbe> {
  let ips: string[] = [];
  try {
    ips = await dns.resolve4(host);
  } catch { /* no-dns */ }
  const serverIp = await serverPublicIp().catch(() => null);
  return { status: classifyDnsIps(ips, serverIp), ips, serverIp };
}

export type FixId = 'proxy' | 'app' | 'repo' | 'recheck';

export interface DoctorReport {
  lines: string[];
  fixes: FixId[];
  healthy: boolean;
}

export async function runDoctor(
  slug: string,
  store: Store,
  engine: DeployEngine,
): Promise<DoctorReport | null> {
  const project = store.getProject(slug);
  if (!project) return null;
  const lines: string[] = [];
  const fixes = new Set<FixId>();
  let healthy = true;

  const running = await engine.containerRunning(slug).catch(() => false);
  if (running) {
    lines.push('✅ Service container is running');
    const internal = await engine.probeInternal(slug);
    if (internal.ok) {
      lines.push('✅ Service answers inside the network (HTTP 200)');
    } else {
      lines.push(`❌ Service does not answer internally: ${internal.detail}. Check /logs ${slug}.`);
      fixes.add('app');
      healthy = false;
    }
  } else {
    lines.push('❌ Service container is NOT running');
    fixes.add('app');
    healthy = false;
  }

  const baseDomain = project.domain.startsWith(`${slug}.`)
    ? project.domain.slice(slug.length + 1)
    : project.domain;
  let ips: string[] = [];
  try {
    ips = await dns.resolve4(project.domain);
  } catch { /* handled below */ }
  if (!ips.length) {
    // sslip.io users have no DNS provider to configure — "create a record"
    // would be unexecutable advice exactly when the no-domain path breaks.
    lines.push(isSslipDomain(baseDomain)
      ? `❌ DNS: ${project.domain} does not resolve — sslip.io is unreachable from here right now (resolver filtering or a brief outage). It usually recovers on its own; a real domain via /setup → 🌐 Domain avoids the dependency.`
      : `❌ DNS: ${project.domain} does not resolve. Create a wildcard A-record *.${baseDomain} → this server's IP at your DNS provider.`);
    healthy = false;
  } else if (ips.some(isCloudflareIp)) {
    lines.push(`⚠️ DNS: ${project.domain} → ${ips[0]} — that's a Cloudflare proxy address. Switch the record to "DNS only" (grey cloud), then tap "Reissue TLS".`);
    fixes.add('proxy');
    healthy = false;
  } else {
    const myIp = await serverPublicIp();
    if (myIp && !ips.includes(myIp)) {
      lines.push(`⚠️ DNS: ${project.domain} → ${ips.join(', ')}, but this server's public IP is ${myIp}. Fix the record.`);
      healthy = false;
    } else {
      lines.push(`✅ DNS: ${project.domain} → ${ips[0]}`);
    }
  }

  try {
    const res = await fetch(`https://${project.domain}/`, {
      redirect: 'follow',
      signal: AbortSignal.timeout(12_000),
    });
    if (res.status === 200) {
      lines.push('✅ Public HTTPS answers 200');
    } else {
      lines.push(`⚠️ Public HTTPS answers ${res.status} (expected 200)`);
      healthy = false;
    }
  } catch (e) {
    const err = e as Error & { cause?: { message?: string } };
    const msg = String(err.cause?.message ?? err.message);
    const kind = classifyPublicError(msg);
    if (kind === 'tls') {
      lines.push(`❌ HTTPS: TLS/certificate problem (${short(msg)}). Usually the certificate is not issued yet — tap "Reissue TLS".`);
      fixes.add('proxy');
    } else if (kind === 'unreachable') {
      lines.push(`❌ HTTPS: unreachable (${short(msg)}). Check that ports 80/443 are open and DNS points here.`);
    } else {
      lines.push(`❌ HTTPS: ${short(msg)}`);
    }
    healthy = false;
  }

  // The clone/push remote (repos/<slug>.git) is what the owner's `git clone`
  // and push-to-deploy actually talk to — a missing/empty/stale one silently
  // breaks that whole flow, yet nothing else in this report would catch it.
  const repo = await bareRepoStatus(slug).catch(() => 'missing' as const);
  if (repo === 'missing' || repo === 'invalid') {
    lines.push('❌ Git remote for clone/push is missing. Tap "Repair git remote".');
    fixes.add('repo');
    healthy = false;
  } else if (repo === 'empty') {
    lines.push('❌ Git remote is empty — a fresh clone would have no code. Tap "Repair git remote".');
    fixes.add('repo');
    healthy = false;
  } else if (repo === 'behind') {
    lines.push('⚠️ Git remote is behind the deployed code — a clone would miss the latest changes. Tap "Repair git remote".');
    fixes.add('repo');
    healthy = false;
  } else if (repo === 'diverged') {
    lines.push('⚠️ Git history diverged between your pushes and the deployed code — run git pull/rebase, then git push.');
    healthy = false;
  } else {
    lines.push('✅ Git remote is ready for clone/push');
  }

  if (!healthy) fixes.add('recheck');
  return { lines, fixes: [...fixes], healthy };
}

function short(s: string): string {
  return s.length > 120 ? s.slice(0, 119) + '…' : s;
}
