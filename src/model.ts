// Agent-neutral conversation model.
// Ported from https://github.com/xhluca/session-migrate (MIT, Copyright (c) xhluca),
// src/session_migrate/model.py.

export type AgentFormat = "claude" | "codex" | "opencode";
export type EventKind =
  | "message"
  | "tool_call"
  | "tool_result"
  | "thinking"
  | "compaction"
  | "context"
  | "opaque";
export type Role = "user" | "assistant" | "system" | "tool";

export interface Provenance {
  recordIndex: number;
  recordType?: string;
  sourceId?: string;
  blockIndex?: number;
}

export interface Event {
  kind: EventKind;
  provenance: Provenance;
  role?: Role;
  timestamp?: string;
  text?: string;
  toolName?: string;
  toolCallId?: string;
  payload: Record<string, any>;
}

export interface Session {
  sourceFormat: AgentFormat;
  sourcePath: string;
  sourceSha256: string;
  sessionId?: string;
  cwd?: string;
  startedAt?: string;
  cliVersion?: string;
  model?: string;
  title?: string;
  events: Event[];
  rawRecordCount: number;
  modelProvider?: string;
}

export interface JsonlRecord {
  index: number;
  lineNumber: number;
  value: Record<string, any>;
}

export class MigrateError extends Error {}
