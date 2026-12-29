// Programmatic API for the desktop app (and other embedders).
// Bundled by esbuild into dist/bridge-core.mjs.

import { discoverAll, type DiscoveredSession } from "./discovery.ts";
import { parseSource, switchSession, type SwitchResult } from "./migrate.ts";
import type { AgentFormat, Event, Session } from "./model.ts";

export { discoverAll, switchSession };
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
];

export interface PreviewEvent {
  kind: string;
  role?: string;
  text?: string;
  toolName?: string;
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
    const text = (e.text ?? "").slice(0, 4000);
    if (!text) return undefined;
    return { kind: "message", role: e.role, text };
  }
  if (e.kind === "tool_call") {
    return { kind: "tool_call", role: "assistant", toolName: e.toolName ?? "tool" };
  }
  return undefined;
}

export function previewSession(filePath: string, format: AgentFormat, limit = 30): SessionPreview {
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
