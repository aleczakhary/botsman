import { describe, it, expect } from 'vitest';
import { parseEnvArgs, envNameError, envValueError, envListMessage, envInlineValueMessage, detectEnvSetIntent, RESERVED_ENV, VALUE_MAX } from '../src/gateway/env.js';

describe('parseEnvArgs', () => {
  it('bare /env → list without a slug (a connected project fills it in)', () => {
    expect(parseEnvArgs('')).toEqual({ slug: undefined, action: { kind: 'list' } });
  });
  it('/env todo → list for the slug', () => {
    expect(parseEnvArgs('todo')).toEqual({ slug: 'todo', action: { kind: 'list' } });
  });
  it('/env todo set NAME and /env set NAME (focused)', () => {
    expect(parseEnvArgs('todo set STRIPE_KEY')).toEqual({ slug: 'todo', action: { kind: 'set', name: 'STRIPE_KEY' } });
    expect(parseEnvArgs('set STRIPE_KEY')).toEqual({ slug: undefined, action: { kind: 'set', name: 'STRIPE_KEY' } });
    expect(parseEnvArgs('TODO unset X')).toEqual({ slug: 'todo', action: { kind: 'unset', name: 'X' } });
  });
  it('garbage verbs and wrong arity → help with an error', () => {
    expect(parseEnvArgs('todo frobnicate X').action.kind).toBe('help');
    expect(parseEnvArgs('todo set').action.kind).toBe('help');
    expect(parseEnvArgs('todo set A B').action.kind).toBe('help');
  });

  it('a value pasted on the command line → the "send it separately" guidance, not a bare usage', () => {
    // The misleading syntax the agent suggested: `/env todo set AUTH_PASSWORD secret`.
    const { action } = parseEnvArgs('todo set AUTH_PASSWORD s3cr3t p@ss');
    expect(action.kind).toBe('help');
    if (action.kind !== 'help') throw new Error('expected help');
    expect(action.error).toContain('NEXT message'); // tells them to send the value separately
    expect(action.error).toContain('AUTH_PASSWORD'); // echoes the name they used
    expect(action.error).not.toContain('s3cr3t'); // never echoes the pasted secret
  });

  it('unset with an extra token stays the generic usage (a value makes no sense there)', () => {
    const { action } = parseEnvArgs('todo unset A B');
    expect(action.kind).toBe('help');
    if (action.kind !== 'help') throw new Error('expected help');
    expect(action.error).toContain('Usage');
  });
});

describe('detectEnvSetIntent (natural-language "set an env var")', () => {
  it('fires on a set/save/change phrasing aimed at a named variable', () => {
    expect(detectEnvSetIntent('задай переменную AUTH_PASSWORD')).toEqual({ kind: 'named', name: 'AUTH_PASSWORD', hasInlineValue: false });
    expect(detectEnvSetIntent('сохрани в env переменную STRIPE_KEY')).toEqual({ kind: 'named', name: 'STRIPE_KEY', hasInlineValue: false });
    expect(detectEnvSetIntent('измени env-переменную API_TOKEN')).toEqual({ kind: 'named', name: 'API_TOKEN', hasInlineValue: false });
    expect(detectEnvSetIntent('set env variable SENDGRID_KEY')).toEqual({ kind: 'named', name: 'SENDGRID_KEY', hasInlineValue: false });
    // The exact original message that misrouted to the coding agent.
    expect(detectEnvSetIntent('давай в .env добавим переменную AUTH_PASSWORD')).toEqual({ kind: 'named', name: 'AUTH_PASSWORD', hasInlineValue: false });
  });

  it('extracts a lowercase name that follows the "variable" word', () => {
    expect(detectEnvSetIntent('сохрани переменную my_flag')).toEqual({ kind: 'named', name: 'my_flag', hasInlineValue: false });
  });

  it('flags an inline value (so the user is warned — never saved from here)', () => {
    expect(detectEnvSetIntent('задай переменную AUTH_PASSWORD = hunter2')?.hasInlineValue).toBe(true);
    expect(detectEnvSetIntent('сохрани переменную SECRET со значением abc')?.hasInlineValue).toBe(true);
  });

  it('returns no-name when the variable is not named', () => {
    expect(detectEnvSetIntent('задай переменную в енв')).toEqual({ kind: 'no-name' });
    expect(detectEnvSetIntent('хочу задать переменную окружения')).toEqual({ kind: 'no-name' });
  });

  it('does NOT hijack code edits or questions about env vars', () => {
    expect(detectEnvSetIntent('add a dark theme')).toBeNull();
    expect(detectEnvSetIntent('добавь поддержку переменных окружения')).toBeNull(); // "support" → code
    expect(detectEnvSetIntent('читай ключ из переменной API_KEY')).toBeNull(); // "read … from" → code
    expect(detectEnvSetIntent('add a .env.example file')).toBeNull();
    expect(detectEnvSetIntent('update the readme')).toBeNull(); // no env object
    expect(detectEnvSetIntent('переделай форму входа')).toBeNull();
  });

  it('ignores long messages (specs/edits, not a quick "set X")', () => {
    expect(detectEnvSetIntent('задай переменную AUTH_PASSWORD ' + 'and also '.repeat(30))).toBeNull();
  });

  it('a reserved name still parses as named (the caller rejects it with envNameError)', () => {
    const intent = detectEnvSetIntent('измени переменную DATABASE_URL');
    expect(intent).toEqual({ kind: 'named', name: 'DATABASE_URL', hasInlineValue: false });
    expect(envNameError('DATABASE_URL')).toContain("can't be overridden");
  });
});

describe('envInlineValueMessage', () => {
  it('names the variable and points at the separate-message flow, without echoing a value', () => {
    const msg = envInlineValueMessage('STRIPE_KEY');
    expect(msg).toContain('STRIPE_KEY');
    expect(msg).toContain('set STRIPE_KEY');
    expect(msg).toContain('chat history');
  });
  it('falls back to NAME when the token is not a valid variable name', () => {
    expect(envInlineValueMessage('not a name')).toContain('set NAME');
  });
});

describe('envNameError', () => {
  it('accepts conventional names', () => {
    expect(envNameError('STRIPE_KEY')).toBeNull();
    expect(envNameError('_private')).toBeNull();
    expect(envNameError('a1')).toBeNull();
  });
  it('rejects malformed names', () => {
    expect(envNameError('1BAD')).toContain('not a valid');
    expect(envNameError('WITH-DASH')).toContain('not a valid');
    expect(envNameError('has space')).toContain('not a valid');
  });
  it('rejects platform-reserved names case-insensitively', () => {
    for (const r of RESERVED_ENV) expect(envNameError(r)).toContain("can't be overridden");
    expect(envNameError('port')).toContain("can't be overridden");
    expect(envNameError('database_url')).toContain("can't be overridden");
  });
});

describe('envValueError', () => {
  it('accepts a normal secret', () => {
    expect(envValueError('sk_live_abc123')).toBeNull();
  });
  it('rejects empty, multiline, oversized', () => {
    expect(envValueError('')).toContain('empty');
    expect(envValueError('a\nb')).toContain('single line');
    expect(envValueError('x'.repeat(VALUE_MAX + 1))).toContain('capped');
  });
});

describe('envListMessage', () => {
  it('lists names only and explains the write-only contract', () => {
    const msg = envListMessage('todo', ['A_KEY', 'B_KEY']);
    expect(msg).toContain('A_KEY');
    expect(msg).toContain('write-only');
    expect(msg).toContain('/env todo set NAME');
    expect(envListMessage('todo', [])).toContain('(none yet)');
  });
});
