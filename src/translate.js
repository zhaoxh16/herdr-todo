// 终端输出与文本翻译后端（零第三方依赖，Node >= 18）。
//
// 配置优先级：
//   1. ~/.config/herdr-translate/config.json（可用 HERDR_TRANSLATE_CONFIG 覆盖）
//   2. 环境变量回退：OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY
//
// 仅输出结构化 JSON（--json）或纯译文，绝不在日志、报错或 status 里回显 API Key。

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_LINES = 300;
export const MAX_LINES = 2000;
export const DEFAULT_MAX_CHARS = 60_000;
export const DEFAULT_TIMEOUT_MS = 90_000;
export const DEFAULT_TARGET_LANG = "zh-CN";

export const EXIT_OK = 0;
export const EXIT_ARGS = 1;
export const EXIT_CONFIG = 2;
export const EXIT_SOURCE = 3;
export const EXIT_PROVIDER = 4;

export const LANG_LABELS = {
  "zh-CN": "简体中文",
  "zh-TW": "繁體中文",
  en: "English",
  ja: "日本語",
  ko: "한국어",
  fr: "Français",
  de: "Deutsch",
  es: "Español",
};

const PROVIDER_DEFAULTS = {
  gemini: {
    baseUrl: "https://generativelanguage.googleapis.com",
    model: "gemini-2.5-flash",
  },
  openai: {
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
  },
  anthropic: {
    baseUrl: "https://api.anthropic.com",
    model: "claude-3-5-haiku-latest",
  },
  "claude-cli": {
    baseUrl: null,
    model: "hy4-flash",
    requiresApiKey: false,
  },
};

export class TranslateError extends Error {
  constructor(code, message, exitCode = EXIT_PROVIDER) {
    super(message);
    this.name = "TranslateError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

export function defaultConfigPath(env = process.env) {
  if (env.HERDR_TRANSLATE_CONFIG) return env.HERDR_TRANSLATE_CONFIG;
  return path.join(os.homedir(), ".config", "herdr-translate", "config.json");
}

/** 去除常见 ANSI 转义序列，并统一换行、裁掉末尾空白行。 */
export function stripAnsi(input) {
  const text = String(input ?? "");
  return text
    .replace(/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g, "")
    .replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\n[ \t]*$/g, "")
    .trimEnd();
}

/** 超长文本保留尾部（最新一轮回复一定在末尾）。 */
export function truncateTail(text, maxChars = DEFAULT_MAX_CHARS) {
  const src = String(text ?? "");
  if (src.length <= maxChars) return { text: src, truncated: false };
  const sliced = src.slice(src.length - maxChars);
  const firstNl = sliced.indexOf("\n");
  const clean = firstNl >= 0 && firstNl < 400 ? sliced.slice(firstNl + 1) : sliced;
  return { text: clean, truncated: true };
}

function normalizeProviderName(raw) {
  if (!raw || typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "gemini" || v === "google") return "gemini";
  if (v === "openai" || v === "openai-compatible" || v === "deepseek" || v === "ollama") return "openai";
  if (v === "anthropic" || v === "claude") return "anthropic";
  if (v === "claude-cli" || v === "claude-code" || v === "claude-local") return "claude-cli";
  return v;
}

/** 从配置文件对象 + 环境变量解析出最终生效的配置。 */
export function resolveConfig({ fileConfig = null, env = process.env, configPath = "" } = {}) {
  const fc = fileConfig && typeof fileConfig === "object" && !Array.isArray(fileConfig) ? fileConfig : null;

  let provider = normalizeProviderName(fc?.provider);
  let apiKey = typeof fc?.apiKey === "string" && fc.apiKey.trim() ? fc.apiKey.trim() : "";
  let baseUrl = typeof fc?.baseUrl === "string" && fc.baseUrl.trim() ? fc.baseUrl.trim() : "";
  let model = typeof fc?.model === "string" && fc.model.trim() ? fc.model.trim() : "";
  let cliPath = typeof fc?.cliPath === "string" && fc.cliPath.trim() ? fc.cliPath.trim() : "";
  let effort = typeof fc?.effort === "string" && fc.effort.trim() ? fc.effort.trim() : "";
  let source = fc ? "config" : "env";
  let targetLang = typeof fc?.targetLang === "string" && fc.targetLang.trim() ? fc.targetLang.trim() : DEFAULT_TARGET_LANG;
  let timeoutMs =
    Number.isFinite(fc?.timeoutMs) && fc.timeoutMs > 0 ? Math.min(600_000, Math.round(fc.timeoutMs)) : DEFAULT_TIMEOUT_MS;

  if (!apiKey && typeof fc?.apiKeyEnv === "string" && fc.apiKeyEnv.trim()) {
    const v = env[fc.apiKeyEnv.trim()];
    if (typeof v === "string" && v.trim()) apiKey = v.trim();
  }

  const needsApiKey = provider ? PROVIDER_DEFAULTS[provider]?.requiresApiKey !== false : true;

  // 如果配置文件没给出完整 provider/key，按 OPENAI → ANTHROPIC → GEMINI 回退到环境变量。
  if (!provider || (needsApiKey && !apiKey)) {
    if (!provider && env.OPENAI_API_KEY?.trim()) {
      provider = "openai";
      source = fc ? "config+env" : "env";
    } else if (!provider && env.ANTHROPIC_API_KEY?.trim()) {
      provider = "anthropic";
      source = fc ? "config+env" : "env";
    } else if (!provider && env.GEMINI_API_KEY?.trim()) {
      provider = "gemini";
      source = fc ? "config+env" : "env";
    }

    if (provider === "openai") {
      if (!apiKey && env.OPENAI_API_KEY?.trim()) apiKey = env.OPENAI_API_KEY.trim();
      if (!baseUrl && env.OPENAI_BASE_URL?.trim()) baseUrl = env.OPENAI_BASE_URL.trim();
      if (!model && env.OPENAI_MODEL?.trim()) model = env.OPENAI_MODEL.trim();
    } else if (provider === "anthropic") {
      if (!apiKey && env.ANTHROPIC_API_KEY?.trim()) apiKey = env.ANTHROPIC_API_KEY.trim();
      if (!baseUrl && env.ANTHROPIC_BASE_URL?.trim()) baseUrl = env.ANTHROPIC_BASE_URL.trim();
      if (!model && env.ANTHROPIC_MODEL?.trim()) model = env.ANTHROPIC_MODEL.trim();
    } else if (provider === "gemini") {
      if (!apiKey && env.GEMINI_API_KEY?.trim()) apiKey = env.GEMINI_API_KEY.trim();
      if (!baseUrl && (env.GOOGLE_GEMINI_BASE_URL?.trim() || env.GEMINI_BASE_URL?.trim())) {
        baseUrl = (env.GOOGLE_GEMINI_BASE_URL || env.GEMINI_BASE_URL).trim();
      }
      if (!model && env.GEMINI_MODEL?.trim()) model = env.GEMINI_MODEL.trim();
    }
  }

  // 即使 config 指定了 apiKey，也允许用对应 provider 的 env baseUrl 补齐未填项。
  const defaults = PROVIDER_DEFAULTS[provider];
  if (defaults) {
    if (!baseUrl && defaults.baseUrl) {
      if (provider === "gemini") baseUrl = env.GOOGLE_GEMINI_BASE_URL?.trim() || env.GEMINI_BASE_URL?.trim() || defaults.baseUrl;
      else if (provider === "openai") baseUrl = env.OPENAI_BASE_URL?.trim() || defaults.baseUrl;
      else if (provider === "anthropic") baseUrl = env.ANTHROPIC_BASE_URL?.trim() || defaults.baseUrl;
      else baseUrl = defaults.baseUrl;
    }
    if (!model) model = defaults.model;
  }

  const configured = Boolean(provider && PROVIDER_DEFAULTS[provider] && (!needsApiKey || apiKey));
  return {
    configured,
    provider: provider || null,
    apiKey: apiKey || null,
    baseUrl: baseUrl ? baseUrl.replace(/\/+$/, "") : null,
    model: model || null,
    cliPath: cliPath || null,
    effort: effort || null,
    targetLang,
    timeoutMs,
    source: configured ? source : null,
    configPath,
  };
}

export async function loadConfig({ configPath = defaultConfigPath(), env = process.env } = {}) {
  let fileConfig = null;
  try {
    const raw = await fs.readFile(configPath, "utf8");
    try {
      fileConfig = JSON.parse(raw);
    } catch (err) {
      throw new TranslateError("bad_config", `配置文件 ${configPath} 不是合法 JSON：${err.message}`, EXIT_CONFIG);
    }
    if (!fileConfig || typeof fileConfig !== "object" || Array.isArray(fileConfig)) {
      throw new TranslateError("bad_config", `配置文件 ${configPath} 顶层必须是 JSON 对象`, EXIT_CONFIG);
    }
  } catch (err) {
    if (err instanceof TranslateError) throw err;
    if (err?.code !== "ENOENT") {
      throw new TranslateError("bad_config", `读取配置文件 ${configPath} 失败：${err.message}`, EXIT_CONFIG);
    }
  }
  return resolveConfig({ fileConfig, env, configPath });
}

export function publicConfigInfo(cfg) {
  return {
    configured: cfg.configured,
    provider: cfg.provider,
    model: cfg.model,
    baseUrl: cfg.baseUrl,
    ...(cfg.provider === "claude-cli" && cfg.cliPath ? { cliPath: cfg.cliPath } : {}),
    ...(cfg.provider === "claude-cli" && cfg.effort ? { effort: cfg.effort } : {}),
    targetLang: cfg.targetLang,
    source: cfg.source,
    configPath: cfg.configPath,
  };
}

export function buildEndpoint(provider, baseUrl, model) {
  const base = String(baseUrl || PROVIDER_DEFAULTS[provider]?.baseUrl || "").replace(/\/+$/, "");
  if (provider === "gemini") {
    if (/:generateContent$/i.test(base)) return base;
    const encoded = encodeURIComponent(model);
    if (/\/v1(?:beta)?$/i.test(base)) return `${base}/models/${encoded}:generateContent`;
    return `${base}/v1beta/models/${encoded}:generateContent`;
  }
  if (provider === "openai") {
    if (/\/chat\/completions$/i.test(base)) return base;
    if (/\/v\d+(?:\.\d+)?(?:beta)?$/i.test(base)) return `${base}/chat/completions`;
    return `${base}/v1/chat/completions`;
  }
  if (provider === "anthropic") {
    if (/\/v1\/messages$/i.test(base)) return base;
    if (/\/v1$/i.test(base)) return `${base}/messages`;
    return `${base}/v1/messages`;
  }
  throw new TranslateError("unsupported_provider", `不支持的翻译服务：${provider}`, EXIT_CONFIG);
}

export function describeLang(code) {
  return LANG_LABELS[code] || code;
}

export function buildPrompts({ text, targetLang = DEFAULT_TARGET_LANG, mode = "extract" }) {
  const langName = `${describeLang(targetLang)} (${targetLang})`;
  if (mode === "direct") {
    return {
      system: [
        `You are a precise technical translator.`,
        `Translate the user-provided content into ${langName}.`,
        `Rules:`,
        `- Preserve Markdown structure, headings, lists, tables, code blocks, inline code, file paths, CLI commands, URLs, error codes, and identifiers verbatim.`,
        `- Do not add explanations, greetings, or commentary. Output ONLY the translated content.`,
        `- If the content is already in ${langName}, keep it clean and natural without altering technical details.`,
      ].join("\n"),
      user: text,
    };
  }

  return {
    system: [
      `You extract and translate the latest assistant response from a raw coding-agent terminal transcript.`,
      `Target language: ${langName}.`,
      `Rules:`,
      `1. Identify ONLY the MOST RECENT completed assistant/agent response near the end of the transcript. If the newest user prompt at the very end only has thinking/tool-call progress lines (e.g. "Thought for...", "Ran (...)", "Running...") and no final assistant text yet, extract the most recent completed assistant response above it instead.`,
      `2. Exclude: older turns, the user prompt line, TUI box borders, status bars, bottom key hints, permission/bypass footers, spinners, recap banners, and noisy tool-call progress lines unless the agent's final answer clearly refers to them.`,
      `3. Repair hard-wrapped prose lines caused by terminal width so paragraphs read naturally.`,
      `4. Translate prose into clear, accurate ${langName}.`,
      `5. Preserve Markdown formatting, code blocks, inline code, file paths, commands, commit hashes, branch names, URLs, and identifiers verbatim.`,
      `6. Output ONLY the translated latest response—no preamble like "Here is the translation" and no wrapper fences around the whole reply.`,
      `7. Only if there is genuinely no assistant response anywhere in the transcript, briefly state that in ${langName}.`,
    ].join("\n"),
    user: [
      `Below is raw terminal text captured from a coding agent. Extract ONLY the latest assistant response and translate it into ${langName}.`,
      ``,
      `<terminal_transcript>`,
      text,
      `</terminal_transcript>`,
    ].join("\n"),
  };
}

function extractErrorMessage(bodyText, status) {
  const trimmed = String(bodyText || "").trim();
  if (!trimmed) return `HTTP ${status}`;
  try {
    const parsed = JSON.parse(trimmed);
    const msg = parsed?.error?.message || parsed?.message || parsed?.error;
    if (typeof msg === "string" && msg.trim()) return `HTTP ${status}: ${msg.trim().slice(0, 300)}`;
  } catch {}
  return `HTTP ${status}: ${trimmed.slice(0, 300)}`;
}

function parseProviderText(provider, data) {
  if (provider === "gemini") {
    const parts = data?.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) {
      const out = parts
        .filter((p) => !p?.thought && typeof p?.text === "string")
        .map((p) => p.text)
        .join("")
        .trim();
      if (out) return out;
    }
    const blockReason = data?.promptFeedback?.blockReason || data?.candidates?.[0]?.finishReason;
    if (blockReason) {
      throw new TranslateError("provider_empty", `模型未返回译文（${blockReason}）`, EXIT_PROVIDER);
    }
  } else if (provider === "openai") {
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content === "string" && content.trim()) return content.trim();
    if (Array.isArray(content)) {
      const out = content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("").trim();
      if (out) return out;
    }
  } else if (provider === "anthropic") {
    const blocks = data?.content;
    if (Array.isArray(blocks)) {
      const out = blocks
        .filter((b) => b?.type === "text" && typeof b?.text === "string")
        .map((b) => b.text)
        .join("")
        .trim();
      if (out) return out;
    }
  }
  throw new TranslateError("provider_empty", `翻译服务返回了空结果`, EXIT_PROVIDER);
}

async function resolveClaudeBin({ cliPath = null, env = process.env } = {}) {
  if (cliPath) return cliPath;
  if (env.CLAUDE_BIN) return env.CLAUDE_BIN;
  const home = os.homedir();
  const candidates = [
    path.join(path.dirname(process.execPath), "claude"),
    path.join(home, ".local", "bin", "claude"),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
    "/usr/bin/claude",
  ];
  for (const c of candidates) {
    try {
      await fs.access(c);
      return c;
    } catch {}
  }
  return "claude";
}

function augmentedPathForBin(binPath, env = process.env) {
  const parts = [];
  if (binPath && path.isAbsolute(binPath)) parts.push(path.dirname(binPath));
  parts.push(path.dirname(process.execPath));
  if (env.PATH) parts.push(env.PATH);
  parts.push("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin");
  return [...new Set(parts.filter(Boolean))].join(path.delimiter);
}

export function buildClaudeArgs({ model, system, effort = null, stream = false }) {
  const args = [
    "-p",
    "--model",
    model,
    "--no-session-persistence",
    "--tools",
    "",
    "--safe-mode",
    "--strict-mcp-config",
    "--output-format",
    stream ? "stream-json" : "json",
    ...(stream ? ["--include-partial-messages", "--verbose"] : []),
    "--system-prompt",
    system,
  ];
  if (effort) args.push("--effort", effort);
  return args;
}

export function createStreamJsonParser(onUpdate = () => {}) {
  let buffer = "";
  let text = "";
  let thinkingTokens = 0;
  let resultObj = null;
  let lastPhase = null;

  const emit = (phase) => {
    lastPhase = phase;
    onUpdate({ phase, text, thinkingTokens });
  };

  const handleLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line || line[0] !== "{") return;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    if (!obj || typeof obj !== "object") return;

    if (obj.type === "system" && obj.subtype === "thinking_tokens") {
      if (typeof obj.estimated_tokens === "number") thinkingTokens = obj.estimated_tokens;
      if (lastPhase !== "streaming") emit("thinking");
      return;
    }

    if (obj.type === "stream_event") {
      const ev = obj.event;
      if (ev?.type === "content_block_delta") {
        if (ev.delta?.type === "text_delta" && typeof ev.delta.text === "string" && ev.delta.text) {
          text += ev.delta.text;
          emit("streaming");
        }
      }
      return;
    }

    if (obj.type === "result") {
      resultObj = obj;
      if (!text && typeof obj.result === "string" && obj.result.trim()) {
        text = obj.result.trim();
      }
    }
  };

  return {
    push(chunk) {
      buffer += String(chunk ?? "");
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        handleLine(line);
      }
    },
    end() {
      if (buffer.trim()) handleLine(buffer);
      buffer = "";
      return { text, thinkingTokens, resultObj };
    },
  };
}

export async function callClaudeCli({
  config,
  system,
  user,
  env = process.env,
  spawnImpl = spawn,
  timeoutMs,
  onStream = null,
}) {
  const bin = await resolveClaudeBin({ cliPath: config.cliPath, env });
  const streaming = typeof onStream === "function";
  const args = buildClaudeArgs({ model: config.model, system, effort: config.effort, stream: streaming });
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : config.timeoutMs || DEFAULT_TIMEOUT_MS;
  const childEnv = { ...env, PATH: augmentedPathForBin(bin, env) };

  return await new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const parser = streaming ? createStreamJsonParser(onStream) : null;

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };

    let child;
    try {
      child = spawnImpl(bin, args, { env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      finish(new TranslateError("cli_spawn_failed", `启动本地 claude 失败：${err?.message || String(err)}`, EXIT_PROVIDER));
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch {}
      setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, 2000).unref?.();
    }, limit);

    child.stdout?.on("data", (chunk) => {
      if (parser) parser.push(chunk);
      else stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (err) => {
      const msg = err?.code === "ENOENT"
        ? `未找到本地 claude 命令（${bin}）`
        : `调用本地 claude 失败：${err?.message || String(err)}`;
      finish(new TranslateError("cli_spawn_failed", msg, EXIT_PROVIDER));
    });
    child.on("close", (code) => {
      if (timedOut) {
        finish(new TranslateError("provider_timeout", `翻译请求超时（>${Math.round(limit / 1000)}s）`, EXIT_PROVIDER));
        return;
      }
      if (parser) {
        const parsedStream = parser.end();
        const resObj = parsedStream.resultObj;
        if (resObj?.is_error) {
          const msg = typeof resObj.result === "string" && resObj.result.trim()
            ? resObj.result.trim().slice(0, 300)
            : `claude 返回错误（${resObj.subtype || "error"}）`;
          finish(new TranslateError("provider_http", msg, EXIT_PROVIDER));
          return;
        }
        const finalText = (typeof resObj?.result === "string" && resObj.result.trim())
          ? resObj.result.trim()
          : parsedStream.text.trim();
        if (finalText) {
          finish(null, finalText);
          return;
        }
        if (code !== 0) {
          const cleanErr = stderr
            .split("\n")
            .filter((l) => l.trim() && !l.includes("[claude-code:unrecognized_model]"))
            .join(" ")
            .trim();
          finish(
            new TranslateError(
              "provider_http",
              cleanErr ? `claude 退出码 ${code}: ${cleanErr.slice(0, 300)}` : `claude 执行失败（退出码 ${code}）`,
              EXIT_PROVIDER,
            ),
          );
          return;
        }
        finish(new TranslateError("provider_empty", "本地 claude 返回了空译文", EXIT_PROVIDER));
        return;
      }
      const trimmedOut = stdout.trim();
      if (trimmedOut) {
        let parsed = null;
        try {
          parsed = JSON.parse(trimmedOut);
        } catch {
          // 非 JSON 兜底见下。
        }
        if (parsed && typeof parsed === "object") {
          if (parsed.is_error) {
            const msg = typeof parsed.result === "string" && parsed.result.trim()
              ? parsed.result.trim().slice(0, 300)
              : `claude 返回错误（${parsed.subtype || "error"}）`;
            finish(new TranslateError("provider_http", msg, EXIT_PROVIDER));
            return;
          }
          if (typeof parsed.result === "string" && parsed.result.trim()) {
            finish(null, parsed.result.trim());
            return;
          }
          finish(new TranslateError("provider_empty", "本地 claude 返回了空译文", EXIT_PROVIDER));
          return;
        }
      }
      if (code !== 0) {
        const cleanErr = stderr
          .split("\n")
          .filter((l) => l.trim() && !l.includes("[claude-code:unrecognized_model]"))
          .join(" ")
          .trim();
        finish(
          new TranslateError(
            "provider_http",
            cleanErr ? `claude 退出码 ${code}: ${cleanErr.slice(0, 300)}` : `claude 执行失败（退出码 ${code}）`,
            EXIT_PROVIDER,
          ),
        );
        return;
      }
      if (trimmedOut) {
        finish(null, trimmedOut);
        return;
      }
      finish(new TranslateError("provider_empty", "本地 claude 返回了空结果", EXIT_PROVIDER));
    });

    child.stdin?.on("error", () => {});
    child.stdin?.end(String(user ?? ""), "utf8");
  });
}

export async function callProvider({
  config,
  system,
  user,
  fetchImpl = globalThis.fetch,
  spawnImpl = spawn,
  env = process.env,
  timeoutMs,
  onStream = null,
}) {
  if (!config?.configured) {
    throw new TranslateError(
      "not_configured",
      `未配置翻译服务。请创建 ${config?.configPath || defaultConfigPath()} 或设置 GEMINI_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY。`,
      EXIT_CONFIG,
    );
  }
  if (config.provider === "claude-cli") {
    return callClaudeCli({ config, system, user, env, spawnImpl, timeoutMs, onStream });
  }
  const url = buildEndpoint(config.provider, config.baseUrl, config.model);
  let headers;
  let body;

  if (config.provider === "gemini") {
    headers = {
      "content-type": "application/json",
      "x-goog-api-key": config.apiKey,
    };
    body = {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: user }] }],
      generationConfig: { temperature: 0.2 },
    };
  } else if (config.provider === "openai") {
    headers = {
      "content-type": "application/json",
      authorization: `Bearer ${config.apiKey}`,
    };
    body = {
      model: config.model,
      temperature: 0.2,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    };
  } else if (config.provider === "anthropic") {
    headers = {
      "content-type": "application/json",
      "x-api-key": config.apiKey,
      "anthropic-version": "2023-06-01",
    };
    body = {
      model: config.model,
      max_tokens: 4096,
      temperature: 0.2,
      system,
      messages: [{ role: "user", content: user }],
    };
  } else {
    throw new TranslateError("unsupported_provider", `不支持的翻译服务：${config.provider}`, EXIT_CONFIG);
  }

  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : config.timeoutMs || DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limit);
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const rawText = await res.text();
    if (!res.ok) {
      throw new TranslateError("provider_http", extractErrorMessage(rawText, res.status), EXIT_PROVIDER);
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new TranslateError("provider_bad_json", "翻译服务返回了非 JSON 响应", EXIT_PROVIDER);
    }
    return parseProviderText(config.provider, parsed);
  } catch (err) {
    if (err instanceof TranslateError) throw err;
    if (err?.name === "AbortError") {
      throw new TranslateError("provider_timeout", `翻译请求超时（>${Math.round(limit / 1000)}s）`, EXIT_PROVIDER);
    }
    throw new TranslateError("provider_network", `请求翻译服务失败：${err?.message || String(err)}`, EXIT_PROVIDER);
  } finally {
    clearTimeout(timer);
  }
}

async function resolveHcBin(env = process.env) {
  if (env.HC_BIN) return env.HC_BIN;
  const home = os.homedir();
  const candidates = [
    path.join(home, ".local", "bin", "hc"),
    "/opt/homebrew/bin/hc",
    "/usr/local/bin/hc",
    "/usr/bin/hc",
  ];
  for (const c of candidates) {
    try {
      await fs.access(c);
      return c;
    } catch {}
  }
  return "hc";
}

export async function readTerminalSource(addr, lines = DEFAULT_LINES, { env = process.env, execFileImpl = execFileAsync } = {}) {
  const hc = await resolveHcBin(env);
  let readJson;
  try {
    const { stdout } = await execFileImpl(hc, ["read", addr, "--lines", String(lines), "--json"], {
      maxBuffer: 16 * 1024 * 1024,
      timeout: 20_000,
    });
    readJson = JSON.parse(stdout);
  } catch (err) {
    const detail = err?.stderr?.trim() || err?.message || String(err);
    throw new TranslateError("hc_read_failed", `读取终端 ${addr} 失败：${detail}`, EXIT_SOURCE);
  }

  let meta = null;
  try {
    const { stdout } = await execFileImpl(hc, ["get", addr, "--json"], {
      maxBuffer: 2 * 1024 * 1024,
      timeout: 10_000,
    });
    meta = JSON.parse(stdout);
  } catch {
    // 元信息失败不阻断翻译，仍可用 readJson 正常完成。
  }

  const cleaned = stripAnsi(readJson?.text || "");
  if (!cleaned.trim()) {
    throw new TranslateError("empty_source", `终端 ${addr} 当前没有可读内容`, EXIT_SOURCE);
  }
  const { text, truncated } = truncateTail(cleaned);
  return {
    text,
    source: {
      kind: "terminal",
      address: addr,
      agent: meta?.status?.app || meta?.agent || null,
      status: meta?.status?.state || null,
      turn: typeof meta?.turn === "number" ? meta.turn : null,
      how: readJson?.how || null,
      complete: readJson?.complete !== false,
      why: readJson?.why || null,
      truncated,
      lines,
      chars: cleaned.length,
    },
  };
}

export async function readClipboardSource({ platform = process.platform, execFileImpl = execFileAsync } = {}) {
  const candidates =
    platform === "darwin"
      ? [["pbpaste", []]]
      : [
          ["wl-paste", ["--no-newline"]],
          ["xclip", ["-selection", "clipboard", "-o"]],
          ["xsel", ["--clipboard", "--output"]],
        ];
  let lastErr = null;
  for (const [cmd, args] of candidates) {
    try {
      const { stdout } = await execFileImpl(cmd, args, { maxBuffer: 8 * 1024 * 1024, timeout: 5_000 });
      const cleaned = stripAnsi(stdout || "");
      if (!cleaned.trim()) {
        throw new TranslateError("empty_source", "剪贴板为空，请先复制需要翻译的文本", EXIT_SOURCE);
      }
      const { text, truncated } = truncateTail(cleaned);
      return {
        text,
        source: {
          kind: "clipboard",
          address: null,
          agent: null,
          status: null,
          turn: null,
          how: "clipboard",
          complete: !truncated,
          why: truncated ? "truncated" : null,
          truncated,
          lines: null,
          chars: cleaned.length,
        },
      };
    } catch (err) {
      if (err instanceof TranslateError) throw err;
      lastErr = err;
    }
  }
  throw new TranslateError(
    "clipboard_failed",
    `读取剪贴板失败：${lastErr?.message || "未找到可用剪贴板命令"}`,
    EXIT_SOURCE,
  );
}

export async function readFileOrStdinSource(inputPath, { readFileImpl = (p) => fs.readFile(p, "utf8"), stdin = process.stdin } = {}) {
  let raw;
  try {
    if (inputPath === "-") {
      const chunks = [];
      for await (const chunk of stdin) chunks.push(chunk);
      raw = Buffer.concat(chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(c)))).toString("utf8");
    } else {
      raw = await readFileImpl(inputPath);
    }
  } catch (err) {
    throw new TranslateError("input_failed", `读取输入 ${inputPath} 失败：${err?.message || String(err)}`, EXIT_SOURCE);
  }
  const cleaned = stripAnsi(raw || "");
  if (!cleaned.trim()) {
    throw new TranslateError("empty_source", "输入内容为空", EXIT_SOURCE);
  }
  const { text, truncated } = truncateTail(cleaned);
  return {
    text,
    source: {
      kind: inputPath === "-" ? "stdin" : "file",
      address: null,
      agent: null,
      status: null,
      turn: null,
      how: inputPath === "-" ? "stdin" : "file",
      complete: !truncated,
      why: truncated ? "truncated" : null,
      truncated,
      lines: null,
      chars: cleaned.length,
    },
  };
}

export function parseArgs(argv) {
  const args = [...argv];
  const opts = {
    command: "translate",
    terminal: null,
    clipboard: false,
    input: null,
    lines: DEFAULT_LINES,
    to: null,
    mode: null,
    streamFile: null,
    json: false,
    timeoutMs: null,
    help: false,
  };

  if (args[0] && !args[0].startsWith("-")) {
    opts.command = args.shift();
  }

  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (raw === "-h" || raw === "--help") {
      opts.help = true;
      continue;
    }
    if (raw === "--json") {
      opts.json = true;
      continue;
    }
    if (raw === "--clipboard") {
      opts.clipboard = true;
      continue;
    }
    const eq = raw.indexOf("=");
    const key = eq >= 0 ? raw.slice(0, eq) : raw;
    const next = () => {
      if (eq >= 0) return raw.slice(eq + 1);
      if (i + 1 >= args.length) throw new TranslateError("bad_args", `选项 ${key} 缺少参数值`, EXIT_ARGS);
      return args[++i];
    };
    if (key === "--terminal") {
      opts.terminal = next();
    } else if (key === "--input") {
      opts.input = next();
    } else if (key === "--to" || key === "--lang") {
      opts.to = next();
    } else if (key === "--lines") {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 0 || n > MAX_LINES) {
        throw new TranslateError("bad_args", `--lines 必须是 0–${MAX_LINES} 的整数`, EXIT_ARGS);
      }
      opts.lines = n;
    } else if (key === "--mode") {
      const m = next();
      if (m !== "extract" && m !== "direct") {
        throw new TranslateError("bad_args", `--mode 仅支持 extract 或 direct`, EXIT_ARGS);
      }
      opts.mode = m;
    } else if (key === "--stream-file") {
      opts.streamFile = next();
    } else if (key === "--timeout") {
      const ms = Number(next());
      if (!Number.isFinite(ms) || ms <= 0 || ms > 600_000) {
        throw new TranslateError("bad_args", "--timeout 必须是 1–600000 的毫秒数", EXIT_ARGS);
      }
      opts.timeoutMs = Math.round(ms);
    } else {
      throw new TranslateError("bad_args", `未知选项：${raw}`, EXIT_ARGS);
    }
  }
  return opts;
}

const USAGE = `用法：
  herdr-translate status [--json]
  herdr-translate translate --terminal <addr> [--lines 300] [--to zh-CN] [--mode extract|direct] [--stream-file <path>] [--json]
  herdr-translate translate --clipboard [--to zh-CN] [--stream-file <path>] [--json]
  herdr-translate translate --input <file|-> [--to zh-CN] [--mode extract|direct] [--stream-file <path>] [--json]

配置文件：~/.config/herdr-translate/config.json（或 HERDR_TRANSLATE_CONFIG）
示例：
  { "provider": "gemini", "model": "gemini-2.5-flash", "apiKey": "..." }
  { "provider": "openai", "baseUrl": "https://api.openai.com/v1", "model": "gpt-4o-mini", "apiKey": "..." }
  { "provider": "anthropic", "model": "claude-3-5-haiku-latest", "apiKey": "..." }
  { "provider": "claude-cli", "model": "hy4-flash", "effort": "low" }
也支持省略 apiKey，改用 "apiKeyEnv": "GEMINI_API_KEY" 或直接通过环境变量提供。
`;

async function cleanupOldStreamFiles(dir, maxAgeMs = 10 * 60 * 1000) {
  try {
    const entries = await fs.readdir(dir);
    const now = Date.now();
    await Promise.all(
      entries
        .filter((name) => /^stream-.*\.json$/.test(name))
        .map(async (name) => {
          const full = path.join(dir, name);
          try {
            const st = await fs.stat(full);
            if (now - st.mtimeMs > maxAgeMs) await fs.unlink(full);
          } catch {}
        }),
    );
  } catch {}
}

function createStreamWriter(streamFile) {
  if (!streamFile) return null;
  const dir = path.dirname(streamFile);
  const tmpFile = `${streamFile}.tmp.${process.pid}`;
  let prepared = false;
  let lastWriteMs = 0;
  let lastPhase = null;
  let pending = null;
  let timer = null;
  let chain = Promise.resolve();

  const writeNow = (payload) => {
    lastWriteMs = Date.now();
    lastPhase = payload.phase;
    const data = JSON.stringify(payload);
    chain = chain.then(async () => {
      try {
        if (!prepared) {
          await fs.mkdir(dir, { recursive: true });
          prepared = true;
          cleanupOldStreamFiles(dir).catch(() => {});
        }
        await fs.writeFile(tmpFile, data, "utf8");
        await fs.rename(tmpFile, streamFile);
      } catch {
        // 流式快照只是展示优化，失败不应中断主翻译流程。
      }
    });
    return chain;
  };

  return {
    update(payload, { force = false } = {}) {
      const now = Date.now();
      if (force || payload.phase !== lastPhase || now - lastWriteMs >= 80) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        pending = null;
        writeNow(payload);
        return;
      }
      pending = payload;
      if (!timer) {
        timer = setTimeout(() => {
          timer = null;
          if (pending) {
            const p = pending;
            pending = null;
            writeNow(p);
          }
        }, 80);
        timer.unref?.();
      }
    },
    async flush(finalPayload) {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      pending = null;
      if (finalPayload) writeNow(finalPayload);
      await chain;
    },
  };
}

export async function runCli(
  argv,
  {
    env = process.env,
    fetchImpl = globalThis.fetch,
    spawnImpl = spawn,
    execFileImpl = execFileAsync,
    stdout = (s) => process.stdout.write(s),
    stderr = (s) => process.stderr.write(s),
  } = {},
) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    const wantJson = argv.includes("--json");
    if (wantJson) stdout(`${JSON.stringify({ ok: false, error: { code: err.code || "bad_args", message: err.message } })}\n`);
    else stderr(`herdr-translate: ${err.message}\n`);
    return err.exitCode || EXIT_ARGS;
  }

  if (opts.help || opts.command === "help") {
    stdout(USAGE);
    return EXIT_OK;
  }

  const streamWriter = createStreamWriter(opts.streamFile);
  const started = Date.now();
  let capturedSource = null;
  let activeCfg = null;
  let activeTargetLang = null;
  let activeMode = null;

  try {
    if (opts.command === "status") {
      const cfg = await loadConfig({ configPath: defaultConfigPath(env), env });
      const info = publicConfigInfo(cfg);
      if (opts.json) stdout(`${JSON.stringify({ ok: true, ...info })}\n`);
      else if (info.configured) stdout(`已配置：${info.provider} / ${info.model}（来源：${info.source}）\n`);
      else stdout(`未配置：请创建 ${info.configPath} 或设置 GEMINI_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY\n`);
      return EXIT_OK;
    }

    if (opts.command !== "translate") {
      throw new TranslateError("bad_args", `未知命令：${opts.command}`, EXIT_ARGS);
    }

    const sourceCount = Number(Boolean(opts.terminal)) + Number(opts.clipboard) + Number(opts.input !== null);
    if (sourceCount !== 1) {
      throw new TranslateError("bad_args", "请恰好指定一个输入源：--terminal、--clipboard 或 --input", EXIT_ARGS);
    }

    const cfg = await loadConfig({ configPath: defaultConfigPath(env), env });
    if (!cfg.configured) {
      throw new TranslateError(
        "not_configured",
        `未配置翻译服务。请创建 ${cfg.configPath} 或设置 GEMINI_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY。`,
        EXIT_CONFIG,
      );
    }

    const targetLang = opts.to || cfg.targetLang || DEFAULT_TARGET_LANG;
    const mode = opts.mode || (opts.terminal ? "extract" : "direct");
    activeCfg = cfg;
    activeTargetLang = targetLang;
    activeMode = mode;

    streamWriter?.update({
      phase: "reading",
      source: opts.terminal ? { kind: "terminal", address: opts.terminal } : null,
      mode,
      targetLang,
      provider: cfg.provider,
      model: cfg.model,
      thinkingTokens: 0,
      text: "",
      elapsedMs: Date.now() - started,
      error: null,
    }, { force: true });

    const captured = opts.terminal
      ? await readTerminalSource(opts.terminal, opts.lines, { env, execFileImpl })
      : opts.clipboard
        ? await readClipboardSource({ execFileImpl })
        : await readFileOrStdinSource(opts.input);
    capturedSource = captured.source;

    streamWriter?.update({
      phase: "thinking",
      source: captured.source,
      mode,
      targetLang,
      provider: cfg.provider,
      model: cfg.model,
      thinkingTokens: 0,
      text: "",
      elapsedMs: Date.now() - started,
      error: null,
    }, { force: true });

    const { system, user } = buildPrompts({ text: captured.text, targetLang, mode });
    const onStream = streamWriter
      ? ({ phase, text, thinkingTokens }) => {
          streamWriter.update({
            phase,
            source: captured.source,
            mode,
            targetLang,
            provider: cfg.provider,
            model: cfg.model,
            thinkingTokens,
            text,
            elapsedMs: Date.now() - started,
            error: null,
          });
        }
      : null;

    const translation = await callProvider({
      config: cfg,
      system,
      user,
      fetchImpl,
      spawnImpl,
      env,
      timeoutMs: opts.timeoutMs || cfg.timeoutMs,
      onStream,
    });
    const elapsedMs = Date.now() - started;

    await streamWriter?.flush({
      phase: "done",
      source: captured.source,
      mode,
      targetLang,
      provider: cfg.provider,
      model: cfg.model,
      thinkingTokens: 0,
      text: translation,
      elapsedMs,
      error: null,
    });

    if (opts.json) {
      stdout(
        `${JSON.stringify({
          ok: true,
          source: captured.source,
          mode,
          targetLang,
          provider: cfg.provider,
          model: cfg.model,
          translation,
          elapsedMs,
        })}\n`,
      );
    } else {
      stdout(`${translation}\n`);
    }
    return EXIT_OK;
  } catch (err) {
    const code = err instanceof TranslateError ? err.code : "internal_error";
    const message = err?.message || String(err);
    const exitCode = err instanceof TranslateError ? err.exitCode : EXIT_PROVIDER;
    await streamWriter?.flush({
      phase: "error",
      source: capturedSource,
      mode: activeMode,
      targetLang: activeTargetLang,
      provider: activeCfg?.provider || null,
      model: activeCfg?.model || null,
      thinkingTokens: 0,
      text: "",
      elapsedMs: Date.now() - started,
      error: { code, message },
    });
    if (opts.json) stdout(`${JSON.stringify({ ok: false, error: { code, message } })}\n`);
    else stderr(`herdr-translate: ${message}\n`);
    return exitCode;
  }
}
