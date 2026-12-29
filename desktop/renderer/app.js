/* AgentBridge desktop renderer */
const api = window.bridge;
const $ = (sel) => document.querySelector(sel);
const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const canAnimate = !!window.gsap && !reduceMotion;

const state = {
  agents: [],
  sessions: [],
  filter: "all",
  query: "",
  selectedPath: null,
  preview: null,
  previewLoading: false,
  cwdInput: null,
  switching: false,
  result: null,
  error: null,
};

const esc = (s) =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const agentOf = (id) => state.agents.find((a) => a.id === id) || { id, label: id, short: id };
const agentLetter = (id) => (id === "claude" ? "C" : id === "codex" ? "X" : id.slice(0, 1).toUpperCase());

function fmtTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtSize(n) {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

function visibleSessions() {
  const q = state.query.trim().toLowerCase();
  return state.sessions.filter((s) => {
    if (state.filter !== "all" && s.format !== state.filter) return false;
    if (!q) return true;
    return (
      (s.title || "").toLowerCase().includes(q) ||
      s.sessionId.toLowerCase().includes(q) ||
      (s.cwd || "").toLowerCase().includes(q) ||
      s.format.includes(q)
    );
  });
}

/* ---------- sidebar ---------- */
function renderFilters() {
  const counts = { all: state.sessions.length, claude: 0, codex: 0 };
  for (const s of state.sessions) counts[s.format] = (counts[s.format] || 0) + 1;
  const items = [{ id: "all", label: "All" }, ...state.agents.map((a) => ({ id: a.id, label: a.short }))];
  $("#filters").innerHTML = items
    .map(
      (it) =>
        `<button class="chip ${state.filter === it.id ? "active" : ""}" data-filter="${it.id}">${esc(it.label)} <span class="n">${counts[it.id] ?? 0}</span></button>`,
    )
    .join("");
}

function renderList(animate) {
  const list = visibleSessions();
  const el = $("#session-list");
  if (list.length === 0) {
    el.innerHTML = `<div class="list-empty">No sessions match. Try another filter or clear the search.</div>`;
    return;
  }
  el.innerHTML = list
    .map(
      (s) => `
    <button class="session ${state.selectedPath === s.path ? "active" : ""}" data-path="${esc(s.path)}">
      <span class="agent-tag ${s.format}">${agentLetter(s.format)}</span>
      <span class="session-main">
        <span class="session-title">${esc(s.title || "(no title)")}</span>
        <span class="session-meta">
          <span>${esc(s.sessionId.slice(0, 8))}</span>
          <span class="path">${esc((s.cwd || "").replace(/^.*?(?=[^/\\]+[/\\][^/\\]+$)/, "…"))}</span>
        </span>
      </span>
      <span class="session-size">${fmtSize(s.size)}</span>
    </button>`,
    )
    .join("");
  if (animate && canAnimate) {
    window.gsap.fromTo(
      el.querySelectorAll(".session"),
      { opacity: 0, y: 8 },
      { opacity: 1, y: 0, duration: 0.32, ease: "power2.out", stagger: 0.018, clearProps: "all" },
    );
  }
}

$("#filters").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-filter]");
  if (!btn) return;
  state.filter = btn.dataset.filter;
  renderFilters();
  renderList(true);
});

$("#search").addEventListener("input", (e) => {
  state.query = e.target.value;
  renderList(false);
});

$("#session-list").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-path]");
  if (!btn) return;
  chooseSession(btn.dataset.path);
});

$("#refresh").addEventListener("click", async () => {
  await loadSessions();
  showToast(`${state.sessions.length} sessions found`);
});

/* ---------- stage ---------- */
function emptyStateHtml() {
  return `
    <div class="empty-state">
      <div class="empty-mark"><i class="ph ph-arrows-left-right"></i></div>
      <h2>Pick a session to hand off</h2>
      <p>Reads Claude Code and Codex histories on this machine. Choose a session on the left, preview it, then switch it to the other agent. Nothing leaves your computer.</p>
    </div>`;
}

function skeletonHtml() {
  return `<div class="detail"><div class="detail-main">
    <div class="detail-head">
      <div class="sk-line" style="width: 120px"></div>
      <div class="sk-line" style="width: 60%; height: 22px"></div>
      <div class="sk-line" style="width: 40%"></div>
    </div>
    <div class="skeleton">
      <div class="sk-line" style="width: 92%"></div>
      <div class="sk-line" style="width: 74%"></div>
      <div class="sk-line" style="width: 85%"></div>
      <div class="sk-line" style="width: 55%"></div>
      <div class="sk-line" style="width: 80%"></div>
    </div>
  </div><div class="handoff"></div></div>`;
}

function renderPreviewHtml(p) {
  if (!p) return "";
  const msgs = p.events
    .map((ev) => {
      if (ev.kind === "tool_call") {
        return `<div class="tool-row"><i class="ph ph-wrench"></i>${esc(ev.toolName)}</div>`;
      }
      const role = ev.role === "user" ? "user" : "assistant";
      return `<div class="msg ${role}">
        <div class="msg-role">${role === "user" ? "user" : "assistant"}</div>
        <div class="msg-body">${esc(ev.text)}</div>
      </div>`;
    })
    .join("");
  const note =
    p.events.length < p.totalEvents
      ? `Showing the last ${p.events.length} of ${p.totalEvents} events`
      : `${p.totalEvents} events`;
  return `<div class="preview-wrap">
      <div class="preview-note">${esc(note)}</div>
      ${msgs || `<div class="list-empty">No renderable messages in this session.</div>`}
    </div>`;
}

function renderStage() {
  const stage = $("#stage");
  if (!state.selectedPath) {
    stage.innerHTML = emptyStateHtml();
    return;
  }
  if (state.previewLoading || !state.preview) {
    stage.innerHTML = skeletonHtml();
    return;
  }
  const s = state.sessions.find((x) => x.path === state.selectedPath);
  const p = state.preview;
  const sourceLabel = agentOf(s.format).label;
  const targets = state.agents.filter((a) => a.id !== s.format);
  const target = targets[0];
  const cwdValue = state.cwdInput ?? p.cwd ?? s.cwd ?? "";
  const counts = p.counts || {};
  const countChips = [
    ["messages", counts.message],
    ["tool calls", counts.tool_call],
    ["tool results", counts.tool_result],
    ["compaction", counts.compaction],
  ]
    .filter(([, n]) => n)
    .map(([k, n]) => `<span class="stat-chip"><b>${n}</b> ${k}</span>`)
    .join("");

  const head = `
    <div class="detail-head">
      <div class="detail-kicker">
        <span class="kicker-badge ${s.format}"><i class="ph ph-cpu"></i>${esc(sourceLabel)}</span>
      </div>
      <h1>${esc(p.title || s.title || "(no title)")}</h1>
      <div class="meta-row">
        <span class="m"><i class="ph ph-fingerprint"></i><span>${esc(s.sessionId)}</span></span>
        <span class="m"><i class="ph ph-folder"></i><span>${esc(p.cwd || s.cwd || "unknown folder")}</span></span>
        <span class="m"><i class="ph ph-clock"></i><span>${esc(fmtTime(p.startedAt || s.mtime))}</span></span>
        ${p.model ? `<span class="m"><i class="ph ph-sparkle"></i><span>${esc(p.model)}</span></span>` : ""}
      </div>
      ${countChips ? `<div class="stat-chips">${countChips}</div>` : ""}
    </div>`;

  const switchButton = state.switching
    ? `<button class="primary-btn" disabled><i class="ph ph-circle-notch spin"></i>Switching...</button>`
    : `<button class="primary-btn" id="do-switch" data-target="${target.id}">
         <i class="ph ph-arrows-left-right"></i>Switch to ${esc(target.label)}
       </button>`;

  let resultHtml = "";
  if (state.error) {
    resultHtml = `<div class="result fail">
      <div class="result-head"><i class="ph ph-warning-circle"></i>Switch failed</div>
      <div class="kv"><div class="v"><code>${esc(state.error)}</code></div></div>
    </div>`;
  } else if (state.result) {
    const r = state.result;
    const targetInfo = agentOf(r.target);
    const regLines = [];
    if (r.target === "codex") {
      regLines.push(
        r.codexIndexed === "indexed"
          ? "Codex index updated, restart the Codex app if it is open"
          : r.codexIndexed === "no-codex-binary"
            ? "Codex app not found, index registration skipped"
            : "Codex index update failed, open the Codex app once to rescan",
      );
    }
    if (r.target === "claude") {
      regLines.push(
        r.claudeDesktopRecord
          ? "Claude desktop registered, restart the Claude app to see it"
          : "Claude desktop not found, CLI resume only",
      );
    }
    const losses = Object.entries(r.dropped || {});
    const lossHtml = losses.length
      ? `<div class="loss-title">Not carried over</div>
         <div class="loss-list">${losses
           .map(([k, n]) => `<span class="loss-chip">${esc(k)} <b>${n}</b></span>`)
           .join("")}</div>`
      : `<div class="loss-title">Not carried over</div><div class="loss-list"><span class="loss-chip">nothing</span></div>`;

    resultHtml = `<div class="result" id="result-card">
      <div class="result-head"><i class="ph ph-check-circle"></i>Switched to ${esc(targetInfo.label)}</div>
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
        <div class="k">Native file</div>
        <div class="v"><code>${esc(r.targetPath)}</code>
          <button class="copy-btn" data-copy="${esc(r.targetPath)}" title="Copy"><i class="ph ph-copy"></i></button></div>
      </div>
      <div class="resume-note">${regLines.map(esc).join("<br>")}</div>
      ${lossHtml}
      <div class="result-actions">
        <button class="ghost-btn" data-reveal="${esc(r.targetPath)}"><i class="ph ph-folder-open"></i>Reveal file</button>
      </div>
    </div>`;
  }

  const handoff = `
    <div class="handoff">
      <h3><i class="ph ph-plugs-connected"></i>Hand off</h3>
      <div class="flow">
        <div class="flow-node from"><div class="lbl">From</div><div class="val">${esc(agentOf(s.format).short)}</div></div>
        <i class="ph ph-arrow-right flow-arrow"></i>
        <div class="flow-node to"><div class="lbl">To</div><div class="val">${esc(target.short)}</div></div>
      </div>
      <div class="field">
        <label for="cwd">Working directory</label>
        <input id="cwd" type="text" value="${esc(cwdValue)}" spellcheck="false" autocomplete="off" />
        <div class="help">The new session is created for this folder.</div>
      </div>
      ${switchButton}
      <div class="hint"><i class="ph ph-info"></i><span>Creates a new session with a new id. The original is never modified.</span></div>
      ${resultHtml}
    </div>`;

  stage.innerHTML = `<div class="detail">
    <div class="detail-main">${head}${renderPreviewHtml(p)}</div>
    ${handoff}
  </div>`;

  const cwdInput = $("#cwd");
  if (cwdInput) {
    cwdInput.addEventListener("input", (e) => {
      state.cwdInput = e.target.value;
    });
  }
  if (canAnimate) {
    window.gsap.fromTo(
      stage.querySelectorAll(".detail-head, .handoff"),
      { opacity: 0, y: 10 },
      { opacity: 1, y: 0, duration: 0.3, ease: "power2.out", stagger: 0.04, clearProps: "all" },
    );
    if (state.result && $("#result-card")) {
      window.gsap.fromTo(
        "#result-card",
        { opacity: 0, y: 14, scale: 0.985 },
        { opacity: 1, y: 0, scale: 1, duration: 0.4, ease: "power3.out", clearProps: "all" },
      );
    }
  }
}

$("#stage").addEventListener("click", async (e) => {
  const copyBtn = e.target.closest("[data-copy]");
  if (copyBtn) {
    await navigator.clipboard.writeText(copyBtn.dataset.copy);
    showToast("Copied");
    return;
  }
  const revealBtn = e.target.closest("[data-reveal]");
  if (revealBtn) {
    api.reveal(revealBtn.dataset.reveal);
    return;
  }
  const sw = e.target.closest("#do-switch");
  if (sw) {
    await doSwitch(sw.dataset.target);
  }
});

async function chooseSession(path) {
  state.selectedPath = path;
  state.preview = null;
  state.previewLoading = true;
  state.result = null;
  state.error = null;
  state.cwdInput = null;
  renderList(false);
  renderStage();
  const s = state.sessions.find((x) => x.path === path);
  try {
    state.preview = await api.preview(s.path, s.format);
  } catch (err) {
    state.error = err?.message || String(err);
    state.preview = { events: [], counts: {}, totalEvents: 0 };
  }
  state.previewLoading = false;
  renderStage();
}

async function doSwitch(target) {
  const s = state.sessions.find((x) => x.path === state.selectedPath);
  if (!s || state.switching) return;
  state.switching = true;
  state.result = null;
  state.error = null;
  renderStage();
  try {
    const cwd = (state.cwdInput ?? state.preview?.cwd ?? s.cwd ?? "").trim() || undefined;
    state.result = await api.switchSession(s.path, target, cwd);
    // refresh list so the new session appears
    state.sessions = await api.listSessions();
    renderFilters();
    renderList(false);
  } catch (err) {
    state.error = err?.message || String(err);
  } finally {
    state.switching = false;
    renderStage();
  }
}

/* ---------- misc ---------- */
let toastTimer;
function showToast(text) {
  const el = $("#toast");
  el.textContent = text;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 1600);
}

async function loadSessions() {
  try {
    state.sessions = await api.listSessions();
  } catch (err) {
    state.sessions = [];
    showToast(`Failed to load sessions: ${err?.message || err}`);
  }
  renderFilters();
  renderList(false);
}

async function boot() {
  state.agents = await api.agents();
  await loadSessions();
  renderStage();
  renderList(true);
  $("#foot-text").textContent = `${state.agents.map((a) => a.label).join(" and ")}, more agents soon`;
  if (canAnimate) {
    window.gsap.fromTo(
      ".search-box, .filters",
      { opacity: 0, y: -6 },
      { opacity: 1, y: 0, duration: 0.3, ease: "power2.out", stagger: 0.05, clearProps: "all" },
    );
  }
}

boot();
