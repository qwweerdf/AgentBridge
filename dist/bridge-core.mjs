// src/discovery.ts
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
function claudeHome() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}
function codexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}
function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}
var BOILERPLATE_PREFIXES = [
  "<environment_context",
  "<app-context",
  "<user_instructions",
  "<command-name",
  "<local-command",
  "<system-reminder"
];
function isBoilerplate(text) {
  const t = text.trimStart();
  return BOILERPLATE_PREFIXES.some((p) => t.startsWith(p));
}
function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((b) => typeof b === "string" ? b : b && typeof b.text === "string" ? b.text : "").filter(Boolean).join("\n");
  }
  return "";
}
function feedLine(meta, line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let value;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!value || typeof value !== "object") return;
  if (typeof value.sessionId === "string" && !meta.sessionId) meta.sessionId = value.sessionId;
  if (typeof value.cwd === "string" && !meta.cwd) meta.cwd = value.cwd;
  const payload = value.payload && typeof value.payload === "object" ? value.payload : {};
  if (value.type === "session_meta") {
    const sid = payload.session_id || payload.id;
    if (typeof sid === "string" && !meta.sessionId) meta.sessionId = sid;
    if (typeof payload.cwd === "string" && !meta.cwd) meta.cwd = payload.cwd;
  }
  if (value.type === "custom-title" && typeof value.customTitle === "string") {
    meta.title = value.customTitle;
  }
  if (value.type === "ai-title" && typeof value.aiTitle === "string") {
    meta.title = meta.title || value.aiTitle;
  }
  if (value.type === "event_msg" && payload.type === "thread_name_updated") {
    meta.title = payload.thread_name || payload.name || meta.title;
  }
  if (!meta.firstUser) {
    let text = "";
    if ((value.type === "user" || value.type === "assistant") && value.type === "user") {
      text = contentToText(value.message?.content);
    } else if (value.type === "event_msg" && payload.type === "user_message") {
      text = typeof payload.message === "string" ? payload.message : "";
    } else if (value.type === "event_msg" && payload.type === "item_completed" && payload.item?.type === "UserMessage") {
      text = contentToText(payload.item.content);
    } else if (value.type === "response_item" && payload.type === "message" && payload.role === "user") {
      text = contentToText(payload.content);
    }
    if (text.trim() && !isBoilerplate(text)) meta.firstUser = text.trim();
  }
}
function readWindow(file, start, length) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(length);
    const n = fs.readSync(fd, buf, 0, length, start);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}
function peekMeta(file) {
  const meta = {};
  let head = "";
  let tail = "";
  try {
    if (file.endsWith(".jsonl.zst")) {
      const text = zlib.zstdDecompressSync(fs.readFileSync(file)).toString("utf8");
      head = text;
    } else {
      const size = fs.statSync(file).size;
      const headLen = Math.min(size, 128 * 1024);
      head = readWindow(file, 0, headLen);
      if (file.includes(`${path.sep}projects${path.sep}`) && size > headLen) {
        const tailLen = Math.min(size, 32 * 1024);
        tail = readWindow(file, size - tailLen, tailLen);
        const nl = tail.indexOf("\n");
        if (nl >= 0) tail = tail.slice(nl + 1);
      }
    }
  } catch {
    return meta;
  }
  for (const line of head.split("\n")) feedLine(meta, line);
  if (tail) for (const line of tail.split("\n")) feedLine(meta, line);
  return meta;
}
function loadCodexTitles() {
  const out = /* @__PURE__ */ new Map();
  let DatabaseSync;
  const origEmit = process.emitWarning;
  try {
    process.emitWarning = (() => {
    });
    DatabaseSync = createRequire(import.meta.url)("node:sqlite").DatabaseSync;
  } catch {
    return out;
  } finally {
    process.emitWarning = origEmit;
  }
  const read = (dbPath, sql) => {
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        for (const row of db.prepare(sql).all()) {
          if (row.id && typeof row.title === "string" && row.title) out.set(row.id, row.title);
        }
      } finally {
        db.close();
      }
    } catch {
    }
  };
  read(path.join(codexHome(), "state_5.sqlite"), "select id, title from threads");
  read(
    path.join(codexHome(), "sqlite", "codex.db"),
    "select thread_id as id, display_title as title from local_thread_catalog where host_id = 'local'"
  );
  return out;
}
function shortTitle(text) {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 60 ? oneLine.slice(0, 60) + "\u2026" : oneLine;
}
function listClaudeSessions() {
  const projectsDir = path.join(claudeHome(), "projects");
  const out = [];
  for (const project of safeReaddir(projectsDir)) {
    if (!project.isDirectory()) continue;
    const dir = path.join(projectsDir, project.name);
    for (const entry of safeReaddir(dir)) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const file = path.join(dir, entry.name);
      const st = fs.statSync(file);
      const meta = peekMeta(file);
      out.push({
        format: "claude",
        path: file,
        sessionId: meta.sessionId || entry.name.replace(/\.jsonl$/, ""),
        size: st.size,
        mtimeMs: st.mtimeMs,
        cwd: meta.cwd,
        title: meta.title || (meta.firstUser ? shortTitle(meta.firstUser) : void 0),
        mtime: new Date(st.mtimeMs).toISOString()
      });
    }
  }
  return out;
}
function listCodexSessions() {
  const sessionsDir = path.join(codexHome(), "sessions");
  const titles = loadCodexTitles();
  const out = [];
  const walk = (dir) => {
    for (const entry of safeReaddir(dir)) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && (entry.name.endsWith(".jsonl") || entry.name.endsWith(".jsonl.zst"))) {
        const st = fs.statSync(full);
        const meta = peekMeta(full);
        const fromName = entry.name.match(/-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(\.zst)?$/i);
        const sessionId = meta.sessionId || (fromName ? fromName[1] : entry.name.replace(/\.jsonl(\.zst)?$/, ""));
        out.push({
          format: "codex",
          path: full,
          sessionId,
          size: st.size,
          mtimeMs: st.mtimeMs,
          cwd: meta.cwd,
          // desktop title (what the Codex app sidebar shows) first, then rollout title / first user message
          title: titles.get(sessionId) || meta.title || (meta.firstUser ? shortTitle(meta.firstUser) : void 0),
          mtime: new Date(st.mtimeMs).toISOString()
        });
      }
    }
  };
  walk(sessionsDir);
  return out;
}
function discoverAll() {
  return [...listClaudeSessions(), ...listCodexSessions()].sort((a, b) => b.mtimeMs - a.mtimeMs);
}

// src/migrate.ts
import { randomUUID as randomUUID4 } from "node:crypto";
import fs6 from "node:fs";
import path8 from "node:path";

// src/claude.ts
import { randomUUID } from "node:crypto";
import path3 from "node:path";

// src/common.ts
var PORTABLE_IMAGE_MEDIA_TYPES = /* @__PURE__ */ new Set(["image/gif", "image/jpeg", "image/png", "image/webp"]);
var BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
function str(value) {
  return typeof value === "string" && value ? value : void 0;
}
function isObj(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function obj(value) {
  return isObj(value) ? { ...value } : {};
}
function contentText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      if (typeof item === "string") parts.push(item);
      else if (isObj(item) && typeof item.text === "string") parts.push(item.text);
    }
    return parts.filter((p) => p).join("\n");
  }
  return "";
}
function validBase64(value) {
  return !!value && value.length % 4 === 0 && BASE64_RE.test(value);
}
function validRemoteImageUrl(value) {
  return value.startsWith("https://") || value.startsWith("http://");
}
function imageUrlFromClaudeSource(value) {
  if (!isObj(value)) return void 0;
  const sourceType = str(value.type);
  if (sourceType === "base64") {
    const mediaType = str(value.media_type);
    const data = str(value.data);
    if (mediaType && PORTABLE_IMAGE_MEDIA_TYPES.has(mediaType) && validBase64(data)) {
      return `data:${mediaType};base64,${data}`;
    }
  }
  if (sourceType === "url") {
    const url = str(value.url);
    return url && validRemoteImageUrl(url) ? url : void 0;
  }
  return void 0;
}
function claudeSourceFromImageUrl(value) {
  const imageUrl = str(value);
  if (!imageUrl) return void 0;
  if (imageUrl.startsWith("data:")) {
    const comma = imageUrl.indexOf(",");
    if (comma > 0) {
      const header = imageUrl.slice(0, comma);
      const data = imageUrl.slice(comma + 1);
      if (header.startsWith("data:") && header.endsWith(";base64") && data) {
        const mediaType = header.slice("data:".length, -";base64".length);
        if (PORTABLE_IMAGE_MEDIA_TYPES.has(mediaType) && validBase64(data)) {
          return { type: "base64", media_type: mediaType, data };
        }
      }
    }
    return void 0;
  }
  return validRemoteImageUrl(imageUrl) ? { type: "url", url: imageUrl } : void 0;
}
function validRfc3339(value) {
  const ts = str(value);
  if (!ts || !ts.includes("T")) return void 0;
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(ts)) return void 0;
  return Number.isNaN(Date.parse(ts)) ? void 0 : ts;
}
function utcNow() {
  return (/* @__PURE__ */ new Date()).toISOString();
}

// src/jsonl.ts
import { createHash, randomBytes } from "node:crypto";
import fs2 from "node:fs";
import path2 from "node:path";
import zlib2 from "node:zlib";

// src/model.ts
var MigrateError = class extends Error {
};

// src/jsonl.ts
var MAX_RECORD_BYTES = 64 * 1024 * 1024;
var MAX_TOTAL_BYTES = 256 * 1024 * 1024;
var MAX_RECORDS = 1e5;
function iterJsonl(file) {
  let stat;
  try {
    stat = fs2.statSync(file);
  } catch (e) {
    throw new MigrateError(`cannot open session file ${file}: ${e.message}`);
  }
  if (stat.size > MAX_TOTAL_BYTES) {
    throw new MigrateError(`session file exceeds the ${MAX_TOTAL_BYTES}-byte total safety limit`);
  }
  let text;
  try {
    const raw = fs2.readFileSync(file);
    const isZstd = raw.length >= 4 && raw[0] === 40 && raw[1] === 181 && raw[2] === 47 && raw[3] === 253;
    if (isZstd && typeof zlib2.zstdDecompressSync !== "function") {
      throw new MigrateError(
        `compressed session file ${file} needs Node.js >= 22.15 (zstd support); please upgrade Node`
      );
    }
    text = (isZstd ? zlib2.zstdDecompressSync(raw) : raw).toString("utf8");
  } catch (e) {
    throw new MigrateError(`cannot open session file ${file}: ${e.message}`);
  }
  const records = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const lineNumber = i + 1;
    const raw = lines[i];
    const stripped = raw.trim();
    if (!stripped) continue;
    if (Buffer.byteLength(raw, "utf8") > MAX_RECORD_BYTES) {
      throw new MigrateError(
        `session record at line ${lineNumber} exceeds the ${MAX_RECORD_BYTES}-byte safety limit`
      );
    }
    let value;
    try {
      value = JSON.parse(stripped);
    } catch {
      throw new MigrateError(`invalid JSON session record at line ${lineNumber}`);
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new MigrateError(`session record at line ${lineNumber} is not a JSON object`);
    }
    if (records.length >= MAX_RECORDS) {
      throw new MigrateError(`session file exceeds the ${MAX_RECORDS}-record safety limit`);
    }
    records.push({ index: records.length, lineNumber, value });
  }
  return records;
}
function fileSha256(file) {
  const hash = createHash("sha256");
  hash.update(fs2.readFileSync(file));
  return hash.digest("hex");
}
function encodeJsonl(records) {
  return records.map((r) => JSON.stringify(r)).join("\n") + (records.length ? "\n" : "");
}
function mkdirPrivate(dir) {
  fs2.mkdirSync(dir, { recursive: true, mode: 448 });
}
function writeAtomicNoOverwrite(target, data) {
  const dest = path2.resolve(target);
  if (fs2.existsSync(dest)) {
    throw new MigrateError(`refusing to overwrite existing target: ${dest}`);
  }
  mkdirPrivate(path2.dirname(dest));
  const tmp = path2.join(
    path2.dirname(dest),
    `.${path2.basename(dest)}.${randomBytes(6).toString("hex")}.tmp`
  );
  const fd = fs2.openSync(tmp, "wx", 384);
  try {
    fs2.writeFileSync(fd, data);
    fs2.fsyncSync(fd);
  } finally {
    fs2.closeSync(fd);
  }
  try {
    fs2.linkSync(tmp, dest);
  } catch (e) {
    fs2.rmSync(tmp, { force: true });
    if (e.code === "EEXIST") {
      throw new MigrateError(`refusing to overwrite existing target: ${dest}`);
    }
    throw new MigrateError(`cannot write target session ${dest}: ${e.message}`);
  }
  fs2.rmSync(tmp, { force: true });
  try {
    const dfd = fs2.openSync(path2.dirname(dest), "r");
    try {
      fs2.fsyncSync(dfd);
    } finally {
      fs2.closeSync(dfd);
    }
  } catch {
  }
}

// src/claude.ts
var PINNED_CLAUDE_VERSION = "2.1.209";
var TITLE_TYPES = { "custom-title": "customTitle", "ai-title": "aiTitle" };
function bump(d, key, n = 1) {
  d[key] = (d[key] ?? 0) + n;
}
function provenance(record, blockIndex) {
  const p = { recordIndex: record.index };
  const recordType = str(record.value.type);
  if (recordType) p.recordType = recordType;
  const sourceId = str(record.value.uuid);
  if (sourceId) p.sourceId = sourceId;
  if (blockIndex !== void 0) p.blockIndex = blockIndex;
  return p;
}
function opaqueEvent(record, reason) {
  const e = { kind: "opaque", provenance: provenance(record), payload: { reason } };
  const ts = str(record.value.timestamp);
  if (ts) e.timestamp = ts;
  return e;
}
function parse(file) {
  const records = iterJsonl(file);
  const selectedRecords = activeConversationRecords(records);
  const selected = new Set(selectedRecords.map((r) => r.index));
  const selectedSessionIds = /* @__PURE__ */ new Set();
  for (const record of selectedRecords) {
    const sid = str(record.value.sessionId);
    if (sid) selectedSessionIds.add(sid);
  }
  if (selectedSessionIds.size > 1) {
    throw new MigrateError("Claude active graph contains mixed sessionId values");
  }
  const selectedCompactionSummaries = /* @__PURE__ */ new Set();
  for (const record of selectedRecords) {
    if (record.value.isCompactSummary === true) {
      const p = str(record.value.parentUuid);
      if (p) selectedCompactionSummaries.add(p);
    }
  }
  const selectedBoundaries = /* @__PURE__ */ new Map();
  for (const record of selectedRecords) {
    if (record.value.type === "system" && record.value.subtype === "compact_boundary" && str(record.value.uuid)) {
      selectedBoundaries.set(str(record.value.uuid), record.value);
    }
  }
  const events = [];
  let sessionId;
  let cwd;
  let startedAt;
  let cliVersion;
  let model;
  let customTitle;
  let aiTitle;
  for (const record of records) {
    const value = record.value;
    const recordType = str(value.type);
    sessionId = sessionId || str(value.sessionId);
    cwd = cwd || str(value.cwd);
    startedAt = startedAt || str(value.timestamp);
    cliVersion = cliVersion || str(value.version);
    const titleField = recordType ? TITLE_TYPES[recordType] : void 0;
    if (titleField) {
      const title = str(value[titleField]);
      if (title && recordType === "custom-title") customTitle = title;
      else if (title) aiTitle = title;
    }
  }
  for (const record of selectedRecords) {
    const value = record.value;
    const recordType = str(value.type);
    if (recordType === "system" && value.subtype === "compact_boundary") {
      if (selectedCompactionSummaries.has(str(value.uuid) ?? "")) continue;
      const ev = {
        kind: "compaction",
        provenance: provenance(record),
        payload: { source_subtype: "compact_boundary" }
      };
      const ts = str(value.timestamp);
      if (ts) ev.timestamp = ts;
      events.push(ev);
      continue;
    }
    if (recordType !== "user" && recordType !== "assistant") {
      if (recordType !== "last-prompt" && recordType !== "queue-operation") {
        events.push(opaqueEvent(record, "active_graph_metadata_record"));
      }
      continue;
    }
    const message = obj(value.message);
    if (value.isCompactSummary === true) {
      const boundary = selectedBoundaries.get(str(value.parentUuid) ?? "");
      const ev = {
        kind: "compaction",
        role: "system",
        provenance: provenance(record),
        payload: {
          source_subtype: "compact_summary",
          has_boundary_metadata: !!(boundary && isObj(boundary.compactMetadata))
        }
      };
      const text = contentText(message.content);
      if (text) ev.text = text;
      const ts = str(value.timestamp);
      if (ts) ev.timestamp = ts;
      events.push(ev);
      continue;
    }
    if (value.isMeta === true) {
      events.push(opaqueEvent(record, "active_graph_metadata_record"));
      continue;
    }
    const roleName = str(message.role) || recordType;
    let role;
    if (roleName === "assistant") role = "assistant";
    else if (roleName === "user") role = "user";
    else {
      events.push(opaqueEvent(record, "privileged_or_unknown_message_role"));
      continue;
    }
    if (role === "assistant") model = model || str(message.model);
    events.push(...eventsFromContent(record, role, message.content, str(message.id)));
    if (value.toolUseResult !== void 0 && value.toolUseResult !== null) {
      events.push(opaqueEvent(record, "top_level_tool_result_metadata"));
    } else if (value.sourceToolAssistantUUID) {
      events.push(opaqueEvent(record, "top_level_tool_result_metadata"));
    }
  }
  for (const record of records) {
    if (selected.has(record.index)) continue;
    const value = record.value;
    const recordType = str(value.type);
    if ((recordType === "user" || recordType === "assistant") && isObj(value.message)) {
      events.push(opaqueEvent(record, "inactive_or_metadata_conversation_record"));
    } else if (!(recordType && recordType in TITLE_TYPES) && recordType !== "last-prompt" && recordType !== "queue-operation") {
      events.push(opaqueEvent(record, "non_conversation_record"));
    }
  }
  return {
    sourceFormat: "claude",
    sourcePath: path3.resolve(file),
    sourceSha256: fileSha256(file),
    sessionId,
    cwd: cwd ? path3.resolve(cwd) : void 0,
    startedAt,
    cliVersion,
    model,
    title: customTitle || aiTitle,
    events,
    rawRecordCount: records.length,
    modelProvider: "anthropic"
  };
}
function serialize(session, opts) {
  const { sessionId, cwd } = opts;
  const cliVersion = opts.cliVersion ?? PINNED_CLAUDE_VERSION;
  const fallbackTimestamp = validRfc3339(opts.timestamp) ?? validRfc3339(session.startedAt) ?? utcNow();
  const targetModel = opts.model || session.model || "unknown";
  const emitted = [];
  const dropped = {};
  let parentUuid = null;
  let pendingRole = null;
  let pendingBlocks = [];
  let pendingTimestamp = null;
  let pendingSourceRecord = null;
  const generatedToolIds = [];
  const seenToolCallIds = /* @__PURE__ */ new Set();
  const seenToolResultIds = /* @__PURE__ */ new Set();
  const flush = () => {
    if (pendingRole === null || pendingBlocks.length === 0) {
      pendingRole = null;
      pendingBlocks = [];
      pendingTimestamp = null;
      pendingSourceRecord = null;
      return;
    }
    const recordUuid = randomUUID();
    const recordTimestamp = pendingTimestamp ?? fallbackTimestamp;
    const common = {
      parentUuid,
      isSidechain: false,
      userType: "external",
      cwd,
      sessionId,
      version: cliVersion,
      gitBranch: "",
      uuid: recordUuid,
      timestamp: recordTimestamp
    };
    if (pendingRole === "user") {
      const content = pendingBlocks.length === 1 && pendingBlocks[0].type === "text" ? String(pendingBlocks[0].text ?? "") : pendingBlocks;
      Object.assign(common, {
        type: "user",
        message: { role: "user", content }
      });
    } else {
      Object.assign(common, {
        type: "assistant",
        message: {
          id: `msg_agentbridge_${randomUUID().replaceAll("-", "")}`,
          type: "message",
          role: "assistant",
          model: targetModel,
          content: pendingBlocks,
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: {
            input_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0
          }
        },
        requestId: `req_agentbridge_${randomUUID().replaceAll("-", "")}`
      });
    }
    emitted.push(common);
    parentUuid = recordUuid;
    pendingRole = null;
    pendingBlocks = [];
    pendingTimestamp = null;
    pendingSourceRecord = null;
  };
  for (const event of session.events) {
    let targetRole = null;
    let block = null;
    if (event.kind === "message" && event.text && (event.role === "user" || event.role === "assistant")) {
      if (event.payload.ui_only_projection === true) bump(dropped, "message:ui_only_projection");
      targetRole = event.role;
      block = { type: "text", text: event.text };
    } else if (event.kind === "tool_call") {
      targetRole = "assistant";
      let toolCallId = event.toolCallId;
      if (!toolCallId) {
        toolCallId = `toolu_agentbridge_${randomUUID().replaceAll("-", "")}`;
        generatedToolIds.push(toolCallId);
        bump(dropped, "tool_call:missing_id");
      }
      let toolName = event.toolName;
      if (!toolName) {
        toolName = "unknown_tool";
        bump(dropped, "tool_call:missing_name");
      }
      let toolInput = event.payload.input ?? {};
      if (!isObj(toolInput)) {
        toolInput = { input: toolInput };
        bump(dropped, "tool_call:non_object_input");
      }
      if (event.payload.namespace) bump(dropped, "tool_call:namespace");
      if (seenToolCallIds.has(toolCallId)) bump(dropped, "tool_call:duplicate_id");
      seenToolCallIds.add(toolCallId);
      block = { type: "tool_use", id: toolCallId, name: toolName, input: toolInput };
    } else if (event.kind === "tool_result") {
      targetRole = "user";
      const sourceToolCallId = event.toolCallId;
      let toolCallId = sourceToolCallId;
      if (!toolCallId) {
        toolCallId = generatedToolIds.shift() ?? `toolu_missing_${randomUUID().replaceAll("-", "")}`;
        bump(dropped, "tool_result:missing_id");
      } else if (!seenToolCallIds.has(toolCallId)) {
        bump(dropped, "tool_result:orphan_id");
      }
      if (sourceToolCallId && seenToolResultIds.has(sourceToolCallId)) {
        bump(dropped, "tool_result:duplicate_id");
      }
      if (sourceToolCallId) seenToolResultIds.add(sourceToolCallId);
      const [resultContent, omitted] = claudeToolResultContent(event);
      for (const [k, v] of Object.entries(omitted)) bump(dropped, k, v);
      block = {
        type: "tool_result",
        tool_use_id: toolCallId,
        content: resultContent,
        is_error: Boolean(event.payload.is_error ?? false)
      };
    } else if (event.kind === "context" && event.payload.block_type === "image" && event.role === "user") {
      targetRole = "user";
      const source = claudeSourceFromImageUrl(event.payload.image_url);
      if (source) block = { type: "image", source };
      else bump(dropped, "context:image");
    } else {
      bump(dropped, omissionKey(event));
    }
    if (block === null || targetRole === null) continue;
    if (pendingRole !== null && (pendingRole !== targetRole || pendingSourceRecord !== event.provenance.recordIndex)) {
      flush();
    }
    pendingRole = targetRole;
    pendingSourceRecord = event.provenance.recordIndex;
    const eventTimestamp = validRfc3339(event.timestamp);
    if (event.timestamp && !eventTimestamp) bump(dropped, "timestamp:invalid");
    pendingTimestamp = pendingTimestamp || eventTimestamp || null;
    pendingBlocks.push(block);
  }
  flush();
  if (session.title) {
    emitted.push({ type: "custom-title", customTitle: session.title, sessionId });
  }
  return { bytes: encodeJsonl(emitted), dropped: sortRecord(dropped) };
}
function projectDirectoryName(cwd) {
  let resolved;
  try {
    resolved = path3.resolve(cwd);
  } catch {
    resolved = cwd;
  }
  return resolved.replace(/[^A-Za-z0-9]/g, "-") || "-";
}
function activeConversationRecords(records) {
  const candidates = records.filter(
    (r) => (r.value.type === "user" || r.value.type === "assistant") && isObj(r.value.message) && r.value.isMeta !== true && r.value.isSidechain !== true
  );
  if (candidates.length === 0) {
    const hasSidechain = records.some(
      (r) => (r.value.type === "user" || r.value.type === "assistant") && isObj(r.value.message) && r.value.isSidechain === true
    );
    if (hasSidechain) {
      throw new MigrateError(
        "Claude sidechain/subagent transcripts cannot be converted directly; transfer the parent session"
      );
    }
    return [];
  }
  const byUuid = /* @__PURE__ */ new Map();
  for (const record of records) {
    const recordUuid = str(record.value.uuid);
    if (!recordUuid) continue;
    if (byUuid.has(recordUuid)) {
      throw new MigrateError("Claude transcript contains a duplicate record UUID");
    }
    byUuid.set(recordUuid, record);
  }
  let recordedLeaf;
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r.value.type === "last-prompt" && str(r.value.leafUuid)) {
      recordedLeaf = str(r.value.leafUuid);
      break;
    }
  }
  if (recordedLeaf && !byUuid.has(recordedLeaf)) {
    throw new MigrateError("Claude last-prompt references a missing leaf UUID");
  }
  const leafUuid = recordedLeaf || str(candidates[candidates.length - 1].value.uuid);
  if (!leafUuid || !byUuid.has(leafUuid)) return candidates;
  const leafToRoot = [];
  const seen = /* @__PURE__ */ new Set();
  let cursor = leafUuid;
  while (cursor) {
    if (seen.has(cursor)) {
      throw new MigrateError("Claude active graph contains an ancestry cycle");
    }
    seen.add(cursor);
    const record = byUuid.get(cursor);
    if (!record) {
      throw new MigrateError("Claude active graph references a missing parent UUID");
    }
    leafToRoot.push(record);
    const parentUuid = str(record.value.parentUuid);
    if (parentUuid) {
      cursor = parentUuid;
      continue;
    }
    const logicalParent = record.value.type === "system" && record.value.subtype === "compact_boundary" ? str(record.value.logicalParentUuid) : void 0;
    if (logicalParent && seen.has(logicalParent)) {
      if (validPreservedCompactionBackEdge(record, logicalParent, seen, byUuid)) break;
      throw new MigrateError("Claude active graph contains an ancestry cycle");
    }
    cursor = logicalParent;
  }
  return leafToRoot.reverse();
}
function validPreservedCompactionBackEdge(boundary, logicalParent, seen, byUuid) {
  const metadata = boundary.value.compactMetadata;
  if (!isObj(metadata)) return false;
  const segment = metadata.preservedSegment;
  const messages = metadata.preservedMessages;
  if (!isObj(segment) || !isObj(messages)) return false;
  const anchor = str(segment.anchorUuid);
  const head = str(segment.headUuid);
  const tail = str(segment.tailUuid);
  const boundaryUuid = str(boundary.value.uuid);
  if (!anchor || !head || !tail || !boundaryUuid || logicalParent !== tail) return false;
  const anchorRecord = byUuid.get(anchor);
  if (!anchorRecord || anchorRecord.value.isCompactSummary !== true || str(anchorRecord.value.parentUuid) !== boundaryUuid) {
    return false;
  }
  const declared = messages.allUuids ?? messages.uuids;
  if (!Array.isArray(declared) || declared.length === 0) return false;
  const declaredIds = new Set(declared.filter((v) => typeof v === "string"));
  if (!declaredIds.has(head) || !declaredIds.has(tail)) return false;
  for (const id of declaredIds) if (!seen.has(id)) return false;
  let cursor = tail;
  const preservedPath = /* @__PURE__ */ new Set();
  while (cursor && cursor !== anchor) {
    if (preservedPath.has(cursor) || !seen.has(cursor)) return false;
    preservedPath.add(cursor);
    const record = byUuid.get(cursor);
    if (!record) return false;
    cursor = str(record.value.parentUuid);
  }
  return cursor === anchor && preservedPath.has(head);
}
function eventsFromContent(record, role, content, messageId) {
  const timestamp = str(record.value.timestamp);
  const result = [];
  if (typeof content === "string") {
    if (content) {
      const ev = { kind: "message", role, text: content, provenance: provenance(record), payload: {} };
      if (timestamp) ev.timestamp = timestamp;
      result.push(ev);
    }
    return result;
  }
  if (!Array.isArray(content)) {
    return [opaqueEvent(record, "unsupported_message_content")];
  }
  for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
    const block = content[blockIndex];
    const prov = provenance(record, blockIndex);
    if (!isObj(block)) {
      result.push({ kind: "opaque", provenance: prov, payload: {} });
      continue;
    }
    const blockType = str(block.type);
    if (blockType === "text") {
      const text = str(block.text);
      if (text) {
        const ev = { kind: "message", role, text, provenance: prov, payload: {} };
        if (timestamp) ev.timestamp = timestamp;
        result.push(ev);
      }
    } else if (blockType === "tool_use") {
      const ev = {
        kind: "tool_call",
        role: "assistant",
        payload: { input: block.input ?? {}, ...messageId ? { message_id: messageId } : {} },
        provenance: prov
      };
      if (timestamp) ev.timestamp = timestamp;
      const name = str(block.name);
      if (name) ev.toolName = name;
      const id = str(block.id);
      if (id) ev.toolCallId = id;
      result.push(ev);
    } else if (blockType === "tool_result") {
      const normalizedContent = portableToolResultContent(block.content);
      const ev = {
        kind: "tool_result",
        role: "tool",
        payload: { is_error: block.is_error === true, content_blocks: normalizedContent },
        provenance: prov
      };
      if (timestamp) ev.timestamp = timestamp;
      ev.text = contentText(block.content);
      const id = str(block.tool_use_id);
      if (id) ev.toolCallId = id;
      result.push(ev);
    } else if (blockType === "thinking" || blockType === "redacted_thinking") {
      const ev = {
        kind: "thinking",
        role: "assistant",
        payload: { source_block_type: blockType },
        provenance: prov
      };
      if (timestamp) ev.timestamp = timestamp;
      result.push(ev);
    } else if (blockType === "image" || blockType === "document") {
      const payload = { block_type: blockType };
      if (blockType === "image") {
        const imageUrl = imageUrlFromClaudeSource(block.source);
        if (imageUrl) payload.image_url = imageUrl;
      }
      const ev = { kind: "context", role, payload, provenance: prov };
      if (timestamp) ev.timestamp = timestamp;
      result.push(ev);
    } else {
      const ev = {
        kind: "opaque",
        role,
        payload: { source_block_type: blockType || "<missing>" },
        provenance: prov
      };
      if (timestamp) ev.timestamp = timestamp;
      result.push(ev);
    }
  }
  return result;
}
function portableToolResultContent(value) {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (!Array.isArray(value)) return [{ type: "opaque" }];
  const result = [];
  for (const block of value) {
    if (typeof block === "string") {
      result.push({ type: "text", text: block });
    } else if (isObj(block) && block.type === "text") {
      const text = str(block.text);
      if (text) result.push({ type: "text", text });
    } else if (isObj(block) && block.type === "image") {
      const imageUrl = imageUrlFromClaudeSource(block.source);
      result.push(imageUrl ? { type: "image", image_url: imageUrl } : { type: "opaque" });
    } else if (isObj(block) && block.type === "tool_reference") {
      const toolName = str(block.tool_name);
      result.push(toolName ? { type: "tool_reference", tool_name: toolName } : { type: "opaque" });
    } else {
      result.push({ type: "opaque" });
    }
  }
  return result;
}
function claudeToolResultContent(event) {
  const blocks = event.payload.content_blocks;
  if (!Array.isArray(blocks)) return [event.text ?? "", {}];
  const result = [];
  const omitted = {};
  for (const portable of blocks) {
    if (!isObj(portable)) {
      bump(omitted, "tool_result:block");
      continue;
    }
    const blockType = portable.type;
    if (blockType === "text" && typeof portable.text === "string") {
      result.push({ type: "text", text: portable.text });
    } else if (blockType === "image") {
      const source = claudeSourceFromImageUrl(portable.image_url);
      if (source) result.push({ type: "image", source });
      else bump(omitted, "tool_result:image");
    } else if (blockType === "tool_reference" && typeof portable.tool_name === "string") {
      result.push({ type: "tool_reference", tool_name: portable.tool_name });
    } else {
      bump(omitted, `tool_result:${blockType || "block"}`);
    }
  }
  if (result.length === 0) return [event.text ?? "", omitted];
  if (result.length === 1 && result[0].type === "text") return [String(result[0].text), omitted];
  return [result, omitted];
}
function omissionKey(event) {
  if (event.kind === "message" && event.role === "system") return "message:privileged_role";
  if (event.kind === "context") {
    if (event.role === "system" && event.payload.block_type === "image") {
      return "context:privileged_image";
    }
    if (event.payload.source_record_type) return `context:${event.payload.source_record_type}`;
    return `context:${event.payload.block_type ?? "unknown"}`;
  }
  if (event.kind === "compaction" && event.payload.replacement_history_expanded) {
    return "compaction:replacement_history_expanded";
  }
  if (event.kind === "opaque") {
    for (const key of [
      "reason",
      "source_record_type",
      "source_event_type",
      "source_block_type",
      "source_item_type"
    ]) {
      if (event.payload[key]) return `opaque:${event.payload[key]}`;
    }
    return "opaque:unknown";
  }
  return event.kind;
}
function sortRecord(d) {
  return Object.fromEntries(Object.entries(d).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

// src/codex.ts
import { randomUUID as randomUUID2 } from "node:crypto";
import path4 from "node:path";
var PINNED_CODEX_VERSION = "0.178.0-alpha.5";
var SUPPORTED_HISTORY_MODES = /* @__PURE__ */ new Set(["legacy", "paginated"]);
function bump2(d, key, n = 1) {
  d[key] = (d[key] ?? 0) + n;
}
function parse2(file) {
  const records = iterJsonl(file);
  const historyMode = detectHistoryMode(records);
  if (historyMode === "paginated") validatePaginatedRoot(records);
  const events = [];
  const fallbackEvents = [];
  const contextCompactedEvents = [];
  let sessionId;
  let cwd;
  let startedAt;
  let cliVersion;
  let model;
  let modelProvider;
  let responseMessageCount = 0;
  const responseMessages = /* @__PURE__ */ new Map();
  let title;
  for (const record of records) {
    const value = record.value;
    const recordType = str(value.type);
    const timestamp = str(value.timestamp);
    const payload = obj(value.payload);
    const prov = { recordIndex: record.index };
    if (recordType) prov.recordType = recordType;
    if (recordType === "session_meta") {
      sessionId = sessionId || str(payload.id) || str(payload.session_id);
      const cwdValue = str(payload.cwd);
      cwd = cwd || (cwdValue ?? void 0);
      startedAt = startedAt || str(payload.timestamp) || timestamp;
      cliVersion = cliVersion || str(payload.cli_version);
      modelProvider = modelProvider || str(payload.model_provider);
      continue;
    }
    if (recordType === "response_item") {
      let parsed;
      const itemType = str(payload.type);
      if (historyMode === "paginated" && (itemType === "message" || itemType === "agent_message")) {
        parsed = [
          {
            kind: "opaque",
            payload: {
              source_item_type: itemType || "<missing>",
              reason: "paginated_provider_message"
            },
            provenance: prov,
            ...timestamp ? { timestamp } : {}
          }
        ];
      } else {
        parsed = responseItemEvents(payload, timestamp, prov);
      }
      events.push(...parsed);
      for (const event of parsed) {
        if (event.kind === "message" && (event.role === "user" || event.role === "assistant")) {
          responseMessageCount += 1;
          if (event.text) {
            const key = messageFingerprint(event.role, event.text);
            responseMessages.set(key, (responseMessages.get(key) ?? 0) + 1);
          }
        }
      }
    } else if (recordType === "event_msg") {
      const eventType = str(payload.type);
      if (eventType === "item_completed" && historyMode === "paginated") {
        events.push(...paginatedCompletedItemEvents(payload, timestamp, prov));
      } else if (eventType === "user_message" && historyMode === "legacy") {
        const text = str(payload.message);
        fallbackEvents.push({
          kind: "message",
          role: "user",
          ...text ? { text } : {},
          ...timestamp ? { timestamp } : {},
          payload: {},
          provenance: prov
        });
      } else if (eventType === "agent_message" && historyMode === "legacy") {
        const text = str(payload.message);
        fallbackEvents.push({
          kind: "message",
          role: "assistant",
          ...text ? { text } : {},
          ...timestamp ? { timestamp } : {},
          payload: {},
          provenance: prov
        });
      } else if (eventType === "task_started") {
        model = model || str(payload.model);
      } else if (eventType === "thread_name_updated") {
        title = str(payload.thread_name) || str(payload.name) || title;
      } else if (eventType === "context_compacted") {
        contextCompactedEvents.push({
          kind: "opaque",
          payload: { source_event_type: eventType },
          provenance: prov,
          ...timestamp ? { timestamp } : {}
        });
      } else if (eventType !== "user_message" && eventType !== "agent_message") {
        events.push({
          kind: "opaque",
          payload: { source_event_type: eventType || "<missing>" },
          provenance: prov,
          ...timestamp ? { timestamp } : {}
        });
      }
    } else if (recordType === "compacted") {
      const replacementHistory = payload.replacement_history;
      if (replacementHistory !== void 0 && replacementHistory !== null && !Array.isArray(replacementHistory)) {
        throw new MigrateError("Codex replacement_history must be an array");
      }
      const text = str(payload.message);
      events.push({
        kind: "compaction",
        role: "system",
        ...text ? { text } : {},
        ...timestamp ? { timestamp } : {},
        payload: replacementHistory !== void 0 && replacementHistory !== null ? { replacement_history_expanded: true } : {},
        provenance: prov
      });
    } else if (recordType === "turn_context") {
      model = model || str(payload.model);
      events.push({
        kind: "context",
        role: "system",
        ...timestamp ? { timestamp } : {},
        payload: { source_record_type: "turn_context" },
        provenance: prov
      });
    } else if (recordType === "world_state" || recordType === "security_risk_score") {
      events.push({
        kind: "opaque",
        ...timestamp ? { timestamp } : {},
        payload: { source_record_type: recordType },
        provenance: prov
      });
    } else {
      events.push({
        kind: "opaque",
        ...timestamp ? { timestamp } : {},
        payload: { source_record_type: recordType || "<missing>" },
        provenance: prov
      });
    }
  }
  if (historyMode === "paginated") {
    events.sort((a, b) => a.provenance.recordIndex - b.provenance.recordIndex);
  } else if (responseMessageCount === 0) {
    events.push(...fallbackEvents.filter((e) => e.text));
    events.sort((a, b) => a.provenance.recordIndex - b.provenance.recordIndex);
  } else {
    for (const event of fallbackEvents) {
      const key = messageFingerprint(event.role, event.text ?? "");
      const count = responseMessages.get(key) ?? 0;
      if (event.text && count > 0) {
        responseMessages.set(key, count - 1);
        continue;
      }
      events.push({
        kind: "message",
        role: event.role,
        ...event.text ? { text: event.text } : {},
        ...event.timestamp ? { timestamp: event.timestamp } : {},
        payload: { ui_only_projection: true },
        provenance: event.provenance
      });
    }
    events.sort((a, b) => a.provenance.recordIndex - b.provenance.recordIndex);
  }
  const compactionCount = events.filter((e) => e.kind === "compaction").length;
  events.push(...contextCompactedEvents.slice(compactionCount));
  events.sort((a, b) => a.provenance.recordIndex - b.provenance.recordIndex);
  return {
    sourceFormat: "codex",
    sourcePath: path4.resolve(file),
    sourceSha256: fileSha256(file),
    sessionId,
    cwd,
    startedAt,
    cliVersion,
    model,
    title,
    events,
    rawRecordCount: records.length,
    modelProvider
  };
}
function detectHistoryMode(records) {
  let selectedMode = "legacy";
  let metadataSeen = false;
  for (const record of records) {
    if (str(record.value.type) !== "session_meta") continue;
    const payload = obj(record.value.payload);
    const historyMode = str(payload.history_mode) || "legacy";
    if (!SUPPORTED_HISTORY_MODES.has(historyMode)) {
      throw new MigrateError(
        `Codex history mode ${JSON.stringify(historyMode)} is not supported; expected one of legacy, paginated`
      );
    }
    if (payload.history_base !== void 0 && payload.history_base !== null) {
      throw new MigrateError("Codex history_base lineage is not supported");
    }
    if (payload.subagent_history_start_ordinal !== void 0 && payload.subagent_history_start_ordinal !== null) {
      throw new MigrateError("Codex paginated subagent history projection is not supported");
    }
    if (metadataSeen && historyMode !== selectedMode) {
      throw new MigrateError("Codex session metadata has conflicting history modes");
    }
    selectedMode = historyMode;
    metadataSeen = true;
  }
  if (selectedMode === "paginated" && (records.length === 0 || str(records[0].value.type) !== "session_meta")) {
    throw new MigrateError("Codex paginated history must start with session metadata");
  }
  return selectedMode;
}
function validatePaginatedRoot(records) {
  for (let expected = 0; expected < records.length; expected++) {
    const ordinal = records[expected].value.ordinal;
    if (typeof ordinal !== "number" || !Number.isInteger(ordinal)) {
      throw new MigrateError(
        `Codex paginated record ${records[expected].index} is missing an integer ordinal`
      );
    }
    if (ordinal !== expected) {
      throw new MigrateError(
        `Codex paginated ordinals must be contiguous from zero; record ${records[expected].index} has ordinal ${ordinal}, expected ${expected}`
      );
    }
  }
}
function paginatedCompletedItemEvents(payload, timestamp, prov) {
  const item = obj(payload.item);
  const itemType = str(item.type);
  if (itemType === "UserMessage") return paginatedUserMessageEvents(item, timestamp, prov);
  if (itemType === "AgentMessage") {
    const content = item.content;
    if (!Array.isArray(content)) {
      return [opaqueCompletedItem(itemType, timestamp, prov, "invalid_content")];
    }
    const result = [];
    content.forEach((block, blockIndex) => {
      const blockProv = { ...prov, blockIndex };
      if (!isObj(block)) {
        result.push(opaqueCompletedItem(itemType, timestamp, blockProv, "invalid_block"));
        return;
      }
      const blockType = str(block.type);
      const textValue = str(block.text);
      if ((blockType === "Text" || blockType === "text") && textValue) {
        result.push({
          kind: "message",
          role: "assistant",
          text: textValue,
          ...timestamp ? { timestamp } : {},
          payload: {},
          provenance: blockProv
        });
      } else {
        result.push(
          opaqueCompletedItem(
            itemType,
            timestamp,
            blockProv,
            `unsupported_block:${blockType || "<missing>"}`
          )
        );
      }
    });
    return result;
  }
  return [opaqueCompletedItem(itemType, timestamp, prov)];
}
function paginatedUserMessageEvents(item, timestamp, prov) {
  const content = item.content;
  if (!Array.isArray(content)) {
    return [opaqueCompletedItem("UserMessage", timestamp, prov, "invalid_content")];
  }
  const result = [];
  content.forEach((block, blockIndex) => {
    const blockProv = { ...prov, blockIndex };
    if (!isObj(block)) {
      result.push(opaqueCompletedItem("UserMessage", timestamp, blockProv, "invalid_block"));
      return;
    }
    const blockType = str(block.type);
    if (blockType === "text") {
      const textValue = str(block.text);
      if (textValue) {
        result.push({
          kind: "message",
          role: "user",
          text: textValue,
          ...timestamp ? { timestamp } : {},
          payload: {},
          provenance: blockProv
        });
      }
    } else if (blockType === "image") {
      result.push({
        kind: "context",
        role: "user",
        ...timestamp ? { timestamp } : {},
        payload: { block_type: "image", image_url: str(block.image_url) },
        provenance: blockProv
      });
    } else if (blockType === "audio") {
      result.push({
        kind: "context",
        role: "user",
        ...timestamp ? { timestamp } : {},
        payload: { block_type: "audio", audio_url: str(block.audio_url) },
        provenance: blockProv
      });
    } else {
      result.push(
        opaqueCompletedItem(
          "UserMessage",
          timestamp,
          blockProv,
          `unsupported_block:${blockType || "<missing>"}`
        )
      );
    }
  });
  return result;
}
function opaqueCompletedItem(itemType, timestamp, prov, reason) {
  const payload = {
    source_event_type: "item_completed",
    source_item_type: itemType || "<missing>"
  };
  if (reason) payload.reason = reason;
  return {
    kind: "opaque",
    ...timestamp ? { timestamp } : {},
    payload,
    provenance: prov
  };
}
function serializePaginated(session, opts) {
  const { sessionId, cwd } = opts;
  const cliVersion = opts.cliVersion ?? PINNED_CODEX_VERSION;
  const modelProvider = opts.modelProvider ?? "openai";
  const fallbackTimestamp = validRfc3339(opts.timestamp) ?? validRfc3339(session.startedAt) ?? utcNow();
  const records = [];
  const push = (timestamp, type, payload) => {
    records.push({ timestamp, ordinal: records.length, type, payload });
  };
  push(fallbackTimestamp, "session_meta", {
    session_id: sessionId,
    id: sessionId,
    timestamp: fallbackTimestamp,
    cwd,
    // The desktop app's sidebar/catalog only surfaces threads whose source it
    // recognizes as its own; "cli" sessions are hidden from it.
    originator: "Codex Desktop",
    cli_version: cliVersion,
    source: "vscode",
    thread_source: "user",
    model_provider: modelProvider,
    base_instructions: null,
    history_mode: "paginated"
  });
  const dropped = {};
  const generatedToolIds = [];
  const seenToolCallIds = /* @__PURE__ */ new Set();
  const seenToolResultIds = /* @__PURE__ */ new Set();
  let openTurn = null;
  let turnSeq = 0;
  let itemSeq = 0;
  const epochSec = (ts) => Math.floor(Date.parse(ts) / 1e3);
  const epochMs = (ts) => Date.parse(ts);
  const ensureTurn = (ts) => {
    if (openTurn === null) {
      turnSeq += 1;
      openTurn = `turn-${turnSeq}`;
      push(ts, "event_msg", {
        type: "task_started",
        turn_id: openTurn,
        started_at: epochSec(ts),
        model_context_window: null,
        collaboration_mode_kind: "default"
      });
    }
    return openTurn;
  };
  const closeTurn = (ts) => {
    if (openTurn !== null) {
      push(ts, "event_msg", {
        type: "task_complete",
        turn_id: openTurn,
        last_agent_message: null,
        completed_at: epochSec(ts)
      });
      openTurn = null;
    }
  };
  let lastTs = fallbackTimestamp;
  for (const event of session.events) {
    const eventTimestamp = validRfc3339(event.timestamp);
    if (event.timestamp && !eventTimestamp) bump2(dropped, "timestamp:invalid");
    const ts = eventTimestamp || fallbackTimestamp;
    lastTs = ts;
    if (event.kind === "message" && event.text && (event.role === "user" || event.role === "assistant")) {
      if (event.payload.ui_only_projection === true) bump2(dropped, "message:ui_only_projection");
      if (event.role === "user") {
        closeTurn(ts);
        const turn = ensureTurn(ts);
        push(ts, "event_msg", {
          type: "item_completed",
          thread_id: sessionId,
          turn_id: turn,
          item: {
            type: "UserMessage",
            id: `item-${++itemSeq}`,
            content: [{ type: "text", text: event.text, text_elements: [] }]
          },
          completed_at_ms: epochMs(ts)
        });
        push(ts, "response_item", {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: event.text }]
        });
      } else {
        const turn = ensureTurn(ts);
        push(ts, "event_msg", {
          type: "item_completed",
          thread_id: sessionId,
          turn_id: turn,
          item: {
            type: "AgentMessage",
            id: `item-${++itemSeq}`,
            content: [{ type: "Text", text: event.text }]
          },
          completed_at_ms: epochMs(ts)
        });
        push(ts, "response_item", {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: event.text }]
        });
      }
    } else if (event.kind === "tool_call") {
      ensureTurn(ts);
      let callId = event.toolCallId;
      if (!callId) {
        callId = `call_agentbridge_${randomUUID2().replaceAll("-", "")}`;
        generatedToolIds.push(callId);
        bump2(dropped, "tool_call:missing_id");
      }
      let toolName = event.toolName;
      if (!toolName) {
        toolName = "unknown_tool";
        bump2(dropped, "tool_call:missing_name");
      }
      let args = event.payload.input ?? {};
      if (typeof args !== "string") args = JSON.stringify(args);
      if (seenToolCallIds.has(callId)) bump2(dropped, "tool_call:duplicate_id");
      seenToolCallIds.add(callId);
      push(ts, "response_item", {
        type: "function_call",
        name: toolName,
        arguments: args,
        call_id: callId
      });
      if (event.payload.namespace) bump2(dropped, "tool_call:namespace");
    } else if (event.kind === "tool_result") {
      ensureTurn(ts);
      const sourceCallId = event.toolCallId;
      let callId = sourceCallId;
      if (!callId) {
        callId = generatedToolIds.shift() ?? `call_missing_${randomUUID2().replaceAll("-", "")}`;
        bump2(dropped, "tool_result:missing_id");
      } else if (!seenToolCallIds.has(callId)) {
        bump2(dropped, "tool_result:orphan_id");
      }
      if (sourceCallId && seenToolResultIds.has(sourceCallId)) {
        bump2(dropped, "tool_result:duplicate_id");
      }
      if (sourceCallId) seenToolResultIds.add(sourceCallId);
      const [output, omitted] = codexToolResultOutput(event);
      for (const [k, v] of Object.entries(omitted)) bump2(dropped, k, v);
      push(ts, "response_item", {
        type: "function_call_output",
        call_id: callId,
        output
      });
      if (event.payload.is_error === true) bump2(dropped, "tool_result:is_error");
    } else if (event.kind === "context" && event.payload.block_type === "image" && event.role === "user") {
      const imageUrl = str(event.payload.image_url);
      if (imageUrl) {
        const turn = ensureTurn(ts);
        push(ts, "event_msg", {
          type: "item_completed",
          thread_id: sessionId,
          turn_id: turn,
          item: {
            type: "UserMessage",
            id: `item-${++itemSeq}`,
            content: [{ type: "image", image_url: imageUrl }]
          },
          completed_at_ms: epochMs(ts)
        });
        push(ts, "response_item", {
          type: "message",
          role: "user",
          content: [{ type: "input_image", image_url: imageUrl }]
        });
      } else {
        bump2(dropped, "context:image");
      }
    } else if (event.kind === "compaction") {
      bump2(dropped, "compaction:paginated_unsupported");
    } else {
      bump2(dropped, omissionKey2(event));
    }
  }
  closeTurn(lastTs);
  if (session.title) bump2(dropped, "session:title");
  return { bytes: encodeJsonl(records), dropped: sortRecord2(dropped) };
}
function rolloutRelativePath(sessionId, timestamp) {
  const date = parseDate(timestamp);
  const pad = (n) => String(n).padStart(2, "0");
  const filenameTimestamp = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}-${pad(date.getUTCMinutes())}-${pad(date.getUTCSeconds())}`;
  return path4.join(
    "sessions",
    String(date.getUTCFullYear()),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    `rollout-${filenameTimestamp}-${sessionId}.jsonl`
  );
}
function responseItemEvents(payload, timestamp, prov) {
  const itemType = str(payload.type);
  const tsProp = timestamp ? { timestamp } : {};
  if (itemType === "message") {
    const roleName = str(payload.role);
    let role;
    if (roleName === "assistant") role = "assistant";
    else if (roleName === "user") role = "user";
    else if (roleName === "developer" || roleName === "system") role = "system";
    else {
      return [{ kind: "opaque", ...tsProp, payload: { reason: "unknown_message_role" }, provenance: prov }];
    }
    const result = [];
    const content = payload.content;
    if (!Array.isArray(content)) return result;
    content.forEach((block, blockIndex) => {
      const blockProv = { ...prov, blockIndex };
      if (!isObj(block)) {
        result.push({ kind: "opaque", provenance: blockProv, payload: {} });
        return;
      }
      const blockType = str(block.type);
      if (blockType === "input_text" || blockType === "output_text" || blockType === "text") {
        const text = str(block.text);
        if (text) {
          result.push({ kind: "message", role, text, ...tsProp, payload: {}, provenance: blockProv });
        }
      } else if (blockType === "input_image" || blockType === "image") {
        const imageUrl = str(block.image_url) || str(block.url);
        result.push({
          kind: "context",
          role,
          ...tsProp,
          payload: { block_type: "image", image_url: imageUrl },
          provenance: blockProv
        });
      } else {
        result.push({
          kind: "opaque",
          role,
          ...tsProp,
          payload: { source_block_type: blockType || "<missing>" },
          provenance: blockProv
        });
      }
    });
    return result;
  }
  if (itemType === "function_call" || itemType === "custom_tool_call") {
    let args = payload.arguments ?? payload.input ?? {};
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
      }
    }
    const ev = {
      kind: "tool_call",
      role: "assistant",
      ...tsProp,
      payload: {
        input: args,
        ...str(payload.namespace) ? { namespace: payload.namespace } : {}
      },
      provenance: prov
    };
    const name = str(payload.name);
    if (name) ev.toolName = name;
    const callId = str(payload.call_id) || str(payload.id);
    if (callId) ev.toolCallId = callId;
    return [ev];
  }
  if (itemType === "function_call_output" || itemType === "custom_tool_call_output") {
    const normalizedContent = portableToolResultContent2(payload.output);
    const ev = {
      kind: "tool_result",
      role: "tool",
      ...tsProp,
      text: contentText(payload.output),
      payload: { content_blocks: normalizedContent },
      provenance: prov
    };
    const callId = str(payload.call_id);
    if (callId) ev.toolCallId = callId;
    return [ev];
  }
  if (itemType === "reasoning") {
    return [
      {
        kind: "thinking",
        role: "assistant",
        ...tsProp,
        payload: { source_item_type: "reasoning" },
        provenance: prov
      }
    ];
  }
  if (itemType) {
    return [{ kind: "opaque", ...tsProp, payload: { source_item_type: itemType }, provenance: prov }];
  }
  return [];
}
function portableToolResultContent2(value) {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (!Array.isArray(value)) return [{ type: "opaque" }];
  const result = [];
  for (const block of value) {
    if (!isObj(block)) {
      result.push({ type: "opaque" });
      continue;
    }
    const blockType = str(block.type);
    if (blockType === "input_text" || blockType === "text") {
      const text = str(block.text);
      if (text) result.push({ type: "text", text });
    } else if (blockType === "input_image" || blockType === "image") {
      const imageUrl = str(block.image_url) || str(block.url);
      result.push(imageUrl ? { type: "image", image_url: imageUrl } : { type: "opaque" });
    } else if (blockType === "tool_reference") {
      const toolName = str(block.tool_name);
      result.push(toolName ? { type: "tool_reference", tool_name: toolName } : { type: "opaque" });
    } else if (blockType === "input_audio") {
      result.push({ type: "audio" });
    } else {
      result.push({ type: "opaque" });
    }
  }
  return result;
}
function codexToolResultOutput(event) {
  const blocks = event.payload.content_blocks;
  if (!Array.isArray(blocks)) return [event.text ?? "", {}];
  const result = [];
  const omitted = {};
  for (const portable of blocks) {
    if (!isObj(portable)) {
      bump2(omitted, "tool_result:block");
      continue;
    }
    const blockType = portable.type;
    if (blockType === "text" && typeof portable.text === "string") {
      result.push({ type: "input_text", text: portable.text });
    } else if (blockType === "image" && typeof portable.image_url === "string") {
      result.push({ type: "input_image", image_url: portable.image_url });
    } else {
      bump2(omitted, `tool_result:${blockType || "block"}`);
    }
  }
  if (result.length === 0) return [event.text ?? "", omitted];
  if (result.length === 1 && result[0].type === "input_text") {
    return [String(result[0].text), omitted];
  }
  return [result, omitted];
}
function messageFingerprint(role, text) {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  return JSON.stringify([role ?? null, normalized]);
}
function omissionKey2(event) {
  if (event.kind === "message" && event.role === "system") return "message:privileged_role";
  if (event.kind === "compaction" && event.payload.replacement_history_expanded) {
    return "compaction:replacement_history_expanded";
  }
  if (event.kind === "context") {
    if (event.role === "system" && event.payload.block_type === "image") {
      return "context:privileged_image";
    }
    if (event.payload.source_record_type) return `context:${event.payload.source_record_type}`;
    return `context:${event.payload.block_type ?? "unknown"}`;
  }
  if (event.kind === "opaque") {
    for (const key of [
      "reason",
      "source_record_type",
      "source_event_type",
      "source_block_type",
      "source_item_type"
    ]) {
      if (event.payload[key]) return `opaque:${event.payload[key]}`;
    }
    return "opaque:unknown";
  }
  return event.kind;
}
function parseDate(timestamp) {
  const d = new Date(timestamp);
  return Number.isNaN(d.getTime()) ? /* @__PURE__ */ new Date() : d;
}
function sortRecord2(d) {
  return Object.fromEntries(Object.entries(d).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

// src/codexIndex.ts
import { spawn } from "node:child_process";
import fs3 from "node:fs";
import os2 from "node:os";
import path5 from "node:path";
function findCodexBinary() {
  if (process.env.CODEX_BIN && fs3.existsSync(process.env.CODEX_BIN)) return process.env.CODEX_BIN;
  const exts = process.platform === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const dir of (process.env.PATH ?? "").split(path5.delimiter)) {
    for (const ext of exts) {
      const p = path5.join(dir, "codex" + ext);
      try {
        fs3.accessSync(p, fs3.constants.X_OK);
        return p;
      } catch {
      }
    }
  }
  const bundled = [
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
    path5.join(os2.homedir(), "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex")
  ];
  for (const p of bundled) {
    try {
      fs3.accessSync(p, fs3.constants.X_OK);
      return p;
    } catch {
    }
  }
  return void 0;
}
function reindexCodexThreads(bin, timeoutMs = 15e3) {
  return new Promise((resolve) => {
    const child = spawn(bin, ["app-server"], { stdio: ["pipe", "pipe", "ignore"] });
    let buf = "";
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
      }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const send = (o) => {
      try {
        child.stdin.write(JSON.stringify(o) + "\n");
      } catch {
        finish(false);
      }
    };
    child.on("error", () => finish(false));
    child.on("exit", () => finish(false));
    child.stdout.on("data", (d) => {
      buf += d.toString();
      for (; ; ) {
        const i = buf.indexOf("\n");
        if (i < 0) break;
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let v;
        try {
          v = JSON.parse(line);
        } catch {
          continue;
        }
        if (v.id === 1) {
          send({ jsonrpc: "2.0", method: "initialized", params: {} });
          send({
            jsonrpc: "2.0",
            id: 2,
            method: "thread/list",
            params: { archived: false, limit: 200, useStateDbOnly: false }
          });
        } else if (v.id === 2) {
          finish(!v.error);
        }
      }
    });
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "agentbridge", version: "0.1.0" } }
    });
  });
}

// src/claudeDesktop.ts
import { randomUUID as randomUUID3 } from "node:crypto";
import fs4 from "node:fs";
import os3 from "node:os";
import path6 from "node:path";
function userDataDirs() {
  const home = os3.homedir();
  const names = ["Claude-3p", "Claude"];
  if (process.platform === "darwin") {
    return names.map((n) => path6.join(home, "Library", "Application Support", n));
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path6.join(home, "AppData", "Roaming");
    return names.map((n) => path6.join(appData, n));
  }
  return names.map((n) => path6.join(process.env.XDG_CONFIG_HOME || path6.join(home, ".config"), n));
}
function safeReaddir2(dir) {
  try {
    return fs4.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}
function isLocalRecord(name) {
  return name.startsWith("local_") && name.endsWith(".json");
}
function findRegistry() {
  let fallback;
  for (const userData of userDataDirs()) {
    const root = path6.join(userData, "claude-code-sessions");
    for (const profile of safeReaddir2(root)) {
      if (!profile.isDirectory()) continue;
      const profileDir = path6.join(root, profile.name);
      for (const org of safeReaddir2(profileDir)) {
        if (!org.isDirectory()) continue;
        const dir = path6.join(profileDir, org.name);
        const records = safeReaddir2(dir).filter((e) => e.isFile() && isLocalRecord(e.name)).map((e) => {
          const p = path6.join(dir, e.name);
          return { path: p, mtimeMs: fs4.statSync(p).mtimeMs };
        }).sort((a, b) => b.mtimeMs - a.mtimeMs);
        if (records.length > 0) {
          try {
            const template = JSON.parse(fs4.readFileSync(records[0].path, "utf8"));
            return { dir, template };
          } catch {
          }
        }
        if (!fallback) {
          const originFile = path6.join(profileDir, `${org.name}.profile-origin.json`);
          if (fs4.existsSync(originFile)) fallback = { dir };
        }
      }
    }
  }
  return fallback;
}
function registerClaudeDesktopSession(rec) {
  const registry = findRegistry();
  if (!registry) return void 0;
  const now = Date.now();
  const base = registry.template ? structuredClone(registry.template) : {
    effort: "high",
    titleSource: "auto",
    permissionMode: "acceptEdits",
    enabledMcpTools: {
      "local:mcp-registry:search_mcp_registry": false,
      "local:mcp-registry:suggest_connectors": false,
      "local:plugins:suggest_plugin_install": false,
      "local:plugins:search_plugins": false,
      "local:plugins:list_plugins": false
    },
    remoteMcpServersConfig: [],
    lastSpawnRootDetected: false,
    alwaysAllowedReasons: [],
    sessionPermissionUpdates: [],
    classifierSummaryEnabled: false
  };
  const localId = `local_${randomUUID3()}`;
  const record = {
    ...base,
    sessionId: localId,
    cliSessionId: rec.cliSessionId,
    cwd: rec.cwd,
    originCwd: rec.cwd,
    lastFocusedAt: now,
    createdAt: rec.createdAtMs,
    lastActivityAt: rec.lastActivityAtMs,
    model: rec.model || base.model || "claude-sonnet-4-6",
    isArchived: false,
    title: rec.title,
    completedTurns: rec.completedTurns
  };
  const file = path6.join(registry.dir, `${localId}.json`);
  writeAtomicNoOverwrite(file, JSON.stringify(record) + "\n");
  return { file, sessionId: localId };
}

// src/store.ts
import fs5 from "node:fs";
import os4 from "node:os";
import path7 from "node:path";
var AEX_VERSION = "0.1";
function storeHome() {
  return process.env.AGENTBRIDGE_HOME || path7.join(os4.homedir(), ".agentbridge");
}
function saveCanonical(id, session) {
  const dir = path7.join(storeHome(), "sessions", id);
  const manifest = {
    aex_version: AEX_VERSION,
    id,
    created_at: (/* @__PURE__ */ new Date()).toISOString(),
    source: {
      format: session.sourceFormat,
      session_id: session.sessionId,
      path: session.sourcePath,
      sha256: session.sourceSha256,
      cli_version: session.cliVersion,
      model: session.model,
      model_provider: session.modelProvider
    },
    cwd: session.cwd,
    started_at: session.startedAt,
    title: session.title,
    event_count: session.events.length,
    raw_record_count: session.rawRecordCount
  };
  fs5.mkdirSync(dir, { recursive: true, mode: 448 });
  writeAtomicNoOverwrite(path7.join(dir, "events.jsonl"), encodeJsonl(session.events));
  writeAtomicNoOverwrite(path7.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return { dir, manifest };
}

// src/migrate.ts
function detectFormatFromFile(file) {
  const fd = fs6.openSync(file, "r");
  try {
    const buf = Buffer.alloc(16 * 1024);
    const n = fs6.readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.subarray(0, n).toString("utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const v = JSON.parse(trimmed);
        if (v && typeof v === "object" && v.type === "session_meta") return "codex";
        if (v && typeof v === "object" && (v.parentUuid !== void 0 || v.leafUuid !== void 0)) {
          return "claude";
        }
      } catch {
        break;
      }
    }
  } finally {
    fs6.closeSync(fd);
  }
  if (file.includes(`${path8.sep}.codex${path8.sep}`) || file.includes("/.codex/")) return "codex";
  return "claude";
}
function resolveSource(arg) {
  if (fs6.existsSync(arg) && fs6.statSync(arg).isFile()) {
    return { format: detectFormatFromFile(arg), path: path8.resolve(arg) };
  }
  const all = discoverAll();
  const exact = all.filter((s) => s.sessionId === arg);
  const byPrefix = all.filter((s) => s.sessionId.toLowerCase().startsWith(arg.toLowerCase()));
  const byTitle = all.filter((s) => s.title && s.title.toLowerCase().includes(arg.toLowerCase()));
  const matches = exact.length > 0 ? exact : byPrefix.length > 0 ? byPrefix : byTitle;
  if (matches.length === 0) {
    throw new MigrateError(`no local session matches "${arg}" (try: bridge list)`);
  }
  if (matches.length > 1) {
    const lines = matches.map((m) => `  ${m.sessionId}  ${m.format}  ${m.title ?? "(no title)"}`).join("\n");
    throw new MigrateError(`"${arg}" matches ${matches.length} sessions; be more specific:
${lines}`);
  }
  return { format: matches[0].format, path: matches[0].path };
}
function parseSource(source) {
  return source.format === "claude" ? parse(source.path) : parse2(source.path);
}
async function switchSession(arg, target, opts = {}) {
  const source = resolveSource(arg);
  if (source.format === target) {
    throw new MigrateError(`session is already a ${target} session`);
  }
  const session = parseSource(source);
  const canonicalId = randomUUID4();
  const { dir: canonicalDir } = saveCanonical(canonicalId, session);
  const cwd = opts.cwd ? path8.resolve(opts.cwd) : session.cwd || process.cwd();
  const timestamp = (/* @__PURE__ */ new Date()).toISOString();
  let targetPath;
  let bytes;
  let dropped;
  let resumeCommand2;
  let pinnedTargetVersion;
  if (target === "claude") {
    pinnedTargetVersion = PINNED_CLAUDE_VERSION;
    const out = serialize(session, { sessionId: canonicalId, cwd, timestamp });
    bytes = out.bytes;
    dropped = out.dropped;
    targetPath = path8.join(
      claudeHome(),
      "projects",
      projectDirectoryName(cwd),
      `${canonicalId}.jsonl`
    );
    resumeCommand2 = `claude --resume ${canonicalId}`;
  } else {
    pinnedTargetVersion = PINNED_CODEX_VERSION;
    const out = serializePaginated(session, {
      sessionId: canonicalId,
      cwd,
      timestamp,
      modelProvider: "openai"
    });
    bytes = out.bytes;
    dropped = out.dropped;
    targetPath = path8.join(codexHome(), rolloutRelativePath(canonicalId, timestamp));
    resumeCommand2 = `codex resume ${canonicalId}`;
  }
  writeAtomicNoOverwrite(targetPath, bytes);
  let codexIndexed;
  let claudeDesktopRecord;
  let claudeLocalSessionId;
  if (target === "codex") {
    const bin = findCodexBinary();
    if (!bin) codexIndexed = "no-codex-binary";
    else codexIndexed = await reindexCodexThreads(bin) ? "indexed" : "index-failed";
  } else {
    const msTimes = session.events.map((e) => e.timestamp ? Date.parse(e.timestamp) : NaN).filter((n) => Number.isFinite(n));
    const firstUserText = session.events.find(
      (e) => e.kind === "message" && e.role === "user" && e.text
    )?.text;
    const title = (session.title || firstUserText || "Untitled").replace(/\s+/g, " ").trim().slice(0, 80);
    const completedTurns = session.events.filter((e) => e.kind === "message" && e.role === "user").length;
    const reg = registerClaudeDesktopSession({
      cliSessionId: canonicalId,
      cwd,
      title,
      model: session.model && /claude/i.test(session.model) ? session.model : void 0,
      createdAtMs: msTimes[0] ?? Date.parse(timestamp),
      lastActivityAtMs: msTimes[msTimes.length - 1] ?? Date.parse(timestamp),
      completedTurns: Math.max(completedTurns, 1)
    });
    claudeDesktopRecord = reg?.file;
    claudeLocalSessionId = reg?.sessionId;
  }
  return {
    canonicalId,
    canonicalDir,
    source,
    target,
    targetPath,
    resumeCommand: resumeCommand2,
    cwd,
    eventCount: session.events.length,
    rawRecordCount: session.rawRecordCount,
    dropped,
    sourceCliVersion: session.cliVersion,
    pinnedTargetVersion,
    ...codexIndexed ? { codexIndexed } : {},
    ...claudeDesktopRecord ? { claudeDesktopRecord } : {},
    ...claudeLocalSessionId ? { claudeLocalSessionId } : {}
  };
}

// src/opener.ts
import { spawn as spawn2, spawnSync } from "node:child_process";
function shQuote(s) {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}
function winQuote(s) {
  return `"${s.replaceAll('"', '""')}"`;
}
function resumeCommand(target, sessionId, platform) {
  if (target === "claude") return `claude --resume ${sessionId}`;
  const bin = findCodexBinary();
  if (!bin) return `codex resume ${sessionId}`;
  return platform === "win32" ? `${winQuote(bin)} resume ${sessionId}` : `${shQuote(bin)} resume ${sessionId}`;
}
function escapeAppleScript(s) {
  return s.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}
function openInTerminal(target, sessionId, cwd) {
  const platform = process.platform;
  const cmd = resumeCommand(target, sessionId, platform);
  if (platform === "darwin") {
    const shellCmd2 = `cd ${shQuote(cwd)} && ${cmd}`;
    const script = `tell application "Terminal"
activate
do script "${escapeAppleScript(shellCmd2)}"
end tell`;
    const r = spawnSync("osascript", ["-e", script], { encoding: "utf8" });
    if (r.status !== 0) {
      return { ok: false, message: r.stderr?.trim() || "Could not open Terminal" };
    }
    return { ok: true, message: "Opened in Terminal" };
  }
  if (platform === "win32") {
    const ps = `Set-Location -LiteralPath '${cwd.replaceAll("'", "''")}'; ${cmd}`;
    try {
      const child = spawn2("cmd.exe", ["/c", "start", "", "powershell.exe", "-NoExit", "-Command", ps], {
        detached: true,
        stdio: "ignore"
      });
      child.unref();
      return { ok: true, message: "Opened in PowerShell" };
    } catch (e) {
      return { ok: false, message: e?.message || "Could not open PowerShell" };
    }
  }
  const shellCmd = `cd ${shQuote(cwd)} && ${cmd}`;
  const candidates = [
    ["x-terminal-emulator", ["-e", "bash", "-lc", shellCmd]],
    ["gnome-terminal", ["--", "bash", "-lc", shellCmd]],
    ["konsole", ["-e", "bash", "-lc", shellCmd]],
    ["xterm", ["-e", "bash", "-lc", shellCmd]]
  ];
  for (const [bin, args] of candidates) {
    try {
      const child = spawn2(bin, args, { detached: true, stdio: "ignore" });
      child.unref();
      return { ok: true, message: `Opened in ${bin}` };
    } catch {
    }
  }
  return { ok: false, message: "No terminal emulator found" };
}
function openInApp(target, sessionId, claudeLocalSessionId) {
  let url;
  if (target === "codex") {
    url = `codex://threads/${encodeURIComponent(sessionId)}`;
  } else if (claudeLocalSessionId) {
    url = `claude://code/continue?session=${encodeURIComponent(claudeLocalSessionId)}`;
  } else {
    url = "claude://code/main-window";
  }
  const platform = process.platform;
  if (platform === "darwin") {
    const r = spawnSync("open", [url], { encoding: "utf8" });
    if (r.status !== 0) {
      return { ok: false, message: r.stderr?.trim() || "Could not open the app" };
    }
    return { ok: true, message: `Opened ${target === "codex" ? "Codex" : "Claude"}` };
  }
  if (platform === "win32") {
    try {
      const child = spawn2("cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore" });
      child.unref();
      return { ok: true, message: `Opened ${target === "codex" ? "Codex" : "Claude"}` };
    } catch (e) {
      return { ok: false, message: e?.message || "Could not open the app" };
    }
  }
  try {
    const child = spawn2("xdg-open", [url], { detached: true, stdio: "ignore" });
    child.unref();
    return { ok: true, message: `Opened ${target === "codex" ? "Codex" : "Claude"}` };
  } catch (e) {
    return { ok: false, message: e?.message || "Could not open the app" };
  }
}

// src/api.ts
var AGENTS = [
  { id: "claude", label: "Claude Code", short: "Claude" },
  { id: "codex", label: "Codex", short: "Codex" }
];
function toPreviewEvent(e) {
  if (e.kind === "message") {
    const text = (e.text ?? "").slice(0, 8e3);
    if (!text) return void 0;
    return { kind: "message", role: e.role, text, ts: e.timestamp };
  }
  if (e.kind === "tool_call") {
    const gid = typeof e.payload.message_id === "string" ? e.payload.message_id : void 0;
    return { kind: "tool_call", toolName: e.toolName ?? "tool", ts: e.timestamp, ...gid ? { groupId: gid } : {} };
  }
  if (e.kind === "tool_result") {
    const blocks = Array.isArray(e.payload.content_blocks) ? e.payload.content_blocks : [];
    const imageUrls = blocks.filter((b) => b && b.type === "image" && typeof b.image_url === "string").map((b) => b.image_url);
    return {
      kind: "tool_result",
      ts: e.timestamp,
      isError: e.payload.is_error === true,
      ...imageUrls.length ? { imageUrls } : {}
    };
  }
  if (e.kind === "context" && e.payload.block_type === "image" && typeof e.payload.image_url === "string") {
    return { kind: "image", role: e.role, imageUrl: e.payload.image_url, ts: e.timestamp };
  }
  return void 0;
}
function previewSession(filePath, format, limit = 200) {
  const session = parseSource({ format, path: filePath });
  const counts = {};
  for (const e of session.events) counts[e.kind] = (counts[e.kind] ?? 0) + 1;
  const visible = session.events.map(toPreviewEvent).filter((e) => !!e);
  return {
    title: session.title,
    sessionId: session.sessionId,
    cwd: session.cwd,
    startedAt: session.startedAt,
    model: session.model,
    cliVersion: session.cliVersion,
    counts,
    events: visible.slice(-limit),
    totalEvents: session.events.length
  };
}
async function switchTo(sourcePath, target, cwd) {
  return switchSession(sourcePath, target, { cwd });
}
export {
  AGENTS,
  discoverAll,
  openInApp,
  openInTerminal,
  previewSession,
  switchSession,
  switchTo
};
