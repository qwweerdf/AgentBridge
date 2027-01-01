// OpenCode (v2, SQLite store) adapter: read from opencode.db, write via
// `opencode session import` using OpenCode's own exported JSON schema.

import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomInt } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { str, utcNow, validRfc3339 } from "./common.ts";
import { MigrateError, type Event, type Session } from "./model.ts";

/* ---------- paths / binaries ---------- */

export function opencodeDataDir(): string {
  const home = os.homedir();
  const candidates: string[] = [];
  if (process.env.OPENCODE_DATA_HOME) candidates.push(process.env.OPENCODE_DATA_HOME);
  if (process.env.XDG_DATA_HOME) candidates.push(path.join(process.env.XDG_DATA_HOME, "opencode"));
  if (process.platform === "win32") {
    if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, "opencode"));
    candidates.push(path.join(home, ".local", "share", "opencode"));
  } else {
    candidates.push(path.join(home, ".local", "share", "opencode"));
  }
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "opencode.db"))) return c;
  }
  return candidates[0];
}

export function opencodeDbPath(): string {
  if (process.env.OPENCODE_DB) return process.env.OPENCODE_DB;
  return path.join(opencodeDataDir(), "opencode.db");
}

export function findOpencodeBinary(): string | undefined {
  if (process.env.OPENCODE_BIN && fs.existsSync(process.env.OPENCODE_BIN)) return process.env.OPENCODE_BIN;
  const exts = process.platform === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    for (const ext of exts) {
      const p = path.join(dir, "opencode" + ext);
      try {
        fs.accessSync(p, fs.constants.X_OK);
        return p;
      } catch {
        // keep looking
      }
    }
  }
  const home = os.homedir();
  const bundled: string[] = [];
  if (process.platform === "darwin") {
    bundled.push("/Applications/OpenCode.app/Contents/Resources/opencode-cli");
    bundled.push(path.join(home, "Applications", "OpenCode.app", "Contents", "Resources", "opencode-cli"));
  } else if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    bundled.push(path.join(local, "Programs", "OpenCode", "opencode-cli.exe"));
    bundled.push(path.join(local, "Programs", "OpenCode", "opencode.exe"));
  }
  for (const p of bundled) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // keep looking
    }
  }
  return undefined;
}

/* ---------- sqlite helper ---------- */

function openDb(readOnly: boolean): any {
  let DatabaseSync: any;
  const origEmit = process.emitWarning;
  try {
    process.emitWarning = (() => {}) as typeof process.emitWarning; // silence node:sqlite warning
    DatabaseSync = createRequire(import.meta.url)("node:sqlite").DatabaseSync;
  } catch {
    throw new MigrateError("node:sqlite is not available in this runtime");
  } finally {
    process.emitWarning = origEmit;
  }
  const dbPath = opencodeDbPath();
  if (!fs.existsSync(dbPath)) {
    throw new MigrateError(`OpenCode database not found: ${dbPath}`);
  }
  return new DatabaseSync(dbPath, readOnly ? { readOnly: true } : {});
}

/* ---------- ids ---------- */

const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
function newId(prefix: string): string {
  const hex = randomBytes(6).toString("hex");
  let tail = "";
  for (let i = 0; i < 14; i++) tail += B62[randomInt(B62.length)];
  return prefix + hex + tail;
}

function isoFromMs(ms: unknown): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString();
}
function msFromTs(ts: string | undefined, fallback: number): number {
  if (!ts) return fallback;
  const n = Date.parse(ts);
  return Number.isFinite(n) ? n : fallback;
}

/* ---------- parse ---------- */

export function parse(ref: string): Session {
  const id = ref.startsWith("opencode:") ? ref.slice("opencode:".length) : ref;
  const db = openDb(true);
  let row: any;
  try {
    row = db.prepare("select * from session_v2 where id = ?").get(id);
    if (!row) throw new MigrateError(`OpenCode session not found: ${id}`);
    const msgs = db.prepare("select * from session_message where session_id = ? order by seq").all(id);
    return buildSession(row, msgs);
  } finally {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}

function buildSession(row: any, msgs: any[]): Session {
  const events: Event[] = [];
  const cwd = str(row.directory);
  let model: string | undefined;
  let provider: string | undefined;
  try {
    const m = JSON.parse(row.model || "{}");
    model = str(m.id);
    provider = str(m.providerID);
  } catch {
    // ignore invalid model json
  }
  msgs.forEach((m, idx) => {
    const prov: any = { recordIndex: idx, recordType: str(m.type), sourceId: str(m.id) };
    const ts = isoFromMs(m.time_created);
    const tsProp = ts ? { timestamp: ts } : {};
    let data: any = {};
    try {
      data = JSON.parse(m.data || "{}");
    } catch {
      events.push({ kind: "opaque", ...tsProp, payload: { reason: "opencode_invalid_json" }, provenance: prov });
      return;
    }
    if (m.type === "user") {
      const text = str(data.text);
      if (text) events.push({ kind: "message", role: "user", text, ...tsProp, payload: {}, provenance: prov });
      const files = Array.isArray(data.files) ? data.files : [];
      for (const f of files) {
        const uri = f && typeof f.uri === "string" ? f.uri : undefined;
        if (uri && uri.startsWith("data:image/")) {
          events.push({ kind: "context", role: "user", ...tsProp, payload: { block_type: "image", image_url: uri }, provenance: prov });
        } else {
          events.push({ kind: "opaque", ...tsProp, payload: { reason: "opencode_user_file" }, provenance: prov });
        }
      }
      const attachments = data.metadata && Array.isArray(data.metadata.attachments) ? data.metadata.attachments : [];
      for (const a of attachments) {
        const uri = a && typeof a.uri === "string" ? a.uri : undefined;
        if (uri && uri.startsWith("data:image/")) {
          events.push({ kind: "context", role: "user", ...tsProp, payload: { block_type: "image", image_url: uri }, provenance: prov });
        } else if (a) {
          events.push({ kind: "opaque", ...tsProp, payload: { reason: "opencode_attachment" }, provenance: prov });
        }
      }
    } else if (m.type === "assistant") {
      const content = Array.isArray(data.content) ? data.content : [];
      content.forEach((b: any, bi: number) => {
        const p = { ...prov, blockIndex: bi };
        if (!b || typeof b !== "object") return;
        if (b.type === "text") {
          const text = str(b.text);
          if (text) events.push({ kind: "message", role: "assistant", text, ...tsProp, payload: {}, provenance: p });
        } else if (b.type === "reasoning") {
          events.push({ kind: "thinking", role: "assistant", ...tsProp, payload: { source_block_type: "reasoning" }, provenance: p });
        } else if (b.type === "tool") {
          const state = b.state && typeof b.state === "object" ? b.state : {};
          const toolId = str(b.id);
          const ev: Event = {
            kind: "tool_call",
            role: "assistant",
            ...tsProp,
            payload: {
              input: state.input ?? {},
              ...(typeof data.model === "object" && data.model ? { message_id: String(data.time?.created ?? idx) } : {}),
            },
            provenance: p,
          };
          const name = str(b.name);
          if (name) ev.toolName = name;
          if (toolId) ev.toolCallId = toolId;
          events.push(ev);
          // tool result
          const blocks = Array.isArray(state.content) ? state.content : typeof state.content === "string" ? [{ type: "text", text: state.content }] : [];
          const contentBlocks: any[] = [];
          const texts: string[] = [];
          for (const cb of blocks) {
            if (!cb || typeof cb !== "object") continue;
            if (cb.type === "text" && typeof cb.text === "string") {
              contentBlocks.push({ type: "text", text: cb.text });
              texts.push(cb.text);
            } else if (cb.type === "file" && typeof cb.uri === "string" && cb.uri.startsWith("data:image/")) {
              contentBlocks.push({ type: "image", image_url: cb.uri });
            } else {
              contentBlocks.push({ type: "opaque" });
            }
          }
          const rev: Event = {
            kind: "tool_result",
            role: "tool",
            ...tsProp,
            text: texts.join("\n"),
            payload: {
              is_error: state.status === "error",
              content_blocks: contentBlocks.length ? contentBlocks : [{ type: "text", text: texts.join("\n") }],
            },
            provenance: p,
          };
          if (toolId) rev.toolCallId = toolId;
          events.push(rev);
        }
      });
    } else if (m.type === "compaction") {
      const text = str(data.text) || str(data.summary);
      events.push({ kind: "compaction", role: "system", ...(text ? { text } : {}), ...tsProp, payload: {}, provenance: prov });
    } else if (m.type === "system") {
      events.push({ kind: "opaque", ...tsProp, payload: { reason: "opencode_system" }, provenance: prov });
    }
    // idle / model-switched / synthetic: runtime bookkeeping, skipped
  });

  return {
    sourceFormat: "opencode",
    sourcePath: `opencode:${row.id}`,
    sourceSha256: createHash("sha256").update(String(row.id)).digest("hex"),
    sessionId: str(row.id),
    cwd,
    startedAt: isoFromMs(row.time_created),
    cliVersion: str(row.version),
    model,
    title: str(row.title),
    events,
    rawRecordCount: msgs.length,
    modelProvider: provider,
  };
}

/* ---------- serialize (OpenCode export JSON for `session import`) ---------- */

function latestModel(): { id: string; providerID: string; variant?: string } {
  try {
    const db = openDb(true);
    try {
      const r = db.prepare("select model from session_v2 where model is not null order by time_updated desc limit 1").get();
      if (r && r.model) {
        const m = JSON.parse(r.model);
        if (m && typeof m.id === "string" && typeof m.providerID === "string") return m;
      }
    } finally {
      db.close();
    }
  } catch {
    // fall through to default
  }
  return { id: "glm-5.3-flash-free", providerID: "opencode", variant: "default" };
}

type Dropped = Record<string, number>;
function bump(d: Dropped, k: string, n = 1): void {
  d[k] = (d[k] ?? 0) + n;
}

export interface OpencodeSerializeResult {
  doc: Record<string, any>;
  sessionId: string;
  dropped: Dropped;
}

export function serialize(
  session: Session,
  opts: { cwd: string; sessionId?: string; timestamp?: string; model?: { id: string; providerID: string; variant?: string } },
): OpencodeSerializeResult {
  const sessionId = opts.sessionId || newId("ses_");
  const model = opts.model || latestModel();
  const now = msFromTs(validRfc3339(opts.timestamp) || utcNow(), Date.now());
  const fallbackTs = validRfc3339(session.startedAt) ? session.startedAt! : new Date(now).toISOString();
  const dropped: Dropped = {};
  const messages: Record<string, any>[] = [];
  let curAssistant: Record<string, any> | null = null;
  const toolBlocks = new Map<string, Record<string, any>>();
  let lastToolBlock: Record<string, any> | null = null;
  let firstUserText: string | undefined;
  let lastUserMsg: Record<string, any> | null = null;
  let createdMs = msFromTs(fallbackTs, now);

  const flushAssistant = (completedMs: number): void => {
    if (!curAssistant) return;
    curAssistant.time.completed = completedMs;
    messages.push(curAssistant);
    curAssistant = null;
    lastToolBlock = null;
  };
  const ensureAssistant = (ms: number): Record<string, any> => {
    if (curAssistant) return curAssistant;
    curAssistant = {
      id: newId("msg_"),
      time: { created: ms },
      type: "assistant",
      agent: "build",
      model: { id: model.id, providerID: model.providerID, ...(model.variant ? { variant: model.variant } : {}) },
      content: [],
      finish: "stop",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    return curAssistant;
  };

  for (const ev of session.events) {
    const ts = validRfc3339(ev.timestamp);
    if (ev.timestamp && !ts) bump(dropped, "timestamp:invalid");
    const ms = ts ? Date.parse(ts) : now;
    if (ev.kind === "message" && ev.text && ev.role === "user") {
      flushAssistant(ms);
      if (!firstUserText) firstUserText = ev.text;
      if (ms < createdMs) createdMs = ms;
      lastUserMsg = {
        id: newId("msg_"),
        metadata: {
          displayText: ev.text,
          comments: [],
          attachments: [],
          agent: "build",
          model: { modelID: model.id, providerID: model.providerID },
        },
        time: { created: ms },
        text: ev.text,
        files: [],
        agents: [],
        type: "user",
      };
      messages.push(lastUserMsg);
    } else if (ev.kind === "message" && ev.text && ev.role === "assistant") {
      const a = ensureAssistant(ms);
      a.content.push({ type: "text", text: ev.text });
    } else if (ev.kind === "thinking") {
      ensureAssistant(ms).content.push({ type: "reasoning", text: "" });
    } else if (ev.kind === "tool_call") {
      const a = ensureAssistant(ms);
      const input = ev.payload.input ?? {};
      const block: Record<string, any> = {
        type: "tool",
        id: ev.toolCallId || newId("call_"),
        name: ev.toolName || "tool",
        executed: false,
        state: {
          status: "completed",
          input: typeof input === "object" && input ? input : { value: input },
          content: [],
          metadata: {},
        },
        time: { created: ms },
      };
      a.content.push(block);
      if (ev.toolCallId) toolBlocks.set(ev.toolCallId, block);
      lastToolBlock = block;
    } else if (ev.kind === "tool_result") {
      ensureAssistant(ms);
      const block = (ev.toolCallId && toolBlocks.get(ev.toolCallId)) || lastToolBlock;
      if (!block) {
        bump(dropped, "tool_result:orphan");
        continue;
      }
      const outBlocks: any[] = [];
      const blocks = Array.isArray(ev.payload.content_blocks) ? ev.payload.content_blocks : [];
      for (const b of blocks) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "text" && typeof b.text === "string") outBlocks.push({ type: "text", text: b.text });
        else if (b.type === "image" && typeof b.image_url === "string") outBlocks.push({ type: "file", uri: b.image_url });
        else bump(dropped, `tool_result:${b.type || "block"}`);
      }
      block.state.content = outBlocks.length ? outBlocks : [{ type: "text", text: ev.text || "" }];
      if (!outBlocks.length) block.state.content = [{ type: "text", text: ev.text || "" }];
      block.state.status = ev.payload.is_error === true ? "error" : "completed";
      block.time.completed = ms;
      lastToolBlock = null;
    } else if (ev.kind === "context" && ev.payload.block_type === "image" && ev.role === "user") {
      const uri = ev.payload.image_url;
      if (typeof uri === "string" && lastUserMsg && !curAssistant && (lastUserMsg.files as any[]).length === 0) {
        (lastUserMsg.files as any[]).push({ type: "file", uri });
      } else {
        bump(dropped, "context:image");
      }
    } else if (ev.kind === "compaction") {
      bump(dropped, "compaction");
    } else if (ev.kind === "opaque") {
      const reason = ev.payload.reason || ev.payload.source_block_type || "unknown";
      bump(dropped, `opaque:${reason}`);
    } else {
      bump(dropped, ev.kind);
    }
  }
  flushAssistant(now);

  const doc = {
    info: {
      id: sessionId,
      projectID: "0".repeat(32),
      agent: "build",
      model: { id: model.id, providerID: model.providerID, ...(model.variant ? { variant: model.variant } : {}) },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      outcome: "succeeded",
      time: { created: createdMs, updated: now },
      title: (session.title || firstUserText || "Imported session").replace(/\s+/g, " ").trim().slice(0, 80),
      permissions: [],
      location: { directory: opts.cwd },
    },
    messages,
  };
  return { doc, sessionId, dropped: Object.fromEntries(Object.entries(dropped).sort()) };
}

/** Import a serialized session document through OpenCode's own CLI. */
export function importSession(doc: Record<string, any>, cwd: string): { sessionId: string } {
  const bin = findOpencodeBinary();
  if (!bin) {
    throw new MigrateError(
      "OpenCode CLI not found. Install OpenCode or set OPENCODE_BIN, then retry.",
    );
  }
  const tmp = path.join(os.tmpdir(), `bridge-opencode-${doc.info.id}.json`);
  fs.writeFileSync(tmp, JSON.stringify(doc));
  try {
    const r = spawnSync(bin, ["session", "import", tmp, "--directory", cwd], {
      encoding: "utf8",
      timeout: 60_000,
    });
    if (r.status !== 0) {
      const msg = (r.stderr || r.stdout || "").trim().slice(0, 400);
      throw new MigrateError(`OpenCode import failed: ${msg || `exit ${r.status}`}`);
    }
    return { sessionId: doc.info.id };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
