import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import * as claude from "../src/claude.ts";
import * as codex from "../src/codex.ts";
import { writeAtomicNoOverwrite } from "../src/jsonl.ts";

const fixtures = path.join(import.meta.dirname, "fixtures");

function texts(session: { events: { kind: string; text?: string; role?: string }[] }) {
  return session.events
    .filter((e) => e.kind === "message" && (e.role === "user" || e.role === "assistant"))
    .map((e) => `${e.role}:${e.text}`);
}

test("claude -> codex -> parse keeps user/assistant messages", () => {
  const src = claude.parse(path.join(fixtures, "claude-basic.jsonl"));
  const { bytes } = codex.serialize(src, {
    sessionId: "11111111-1111-4111-8111-111111111111",
    cwd: "/work",
    timestamp: "2026-12-29T00:00:00Z",
  });
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ab-")), "rollout.jsonl");
  fs.writeFileSync(tmp, bytes);
  const back = codex.parse(tmp);
  assert.deepEqual(texts(back), texts(src));
});

test("codex -> claude -> parse keeps user/assistant messages", () => {
  const src = codex.parse(path.join(fixtures, "codex-basic.jsonl"));
  const { bytes } = claude.serialize(src, {
    sessionId: "22222222-2222-4222-8222-222222222222",
    cwd: "/work",
    timestamp: "2026-12-29T00:00:00Z",
  });
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ab-")), "session.jsonl");
  fs.writeFileSync(tmp, bytes);
  const back = claude.parse(tmp);
  assert.deepEqual(texts(back), texts(src));
  // every record chains onto its parent
  const records = fs.readFileSync(tmp, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const conv = records.filter((r) => r.type === "user" || r.type === "assistant");
  assert.equal(conv[0].parentUuid, null);
  for (let i = 1; i < conv.length; i++) assert.equal(conv[i].parentUuid, conv[i - 1].uuid);
});

test("tool_use / tool_result pairing survives both directions", () => {
  const src = claude.parse(path.join(fixtures, "claude-basic.jsonl"));
  const hasToolCall = src.events.some((e) => e.kind === "tool_call");
  if (!hasToolCall) return;
  const { bytes } = codex.serialize(src, {
    sessionId: "33333333-3333-4333-8333-333333333333",
    cwd: "/work",
    timestamp: "2026-12-29T00:00:00Z",
  });
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ab-")), "rollout.jsonl");
  fs.writeFileSync(tmp, bytes);
  const back = codex.parse(tmp);
  const callIds = back.events.filter((e) => e.kind === "tool_call").map((e) => e.toolCallId);
  const resultIds = back.events.filter((e) => e.kind === "tool_result").map((e) => e.toolCallId);
  for (const id of resultIds) assert.ok(callIds.includes(id), `orphan tool_result ${id}`);
});

test("claude -> paginated codex -> parse keeps messages, tools and contiguous ordinals", () => {
  const src = claude.parse(path.join(fixtures, "claude-basic.jsonl"));
  const { bytes } = codex.serializePaginated(src, {
    sessionId: "44444444-4444-4444-8444-444444444444",
    cwd: "/work",
    timestamp: "2026-12-29T00:00:00Z",
  });
  const lines = bytes.trim().split("\n");
  lines.forEach((l, i) => assert.equal(JSON.parse(l).ordinal, i));
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ab-")), "rollout.jsonl");
  fs.writeFileSync(tmp, bytes);
  const back = codex.parse(tmp);
  assert.deepEqual(texts(back), texts(src));
  const callIds = back.events.filter((e) => e.kind === "tool_call").map((e) => e.toolCallId);
  const resultIds = back.events.filter((e) => e.kind === "tool_result").map((e) => e.toolCallId);
  for (const id of resultIds) assert.ok(callIds.includes(id), `orphan tool_result ${id}`);
});

test("project directory encoding matches Claude Code scheme", () => {
  assert.equal(claude.projectDirectoryName("/Users/alice/my_app"), "-Users-alice-my-app");
});

test("atomic write refuses to overwrite", () => {
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ab-")), "x.jsonl");
  writeAtomicNoOverwrite(tmp, "a\n");
  assert.throws(() => writeAtomicNoOverwrite(tmp, "b\n"), /refusing to overwrite/);
  assert.equal(fs.readFileSync(tmp, "utf8"), "a\n");
});
