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
const CACHE_LIMIT = 400;
const BATCH_UNITS = 4;
const BATCH_UNIT_CHARS = 160;
const RETRY_MAX = 2;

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function normalize(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

/** Cut one oversized paragraph at a space so a single paragraph still fits a request. */
function hardCut(value, limit) {
  if (value.length <= limit) return [value];
  const pieces = [];
  let rest = value;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf(" ", limit);
    if (cut < limit * 0.5) cut = limit;
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) pieces.push(rest);
  return pieces.filter(Boolean);
}

/**
 * Reasoning arrives as growing text, so it is split into paragraph units and a
 * row only pays for the paragraphs that are new. The last paragraph is still
 * being written: it is sent once its blank-line separator has landed, or when
 * the caller reports the text as final.
 */
function splitUnits(value) {
  const source = String(value ?? "").replace(/\r\n?/g, "\n");
  const ended = /\n\s*\n\s*$/.test(source);
  const parts = source
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const last = parts.length - 1;
  return parts.map((part, index) => ({ text: part, closed: ended || index < last }));
}


function channelSignature(config) {
  return [config.mode, config.targetLanguage, config.modelKey, config.customBaseUrl, config.customModelId].join("\u0000");
}

function unitKey(config, value) {
  return hash(`${channelSignature(config)}\u0000${value}`);
}

function remember(key, value) {
  cache.set(key, value);
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
}

/** Assemble the row: translated units where they exist, original text elsewhere. */
function assemble(units, config) {
  let translated = 0;
  const parts = units.map((unit) => {
    const hit = cache.get(unitKey(config, unit.text));
    if (typeof hit === "string") {
      translated += 1;
      return hit;
    }
    return unit.text;
  });
  return { translation: parts.join("\n\n"), total: units.length, translated };
}

const SCRIPT_TESTS = Object.freeze({
  "zh-CN": { re: /[\u3400-\u9fff]/g, min: 1 },
  "zh-TW": { re: /[\u3400-\u9fff]/g, min: 1 },
  ja: { re: /[\u3040-\u30ff\u3400-\u9fff]/g, min: 1 },
  ko: { re: /[\uac00-\ud7af]/g, min: 1 },
  ru: { re: /[\u0400-\u04ff]/g, min: 1 },
  en: { re: /[A-Za-z]/g, min: 2 },
  de: { re: /[A-Za-z]/g, min: 2 },
  fr: { re: /[A-Za-z]/g, min: 2 },
  es: { re: /[A-Za-z]/g, min: 2 },
});

/** Reject an echoed source, an empty answer and text in the wrong script. */
function looksTranslated(value, source, language) {
  const out = String(value ?? "").trim();
  if (!out) return false;
  if (normalize(out) === normalize(source)) return false;
  const test = SCRIPT_TESTS[language] || SCRIPT_TESTS["zh-CN"];
  const hits = out.match(test.re);
  return Boolean(hits) && hits.length >= test.min;
}

const TARGET_SCRIPTS = Object.freeze({
  "zh-CN": /[\u3400-\u9fff]/g,
  "zh-TW": /[\u3400-\u9fff]/g,
  ja: /[\u3040-\u30ff\u3400-\u9fff]/g,
  ko: /[\uac00-\ud7af]/g,
  ru: /[\u0400-\u04ff]/g,
  en: /[A-Za-z]/g,
  de: /[A-Za-z]/g,
  fr: /[A-Za-z]/g,
  es: /[A-Za-z]/g,
});

/** True when the paragraph is already mostly in the target script. */
function alreadyInTarget(value, language) {
  const source = String(value ?? "");
  const re = TARGET_SCRIPTS[language] || TARGET_SCRIPTS["zh-CN"];
  const hits = (source.match(re) || []).length;
  if (hits === 0) return false;
  const letters = (source.match(/[A-Za-z\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff]/g) || []).length;
  if (letters === 0) return false;
  return hits / letters > 0.6;
}

function batchPrompt(language) {
  return [
    "You translate an AI assistant's internal reasoning notes.",
    `Translate every item into ${language}.`,
    'Answer with JSON only: {"items":[{"id":1,"text":"..."}]}, every id exactly once and in order.',
    "Never return an empty text and never repeat an item unchanged.",
    "Keep Markdown, code, commands, file paths, identifiers, numbers and URLs unchanged.",
    "Put no heading, note, prefix or explanation inside text.",
  ].join(" ");
}

function parseItems(raw) {
  let body = String(raw ?? "").trim();
  if (!body) return null;
  body = body.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const attempts = [body];
  const braceStart = body.indexOf("{");
  const braceEnd = body.lastIndexOf("}");
  if (braceStart !== -1 && braceEnd > braceStart) attempts.push(body.slice(braceStart, braceEnd + 1));
  const bracketStart = body.indexOf("[");
  const bracketEnd = body.lastIndexOf("]");
  if (bracketStart !== -1 && bracketEnd > bracketStart) attempts.push(body.slice(bracketStart, bracketEnd + 1));
  for (const attempt of attempts) {
    let parsed;
    try {
      parsed = JSON.parse(attempt);
    } catch {
      continue;
    }
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed?.items)) return parsed.items;
    if (Array.isArray(parsed?.translations)) return parsed.translations;
    if (parsed && typeof parsed === "object") {
      const rows = Object.keys(parsed)
        .filter((key) => typeof parsed[key] === "string")
        .map((key) => ({ id: key, text: parsed[key] }));
      if (rows.length > 0) return rows;
    }
  }
  return null;
}

function itemsById(list) {
  const map = new Map();
  if (!Array.isArray(list)) return map;
  list.forEach((row, index) => {
    if (!row || typeof row !== "object") return;
    const value = row.text ?? row.translation ?? row.translated ?? row.value;
    if (typeof value !== "string") return;
    map.set(String(row.id ?? index + 1), value.trim());
  });
  return map;
}

async function googleTranslate(value, language) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(language)}&dt=t&q=${encodeURIComponent(value)}`;
  const response = await pi.net.fetch({ url, method: "GET", timeoutMs: 20000 });
  const status = Number(response?.status ?? 0);
  if (status === 429) throw httpError(429, "Google 免费翻译限流（429），稍后重试或改用付费模型");
  if (status < 200 || status >= 300) throw httpError(status, `Google 翻译失败（HTTP ${status}）`);
  let parsed;
  try {
    parsed = JSON.parse(String(response?.bodyText ?? ""));
  } catch {
    throw httpError(status, "Google 翻译返回内容无法解析");
  }
  const segments = Array.isArray(parsed?.[0]) ? parsed[0] : [];
  const joined = segments.map((part) => (Array.isArray(part) ? String(part[0] ?? "") : "")).join("").trim();
  if (!joined) throw httpError(status, "Google 翻译返回空译文");
  return joined;
}

async function googleTranslateUnit(value, config) {
  const pieces = hardCut(value, Math.min(GOOGLE_LIMIT, config.maxChars));
  const out = [];
  for (const piece of pieces) out.push(await googleTranslate(piece, config.targetLanguage));
  return out.join("\n\n");
}

async function customTranslateGroup(values, config) {
  if (!config.customApiKey) throw httpError(401, "自定义接口缺少 API Key，请在插件设置里填写");
  if (!config.customModelId) throw httpError(500, "自定义接口缺少模型 ID");
  const items = values.map((value, index) => ({ id: index + 1, text: value }));
  const response = await pi.net.fetch({
    url: `${config.customBaseUrl}/chat/completions`,
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
      authorization: `Bearer ${config.customApiKey}`,
    },
    body: JSON.stringify({
      model: config.customModelId,
      temperature: 0.2,
      stream: false,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: batchPrompt(config.targetLanguage) },
        { role: "user", content: JSON.stringify({ items }) },
      ],
    }),
    timeoutMs: 60000,
  });
  const responseStatus = Number(response?.status ?? 0);
  let parsed = null;
  try {
    parsed = JSON.parse(String(response?.bodyText ?? ""));
  } catch {
    parsed = null;
  }
  if (responseStatus === 401 || responseStatus === 403) throw httpError(responseStatus, "自定义接口认证失败：检查 API Key 与模型权限");
  if (responseStatus === 404) throw httpError(404, "自定义接口返回 404：检查基址与模型 ID");
  if (responseStatus < 200 || responseStatus >= 300) {
    const detail = text(parsed?.error?.message).slice(0, 120);
    throw httpError(responseStatus, `自定义接口失败（HTTP ${responseStatus}）${detail ? `：${detail}` : ""}`);
  }
  const content = parsed?.choices?.[0]?.message?.content;
  return itemsById(parseItems(content));
}

async function modelTranslateGroup(values, config) {
  const model = await pickModel(config);
  if (!model) throw httpError(500, "没有可用的模型，请先在应用里添加模型");
  const items = values.map((value, index) => ({ id: index + 1, text: value }));
  const result = await pi.agent.complete({
    modelKey: model.key,
    system: batchPrompt(config.targetLanguage),
    messages: [{ role: "user", content: JSON.stringify({ items }) }],
  });
  return itemsById(parseItems(result?.text));
}

async function translateGroup(values, config) {
  if (config.mode === "free") return new Map([["1", await googleTranslateUnit(values[0], config)]]);
  if (config.mode === "custom") return customTranslateGroup(values, config);
  return modelTranslateGroup(values, config);
}

/** Short units are batched; long ones go alone so one bad answer cannot sink a batch. */
function planGroups(values, config) {
  if (config.mode === "free") return values.map((value) => [value]);
  const short = [];
  const long = [];
  for (const value of values) {
    if (value.length <= BATCH_UNIT_CHARS) short.push(value);
    else long.push(value);
  }
  const groups = [];
  for (let index = 0; index < short.length; index += BATCH_UNITS) groups.push(short.slice(index, index + BATCH_UNITS));
  for (const value of long) groups.push([value]);
  return groups;
}

let failure = { status: 0, at: 0 };

function statusOf(error) {
  const status = Number(error?.status ?? 0);
  return Number.isFinite(status) ? status : 0;
}

function cooldownWindow(status) {
  if (status === 429) return 8000;
  if (status === 401 || status === 403) return 60000;
  if (status >= 500) return 6000;
  return 4000;
}

function noteFailure(status) {
  failure = { status: Number(status) || 0, at: Date.now() };
}

function noteSuccess() {
  failure = { status: 0, at: 0 };
}

function cooldownLeft() {
  if (!failure.status) return 0;
  return Math.max(0, failure.at + cooldownWindow(failure.status) - Date.now());
}

/** One request with retries; a live cool-down fails fast so the row retries later. */
async function requestGroup(values, config) {
  let lastError = null;
  for (let attempt = 0; attempt <= RETRY_MAX; attempt += 1) {
    const wait = cooldownLeft();
    if (wait > 0) {
      if (attempt === 0) {
        const error = httpError(failure.status, `上游限流或异常，冷却 ${Math.ceil(wait / 1000)} 秒后重试`);
        error.retryAfterMs = wait;
        throw error;
      }
      await sleep(Math.min(wait, 4000));
    }
    try {
      const map = await translateGroup(values, config);
      noteSuccess();
      return map;
    } catch (error) {
      lastError = error;
      const status = statusOf(error);
      noteFailure(status);
      if (status === 401 || status === 403) break;
      if (attempt === RETRY_MAX) break;
      await sleep(status === 429 ? 3000 * (attempt + 1) : 700 * (attempt + 1));
    }
  }
  throw lastError || httpError(500, "翻译请求失败");
}

/** Translate every value, keeping what validated and reporting what did not. */
async function translateValues(values, config) {
  const results = new Map();
  let firstError = null;
  for (const group of planGroups(values, config)) {
    try {
      const map = await requestGroup(group, config);
      group.forEach((value, index) => {
        const out = map instanceof Map ? map.get(String(index + 1)) : undefined;
        if (looksTranslated(out, value, config.targetLanguage)) results.set(value, String(out).trim());
      });
    } catch (error) {
      firstError = firstError || error;
      if (statusOf(error) === 401 || statusOf(error) === 403) break;
    }
  }
  return { results, error: firstError };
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

function startJob(request, config) {
  const source = String(request?.text ?? "");
  const final = request?.final === true;
  // Every paragraph belongs in the row; only the finished ones are eligible to send.
  const all = splitUnits(source);
  const eligible = final ? all : all.filter((unit) => unit.closed);
  if (eligible.length === 0) return { ok: true, empty: true, pending: 0, total: all.length };
  const missing = [];
  const seen = new Set();
  for (const unit of eligible) {
    const key = unitKey(config, unit.text);
    if (cache.has(key) || seen.has(key)) continue;
    seen.add(key);
    // A paragraph already written in the target language would only echo itself.
    if (alreadyInTarget(unit.text, config.targetLanguage)) {
      remember(key, unit.text);
      continue;
    }
    missing.push(unit.text);
  }
  if (missing.length === 0) {
    const doneId = nextJobId();
    const ready = assemble(all, config);
    jobs.set(doneId, { status: "done", ...ready, missing: 0, at: Date.now() });
    return { ok: true, jobId: doneId, cached: true, pending: 0, total: ready.total };
  }
  // Identical missing units share one request instead of racing each other.
  const jobKey = hash(`${channelSignature(config)}\u0000${final ? "final" : "open"}\u0000${missing.join("\u0000")}`);
  const sharedId = inFlight.get(jobKey);
  if (sharedId && jobs.get(sharedId)?.status === "running") {
    return { ok: true, jobId: sharedId, cached: false, joined: true, pending: missing.length, total: all.length };
  }
  const id = nextJobId();
  jobs.set(id, { status: "running", at: Date.now(), total: eligible.length });
  inFlight.set(jobKey, id);
  void (async () => {
    try {
      const { results, error } = await translateValues(missing, config);
      for (const [value, translated] of results) remember(unitKey(config, value), translated);
      const ready = assemble(all, config);
      const missingCount = eligible.reduce((count, unit) => (cache.has(unitKey(config, unit.text)) ? count : count + 1), 0);
      if (error && ready.translated === 0) {
        jobs.set(id, {
          status: "error",
          error: String(error?.message || error),
          retryAfterMs: error?.retryAfterMs || cooldownLeft(),
          at: Date.now(),
        });
        return;
      }
      jobs.set(id, { status: "done", ...ready, missing: missingCount, at: Date.now() });
    } catch (error) {
      jobs.set(id, {
        status: "error",
        error: String(error?.message || error),
        retryAfterMs: error?.retryAfterMs || cooldownLeft(),
        at: Date.now(),
      });
    } finally {
      if (inFlight.get(jobKey) === id) inFlight.delete(jobKey);
    }
  })();
  return { ok: true, jobId: id, cached: false, pending: missing.length, total: all.length };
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
      sweep();
      return startJob({ text: value, final: args?.final === true }, config);
    }
    case "translatePoll": {
      const job = jobs.get(String(args?.jobId || ""));
      if (!job) return { status: "missing" };
      if (job.status === "done") {
        return {
          status: "done",
          translation: job.translation,
          total: job.total,
          translated: job.translated,
          missing: typeof job.missing === "number" ? job.missing : job.total - job.translated,
        };
      }
      if (job.status === "error") return { status: "error", error: job.error, retryAfterMs: job.retryAfterMs || 0 };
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
      noteSuccess();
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
