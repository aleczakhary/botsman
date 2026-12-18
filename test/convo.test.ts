import { describe, it, expect } from 'vitest';
import { appendTurn, formatTranscript, recordExchange, conversationContext, clearConversation, taskExchangeForMemory, type Turn } from '../src/gateway/convo.js';
import { Store } from '../src/db.js';

describe('conversation memory', () => {
  it('appends turns and keeps only the last 8 (rolling window)', () => {
    let turns: Turn[] = [];
    for (let i = 0; i < 12; i++) turns = appendTurn(turns, i % 2 ? 'bot' : 'user', `msg ${i}`);
    expect(turns).toHaveLength(8);
    expect(turns[0].text).toBe('msg 4'); // 0..3 dropped
    expect(turns[7].text).toBe('msg 11');
  });

  it('truncates an over-long turn (a log/file dump) with an ellipsis', () => {
    const big = 'x'.repeat(5000);
    const [t] = appendTurn([], 'bot', big);
    expect(t.text.length).toBeLessThan(1300);
    expect(t.text.endsWith('…')).toBe(true);
  });

  it('ignores empty/whitespace turns', () => {
    expect(appendTurn([], 'user', '   ')).toHaveLength(0);
  });

  it('formats oldest-first with role labels', () => {
    const turns: Turn[] = [
      { role: 'user', text: 'show the docker config' },
      { role: 'bot', text: 'FROM node:22-alpine ...' },
      { role: 'user', text: 'explain what this does' },
    ];
    const out = formatTranscript(turns);
    expect(out).toBe(
      'User: show the docker config\n' +
      'Botsman: FROM node:22-alpine ...\n' +
      'User: explain what this does',
    );
  });
});

describe('taskExchangeForMemory (build/edit turns → dialogue memory)', () => {
  it('an edit that shipped nothing records "no changes to deploy" + the summary', () => {
    // The exact case that lost context: "add AUTH_PASSWORD" ran the agent, which
    // found it already implemented and shipped nothing. That turn must survive so
    // the next follow-up ("set it here") isn't answered from a blank transcript.
    const { user, bot } = taskExchangeForMemory('edit', 'troupe-os', "add a .env variable AUTH_PASSWORD", {
      ok: true,
      deployed: false,
      summary: 'AUTH_PASSWORD is already implemented; set it with /env.',
    });
    expect(user).toBe('add a .env variable AUTH_PASSWORD');
    expect(bot).toContain('No changes to deploy troupe-os.');
    expect(bot).toContain('already implemented');
  });

  it('a successful edit records "Changed … and deployed" with the url', () => {
    const { user, bot } = taskExchangeForMemory('edit', 'todo', 'add a dark theme', {
      ok: true,
      deployed: true,
      summary: 'Added a dark theme toggle.',
      url: 'https://todo.botsman.dev/',
    });
    expect(user).toBe('add a dark theme');
    expect(bot).toContain('Changed todo and deployed.');
    expect(bot).toContain('dark theme toggle');
    expect(bot).toContain('https://todo.botsman.dev/');
  });

  it('a fresh build records "Built … and deployed"', () => {
    const { bot } = taskExchangeForMemory('create', 'shop', 'a small webshop', { ok: true, deployed: true });
    expect(bot).toContain('Built shop and deployed.');
  });

  it('a failed run records the failure (so "why did it fail?" has context)', () => {
    const { bot } = taskExchangeForMemory('edit', 'todo', 'break it', { ok: false, url: 'https://todo.botsman.dev/' });
    expect(bot).toContain('Changed failed todo.');
    expect(bot).not.toContain('http'); // a failed run shipped nothing — no url
  });

  it('a failed create says "Build failed", not "Built"', () => {
    expect(taskExchangeForMemory('create', 'shop', 'x', { ok: false }).bot).toContain('Build failed shop.');
  });

  it('synthesizes a request label for rollback/resume (instruction is a sha/empty)', () => {
    expect(taskExchangeForMemory('rollback', 'todo', 'abc123', { ok: true, deployed: true }).user).toBe('Roll back todo');
    expect(taskExchangeForMemory('resume', 'todo', '', { ok: true, deployed: true }).user).toBe('Resume the build of todo');
  });

  it('a deploy warning is carried into the turn', () => {
    const { bot } = taskExchangeForMemory('edit', 'todo', 'x', {
      ok: true, deployed: true, warning: 'TLS not ready yet',
    });
    expect(bot).toContain('Warning: TLS not ready yet');
  });

  it('is persisted and read back as fresh context', () => {
    const store = new Store(':memory:');
    const { user, bot } = taskExchangeForMemory('edit', 'todo', 'add search', { ok: true, deployed: true, summary: 'Added search.' });
    recordExchange(store, 1, user, bot);
    const ctx = conversationContext(store, 1);
    expect(ctx).toContain('User: add search');
    expect(ctx).toContain('Changed todo and deployed.');
    store.close();
  });
});

describe('conversation memory (store-backed)', () => {
  it('records a user→bot exchange as a clean pair and renders it as context', () => {
    const store = new Store(':memory:');
    recordExchange(store, 1, 'show the docker config', 'FROM node:22-alpine');
    const ctx = conversationContext(store, 1);
    expect(ctx).toContain('User: show the docker config');
    expect(ctx).toContain('Botsman: FROM node:22-alpine');
    clearConversation(store, 1);
    expect(conversationContext(store, 1)).toBeNull();
    store.close();
  });

  it('drops turns older than the dialogue window (stale dialogue is not "current")', () => {
    const store = new Store(':memory:');
    store.kvSet('convo:2', JSON.stringify([{ role: 'user', text: 'old', ts: Date.now() - 2 * 60 * 60 * 1000 }]));
    expect(conversationContext(store, 2)).toBeNull();
    store.close();
  });
});
