// Strict JSONL input and atomic no-overwrite output.
// Ported from session-migrate src/session_migrate/jsonl.py (MIT).

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { MigrateError, type JsonlRecord } from "./model.ts";

const MAX_RECORD_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_RECORDS = 100_000;

export function iterJsonl(file: string): JsonlRecord[] {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch (e: any) {
    throw new MigrateError(`cannot open session file ${file}: ${e.message}`);
  }
  if (stat.size > MAX_TOTAL_BYTES) {
    throw new MigrateError(`session file exceeds the ${MAX_TOTAL_BYTES}-byte total safety limit`);
  }
  let text: string;
  try {
    const raw = fs.readFileSync(file);
    // Codex compresses older rollouts as zstd (.jsonl.zst)
    const isZstd = raw.length >= 4 && raw[0] === 0x28 && raw[1] === 0xb5 && raw[2] === 0x2f && raw[3] === 0xfd;
    if (isZstd && typeof (zlib as any).zstdDecompressSync !== "function") {
      throw new MigrateError(
        `compressed session file ${file} needs Node.js >= 22.15 (zstd support); please upgrade Node`,
      );
    }
    text = (isZstd ? (zlib as any).zstdDecompressSync(raw) : raw).toString("utf8");
  } catch (e: any) {
    throw new MigrateError(`cannot open session file ${file}: ${e.message}`);
  }
  const records: JsonlRecord[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const lineNumber = i + 1;
    const raw = lines[i];
    const stripped = raw.trim();
    if (!stripped) continue;
    if (Buffer.byteLength(raw, "utf8") > MAX_RECORD_BYTES) {
      throw new MigrateError(
        `session record at line ${lineNumber} exceeds the ${MAX_RECORD_BYTES}-byte safety limit`,
      );
    }
    let value: unknown;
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
    records.push({ index: records.length, lineNumber, value: value as Record<string, any> });
  }
  return records;
}

export function fileSha256(file: string): string {
  const hash = createHash("sha256");
  hash.update(fs.readFileSync(file));
  return hash.digest("hex");
}

export function encodeJsonl(records: Record<string, any>[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + (records.length ? "\n" : "");
}

function mkdirPrivate(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Write atomically; refuses to overwrite an existing target file. */
export function writeAtomicNoOverwrite(target: string, data: string): void {
  const dest = path.resolve(target);
  if (fs.existsSync(dest)) {
    throw new MigrateError(`refusing to overwrite existing target: ${dest}`);
  }
  mkdirPrivate(path.dirname(dest));
  const tmp = path.join(
    path.dirname(dest),
    `.${path.basename(dest)}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(tmp, dest);
  } catch (e: any) {
    fs.rmSync(tmp, { force: true });
    if (e.code === "EEXIST") {
      throw new MigrateError(`refusing to overwrite existing target: ${dest}`);
    }
    throw new MigrateError(`cannot write target session ${dest}: ${e.message}`);
  }
  fs.rmSync(tmp, { force: true });
  try {
    const dfd = fs.openSync(path.dirname(dest), "r");
    try {
      fs.fsyncSync(dfd);
    } finally {
      fs.closeSync(dfd);
    }
  } catch {
    // directory fsync is not supported on Windows; data is already fsynced
  }
}
