// 译文侧栏的纯逻辑层（与 GPUI 解耦，方便 Node 直接单测）。

export const DEFAULT_LANG = "zh-CN";
export const DEFAULT_LINES = 300;
export const MAX_CACHE = 40;

export const LANG_OPTIONS = [
  { code: "zh-CN", label: "中文" },
  { code: "en", label: "EN" },
  { code: "ja", label: "日本語" },
  { code: "ko", label: "한국어" },
  { code: "zh-TW", label: "繁體" },
];

export const LINE_OPTIONS = [50, 100, 150, 300, 600];

/** 按「当前聚焦的终端」找到对应的 agent 信息；若不是 agent 终端，仍返回 terminal 地址。 */
export function resolveTarget(focus, agentList = [], paneList = []) {
  const f = focus && typeof focus === "object" ? focus : null;
  let addr = f?.terminal || null;
  if (!addr && f?.pane && Array.isArray(paneList)) {
    const p = paneList.find((x) => x && x.pane === f.pane);
    if (p?.terminal) addr = p.terminal;
  }
  const agents = Array.isArray(agentList) ? agentList : [];
  const ag = addr ? agents.find((a) => a && a.address === addr) || null : null;
  if (ag) {
    return {
      address: ag.address,
      app: ag.app || ag.program?.name || ag.program?.key || "agent",
      status: ag.status || null,
      spaceName: ag.space_name || null,
      tabName: ag.tab_name || null,
      isAgent: true,
    };
  }
  if (addr) {
    return {
      address: addr,
      app: null,
      status: null,
      spaceName: null,
      tabName: null,
      isAgent: false,
    };
  }
  return null;
}

/** 构造前端结果缓存键。turn 缺失时不能复用缓存（避免同一终端新一轮被旧译文挡住）。 */
export function makeCacheKey({ address, turn, lang, lines }) {
  if (!address || typeof turn !== "number") return null;
  return `${address}|${turn}|${lang}|${lines}`;
}

/** LRU 式写入：超过上限时删最早的一条。 */
export function setBoundedCache(map, key, value, max = MAX_CACHE) {
  if (!key) return map;
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
  return map;
}

/** 生成不完整的提示文案；完整时返回 null。 */
export function completenessNote(source) {
  if (!source || typeof source !== "object") return null;
  if (source.kind === "clipboard") {
    return source.truncated ? "剪贴板内容过长，已截取末尾部分翻译。" : null;
  }
  if (source.complete === false) {
    if (source.why === "working") return "agent 正在运行，仅读取当前屏幕，可能不完整。";
    if (source.why === "blocked") return "agent 等待输入中，仅读取当前屏幕，可能不完整。";
    if (source.why === "error") return "agent 处于错误状态，仅读取当前屏幕，可能不完整。";
    return "终端历史未完全读取，译文可能缺少前半部分。";
  }
  if (source.truncated) {
    return "原始输出过长，已保留末尾部分进行抽取与翻译。";
  }
  return null;
}

/** 解析 CLI 的 --json 输出，统一返回 { ok, data | error }。 */
export function parseCliResult(execRes) {
  const stdout = String(execRes?.stdout || "").trim();
  const stderr = String(execRes?.stderr || "").trim();
  if (stdout) {
    try {
      const parsed = JSON.parse(stdout);
      if (parsed && typeof parsed === "object") {
        if (parsed.ok) return { ok: true, data: parsed };
        if (parsed.error?.message) return { ok: false, error: parsed.error };
      }
    } catch {
      // 不是 JSON，落到通用错误分支。
    }
  }
  const code = execRes?.code;
  const fallback = stderr || stdout || `herdr-translate 执行失败（exit ${code ?? "?"}）`;
  return { ok: false, error: { code: code === 127 ? "cli_missing" : "cli_failed", message: fallback.slice(0, 400) } };
}

/** 格式化侧栏顶部来源标签，如 "claude-code · dev3/t1 · turn 57"。 */
export function formatSourceMeta(source) {
  if (!source || typeof source !== "object") return "";
  if (source.kind === "clipboard") return "剪贴板";
  if (source.kind === "stdin") return "标准输入";
  if (source.kind === "file") return "文件";
  const parts = [];
  if (source.agent) parts.push(source.agent);
  if (source.address) parts.push(source.address);
  if (typeof source.turn === "number") parts.push(`turn ${source.turn}`);
  return parts.join(" · ");
}

export function langLabel(code) {
  return LANG_OPTIONS.find((x) => x.code === code)?.label || code;
}
