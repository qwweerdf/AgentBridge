// Open a switched session in the target agent: its desktop app (deep link) or a new terminal window.
// macOS + Windows (+ Linux best effort).

import { spawn, spawnSync } from "node:child_process";
import { findCodexBinary } from "./codexIndex.ts";
import { findOpencodeBinary } from "./opencode.ts";
import type { AgentFormat } from "./model.ts";

export interface OpenResult {
  ok: boolean;
  message: string;
}

function shQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

function winQuote(s: string): string {
  return `"${s.replaceAll('"', '""')}"`;
}

function resumeCommand(target: AgentFormat, sessionId: string, platform: NodeJS.Platform): string {
  if (target === "claude") return `claude --resume ${sessionId}`;
  if (target === "opencode") {
    const bin = findOpencodeBinary();
    if (!bin) return `opencode --session ${sessionId}`;
    return platform === "win32"
      ? `${winQuote(bin)} --session ${sessionId}`
      : `${shQuote(bin)} --session ${sessionId}`;
  }
  const bin = findCodexBinary();
  if (!bin) return `codex resume ${sessionId}`;
  return platform === "win32"
    ? `${winQuote(bin)} resume ${sessionId}`
    : `${shQuote(bin)} resume ${sessionId}`;
}

function escapeAppleScript(s: string): string {
  return s.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

/** Open a new terminal window that resumes the session in the target CLI. */
export function openInTerminal(target: AgentFormat, sessionId: string, cwd: string): OpenResult {
  const platform = process.platform;
  const cmd = resumeCommand(target, sessionId, platform);

  if (platform === "darwin") {
    const shellCmd = `cd ${shQuote(cwd)} && ${cmd}`;
    const script = `tell application "Terminal"\nactivate\ndo script "${escapeAppleScript(shellCmd)}"\nend tell`;
    const r = spawnSync("osascript", ["-e", script], { encoding: "utf8" });
    if (r.status !== 0) {
      return { ok: false, message: r.stderr?.trim() || "Could not open Terminal" };
    }
    return { ok: true, message: "Opened in Terminal" };
  }

  if (platform === "win32") {
    const ps = `Set-Location -LiteralPath '${cwd.replaceAll("'", "''")}'; ${cmd}`;
    try {
      const child = spawn("cmd.exe", ["/c", "start", "", "powershell.exe", "-NoExit", "-Command", ps], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      return { ok: true, message: "Opened in PowerShell" };
    } catch (e: any) {
      return { ok: false, message: e?.message || "Could not open PowerShell" };
    }
  }

  // linux: try common terminals
  const shellCmd = `cd ${shQuote(cwd)} && ${cmd}`;
  const candidates: [string, string[]][] = [
    ["x-terminal-emulator", ["-e", "bash", "-lc", shellCmd]],
    ["gnome-terminal", ["--", "bash", "-lc", shellCmd]],
    ["konsole", ["-e", "bash", "-lc", shellCmd]],
    ["xterm", ["-e", "bash", "-lc", shellCmd]],
  ];
  for (const [bin, args] of candidates) {
    try {
      const child = spawn(bin, args, { detached: true, stdio: "ignore" });
      child.unref();
      return { ok: true, message: `Opened in ${bin}` };
    } catch {
      // try next terminal
    }
  }
  return { ok: false, message: "No terminal emulator found" };
}

/**
 * Open the target agent's desktop app at the switched session.
 * - Codex desktop: codex://threads/<thread id>
 * - Claude desktop: claude://code/continue?session=<local_...> (the registry session id we wrote)
 */
export function openInApp(target: AgentFormat, sessionId: string, claudeLocalSessionId?: string): OpenResult {
  if (target === "opencode") {
    const plat = process.platform;
    if (plat === "darwin") {
      const r = spawnSync("open", ["-a", "OpenCode"], { encoding: "utf8" });
      if (r.status !== 0) return { ok: false, message: r.stderr?.trim() || "Could not open OpenCode" };
      return { ok: true, message: "Opened OpenCode" };
    }
    try {
      const child =
        plat === "win32"
          ? spawn("cmd.exe", ["/c", "start", "", "opencode://"], { detached: true, stdio: "ignore" })
          : spawn("xdg-open", ["opencode://"], { detached: true, stdio: "ignore" });
      child.unref();
      return { ok: true, message: "Opened OpenCode" };
    } catch (e: any) {
      return { ok: false, message: e?.message || "Could not open OpenCode" };
    }
  }
  let url: string;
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
      const child = spawn("cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore" });
      child.unref();
      return { ok: true, message: `Opened ${target === "codex" ? "Codex" : "Claude"}` };
    } catch (e: any) {
      return { ok: false, message: e?.message || "Could not open the app" };
    }
  }
  try {
    const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    child.unref();
    return { ok: true, message: `Opened ${target === "codex" ? "Codex" : "Claude"}` };
  } catch (e: any) {
    return { ok: false, message: e?.message || "Could not open the app" };
  }
}
