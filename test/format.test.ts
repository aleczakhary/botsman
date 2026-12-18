import { describe, it, expect } from 'vitest';
import { failureMessage, withElapsed, FAIL_DETAIL_MAX, detectLang, formatDeployCheck, formatEditOutcome, type DeployCheckFacts, firstDeployHint, shareCaption, extractEnvCommand } from '../src/gateway/format.js';

describe('failureMessage', () => {
  it('leads with a plain-language line, names the slug, and points at recovery', () => {
    const m = failureMessage({ slug: 'todo', error: 'boom' });
    expect(m).toContain("Couldn't finish todo.");
    expect(m).toContain('boom');
    expect(m).toContain('🔁 Retry');
    expect(m).not.toContain('```'); // plain text, never Markdown
  });

  it('keeps the TAIL of a long error (the real failure is usually at the end) and bounds length', () => {
    const long = 'head-noise '.repeat(500) + 'REAL_ERROR_AT_END';
    const m = failureMessage({ slug: 'shop', error: long });
    expect(m).toContain('REAL_ERROR_AT_END');
    expect(m).toContain('…'); // truncation marker
    expect(m.length).toBeLessThan(FAIL_DETAIL_MAX + 200);
  });

  it('falls back gracefully with no slug / no error', () => {
    const m = failureMessage({});
    expect(m).toContain("Couldn't finish.");
    expect(m).toContain('unknown error');
  });
});

describe('withElapsed', () => {
  it('adds nothing under a minute (no noise)', () => {
    expect(withElapsed('🤖 Generating code', 1000, 1000 + 59_000)).toBe('🤖 Generating code');
  });

  it('appends whole minutes once past a minute', () => {
    expect(withElapsed('🔨 Building the image', 0, 125_000)).toBe('🔨 Building the image · 2m');
  });
});

describe('detectLang', () => {
  it('detects Russian by Cyrillic majority', () => {
    expect(detectLang('Тёмный лендинг с формой waitlist на Postgres')).toBe('ru');
  });
  it('detects English (and defaults to it when empty/ambiguous)', () => {
    expect(detectLang('A dark terminal landing page with a waitlist form')).toBe('en');
    expect(detectLang('')).toBe('en');
    expect(detectLang(undefined)).toBe('en');
    expect(detectLang('https://snip.example.dev')).toBe('en'); // no letters of either → en
  });
});

describe('formatDeployCheck', () => {
  const base: DeployCheckFacts = {
    slug: 'botsman-landing',
    url: 'https://botsman-landing.botsman.dev/',
    cloneCmd: 'root@1.2.3.4:/root/.botsman/repos/botsman-landing.git',
    summary: 'Тёмный «терминальный» лендинг: hero с демо-чатом, блок фич и форма waitlist.',
    costUsd: 0.94,
    elapsedMs: 192_000,
    hasScreenshot: true,
  };

  it('renders a value-first localized check (RU)', () => {
    const m = formatDeployCheck(base, 'ru');
    expect(m).toContain('✅ *botsman-landing* — задеплоен');
    expect(m).toContain('🔗 https://botsman-landing.botsman.dev/');
    expect(m).toContain('Что это:');
    expect(m).toContain('Чек деплоя');
    expect(m).toContain('git clone root@1.2.3.4:/root/.botsman/repos/botsman-landing.git');
    expect(m).toContain('node:22-alpine, non-root');
    expect(m).toContain('GET / = 200');
    expect(m).toContain('Postgres');
    expect(m).toContain('≈$0.94');
    expect(m).toContain('~3 мин'); // 192s → ~3 min
    expect(m).toContain('Что поменять?');
    expect(m).toContain('HTTPS');
    expect(m).toContain('выдан автоматически');
  });

  it('renders the English variant', () => {
    const m = formatDeployCheck({ ...base, summary: 'A dark landing page.' }, 'en');
    expect(m).toContain('— deployed');
    expect(m).toContain('Deploy check');
    expect(m).toContain('Repository created');
    expect(m).toContain('issued automatically');
    expect(m).toContain('What should I change?');
  });

  it('shows HTTPS as pending and surfaces the warning when the public URL is not answering', () => {
    const m = formatDeployCheck({ ...base, publicWarning: 'cert still issuing' }, 'en');
    expect(m).toContain('issuing — not answering yet');
    expect(m).toContain('⚠️ cert still issuing');
    expect(m).not.toContain('issued automatically');
  });

  it('omits optional rows cleanly (no clone cmd, no cost, sub-minute build, no screenshot)', () => {
    const m = formatDeployCheck({ slug: 'x', url: 'https://x.test/', elapsedMs: 40_000 }, 'en');
    expect(m).not.toContain('Repository created'); // no clone cmd → repo row omitted
    expect(m).not.toContain('💸');
    expect(m).not.toContain('⏱'); // under a minute → no time row
    expect(m).not.toContain('Screenshot below');
    expect(m).toContain('Deploy check'); // the constant rows still render
  });
});

describe('formatEditOutcome', () => {
  it('claims "deployed" when a new image actually shipped', () => {
    const m = formatEditOutcome({ slug: 'memo', deployed: true, url: 'https://memo.x/', summary: 'added footer', costUsd: 0.29 });
    expect(m).toContain('✅ *memo* — deployed');
    expect(m).toContain('https://memo.x/');
    expect(m).toContain('added footer');
    expect(m).toContain('≈$0.29');
    expect(m).toContain('What should I change?');
  });

  it('does NOT claim a deploy when nothing shipped (the honesty fix)', () => {
    const m = formatEditOutcome({ slug: 'memo', deployed: false, url: 'https://memo.x/', summary: 'no change needed' });
    expect(m).not.toContain('— deployed');
    expect(m).toContain('no changes made (nothing to deploy)');
    expect(m).toContain('no change needed');
    expect(m).toContain('What should I change?');
  });

  it('keeps the "deployed" wording when deployed is undefined (rollback back-compat)', () => {
    const m = formatEditOutcome({ slug: 'memo', url: 'https://memo.x/' });
    expect(m).toContain('✅ *memo* — deployed');
  });
});

describe('firstDeployHint (wow #2)', () => {
  it('teaches voice + screenshot iteration in the build language', () => {
    expect(firstDeployHint('en')).toContain('voice note');
    expect(firstDeployHint('en')).toContain('screenshot');
    expect(firstDeployHint('ru')).toContain('голосовое');
    expect(firstDeployHint('ru')).toContain('скриншот');
  });
});

describe('shareCaption', () => {
  it('leads with the URL and is Markdown-free so it forwards cleanly', () => {
    const c = shareCaption('https://todo.1.2.3.4.sslip.io/', 'en');
    expect(c.startsWith('https://todo.1.2.3.4.sslip.io/')).toBe(true);
    expect(c).not.toMatch(/[*_`\[]/);
    expect(shareCaption('https://x.dev/', 'ru')).toContain('одним сообщением');
  });
});

describe('extractEnvCommand + deploy-card env/cron lines', () => {
  it('pulls the /env command out of a summary', () => {
    expect(extractEnvCommand('Built a watcher. Set the token: /env price-watcher set TG_BOT_TOKEN')).toBe('/env price-watcher set TG_BOT_TOKEN');
    expect(extractEnvCommand('no command here')).toBeNull();
    expect(extractEnvCommand(undefined)).toBeNull();
  });
  it('the card survives summary truncation: env command gets its own line', () => {
    const longSummary = 'x'.repeat(600) + ' /env shop set STRIPE_KEY';
    const card = formatDeployCheck({ slug: 'shop', url: 'https://s/', summary: longSummary, cronEvery: 'every 1h' } as DeployCheckFacts, 'en');
    expect(card).toContain('🔐 Needs a key from you: `/env shop set STRIPE_KEY`');
    expect(card).toContain('⏰ Scheduled job → every 1h');
  });
});
