// 右侧「Translate」侧栏 mod：按需获取当前 agent 最新一轮输出（或剪贴板）并翻译。
//
// 所有配置读取、hc read 抓取与翻译请求都交给 ~/.local/bin/herdr-translate 执行：
//   - 与 mod 沙箱解耦（不需要给 mod 放网络权限或塞 API Key）；
//   - 复用 install.sh 生成的 Node 绝对路径启动器，避免 App 的精简 PATH 找不到 node；
//   - 译文默认锁定在触发时的终端/轮次上，切走 tab 不会突然清空，方便对照阅读。

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, TextView } from "gpui-base";
import { focused, agents, panes, terminals, exec, readTextFile, home, theme, checking, notify, watchFolder } from "herdr";
import {
  DEFAULT_LANG,
  DEFAULT_LINES,
  LANG_OPTIONS,
  LINE_OPTIONS,
  resolveTarget,
  makeCacheKey,
  setBoundedCache,
  completenessNote,
  parseCliResult,
  formatSourceMeta,
  langLabel,
} from "./core.js";

const CLI = `${home()}/.local/bin/herdr-translate`;
const CONFIG_DIR = `${home()}/.config/herdr-translate`;
const STREAM_DIR = `${home()}/.local/share/herdr-translate`;
const STORAGE_LANG = "herdr.translate.lang";
const STORAGE_LINES = "herdr.translate.lines";

function readStoredLang() {
  try {
    const v = localStorage.getItem(STORAGE_LANG);
    if (v && LANG_OPTIONS.some((x) => x.code === v)) return v;
  } catch {}
  return DEFAULT_LANG;
}

function readStoredLines() {
  try {
    const n = Number(localStorage.getItem(STORAGE_LINES));
    if (LINE_OPTIONS.includes(n)) return n;
  } catch {}
  return DEFAULT_LINES;
}

function writeStored(key, value) {
  try { localStorage.setItem(key, String(value)); } catch {}
}

function stop(_e, cx) {
  cx.stop_propagation();
}

export default class TranslatePanel extends View {
  init(_props, cx) {
    this.cx = cx;
    this.lang = readStoredLang();
    this.lines = readStoredLines();
    this.loading = false;
    this.loadingLabel = "";
    this.streamPhase = null;
    this.streamText = "";
    this.streamThinkingTokens = 0;
    this.streamElapsedMs = 0;
    this.streamSource = null;
    this.error = null;
    this.result = null;
    this.fromCache = false;
    this.copied = false;
    this.reqId = 0;
    this.cache = new Map();
    this.providerStatus = null;

    if (!checking()) {
      cx.spawn(async (cx2) => {
        await this.refreshStatus();
        cx2.notify();
      });
      this.watchConfig(cx);
    }
  }

  watchConfig(cx) {
    cx.spawn(async (cx2) => {
      for (;;) {
        try {
          const paths = await watchFolder(CONFIG_DIR);
          if (!paths || paths.length === 0) return;
          await this.refreshStatus();
          cx2.notify();
        } catch {
          // 配置目录尚未创建或 watcher 不可用：静默退避，用户可点「刷新状态」。
          await cx2.sleep(5000);
        }
      }
    });
  }

  checkStatusNow(cx) {
    (this.cx || cx).spawn(async (c) => {
      await this.refreshStatus();
      try { c.notify(); } catch {}
    });
  }

  async refreshStatus() {
    try {
      const res = await exec(CLI, ["status", "--json"], { timeout: 10000 });
      const parsed = parseCliResult(res);
      if (parsed.ok) {
        this.providerStatus = parsed.data;
        return;
      }
      this.providerStatus = { configured: false, error: parsed.error.message };
    } catch (err) {
      this.providerStatus = { configured: false, error: err?.message || String(err) };
    }
  }

  setLang(code, cx) {
    if (this.lang === code) return;
    this.lang = code;
    writeStored(STORAGE_LANG, code);
    this.error = null;
    cx.notify();
  }

  setLines(lines, cx) {
    if (this.lines === lines) return;
    this.lines = lines;
    writeStored(STORAGE_LINES, lines);
    cx.notify();
  }

  clearResult(cx) {
    this.reqId++;
    this.loading = false;
    this.loadingLabel = "";
    this.streamPhase = null;
    this.streamText = "";
    this.streamThinkingTokens = 0;
    this.streamElapsedMs = 0;
    this.streamSource = null;
    this.error = null;
    this.result = null;
    this.fromCache = false;
    cx.notify();
  }

  copyTranslation(cx) {
    const text = this.result?.translation;
    if (!text) return;
    cx.write_to_clipboard(text);
    this.copied = true;
    notify({ title: "已复制译文", level: "success", timeout: 1800 });
    try { cx.notify(); } catch {}
    (this.cx || cx).spawn(async (c) => {
      await c.sleep(1500);
      this.copied = false;
      try { c.notify(); } catch {}
    });
  }

  translateTerminal({ force = false } = {}, cx) {
    const target = resolveTarget(focused(), agents(), panes());
    if (!target?.address) {
      this.error = { code: "no_target", message: "当前没有聚焦的终端，请先点中一个 agent 窗格。" };
      cx.notify();
      return;
    }

    const args = [
      "translate",
      "--terminal",
      target.address,
      "--lines",
      String(this.lines),
      "--to",
      this.lang,
      "--json",
    ];
    this.runTranslate({
      args,
      label: `正在读取并翻译 ${target.address}…`,
      force,
      target,
    }, cx);
  }

  translateClipboard(cx) {
    const args = ["translate", "--clipboard", "--to", this.lang, "--json"];
    this.runTranslate({
      args,
      label: "正在翻译剪贴板…",
      force: true,
      target: null,
    }, cx);
  }

  runTranslate({ args, label, force, target }, cx) {
    const id = ++this.reqId;

    // 命中本地 (address, turn, lang, lines) 缓存时同步返回，避免额外 hc IPC 阻塞。
    if (!force && target?.address) {
      const live = (terminals() ?? []).find((x) => x && x.address === target.address);
      const statusState = typeof live?.status === "string" ? live.status : live?.status?.state;
      const cacheable = statusState !== "working" && statusState !== "blocked" && statusState !== "error";
      const key = makeCacheKey({
        address: target.address,
        turn: live?.turn,
        lang: this.lang,
        lines: this.lines,
      });
      if (cacheable && key && this.cache.has(key)) {
        this.result = this.cache.get(key);
        this.fromCache = true;
        this.loading = false;
        this.loadingLabel = "";
        this.error = null;
        try { cx?.notify(); } catch {}
        return;
      }
    }

    this.loading = true;
    this.loadingLabel = label;
    this.streamPhase = "reading";
    this.streamText = "";
    this.streamThinkingTokens = 0;
    this.streamElapsedMs = 0;
    this.streamSource = target?.address ? { kind: "terminal", address: target.address, agent: target.app } : null;
    this.error = null;
    this.fromCache = false;
    try { cx?.notify(); } catch {}

    const streamFile = `${STREAM_DIR}/stream-${Date.now()}-${id}.json`;
    const runArgs = [...args, "--stream-file", streamFile];
    const spawner = this.cx || cx;

    let polling = true;
    spawner.spawn(async (pollCx) => {
      let lastKey = "";
      while (polling && id === this.reqId) {
        try {
          const raw = await readTextFile(streamFile);
          if (!polling || id !== this.reqId) return;
          if (raw) {
            const snap = JSON.parse(raw);
            const sig = `${snap.phase}|${snap.thinkingTokens || 0}|${snap.text?.length || 0}`;
            if (sig !== lastKey) {
              lastKey = sig;
              this.streamPhase = snap.phase || this.streamPhase;
              this.streamThinkingTokens = snap.thinkingTokens || 0;
              this.streamElapsedMs = snap.elapsedMs || 0;
              if (snap.source) this.streamSource = snap.source;
              if (typeof snap.text === "string" && snap.text) {
                this.streamText = snap.text;
              }
              if (snap.phase === "thinking") {
                this.loadingLabel = snap.thinkingTokens > 0
                  ? `正在思考…（约 ${snap.thinkingTokens} tokens）`
                  : "正在等待模型响应…";
              } else if (snap.phase === "streaming") {
                this.loadingLabel = "正在流式输出…";
              }
              try { pollCx.notify(); } catch {}
            }
          }
        } catch {
          // 文件尚未写入或正在切换中，忽略并继续轮询。
        }
        await pollCx.sleep(160);
      }
    });

    spawner.spawn(async (c) => {
      try {
        const execRes = await exec(CLI, runArgs, { timeout: 120000 });
        if (id !== this.reqId) return;

        const parsed = parseCliResult(execRes);
        if (!parsed.ok) {
          this.error = parsed.error;
          return;
        }

        const data = parsed.data;
        const key = makeCacheKey({
          address: data.source?.address,
          turn: data.source?.turn,
          lang: data.targetLang || this.lang,
          lines: data.source?.lines ?? this.lines,
        });
        if (key) setBoundedCache(this.cache, key, data);
        this.result = data;
        this.fromCache = false;
        this.providerStatus = {
          ...(this.providerStatus || {}),
          configured: true,
          provider: data.provider,
          model: data.model,
        };
      } catch (err) {
        if (id !== this.reqId) return;
        const msg = err?.message || String(err);
        const missing = /ENOENT|No such file|not found/i.test(msg);
        this.error = {
          code: missing ? "cli_missing" : "exec_failed",
          message: missing
            ? "未找到 ~/.local/bin/herdr-translate，请重新运行 ./install.sh。"
            : msg,
        };
      } finally {
        polling = false;
        if (id === this.reqId) {
          this.loading = false;
          this.loadingLabel = "";
          this.streamPhase = null;
          this.streamText = "";
          this.streamThinkingTokens = 0;
          this.streamElapsedMs = 0;
          this.streamSource = null;
          try { c.notify(); } catch {}
        }
      }
    });
  }

  findLatestCached(address, lang, lines) {
    let best = null;
    for (const data of this.cache.values()) {
      if (data?.source?.address === address && data.targetLang === lang && data.source?.lines === lines) {
        if (!best || (data.source?.turn ?? -1) >= (best.source?.turn ?? -1)) best = data;
      }
    }
    return best;
  }

  render() {
    const t = theme();
    const target = resolveTarget(focused(), agents(), panes());
    const note = completenessNote(this.result?.source);
    const meta = formatSourceMeta(this.result?.source);

    const chip = (id, label, active, onClick) =>
      div()
        .id(id)
        .px(7)
        .py(3)
        .rounded(5)
        .text_size(11)
        .cursor_pointer()
        .flex_none()
        .bg(active ? t.selected : t.raised)
        .border_1()
        .border_color(active ? t.accent : t.border)
        .text_color(active ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", stop)
        .on_click((_e, clickCx) => onClick(clickCx))
        .child(label);

    const actionBtn = (id, label, { primary = false, disabled = false, tooltip = "", onClick }) =>
      h_flex()
        .id(id)
        .h(26)
        .px(10)
        .gap(4)
        .flex_none()
        .items_center()
        .rounded(6)
        .text_size(11.5)
        .when(!disabled, (el) => el.cursor_pointer())
        .bg(primary ? (disabled ? t.raised : t.solid) : t.raised)
        .border_1()
        .border_color(primary && !disabled ? t.solid : t.border)
        .text_color(primary ? (disabled ? t.dim : t.solid_foreground) : disabled ? t.dim : t.foreground)
        .when(!disabled, (el) => el.hover((s) => s.opacity(0.9)))
        .when(Boolean(tooltip), (el) => el.tooltip(tooltip))
        .on_mouse_down("left", stop)
        .on_click((_e, clickCx) => { if (!disabled) onClick(clickCx); })
        .child(label);

    const targetBadge = target
      ? `${target.app ? `${target.app} · ` : ""}${target.address}${target.status ? ` (${target.status})` : ""}`
      : "未聚焦终端";

    const unconfigured = this.providerStatus && this.providerStatus.configured === false;

    return v_flex()
      .size_full()
      .min_w(0)
      .min_h(0)
      .bg(t.chrome)
      .border_l(1)
      .border_color(t.border)
      // 顶部标题栏
      .child(
        h_flex()
          .h(36)
          .px(10)
          .gap(6)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .flex_none()
          .child(svg("mods/translate-todo/translate.svg").size(14).text_color(t.muted))
          .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child("Translate"))
          .child(div().flex_1())
          .when(this.loading, (el) =>
            el.child(
              div()
                .id("tr-cancel")
                .px(7)
                .py(3)
                .rounded(5)
                .text_size(11)
                .cursor_pointer()
                .text_color(t.muted)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_mouse_down("left", stop)
                .on_click((_e, clickCx) => this.clearResult(clickCx))
                .child("取消"),
            ),
          )
          .when(!this.loading && Boolean(this.result?.translation), (el) =>
            el
              .child(
                div()
                  .id("tr-copy")
                  .px(7)
                  .py(3)
                  .rounded(5)
                  .text_size(11)
                  .cursor_pointer()
                  .text_color(this.copied ? t.done : t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_mouse_down("left", stop)
                  .on_click((_e, clickCx) => this.copyTranslation(clickCx))
                  .child(this.copied ? "已复制" : "复制"),
              )
              .child(
                div()
                  .id("tr-clear")
                  .px(7)
                  .py(3)
                  .rounded(5)
                  .text_size(11)
                  .cursor_pointer()
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_mouse_down("left", stop)
                  .on_click((_e, clickCx) => this.clearResult(clickCx))
                  .child("清空"),
              ),
          ),
      )
      // 控制区：当前目标、操作按钮、目标语言、抓取行数
      .child(
        v_flex()
          .px(10)
          .py(8)
          .gap(7)
          .border_b(1)
          .border_color(t.border)
          .flex_none()
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .min_w(0)
              .child(div().text_size(11).text_color(t.dim).flex_none().child("当前:"))
              .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(target ? t.foreground : t.dim).child(targetBadge)),
          )
          .child(
            h_flex()
              .gap(6)
              .flex_wrap()
              .child(
                actionBtn("tr-run-latest", this.loading ? "翻译中…" : "翻译最新输出", {
                  primary: true,
                  disabled: this.loading || !target,
                  tooltip: target ? `读取 ${target.address} 最近 ${this.lines} 行并抽取翻译最新一轮回复` : "请先聚焦一个终端",
                  onClick: (clickCx) => this.translateTerminal({ force: false }, clickCx),
                }),
              )
              .when(Boolean(this.result?.source?.kind === "terminal" && target?.address === this.result?.source?.address), (row) =>
                row.child(
                  actionBtn("tr-force-refresh", "重新翻译", {
                    disabled: this.loading,
                    tooltip: "忽略本地缓存，重新抓取并调用翻译服务",
                    onClick: (clickCx) => this.translateTerminal({ force: true }, clickCx),
                  }),
                ),
              )
              .child(
                actionBtn("tr-run-clipboard", "翻译剪贴板", {
                  disabled: this.loading,
                  tooltip: "直接翻译当前剪贴板里的文本（不经 TUI 抽取）",
                  onClick: (clickCx) => this.translateClipboard(clickCx),
                }),
              ),
          )
          .child(
            h_flex()
              .gap(4)
              .items_center()
              .flex_wrap()
              .children(
                LANG_OPTIONS.map((opt) =>
                  chip(`tr-lang-${opt.code}`, opt.label, this.lang === opt.code, (clickCx) => this.setLang(opt.code, clickCx)),
                ),
              ),
          )
          .child(
            h_flex()
              .gap(5)
              .items_center()
              .flex_wrap()
              .child(div().text_size(11).text_color(t.dim).flex_none().child("抓取行数:"))
              .children(
                LINE_OPTIONS.map((n) =>
                  chip(`tr-lines-${n}`, String(n), this.lines === n, (clickCx) => this.setLines(n, clickCx)),
                ),
              ),
          ),
      )
      // 未配置提示
      .when(unconfigured, (el) =>
        el.child(
          v_flex()
            .m(10)
            .p(9)
            .gap(5)
            .rounded(6)
            .bg(t.raised)
            .border_1()
            .border_color(t.blocked)
            .flex_none()
            .child(
              h_flex()
                .items_center()
                .gap(6)
                .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child("未配置翻译服务"))
                .child(div().flex_1())
                .child(
                  div()
                    .id("tr-refresh-status")
                    .px(7)
                    .py(2)
                    .rounded(5)
                    .text_size(10.5)
                    .cursor_pointer()
                    .bg(t.chrome)
                    .border_1()
                    .border_color(t.border)
                    .text_color(t.muted)
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .on_mouse_down("left", stop)
                    .on_click((_e, clickCx) => this.checkStatusNow(clickCx))
                    .child("刷新状态"),
                ),
            )
            .child(
              div()
                .text_size(11)
                .text_color(t.muted)
                .child(
                  this.providerStatus?.error
                    ? `检测失败：${this.providerStatus.error}`
                    : "请创建 ~/.config/herdr-translate/config.json，或设置 GEMINI_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY。",
                ),
            ),
        ),
      )
      // 错误条
      .when(Boolean(this.error), (el) =>
        el.child(
          v_flex()
            .m(10)
            .p(9)
            .gap(3)
            .rounded(6)
            .bg(t.raised)
            .border_1()
            .border_color(t.blocked)
            .flex_none()
            .child(div().text_size(11.5).font_semibold().text_color(t.blocked).child("翻译失败"))
            .child(div().text_size(11).text_color(t.foreground).child(this.error.message)),
        ),
      )
      // 来源元信息 & 完整性提醒（流式期间也展示当前来源与进度）
      .when(this.loading && Boolean(this.streamSource || this.streamText), (el) =>
        el.child(
          h_flex()
            .px(10)
            .py(6)
            .gap(6)
            .items_center()
            .border_b(1)
            .border_color(t.border)
            .bg(t.surface)
            .flex_none()
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(11)
                .text_color(t.muted)
                .child(formatSourceMeta(this.streamSource) || "译文"),
            )
            .child(
              div()
                .text_size(10.5)
                .text_color(t.working)
                .flex_none()
                .child(this.loadingLabel || "翻译中…"),
            )
            .when(this.streamElapsedMs > 0, (row) =>
              row.child(div().text_size(10.5).text_color(t.dim).flex_none().child(`${(this.streamElapsedMs / 1000).toFixed(1)}s`)),
            ),
        ),
      )
      .when(!this.loading && Boolean(this.result), (el) =>
        el
          .child(
            h_flex()
              .px(10)
              .py(6)
              .gap(6)
              .items_center()
              .border_b(1)
              .border_color(t.border)
              .bg(t.surface)
              .flex_none()
              .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(meta || "译文"))
              .when(this.fromCache, (row) =>
                row.child(div().text_size(10.5).text_color(t.dim).flex_none().child("缓存")),
              )
              .child(div().text_size(10.5).text_color(t.dim).flex_none().child(langLabel(this.result.targetLang || this.lang)))
              .when(typeof this.result.elapsedMs === "number", (row) =>
                row.child(div().text_size(10.5).text_color(t.dim).flex_none().child(`${(this.result.elapsedMs / 1000).toFixed(1)}s`)),
              ),
          )
          .when(Boolean(note), (box) =>
            box.child(
              div()
                .mx(10)
                .mt(8)
                .px(8)
                .py(5)
                .rounded(5)
                .bg(t.raised)
                .border_1()
                .border_color(t.border)
                .text_size(11)
                .text_color(t.working)
                .flex_none()
                .child(note),
            ),
          ),
      )
      // 内容区：加载中 / 译文 / 空态
      .child(
        v_flex()
          .id("tr-body")
          .flex_1()
          .min_h(0)
          .min_w(0)
          .p(10)
          .overflow_y_scrollbar()
          .when(this.loading && Boolean(this.streamText), (el) =>
            el.child(
              TextView.markdown(`tr-md-stream-${this.reqId}`, this.streamText)
                .selectable(true)
                .raw_html(false),
            ),
          )
          .when(this.loading && !this.streamText, (el) =>
            el.child(
              div()
                .text_size(12)
                .text_color(t.muted)
                .child(this.loadingLabel || "正在翻译…"),
            ),
          )
          .when(!this.loading && Boolean(this.result?.translation), (el) =>
            el.child(
              TextView.markdown(
                `tr-md-${this.result.source?.address || "clip"}-${this.result.source?.turn ?? 0}-${this.result.targetLang || this.lang}`,
                this.result.translation,
              )
                .selectable(true)
                .raw_html(false),
            ),
          )
          .when(!this.loading && !this.result?.translation && !this.error, (el) =>
            el.child(
              v_flex()
                .gap(6)
                .pt(8)
                .child(div().text_size(12).text_color(t.muted).child("按需将当前 agent 最新一轮回复翻译到此处。"))
                .child(div().text_size(11).text_color(t.dim).child("• 支持本地与远程 agent（通过 hc read 读取）"))
                .child(div().text_size(11).text_color(t.dim).child("• 译文会锁定在触发时的终端，切走 tab 不会丢失"))
                .child(div().text_size(11).text_color(t.dim).child("• 长回复或复杂界面可先选中复制，再点「翻译剪贴板」"))
                .when(Boolean(this.providerStatus?.configured), (box) =>
                  box.child(
                    div()
                      .pt(6)
                      .text_size(10.5)
                      .text_color(t.dim)
                      .child(`后端：${this.providerStatus.provider} / ${this.providerStatus.model}`),
                  ),
                ),
            ),
          ),
      );
  }
}
