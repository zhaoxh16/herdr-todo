// 翻译后端 CLI（src/translate.js）与侧栏纯逻辑（mod/translate/core.js）的单元测试。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  stripAnsi,
  truncateTail,
  resolveConfig,
  buildEndpoint,
  buildPrompts,
  buildClaudeArgs,
  createStreamJsonParser,
  callProvider,
  callClaudeCli,
  parseArgs,
  readTerminalSource,
  runCli,
  EXIT_OK,
  EXIT_ARGS,
  EXIT_CONFIG,
  EXIT_SOURCE,
  EXIT_PROVIDER,
} from "../src/translate.js";
import {
  LINE_OPTIONS,
  resolveTarget,
  makeCacheKey,
  setBoundedCache,
  completenessNote,
  parseCliResult,
  formatSourceMeta,
} from "../mod/translate/core.js";

test("stripAnsi：去除 CSI/OSC 转义并统一换行", () => {
  const raw = "\x1b]0;title\x07\x1b[32mHello\x1b[0m\r\nWorld\rLine2\n   ";
  assert.equal(stripAnsi(raw), "Hello\nWorld\nLine2");
});

test("truncateTail：超长文本保留末尾并尽量对齐行首", () => {
  const src = "line-1\nline-2\nline-3\nline-4\nlatest-answer";
  const r = truncateTail(src, 22);
  assert.equal(r.truncated, true);
  assert.equal(r.text, "line-4\nlatest-answer");

  const short = truncateTail("abc", 10);
  assert.equal(short.truncated, false);
  assert.equal(short.text, "abc");
});

test("resolveConfig：支持配置文件与环境变量回退，且不泄漏密钥到 public 信息", () => {
  const fromEnv = resolveConfig({
    fileConfig: null,
    env: { GEMINI_API_KEY: "secret-g", GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:3425/" },
    configPath: "/tmp/c.json",
  });
  assert.equal(fromEnv.configured, true);
  assert.equal(fromEnv.provider, "gemini");
  assert.equal(fromEnv.baseUrl, "http://127.0.0.1:3425");
  assert.equal(fromEnv.source, "env");

  const fromApiKeyEnv = resolveConfig({
    fileConfig: { provider: "deepseek", apiKeyEnv: "DS_KEY", baseUrl: "https://api.deepseek.com", model: "deepseek-chat" },
    env: { DS_KEY: "ds-secret" },
    configPath: "/tmp/c.json",
  });
  assert.equal(fromApiKeyEnv.configured, true);
  assert.equal(fromApiKeyEnv.provider, "openai");
  assert.equal(fromApiKeyEnv.apiKey, "ds-secret");
  assert.equal(fromApiKeyEnv.model, "deepseek-chat");
  assert.equal(fromApiKeyEnv.source, "config");

  const missing = resolveConfig({ fileConfig: null, env: {}, configPath: "/tmp/c.json" });
  assert.equal(missing.configured, false);
  assert.equal(missing.source, null);
});

test("buildEndpoint：三种协议路径拼接正确", () => {
  assert.equal(
    buildEndpoint("gemini", "http://127.0.0.1:3425", "gemini-2.5-flash"),
    "http://127.0.0.1:3425/v1beta/models/gemini-2.5-flash:generateContent",
  );
  assert.equal(
    buildEndpoint("gemini", "https://example.com/v1beta", "gemini-2.5-flash"),
    "https://example.com/v1beta/models/gemini-2.5-flash:generateContent",
  );
  assert.equal(
    buildEndpoint("openai", "https://api.openai.com/v1", "gpt-4o-mini"),
    "https://api.openai.com/v1/chat/completions",
  );
  assert.equal(
    buildEndpoint("openai", "https://api.deepseek.com", "deepseek-chat"),
    "https://api.deepseek.com/v1/chat/completions",
  );
  assert.equal(
    buildEndpoint("anthropic", "https://api.anthropic.com", "claude-3-5-haiku-latest"),
    "https://api.anthropic.com/v1/messages",
  );
});

test("buildPrompts：extract 与 direct 模式提示词区分明确", () => {
  const ex = buildPrompts({ text: "raw tui", targetLang: "zh-CN", mode: "extract" });
  assert.match(ex.system, /MOST RECENT/);
  assert.match(ex.user, /<terminal_transcript>/);

  const dr = buildPrompts({ text: "hello", targetLang: "ja", mode: "direct" });
  assert.match(dr.system, /日本語/);
  assert.equal(dr.user, "hello");
});

test("callProvider：gemini 过滤 thought part 并正确传头", async () => {
  let seen = null;
  const fetchImpl = async (url, init) => {
    seen = { url, init };
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { thought: true, text: "internal reasoning" },
                  { text: "最终译文" },
                ],
              },
            },
          ],
        }),
    };
  };
  const cfg = resolveConfig({
    fileConfig: { provider: "gemini", apiKey: "k123", baseUrl: "http://127.0.0.1:3425", model: "gemini-2.5-flash" },
    env: {},
  });
  const out = await callProvider({ config: cfg, system: "sys", user: "usr", fetchImpl });
  assert.equal(out, "最终译文");
  assert.equal(seen.url, "http://127.0.0.1:3425/v1beta/models/gemini-2.5-flash:generateContent");
  assert.equal(seen.init.headers["x-goog-api-key"], "k123");
});

test("callProvider：openai 与 anthropic 响应解析正确", async () => {
  const openaiCfg = resolveConfig({ fileConfig: { provider: "openai", apiKey: "ok" }, env: {} });
  const oOut = await callProvider({
    config: openaiCfg,
    system: "s",
    user: "u",
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: "你好世界" } }] }),
    }),
  });
  assert.equal(oOut, "你好世界");

  const anthCfg = resolveConfig({ fileConfig: { provider: "anthropic", apiKey: "ak" }, env: {} });
  const aOut = await callProvider({
    config: anthCfg,
    system: "s",
    user: "u",
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ content: [{ type: "text", text: "こんにちは" }] }),
    }),
  });
  assert.equal(aOut, "こんにちは");
});

test("readTerminalSource：整合 hc read 与 hc get 元信息", async () => {
  const execFileImpl = async (_cmd, args) => {
    if (args[0] === "read") {
      return {
        stdout: JSON.stringify({
          text: "\x1b[32mDone.\x1b[0m",
          how: "screen",
          complete: false,
          why: "working",
        }),
        stderr: "",
      };
    }
    if (args[0] === "get") {
      return {
        stdout: JSON.stringify({
          address: "dev/t1",
          turn: 12,
          status: { app: "claude-code", state: "working" },
        }),
        stderr: "",
      };
    }
    throw new Error(`unexpected ${args.join(" ")}`);
  };
  const r = await readTerminalSource("dev/t1", 200, { execFileImpl });
  assert.equal(r.text, "Done.");
  assert.equal(r.source.agent, "claude-code");
  assert.equal(r.source.turn, 12);
  assert.equal(r.source.complete, false);
  assert.equal(r.source.why, "working");
});

test("parseArgs：校验选项边界", () => {
  const ok = parseArgs(["translate", "--terminal=t18", "--lines", "150", "--to", "en", "--json"]);
  assert.equal(ok.command, "translate");
  assert.equal(ok.terminal, "t18");
  assert.equal(ok.lines, 150);
  assert.equal(ok.to, "en");
  assert.equal(ok.json, true);

  assert.throws(() => parseArgs(["--lines", "9999"]), /0–2000/);
  assert.throws(() => parseArgs(["--mode", "weird"]), /extract 或 direct/);
  assert.throws(() => parseArgs(["--unknown"]), /未知选项/);
});

test("runCli：status 不泄漏 apiKey；translate --terminal 返回完整结构化结果；未配置返回 EXIT_CONFIG", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-tr-"));
  const cfgPath = path.join(tmpDir, "config.json");
  const secret = "super-secret-key-xyz";
  await fs.writeFile(cfgPath, JSON.stringify({ provider: "openai", apiKey: secret, model: "gpt-4o-mini" }));

  // status
  let out = "";
  let code = await runCli(["status", "--json"], {
    env: { HERDR_TRANSLATE_CONFIG: cfgPath },
    stdout: (s) => { out += s; },
    stderr: () => {},
  });
  assert.equal(code, EXIT_OK);
  assert.equal(out.includes(secret), false, "status 输出不能包含 apiKey");
  const st = JSON.parse(out);
  assert.equal(st.configured, true);
  assert.equal(st.provider, "openai");

  // translate --terminal
  out = "";
  code = await runCli(["translate", "--terminal", "t18", "--lines", "100", "--to", "zh-CN", "--json"], {
    env: { HERDR_TRANSLATE_CONFIG: cfgPath },
    execFileImpl: async (_cmd, args) => {
      if (args[0] === "read") return { stdout: JSON.stringify({ text: "All tests passed.", how: "history", complete: true }), stderr: "" };
      return { stdout: JSON.stringify({ turn: 7, status: { app: "claude-code", state: "done" } }), stderr: "" };
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: "所有测试已通过。" } }] }),
    }),
    stdout: (s) => { out += s; },
    stderr: () => {},
  });
  assert.equal(code, EXIT_OK);
  const tr = JSON.parse(out);
  assert.equal(tr.ok, true);
  assert.equal(tr.translation, "所有测试已通过。");
  assert.equal(tr.source.turn, 7);
  assert.equal(tr.source.agent, "claude-code");

  // 未配置
  out = "";
  code = await runCli(["translate", "--terminal", "t18", "--json"], {
    env: { HERDR_TRANSLATE_CONFIG: path.join(tmpDir, "missing.json") },
    stdout: (s) => { out += s; },
    stderr: () => {},
  });
  assert.equal(code, EXIT_CONFIG);
  assert.equal(JSON.parse(out).error.code, "not_configured");

  // 参数错误
  out = "";
  code = await runCli(["translate", "--json"], {
    env: { HERDR_TRANSLATE_CONFIG: cfgPath },
    stdout: (s) => { out += s; },
    stderr: () => {},
  });
  assert.equal(code, EXIT_ARGS);

  // 来源读取失败
  out = "";
  code = await runCli(["translate", "--terminal", "bad", "--json"], {
    env: { HERDR_TRANSLATE_CONFIG: cfgPath },
    execFileImpl: async () => { throw Object.assign(new Error("boom"), { stderr: "terminal not found" }); },
    stdout: (s) => { out += s; },
    stderr: () => {},
  });
  assert.equal(code, EXIT_SOURCE);
  assert.equal(JSON.parse(out).error.code, "hc_read_failed");

  // 服务 HTTP 错误
  out = "";
  code = await runCli(["translate", "--terminal", "t18", "--json"], {
    env: { HERDR_TRANSLATE_CONFIG: cfgPath },
    execFileImpl: async (_cmd, args) => {
      if (args[0] === "read") return { stdout: JSON.stringify({ text: "hello", how: "screen", complete: true }), stderr: "" };
      return { stdout: JSON.stringify({ turn: 1 }), stderr: "" };
    },
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ error: { message: "bad key" } }),
    }),
    stdout: (s) => { out += s; },
    stderr: () => {},
  });
  assert.equal(code, EXIT_PROVIDER);
  assert.match(JSON.parse(out).error.message, /HTTP 401: bad key/);

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("mod/translate/core：目标解析、缓存上限、完整性提示与 CLI 解析", () => {
  const target = resolveTarget(
    { terminal: "dev/t2", pane: "p1" },
    [{ address: "dev/t2", app: "antigravity", status: "done", space_name: "s1", tab_name: "1" }],
    [],
  );
  assert.equal(target.address, "dev/t2");
  assert.equal(target.app, "antigravity");
  assert.equal(target.isAgent, true);

  const fallbackTarget = resolveTarget({ terminal: null, pane: "p2" }, [], [{ pane: "p2", terminal: "t9" }]);
  assert.equal(fallbackTarget.address, "t9");
  assert.equal(fallbackTarget.isAgent, false);

  assert.equal(makeCacheKey({ address: "t1", turn: 3, lang: "zh-CN", lines: 300 }), "t1|3|zh-CN|300");
  assert.equal(makeCacheKey({ address: "t1", turn: null, lang: "zh-CN", lines: 300 }), null);
  assert.deepEqual(LINE_OPTIONS, [50, 100, 150, 300, 600]);

  const map = new Map();
  setBoundedCache(map, "a", 1, 2);
  setBoundedCache(map, "b", 2, 2);
  setBoundedCache(map, "c", 3, 2);
  assert.deepEqual([...map.keys()], ["b", "c"]);

  assert.match(completenessNote({ complete: false, why: "working" }), /正在运行/);
  assert.equal(completenessNote({ complete: true, truncated: false }), null);
  assert.equal(formatSourceMeta({ kind: "terminal", agent: "claude-code", address: "t18", turn: 10 }), "claude-code · t18 · turn 10");

  assert.deepEqual(parseCliResult({ code: 0, stdout: JSON.stringify({ ok: true, translation: "ok" }) }), {
    ok: true,
    data: { ok: true, translation: "ok" },
  });
  assert.equal(parseCliResult({ code: 127, stderr: "not found" }).error.code, "cli_missing");
});

test("claude-cli：无需 apiKey，stdin 传正文，忽略 unrecognized_model 告警并解析 JSON 结果", async () => {
  const cfg = resolveConfig({
    fileConfig: { provider: "claude-local", model: "hy4-flash", effort: "low" },
    env: {},
    configPath: "/tmp/c.json",
  });
  assert.equal(cfg.configured, true);
  assert.equal(cfg.provider, "claude-cli");
  assert.equal(cfg.model, "hy4-flash");
  assert.equal(cfg.effort, "low");

  const args = buildClaudeArgs({ model: cfg.model, system: "SYS", effort: cfg.effort });
  assert.ok(args.includes("-p"));
  assert.ok(args.includes("--no-session-persistence"));
  assert.ok(args.includes("--safe-mode"));
  assert.ok(args.includes("--strict-mcp-config"));
  assert.equal(args[args.indexOf("--model") + 1], "hy4-flash");
  assert.equal(args[args.indexOf("--effort") + 1], "low");
  assert.equal(args[args.indexOf("--tools") + 1], "");

  const { EventEmitter } = await import("node:events");
  let seen = null;
  const spawnImpl = (bin, argv, opts) => {
    seen = { bin, argv, opts, stdin: "" };
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = {
      on() {},
      end(data) {
        seen.stdin = String(data);
        queueMicrotask(() => {
          child.stderr.emit("data", '[claude-code:unrecognized_model] {"model":"hy4-flash"}\n');
          child.stdout.emit("data", JSON.stringify({ is_error: false, result: "本地翻译结果" }));
          child.emit("close", 0);
        });
      },
    };
    child.kill = () => {};
    return child;
  };

  const out = await callClaudeCli({ config: cfg, system: "SYS", user: "USER_BODY", spawnImpl, env: { PATH: "/usr/bin" } });
  assert.equal(out, "本地翻译结果");
  assert.equal(seen.stdin, "USER_BODY");
  assert.equal(seen.argv[seen.argv.indexOf("--system-prompt") + 1], "SYS");
});

test("claude-cli 流式：解析 thinking_tokens 与 text_delta 并输出 stream-file 快照", async () => {
  const updates = [];
  const parser = createStreamJsonParser((u) => updates.push(u));
  parser.push('{"type":"system","subtype":"thinking_tokens","estimated_tokens":12}\n');
  parser.push('{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"你好"}}}\n');
  parser.push('{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"世界"}}}');
  parser.push('\n{"type":"result","is_error":false,"result":"你好世界"}\n');
  const ended = parser.end();
  assert.equal(ended.text, "你好世界");
  assert.equal(ended.thinkingTokens, 12);
  assert.deepEqual(updates.map((u) => [u.phase, u.text, u.thinkingTokens]), [
    ["thinking", "", 12],
    ["streaming", "你好", 12],
    ["streaming", "你好世界", 12],
  ]);

  const args = buildClaudeArgs({ model: "hy4-flash", system: "SYS", effort: "low", stream: true });
  assert.equal(args[args.indexOf("--output-format") + 1], "stream-json");
  assert.ok(args.includes("--include-partial-messages"));
  assert.ok(args.includes("--verbose"));

  const { EventEmitter } = await import("node:events");
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-tr-stream-"));
  const cfgPath = path.join(tmpDir, "config.json");
  const streamPath = path.join(tmpDir, "stream-1.json");
  await fs.writeFile(cfgPath, JSON.stringify({ provider: "claude-cli", model: "hy4-flash", effort: "low" }));

  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = {
      on() {},
      end() {
        queueMicrotask(() => {
          child.stdout.emit("data", '{"type":"system","subtype":"thinking_tokens","estimated_tokens":5}\n');
          child.stdout.emit("data", '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"流式"}}}\n');
          child.stdout.emit("data", '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"完成"}}}\n');
          child.stdout.emit("data", '{"type":"result","is_error":false,"result":"流式完成"}\n');
          child.emit("close", 0);
        });
      },
    };
    child.kill = () => {};
    return child;
  };

  let out = "";
  const code = await runCli(
    ["translate", "--terminal", "t18", "--stream-file", streamPath, "--json"],
    {
      env: { HERDR_TRANSLATE_CONFIG: cfgPath },
      execFileImpl: async (_cmd, a) => {
        if (a[0] === "read") return { stdout: JSON.stringify({ text: "hello", how: "history", complete: true }), stderr: "" };
        return { stdout: JSON.stringify({ turn: 9, status: { app: "claude-code", state: "done" } }), stderr: "" };
      },
      spawnImpl,
      stdout: (s) => { out += s; },
      stderr: () => {},
    },
  );
  assert.equal(code, EXIT_OK);
  assert.equal(JSON.parse(out).translation, "流式完成");
  const snap = JSON.parse(await fs.readFile(streamPath, "utf8"));
  assert.equal(snap.phase, "done");
  assert.equal(snap.text, "流式完成");
  assert.equal(snap.source.turn, 9);
  await fs.rm(tmpDir, { recursive: true, force: true });
});
