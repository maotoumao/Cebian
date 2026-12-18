/**
 * 会话备份恢复的通知信号（issue #101）。
 *
 * background 在恢复事务提交、确实改写了会话之后写入一条新通知（见
 * entrypoints/background/chat/backup-handler.ts）。扩展页监听它的变化、或在使用缓存前比对
 * 它的 id，得知「这些会话的数据被整体改写过」：历史搜索作废对应会话缓存的正文，打开中的
 * 会话若受影响就重新拉快照，历史列表重拉。替换恢复可能写入同 id、同 updatedAt 但内容不同
 * 的会话，按 updatedAt 判断不出来，只能靠这个信号。
 *
 * 不依赖端口：设置页里发起恢复时聊天页已卸载、端口已断，回到聊天页时比对 id 即可发现。
 * 每次写入一个随机 id 而不是自增计数：两次恢复并发时「读-加一-写」可能写出同一个值，
 * 监听方会漏掉第二次。会话级存储：浏览器重启后页面内存里的缓存也已不在，无需保留。
 *
 * 单独成文件、不放进 storage.ts：内容脚本会间接导入 storage.ts，而 `session:` 区域默认
 * 不对内容脚本开放，定义 item 时的读取会被拒绝。本文件只给 background 与扩展页导入
 * （.dependency-cruiser.cjs 的 content-no-session-restore 规则把关）。
 */
import { storage } from '#imports';

interface SessionRestoreNotice {
  /** 每次恢复新生成的随机 id。 */
  id: string;
  /** 被改写的会话；null = 全部（替换模式清空了整库）。 */
  sessionIds: string[] | null;
}

/** 最近一次会话恢复的通知；`null` = 本次浏览器会话里还没恢复过。派生信号，备份无意义。 */
const latestSessionRestore = storage.defineItem<SessionRestoreNotice | null>(
  'session:latestSessionRestore',
  { fallback: null },
);

// ─── Public API ───

export { latestSessionRestore };
