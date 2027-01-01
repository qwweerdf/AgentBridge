// Find local Claude Code and Codex session files.

import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import type { AgentFormat } from "./model.ts";
import { opencodeDbPath } from "./opencode.ts";

export interface DiscoveredSession {
  format: AgentFormat;
  path: string;
  sessionId: string;
  size: number;
  mtimeMs: number;
  cwd?: string;
  title?: string;
  mtime: string;
}

export function claudeHome(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}

export function codexHome(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

function safeReaddir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

interface PeekMeta {
  sessionId?: string;
  cwd?: string;
  title?: string;
  firstUser?: string;
}

const BOILERPLATE_PREFIXES = [
  "<environment_context",
  "<app-context",
  "<user_instructions",
  "<command-name",
  "<local-command",
  "<system-reminder",
];

function isBoilerplate(text: string): boolean {
  const t = text.trimStart();
  return BOILERPLATE_PREFIXES.some((p) => t.startsWith(p));
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === "string" ? b : b && typeof b.text === "string" ? b.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function feedLine(meta: PeekMeta, line: string): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  let value: any;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return; // truncated edge line of a peek window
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
  // Claude title records
  if (value.type === "custom-title" && typeof value.customTitle === "string") {
    meta.title = value.customTitle;
  }
  if (value.type === "ai-title" && typeof value.aiTitle === "string") {
    meta.title = meta.title || value.aiTitle;
  }
  // Codex title record
  if (value.type === "event_msg" && payload.type === "thread_name_updated") {
    meta.title = payload.thread_name || payload.name || meta.title;
  }
  // First real user message (used as a fallback title)
  if (!meta.firstUser) {
    let text = "";
    if ((value.type === "user" || value.type === "assistant") && value.type === "user") {
      text = contentToText(value.message?.content); // claude
    } else if (value.type === "event_msg" && payload.type === "user_message") {
      text = typeof payload.message === "string" ? payload.message : ""; // codex legacy
    } else if (
      value.type === "event_msg" &&
      payload.type === "item_completed" &&
      payload.item?.type === "UserMessage"
    ) {
      text = contentToText(payload.item.content); // codex paginated
    } else if (value.type === "response_item" && payload.type === "message" && payload.role === "user") {
      text = contentToText(payload.content); // codex legacy
    }
    if (text.trim() && !isBoilerplate(text)) meta.firstUser = text.trim();
  }
}

function readWindow(file: string, start: number, length: number): string {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(length);
    const n = fs.readSync(fd, buf, 0, length, start);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/** Lightweight metadata (id, cwd, title, first user message) without full parsing. */
function peekMeta(file: string): PeekMeta {
  const meta: PeekMeta = {};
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
      // custom-title records can be appended at the end of a Claude session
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

/**
 * Desktop display titles live only in Codex's sqlite indexes:
 *   state_5.sqlite -> threads.title            (generated when a session is indexed)
 *   sqlite/codex.db -> local_thread_catalog.display_title (what the sidebar shows)
 * Best-effort, read-only.
 */
function loadCodexTitles(): Map<string, string> {
  const out = new Map<string, string>();
  let DatabaseSync: any;
  const origEmit = process.emitWarning;
  try {
    process.emitWarning = (() => {}) as typeof process.emitWarning; // silence node:sqlite experimental warning
    DatabaseSync = createRequire(import.meta.url)("node:sqlite").DatabaseSync;
  } catch {
    return out;
  } finally {
    process.emitWarning = origEmit;
  }
  const read = (dbPath: string, sql: string): void => {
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
      // db missing or locked by a running app server
    }
  };
  read(path.join(codexHome(), "state_5.sqlite"), "select id, title from threads");
  read(
    path.join(codexHome(), "sqlite", "codex.db"),
    "select thread_id as id, display_title as title from local_thread_catalog where host_id = 'local'",
  );
  return out;
}

function shortTitle(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 60 ? oneLine.slice(0, 60) + "…" : oneLine;
}

export function listClaudeSessions(): DiscoveredSession[] {
  const projectsDir = path.join(claudeHome(), "projects");
  const out: DiscoveredSession[] = [];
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
        title: meta.title || (meta.firstUser ? shortTitle(meta.firstUser) : undefined),
        mtime: new Date(st.mtimeMs).toISOString(),
      });
    }
  }
  return out;
}

export function listCodexSessions(): DiscoveredSession[] {
  const sessionsDir = path.join(codexHome(), "sessions");
  const titles = loadCodexTitles();
  const out: DiscoveredSession[] = [];
  const walk = (dir: string): void => {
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
          title: titles.get(sessionId) || meta.title || (meta.firstUser ? shortTitle(meta.firstUser) : undefined),
          mtime: new Date(st.mtimeMs).toISOString(),
        });
      }
    }
  };
  walk(sessionsDir);
  return out;
}

export function listOpencodeSessions(): DiscoveredSession[] {
  const dbPath = opencodeDbPath();
  if (!fs.existsSync(dbPath)) return [];
  let DatabaseSync: any;
  const origEmit = process.emitWarning;
  try {
    process.emitWarning = (() => {}) as typeof process.emitWarning;
    DatabaseSync = createRequire(import.meta.url)("node:sqlite").DatabaseSync;
  } catch {
    return [];
  } finally {
    process.emitWarning = origEmit;
  }
  const out: DiscoveredSession[] = [];
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare(
          `select s.id, s.title, s.directory, s.time_created, s.time_updated,
            (select coalesce(sum(length(m.data)), 0) from session_message m where m.session_id = s.id) as bytes
           from session_v2 s where s.parent_id is null
           order by coalesce(s.time_updated, s.time_created) desc`,
        )
        .all();
      for (const r of rows) {
        const updated = Number(r.time_updated ?? r.time_created ?? 0);
        out.push({
          format: "opencode",
          path: `opencode:${r.id}`,
          sessionId: String(r.id),
          size: Number(r.bytes ?? 0),
          mtimeMs: updated,
          cwd: r.directory || undefined,
          title: r.title || undefined,
          mtime: new Date(updated).toISOString(),
        });
      }
    } finally {
      db.close();
    }
  } catch {
    // db locked / schema differs: skip opencode
  }
  return out;
}

export function discoverAll(): DiscoveredSession[] {
  return [...listClaudeSessions(), ...listCodexSessions(), ...listOpencodeSessions()].sort(
    (a, b) => b.mtimeMs - a.mtimeMs,
  );
}
