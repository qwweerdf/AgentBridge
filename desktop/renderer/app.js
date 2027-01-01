/* AgentBridge desktop renderer */
const api = window.bridge;
const $ = (sel) => document.querySelector(sel);
const isMac = api.platform === "darwin";
if (isMac) document.body.classList.add("darwin");

/* ---------- i18n ---------- */
const STRINGS = {
  en: {
    searchPlaceholder: "Search sessions",
    tabAll: "All",
    refreshTitle: "Refresh sessions",
    noTitle: "(no title)",
    noMatches: "No matching sessions",
    noSessions: "No sessions found",
    footAgents: "Claude, Codex, OpenCode",
    footLocal: "Local only",
    emptyTitle: "Select a session",
    emptyBody: "Pick a conversation from the sidebar to preview it and switch it to another agent.",
    metaMessages: "{n} messages",
    metaToolCalls: "{n} tool calls",
    worked: "Worked",
    tools: "{n} tools",
    tool1: "{n} tool",
    usedTools: "Used {n} tools",
    showMore: "Show more",
    showLess: "Show less",
    switchTo: "Switch to {agent}",
    switchGeneric: "Switch…",
    switchTitle: "Switch session",
    from: "From",
    to: "To",
    workingDir: "Working directory",
    cwdHelp: "The new session is created for this folder.",
    cancel: "Cancel",
    switching: "Switching…",
    tryAgain: "Try again",
    note: "A new session with a new id is created. The original session is never modified.",
    switchedTitle: "Session switched",
    nowSession: "Now a {agent} session",
    newId: "New session id",
    resumeCmd: "Resume command",
    sessionFile: "Session file",
    regCodexIndexed: "Registered in the Codex index. Restart the Codex app if it is open.",
    regCodexNoBin: "Codex app not found, index registration was skipped.",
    regCodexFail: "Codex index update failed. Open the Codex app once to rescan.",
    regClaudeOk: "Registered in the Claude desktop app. Restart it to see the session.",
    regClaudeNone: "Claude desktop app not found. You can resume it from the terminal.",
    notCarried: "Not carried over",
    nothingDropped: "Nothing was dropped.",
    openInApp: "Open in {agent} app",
    openInTerminal: "Open in terminal",
    showFile: "Show file",
    done: "Done",
    copied: "Copied",
    refreshed: "Sessions refreshed",
    openedApp: "Opened {agent}",
    couldNotOpenApp: "Could not open the app",
    openedTerminal: "Opened in terminal",
    couldNotOpenTerminal: "Could not open a terminal",
    previewFailed: "Failed to preview session",
    switchFailed: "Switch failed",
    langButton: "中文",
  },
  zh: {
    searchPlaceholder: "搜索会话",
    tabAll: "全部",
    refreshTitle: "刷新会话",
    noTitle: "(无标题)",
    noMatches: "没有匹配的会话",
    noSessions: "未找到会话",
    footAgents: "Claude / Codex / OpenCode",
    footLocal: "仅本地",
    emptyTitle: "选择一个会话",
    emptyBody: "从左侧选一条会话，预览后一键切换到其他 agent。",
    metaMessages: "{n} 条消息",
    metaToolCalls: "{n} 次工具调用",
    worked: "Worked",
    tools: "{n} 个工具",
    tool1: "{n} 个工具",
    usedTools: "使用 {n} 个工具",
    showMore: "展开",
    showLess: "收起",
    switchTo: "切换到 {agent}",
    switchGeneric: "切换…",
    switchTitle: "切换会话",
    from: "从",
    to: "到",
    workingDir: "工作目录",
    cwdHelp: "新会话会基于这个目录创建。",
    cancel: "取消",
    switching: "切换中…",
    tryAgain: "重试",
    note: "会创建一个新 id 的会话，原会话不会被修改。",
    switchedTitle: "会话已切换",
    nowSession: "现在是 {agent} 会话",
    newId: "新会话 id",
    resumeCmd: "继续命令",
    sessionFile: "会话文件",
    regCodexIndexed: "已注册到 Codex 索引，Codex 客户端开着的话重启一下。",
    regCodexNoBin: "没找到 Codex 客户端，跳过索引注册。",
    regCodexFail: "Codex 索引更新失败，打开一次 Codex 客户端即可重新扫描。",
    regClaudeOk: "已注册到 Claude 桌面端，重启后可看到该会话。",
    regClaudeNone: "没找到 Claude 桌面端，可以在终端里继续。",
    notCarried: "未迁移的内容",
    nothingDropped: "没有丢弃任何内容。",
    openInApp: "在 {agent} 客户端打开",
    openInTerminal: "在终端打开",
    showFile: "显示文件",
    done: "完成",
    copied: "已复制",
    refreshed: "会话已刷新",
    openedApp: "已打开 {agent}",
    couldNotOpenApp: "无法打开客户端",
    openedTerminal: "已在终端打开",
    couldNotOpenTerminal: "无法打开终端",
    previewFailed: "预览会话失败",
    switchFailed: "切换失败",
    langButton: "EN",
  },
};

function systemLang() {
  return (navigator.language || "en").toLowerCase().startsWith("zh") ? "zh" : "en";
}
let lang = systemLang();
function t(key, vars = {}) {
  let s = (STRINGS[lang] && STRINGS[lang][key]) || STRINGS.en[key] || key;
  for (const [k, v] of Object.entries(vars)) s = s.replaceAll(`{${k}}`, v);
  return s;
}

const state = {
  agents: [],
  sessions: [],
  filter: "all",
  query: "",
  selectedPath: null,
  preview: null,
  previewLoading: false,
  modal: null, // { target, cwd, switching, result, error }
};

const esc = (s) =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const agentOf = (id) => state.agents.find((a) => a.id === id) || { id, label: id, short: id };

function mdHtml(text) {
  if (window.marked && window.DOMPurify) {
    try {
      return window.DOMPurify.sanitize(window.marked.parse(text, { gfm: true, breaks: true }));
    } catch {
      // fall back to plain text
    }
  }
  return `<p>${esc(text)}</p>`;
}

const FILE_EXT =
  "md|markdown|ts|tsx|js|jsx|mjs|cjs|json|jsonl|py|rs|go|rb|java|kt|swift|css|scss|html|vue|yml|yaml|toml|ini|sh|bash|zsh|ps1|bat|cmd|txt|sql|png|jpe?g|gif|webp|svg|pdf|zip|tar|gz|zst|log|lock|sqlite|db|xml|csv|env|plist|dmg|exe|mp4|mp3|wav";
const FILE_RE = new RegExp(
  `(?:~|\\.{1,2})?\\/[\\w.@~+-]+(?:\\/[\\w.@~+-]+)*\\.[A-Za-z0-9]{1,8}|[A-Za-z]:\\\\[^\\s，。）)]+|[\\w.@-]+\\/[\\w.@./-]*\\.(?:${FILE_EXT})\\b|\\b[\\w.@-]+\\.(?:${FILE_EXT})\\b`,
  "g",
);

function fileSpan(path) {
  const span = document.createElement("span");
  span.className = "file-ref";
  span.dataset.path = path;
  span.textContent = path;
  return span;
}

/** Wrap file-like tokens inside a text node container with highlighted .file-ref spans. */
function enhanceFiles(root) {
  if (!root) return;
  // links: show their target path on hover
  root.querySelectorAll("a[href]").forEach((a) => {
    const href = a.getAttribute("href") || "";
    if (/^https?:/i.test(href) || href.startsWith("#") || href.startsWith("mailto:")) return;
    a.classList.add("file-ref");
    a.dataset.path = href;
    a.removeAttribute("href");
  });
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest("pre, a.file-ref")) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const textNodes = [];
  while (walker.nextNode()) textNodes.push(walker.currentNode);
  const URL_RE = /https?:\/\/[^\s)\]]+/g;
  const highlightChunk = (text, frag) => {
    FILE_RE.lastIndex = 0;
    let last = 0;
    let m;
    while ((m = FILE_RE.exec(text))) {
      if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      frag.appendChild(fileSpan(m[0]));
      last = m.index + m[0].length;
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
  };
  for (const node of textNodes) {
    const text = node.nodeValue || "";
    if (!text) continue;
    FILE_RE.lastIndex = 0;
    if (!FILE_RE.test(text)) continue;
    const frag = document.createDocumentFragment();
    // never highlight inside URLs
    let pos = 0;
    let u;
    URL_RE.lastIndex = 0;
    while ((u = URL_RE.exec(text))) {
      if (u.index > pos) highlightChunk(text.slice(pos, u.index), frag);
      frag.appendChild(document.createTextNode(u[0]));
      pos = u.index + u[0].length;
    }
    if (pos < text.length) highlightChunk(text.slice(pos), frag);
    node.parentNode.replaceChild(frag, node);
  }
}

function fmtDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function shortPath(p) {
  if (!p) return "";
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : p;
}

function selectedSession() {
  return state.sessions.find((s) => s.path === state.selectedPath);
}

function targetsFor(source) {
  return state.agents.filter((a) => a.id !== source.format);
}

/* ---------- sidebar ---------- */
function filteredSessions() {
  const q = state.query.trim().toLowerCase();
  return state.sessions.filter((s) => {
    if (state.filter !== "all" && s.format !== state.filter) return false;
    if (!q) return true;
    return (
      (s.title || "").toLowerCase().includes(q) ||
      s.sessionId.toLowerCase().includes(q) ||
      (s.cwd || "").toLowerCase().includes(q)
    );
  });
}

function renderTabs(snap = true) {
  const counts = { all: state.sessions.length };
  for (const s of state.sessions) counts[s.format] = (counts[s.format] || 0) + 1;
  const items = [{ id: "all", label: t("tabAll") }, ...state.agents.map((a) => ({ id: a.id, label: a.short }))];
  $("#tabs").innerHTML =
    `<span class="t-tabs-pill" aria-hidden="true"></span>` +
    items
      .map(
        (it) =>
          `<button class="t-tab" role="tab" aria-selected="${state.filter === it.id}" data-filter="${it.id}">${esc(it.label)} <span class="n">${counts[it.id] ?? 0}</span></button>`,
      )
      .join("");
  requestAnimationFrame(() => syncPill(snap));
}

function syncPill(snap) {
  const pill = $(".t-tabs-pill");
  const active = $(".t-tab[aria-selected='true']");
  if (!pill || !active) return;
  if (snap) pill.style.transition = "none";
  pill.style.width = `${active.offsetWidth}px`;
  pill.style.transform = `translateX(${active.offsetLeft}px)`;
  if (snap) {
    void pill.offsetWidth;
    pill.style.transition = "";
  }
}

function renderList() {
  const list = filteredSessions();
  const el = $("#session-list");
  if (list.length === 0) {
    el.innerHTML = `<div class="list-empty">${state.sessions.length ? esc(t("noMatches")) : esc(t("noSessions"))}</div>`;
    return;
  }
  el.innerHTML = list
    .map((s) => {
      const a = agentOf(s.format);
      return `
      <button class="session ${state.selectedPath === s.path ? "active" : ""}" data-path="${esc(s.path)}">
        <span class="session-title">${esc(s.title || t("noTitle"))}</span>
        <span class="session-meta">
          <span class="agent ${s.format}"><span class="agent-dot ${s.format}"></span>${esc(a.short)}</span>
          <span class="sep">/</span>
          <span>${esc(fmtDate(s.mtime))}</span>
          <span class="sep">/</span>
          <span class="path">${esc(shortPath(s.cwd))}</span>
        </span>
      </button>`;
    })
    .join("");
}

/* ---------- chat blocks ----------
   One "Worked" accordion per assistant turn: everything before the final
   assistant message (intermediate assistant text + tool calls) collapses. */
function fmtDuration(ms) {
  if (ms < 1000) return "<1s";
  if (ms < 60000) return `${Math.round(ms / 1000)}s`;
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return `${m}m ${s}s`;
}

function buildBlocks(events) {
  const out = [];
  let turn = null; // { items: [] }

  const flushTurn = () => {
    if (!turn) return;
    const items = turn.items;
    turn = null;
    let finalMsg = null;
    const last = items[items.length - 1];
    if (last && last.kind === "assistant" && last.text && last.text.trim()) {
      finalMsg = items.pop();
    }
    if (items.length > 0) out.push({ type: "worked", items });
    if (finalMsg) out.push({ type: "message", role: "assistant", text: finalMsg.text });
  };

  for (const ev of events) {
    if (ev.kind === "message" && ev.role === "user") {
      flushTurn();
      out.push({ type: "message", role: "user", text: ev.text || "" });
      turn = { items: [] };
      continue;
    }
    if (ev.kind === "image") {
      const lastOut = out[out.length - 1];
      const atTurnStart = !turn || turn.items.length === 0;
      if (ev.role === "user" && lastOut && lastOut.type === "message" && lastOut.role === "user" && atTurnStart) {
        (lastOut.images || (lastOut.images = [])).push(ev.imageUrl);
      } else {
        if (!turn) turn = { items: [] };
        turn.items.push({ kind: "image", url: ev.imageUrl, ts: ev.ts });
      }
      continue;
    }
    if (!turn) turn = { items: [] };
    if (ev.kind === "tool_call") {
      turn.items.push({
        kind: "tool",
        name: ev.toolName || "tool",
        hasResult: false,
        isError: false,
        ts: ev.ts,
        group: ev.groupId || null,
        images: [],
      });
    } else if (ev.kind === "tool_result") {
      const tool = [...turn.items].reverse().find((it) => it.kind === "tool" && !it.hasResult);
      if (tool) {
        tool.hasResult = true;
        tool.isError = !!ev.isError;
        if (Array.isArray(ev.imageUrls)) tool.images.push(...ev.imageUrls);
      }
    } else if (ev.kind === "message") {
      if (ev.text && ev.text.trim()) turn.items.push({ kind: "assistant", text: ev.text, ts: ev.ts });
    }
  }
  flushTurn();
  return out;
}

function renderWorkedBlock(b) {
  const tools = b.items.filter((it) => it.kind === "tool");
  const times = b.items.map((it) => (it.ts ? Date.parse(it.ts) : NaN)).filter((n) => Number.isFinite(n));
  const hasDur = times.length >= 2;
  const dur = hasDur ? fmtDuration(times[times.length - 1] - times[0]) : "";
  const toolCount = tools.length ? t(tools.length === 1 ? "tool1" : "tools", { n: tools.length }) : "";
  const meta = [dur, toolCount].filter(Boolean).join(" / ");

  const CHEV = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6.5L8 10.5L12 6.5"/></svg>`;
  const imgHtml = (url, cls = "chat-img") =>
    typeof url === "string" && (url.startsWith("data:image/") || /^https?:\/\//.test(url))
      ? `<img class="${cls}" src="${esc(url)}" loading="lazy" alt="" />`
      : "";
  const toolRow = (it) => {
    const imgs = (it.images || []).map((u) => imgHtml(u)).filter(Boolean);
    return `<div class="work-item"><i class="ph ph-wrench"></i><span class="mono">${esc(it.name)}</span>${
      it.isError ? `<span class="err">failed</span>` : ""
    }</div>${imgs.length ? `<div class="work-img-row">${imgs.join("")}</div>` : ""}`;
  };

  // Group consecutive tool calls made in the same step (same timestamp) into a
  // nested collapsible batch when there is more than one tool.
  const parts = [];
  let batch = null;
  for (const it of b.items) {
    if (it.kind === "tool") {
      // Any run of consecutive tools is one batch: >1 collapses into a nested group.
      if (!batch) {
        batch = [];
        parts.push({ type: "tools", tools: batch });
      }
      batch.push(it);
    } else if (it.kind === "image") {
      batch = null;
      parts.push({ type: "image", url: it.url });
    } else {
      batch = null;
      parts.push({ type: "text", text: it.text });
    }
  }
  const body = parts
    .map((p) => {
      if (p.type === "image") {
        const img = imgHtml(p.url);
        return img ? `<div class="work-img-row">${img}</div>` : "";
      }
      if (p.type === "text") return `<div class="work-text md clamped">${mdHtml(p.text)}</div>`;
      if (p.tools.length === 1) return toolRow(p.tools[0]);
      return `<div class="t-acc work-tools" data-open="false">
        <button class="t-acc-head small" aria-expanded="false">
          <span class="t-acc-chevron">${CHEV}</span>
          <span>${esc(t("usedTools", { n: p.tools.length }))}</span>
        </button>
        <div class="t-acc-panel"><div class="t-acc-panel-inner"><div class="work-body">${p.tools
          .map(toolRow)
          .join("")}</div></div></div>
      </div>`;
    })
    .join("");

  return `<div class="t-acc work" data-open="false">
    <button class="t-acc-head" aria-expanded="false">
      <span class="t-acc-chevron"><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6.5L8 10.5L12 6.5"/></svg></span>
      <span>${esc(t("worked"))}</span>${meta ? `<span class="count">${esc(meta)}</span>` : ""}
    </button>
    <div class="t-acc-panel"><div class="t-acc-panel-inner"><div class="work-body">${body}</div></div></div>
  </div>`;
}

function renderBlock(b) {
  if (b.type === "worked") return renderWorkedBlock(b);
  if (b.role === "user") {
    const imgs = (b.images || [])
      .filter((u) => typeof u === "string" && (u.startsWith("data:image/") || /^https?:\/\//.test(u)))
      .map((u) => `<img class="chat-img" src="${esc(u)}" loading="lazy" alt="" />`)
      .join("");
    return `<div class="msg user"><div class="user-col"><div class="bubble">${b.text ? esc(b.text) : ""}</div>${
      imgs ? `<div class="msg-images">${imgs}</div>` : ""
    }</div></div>`;
  }
  return `<div class="msg assistant"><div class="md clamped">${mdHtml(b.text)}</div></div>`;
}

function setupClamps(root) {
  root.querySelectorAll(".md.clamped").forEach((md) => {
    if (md.nextElementSibling && md.nextElementSibling.classList.contains("show-more")) return;
    if (md.scrollHeight <= md.clientHeight + 4) {
      md.classList.remove("clamped");
      return;
    }
    const btn = document.createElement("button");
    btn.className = "show-more";
    const setLabel = () => {
      const open = !md.classList.contains("clamped");
      btn.classList.toggle("open", open);
      btn.innerHTML = `${esc(open ? t("showLess") : t("showMore"))} <i class="ph ph-caret-down"></i>`;
    };
    setLabel();
    btn.addEventListener("click", () => {
      md.classList.toggle("clamped");
      setLabel();
    });
    md.after(btn);
  });
}

/* ---------- main ---------- */
function renderTopbar() {
  const s = selectedSession();
  const bar = $("#topbar");
  if (!s || !state.preview) {
    bar.innerHTML = `<div class="topbar-left"></div><div class="topbar-actions"></div>`;
    return;
  }
  const targets = targetsFor(s);
  const label = targets.length > 1 ? t("switchGeneric") : t("switchTo", { agent: targets[0]?.short || "" });
  const title = state.preview.title || s.title || t("noTitle");
  bar.innerHTML = `
    <div class="topbar-left">
      <span class="agent-dot ${s.format}"></span>
      <span class="topbar-title">${esc(title)}</span>
      <span class="topbar-id">${esc(s.sessionId.slice(0, 8))}</span>
    </div>
    <div class="topbar-actions">
      ${
        targets.length
          ? `<button class="btn-primary" id="switch-btn"><span class="t-text-swap">${esc(label)}</span></button>`
          : ""
      }
    </div>`;
}

function renderContent() {
  const el = $("#content");
  const s = selectedSession();
  if (!s) {
    el.innerHTML = `
      <div class="empty">
        <div class="empty-icon"><i class="ph ph-arrows-left-right"></i></div>
        <h2>${esc(t("emptyTitle"))}</h2>
        <p>${esc(t("emptyBody"))}</p>
      </div>`;
    return;
  }
  if (state.previewLoading || !state.preview) {
    el.innerHTML = `<div class="skeleton">
      <div class="sk pulse" style="width: 34%"></div>
      <div class="sk pulse" style="width: 62%; height: 44px; margin-left: auto; border-radius: 18px"></div>
      <div class="sk pulse" style="width: 92%"></div>
      <div class="sk pulse" style="width: 84%"></div>
      <div class="sk pulse" style="width: 58%"></div>
    </div>`;
    return;
  }
  const p = state.preview;
  const counts = p.counts || {};
  const metaParts = [
    p.cwd ? `<span><i class="ph ph-folder"></i><span class="mono">${esc(p.cwd)}</span></span>` : "",
    p.model ? `<span><i class="ph ph-sparkle"></i>${esc(p.model)}</span>` : "",
    p.startedAt ? `<span><i class="ph ph-clock"></i>${esc(fmtDate(p.startedAt))}</span>` : "",
    counts.message ? `<span>${esc(t("metaMessages", { n: counts.message }))}</span>` : "",
    counts.tool_call ? `<span>${esc(t("metaToolCalls", { n: counts.tool_call }))}</span>` : "",
  ]
    .filter(Boolean)
    .join("");

  const blocks = buildBlocks(p.events);
  const body = blocks.map(renderBlock).join("");

  el.innerHTML = `<div class="chat">
    <div class="chat-meta">${metaParts}</div>
    ${body || `<div class="list-empty">${esc(t("noMessages"))}</div>`}
  </div>`;
  el.querySelectorAll(".md, .bubble").forEach((node) => enhanceFiles(node));
  setupClamps(el);
  el.scrollTop = el.scrollHeight;
}

/* ---------- modal ---------- */
function openSwitchModal() {
  const s = selectedSession();
  const target = s && targetsFor(s)[0];
  if (!s || !target) return;
  state.modal = { target, cwd: state.preview?.cwd || s.cwd || "", switching: false, result: null, error: null };
  const backdrop = $("#modal-backdrop");
  const modal = $("#modal");
  backdrop.hidden = false;
  renderModal();
  requestAnimationFrame(() => {
    backdrop.classList.add("is-open");
    modal.classList.add("is-open");
  });
}

function closeModal() {
  if (state.modal?.switching) return;
  if (!state.modal) return;
  state.modal = null;
  const backdrop = $("#modal-backdrop");
  const modal = $("#modal");
  backdrop.classList.remove("is-open");
  modal.classList.remove("is-open");
  backdrop.classList.add("is-closing");
  modal.classList.add("is-closing");
  setTimeout(() => {
    backdrop.hidden = true;
    backdrop.classList.remove("is-closing");
    modal.classList.remove("is-closing");
    modal.innerHTML = "";
  }, 160);
}

function swapText(el, text) {
  if (!el) return;
  el.classList.add("is-exit");
  setTimeout(() => {
    el.textContent = text;
    el.classList.remove("is-exit");
    el.classList.add("is-enter-start");
    void el.offsetWidth;
    el.classList.remove("is-enter-start");
  }, 150);
}

const CHECK_SVG = `<span class="t-success-check" data-state="in" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.2 4.2L19 7"/></svg></span>`;

function renderModal() {
  const m = state.modal;
  if (!m) return;
  const s = selectedSession();
  const from = agentOf(s.format);
  const to = agentOf(m.target.id);
  const modal = $("#modal");
  let html = "";

  if (m.result) {
    const r = m.result;
    const reg =
      r.target === "codex"
        ? r.codexIndexed === "indexed"
          ? t("regCodexIndexed")
          : r.codexIndexed === "no-codex-binary"
            ? t("regCodexNoBin")
            : t("regCodexFail")
        : r.claudeDesktopRecord
          ? t("regClaudeOk")
          : t("regClaudeNone");
    const losses = Object.entries(r.dropped || {});
    const lossHtml = losses.length
      ? `<div class="loss-title">${esc(t("notCarried"))}</div>
         <div class="loss-list">${losses
           .map(([k, n]) => `<span class="loss-chip">${esc(k)} <b>${n}</b></span>`)
           .join("")}</div>`
      : `<div class="loss-title">${esc(t("notCarried"))}</div><div class="loss-none">${esc(t("nothingDropped"))}</div>`;

    html = `
      <div class="modal-head">
        <h2>${esc(t("switchedTitle"))}</h2>
        <button class="icon-btn" data-modal-close aria-label="Close"><i class="ph ph-x"></i></button>
      </div>
      <div class="result-status">${CHECK_SVG}${esc(t("nowSession", { agent: to.label }))}</div>
      <div class="fields-card">
        <div class="kv">
          <div class="k">${esc(t("newId"))}</div>
          <div class="v"><code>${esc(r.targetSessionId || r.canonicalId)}</code>
            <button class="copy-btn" data-copy="${esc(r.targetSessionId || r.canonicalId)}" title="Copy"><i class="ph ph-copy"></i></button></div>
        </div>
        <div class="kv">
          <div class="k">${esc(t("resumeCmd"))}</div>
          <div class="v"><code>${esc(r.resumeCommand)}</code>
            <button class="copy-btn" data-copy="${esc(r.resumeCommand)}" title="Copy"><i class="ph ph-copy"></i></button></div>
        </div>
        <div class="kv">
          <div class="k">${esc(t("sessionFile"))}</div>
          <div class="v"><code>${esc(r.targetPath)}</code>
            <button class="copy-btn" data-copy="${esc(r.targetPath)}" title="Copy"><i class="ph ph-copy"></i></button></div>
        </div>
      </div>
      <div class="reg-line">${esc(reg)}</div>
      ${lossHtml}
      <div class="modal-actions row">
        <button class="btn-primary" data-open-app ${r.target === "codex" || r.claudeDesktopRecord ? "" : "disabled"}><i class="ph ph-app-window"></i>${esc(t("openInApp", { agent: to.short }))}</button>
        <button class="btn-ghost" data-open-terminal><i class="ph ph-terminal-window"></i>${esc(t("openInTerminal"))}</button>
      </div>
      <div class="modal-actions secondary">
        <button class="btn-ghost" data-reveal="${esc(r.targetPath)}"><i class="ph ph-folder-open"></i>${esc(t("showFile"))}</button>
        <button class="btn-ghost" data-modal-close>${esc(t("done"))}</button>
      </div>`;
  } else {
    const targets = targetsFor(s);
    const pickerHtml =
      targets.length > 1
        ? `<div class="target-picker" role="radiogroup">${targets
            .map(
              (x) =>
                `<button class="target-opt ${m.target.id === x.id ? "active" : ""}" data-pick-target="${x.id}"><span class="agent-dot ${x.id}"></span>${esc(x.label)}</button>`,
            )
            .join("")}</div>`
        : "";
    const statusHtml = m.error
      ? `<div class="result-status fail"><i class="ph ph-warning-circle"></i>${esc(m.error)}</div>`
      : "";
    const confirmBtn = m.switching
      ? `<button class="btn-primary" disabled><span class="t-text-swap">${esc(t("switching"))}</span></button>`
      : m.error
        ? `<button class="btn-primary" data-confirm-switch><i class="ph ph-arrow-clockwise"></i><span class="t-text-swap">${esc(t("tryAgain"))}</span></button>`
        : `<button class="btn-primary" data-confirm-switch><i class="ph ph-arrows-left-right"></i><span class="t-text-swap">${esc(t("switchTo", { agent: to.label }))}</span></button>`;
    html = `
      <div class="modal-head">
        <h2>${esc(t("switchTitle"))}</h2>
        <button class="icon-btn" data-modal-close aria-label="Close"><i class="ph ph-x"></i></button>
      </div>
      ${statusHtml}
      <div class="switch-row">
        <div class="agent-pill from ${from.id}">
          <span class="dot"></span>
          <span class="txt"><div class="lbl">${esc(t("from"))}</div><div class="val">${esc(from.label)}</div></span>
        </div>
        <i class="ph ph-arrow-right"></i>
        <div class="agent-pill to ${to.id}">
          <span class="dot"></span>
          <span class="txt"><div class="lbl">${esc(t("to"))}</div><div class="val">${esc(to.label)}</div></span>
        </div>
      </div>
      ${pickerHtml}
      <div class="field">
        <label for="modal-cwd">${esc(t("workingDir"))}</label>
        <input id="modal-cwd" type="text" value="${esc(m.cwd)}" spellcheck="false" autocomplete="off" />
        <div class="help">${esc(t("cwdHelp"))}</div>
      </div>
      <div class="modal-actions">
        <button class="btn-ghost" data-modal-close ${m.switching ? "disabled" : ""}>${esc(t("cancel"))}</button>
        ${confirmBtn}
      </div>
      <div class="note"><i class="ph ph-info"></i><span>${esc(t("note"))}</span></div>`;
  }

  modal.innerHTML = `<div class="modal-inner ${m.error ? "shake" : ""}">${html}</div>`;

  const cwdInput = $("#modal-cwd");
  if (cwdInput) {
    cwdInput.addEventListener("input", (e) => {
      if (state.modal) state.modal.cwd = e.target.value;
    });
    if (!m.switching && !m.result && !m.error) cwdInput.focus();
  }
}

async function confirmSwitch() {
  const m = state.modal;
  const s = selectedSession();
  if (!m || !s || m.switching) return;
  m.switching = true;
  m.error = null;
  const btn = document.querySelector("[data-confirm-switch]");
  if (btn) {
    btn.disabled = true;
    const label = btn.querySelector(".t-text-swap");
    const icon = btn.querySelector("i");
    if (icon) icon.className = "ph ph-circle-notch";
    swapText(label, t("switching"));
  }
  const cancel = document.querySelector('.modal-actions .btn-ghost[data-modal-close]');
  if (cancel) cancel.disabled = true;
  try {
    const cwd = (m.cwd || "").trim() || undefined;
    m.result = await api.switchSession(s.path, m.target.id, cwd);
    state.sessions = await api.listSessions();
    renderTabs(false);
    renderList();
  } catch (err) {
    m.error = err?.message || String(err);
  } finally {
    m.switching = false;
    renderModal();
  }
}

/* ---------- events ---------- */
document.addEventListener("click", async (e) => {
  const target = e.target;

  if (target.id === "modal-backdrop") {
    closeModal();
    return;
  }
  if (target.closest("[data-modal-close]")) {
    closeModal();
    return;
  }
  if (target.closest("[data-confirm-switch]")) {
    await confirmSwitch();
    return;
  }
  const pickTarget = target.closest("[data-pick-target]");
  if (pickTarget && state.modal) {
    state.modal.target = agentOf(pickTarget.dataset.pickTarget);
    state.modal.error = null;
    renderModal();
    return;
  }
  const fileRef = target.closest(".file-ref");
  if (fileRef) {
    fileTip.hidden = true;
    await navigator.clipboard.writeText(fileRef.dataset.path || "");
    showToast(t("copied"));
    return;
  }
  const copyBtn = target.closest("[data-copy]");
  if (copyBtn) {
    await navigator.clipboard.writeText(copyBtn.dataset.copy);
    showToast(t("copied"));
    return;
  }
  const openAppBtn = target.closest("[data-open-app]");
  if (openAppBtn) {
    const r = state.modal?.result;
    if (!r) return;
    const res = await api.openApp(r.target, r.targetSessionId || r.canonicalId, r.claudeLocalSessionId);
    const agent = agentOf(r.target);
    showToast(res.ok ? t("openedApp", { agent: agent.short }) : res.message || t("couldNotOpenApp"));
    return;
  }
  const openTermBtn = target.closest("[data-open-terminal]");
  if (openTermBtn) {
    const r = state.modal?.result;
    if (!r) return;
    const res = await api.openTerminal(r.target, r.targetSessionId || r.canonicalId, r.cwd);
    showToast(res.ok ? t("openedTerminal") : res.message || t("couldNotOpenTerminal"));
    return;
  }
  const revealBtn = target.closest("[data-reveal]");
  if (revealBtn) {
    api.reveal(revealBtn.dataset.reveal);
    return;
  }
  if (target.closest("#switch-btn")) {
    openSwitchModal();
    return;
  }
  const accHead = target.closest(".t-acc-head");
  if (accHead) {
    const acc = accHead.closest(".t-acc");
    const open = acc.dataset.open !== "true";
    acc.dataset.open = String(open);
    accHead.setAttribute("aria-expanded", String(open));
    if (open) setupClamps(acc);
    return;
  }
  const tab = target.closest("[data-filter]");
  if (tab) {
    const next = tab.dataset.filter;
    if (next === state.filter) return;
    state.filter = next;
    document.querySelectorAll(".t-tab").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.filter === next));
    });
    syncPill(false);
    renderList();
    return;
  }
  const sessionBtn = target.closest("[data-path]");
  if (sessionBtn) {
    chooseSession(sessionBtn.dataset.path);
  }
});

const fileTip = $("#file-tip");
function placeTip(e) {
  const pad = 12;
  const w = fileTip.offsetWidth;
  const h = fileTip.offsetHeight;
  let x = e.clientX + 12;
  let y = e.clientY + 16;
  if (x + w > window.innerWidth - pad) x = window.innerWidth - w - pad;
  if (y + h > window.innerHeight - pad) y = e.clientY - h - 10;
  fileTip.style.left = `${Math.max(pad, x)}px`;
  fileTip.style.top = `${Math.max(pad, y)}px`;
}
document.addEventListener("mouseover", (e) => {
  const el = e.target.closest && e.target.closest(".file-ref");
  if (!el) {
    fileTip.hidden = true;
    return;
  }
  fileTip.textContent = el.dataset.path || "";
  fileTip.hidden = false;
  placeTip(e);
});
document.addEventListener("mousemove", (e) => {
  if (!fileTip.hidden) placeTip(e);
});
document.addEventListener("mouseout", (e) => {
  const el = e.target.closest && e.target.closest(".file-ref");
  const to = e.relatedTarget && e.relatedTarget.closest && e.relatedTarget.closest(".file-ref");
  if (el && el !== to) fileTip.hidden = true;
});
$("#content").addEventListener("scroll", () => {
  fileTip.hidden = true;
});
window.addEventListener("blur", () => {
  fileTip.hidden = true;
});

document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    const input = $("#search");
    input.focus();
    input.select();
    return;
  }
  if (e.key === "Escape") {
    if (state.modal) closeModal();
    else if (document.activeElement === $("#search")) $("#search").blur();
  }
});

window.addEventListener("resize", () => syncPill(true));

$("#search").addEventListener("input", (e) => {
  state.query = e.target.value;
  renderList();
});

$("#refresh").addEventListener("click", async () => {
  await loadSessions();
  showToast(t("refreshed"));
});

$("#lang-toggle").addEventListener("click", () => {
  lang = lang === "zh" ? "en" : "zh";
  api.setPref("lang", lang);
  applyStaticI18n();
  renderTabs(true);
  renderList();
  renderTopbar();
  renderContent();
  if (state.modal) renderModal();
});

function applyStaticI18n() {
  const search = $("#search");
  search.placeholder = t("searchPlaceholder");
  $("#refresh").title = t("refreshTitle");
  $("#refresh").setAttribute("aria-label", t("refreshTitle"));
  $("#foot-agents").textContent = t("footAgents");
  $("#foot-local").textContent = t("footLocal");
  $("#lang-toggle").textContent = t("langButton");
  document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
}

async function chooseSession(path) {
  if (state.selectedPath === path) return;
  state.selectedPath = path;
  state.preview = null;
  state.previewLoading = true;
  renderList();
  renderTopbar();
  renderContent();
  const s = selectedSession();
  try {
    state.preview = await api.preview(s.path, s.format);
  } catch (err) {
    state.preview = { events: [], counts: {}, totalEvents: 0, title: t("previewFailed"), cwd: s.cwd };
    showToast(err?.message || t("previewFailed"));
  }
  state.previewLoading = false;
  renderTopbar();
  renderContent();
}

let toastTimer;
function showToast(text) {
  const el = $("#toast");
  el.textContent = text;
  el.classList.add("is-open");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("is-open"), 1600);
}

async function loadSessions() {
  try {
    state.sessions = await api.listSessions();
  } catch (err) {
    state.sessions = [];
    showToast(`Failed to load sessions: ${err?.message || err}`);
  }
  if (state.selectedPath && !state.sessions.some((s) => s.path === state.selectedPath)) {
    state.selectedPath = null;
    state.preview = null;
  }
  renderTabs(true);
  renderList();
  renderTopbar();
  renderContent();
}

async function boot() {
  if (!isMac) $("#kbd-hint").textContent = "Ctrl K";
  try {
    const saved = await api.getPref("lang");
    if (saved && STRINGS[saved]) lang = saved;
  } catch {
    // keep system language
  }
  applyStaticI18n();
  state.agents = await api.agents();
  await loadSessions();
}

boot();
