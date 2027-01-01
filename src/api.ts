// Programmatic API for the desktop app (and other embedders).
// Bundled by esbuild into dist/bridge-core.mjs.

import { discoverAll, type DiscoveredSession } from "./discovery.ts";
import { parseSource, switchSession, type SwitchResult } from "./migrate.ts";
import { openInApp, openInTerminal } from "./opener.ts";
import type { AgentFormat, Event, Session } from "./model.ts";

export { discoverAll, switchSession, openInApp, openInTerminal };
export type { DiscoveredSession, SwitchResult };

/** Agent registry: add an entry here when a new agent adapter lands. */
export interface AgentInfo {
  id: AgentFormat;
  label: string;
  short: string;
}

export const AGENTS: AgentInfo[] = [
  { id: "claude", label: "Claude Code", short: "Claude" },
  { id: "codex", label: "Codex", short: "Codex" },
  { id: "opencode", label: "OpenCode", short: "OpenCode" },
];

export interface PreviewEvent {
  kind: string;
  role?: string;
  text?: string;
  toolName?: string;
  ts?: string;
  isError?: boolean;
  /** Parallel tool calls made in one assistant step share this group id. */
  groupId?: string;
  /** Inline image (context event) or images embedded in a tool result. */
  imageUrl?: string;
  imageUrls?: string[];
}

export interface SessionPreview {
  title?: string;
  sessionId?: string;
  cwd?: string;
  startedAt?: string;
  model?: string;
  cliVersion?: string;
  counts: Record<string, number>;
  events: PreviewEvent[];
  totalEvents: number;
}

function toPreviewEvent(e: Event): PreviewEvent | undefined {
  if (e.kind === "message") {
    const text = (e.text ?? "").slice(0, 8000);
    if (!text) return undefined;
    return { kind: "message", role: e.role, text, ts: e.timestamp };
  }
  if (e.kind === "tool_call") {
    const gid = typeof e.payload.message_id === "string" ? e.payload.message_id : undefined;
    return { kind: "tool_call", toolName: e.toolName ?? "tool", ts: e.timestamp, ...(gid ? { groupId: gid } : {}) };
  }
  if (e.kind === "tool_result") {
    const blocks = Array.isArray(e.payload.content_blocks) ? e.payload.content_blocks : [];
    const imageUrls = blocks
      .filter((b: any) => b && b.type === "image" && typeof b.image_url === "string")
      .map((b: any) => b.image_url as string);
    return {
      kind: "tool_result",
      ts: e.timestamp,
      isError: e.payload.is_error === true,
      ...(imageUrls.length ? { imageUrls } : {}),
    };
  }
  if (
    e.kind === "context" &&
    e.payload.block_type === "image" &&
    typeof e.payload.image_url === "string"
  ) {
    return { kind: "image", role: e.role, imageUrl: e.payload.image_url, ts: e.timestamp };
  }
  return undefined;
}

export function previewSession(filePath: string, format: AgentFormat, limit = 200): SessionPreview {
  const session: Session = parseSource({ format, path: filePath });
  const counts: Record<string, number> = {};
  for (const e of session.events) counts[e.kind] = (counts[e.kind] ?? 0) + 1;
  const visible = session.events.map(toPreviewEvent).filter((e): e is PreviewEvent => !!e);
  return {
    title: session.title,
    sessionId: session.sessionId,
    cwd: session.cwd,
    startedAt: session.startedAt,
    model: session.model,
    cliVersion: session.cliVersion,
    counts,
    events: visible.slice(-limit),
    totalEvents: session.events.length,
  };
}

export async function switchTo(
  sourcePath: string,
  target: AgentFormat,
  cwd?: string,
): Promise<SwitchResult> {
  return switchSession(sourcePath, target, { cwd });
}
