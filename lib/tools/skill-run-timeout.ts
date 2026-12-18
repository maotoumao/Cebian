// 技能脚本单次运行的时长上限。无副作用的常量模块：后台（sandbox-rpc 的超时）与 offscreen
// （每个 run 的沙箱 iframe 兜底销毁）共用，offscreen 不必为一个常量去导入会注册消息监听的
// sandbox-rpc。

/** 后台等待一次技能运行结果的上限，超时即中止并销毁该 run 的沙箱。 */
const SKILL_RUN_TIMEOUT_MS = 5 * 60 * 1000;

export { SKILL_RUN_TIMEOUT_MS };
