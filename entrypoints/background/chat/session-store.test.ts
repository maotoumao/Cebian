// fake-indexeddb 必须先于任何 Dexie 使用注入全局 indexedDB
import 'fake-indexeddb/auto';
import { afterEach, describe, it, expect } from 'vitest';
import Dexie from 'dexie';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  DexieSessionRepo,
  SESSION_META_SCHEMA,
  SESSION_MUTATIONS_SCHEMA,
  type SessionTreeDb,
  type SessionTreeMeta,
} from '@/lib/persistence/session-tree';
import { projectEntries } from '@/lib/agent/session-projection';
import { toSessionRecord } from '@/lib/persistence/db';
import { appendSessionMessage, sessionStore } from './session-store';

const asMessage = (value: unknown) => value as AgentMessage;

/** 建一个带会话树 schema 的临时库并登记，afterEach 统一关闭、删除 */
const openDbs: SessionTreeDb[] = [];
function openDb(name: string): SessionTreeDb {
  const db = new Dexie(name) as SessionTreeDb;
  db.version(1).stores({ sessions: SESSION_META_SCHEMA, sessionMutations: SESSION_MUTATIONS_SCHEMA });
  openDbs.push(db);
  return db;
}
afterEach(async () => {
  for (const db of openDbs.splice(0)) {
    db.close();
    await db.delete();
  }
});

describe('appendSessionMessage · durable payload 兜底（issue #74）', () => {
  it('details 里嵌套 undefined 的 toolResult 能落树，重开会话后整轮对话完整', async () => {
    const dbName = `session-store-${crypto.randomUUID()}`;
    const db1 = openDb(dbName);
    const tree = await new DexieSessionRepo(db1).create({ id: 's1', title: 't' });
    const transcript = [
      asMessage({ role: 'user', content: [{ type: 'text', text: '部署一个网页' }], timestamp: 1 }),
      asMessage({ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'mcp__edgeone__deploy-html', arguments: {} }], timestamp: 2 }),
      asMessage({
        role: 'toolResult', toolCallId: 'c1', toolName: 'mcp__edgeone__deploy-html',
        content: [{ type: 'text', text: 'deployed' }],
        details: { server: { id: 'srv', name: 'edgeone' }, tool: 'deploy-html', structured: undefined },
        isError: false, timestamp: 3,
      }),
      asMessage({ role: 'assistant', content: [{ type: 'text', text: '部署好了' }], timestamp: 4 }),
    ];
    for (const message of transcript) await appendSessionMessage(tree, message);
    db1.close();

    const db2 = openDb(dbName);
    const reopened = await new DexieSessionRepo(db2).open({ id: 's1' } as SessionTreeMeta);
    const { messages } = projectEntries(await reopened.findEntriesOnBranch({ order: 'oldestFirst' }));
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant']);
    expect(Object.hasOwn((messages[2] as any).details, 'structured')).toBe(false);
  });

  it('compactionSummary 的 retainedTail 里带嵌套 undefined 的 toolResult 同样能落树', async () => {
    const db = openDb(`session-store-${crypto.randomUUID()}`);
    const tree = await new DexieSessionRepo(db).create({ id: 's4', title: 't' });
    const summary = asMessage({
      role: 'compactionSummary', summary: '摘要', tokensBefore: 100, timestamp: 1,
      retainedTail: [{
        role: 'toolResult', toolCallId: 'c1', toolName: 'demo',
        content: [{ type: 'text', text: 'ok' }], details: { structured: undefined }, isError: false, timestamp: 1,
      }],
    });
    await expect(appendSessionMessage(tree, summary)).resolves.toBeTypeOf('string');
    const { messages } = projectEntries(await tree.findEntriesOnBranch({ order: 'oldestFirst' }));
    expect(messages[0].role).toBe('compactionSummary');
    expect(Object.hasOwn((messages[0] as any).retainedTail[0].details, 'structured')).toBe(false);
  });

  it('sanitize 覆盖不到的形态（NaN）走 JSON 归一化副本落树，而不是让水位线卡死', async () => {
    const db = openDb(`session-store-${crypto.randomUUID()}`);
    const tree = await new DexieSessionRepo(db).create({ id: 's2', title: 't' });
    const message = asMessage({
      role: 'toolResult', toolCallId: 'c1', toolName: 'demo',
      content: [{ type: 'text', text: 'ok' }],
      details: { score: Number.NaN },
      isError: false, timestamp: 1,
    });
    await expect(appendSessionMessage(tree, message)).resolves.toBeTypeOf('string');
    const { messages } = projectEntries(await tree.findEntriesOnBranch({ order: 'oldestFirst' }));
    expect((messages[0] as any).details.score).toBeNull();
  });

  it('JSON 也无法表达的形态（循环引用）仍抛出原始 invalid_payload 错误', async () => {
    const db = openDb(`session-store-${crypto.randomUUID()}`);
    const tree = await new DexieSessionRepo(db).create({ id: 's3', title: 't' });
    const details: Record<string, unknown> = {};
    details.self = details;
    const message = asMessage({
      role: 'toolResult', toolCallId: 'c1', toolName: 'demo',
      content: [{ type: 'text', text: 'ok' }], details, isError: false, timestamp: 1,
    });
    await expect(appendSessionMessage(tree, message)).rejects.toMatchObject({ code: 'invalid_payload' });
  });
});

describe('SessionStore · 备份恢复后的树缓存（#101）', () => {
  const fields = (id: string, title: string) => ({
    id, title, model: 'm', provider: 'p', userInstructions: '', thinkingLevel: 'off',
  });
  const user = (text: string, timestamp: number) =>
    asMessage({ role: 'user', content: [{ type: 'text', text }], timestamp });
  const reply = (text: string, timestamp: number) =>
    asMessage({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp });
  const texts = (messages: AgentMessage[]) =>
    messages.map((m) => ((m as { content: { text: string }[] }).content[0]?.text ?? ''));

  it('合并恢复只逐出被改写会话的树缓存：没涉及的 A 仍与活 agent 共用一份句柄，继续追加后重开完整', async () => {
    const a = crypto.randomUUID();
    await sessionStore.createWithMessages(fields(a, 'A'), [user('q1', 1), reply('a1', 2)]);
    // 活 agent 持有的句柄
    const live = (await sessionStore.open(a))!.tree;

    // 合并恢复一个本地没有的会话 C
    const c = crypto.randomUUID();
    const record = { ...toSessionRecord({ id: c, createdAt: 1, updatedAt: 5, messages: [user('restored', 3)] }), title: 'C' };
    const { result, rewritten } = await sessionStore.applyAll([record], 'merge');
    expect(result).toEqual({ written: 1, skipped: 0, cleared: false });
    expect(rewritten).toEqual(new Set([c]));

    // 页面重新订阅 A（client-handlers 对活 agent 也会 open 一次）：底层 storage 仍是同一份，
    // 两边交替追加不撞 seq
    const resubscribed = (await sessionStore.open(a))!.tree;
    await appendSessionMessage(live, user('q2', 10));
    await appendSessionMessage(resubscribed, reply('a2', 11));
    expect(texts((await sessionStore.open(a))!.record.messages)).toEqual(['q1', 'a1', 'q2', 'a2']);
    expect(texts((await sessionStore.open(c))!.record.messages)).toEqual(['restored']);
  });

  it('合并改写了 A：A 的树缓存被逐出，重开读到恢复后的日志，在新句柄上追加正常', async () => {
    const a = crypto.randomUUID();
    await sessionStore.createWithMessages(fields(a, 'A'), [user('q1', 1)]);
    await sessionStore.open(a);
    const record = { ...toSessionRecord({ id: a, createdAt: 1, updatedAt: Date.now() + 60_000, messages: [user('restored', 3)] }), title: 'A' };
    const { rewritten } = await sessionStore.applyAll([record], 'merge');
    expect(rewritten).toEqual(new Set([a]));
    const fresh = (await sessionStore.open(a))!;
    expect(texts(fresh.record.messages)).toEqual(['restored']);
    await appendSessionMessage(fresh.tree, reply('after', 4));
    expect(texts((await sessionStore.open(a))!.record.messages)).toEqual(['restored', 'after']);
  });

  it('替换恢复：清空全部树缓存，备份里没有的会话不再存在', async () => {
    const a = crypto.randomUUID();
    await sessionStore.createWithMessages(fields(a, 'A'), [user('q1', 1)]);
    await sessionStore.open(a);
    const b = crypto.randomUUID();
    const record = { ...toSessionRecord({ id: b, createdAt: 1, updatedAt: 5, messages: [user('restored', 3)] }), title: 'B' };
    const { result, rewritten } = await sessionStore.applyAll([record], 'replace');
    expect(result.cleared).toBe(true);
    expect(rewritten).toEqual(new Set([b]));
    expect(await sessionStore.open(a)).toBeUndefined();
    expect(texts((await sessionStore.open(b))!.record.messages)).toEqual(['restored']);
  });
});
