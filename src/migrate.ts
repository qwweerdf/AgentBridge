// Resolve a source session, store it as canonical AEX, project it to the target agent.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as claude from "./claude.ts";
import * as codex from "./codex.ts";
import * as opencode from "./opencode.ts";
import { findCodexBinary, reindexCodexThreads } from "./codexIndex.ts";
import { registerClaudeDesktopSession } from "./claudeDesktop.ts";
import { claudeHome, codexHome, discoverAll } from "./discovery.ts";
import { writeAtomicNoOverwrite } from "./jsonl.ts";
import { MigrateError, type AgentFormat, type Session } from "./model.ts";
import { saveCanonical } from "./store.ts";

export interface SourceRef {
  format: AgentFormat;
  path: string;
}

function detectFormatFromFile(file: string): AgentFormat {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(16 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.subarray(0, n).toString("utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const v = JSON.parse(trimmed);
        if (v && typeof v === "object" && v.type === "session_meta") return "codex";
        if (v && typeof v === "object" && (v.parentUuid !== undefined || v.leafUuid !== undefined)) {
          return "claude";
        }
      } catch {
        break;
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  if (file.includes(`${path.sep}.codex${path.sep}`) || file.includes("/.codex/")) return "codex";
  return "claude";
}

export function resolveSource(arg: string): SourceRef {
  if (arg.startsWith("opencode:")) {
    return { format: "opencode", path: arg };
  }
  if (fs.existsSync(arg) && fs.statSync(arg).isFile()) {
    return { format: detectFormatFromFile(arg), path: path.resolve(arg) };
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
    const lines = matches
      .map((m) => `  ${m.sessionId}  ${m.format}  ${m.title ?? "(no title)"}`)
      .join("\n");
    throw new MigrateError(`"${arg}" matches ${matches.length} sessions; be more specific:\n${lines}`);
  }
  return { format: matches[0].format, path: matches[0].path };
}

export function parseSource(source: SourceRef): Session {
  if (source.format === "claude") return claude.parse(source.path);
  if (source.format === "codex") return codex.parse(source.path);
  return opencode.parse(source.path);
}

export interface SwitchResult {
  canonicalId: string;
  canonicalDir: string;
  source: SourceRef;
  target: AgentFormat;
  targetPath: string;
  resumeCommand: string;
  cwd: string;
  eventCount: number;
  rawRecordCount: number;
  dropped: Record<string, number>;
  sourceCliVersion?: string;
  pinnedTargetVersion: string;
  /** Id of the new session in the target store (equals canonicalId except for OpenCode). */
  targetSessionId?: string;
  /** Codex target only: whether the new rollout was indexed for the desktop app. */
  codexIndexed?: "indexed" | "no-codex-binary" | "index-failed";
  /** Claude target only: registry file written for the Claude desktop app, if any. */
  claudeDesktopRecord?: string;
  /** Claude target only: local_<uuid> session id in the Claude desktop registry (for deep links). */
  claudeLocalSessionId?: string;
}

export async function switchSession(
  arg: string,
  target: AgentFormat,
  opts: { cwd?: string } = {},
): Promise<SwitchResult> {
  const source = resolveSource(arg);
  if (source.format === target) {
    throw new MigrateError(`session is already a ${target} session`);
  }
  const session = parseSource(source);
  const canonicalId = randomUUID();
  const { dir: canonicalDir } = saveCanonical(canonicalId, session);

  const cwd = opts.cwd ? path.resolve(opts.cwd) : session.cwd || process.cwd();
  const timestamp = new Date().toISOString();

  let targetPath: string;
  let bytes = "";
  let dropped: Record<string, number>;
  let resumeCommand: string;
  let pinnedTargetVersion: string;
  let targetSessionId: string | undefined;

  if (target === "claude") {
    pinnedTargetVersion = claude.PINNED_CLAUDE_VERSION;
    const out = claude.serialize(session, { sessionId: canonicalId, cwd, timestamp });
    bytes = out.bytes;
    dropped = out.dropped;
    targetPath = path.join(
      claudeHome(),
      "projects",
      claude.projectDirectoryName(cwd),
      `${canonicalId}.jsonl`,
    );
    resumeCommand = `claude --resume ${canonicalId}`;
  } else if (target === "codex") {
    pinnedTargetVersion = codex.PINNED_CODEX_VERSION;
    const out = codex.serializePaginated(session, {
      sessionId: canonicalId,
      cwd,
      timestamp,
      modelProvider: "openai",
    });
    bytes = out.bytes;
    dropped = out.dropped;
    targetPath = path.join(codexHome(), codex.rolloutRelativePath(canonicalId, timestamp));
    resumeCommand = `codex resume ${canonicalId}`;
  } else {
    // OpenCode: serialize to its export JSON and import via its own CLI
    const oc = opencode.serialize(session, { cwd, timestamp });
    const imported = opencode.importSession(oc.doc, cwd);
    pinnedTargetVersion = "opencode v2";
    targetSessionId = imported.sessionId;
    targetPath = opencode.opencodeDbPath();
    dropped = oc.dropped;
    resumeCommand = `opencode --session ${targetSessionId}`;
  }
  if (target !== "opencode") {
    writeAtomicNoOverwrite(targetPath, bytes);
  }

  let codexIndexed: SwitchResult["codexIndexed"];
  let claudeDesktopRecord: string | undefined;
  let claudeLocalSessionId: string | undefined;
  if (target === "codex") {
    const bin = findCodexBinary();
    if (!bin) codexIndexed = "no-codex-binary";
    else codexIndexed = (await reindexCodexThreads(bin)) ? "indexed" : "index-failed";
  } else {
    // Register in the Claude desktop app's session registry (no-op if not installed)
    const msTimes = session.events
      .map((e) => (e.timestamp ? Date.parse(e.timestamp) : NaN))
      .filter((n) => Number.isFinite(n));
    const firstUserText = session.events.find(
      (e) => e.kind === "message" && e.role === "user" && e.text,
    )?.text;
    const title = (session.title || firstUserText || "Untitled").replace(/\s+/g, " ").trim().slice(0, 80);
    const completedTurns = session.events.filter((e) => e.kind === "message" && e.role === "user").length;
    const reg = registerClaudeDesktopSession({
      cliSessionId: canonicalId,
      cwd,
      title,
      model: session.model && /claude/i.test(session.model) ? session.model : undefined,
      createdAtMs: msTimes[0] ?? Date.parse(timestamp),
      lastActivityAtMs: msTimes[msTimes.length - 1] ?? Date.parse(timestamp),
      completedTurns: Math.max(completedTurns, 1),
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
    resumeCommand,
    cwd,
    eventCount: session.events.length,
    rawRecordCount: session.rawRecordCount,
    dropped,
    sourceCliVersion: session.cliVersion,
    pinnedTargetVersion,
    ...(targetSessionId ? { targetSessionId } : {}),
    ...(codexIndexed ? { codexIndexed } : {}),
    ...(claudeDesktopRecord ? { claudeDesktopRecord } : {}),
    ...(claudeLocalSessionId ? { claudeLocalSessionId } : {}),
  };
}
