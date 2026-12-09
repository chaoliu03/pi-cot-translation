/**
 * CoT Translation — renderer extension.
 *
 * Reasoning rows are DOM, not a public slot, so this extension decorates each
 * `.tool-row.thinking` body with a toolbar and a translated block. An open row
 * translates itself after the text settles; no click is required. Settings and
 * channel choice live in the plugin panel, opened from the plugin page.
 */

import React from "react";

const ROW_SELECTOR = ".tool-row.thinking";
const BAR_CLASS = "ctic-bar";
const BODY_CLASS = "ctic-body";
const VIEW_CLASS = "ctic-show-trans";
const POLL_MS = 800;
const SCAN_MS = 600;
const CONFIG_EVERY = 12;
const FINAL_SETTLE_MS = 2000;
const RETRY_PARTIAL_MS = 3000;
const MAX_RETRIES_PER_TEXT = 3;

const FALLBACK_CONFIG = Object.freeze({
  enabled: true,
  autoTranslateOnExpand: true,
  mode: "existing",
  modelKey: "",
  customModelId: "",
  targetLanguage: "zh-CN",
  minChars: 8,
  settleMs: 300,
  growthPercent: 25,
  showOriginalFirst: false,
  labelStyle: "compact",
  hasKey: false,
  channelReady: true,
});

let host = null;
let scanTimer = null;
let pollTimer = null;
let styleNode = null;
let ticks = 0;
let config = { ...FALLBACK_CONFIG };
const records = new WeakMap();
const running = new Map(); // local run id -> { jobId, record }
let runSeq = 0;

const el = React.createElement;

const CSS = `
.${BAR_CLASS}{display:flex;align-items:center;gap:6px;margin:0 0 6px;font-size:11px;line-height:1.4;color:var(--ds-text-muted,#8a92a6)}
.${BAR_CLASS} button{border:1px solid var(--ds-border-default,rgba(127,127,127,.32));background:transparent;color:inherit;border-radius:6px;padding:1px 8px;font:inherit;cursor:pointer}
.${BAR_CLASS} button:hover{background:var(--ds-bg-hover,rgba(127,127,127,.14))}
.${BAR_CLASS} button[aria-pressed="true"]{background:var(--ds-bg-hover,rgba(127,127,127,.16));color:var(--ds-text-primary,#1a1c1f)}
.${BAR_CLASS} .ctic-status{opacity:.85}
.${BODY_CLASS}{margin:4px 0 0;color:var(--ds-text-secondary,#5a6273);line-height:1.6}
.${BODY_CLASS} p{margin:0 0 6px;white-space:pre-wrap}
.${BODY_CLASS} p:last-child{margin-bottom:0}
.${VIEW_CLASS} > :not(.${BAR_CLASS}):not(.${BODY_CLASS}){display:none !important}
`;

function call(method, args) {
  return host.dispatch("plugin.call", { method, args });
}

function injectStyle() {
  if (styleNode) return;
  styleNode = document.createElement("style");
  styleNode.setAttribute("data-pi-plugin", "local.cot-translation");
  styleNode.textContent = CSS;
  document.head.appendChild(styleNode);
}

function sourceText(body) {
  const clone = body.cloneNode(true);
  for (const node of clone.querySelectorAll(`.${BAR_CLASS},.${BODY_CLASS}`)) node.remove();
  return (clone.textContent || "").replace(/\u00a0/g, " ").trim();
}

function bodyOf(row) {
  if (row.classList.contains("tool-row-body")) return row;
  return row.querySelector(".tool-row-body");
}

function isOpen(row) {
  if (row.classList.contains("open")) return true;
  return row.querySelector(".tool-row-header")?.getAttribute("aria-expanded") === "true";
}

function setStatus(record, value, tone) {
  if (!record.status) return;
  record.status.textContent = value || "";
  record.status.style.color = tone === "error" ? "var(--ds-error, #d9534f)" : "";
}

function channelLabel() {
  if (config.mode === "free") return "免费 · Google 翻译";
  if (config.mode === "custom") return `付费 · 自定义（${config.customModelId || "未配置"}）`;
  return `付费 · ${config.activeModel?.name || config.modelKey || "默认模型"}`;
}

function syncToggle(record) {
  if (!record.toggle) return;
  const translated = !record.wrap.hidden;
  const pressed = record.bodyEl.classList.contains(VIEW_CLASS);
  record.toggle.textContent = pressed ? "原文" : "译文";
  record.toggle.setAttribute("aria-pressed", pressed ? "true" : "false");
  record.toggle.disabled = !translated && record.state !== "idle";
  record.toggle.title = translated ? "切换原文与译文" : `立即翻译（${channelLabel()}）`;
}

function showTranslation(record, on) {
  record.bodyEl.classList.toggle(VIEW_CLASS, on);
  syncToggle(record);
}

function ensureUi(body, record) {
  if (record.toggle && record.toggle.isConnected) {
    if (record.status) record.status.style.display = config.labelStyle === "full" ? "" : "none";
    syncToggle(record);
    return;
  }
  let bar = body.querySelector(`:scope > .${BAR_CLASS}`);
  let wrap = body.querySelector(`:scope > .${BODY_CLASS}`);
  if (!bar) {
    bar = document.createElement("div");
    bar.className = BAR_CLASS;
    body.insertBefore(bar, body.firstChild);
  }
  if (!wrap) {
    wrap = document.createElement("div");
    wrap.className = BODY_CLASS;
    wrap.hidden = true;
    bar.after(wrap);
  }
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.textContent = "译文";
  toggle.addEventListener("click", () => {
    if (!wrap.hidden) {
      showTranslation(record, !body.classList.contains(VIEW_CLASS));
      return;
    }
    const value = sourceText(body);
    if (value.length >= config.minChars) void startTranslation(body, record, value, true, true);
  });
  const status = document.createElement("span");
  status.className = "ctic-status";
  status.style.display = config.labelStyle === "full" ? "" : "none";
  bar.textContent = "";
  bar.append(toggle, status);
  record.bar = bar;
  record.status = status;
  record.toggle = toggle;
  record.wrap = wrap;
  record.bodyEl = body;
  syncToggle(record);
}

/** Everything up to and including the last blank-line separator: the finished part. */
function closedPart(value) {
  const source = String(value || "");
  const match = /([\s\S]*)\n\s*\n[\s\S]*$/.exec(source);
  return match ? match[1].trim() : "";
}

function renderTranslation(record, translated) {
  record.wrap.textContent = "";
  for (const paragraph of translated.split(/\n{2,}/)) {
    const p = document.createElement("p");
    p.textContent = paragraph;
    record.wrap.appendChild(p);
  }
  record.wrap.hidden = false;
  record.state = "done";
  setStatus(record, "");
  showTranslation(record, !config.showOriginalFirst);
}

async function startTranslation(body, record, value, manual, final) {
  record.state = "running";
  record.requestedFor = value;
  record.requestedFinal = final === true;
  record.failedFor = "";
  setStatus(record, "翻译中…");
  syncToggle(record);
  let started;
  try {
    started = await call("translateStart", { text: value, manual, final: final === true });
  } catch (error) {
    record.state = "error";
    record.failedFor = value;
    setStatus(record, `失败：${error?.message || error}`, "error");
    syncToggle(record);
    return;
  }
  if (!started?.ok) {
    record.state = "idle";
    record.failedFor = value;
    const reason = started?.reason || "unknown";
    if (reason === "channel-not-configured") setStatus(record, "通道未配置：打开插件面板填写 key", "error");
    else if (reason === "disabled" || reason === "manual-only" || reason === "too-short") setStatus(record, "");
    else setStatus(record, `不可用：${reason}`, "error");
    syncToggle(record);
    return;
  }
  if (!started.jobId) {
    // Nothing finished yet: wait for the next paragraph boundary instead of polling.
    record.state = "idle";
    record.pendingAt = Date.now();
    setStatus(record, "");
    syncToggle(record);
    return;
  }
  // One job can feed several rows, so a run is keyed locally, never by job id.
  for (const [runId, entry] of running) if (entry.record === record) running.delete(runId);
  running.set(`run-${(runSeq += 1)}`, { jobId: started.jobId, record });
  ensurePolling();
}

/** Count failed/completed attempts for one text snapshot, capping silent retries. */
function noteAttempt(record, value) {
  if (record.retryFor === value) {
    record.retryCount = (record.retryCount || 0) + 1;
  } else {
    record.retryFor = value;
    record.retryCount = 1;
  }
  return record.retryCount;
}

async function poll() {
  for (const [runId, entry] of [...running]) {
    const { jobId, record } = entry;
    let result;
    try {
      result = await call("translatePoll", { jobId });
    } catch {
      running.delete(runId);
      continue;
    }
    if (result?.status === "running") continue;
    running.delete(runId);
    if (!record.toggle || !record.toggle.isConnected) continue;
    const snapshot = record.requestedFor || "";
    if (result?.status === "done" && typeof result.translation === "string") {
      renderTranslation(record, result.translation);
      const missing = Number(result.missing || 0);
      if (missing === 0) {
        if (record.requestedFinal === true) {
          record.finalFor = snapshot;
          record.failedFor = "";
        } else {
          record.closedFor = closedPart(snapshot);
        }
      } else {
        const attempts = noteAttempt(record, snapshot);
        if (attempts >= MAX_RETRIES_PER_TEXT) {
          setStatus(record, `${missing} 段未翻译（已停止自动重试）`);
        } else {
          record.cooldownUntil = Date.now() + RETRY_PARTIAL_MS;
          setStatus(record, `还有 ${missing} 段待翻`);
        }
      }
    } else if (result?.status === "error") {
      const retryAfter = Number(result.retryAfterMs || 0);
      const attempts = noteAttempt(record, snapshot);
      if (retryAfter > 0 && attempts < MAX_RETRIES_PER_TEXT) {
        record.state = "idle";
        record.cooldownUntil = Date.now() + retryAfter;
        setStatus(record, `限流冷却 ${Math.ceil(retryAfter / 1000)} 秒后重试`, "error");
      } else {
        record.state = "error";
        record.failedFor = snapshot;
        setStatus(record, `失败：${result.error || "unknown"}`, "error");
      }
      syncToggle(record);
    } else {
      record.state = "idle";
      setStatus(record, "");
      syncToggle(record);
    }
  }
  if (running.size === 0 && pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function ensurePolling() {
  if (pollTimer) return;
  pollTimer = setInterval(() => void poll(), POLL_MS);
}

function scan() {
  if (!host) return;
  ticks += 1;
  if (ticks % CONFIG_EVERY === 0) void refreshConfig();
  if (!config.enabled) return;
  for (const row of document.querySelectorAll(ROW_SELECTOR)) {
    if (!isOpen(row)) continue;
    const body = bodyOf(row);
    if (!body) continue;
    const record =
      records.get(body) || {
        state: "idle",
        pendingText: "",
        pendingAt: 0,
        failedFor: "",
        retryFor: "",
        retryCount: 0,
        closedFor: "",
        finalFor: "",
        cooldownUntil: 0,
      };
    records.set(body, record);
    ensureUi(body, record);
    const value = sourceText(body);
    if (value.length < config.minChars) continue;
    if (record.state === "running") continue;
    if (record.cooldownUntil && Date.now() < record.cooldownUntil) continue;
    if (record.finalFor === value) continue;
    if (record.failedFor === value) continue;
    if (record.retryFor === value && (record.retryCount || 0) >= MAX_RETRIES_PER_TEXT) continue;
    if (!config.autoTranslateOnExpand) continue;
    if (record.pendingText !== value) {
      record.pendingText = value;
      record.pendingAt = Date.now();
      continue;
    }
    const stable = Date.now() - record.pendingAt;
    if (stable < config.settleMs) continue;
    // The row stopped moving: finish the tail paragraph too.
    if (stable >= FINAL_SETTLE_MS) {
      void startTranslation(body, record, value, false, true);
      continue;
    }
    // Still streaming: only finished paragraphs, and only once they grew enough.
    const closed = closedPart(value);
    if (closed === "" || closed === record.closedFor) continue;
    const growth = closed.length - String(record.closedFor || "").length;
    if (record.closedFor && growth < (record.closedFor.length * config.growthPercent) / 100) continue;
    void startTranslation(body, record, value, false, false);
  }
}

function applyConfig(next) {
  if (next && typeof next === "object") config = { ...FALLBACK_CONFIG, ...next };
}

function ComposerButton() {
  const [on, setOn] = React.useState(config.enabled);
  React.useEffect(() => {
    const id = setInterval(() => setOn(config.enabled), 1000);
    return () => clearInterval(id);
  }, []);
  return el(
    "button",
    {
      type: "button",
      title: `思考翻译：${on ? "已开启" : "已关闭"}（${channelLabel()}）`,
      "aria-label": "思考翻译开关",
      "aria-pressed": on ? "true" : "false",
      onClick: async () => {
        try {
          applyConfig(await call("toggle"));
          setOn(config.enabled);
          if (config.enabled) scan();
        } catch {
          /* ignore */
        }
      },
      style: {
        width: 28,
        height: 26,
        border: 0,
        borderRadius: 8,
        background: "transparent",
        cursor: "pointer",
        fontWeight: 600,
        fontSize: 12,
        lineHeight: 1,
        padding: 0,
        color: on ? "var(--ds-accent, #4b7bec)" : "var(--ds-text-secondary, #6b778d)",
      },
    },
    "译"
  );
}

async function refreshConfig() {
  try {
    applyConfig(await call("config"));
  } catch {
    /* keep the previous configuration */
  }
}

export async function onLoad(pi) {
  host = pi;
  injectStyle();
  await refreshConfig();
  scanTimer = setInterval(() => void scan(), SCAN_MS);
  try {
    pi.slots.register({ slot: "composerControl", positions: ["right"], component: () => el(ComposerButton) });
  } catch {
    /* the slot is optional */
  }
  scan();
}

export function onUnload() {
  if (scanTimer) clearInterval(scanTimer);
  if (pollTimer) clearInterval(pollTimer);
  scanTimer = null;
  pollTimer = null;
  for (const node of document.querySelectorAll(`.${BAR_CLASS}, .${BODY_CLASS}`)) node.remove();
  for (const body of document.querySelectorAll(`.${VIEW_CLASS}`)) body.classList.remove(VIEW_CLASS);
  if (styleNode) styleNode.remove();
  styleNode = null;
  running.clear();
  host = null;
}
