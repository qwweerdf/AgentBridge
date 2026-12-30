/* AgentBridge desktop renderer */
const api = window.bridge;
const $ = (sel) => document.querySelector(sel);
const isMac = api.platform === "darwin";
if (isMac) document.body.classList.add("darwin");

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
  const items = [{ id: "all", label: "All" }, ...state.agents.map((a) => ({ id: a.id, label: a.short }))];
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
    el.innerHTML = `<div class="list-empty">${state.sessions.length ? "No matching sessions" : "No sessions found"}</div>`;
    return;
  }
  el.innerHTML = list
    .map((s) => {
      const a = agentOf(s.format);
      return `
      <button class="session ${state.selectedPath === s.path ? "active" : ""}" data-path="${esc(s.path)}">
        <span class="session-title">${esc(s.title || "(no title)")}</span>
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

/* ---------- chat blocks ---------- */
function fmtDuration(ms) {
  if (ms < 1000) return "<1s";
  if (ms < 60000) return `${Math.round(ms / 1000)}s`;
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return `${m}m ${s}s`;
}

function buildBlocks(events) {
  const blocks = [];
  let work = null;
  for (const ev of events) {
    if (ev.kind === "tool_call" || ev.kind === "tool_result") {
      if (!work) {
        work = { type: "work", items: [], startTs: ev.ts, endTs: ev.ts };
        blocks.push(work);
      }
      if (ev.kind === "tool_call") {
        work.items.push({ name: ev.toolName || "tool", hasResult: false, isError: false });
      } else {
        const last = [...work.items].reverse().find((it) => !it.hasResult);
        if (last) {
          last.hasResult = true;
          last.isError = !!ev.isError;
        }
      }
      if (ev.ts) work.endTs = ev.ts;
    } else if (ev.kind === "message") {
      work = null;
      blocks.push({
        type: "message",
        role: ev.role === "user" ? "user" : "assistant",
        text: ev.text || "",
        ts: ev.ts,
      });
    }
  }
  return blocks;
}

function renderWorkBlock(b) {
  const n = b.items.length;
  const start = b.startTs ? Date.parse(b.startTs) : NaN;
  const end = b.endTs ? Date.parse(b.endTs) : NaN;
  const hasDur = Number.isFinite(start) && Number.isFinite(end) && end >= start;
  const label = hasDur ? `Worked for ${fmtDuration(end - start)}` : `Ran ${n} tool${n === 1 ? "" : "s"}`;
  const count = hasDur ? `${n} tool${n === 1 ? "" : "s"}` : "";
  const items = b.items
    .map(
      (it) =>
        `<div class="work-item"><i class="ph ph-wrench"></i><span class="mono">${esc(it.name)}</span>${
          it.isError ? `<span class="err">failed</span>` : ""
        }</div>`,
    )
    .join("");
  return `<div class="t-acc work" data-open="false">
    <button class="t-acc-head" aria-expanded="false">
      <span class="t-acc-chevron"><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6.5L8 10.5L12 6.5"/></svg></span>
      <span>${esc(label)}</span>${count ? `<span class="count">${esc(count)}</span>` : ""}
    </button>
    <div class="t-acc-panel"><div class="t-acc-panel-inner"><div class="work-body">${items}</div></div></div>
  </div>`;
}

function renderBlock(b) {
  if (b.type === "work") return renderWorkBlock(b);
  if (b.role === "user") {
    return `<div class="msg user"><div class="bubble">${esc(b.text)}</div></div>`;
  }
  return `<div class="msg assistant"><div class="md clamped">${mdHtml(b.text)}</div></div>`;
}

function setupClamps(root) {
  root.querySelectorAll(".md.clamped").forEach((md) => {
    if (md.scrollHeight <= md.clientHeight + 4) {
      md.classList.remove("clamped");
      return;
    }
    const btn = document.createElement("button");
    btn.className = "show-more";
    btn.innerHTML = `Show more <i class="ph ph-caret-down"></i>`;
    btn.addEventListener("click", () => {
      const open = md.classList.toggle("clamped") === false;
      btn.classList.toggle("open", open);
      btn.innerHTML = open ? `Show less <i class="ph ph-caret-down"></i>` : `Show more <i class="ph ph-caret-down"></i>`;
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
  const target = targetsFor(s)[0];
  const a = agentOf(s.format);
  const title = state.preview.title || s.title || "(no title)";
  bar.innerHTML = `
    <div class="topbar-left">
      <span class="agent-dot ${s.format}"></span>
      <span class="topbar-title">${esc(title)}</span>
      <span class="topbar-id">${esc(s.sessionId.slice(0, 8))}</span>
    </div>
    <div class="topbar-actions">
      ${
        target
          ? `<button class="btn-primary" id="switch-btn"><span class="t-text-swap">Switch to ${esc(target.short)}</span></button>`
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
        <h2>Select a session</h2>
        <p>Pick a Claude Code or Codex conversation from the sidebar to preview it and switch it to the other agent.</p>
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
    counts.message ? `<span>${counts.message} messages</span>` : "",
    counts.tool_call ? `<span>${counts.tool_call} tool calls</span>` : "",
  ]
    .filter(Boolean)
    .join("");

  const blocks = buildBlocks(p.events);
  const body = blocks.map(renderBlock).join("");

  el.innerHTML = `<div class="chat">
    <div class="chat-meta">${metaParts}</div>
    ${body || `<div class="list-empty">No messages to preview</div>`}
  </div>`;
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
  renderModal(false);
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
          ? "Registered in the Codex index. Restart the Codex app if it is open."
          : r.codexIndexed === "no-codex-binary"
            ? "Codex app not found, index registration was skipped."
            : "Codex index update failed. Open the Codex app once to rescan."
        : r.claudeDesktopRecord
          ? "Registered in the Claude desktop app. Restart it to see the session."
          : "Claude desktop app not found. You can resume it from the terminal.";
    const losses = Object.entries(r.dropped || {});
    const lossHtml = losses.length
      ? `<div class="loss-title">Not carried over</div>
         <div class="loss-list">${losses
           .map(([k, n]) => `<span class="loss-chip">${esc(k)} <b>${n}</b></span>`)
           .join("")}</div>`
      : `<div class="loss-title">Not carried over</div><div class="loss-none">Nothing was dropped.</div>`;

    html = `
      <div class="modal-head">
        <h2>Session switched</h2>
        <button class="icon-btn" data-modal-close aria-label="Close"><i class="ph ph-x"></i></button>
      </div>
      <div class="result-status">${CHECK_SVG}Now a ${esc(to.label)} session</div>
      <div class="fields-card">
        <div class="kv">
          <div class="k">New session id</div>
          <div class="v"><code>${esc(r.canonicalId)}</code>
            <button class="copy-btn" data-copy="${esc(r.canonicalId)}" title="Copy"><i class="ph ph-copy"></i></button></div>
        </div>
        <div class="kv">
          <div class="k">Resume command</div>
          <div class="v"><code>${esc(r.resumeCommand)}</code>
            <button class="copy-btn" data-copy="${esc(r.resumeCommand)}" title="Copy"><i class="ph ph-copy"></i></button></div>
        </div>
        <div class="kv">
          <div class="k">Session file</div>
          <div class="v"><code>${esc(r.targetPath)}</code>
            <button class="copy-btn" data-copy="${esc(r.targetPath)}" title="Copy"><i class="ph ph-copy"></i></button></div>
        </div>
      </div>
      <div class="reg-line">${esc(reg)}</div>
      ${lossHtml}
      <div class="modal-actions row">
        <button class="btn-primary" data-open-app ${r.target === "codex" || r.claudeDesktopRecord ? "" : "disabled"}><i class="ph ph-app-window"></i>Open in ${esc(to.short)} app</button>
        <button class="btn-ghost" data-open-terminal><i class="ph ph-terminal-window"></i>Open in terminal</button>
      </div>
      <div class="modal-actions secondary">
        <button class="btn-ghost" data-reveal="${esc(r.targetPath)}"><i class="ph ph-folder-open"></i>Show file</button>
        <button class="btn-ghost" data-modal-close>Done</button>
      </div>`;
  } else {
    const statusHtml = m.error
      ? `<div class="result-status fail"><i class="ph ph-warning-circle"></i>${esc(m.error)}</div>`
      : "";
    const confirmBtn = m.switching
      ? `<button class="btn-primary" disabled><span class="t-text-swap">Switching…</span></button>`
      : m.error
        ? `<button class="btn-primary" data-confirm-switch><i class="ph ph-arrow-clockwise"></i><span class="t-text-swap">Try again</span></button>`
        : `<button class="btn-primary" data-confirm-switch><i class="ph ph-arrows-left-right"></i><span class="t-text-swap">Switch to ${esc(to.label)}</span></button>`;
    html = `
      <div class="modal-head">
        <h2>Switch session</h2>
        <button class="icon-btn" data-modal-close aria-label="Close"><i class="ph ph-x"></i></button>
      </div>
      ${statusHtml}
      <div class="switch-row">
        <div class="agent-pill from ${from.id}">
          <span class="dot"></span>
          <span class="txt"><div class="lbl">From</div><div class="val">${esc(from.label)}</div></span>
        </div>
        <i class="ph ph-arrow-right"></i>
        <div class="agent-pill to ${to.id}">
          <span class="dot"></span>
          <span class="txt"><div class="lbl">To</div><div class="val">${esc(to.label)}</div></span>
        </div>
      </div>
      <div class="field">
        <label for="modal-cwd">Working directory</label>
        <input id="modal-cwd" type="text" value="${esc(m.cwd)}" spellcheck="false" autocomplete="off" />
        <div class="help">The new session is created for this folder.</div>
      </div>
      <div class="modal-actions">
        <button class="btn-ghost" data-modal-close ${m.switching ? "disabled" : ""}>Cancel</button>
        ${confirmBtn}
      </div>
      <div class="note"><i class="ph ph-info"></i><span>A new session with a new id is created. The original session is never modified.</span></div>`;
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
  // text states swap on the button without re-rendering the modal
  const btn = document.querySelector("[data-confirm-switch]");
  if (btn) {
    btn.disabled = true;
    const label = btn.querySelector(".t-text-swap");
    const icon = btn.querySelector("i");
    if (icon) icon.className = "ph ph-circle-notch";
    swapText(label, "Switching…");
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
  const t = e.target;

  if (t.id === "modal-backdrop") {
    closeModal();
    return;
  }
  if (t.closest("[data-modal-close]")) {
    closeModal();
    return;
  }
  if (t.closest("[data-confirm-switch]")) {
    await confirmSwitch();
    return;
  }
  const copyBtn = t.closest("[data-copy]");
  if (copyBtn) {
    await navigator.clipboard.writeText(copyBtn.dataset.copy);
    showToast("Copied");
    return;
  }
  const openAppBtn = t.closest("[data-open-app]");
  if (openAppBtn) {
    const r = state.modal?.result;
    if (!r) return;
    const res = await api.openApp(r.target, r.canonicalId, r.claudeLocalSessionId);
    showToast(res.message || (res.ok ? "Opened" : "Could not open the app"));
    return;
  }
  const openTermBtn = t.closest("[data-open-terminal]");
  if (openTermBtn) {
    const r = state.modal?.result;
    if (!r) return;
    const res = await api.openTerminal(r.target, r.canonicalId, r.cwd);
    showToast(res.message || (res.ok ? "Opened in terminal" : "Could not open a terminal"));
    return;
  }
  const revealBtn = t.closest("[data-reveal]");
  if (revealBtn) {
    api.reveal(revealBtn.dataset.reveal);
    return;
  }
  if (t.closest("#switch-btn")) {
    openSwitchModal();
    return;
  }
  const accHead = t.closest(".t-acc-head");
  if (accHead) {
    const acc = accHead.closest(".t-acc");
    const open = acc.dataset.open !== "true";
    acc.dataset.open = String(open);
    accHead.setAttribute("aria-expanded", String(open));
    return;
  }
  const tab = t.closest("[data-filter]");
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
  const sessionBtn = t.closest("[data-path]");
  if (sessionBtn) {
    chooseSession(sessionBtn.dataset.path);
  }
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
  showToast("Sessions refreshed");
});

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
    state.preview = { events: [], counts: {}, totalEvents: 0, title: "Failed to preview", cwd: s.cwd };
    showToast(err?.message || "Failed to preview session");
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
  state.agents = await api.agents();
  await loadSessions();
}

boot();
