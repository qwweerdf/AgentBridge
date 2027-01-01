#!/usr/bin/env node
// bridge — move AI coding agent sessions between agents via a canonical AEX master copy.

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { findCodexBinary } from "./codexIndex.ts";
import { findOpencodeBinary } from "./opencode.ts";
import { discoverAll, type DiscoveredSession } from "./discovery.ts";
import { switchSession } from "./migrate.ts";
import { MigrateError, type AgentFormat } from "./model.ts";

function hasBinary(name: string): boolean {
  const exts =
    process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    for (const ext of exts) {
      try {
        fs.accessSync(path.join(dir, name + ext), fs.constants.X_OK);
        return true;
      } catch {
        // keep looking
      }
    }
  }
  return false;
}

const HELP = `bridge — move sessions between Claude Code and Codex

Usage:
  bridge list [--json]
  bridge switch <session-id | id-prefix | path> --to <claude|codex|opencode> [--cwd <dir>] [--json]
  bridge --help

How it works:
  switch parses the source session into a canonical AEX copy under ~/.agentbridge/sessions/<id>/,
  then projects that copy into a NEW native session for the target agent (never overwrites).
  The printed command resumes the session in the target agent.
`;

function humanSize(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

function fmtTime(iso: string): string {
  return iso.replace("T", " ").slice(0, 16);
}

function printList(sessions: DiscoveredSession[]): void {
  if (sessions.length === 0) {
    console.log("No sessions found.");
    return;
  }
  for (const s of sessions) {
    console.log(s.title || "(no title)");
    const cwd = s.cwd ? `  ${s.cwd}` : "";
    console.log(
      `  ${s.sessionId}  ${s.format.padEnd(6)}  ${fmtTime(s.mtime)}  ${humanSize(s.size).padStart(7)}${cwd}`,
    );
  }
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      to: { type: "string" },
      cwd: { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const cmd = positionals[0];

  if (values.help || !cmd || cmd === "help") {
    console.log(HELP);
    return;
  }

  if (cmd === "list") {
    const sessions = discoverAll();
    if (values.json) console.log(JSON.stringify(sessions, null, 2));
    else printList(sessions);
    return;
  }

  if (cmd === "switch") {
    const arg = positionals[1];
    if (!arg) throw new MigrateError("switch needs a session id, id prefix, or file path");
    const target = values.to;
    if (target !== "claude" && target !== "codex" && target !== "opencode") {
      throw new MigrateError("--to must be claude, codex or opencode");
    }
    const result = await switchSession(arg, target as AgentFormat, { cwd: values.cwd });
    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(`Switched ${result.source.format} -> ${result.target}`);
    console.log(`  canonical (AEX):  ${result.canonicalId}`);
    console.log(`  stored at:        ${result.canonicalDir}`);
    console.log(`  new ${result.target.padEnd(6)} file:    ${result.targetPath}`);
    console.log(`  cwd:              ${result.cwd}`);
    console.log(`  events:           ${result.eventCount} (from ${result.rawRecordCount} native records)`);
    console.log(`  source version:   ${result.sourceCliVersion ?? "unknown"} -> target profile ${result.pinnedTargetVersion}`);
    const droppedKeys = Object.keys(result.dropped);
    if (droppedKeys.length) {
      console.log("  not carried over (loss report):");
      for (const k of droppedKeys) console.log(`    - ${k}: ${result.dropped[k]}`);
    } else {
      console.log("  not carried over: nothing");
    }
    if (result.target === "claude") {
      console.log(
        result.claudeDesktopRecord
          ? `  claude desktop:   registered (restart the Claude app to see it in the Code tab)`
          : "  claude desktop:   no desktop registry found, skipped",
      );
    }
    if (result.target === "codex") {
      console.log(
        result.codexIndexed === "indexed"
          ? "  codex index:      registered (restart the Codex app if it is open)"
          : `  codex index:      ${result.codexIndexed === "no-codex-binary" ? "skipped (no codex binary found)" : "FAILED — restart Codex or run the bundled codex once"}`,
      );
    }
    console.log(`\nContinue in ${result.target}:`);
    const resumeBin =
      result.target === "codex"
        ? findCodexBinary()
        : result.target === "opencode"
          ? findOpencodeBinary()
          : hasBinary("claude")
            ? "claude"
            : undefined;
    if (resumeBin) {
      const bin =
        resumeBin === "codex" || resumeBin === "claude" || resumeBin === "opencode"
          ? resumeBin
          : JSON.stringify(resumeBin);
      const args = result.resumeCommand.split(" ").slice(1).join(" ");
      console.log(`  cd ${JSON.stringify(result.cwd)} && ${bin} ${args}`);
      if (result.target === "codex" && !hasBinary("codex")) {
        console.log(`  (using the codex CLI bundled with the Codex app)`);
      }
      if (result.target === "opencode" && !hasBinary("opencode")) {
        console.log(`  (using the opencode CLI bundled with the OpenCode app)`);
      }
    } else if (result.target === "codex") {
      console.log(`  Restart the Codex app; the session should appear in the sidebar (${result.canonicalId}).`);
    } else {
      console.log(`  claude CLI not found. Open Claude Code and resume session ${result.canonicalId}`);
    }
    return;
  }

  throw new MigrateError(`unknown command "${cmd}". Try: bridge --help`);
}

try {
  await main();
} catch (e) {
  if (e instanceof MigrateError) {
    console.error(`error: ${e.message}`);
    process.exit(1);
  }
  throw e;
}
