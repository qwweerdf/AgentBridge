// Claude Code JSONL reader and conservative native writer.
// Ported from session-migrate src/session_migrate/formats/claude.py (MIT).

import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  claudeSourceFromImageUrl,
  contentText,
  imageUrlFromClaudeSource,
  isObj,
  obj,
  str,
  utcNow,
  validRfc3339,
} from "./common.ts";
import { encodeJsonl, fileSha256, iterJsonl } from "./jsonl.ts";
import {
  MigrateError,
  type Event,
  type JsonlRecord,
  type Provenance,
  type Role,
  type Session,
} from "./model.ts";

export const PINNED_CLAUDE_VERSION = "2.1.209";
const TITLE_TYPES: Record<string, string> = { "custom-title": "customTitle", "ai-title": "aiTitle" };

type Dropped = Record<string, number>;
function bump(d: Dropped, key: string, n = 1): void {
  d[key] = (d[key] ?? 0) + n;
}

function provenance(record: JsonlRecord, blockIndex?: number): Provenance {
  const p: Provenance = { recordIndex: record.index };
  const recordType = str(record.value.type);
  if (recordType) p.recordType = recordType;
  const sourceId = str(record.value.uuid);
  if (sourceId) p.sourceId = sourceId;
  if (blockIndex !== undefined) p.blockIndex = blockIndex;
  return p;
}

function opaqueEvent(record: JsonlRecord, reason: string): Event {
  const e: Event = { kind: "opaque", provenance: provenance(record), payload: { reason } };
  const ts = str(record.value.timestamp);
  if (ts) e.timestamp = ts;
  return e;
}

export function parse(file: string): Session {
  const records = iterJsonl(file);
  const selectedRecords = activeConversationRecords(records);
  const selected = new Set(selectedRecords.map((r) => r.index));
  const selectedSessionIds = new Set<string>();
  for (const record of selectedRecords) {
    const sid = str(record.value.sessionId);
    if (sid) selectedSessionIds.add(sid);
  }
  if (selectedSessionIds.size > 1) {
    throw new MigrateError("Claude active graph contains mixed sessionId values");
  }
  const selectedCompactionSummaries = new Set<string>();
  for (const record of selectedRecords) {
    if (record.value.isCompactSummary === true) {
      const p = str(record.value.parentUuid);
      if (p) selectedCompactionSummaries.add(p);
    }
  }
  const selectedBoundaries = new Map<string, Record<string, any>>();
  for (const record of selectedRecords) {
    if (
      record.value.type === "system" &&
      record.value.subtype === "compact_boundary" &&
      str(record.value.uuid)
    ) {
      selectedBoundaries.set(str(record.value.uuid)!, record.value);
    }
  }

  const events: Event[] = [];
  let sessionId: string | undefined;
  let cwd: string | undefined;
  let startedAt: string | undefined;
  let cliVersion: string | undefined;
  let model: string | undefined;
  let customTitle: string | undefined;
  let aiTitle: string | undefined;

  for (const record of records) {
    const value = record.value;
    const recordType = str(value.type);
    sessionId = sessionId || str(value.sessionId);
    cwd = cwd || str(value.cwd);
    startedAt = startedAt || str(value.timestamp);
    cliVersion = cliVersion || str(value.version);
    const titleField = recordType ? TITLE_TYPES[recordType] : undefined;
    if (titleField) {
      const title = str(value[titleField]);
      if (title && recordType === "custom-title") customTitle = title;
      else if (title) aiTitle = title;
    }
  }

  // Conversation semantics follow the UUID graph, not physical JSONL order.
  for (const record of selectedRecords) {
    const value = record.value;
    const recordType = str(value.type);
    if (recordType === "system" && value.subtype === "compact_boundary") {
      if (selectedCompactionSummaries.has(str(value.uuid) ?? "")) continue;
      const ev: Event = {
        kind: "compaction",
        provenance: provenance(record),
        payload: { source_subtype: "compact_boundary" },
      };
      const ts = str(value.timestamp);
      if (ts) ev.timestamp = ts;
      events.push(ev);
      continue;
    }
    if (recordType !== "user" && recordType !== "assistant") {
      if (recordType !== "last-prompt" && recordType !== "queue-operation") {
        events.push(opaqueEvent(record, "active_graph_metadata_record"));
      }
      continue;
    }
    const message = obj(value.message);
    if (value.isCompactSummary === true) {
      const boundary = selectedBoundaries.get(str(value.parentUuid) ?? "");
      const ev: Event = {
        kind: "compaction",
        role: "system",
        provenance: provenance(record),
        payload: {
          source_subtype: "compact_summary",
          has_boundary_metadata: !!(boundary && isObj(boundary.compactMetadata)),
        },
      };
      const text = contentText(message.content);
      if (text) ev.text = text;
      const ts = str(value.timestamp);
      if (ts) ev.timestamp = ts;
      events.push(ev);
      continue;
    }
    if (value.isMeta === true) {
      events.push(opaqueEvent(record, "active_graph_metadata_record"));
      continue;
    }
    const roleName = str(message.role) || recordType;
    let role: Role;
    if (roleName === "assistant") role = "assistant";
    else if (roleName === "user") role = "user";
    else {
      events.push(opaqueEvent(record, "privileged_or_unknown_message_role"));
      continue;
    }
    if (role === "assistant") model = model || str(message.model);
    events.push(...eventsFromContent(record, role, message.content, str(message.id)));
    if (value.toolUseResult !== undefined && value.toolUseResult !== null) {
      events.push(opaqueEvent(record, "top_level_tool_result_metadata"));
    } else if (value.sourceToolAssistantUUID) {
      events.push(opaqueEvent(record, "top_level_tool_result_metadata"));
    }
  }

  for (const record of records) {
    if (selected.has(record.index)) continue;
    const value = record.value;
    const recordType = str(value.type);
    if ((recordType === "user" || recordType === "assistant") && isObj(value.message)) {
      events.push(opaqueEvent(record, "inactive_or_metadata_conversation_record"));
    } else if (
      !(recordType && recordType in TITLE_TYPES) &&
      recordType !== "last-prompt" &&
      recordType !== "queue-operation"
    ) {
      events.push(opaqueEvent(record, "non_conversation_record"));
    }
  }

  return {
    sourceFormat: "claude",
    sourcePath: path.resolve(file),
    sourceSha256: fileSha256(file),
    sessionId,
    cwd: cwd ? path.resolve(cwd) : undefined,
    startedAt,
    cliVersion,
    model,
    title: customTitle || aiTitle,
    events,
    rawRecordCount: records.length,
    modelProvider: "anthropic",
  };
}

export function serialize(
  session: Session,
  opts: { sessionId: string; cwd: string; cliVersion?: string; model?: string; timestamp?: string },
): { bytes: string; dropped: Dropped } {
  const { sessionId, cwd } = opts;
  const cliVersion = opts.cliVersion ?? PINNED_CLAUDE_VERSION;
  const fallbackTimestamp =
    validRfc3339(opts.timestamp) ?? validRfc3339(session.startedAt) ?? utcNow();
  const targetModel = opts.model || session.model || "unknown";
  const emitted: Record<string, any>[] = [];
  const dropped: Dropped = {};
  let parentUuid: string | null = null;
  let pendingRole: Role | null = null;
  let pendingBlocks: Record<string, any>[] = [];
  let pendingTimestamp: string | null = null;
  let pendingSourceRecord: number | null = null;
  const generatedToolIds: string[] = [];
  const seenToolCallIds = new Set<string>();
  const seenToolResultIds = new Set<string>();

  const flush = (): void => {
    if (pendingRole === null || pendingBlocks.length === 0) {
      pendingRole = null;
      pendingBlocks = [];
      pendingTimestamp = null;
      pendingSourceRecord = null;
      return;
    }
    const recordUuid = randomUUID();
    const recordTimestamp = pendingTimestamp ?? fallbackTimestamp;
    const common: Record<string, any> = {
      parentUuid,
      isSidechain: false,
      userType: "external",
      cwd,
      sessionId,
      version: cliVersion,
      gitBranch: "",
      uuid: recordUuid,
      timestamp: recordTimestamp,
    };
    if (pendingRole === "user") {
      const content =
        pendingBlocks.length === 1 && pendingBlocks[0].type === "text"
          ? String(pendingBlocks[0].text ?? "")
          : pendingBlocks;
      Object.assign(common, {
        type: "user",
        message: { role: "user", content },
      });
    } else {
      Object.assign(common, {
        type: "assistant",
        message: {
          id: `msg_agentbridge_${randomUUID().replaceAll("-", "")}`,
          type: "message",
          role: "assistant",
          model: targetModel,
          content: pendingBlocks,
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: {
            input_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0,
          },
        },
        requestId: `req_agentbridge_${randomUUID().replaceAll("-", "")}`,
      });
    }
    emitted.push(common);
    parentUuid = recordUuid;
    pendingRole = null;
    pendingBlocks = [];
    pendingTimestamp = null;
    pendingSourceRecord = null;
  };

  for (const event of session.events) {
    let targetRole: Role | null = null;
    let block: Record<string, any> | null = null;
    if (
      event.kind === "message" &&
      event.text &&
      (event.role === "user" || event.role === "assistant")
    ) {
      if (event.payload.ui_only_projection === true) bump(dropped, "message:ui_only_projection");
      targetRole = event.role;
      block = { type: "text", text: event.text };
    } else if (event.kind === "tool_call") {
      targetRole = "assistant";
      let toolCallId = event.toolCallId;
      if (!toolCallId) {
        toolCallId = `toolu_agentbridge_${randomUUID().replaceAll("-", "")}`;
        generatedToolIds.push(toolCallId);
        bump(dropped, "tool_call:missing_id");
      }
      let toolName = event.toolName;
      if (!toolName) {
        toolName = "unknown_tool";
        bump(dropped, "tool_call:missing_name");
      }
      let toolInput = event.payload.input ?? {};
      if (!isObj(toolInput)) {
        toolInput = { input: toolInput };
        bump(dropped, "tool_call:non_object_input");
      }
      if (event.payload.namespace) bump(dropped, "tool_call:namespace");
      if (seenToolCallIds.has(toolCallId)) bump(dropped, "tool_call:duplicate_id");
      seenToolCallIds.add(toolCallId);
      block = { type: "tool_use", id: toolCallId, name: toolName, input: toolInput };
    } else if (event.kind === "tool_result") {
      targetRole = "user";
      const sourceToolCallId = event.toolCallId;
      let toolCallId = sourceToolCallId;
      if (!toolCallId) {
        toolCallId =
          generatedToolIds.shift() ?? `toolu_missing_${randomUUID().replaceAll("-", "")}`;
        bump(dropped, "tool_result:missing_id");
      } else if (!seenToolCallIds.has(toolCallId)) {
        bump(dropped, "tool_result:orphan_id");
      }
      if (sourceToolCallId && seenToolResultIds.has(sourceToolCallId)) {
        bump(dropped, "tool_result:duplicate_id");
      }
      if (sourceToolCallId) seenToolResultIds.add(sourceToolCallId);
      const [resultContent, omitted] = claudeToolResultContent(event);
      for (const [k, v] of Object.entries(omitted)) bump(dropped, k, v);
      block = {
        type: "tool_result",
        tool_use_id: toolCallId,
        content: resultContent,
        is_error: Boolean(event.payload.is_error ?? false),
      };
    } else if (
      event.kind === "context" &&
      event.payload.block_type === "image" &&
      event.role === "user"
    ) {
      targetRole = "user";
      const source = claudeSourceFromImageUrl(event.payload.image_url);
      if (source) block = { type: "image", source };
      else bump(dropped, "context:image");
    } else {
      bump(dropped, omissionKey(event));
    }

    if (block === null || targetRole === null) continue;
    if (
      pendingRole !== null &&
      (pendingRole !== targetRole || pendingSourceRecord !== event.provenance.recordIndex)
    ) {
      flush();
    }
    pendingRole = targetRole;
    pendingSourceRecord = event.provenance.recordIndex;
    const eventTimestamp = validRfc3339(event.timestamp);
    if (event.timestamp && !eventTimestamp) bump(dropped, "timestamp:invalid");
    pendingTimestamp = pendingTimestamp || eventTimestamp || null;
    pendingBlocks.push(block);
  }
  flush();

  if (session.title) {
    emitted.push({ type: "custom-title", customTitle: session.title, sessionId });
  }
  return { bytes: encodeJsonl(emitted), dropped: sortRecord(dropped) };
}

export function projectDirectoryName(cwd: string): string {
  let resolved: string;
  try {
    resolved = path.resolve(cwd);
  } catch {
    resolved = cwd;
  }
  return resolved.replace(/[^A-Za-z0-9]/g, "-") || "-";
}

function activeConversationRecords(records: JsonlRecord[]): JsonlRecord[] {
  const candidates = records.filter(
    (r) =>
      (r.value.type === "user" || r.value.type === "assistant") &&
      isObj(r.value.message) &&
      r.value.isMeta !== true &&
      r.value.isSidechain !== true,
  );
  if (candidates.length === 0) {
    const hasSidechain = records.some(
      (r) =>
        (r.value.type === "user" || r.value.type === "assistant") &&
        isObj(r.value.message) &&
        r.value.isSidechain === true,
    );
    if (hasSidechain) {
      throw new MigrateError(
        "Claude sidechain/subagent transcripts cannot be converted directly; transfer the parent session",
      );
    }
    return [];
  }
  const byUuid = new Map<string, JsonlRecord>();
  for (const record of records) {
    const recordUuid = str(record.value.uuid);
    if (!recordUuid) continue;
    if (byUuid.has(recordUuid)) {
      throw new MigrateError("Claude transcript contains a duplicate record UUID");
    }
    byUuid.set(recordUuid, record);
  }
  let recordedLeaf: string | undefined;
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r.value.type === "last-prompt" && str(r.value.leafUuid)) {
      recordedLeaf = str(r.value.leafUuid);
      break;
    }
  }
  if (recordedLeaf && !byUuid.has(recordedLeaf)) {
    throw new MigrateError("Claude last-prompt references a missing leaf UUID");
  }
  const leafUuid = recordedLeaf || str(candidates[candidates.length - 1].value.uuid);
  if (!leafUuid || !byUuid.has(leafUuid)) return candidates;

  const leafToRoot: JsonlRecord[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined = leafUuid;
  while (cursor) {
    if (seen.has(cursor)) {
      throw new MigrateError("Claude active graph contains an ancestry cycle");
    }
    seen.add(cursor);
    const record = byUuid.get(cursor);
    if (!record) {
      throw new MigrateError("Claude active graph references a missing parent UUID");
    }
    leafToRoot.push(record);
    const parentUuid = str(record.value.parentUuid);
    if (parentUuid) {
      cursor = parentUuid;
      continue;
    }
    const logicalParent =
      record.value.type === "system" && record.value.subtype === "compact_boundary"
        ? str(record.value.logicalParentUuid)
        : undefined;
    if (logicalParent && seen.has(logicalParent)) {
      if (validPreservedCompactionBackEdge(record, logicalParent, seen, byUuid)) break;
      throw new MigrateError("Claude active graph contains an ancestry cycle");
    }
    cursor = logicalParent;
  }
  return leafToRoot.reverse();
}

function validPreservedCompactionBackEdge(
  boundary: JsonlRecord,
  logicalParent: string,
  seen: Set<string>,
  byUuid: Map<string, JsonlRecord>,
): boolean {
  const metadata = boundary.value.compactMetadata;
  if (!isObj(metadata)) return false;
  const segment = metadata.preservedSegment;
  const messages = metadata.preservedMessages;
  if (!isObj(segment) || !isObj(messages)) return false;
  const anchor = str(segment.anchorUuid);
  const head = str(segment.headUuid);
  const tail = str(segment.tailUuid);
  const boundaryUuid = str(boundary.value.uuid);
  if (!anchor || !head || !tail || !boundaryUuid || logicalParent !== tail) return false;
  const anchorRecord = byUuid.get(anchor);
  if (
    !anchorRecord ||
    anchorRecord.value.isCompactSummary !== true ||
    str(anchorRecord.value.parentUuid) !== boundaryUuid
  ) {
    return false;
  }
  const declared = messages.allUuids ?? messages.uuids;
  if (!Array.isArray(declared) || declared.length === 0) return false;
  const declaredIds = new Set(declared.filter((v): v is string => typeof v === "string"));
  if (!declaredIds.has(head) || !declaredIds.has(tail)) return false;
  for (const id of declaredIds) if (!seen.has(id)) return false;

  let cursor: string | undefined = tail;
  const preservedPath = new Set<string>();
  while (cursor && cursor !== anchor) {
    if (preservedPath.has(cursor) || !seen.has(cursor)) return false;
    preservedPath.add(cursor);
    const record = byUuid.get(cursor);
    if (!record) return false;
    cursor = str(record.value.parentUuid);
  }
  return cursor === anchor && preservedPath.has(head);
}

function eventsFromContent(record: JsonlRecord, role: Role, content: unknown, messageId?: string): Event[] {
  const timestamp = str(record.value.timestamp);
  const result: Event[] = [];
  if (typeof content === "string") {
    if (content) {
      const ev: Event = { kind: "message", role, text: content, provenance: provenance(record), payload: {} };
      if (timestamp) ev.timestamp = timestamp;
      result.push(ev);
    }
    return result;
  }
  if (!Array.isArray(content)) {
    return [opaqueEvent(record, "unsupported_message_content")];
  }
  for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
    const block = content[blockIndex];
    const prov = provenance(record, blockIndex);
    if (!isObj(block)) {
      result.push({ kind: "opaque", provenance: prov, payload: {} });
      continue;
    }
    const blockType = str(block.type);
    if (blockType === "text") {
      const text = str(block.text);
      if (text) {
        const ev: Event = { kind: "message", role, text, provenance: prov, payload: {} };
        if (timestamp) ev.timestamp = timestamp;
        result.push(ev);
      }
    } else if (blockType === "tool_use") {
      const ev: Event = {
        kind: "tool_call",
        role: "assistant",
        payload: { input: block.input ?? {}, ...(messageId ? { message_id: messageId } : {}) },
        provenance: prov,
      };
      if (timestamp) ev.timestamp = timestamp;
      const name = str(block.name);
      if (name) ev.toolName = name;
      const id = str(block.id);
      if (id) ev.toolCallId = id;
      result.push(ev);
    } else if (blockType === "tool_result") {
      const normalizedContent = portableToolResultContent(block.content);
      const ev: Event = {
        kind: "tool_result",
        role: "tool",
        payload: { is_error: block.is_error === true, content_blocks: normalizedContent },
        provenance: prov,
      };
      if (timestamp) ev.timestamp = timestamp;
      ev.text = contentText(block.content);
      const id = str(block.tool_use_id);
      if (id) ev.toolCallId = id;
      result.push(ev);
    } else if (blockType === "thinking" || blockType === "redacted_thinking") {
      const ev: Event = {
        kind: "thinking",
        role: "assistant",
        payload: { source_block_type: blockType },
        provenance: prov,
      };
      if (timestamp) ev.timestamp = timestamp;
      result.push(ev);
    } else if (blockType === "image" || blockType === "document") {
      const payload: Record<string, any> = { block_type: blockType };
      if (blockType === "image") {
        const imageUrl = imageUrlFromClaudeSource(block.source);
        if (imageUrl) payload.image_url = imageUrl;
      }
      const ev: Event = { kind: "context", role, payload, provenance: prov };
      if (timestamp) ev.timestamp = timestamp;
      result.push(ev);
    } else {
      const ev: Event = {
        kind: "opaque",
        role,
        payload: { source_block_type: blockType || "<missing>" },
        provenance: prov,
      };
      if (timestamp) ev.timestamp = timestamp;
      result.push(ev);
    }
  }
  return result;
}

function portableToolResultContent(value: unknown): Record<string, any>[] {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (!Array.isArray(value)) return [{ type: "opaque" }];
  const result: Record<string, any>[] = [];
  for (const block of value) {
    if (typeof block === "string") {
      result.push({ type: "text", text: block });
    } else if (isObj(block) && block.type === "text") {
      const text = str(block.text);
      if (text) result.push({ type: "text", text });
    } else if (isObj(block) && block.type === "image") {
      const imageUrl = imageUrlFromClaudeSource(block.source);
      result.push(imageUrl ? { type: "image", image_url: imageUrl } : { type: "opaque" });
    } else if (isObj(block) && block.type === "tool_reference") {
      const toolName = str(block.tool_name);
      result.push(toolName ? { type: "tool_reference", tool_name: toolName } : { type: "opaque" });
    } else {
      result.push({ type: "opaque" });
    }
  }
  return result;
}

function claudeToolResultContent(event: Event): [string | Record<string, any>[], Dropped] {
  const blocks = event.payload.content_blocks;
  if (!Array.isArray(blocks)) return [event.text ?? "", {}];
  const result: Record<string, any>[] = [];
  const omitted: Dropped = {};
  for (const portable of blocks) {
    if (!isObj(portable)) {
      bump(omitted, "tool_result:block");
      continue;
    }
    const blockType = portable.type;
    if (blockType === "text" && typeof portable.text === "string") {
      result.push({ type: "text", text: portable.text });
    } else if (blockType === "image") {
      const source = claudeSourceFromImageUrl(portable.image_url);
      if (source) result.push({ type: "image", source });
      else bump(omitted, "tool_result:image");
    } else if (blockType === "tool_reference" && typeof portable.tool_name === "string") {
      result.push({ type: "tool_reference", tool_name: portable.tool_name });
    } else {
      bump(omitted, `tool_result:${blockType || "block"}`);
    }
  }
  if (result.length === 0) return [event.text ?? "", omitted];
  if (result.length === 1 && result[0].type === "text") return [String(result[0].text), omitted];
  return [result, omitted];
}

function omissionKey(event: Event): string {
  if (event.kind === "message" && event.role === "system") return "message:privileged_role";
  if (event.kind === "context") {
    if (event.role === "system" && event.payload.block_type === "image") {
      return "context:privileged_image";
    }
    if (event.payload.source_record_type) return `context:${event.payload.source_record_type}`;
    return `context:${event.payload.block_type ?? "unknown"}`;
  }
  if (event.kind === "compaction" && event.payload.replacement_history_expanded) {
    return "compaction:replacement_history_expanded";
  }
  if (event.kind === "opaque") {
    for (const key of [
      "reason",
      "source_record_type",
      "source_event_type",
      "source_block_type",
      "source_item_type",
    ]) {
      if (event.payload[key]) return `opaque:${event.payload[key]}`;
    }
    return "opaque:unknown";
  }
  return event.kind;
}

function sortRecord(d: Dropped): Dropped {
  return Object.fromEntries(Object.entries(d).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
