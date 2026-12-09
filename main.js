/**
 * CoT Translation — main process.
 *
 * Three paid/free channels share one job:
 *   free     — Google translate endpoint, no key, no model quota.
 *   existing — a model already added in the app, with the app's own key.
 *   custom   — the user's own OpenAI-compatible endpoint and key.
 *
 * The renderer asks for a job, then polls it, because `plugin.call` is short.
 */

const DEFAULTS = Object.freeze({
  enabled: true,
  autoTranslateOnExpand: true,
  mode: "existing",
  modelKey: "",
  customBaseUrl: "https://api.deepseek.com/v1",
  customModelId: "deepseek-chat",
  customApiKey: "",
  targetLanguage: "zh-CN",
  maxChars: 4000,
  minChars: 8,
  settleMs: 300,
  growthPercent: 25,
  showOriginalFirst: false,
  labelStyle: "compact",
});
const MODES = new Set(["free", "existing", "custom"]);
const JOB_TTL_MS = 120000;
const GOOGLE_LIMIT = 1500;
const CHUNK_HARD_LIMIT = 200;

const cache = new Map();
const jobs = new Map();
const inFlight = new Map(); // cache key -> the job id still running for that key
let seq = 0;

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(number)));
}

function text(value, fallback = "") {
  return typeof value === "string" ? value.trim() : fallback;
}

async function settings() {
  let raw = {};
  try {
    raw = (await pi.plugin.getSettings()) || {};
  } catch {
    raw = {};
  }
  const mode = MODES.has(raw.mode) ? raw.mode : DEFAULTS.mode;
  return {
    enabled: raw.enabled !== false,
    autoTranslateOnExpand: raw.autoTranslateOnExpand !== false,
    mode,
    modelKey: text(raw.modelKey),
    customBaseUrl: text(raw.customBaseUrl, DEFAULTS.customBaseUrl).replace(/\/+$/, ""),
    customModelId: text(raw.customModelId, DEFAULTS.customModelId),
    customApiKey: text(raw.customApiKey),
    targetLanguage: text(raw.targetLanguage, DEFAULTS.targetLanguage),
    maxChars: clampNumber(raw.maxChars, 400, 12000, DEFAULTS.maxChars),
    minChars: clampNumber(raw.minChars, 1, 2000, DEFAULTS.minChars),
    settleMs: clampNumber(raw.settleMs, 0, 10000, DEFAULTS.settleMs),
    growthPercent: clampNumber(raw.growthPercent, 0, 100, DEFAULTS.growthPercent),
    showOriginalFirst: raw.showOriginalFirst === true,
    labelStyle: raw.labelStyle === "full" ? "full" : "compact",
  };
}

async function listModels() {
  try {
    const rows = await pi.models.list();
    if (!Array.isArray(rows)) return [];
    return rows
      .filter((row) => row && typeof row.key === "string")
      .map((row) => ({
        key: row.key,
        name: text(row.name || row.label || row.id || row.key) || row.key,
        provider: text(row.providerId || row.provider || ""),
        isDefault: row.isDefault === true,
      }));
  } catch {
    return [];
  }
}

async function pickModel(config) {
  const rows = await pi.models.list().catch(() => []);
  const list = Array.isArray(rows) ? rows.filter((row) => row && row.key) : [];
  if (config.modelKey) {
    const hit = list.find((row) => row.key === config.modelKey || row.id === config.modelKey);
    if (hit) return hit;
  }
  return list.find((row) => row.isDefault) || list[0] || null;
}

function hash(value) {
  let h = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/** Split on paragraph boundaries, then hard-cut oversized paragraphs. */
function splitChunks(value, limit) {
  const chunks = [];
  let current = "";
  const push = (piece) => {
    if (!piece.trim()) return;
    if (current && current.length + piece.length + 2 > limit) {
      chunks.push(current);
      current = "";
    }
    current = current ? `${current}\n\n${piece}` : piece;
  };
  for (const part of value.split(/\n{2,}/)) {
    if (part.length <= limit) {
      push(part);
      continue;
    }
    let rest = part;
    while (rest.length > limit) {
      let cut = rest.lastIndexOf(" ", limit);
      if (cut < limit * 0.5) cut = limit;
      push(rest.slice(0, cut));
      rest = rest.slice(cut).replace(/^\s+/, "");
    }
    push(rest);
  }
  if (current) chunks.push(current);
  return chunks.slice(0, CHUNK_HARD_LIMIT);
}

function systemPrompt(language) {
  return [
    "You translate an AI assistant's internal reasoning notes.",
    `Translate the user's text into ${language}.`,
    "Preserve the meaning exactly and keep the note style.",
    "Keep Markdown, code blocks, commands, file paths, identifiers, numbers and URLs unchanged.",
    "Write no heading, note, prefix or explanation. Output only the translation.",
  ].join(" ");
}

async function googleTranslate(value, language) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(language)}&dt=t&q=${encodeURIComponent(value)}`;
  const response = await pi.net.fetch({ url, method: "GET", timeoutMs: 20000 });
  const status = Number(response?.status ?? 0);
  if (status === 429) throw new Error("Google 免费翻译限流（429），稍后重试或改用付费模型");
  if (status < 200 || status >= 300) throw new Error(`Google 翻译失败（HTTP ${status}）`);
  let parsed;
  try {
    parsed = JSON.parse(String(response?.bodyText ?? ""));
  } catch {
    throw new Error("Google 翻译返回内容无法解析");
  }
  const segments = Array.isArray(parsed?.[0]) ? parsed[0] : [];
  const joined = segments.map((part) => (Array.isArray(part) ? String(part[0] ?? "") : "")).join("").trim();
  if (!joined) throw new Error("Google 翻译返回空译文");
  return joined;
}

async function customTranslate(value, config) {
  if (!config.customApiKey) throw new Error("自定义接口缺少 API Key，请在插件设置里填写");
  if (!config.customModelId) throw new Error("自定义接口缺少模型 ID");
  const response = await pi.net.fetch({
    url: `${config.customBaseUrl}/chat/completions`,
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
      authorization: `Bearer ${config.customApiKey}`,
    },
    body: JSON.stringify({
      model: config.customModelId,
      temperature: 0,
      stream: false,
      messages: [
        { role: "system", content: systemPrompt(config.targetLanguage) },
        { role: "user", content: value },
      ],
    }),
    timeoutMs: 60000,
  });
  const status = Number(response?.status ?? 0);
  let parsed = null;
  try {
    parsed = JSON.parse(String(response?.bodyText ?? ""));
  } catch {
    parsed = null;
  }
  if (status === 401 || status === 403) throw new Error("自定义接口认证失败：检查 API Key 与模型权限");
  if (status === 404) throw new Error("自定义接口返回 404：检查基址与模型 ID");
  if (status < 200 || status >= 300) {
    const detail = text(parsed?.error?.message).slice(0, 120);
    throw new Error(`自定义接口失败（HTTP ${status}）${detail ? `：${detail}` : ""}`);
  }
  const content = parsed?.choices?.[0]?.message?.content;
  const out = typeof content === "string" ? content.trim() : "";
  if (!out) throw new Error("自定义接口返回空译文");
  return out;
}

async function modelTranslate(value, config) {
  const model = await pickModel(config);
  if (!model) throw new Error("没有可用的模型，请先在应用里添加模型");
  const result = await pi.agent.complete({
    modelKey: model.key,
    system: systemPrompt(config.targetLanguage),
    messages: [{ role: "user", content: value }],
  });
  const out = typeof result?.text === "string" ? result.text.trim() : "";
  if (!out) throw new Error("模型未返回译文");
  return out;
}

function chunkLimit(config) {
  return config.mode === "free" ? Math.min(GOOGLE_LIMIT, config.maxChars) : config.maxChars;
}

async function translateChunk(value, config) {
  if (config.mode === "free") return googleTranslate(value, config.targetLanguage);
  if (config.mode === "custom") return customTranslate(value, config);
  return modelTranslate(value, config);
}

function sweep() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (job.status !== "running" && now - job.at > JOB_TTL_MS) jobs.delete(id);
  }
}

function channelReady(config) {
  if (config.mode === "custom") return Boolean(config.customApiKey && config.customModelId && config.customBaseUrl);
  return true;
}

function nextJobId() {
  return `job-${Date.now().toString(36)}-${(seq += 1)}`;
}

function startJob(value, config) {
  const key = hash(`${config.mode}\u0000${config.targetLanguage}\u0000${config.modelKey}\u0000${config.customBaseUrl}\u0000${config.customModelId}\u0000${value}`);
  const cached = cache.get(key);
  if (cached) {
    const doneId = nextJobId();
    jobs.set(doneId, { status: "done", translated: cached, at: Date.now() });
    return { jobId: doneId, cached: true };
  }
  // Two rows carrying the same text share one request instead of racing each other.
  const sharedId = inFlight.get(key);
  if (sharedId && jobs.get(sharedId)?.status === "running") {
    return { jobId: sharedId, cached: false, joined: true };
  }
  const id = nextJobId();
  jobs.set(id, { status: "running", at: Date.now() });
  inFlight.set(key, id);
  void (async () => {
    try {
      const chunks = splitChunks(value, chunkLimit(config));
      const parts = [];
      for (const chunk of chunks) parts.push(await translateChunk(chunk, config));
      const translated = parts.join("\n\n");
      cache.set(key, translated);
      if (cache.size > 400) cache.delete(cache.keys().next().value);
      jobs.set(id, { status: "done", translated, at: Date.now(), chunks: parts.length });
    } catch (error) {
      jobs.set(id, { status: "error", error: String(error?.message || error), at: Date.now() });
    } finally {
      if (inFlight.get(key) === id) inFlight.delete(key);
    }
  })();
  return { jobId: id, cached: false };
}

async function describe(config) {
  const models = await listModels();
  const current = models.find((row) => row.key === config.modelKey) || models.find((row) => row.isDefault) || models[0] || null;
  return {
    ...config,
    hasKey: Boolean(config.customApiKey),
    channelReady: channelReady(config),
    activeModel: current ? { key: current.key, name: current.name } : null,
    modelCount: models.length,
  };
}

const SETTABLE = new Set([
  "enabled",
  "autoTranslateOnExpand",
  "mode",
  "modelKey",
  "customBaseUrl",
  "customModelId",
  "customApiKey",
  "targetLanguage",
  "maxChars",
  "minChars",
  "settleMs",
  "growthPercent",
  "showOriginalFirst",
  "labelStyle",
]);
const BOOLEAN_KEYS = new Set(["enabled", "autoTranslateOnExpand", "showOriginalFirst"]);
const NUMBER_RANGES = Object.freeze({
  maxChars: [400, 12000],
  minChars: [1, 2000],
  settleMs: [0, 10000],
  growthPercent: [0, 100],
});
const LANGUAGE_TAGS = new Set(["zh-CN", "zh-TW", "en", "ja", "ko", "de", "fr", "es", "ru"]);

/** Keep only known keys and store them in the shape `settings()` reads back. */
function sanitizePatch(raw) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const patch = {};
  for (const key of Object.keys(source)) {
    if (!SETTABLE.has(key)) continue;
    const value = source[key];
    if (key === "mode") {
      if (MODES.has(value)) patch.mode = value;
      continue;
    }
    if (BOOLEAN_KEYS.has(key)) {
      patch[key] = value === true || value === "true";
      continue;
    }
    if (NUMBER_RANGES[key]) {
      const [min, max] = NUMBER_RANGES[key];
      patch[key] = clampNumber(value, min, max, DEFAULTS[key]);
      continue;
    }
    if (key === "targetLanguage") {
      const next = text(value, DEFAULTS.targetLanguage);
      patch.targetLanguage = LANGUAGE_TAGS.has(next) ? next : DEFAULTS.targetLanguage;
      continue;
    }
    if (key === "labelStyle") {
      patch.labelStyle = value === "full" ? "full" : "compact";
      continue;
    }
    if (key === "customBaseUrl") {
      patch.customBaseUrl = text(value, DEFAULTS.customBaseUrl).replace(/\/+$/, "");
      continue;
    }
    patch[key] = text(value);
  }
  return patch;
}

async function applyPatch(raw) {
  const patch = sanitizePatch(raw);
  if (Object.keys(patch).length > 0) await pi.plugin.setSettings(patch);
  return patch;
}

async function onRendererCall(method, args = {}) {
  switch (method) {
    case "config": {
      sweep();
      return describe(await settings());
    }
    case "listModels": {
      const models = await listModels();
      const config = await settings();
      return { models, selected: config.modelKey || (models.find((row) => row.isDefault)?.key ?? "") };
    }
    case "setConfig": {
      await applyPatch(args);
      return describe(await settings());
    }
    case "toggle": {
      const config = await settings();
      await pi.plugin.setSettings({ enabled: !config.enabled });
      await pi.ui.showToast(!config.enabled ? "思考翻译已开启" : "思考翻译已关闭");
      return describe(await settings());
    }
    case "translateStart": {
      const config = await settings();
      const value = String(args?.text || "").trim();
      if (!config.enabled) return { ok: false, reason: "disabled" };
      if (!config.autoTranslateOnExpand && !args?.manual) return { ok: false, reason: "manual-only" };
      if (value.length < config.minChars) return { ok: false, reason: "too-short" };
      if (!channelReady(config)) return { ok: false, reason: "channel-not-configured" };
      const started = startJob(value, config);
      return { ok: true, ...started };
    }
    case "translatePoll": {
      const job = jobs.get(String(args?.jobId || ""));
      if (!job) return { status: "missing" };
      if (job.status === "done") return { status: "done", translated: job.translated };
      if (job.status === "error") return { status: "error", error: job.error };
      return { status: "running" };
    }
    default: {
      const error = new Error(`Unsupported renderer method: ${method}`);
      error.code = "PLUGIN_CALL_NO_HANDLER";
      throw error;
    }
  }
}

/**
 * The settings panel reaches the main process through `pluginBridge.invoke`.
 * The host answers its own bridge channels itself and forwards the rest as
 * `panel.invoke`, which lands here — `plugin.setSettings` is one of those.
 */
async function onPanelInvoke(channel, payload) {
  switch (String(channel || "")) {
    case "plugin.setSettings": {
      const body = payload && typeof payload === "object" ? payload : {};
      const patch = await applyPatch(body.patch && typeof body.patch === "object" ? body.patch : body);
      return { ok: true, saved: Object.keys(patch), ...(await describe(await settings())) };
    }
    case "plugin.getSettings":
    case "cotTranslation.config": {
      return describe(await settings());
    }
    default: {
      const error = new Error(`Unsupported panel channel: ${channel}`);
      error.code = "PLUGIN_PANEL_NO_HANDLER";
      throw error;
    }
  }
}

async function onLoad() {
  await pi.commands.register({
    id: "cotTranslation.toggle",
    title: "思考翻译：开启/关闭",
    keywords: ["translation", "reasoning", "thinking", "翻译", "思考"],
    run: async () => {
      const config = await settings();
      await pi.plugin.setSettings({ enabled: !config.enabled });
      await pi.ui.showToast(!config.enabled ? "思考翻译已开启" : "思考翻译已关闭");
    },
  });
  await pi.commands.register({
    id: "cotTranslation.openSettings",
    title: "思考翻译：打开设置面板",
    keywords: ["translation", "settings", "model", "翻译", "设置", "模型"],
    run: () => pi.ui.openPanel(),
  });
  await pi.commands.register({
    id: "cotTranslation.models",
    title: "思考翻译：选择翻译模型",
    keywords: ["translation", "model", "翻译", "模型"],
    run: async () => {
      const config = await settings();
      const models = await listModels();
      const current = config.mode === "custom" ? config.customModelId : config.modelKey || "(默认)";
      await pi.ui.showToast(`当前通道：${config.mode}，模型：${current}，可选 ${models.length} 个已添加模型`);
    },
  });
  await pi.commands.register({
    id: "cotTranslation.clearCache",
    title: "思考翻译：清除译文缓存",
    keywords: ["translation", "cache", "翻译", "缓存"],
    run: async () => {
      cache.clear();
      jobs.clear();
      inFlight.clear();
      await pi.ui.showToast("思考翻译缓存已清空");
    },
  });
}

async function onUnload() {
  await pi.commands.unregister("cotTranslation.toggle");
  await pi.commands.unregister("cotTranslation.openSettings");
  await pi.commands.unregister("cotTranslation.models");
  await pi.commands.unregister("cotTranslation.clearCache");
  jobs.clear();
  inFlight.clear();
}

module.exports = { onLoad, onUnload, onRendererCall, onPanelInvoke };
