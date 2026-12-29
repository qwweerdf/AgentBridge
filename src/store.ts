// Canonical (master) session store: ~/.agentbridge/sessions/<id>/
//   manifest.json  — AEX v0.1 metadata + lineage
//   events.jsonl   — one canonical Event per line
// Adapters always project from this master, never from another agent's output.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encodeJsonl, writeAtomicNoOverwrite } from "./jsonl.ts";
import type { Session } from "./model.ts";

export const AEX_VERSION = "0.1";

export function storeHome(): string {
  return process.env.AGENTBRIDGE_HOME || path.join(os.homedir(), ".agentbridge");
}

export interface Manifest {
  aex_version: string;
  id: string;
  created_at: string;
  source: {
    format: string;
    session_id?: string;
    path: string;
    sha256: string;
    cli_version?: string;
    model?: string;
    model_provider?: string;
  };
  cwd?: string;
  started_at?: string;
  title?: string;
  event_count: number;
  raw_record_count: number;
}

export function saveCanonical(id: string, session: Session): { dir: string; manifest: Manifest } {
  const dir = path.join(storeHome(), "sessions", id);
  const manifest: Manifest = {
    aex_version: AEX_VERSION,
    id,
    created_at: new Date().toISOString(),
    source: {
      format: session.sourceFormat,
      session_id: session.sessionId,
      path: session.sourcePath,
      sha256: session.sourceSha256,
      cli_version: session.cliVersion,
      model: session.model,
      model_provider: session.modelProvider,
    },
    cwd: session.cwd,
    started_at: session.startedAt,
    title: session.title,
    event_count: session.events.length,
    raw_record_count: session.rawRecordCount,
  };
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeAtomicNoOverwrite(path.join(dir, "events.jsonl"), encodeJsonl(session.events));
  writeAtomicNoOverwrite(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return { dir, manifest };
}
