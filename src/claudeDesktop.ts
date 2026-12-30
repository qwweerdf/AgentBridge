// Make a Claude Code transcript visible in the Claude desktop app (Code tab).
//
// The desktop app does not list ~/.claude/projects directly. It keeps a session
// registry at
//   <userData>/claude-code-sessions/<profile>/<org>/local_<uuid>.json
// where each record has `cliSessionId` pointing at
//   ~/.claude/projects/<encoded cwd>/<cliSessionId>.jsonl
// Writing a registry record (cloned from the newest existing record when there
// is one, so app-version fields stay current) makes the session appear.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeAtomicNoOverwrite } from "./jsonl.ts";

function userDataDirs(): string[] {
  const home = os.homedir();
  const names = ["Claude-3p", "Claude"];
  if (process.platform === "darwin") {
    return names.map((n) => path.join(home, "Library", "Application Support", n));
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    return names.map((n) => path.join(appData, n));
  }
  return names.map((n) => path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), n));
}

function safeReaddir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function isLocalRecord(name: string): boolean {
  return name.startsWith("local_") && name.endsWith(".json");
}

interface Registry {
  dir: string;
  template?: Record<string, any>;
}

/** Locate the active claude-code-sessions/<profile>/<org>/ directory and a template record. */
function findRegistry(): Registry | undefined {
  let fallback: Registry | undefined;
  for (const userData of userDataDirs()) {
    const root = path.join(userData, "claude-code-sessions");
    for (const profile of safeReaddir(root)) {
      if (!profile.isDirectory()) continue;
      const profileDir = path.join(root, profile.name);
      for (const org of safeReaddir(profileDir)) {
        if (!org.isDirectory()) continue;
        const dir = path.join(profileDir, org.name);
        const records = safeReaddir(dir)
          .filter((e) => e.isFile() && isLocalRecord(e.name))
          .map((e) => {
            const p = path.join(dir, e.name);
            return { path: p, mtimeMs: fs.statSync(p).mtimeMs };
          })
          .sort((a, b) => b.mtimeMs - a.mtimeMs);
        if (records.length > 0) {
          try {
            const template = JSON.parse(fs.readFileSync(records[0].path, "utf8"));
            return { dir, template };
          } catch {
            // unreadable template; try next
          }
        }
        if (!fallback) {
          // empty registry (first desktop Code session): use the profile-origin marker dir
          const originFile = path.join(profileDir, `${org.name}.profile-origin.json`);
          if (fs.existsSync(originFile)) fallback = { dir };
        }
      }
    }
  }
  return fallback;
}

export interface ClaudeDesktopRecord {
  cliSessionId: string;
  cwd: string;
  title: string;
  model?: string;
  createdAtMs: number;
  lastActivityAtMs: number;
  completedTurns: number;
}

export function registerClaudeDesktopSession(rec: ClaudeDesktopRecord): { file: string; sessionId: string } | undefined {
  const registry = findRegistry();
  if (!registry) return undefined;
  const now = Date.now();
  const base: Record<string, any> = registry.template
    ? structuredClone(registry.template)
    : {
        effort: "high",
        titleSource: "auto",
        permissionMode: "acceptEdits",
        enabledMcpTools: {
          "local:mcp-registry:search_mcp_registry": false,
          "local:mcp-registry:suggest_connectors": false,
          "local:plugins:suggest_plugin_install": false,
          "local:plugins:search_plugins": false,
          "local:plugins:list_plugins": false,
        },
        remoteMcpServersConfig: [],
        lastSpawnRootDetected: false,
        alwaysAllowedReasons: [],
        sessionPermissionUpdates: [],
        classifierSummaryEnabled: false,
      };
  const localId = `local_${randomUUID()}`;
  const record: Record<string, any> = {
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
    completedTurns: rec.completedTurns,
  };
  const file = path.join(registry.dir, `${localId}.json`);
  writeAtomicNoOverwrite(file, JSON.stringify(record) + "\n");
  return { file, sessionId: localId };
}
