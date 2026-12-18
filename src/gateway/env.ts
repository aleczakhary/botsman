/**
 * /env — owner-supplied environment variables for deployed services (issue
 * #18). Pure helpers only (parsing, validation, message copy) so they're
 * unit-tested without a bot; storage lives in db.ts, injection in engine.ts,
 * and the chat flow (value capture + message deletion) in telegram.ts.
 *
 * Values are write-only by design: /env lists NAMES, never values — the same
 * rule the agent's CLAUDE.md contract follows.
 */

/** Platform-owned vars the owner must not shadow — the deploy contract depends
 *  on them (and the engine gives them precedence anyway; this just makes the
 *  refusal explicit at set time instead of a silent no-op at deploy time). */
export const RESERVED_ENV = [
  'PORT', 'NODE_ENV', 'PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD', 'DATABASE_URL',
] as const;

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NAME_MAX = 64;
export const VALUE_MAX = 4096;

/** Validate an env var NAME; returns an error message or null when fine. */
export function envNameError(name: string): string | null {
  if (!NAME_RE.test(name)) {
    return `\`${name.slice(0, 40)}\` is not a valid variable name — use letters, digits and underscores, not starting with a digit (e.g. STRIPE_KEY).`;
  }
  if (name.length > NAME_MAX) return `Variable names are capped at ${NAME_MAX} characters.`;
  if ((RESERVED_ENV as readonly string[]).some((r) => r.toLowerCase() === name.toLowerCase())) {
    return `\`${name}\` is set by Botsman itself (port/database wiring) and can't be overridden.`;
  }
  return null;
}

/** Validate an env var VALUE; returns an error message or null when fine. */
export function envValueError(value: string): string | null {
  if (!value) return 'The value is empty — send the actual value, or /cancel.';
  if (/[\r\n]/.test(value)) return 'Values must be a single line (no line breaks).';
  if (value.length > VALUE_MAX) return `Values are capped at ${VALUE_MAX} characters.`;
  return null;
}

export type EnvAction =
  | { kind: 'list' }
  | { kind: 'set'; name: string }
  | { kind: 'unset'; name: string }
  | { kind: 'help'; error?: string };

/**
 * Parse the arguments of `/env [slug] [set|unset NAME]`. The slug is optional
 * (a connected project fills it in) — the first token is an action when it IS
 * one, a slug otherwise. Pure; the caller resolves/validates the slug.
 */
export function parseEnvArgs(args: string): { slug?: string; action: EnvAction } {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  let slug: string | undefined;
  if (tokens.length && !/^(set|unset)$/i.test(tokens[0])) {
    slug = tokens.shift()!.toLowerCase();
  }
  if (!tokens.length) return { slug, action: { kind: 'list' } };
  const verb = tokens.shift()!.toLowerCase();
  if (verb !== 'set' && verb !== 'unset') {
    return { slug, action: { kind: 'help', error: `Unknown action \`${verb}\`.` } };
  }
  // `set NAME value…` — the value was pasted on the command line. We NEVER accept
  // it inline (it would linger in chat history and can't be cleanly deleted); the
  // value is captured as a separate, deletable message. Say so specifically
  // instead of a bare "Usage: … set NAME", which reads as if the syntax is close.
  if (verb === 'set' && tokens.length > 1) {
    return { slug, action: { kind: 'help', error: envInlineValueMessage(tokens[0]) } };
  }
  if (tokens.length !== 1) {
    return { slug, action: { kind: 'help', error: `Usage: /env <project> ${verb} NAME` } };
  }
  return { slug, action: { kind: verb, name: tokens[0] } };
}

/** Shown when a value is pasted on the command line (`/env slug set NAME value`).
 *  The value must arrive as a SEPARATE message so Botsman can delete it and it
 *  never reaches the chat log or the LLM. */
export function envInlineValueMessage(name: string): string {
  const shown = NAME_RE.test(name) ? name : 'NAME';
  return [
    "Don't put the value on the command line — it would stay in your chat history.",
    `Run \`/env <project> set ${shown}\` on its own, then send the value as your NEXT message — I delete it right after saving.`,
  ].join('\n');
}

/**
 * Natural-language "set an env variable" intent, e.g. "задай переменную
 * AUTH_PASSWORD", "save the STRIPE_KEY env var". Recognised inside a connected
 * project so the value goes through the SAME safe /env capture flow instead of
 * the coding agent (which would edit *code*, not set a runtime value). Pure; the
 * caller confirms before acting, since "add an env var" is genuinely ambiguous
 * with a code change.
 */
export type EnvSetIntent =
  | { kind: 'named'; name: string; hasInlineValue: boolean }
  | { kind: 'no-name' };

// A SET/SAVE action word (RU + EN). "read/читай/get/explain" are deliberately
// absent — "read the key from an env var" is a code request, not a value-set.
// NB: JS \w and \b don't match Cyrillic — use explicit [а-яё] classes for stems.
const ENV_SET_VERB_RE =
  /(^|[\s,.:;(])(зада[а-яё]*|сохран[а-яё]*|установ[а-яё]*|пропиш[а-яё]*|прописать|впиш[а-яё]*|вписать|выстав[а-яё]*|поставь|поставить|занес[а-яё]*|обнов[а-яё]*|измен[а-яё]*|поменя[а-яё]*|добав[а-яё]*|set|save|store|put|configure|update|add)(?=[\s,.:;)]|$)/i;
// The object of that action must be an env variable.
const ENV_VAR_WORD_RE = /(перемен[а-яё]*|variable|\bvars?\b)/i;
const ENV_WORD_RE = /(\benv\b|\.env\b|(^|[^а-яё])енв([^а-яё]|$)|окружени[а-яё]*|environment|среды)/i;
// Clearly a code request ABOUT env vars, not a value to set — don't hijack it.
const ENV_CODE_RE =
  /(поддержк[а-яё]*|support|\.env\.example|example|шаблон|валидац[а-яё]*|validat[a-z]*|читай|прочит[а-яё]*|\bread\b|(^|[^а-яё])из\s+(перемен|env|окружени|\.env)|from\s+(the\s+)?(env|environment|\.env))/i;
// A value pasted inline alongside the name — we NEVER read it, just warn.
const ENV_INLINE_VALUE_RE = /=\s*\S|:\s+\S|значени[а-яё]*|равн[оа]/i;

const NAME_STOP = new Set(['ENV', 'VAR', 'VARS', 'ENVS', 'URL', 'API', 'THE', 'AND', 'FOR', 'VALUE', 'KEY']);

/** Pull an env-var NAME out of the phrase: an UPPER_SNAKE-ish token first, then a
 *  token right after the "variable" word. Latin-only (env names are ASCII). */
function extractEnvName(t: string): string | null {
  const caps = t.match(/\b([A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+|[A-Z]{3,})\b/);
  if (caps && !NAME_STOP.has(caps[1].toUpperCase())) return caps[1];
  const after = t.match(/(?:перемен[а-яё]*|variable|\bvar\b|named|назван[а-яё]*)\s+["'`]?([A-Za-z_][A-Za-z0-9_]{1,63})["'`]?/i);
  if (after && !NAME_STOP.has(after[1].toUpperCase())) return after[1];
  return null;
}

export function detectEnvSetIntent(text: string): EnvSetIntent | null {
  const t = text.trim();
  // Long messages are specs/edits, not a quick "set X".
  if (!t || t.length > 200) return null;
  if (!ENV_SET_VERB_RE.test(t)) return null;
  if (!ENV_VAR_WORD_RE.test(t) && !ENV_WORD_RE.test(t)) return null;
  if (ENV_CODE_RE.test(t)) return null;
  const name = extractEnvName(t);
  if (!name) return { kind: 'no-name' };
  return { kind: 'named', name, hasInlineValue: ENV_INLINE_VALUE_RE.test(t) };
}

/** The names-only listing + usage card. */
export function envListMessage(slug: string, names: string[]): string {
  const list = names.length
    ? names.map((n) => `• \`${n}\``).join('\n')
    : '(none yet)';
  return [
    `🔐 Env vars for *${slug}* (names only — values are write-only):`,
    list,
    '',
    `Set: \`/env ${slug} set NAME\` (I'll ask for the value in the next message and delete it right after saving)`,
    `Remove: \`/env ${slug} unset NAME\``,
    'Changes apply on the next deploy — I offer one right after each change.',
  ].join('\n');
}

export function envUsageMessage(): string {
  return [
    'Usage:',
    '`/env <project>` — list variable names',
    '`/env <project> set NAME` — set a value (sent as your next message, then deleted)',
    '`/env <project> unset NAME` — remove a variable',
    '',
    'Inside a connected project the `<project>` part is optional.',
  ].join('\n');
}
