import { describe, expect, it } from 'vitest';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { buildTextPrefix } from './attachments';
import { REMINDER_INSTRUCTIONS_BLOCK, wrapUserRequest } from './prompt-envelope';
import {
  buildSnippet,
  compileQuery,
  findMatch,
  SearchDocCache,
  searchDocs,
  sessionsToInvalidate,
  toSearchDoc,
  type SearchDoc,
} from './session-search';

/** 逐条转换一个分支（与 hooks/useSessionSearch 的 buildDocs 同一用法，只是不切片）。 */
const toSearchDocs = (messages: AgentMessage[], entryIds?: (string | undefined)[]): SearchDoc[] =>
  messages.flatMap((msg, i) => toSearchDoc(msg, entryIds?.[i]) ?? []);

const user = (text: string): AgentMessage =>
  ({ role: 'user', content: [{ type: 'text', text }], timestamp: 1 }) as AgentMessage;

const assistant = (blocks: unknown[]): AgentMessage =>
  ({ role: 'assistant', content: blocks, stopReason: 'stop', timestamp: 1 }) as unknown as AgentMessage;

const match = (text: string, query: string) => {
  const re = compileQuery(query);
  if (!re) throw new Error('empty query');
  return findMatch(text, re);
};

describe('toSearchDocs', () => {
  it('user 取 <user-request> 正文，assistant 只取 text 块；toolResult / 压缩摘要 / 权限卡片跳过', () => {
    const messages: AgentMessage[] = [
      user(`${REMINDER_INSTRUCTIONS_BLOCK}\n\n${wrapUserRequest('如何配置 Proxy？')}`),
      assistant([
        { type: 'thinking', thinking: 'secret-thinking' },
        { type: 'text', text: '先打开设置。' },
        { type: 'toolCall', id: 't1', name: 'read_page', arguments: { q: 'tool-arg' } },
      ]),
      { role: 'toolResult', toolCallId: 't1', toolName: 'read_page', content: [{ type: 'text', text: 'tool-output' }], isError: false, timestamp: 1 } as AgentMessage,
      { role: 'compactionSummary', summary: 'summary-text', tokensBefore: 10, timestamp: 1 } as unknown as AgentMessage,
      { role: 'permissionRequest', toolCallId: 'x', title: 'perm-title', permissions: [] } as unknown as AgentMessage,
      assistant([{ type: 'text', text: '  ' }]),
    ];
    const docs = toSearchDocs(messages, ['e1', 'e2', 'e3', 'e4', 'e5', 'e6']);
    expect(docs).toEqual([
      { entryId: 'e1', role: 'user', text: '如何配置 Proxy？' },
      { entryId: 'e2', role: 'assistant', text: '先打开设置。' },
    ]);
    const all = docs.map((d) => d.text).join('\n');
    for (const hidden of ['secret-thinking', 'tool-arg', 'tool-output', 'summary-text', 'perm-title', 'reminder']) {
      expect(all).not.toContain(hidden);
    }
  });

  it('assistant 按渲染后的可见文字建索引：引用链接只留角标文字，强调标记去掉', () => {
    const [doc] = toSearchDocs(
      [assistant([{ type: 'text', text: '**结论**：见报道[1](https://news.example/a#:~:text=urlonlyword)。' }])],
      ['a1'],
    );
    expect(doc.text).toBe('结论：见报道1。');
    expect(searchDocs([doc], compileQuery('urlonlyword')!, 3).total).toBe(0);
    expect(searchDocs([doc], compileQuery('结论：见报道')!, 3).total).toBe(1);
  });

  it('user 气泡按纯文本显示，Markdown 原样保留（链接网址看得见）', () => {
    const [doc] = toSearchDocs([user(wrapUserRequest('看看 [这篇](https://u.example/visible-path) **好**'))], ['u1']);
    expect(doc.text).toBe('看看 [这篇](https://u.example/visible-path) **好**');
  });

  it('附件块里的引用、目标页、文件正文不进搜索文本', () => {
    const prefix = buildTextPrefix([
      { type: 'quote', text: 'quoted-secret', sourceUrl: 'https://quote.example', sourceTitle: 'Quote Title' },
      { type: 'page', tabId: 3, url: 'https://target.example/page', title: 'Target Page' },
      { type: 'file', name: 'notes.txt', mimeType: 'text/plain', size: 10, content: 'file-body-secret' },
    ]);
    const msg = user(`${REMINDER_INSTRUCTIONS_BLOCK}\n\n${prefix}\n${wrapUserRequest('总结一下')}`);
    const [doc] = toSearchDocs([msg], ['u']);
    expect(doc.text).toBe('总结一下');
    for (const re of ['quote', 'target', 'file-body', 'attachments']) {
      expect(searchDocs([doc], compileQuery(re)!, 3).total).toBe(0);
    }
  });

  it('没有 entryIds 时文档不带 entryId（迁移失败的遗留会话）', () => {
    expect(toSearchDocs([user('hello')])).toEqual([{ role: 'user', text: 'hello' }]);
  });
});

describe('compileQuery / findMatch', () => {
  it('英文忽略大小写，下标落在原串', () => {
    expect(match('Hello World', 'world')).toEqual({ start: 6, end: 11 });
    expect(match('HELLO world', 'Hello')).toEqual({ start: 0, end: 5 });
  });

  it('中文匹配', () => {
    expect(match('今天天气很好，适合出门', '天气')).toEqual({ start: 2, end: 4 });
    expect(match('今天天气很好', '下雨')).toBeNull();
  });

  it('正则元字符按字面量匹配', () => {
    expect(match('cost is $5.00 (approx)', '$5.00 (')).toEqual({ start: 8, end: 15 });
    expect(match('a.b', '.')).toEqual({ start: 1, end: 2 });
    expect(match('abc', '.')).toBeNull();
    expect(match('x[1]*y', '[1]*')).toEqual({ start: 1, end: 5 });
    expect(match('c:\\path', '\\p')).toEqual({ start: 2, end: 4 });
  });

  it('词间空白可匹配任意空白（含换行）', () => {
    expect(match('hello\n\n  world', 'hello world')).toEqual({ start: 0, end: 14 });
  });

  it('空查询返回 null', () => {
    expect(compileQuery('   ')).toBeNull();
    expect(compileQuery('')).toBeNull();
  });

  it('emoji 等代理对字符可作为查询词', () => {
    expect(match('a😀b', '😀')).toEqual({ start: 1, end: 3 });
  });

  it('带 g 标志的正则不受 lastIndex 影响', () => {
    const re = /ab/g;
    expect(findMatch('xxab', re)).toEqual({ start: 2, end: 4 });
    expect(findMatch('xxab', re)).toEqual({ start: 2, end: 4 });
  });
});

describe('buildSnippet', () => {
  it('短文本不截断、不加省略号', () => {
    const text = 'short text here';
    expect(buildSnippet(text, { start: 6, end: 10 })).toEqual({ before: 'short ', match: 'text', after: ' here' });
  });

  it('长文本两侧各留约 radius 个字符并补省略号', () => {
    const text = 'a'.repeat(100) + 'KEY' + 'b'.repeat(100);
    const s = buildSnippet(text, { start: 100, end: 103 }, 10);
    expect(s).toEqual({ before: '…' + 'a'.repeat(10), match: 'KEY', after: 'b'.repeat(10) + '…' });
  });

  it('切点不切开代理对（emoji 完整保留）', () => {
    // 'x' + 😀 + 'KEY' + 😀 + 'y'：radius=2 的切点恰好落在两个 emoji 的中间
    const text = 'x😀KEY😀y';
    const m = { start: 3, end: 6 };
    const s = buildSnippet(text, m, 1);
    expect(s.before).toBe('…😀');
    expect(s.after).toBe('😀…');
    // 结果里不应出现孤立代理
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(lone.test(s.before + s.match + s.after)).toBe(false);
  });

  it('空白合并成单个空格', () => {
    const text = 'line one\n\nline   two KEY three\nfour';
    const m = { start: text.indexOf('KEY'), end: text.indexOf('KEY') + 3 };
    expect(buildSnippet(text, m)).toEqual({ before: 'line one line two ', match: 'KEY', after: ' three four' });
  });
});

describe('searchDocs', () => {
  const docs: SearchDoc[] = [
    { entryId: 'a', role: 'user', text: 'apple pie' },
    { entryId: 'b', role: 'assistant', text: 'Apple tart' },
    { entryId: 'c', role: 'user', text: 'banana' },
    { entryId: 'd', role: 'assistant', text: 'apple crumble' },
    { entryId: 'e', role: 'user', text: 'more APPLE' },
  ];

  it('每条消息算一处命中，只取前 limit 处做片段，total 是命中总数', () => {
    const { hits, total } = searchDocs(docs, compileQuery('apple')!, 3);
    expect(total).toBe(4);
    expect(hits.map((h) => h.entryId)).toEqual(['a', 'b', 'd']);
    expect(hits[1]).toEqual({ entryId: 'b', role: 'assistant', snippet: { before: '', match: 'Apple', after: ' tart' } });
  });

  it('无命中', () => {
    expect(searchDocs(docs, compileQuery('cherry')!, 3)).toEqual({ hits: [], total: 0 });
  });
});

describe('SearchDocCache', () => {
  const docs = (chars: number): SearchDoc[] => [{ role: 'user', text: 'x'.repeat(chars) }];
  const v = (id: string, updatedAt: number, treeMigrationFailed?: boolean) => ({ id, updatedAt, treeMigrationFailed });

  it('updatedAt 不符即失效', () => {
    const cache = new SearchDocCache({ maxEntries: 10, maxChars: 1000 });
    cache.set(v('s1', 1), docs(5));
    expect(cache.get(v('s1', 1))).toHaveLength(1);
    expect(cache.get(v('s1', 2))).toBeUndefined();
    // 版本不符的那次读取顺手删掉了旧条目
    expect(cache.size).toBe(0);
    expect(cache.chars).toBe(0);
  });

  it('按条目数淘汰最后活动时间最早的会话；新写入的若最旧则不写入', () => {
    const cache = new SearchDocCache({ maxEntries: 2, maxChars: 1000 });
    cache.set(v('a', 30), docs(1));
    cache.set(v('b', 10), docs(1));
    cache.set(v('c', 20), docs(1));
    expect(cache.has(v('a', 30))).toBe(true);
    expect(cache.has(v('b', 10))).toBe(false);
    expect(cache.has(v('c', 20))).toBe(true);
    expect(cache.full).toBe(true);
    cache.set(v('old', 5), docs(1));
    expect(cache.has(v('old', 5))).toBe(false);
    expect(cache.size).toBe(2);
  });

  it('会话数超过容量时，按新→旧重复扫描仍稳定命中最新的那批', () => {
    const cache = new SearchDocCache({ maxEntries: 3, maxChars: 1000 });
    const sessions = Array.from({ length: 5 }, (_, i) => ({ id: `s${i}`, updatedAt: 100 - i }));
    const scan = () => {
      let hits = 0;
      for (const s of sessions) {
        if (cache.get(s)) hits++;
        else cache.set(s, docs(1));
      }
      return hits;
    };
    expect(scan()).toBe(0);
    expect(scan()).toBe(3);
    expect(scan()).toBe(3);
  });

  it('按总字符量淘汰；单个超限的不进缓存', () => {
    const cache = new SearchDocCache({ maxEntries: 10, maxChars: 10 });
    cache.set(v('a', 1), docs(4));
    cache.set(v('b', 2), docs(4));
    cache.set(v('c', 3), docs(4));
    expect(cache.has(v('a', 1))).toBe(false);
    expect(cache.chars).toBe(8);
    cache.set(v('huge', 9), docs(11));
    expect(cache.has(v('huge', 9))).toBe(false);
    expect(cache.chars).toBe(8);
  });

  it('覆盖写入同 id 时字符量不重复累计', () => {
    const cache = new SearchDocCache({ maxEntries: 10, maxChars: 100 });
    cache.set(v('a', 1), docs(10));
    cache.set(v('a', 2), docs(20));
    expect(cache.chars).toBe(20);
    expect(cache.size).toBe(1);
  });

  it('retain：id 消失或 updatedAt 变化的条目失效', () => {
    const cache = new SearchDocCache({ maxEntries: 10, maxChars: 100 });
    cache.set(v('keep', 1), docs(1));
    cache.set(v('gone', 1), docs(1));
    cache.set(v('stale', 1), docs(1));
    cache.retain([{ id: 'keep', updatedAt: 1 }, { id: 'stale', updatedAt: 2 }]);
    expect(cache.has(v('keep', 1))).toBe(true);
    expect(cache.has(v('gone', 1))).toBe(false);
    expect(cache.has(v('stale', 1))).toBe(false);
    expect(cache.chars).toBe(1);
  });

  it('迁移状态变了（遗留会话被懒迁移成树）即失效，即使 updatedAt 没变', () => {
    const cache = new SearchDocCache({ maxEntries: 10, maxChars: 100 });
    cache.set(v('legacy', 1, true), docs(1));
    expect(cache.has(v('legacy', 1, true))).toBe(true);
    expect(cache.get(v('legacy', 1))).toBeUndefined();
    expect(cache.size).toBe(0);
    cache.set(v('legacy', 1, true), docs(1));
    cache.retain([v('legacy', 1)]);
    expect(cache.size).toBe(0);
  });

  it('evictions 只在超限淘汰时增加（单个超限不写入不算）', () => {
    const cache = new SearchDocCache({ maxEntries: 2, maxChars: 10 });
    cache.set(v('a', 3), docs(1));
    cache.set(v('b', 2), docs(1));
    cache.set(v('huge', 9), docs(11));
    expect(cache.evictions).toBe(0);
    cache.set(v('c', 1), docs(1));
    expect(cache.evictions).toBe(1);
    cache.delete('a');
    cache.retain([v('b', 2)]);
    expect(cache.evictions).toBe(1);
  });

  it('clear 清空', () => {
    const cache = new SearchDocCache({ maxEntries: 10, maxChars: 100 });
    cache.set(v('a', 1), docs(3));
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.chars).toBe(0);
  });
});

describe('sessionsToInvalidate（恢复通知 → 作废范围）', () => {
  it('上一条通知就是已处理过的：只作废本次改写的会话', () => {
    expect(sessionsToInvalidate('r1', 'r1', ['a', 'b'])).toEqual(['a', 'b']);
    expect(sessionsToInvalidate(null, null, ['a'])).toEqual(['a']);
  });

  it('本次是替换（null）：全清', () => {
    expect(sessionsToInvalidate('r1', 'r1', null)).toBeNull();
  });

  it('中间漏了恢复（上一条不是已处理的）：全清', () => {
    expect(sessionsToInvalidate('r1', 'r2', ['a'])).toBeNull();
    expect(sessionsToInvalidate(null, 'r2', ['a'])).toBeNull();
  });

  it('还没比对过：全清', () => {
    expect(sessionsToInvalidate(undefined, null, ['a'])).toBeNull();
  });
});
