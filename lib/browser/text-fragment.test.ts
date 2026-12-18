import { describe, expect, it } from 'vitest';
import { describeTextFragment, findCitationTab, parseTextFragment } from './text-fragment';

describe('parseTextFragment', () => {
  it('普通页面：解码后的 start 与主机名', () => {
    expect(parseTextFragment('https://example.com/a?b=1#:~:text=hello%20world')).toEqual({
      hostname: 'example.com',
      directives: [{ start: 'hello world' }],
    });
  });

  it('SPA 路由 / 已有 hash：只在 `:~:` 之后解析指令', () => {
    expect(parseTextFragment('https://app.test/#/docs/intro:~:text=getting%20started')).toEqual({
      hostname: 'app.test',
      directives: [{ start: 'getting started' }],
    });
  });

  it('prefix- / start,end / -suffix 全部解析，`%2C` `%2D` 解码为字面逗号与连字符', () => {
    expect(parseTextFragment('https://a.test/#:~:text=the%20-,quick%2C%20brown,lazy%2Ddog,-jumps')).toEqual({
      hostname: 'a.test',
      directives: [{ prefix: 'the ', start: 'quick, brown', end: 'lazy-dog', suffix: 'jumps' }],
    });
  });

  it('只有一段时，以 - 结尾 / 开头也当作 start 本身', () => {
    expect(parseTextFragment('https://a.test/#:~:text=state-of-the-art')?.directives).toEqual([
      { start: 'state-of-the-art' },
    ]);
  });

  it('多条 text 指令都保留；非 text 指令忽略', () => {
    expect(parseTextFragment('https://a.test/#:~:text=one&foo=bar&text=two')?.directives).toEqual([
      { start: 'one' },
      { start: 'two' },
    ]);
  });

  it('不是引用链接 → null：无 hash / hash 里没有 `:~:` / 没有 text 指令 / `:~:` 只出现在 query 里', () => {
    expect(parseTextFragment('https://a.test/page')).toBeNull();
    expect(parseTextFragment('https://a.test/#/route')).toBeNull();
    expect(parseTextFragment('https://a.test/#:~:selector(type=CssSelector)')).toBeNull();
    expect(parseTextFragment('https://a.test/?q=:~:text=x')).toBeNull();
    expect(parseTextFragment('https://a.test/#:~:text=')).toBeNull();
  });

  it('非 http(s) / 非法 URL → null', () => {
    expect(parseTextFragment('chrome://settings/#:~:text=x')).toBeNull();
    expect(parseTextFragment('file:///tmp/a.html#:~:text=x')).toBeNull();
    expect(parseTextFragment('#:~:text=x')).toBeNull();
  });

  it('百分号编码非法（decodeURIComponent 抛错）→ null，按普通链接处理', () => {
    expect(parseTextFragment('https://a.test/#:~:text=100%')).toBeNull();
    expect(parseTextFragment('https://a.test/#:~:text=ok&text=%E0%A4%A')).toBeNull();
  });
});

describe('findCitationTab', () => {
  const tab = (url: string, active = false) => ({ url, active });
  /** 只开着一个标签页时，引用是否会定位到它。 */
  const matches = (tabUrl: string, citationUrl: string) => findCitationTab([tab(tabUrl)], citationUrl) !== undefined;

  it('精确匹配（含 hash），多个时优先活动标签', () => {
    const tabs = [tab('https://a.test/doc'), tab('https://a.test/doc', true), tab('https://b.test/')];
    expect(findCitationTab(tabs, 'https://a.test/doc#:~:text=x')).toBe(tabs[1]);
  });

  it('去掉 directive 后比较：标签页上已带的旧 directive 不影响；SPA 路由要相同', () => {
    expect(matches('https://a.test/doc#/r:~:text=old', 'https://a.test/doc#/r:~:text=new')).toBe(true);
    expect(matches('https://a.test/p', 'https://a.test/p#:~:text=x')).toBe(true);
    expect(matches('https://a.test', 'https://a.test/#:~:text=x')).toBe(true);
    expect(matches('https://a.test/#/a', 'https://a.test/#/b:~:text=x')).toBe(false);
  });

  it('主机名大小写、非 ASCII 路径与查询按同一规则规整', () => {
    expect(matches('https://example.com/%E8%B7%AF%E5%BE%84?q=%E4%B8%AD', 'https://Example.COM/路径?q=中#:~:text=x')).toBe(true);
  });

  it('Markdown 渲染把 `[]` 转义成 %5B%5D，标签页地址保留原样 → 仍是同一页面', () => {
    expect(matches('https://a.test/list?a[]=3&b=~x', 'https://a.test/list?a%5B%5D=3&b=%7Ex#:~:text=x')).toBe(true);
  });

  it('结构字符的转义不解开：%26 与 & 不是同一个查询', () => {
    expect(matches('https://a.test/?q=a&b', 'https://a.test/?q=a%26b#:~:text=x')).toBe(false);
  });

  it('转义的十六进制大小写统一', () => {
    expect(matches('https://a.test/%e4%b8%ad', 'https://a.test/%E4%B8%AD#:~:text=x')).toBe(true);
  });

  it('`##/docs` 与 `#/docs` 不合并', () => {
    expect(matches('https://a.test/##/docs', 'https://a.test/##/docs:~:text=x')).toBe(true);
    expect(matches('https://a.test/#/docs', 'https://a.test/##/docs:~:text=x')).toBe(false);
    expect(matches('https://a.test/##/docs', 'https://a.test/#/docs:~:text=x')).toBe(false);
  });

  it('空 hash（`#`）与无 hash 等价', () => {
    expect(matches('https://a.test/p#', 'https://a.test/p#:~:text=x')).toBe(true);
  });

  it('引用不带 hash：用户点过页内锚点（#beta）后仍匹配原标签', () => {
    const tabs = [tab('https://b.test/'), tab('https://a.test/doc#beta')];
    expect(findCitationTab(tabs, 'https://a.test/doc#:~:text=x')).toBe(tabs[1]);
  });

  it('引用带 hash：只认精确匹配（#inbox/A ≠ #inbox/B；#intro ≠ #beta；#intro 不匹配无 hash 的标签）', () => {
    expect(matches('https://mail.test/#inbox/B', 'https://mail.test/#inbox/A:~:text=x')).toBe(false);
    expect(matches('https://a.test/doc#beta', 'https://a.test/doc#intro:~:text=x')).toBe(false);
    expect(matches('https://a.test/doc', 'https://a.test/doc#intro:~:text=x')).toBe(false);
    expect(matches('https://a.test/doc#intro', 'https://a.test/doc#intro:~:text=x')).toBe(true);
  });

  it('精确匹配优先于宽松匹配', () => {
    const tabs = [tab('https://a.test/doc#other', true), tab('https://a.test/doc')];
    expect(findCitationTab(tabs, 'https://a.test/doc#:~:text=x')).toBe(tabs[1]);
  });

  it('引用不带 hash 时，标签页停在路由型 hash（#/ 与 #!/）上不算同页', () => {
    expect(matches('https://a.test/#/docs', 'https://a.test/#:~:text=x')).toBe(false);
    expect(matches('https://a.test/#!/docs', 'https://a.test/#:~:text=x')).toBe(false);
    expect(matches('https://a.test/', 'https://a.test/#/docs:~:text=x')).toBe(false);
  });

  it('非 http(s) / 没有 url 的标签页忽略；引用本身非 http(s) 时不匹配', () => {
    expect(findCitationTab([{ active: true }, tab('chrome://newtab/')], 'https://a.test/#:~:text=x')).toBeUndefined();
    expect(findCitationTab([tab('https://a.test/')], 'chrome://a/#:~:text=x')).toBeUndefined();
  });
});

describe('describeTextFragment', () => {
  it('start 与 start … end，多条逐行', () => {
    expect(
      describeTextFragment({ hostname: 'a.test', directives: [{ start: 'a b' }, { start: 'c', end: 'd', prefix: 'p' }] }),
    ).toBe('a b\nc … d');
  });
});
