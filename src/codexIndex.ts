// Make a newly written Codex rollout visible to the Codex desktop app.
//
// The desktop sidebar reads only ~/.codex/state_5.sqlite (thread index) and
// asks the app-server for threads with useStateDbOnly:true, so a rollout file
// dropped into ~/.codex/sessions/ is ignored until Codex's own indexer scans it.
// Running one `thread/list` request (useStateDbOnly:false) through the bundled
// app-server makes Codex index every new rollout. Best-effort: silently skipped
// when no codex binary can be found.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function findCodexBinary(): string | undefined {
  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) return process.env.CODEX_BIN;
  const exts = process.platform === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    for (const ext of exts) {
      const p = path.join(dir, "codex" + ext);
      try {
        fs.accessSync(p, fs.constants.X_OK);
        return p;
      } catch {
        // keep looking
      }
    }
  }
  // Codex desktop (inside the ChatGPT app on macOS) bundles its own CLI.
  const bundled = [
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
    path.join(os.homedir(), "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex"),
  ];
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

/** Ask Codex to re-scan rollouts into its thread index. Resolves true on success. */
export function reindexCodexThreads(bin: string, timeoutMs = 15_000): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(bin, ["app-server"], { stdio: ["pipe", "pipe", "ignore"] });
    let buf = "";
    let done = false;
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // already gone
      }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const send = (o: unknown): void => {
      try {
        child.stdin.write(JSON.stringify(o) + "\n");
      } catch {
        finish(false);
      }
    };
    child.on("error", () => finish(false));
    child.on("exit", () => finish(false));
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      for (;;) {
        const i = buf.indexOf("\n");
        if (i < 0) break;
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let v: any;
        try {
          v = JSON.parse(line);
        } catch {
          continue;
        }
        if (v.id === 1) {
          send({ jsonrpc: "2.0", method: "initialized", params: {} });
          // useStateDbOnly:false => local store scans JSONL rollouts and indexes new ones
          send({
            jsonrpc: "2.0",
            id: 2,
            method: "thread/list",
            params: { archived: false, limit: 200, useStateDbOnly: false },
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
      params: { clientInfo: { name: "agentbridge", version: "0.1.0" } },
    });
  });
}
