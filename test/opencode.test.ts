import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";
import * as opencode from "../src/opencode.ts";
import type { Session } from "../src/model.ts";

const requireCjs = createRequire(import.meta.url);
const { DatabaseSync } = requireCjs("node:sqlite");

function makeDb(sessionRow: Record<string, any>, messages: Record<string, any>[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-test-"));
  const dbPath = path.join(dir, "opencode.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    create table session_v2 (id text, parent_id text, title text, directory text, version text, model text,
      time_created integer, time_updated integer);
    create table session_message (id text, session_id text, type text, seq integer, time_created integer,
      time_updated integer, data text);
  `);
  db.prepare(
    "insert into session_v2 (id,parent_id,title,directory,version,model,time_created,time_updated) values (?,?,?,?,?,?,?,?)",
  ).run(
    sessionRow.id,
    null,
    sessionRow.title,
    sessionRow.directory,
    "2.7.0",
    JSON.stringify({ id: "m1", providerID: "p1" }),
    1700000000000,
    1700000100000,
  );
  const ins = db.prepare(
    "insert into session_message (id,session_id,type,seq,time_created,time_updated,data) values (?,?,?,?,?,?,?)",
  );
  messages.forEach((m, i) => ins.run(m.id, sessionRow.id, m.type, i + 1, 1700000000000 + i * 1000, 1700000000000 + i * 1000, JSON.stringify(m.data)));
  db.close();
  return dbPath;
}

test("parse opencode session: user, assistant text, reasoning, tool + result", () => {
  const dbPath = makeDb({ id: "ses_test1", title: "Test title", directory: "/work" }, [
    {
      id: "msg_u",
      type: "user",
      data: { text: "hello", files: [], metadata: { attachments: [] } },
    },
    {
      id: "msg_a",
      type: "assistant",
      data: {
        time: { created: 1 },
        content: [
          { type: "reasoning", text: "hmm" },
          { type: "text", text: "doing it" },
          { type: "tool", id: "call_1", name: "bash", state: { status: "completed", input: { command: "ls" }, content: [{ type: "text", text: "file.txt" }] } },
          { type: "tool", id: "call_2", name: "read", state: { status: "error", input: { path: "x" }, content: [{ type: "text", text: "nope" }] } },
        ],
      },
    },
    { id: "msg_idle", type: "idle", data: { outcome: "succeeded" } },
  ]);
  process.env.OPENCODE_DB = dbPath;
  try {
    const s = opencode.parse("opencode:ses_test1");
    assert.equal(s.sourceFormat, "opencode");
    assert.equal(s.sessionId, "ses_test1");
    assert.equal(s.cwd, "/work");
    assert.equal(s.title, "Test title");
    assert.equal(s.model, "m1");
    const kinds = s.events.map((e) => e.kind);
    assert.deepEqual(kinds, ["message", "thinking", "message", "tool_call", "tool_result", "tool_call", "tool_result"]);
    assert.equal(s.events[0].text, "hello");
    const tc = s.events[3];
    assert.equal(tc.toolName, "bash");
    assert.equal(tc.toolCallId, "call_1");
    const tr = s.events[4];
    assert.equal(tr.text, "file.txt");
    assert.equal(tr.payload.is_error, false);
    assert.equal(s.events[6].payload.is_error, true);
  } finally {
    delete process.env.OPENCODE_DB;
  }
});

test("serialize canonical session into OpenCode import document", () => {
  const session: Session = {
    sourceFormat: "claude",
    sourcePath: "/x",
    sourceSha256: "0",
    cwd: "/work",
    title: "My chat",
    startedAt: "2026-12-01T10:00:00.000Z",
    events: [
      { kind: "message", role: "user", text: "hi there", timestamp: "2026-12-01T10:00:00.000Z", payload: {}, provenance: { recordIndex: 0 } },
      { kind: "context", role: "user", timestamp: "2026-12-01T10:00:00.000Z", payload: { block_type: "image", image_url: "data:image/png;base64,AAAA" }, provenance: { recordIndex: 0, blockIndex: 1 } },
      { kind: "thinking", role: "assistant", timestamp: "2026-12-01T10:00:01.000Z", payload: {}, provenance: { recordIndex: 1 } },
      { kind: "tool_call", role: "assistant", toolName: "Bash", toolCallId: "call_9", timestamp: "2026-12-01T10:00:01.000Z", payload: { input: { command: "pwd" } }, provenance: { recordIndex: 1 } },
      { kind: "tool_result", role: "tool", toolCallId: "call_9", text: "/work", timestamp: "2026-12-01T10:00:02.000Z", payload: { is_error: false, content_blocks: [{ type: "text", text: "/work" }] }, provenance: { recordIndex: 2 } },
      { kind: "message", role: "assistant", text: "done", timestamp: "2026-12-01T10:00:03.000Z", payload: {}, provenance: { recordIndex: 3 } },
      { kind: "opaque", payload: { reason: "x" }, provenance: { recordIndex: 4 } },
    ],
    rawRecordCount: 5,
  };
  const out = opencode.serialize(session, {
    cwd: "/work",
    timestamp: "2026-12-01T10:05:00.000Z",
    model: { id: "m1", providerID: "p1", variant: "default" },
  });
  assert.match(out.sessionId, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  assert.equal(out.doc.info.id, out.sessionId);
  assert.equal(out.doc.info.title, "My chat");
  assert.equal(out.doc.info.location.directory, "/work");
  const msgs = out.doc.messages;
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].type, "user");
  assert.equal(msgs[0].text, "hi there");
  assert.equal(msgs[0].files[0].uri, "data:image/png;base64,AAAA");
  assert.equal(msgs[1].type, "assistant");
  assert.deepEqual(msgs[1].content.map((b: any) => b.type), ["reasoning", "tool", "text"]);
  const tool = msgs[1].content[1];
  assert.equal(tool.id, "call_9");
  assert.equal(tool.name, "Bash");
  assert.deepEqual(tool.state.input, { command: "pwd" });
  assert.deepEqual(tool.state.content, [{ type: "text", text: "/work" }]);
  assert.equal(tool.state.status, "completed");
  assert.equal(out.dropped["opaque:x"], 1);
});
