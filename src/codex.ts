// Codex rollout JSONL reader and conservative native writer.
// Ported from session-migrate src/session_migrate/formats/codex.py (MIT).

import { randomUUID } from "node:crypto";
import path from "node:path";
import { contentText, isObj, obj, str, utcNow, validRfc3339 } from "./common.ts";
import { encodeJsonl, fileSha256, iterJsonl } from "./jsonl.ts";
import {
  MigrateError,
  type Event,
  type JsonlRecord,
  type Provenance,
  type Role,
  type Session,
} from "./model.ts";

export const PINNED_CODEX_VERSION = "0.178.0-alpha.5";
const SUPPORTED_HISTORY_MODES = new Set(["legacy", "paginated"]);

type Dropped = Record<string, number>;
function bump(d: Dropped, key: string, n = 1): void {
  d[key] = (d[key] ?? 0) + n;
}

export function parse(file: string): Session {
  const records = iterJsonl(file);
  const historyMode = detectHistoryMode(records);
  if (historyMode === "paginated") validatePaginatedRoot(records);

  const events: Event[] = [];
  const fallbackEvents: Event[] = [];
  const contextCompactedEvents: Event[] = [];
  let sessionId: string | undefined;
  let cwd: string | undefined;
  let startedAt: string | undefined;
  let cliVersion: string | undefined;
  let model: string | undefined;
  let modelProvider: string | undefined;
  let responseMessageCount = 0;
  const responseMessages = new Map<string, number>();
  let title: string | undefined;

  for (const record of records) {
    const value = record.value;
    const recordType = str(value.type);
    const timestamp = str(value.timestamp);
    const payload = obj(value.payload);
    const prov: Provenance = { recordIndex: record.index };
    if (recordType) prov.recordType = recordType;

    if (recordType === "session_meta") {
      sessionId = sessionId || str(payload.id) || str(payload.session_id);
      const cwdValue = str(payload.cwd);
      cwd = cwd || (cwdValue ?? undefined);
      startedAt = startedAt || str(payload.timestamp) || timestamp;
      cliVersion = cliVersion || str(payload.cli_version);
      modelProvider = modelProvider || str(payload.model_provider);
      continue;
    }
    if (recordType === "response_item") {
      let parsed: Event[];
      const itemType = str(payload.type);
      if (historyMode === "paginated" && (itemType === "message" || itemType === "agent_message")) {
        parsed = [
          {
            kind: "opaque",
            payload: {
              source_item_type: itemType || "<missing>",
              reason: "paginated_provider_message",
            },
            provenance: prov,
            ...(timestamp ? { timestamp } : {}),
          },
        ];
      } else {
        parsed = responseItemEvents(payload, timestamp, prov);
      }
      events.push(...parsed);
      for (const event of parsed) {
        if (event.kind === "message" && (event.role === "user" || event.role === "assistant")) {
          responseMessageCount += 1;
          if (event.text) {
            const key = messageFingerprint(event.role, event.text);
            responseMessages.set(key, (responseMessages.get(key) ?? 0) + 1);
          }
        }
      }
    } else if (recordType === "event_msg") {
      const eventType = str(payload.type);
      if (eventType === "item_completed" && historyMode === "paginated") {
        events.push(...paginatedCompletedItemEvents(payload, timestamp, prov));
      } else if (eventType === "user_message" && historyMode === "legacy") {
        const text = str(payload.message);
        fallbackEvents.push({
          kind: "message",
          role: "user",
          ...(text ? { text } : {}),
          ...(timestamp ? { timestamp } : {}),
          payload: {},
          provenance: prov,
        });
      } else if (eventType === "agent_message" && historyMode === "legacy") {
        const text = str(payload.message);
        fallbackEvents.push({
          kind: "message",
          role: "assistant",
          ...(text ? { text } : {}),
          ...(timestamp ? { timestamp } : {}),
          payload: {},
          provenance: prov,
        });
      } else if (eventType === "task_started") {
        model = model || str(payload.model);
      } else if (eventType === "thread_name_updated") {
        title = str(payload.thread_name) || str(payload.name) || title;
      } else if (eventType === "context_compacted") {
        contextCompactedEvents.push({
          kind: "opaque",
          payload: { source_event_type: eventType },
          provenance: prov,
          ...(timestamp ? { timestamp } : {}),
        });
      } else if (eventType !== "user_message" && eventType !== "agent_message") {
        events.push({
          kind: "opaque",
          payload: { source_event_type: eventType || "<missing>" },
          provenance: prov,
          ...(timestamp ? { timestamp } : {}),
        });
      }
    } else if (recordType === "compacted") {
      const replacementHistory = payload.replacement_history;
      if (replacementHistory !== undefined && replacementHistory !== null && !Array.isArray(replacementHistory)) {
        throw new MigrateError("Codex replacement_history must be an array");
      }
      const text = str(payload.message);
      events.push({
        kind: "compaction",
        role: "system",
        ...(text ? { text } : {}),
        ...(timestamp ? { timestamp } : {}),
        payload: replacementHistory !== undefined && replacementHistory !== null
          ? { replacement_history_expanded: true }
          : {},
        provenance: prov,
      });
    } else if (recordType === "turn_context") {
      model = model || str(payload.model);
      events.push({
        kind: "context",
        role: "system",
        ...(timestamp ? { timestamp } : {}),
        payload: { source_record_type: "turn_context" },
        provenance: prov,
      });
    } else if (recordType === "world_state" || recordType === "security_risk_score") {
      events.push({
        kind: "opaque",
        ...(timestamp ? { timestamp } : {}),
        payload: { source_record_type: recordType },
        provenance: prov,
      });
    } else {
      events.push({
        kind: "opaque",
        ...(timestamp ? { timestamp } : {}),
        payload: { source_record_type: recordType || "<missing>" },
        provenance: prov,
      });
    }
  }

  if (historyMode === "paginated") {
    events.sort((a, b) => a.provenance.recordIndex - b.provenance.recordIndex);
  } else if (responseMessageCount === 0) {
    events.push(...fallbackEvents.filter((e) => e.text));
    events.sort((a, b) => a.provenance.recordIndex - b.provenance.recordIndex);
  } else {
    for (const event of fallbackEvents) {
      const key = messageFingerprint(event.role, event.text ?? "");
      const count = responseMessages.get(key) ?? 0;
      if (event.text && count > 0) {
        responseMessages.set(key, count - 1);
        continue;
      }
      events.push({
        kind: "message",
        role: event.role,
        ...(event.text ? { text: event.text } : {}),
        ...(event.timestamp ? { timestamp: event.timestamp } : {}),
        payload: { ui_only_projection: true },
        provenance: event.provenance,
      });
    }
    events.sort((a, b) => a.provenance.recordIndex - b.provenance.recordIndex);
  }
  const compactionCount = events.filter((e) => e.kind === "compaction").length;
  events.push(...contextCompactedEvents.slice(compactionCount));
  events.sort((a, b) => a.provenance.recordIndex - b.provenance.recordIndex);

  return {
    sourceFormat: "codex",
    sourcePath: path.resolve(file),
    sourceSha256: fileSha256(file),
    sessionId,
    cwd,
    startedAt,
    cliVersion,
    model,
    title,
    events,
    rawRecordCount: records.length,
    modelProvider,
  };
}

function detectHistoryMode(records: JsonlRecord[]): string {
  let selectedMode = "legacy";
  let metadataSeen = false;
  for (const record of records) {
    if (str(record.value.type) !== "session_meta") continue;
    const payload = obj(record.value.payload);
    const historyMode = str(payload.history_mode) || "legacy";
    if (!SUPPORTED_HISTORY_MODES.has(historyMode)) {
      throw new MigrateError(
        `Codex history mode ${JSON.stringify(historyMode)} is not supported; expected one of legacy, paginated`,
      );
    }
    if (payload.history_base !== undefined && payload.history_base !== null) {
      throw new MigrateError("Codex history_base lineage is not supported");
    }
    if (
      payload.subagent_history_start_ordinal !== undefined &&
      payload.subagent_history_start_ordinal !== null
    ) {
      throw new MigrateError("Codex paginated subagent history projection is not supported");
    }
    if (metadataSeen && historyMode !== selectedMode) {
      throw new MigrateError("Codex session metadata has conflicting history modes");
    }
    selectedMode = historyMode;
    metadataSeen = true;
  }
  if (
    selectedMode === "paginated" &&
    (records.length === 0 || str(records[0].value.type) !== "session_meta")
  ) {
    throw new MigrateError("Codex paginated history must start with session metadata");
  }
  return selectedMode;
}

function validatePaginatedRoot(records: JsonlRecord[]): void {
  for (let expected = 0; expected < records.length; expected++) {
    const ordinal = records[expected].value.ordinal;
    if (typeof ordinal !== "number" || !Number.isInteger(ordinal)) {
      throw new MigrateError(
        `Codex paginated record ${records[expected].index} is missing an integer ordinal`,
      );
    }
    if (ordinal !== expected) {
      throw new MigrateError(
        `Codex paginated ordinals must be contiguous from zero; record ${records[expected].index} has ordinal ${ordinal}, expected ${expected}`,
      );
    }
  }
}

function paginatedCompletedItemEvents(
  payload: Record<string, any>,
  timestamp: string | undefined,
  prov: Provenance,
): Event[] {
  const item = obj(payload.item);
  const itemType = str(item.type);
  if (itemType === "UserMessage") return paginatedUserMessageEvents(item, timestamp, prov);
  if (itemType === "AgentMessage") {
    const content = item.content;
    if (!Array.isArray(content)) {
      return [opaqueCompletedItem(itemType, timestamp, prov, "invalid_content")];
    }
    const result: Event[] = [];
    content.forEach((block, blockIndex) => {
      const blockProv: Provenance = { ...prov, blockIndex };
      if (!isObj(block)) {
        result.push(opaqueCompletedItem(itemType, timestamp, blockProv, "invalid_block"));
        return;
      }
      const blockType = str(block.type);
      const textValue = str(block.text);
      if ((blockType === "Text" || blockType === "text") && textValue) {
        result.push({
          kind: "message",
          role: "assistant",
          text: textValue,
          ...(timestamp ? { timestamp } : {}),
          payload: {},
          provenance: blockProv,
        });
      } else {
        result.push(
          opaqueCompletedItem(
            itemType,
            timestamp,
            blockProv,
            `unsupported_block:${blockType || "<missing>"}`,
          ),
        );
      }
    });
    return result;
  }
  return [opaqueCompletedItem(itemType, timestamp, prov)];
}

function paginatedUserMessageEvents(
  item: Record<string, any>,
  timestamp: string | undefined,
  prov: Provenance,
): Event[] {
  const content = item.content;
  if (!Array.isArray(content)) {
    return [opaqueCompletedItem("UserMessage", timestamp, prov, "invalid_content")];
  }
  const result: Event[] = [];
  content.forEach((block, blockIndex) => {
    const blockProv: Provenance = { ...prov, blockIndex };
    if (!isObj(block)) {
      result.push(opaqueCompletedItem("UserMessage", timestamp, blockProv, "invalid_block"));
      return;
    }
    const blockType = str(block.type);
    if (blockType === "text") {
      const textValue = str(block.text);
      if (textValue) {
        result.push({
          kind: "message",
          role: "user",
          text: textValue,
          ...(timestamp ? { timestamp } : {}),
          payload: {},
          provenance: blockProv,
        });
      }
    } else if (blockType === "image") {
      result.push({
        kind: "context",
        role: "user",
        ...(timestamp ? { timestamp } : {}),
        payload: { block_type: "image", image_url: str(block.image_url) },
        provenance: blockProv,
      });
    } else if (blockType === "audio") {
      result.push({
        kind: "context",
        role: "user",
        ...(timestamp ? { timestamp } : {}),
        payload: { block_type: "audio", audio_url: str(block.audio_url) },
        provenance: blockProv,
      });
    } else {
      result.push(
        opaqueCompletedItem(
          "UserMessage",
          timestamp,
          blockProv,
          `unsupported_block:${blockType || "<missing>"}`,
        ),
      );
    }
  });
  return result;
}

function opaqueCompletedItem(
  itemType: string | undefined,
  timestamp: string | undefined,
  prov: Provenance,
  reason?: string,
): Event {
  const payload: Record<string, any> = {
    source_event_type: "item_completed",
    source_item_type: itemType || "<missing>",
  };
  if (reason) payload.reason = reason;
  return {
    kind: "opaque",
    ...(timestamp ? { timestamp } : {}),
    payload,
    provenance: prov,
  };
}

export function serialize(
  session: Session,
  opts: { sessionId: string; cwd: string; cliVersion?: string; modelProvider?: string; timestamp?: string },
): { bytes: string; dropped: Dropped } {
  const { sessionId, cwd } = opts;
  const cliVersion = opts.cliVersion ?? PINNED_CODEX_VERSION;
  const modelProvider = opts.modelProvider ?? "openai";
  const fallbackTimestamp =
    validRfc3339(opts.timestamp) ?? validRfc3339(session.startedAt) ?? utcNow();
  const records: Record<string, any>[] = [
    {
      timestamp: fallbackTimestamp,
      type: "session_meta",
      payload: {
        session_id: sessionId,
        id: sessionId,
        timestamp: fallbackTimestamp,
        cwd,
        originator: "agentbridge",
        cli_version: cliVersion,
        source: "cli",
        model_provider: modelProvider,
        history_mode: "legacy",
      },
    },
  ];
  const dropped: Dropped = {};
  const generatedToolIds: string[] = [];
  const seenToolCallIds = new Set<string>();
  const seenToolResultIds = new Set<string>();

  for (const event of session.events) {
    let eventTimestamp = validRfc3339(event.timestamp);
    if (event.timestamp && !eventTimestamp) bump(dropped, "timestamp:invalid");
    const ts = eventTimestamp || fallbackTimestamp;

    if (
      event.kind === "message" &&
      event.text &&
      (event.role === "user" || event.role === "assistant")
    ) {
      if (event.payload.ui_only_projection === true) bump(dropped, "message:ui_only_projection");
      let contentType: string;
      let role: string;
      if (event.role === "assistant") {
        records.push(envelope(ts, "event_msg", { type: "agent_message", message: event.text }));
        contentType = "output_text";
        role = "assistant";
      } else {
        records.push(envelope(ts, "event_msg", { type: "user_message", message: event.text }));
        contentType = "input_text";
        role = "user";
      }
      records.push(
        envelope(ts, "response_item", {
          type: "message",
          role,
          content: [{ type: contentType, text: event.text }],
        }),
      );
    } else if (event.kind === "tool_call") {
      let callId = event.toolCallId;
      if (!callId) {
        callId = `call_agentbridge_${randomUUID().replaceAll("-", "")}`;
        generatedToolIds.push(callId);
        bump(dropped, "tool_call:missing_id");
      }
      let toolName = event.toolName;
      if (!toolName) {
        toolName = "unknown_tool";
        bump(dropped, "tool_call:missing_name");
      }
      let args = event.payload.input ?? {};
      if (typeof args !== "string") args = JSON.stringify(args);
      if (seenToolCallIds.has(callId)) bump(dropped, "tool_call:duplicate_id");
      seenToolCallIds.add(callId);
      records.push(
        envelope(ts, "response_item", {
          type: "function_call",
          name: toolName,
          arguments: args,
          call_id: callId,
        }),
      );
      if (event.payload.namespace) bump(dropped, "tool_call:namespace");
    } else if (event.kind === "tool_result") {
      const sourceCallId = event.toolCallId;
      let callId = sourceCallId;
      if (!callId) {
        callId =
          generatedToolIds.shift() ?? `call_missing_${randomUUID().replaceAll("-", "")}`;
        bump(dropped, "tool_result:missing_id");
      } else if (!seenToolCallIds.has(callId)) {
        bump(dropped, "tool_result:orphan_id");
      }
      if (sourceCallId && seenToolResultIds.has(sourceCallId)) {
        bump(dropped, "tool_result:duplicate_id");
      }
      if (sourceCallId) seenToolResultIds.add(sourceCallId);
      const [output, omitted] = codexToolResultOutput(event);
      for (const [k, v] of Object.entries(omitted)) bump(dropped, k, v);
      records.push(
        envelope(ts, "response_item", {
          type: "function_call_output",
          call_id: callId,
          output,
        }),
      );
      if (event.payload.is_error === true) bump(dropped, "tool_result:is_error");
    } else if (
      event.kind === "context" &&
      event.payload.block_type === "image" &&
      event.role === "user"
    ) {
      const imageUrl = str(event.payload.image_url);
      if (imageUrl) {
        records.push(
          envelope(ts, "response_item", {
            type: "message",
            role: "user",
            content: [{ type: "input_image", image_url: imageUrl }],
          }),
        );
      } else {
        bump(dropped, "context:image");
      }
    } else if (event.kind === "compaction" && event.text) {
      records.push(envelope(ts, "compacted", { message: event.text }));
      if (event.payload.has_boundary_metadata === true) {
        bump(dropped, "compaction:boundary_metadata");
      }
    } else {
      bump(dropped, omissionKey(event));
    }
  }
  if (session.title) bump(dropped, "session:title");
  return { bytes: encodeJsonl(records), dropped: sortRecord(dropped) };
}

/**
 * Paginated (Codex 0.147+ / desktop 0.178) rollout writer.
 * Shape mirrors what `codex migrate-rollouts` produces from a legacy rollout:
 *   session_meta(history_mode=paginated) + per turn: task_started,
 *   item_completed UserMessage/AgentMessage (+ matching response_item message),
 *   response_item function_call/function_call_output, task_complete.
 * Every record carries a contiguous `ordinal`.
 */
export function serializePaginated(
  session: Session,
  opts: { sessionId: string; cwd: string; cliVersion?: string; modelProvider?: string; timestamp?: string },
): { bytes: string; dropped: Dropped } {
  const { sessionId, cwd } = opts;
  const cliVersion = opts.cliVersion ?? PINNED_CODEX_VERSION;
  const modelProvider = opts.modelProvider ?? "openai";
  const fallbackTimestamp =
    validRfc3339(opts.timestamp) ?? validRfc3339(session.startedAt) ?? utcNow();
  const records: Record<string, any>[] = [];
  const push = (timestamp: string, type: string, payload: Record<string, any>): void => {
    records.push({ timestamp, ordinal: records.length, type, payload });
  };
  push(fallbackTimestamp, "session_meta", {
    session_id: sessionId,
    id: sessionId,
    timestamp: fallbackTimestamp,
    cwd,
    // The desktop app's sidebar/catalog only surfaces threads whose source it
    // recognizes as its own; "cli" sessions are hidden from it.
    originator: "Codex Desktop",
    cli_version: cliVersion,
    source: "vscode",
    thread_source: "user",
    model_provider: modelProvider,
    base_instructions: null,
    history_mode: "paginated",
  });

  const dropped: Dropped = {};
  const generatedToolIds: string[] = [];
  const seenToolCallIds = new Set<string>();
  const seenToolResultIds = new Set<string>();
  let openTurn: string | null = null;
  let turnSeq = 0;
  let itemSeq = 0;
  const epochSec = (ts: string): number => Math.floor(Date.parse(ts) / 1000);
  const epochMs = (ts: string): number => Date.parse(ts);

  const ensureTurn = (ts: string): string => {
    if (openTurn === null) {
      turnSeq += 1;
      openTurn = `turn-${turnSeq}`;
      push(ts, "event_msg", {
        type: "task_started",
        turn_id: openTurn,
        started_at: epochSec(ts),
        model_context_window: null,
        collaboration_mode_kind: "default",
      });
    }
    return openTurn;
  };
  const closeTurn = (ts: string): void => {
    if (openTurn !== null) {
      push(ts, "event_msg", {
        type: "task_complete",
        turn_id: openTurn,
        last_agent_message: null,
        completed_at: epochSec(ts),
      });
      openTurn = null;
    }
  };

  let lastTs = fallbackTimestamp;
  for (const event of session.events) {
    const eventTimestamp = validRfc3339(event.timestamp);
    if (event.timestamp && !eventTimestamp) bump(dropped, "timestamp:invalid");
    const ts = eventTimestamp || fallbackTimestamp;
    lastTs = ts;

    if (
      event.kind === "message" &&
      event.text &&
      (event.role === "user" || event.role === "assistant")
    ) {
      if (event.payload.ui_only_projection === true) bump(dropped, "message:ui_only_projection");
      if (event.role === "user") {
        closeTurn(ts);
        const turn = ensureTurn(ts);
        push(ts, "event_msg", {
          type: "item_completed",
          thread_id: sessionId,
          turn_id: turn,
          item: {
            type: "UserMessage",
            id: `item-${++itemSeq}`,
            content: [{ type: "text", text: event.text, text_elements: [] }],
          },
          completed_at_ms: epochMs(ts),
        });
        push(ts, "response_item", {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: event.text }],
        });
      } else {
        const turn = ensureTurn(ts);
        push(ts, "event_msg", {
          type: "item_completed",
          thread_id: sessionId,
          turn_id: turn,
          item: {
            type: "AgentMessage",
            id: `item-${++itemSeq}`,
            content: [{ type: "Text", text: event.text }],
          },
          completed_at_ms: epochMs(ts),
        });
        push(ts, "response_item", {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: event.text }],
        });
      }
    } else if (event.kind === "tool_call") {
      ensureTurn(ts);
      let callId = event.toolCallId;
      if (!callId) {
        callId = `call_agentbridge_${randomUUID().replaceAll("-", "")}`;
        generatedToolIds.push(callId);
        bump(dropped, "tool_call:missing_id");
      }
      let toolName = event.toolName;
      if (!toolName) {
        toolName = "unknown_tool";
        bump(dropped, "tool_call:missing_name");
      }
      let args = event.payload.input ?? {};
      if (typeof args !== "string") args = JSON.stringify(args);
      if (seenToolCallIds.has(callId)) bump(dropped, "tool_call:duplicate_id");
      seenToolCallIds.add(callId);
      push(ts, "response_item", {
        type: "function_call",
        name: toolName,
        arguments: args,
        call_id: callId,
      });
      if (event.payload.namespace) bump(dropped, "tool_call:namespace");
    } else if (event.kind === "tool_result") {
      ensureTurn(ts);
      const sourceCallId = event.toolCallId;
      let callId = sourceCallId;
      if (!callId) {
        callId = generatedToolIds.shift() ?? `call_missing_${randomUUID().replaceAll("-", "")}`;
        bump(dropped, "tool_result:missing_id");
      } else if (!seenToolCallIds.has(callId)) {
        bump(dropped, "tool_result:orphan_id");
      }
      if (sourceCallId && seenToolResultIds.has(sourceCallId)) {
        bump(dropped, "tool_result:duplicate_id");
      }
      if (sourceCallId) seenToolResultIds.add(sourceCallId);
      const [output, omitted] = codexToolResultOutput(event);
      for (const [k, v] of Object.entries(omitted)) bump(dropped, k, v);
      push(ts, "response_item", {
        type: "function_call_output",
        call_id: callId,
        output,
      });
      if (event.payload.is_error === true) bump(dropped, "tool_result:is_error");
    } else if (
      event.kind === "context" &&
      event.payload.block_type === "image" &&
      event.role === "user"
    ) {
      const imageUrl = str(event.payload.image_url);
      if (imageUrl) {
        const turn = ensureTurn(ts);
        push(ts, "event_msg", {
          type: "item_completed",
          thread_id: sessionId,
          turn_id: turn,
          item: {
            type: "UserMessage",
            id: `item-${++itemSeq}`,
            content: [{ type: "image", image_url: imageUrl }],
          },
          completed_at_ms: epochMs(ts),
        });
        push(ts, "response_item", {
          type: "message",
          role: "user",
          content: [{ type: "input_image", image_url: imageUrl }],
        });
      } else {
        bump(dropped, "context:image");
      }
    } else if (event.kind === "compaction") {
      bump(dropped, "compaction:paginated_unsupported");
    } else {
      bump(dropped, omissionKey(event));
    }
  }
  closeTurn(lastTs);
  if (session.title) bump(dropped, "session:title");
  return { bytes: encodeJsonl(records), dropped: sortRecord(dropped) };
}

export function rolloutRelativePath(sessionId: string, timestamp: string): string {
  const date = parseDate(timestamp);
  const pad = (n: number) => String(n).padStart(2, "0");
  const filenameTimestamp = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}-${pad(date.getUTCMinutes())}-${pad(date.getUTCSeconds())}`;
  return path.join(
    "sessions",
    String(date.getUTCFullYear()),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    `rollout-${filenameTimestamp}-${sessionId}.jsonl`,
  );
}

function responseItemEvents(
  payload: Record<string, any>,
  timestamp: string | undefined,
  prov: Provenance,
): Event[] {
  const itemType = str(payload.type);
  const tsProp = timestamp ? { timestamp } : {};
  if (itemType === "message") {
    const roleName = str(payload.role);
    let role: Role;
    if (roleName === "assistant") role = "assistant";
    else if (roleName === "user") role = "user";
    else if (roleName === "developer" || roleName === "system") role = "system";
    else {
      return [{ kind: "opaque", ...tsProp, payload: { reason: "unknown_message_role" }, provenance: prov }];
    }
    const result: Event[] = [];
    const content = payload.content;
    if (!Array.isArray(content)) return result;
    content.forEach((block, blockIndex) => {
      const blockProv: Provenance = { ...prov, blockIndex };
      if (!isObj(block)) {
        result.push({ kind: "opaque", provenance: blockProv, payload: {} });
        return;
      }
      const blockType = str(block.type);
      if (blockType === "input_text" || blockType === "output_text" || blockType === "text") {
        const text = str(block.text);
        if (text) {
          result.push({ kind: "message", role, text, ...tsProp, payload: {}, provenance: blockProv });
        }
      } else if (blockType === "input_image" || blockType === "image") {
        const imageUrl = str(block.image_url) || str(block.url);
        result.push({
          kind: "context",
          role,
          ...tsProp,
          payload: { block_type: "image", image_url: imageUrl },
          provenance: blockProv,
        });
      } else {
        result.push({
          kind: "opaque",
          role,
          ...tsProp,
          payload: { source_block_type: blockType || "<missing>" },
          provenance: blockProv,
        });
      }
    });
    return result;
  }
  if (itemType === "function_call" || itemType === "custom_tool_call") {
    let args: any = payload.arguments ?? payload.input ?? {};
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        // keep the raw string
      }
    }
    const ev: Event = {
      kind: "tool_call",
      role: "assistant",
      ...tsProp,
      payload: {
        input: args,
        ...(str(payload.namespace) ? { namespace: payload.namespace } : {}),
      },
      provenance: prov,
    };
    const name = str(payload.name);
    if (name) ev.toolName = name;
    const callId = str(payload.call_id) || str(payload.id);
    if (callId) ev.toolCallId = callId;
    return [ev];
  }
  if (itemType === "function_call_output" || itemType === "custom_tool_call_output") {
    const normalizedContent = portableToolResultContent(payload.output);
    const ev: Event = {
      kind: "tool_result",
      role: "tool",
      ...tsProp,
      text: contentText(payload.output),
      payload: { content_blocks: normalizedContent },
      provenance: prov,
    };
    const callId = str(payload.call_id);
    if (callId) ev.toolCallId = callId;
    return [ev];
  }
  if (itemType === "reasoning") {
    return [
      {
        kind: "thinking",
        role: "assistant",
        ...tsProp,
        payload: { source_item_type: "reasoning" },
        provenance: prov,
      },
    ];
  }
  if (itemType) {
    return [{ kind: "opaque", ...tsProp, payload: { source_item_type: itemType }, provenance: prov }];
  }
  return [];
}

function portableToolResultContent(value: unknown): Record<string, any>[] {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (!Array.isArray(value)) return [{ type: "opaque" }];
  const result: Record<string, any>[] = [];
  for (const block of value) {
    if (!isObj(block)) {
      result.push({ type: "opaque" });
      continue;
    }
    const blockType = str(block.type);
    if (blockType === "input_text" || blockType === "text") {
      const text = str(block.text);
      if (text) result.push({ type: "text", text });
    } else if (blockType === "input_image" || blockType === "image") {
      const imageUrl = str(block.image_url) || str(block.url);
      result.push(imageUrl ? { type: "image", image_url: imageUrl } : { type: "opaque" });
    } else if (blockType === "tool_reference") {
      const toolName = str(block.tool_name);
      result.push(toolName ? { type: "tool_reference", tool_name: toolName } : { type: "opaque" });
    } else if (blockType === "input_audio") {
      result.push({ type: "audio" });
    } else {
      result.push({ type: "opaque" });
    }
  }
  return result;
}

function codexToolResultOutput(event: Event): [string | Record<string, any>[], Dropped] {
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
      result.push({ type: "input_text", text: portable.text });
    } else if (blockType === "image" && typeof portable.image_url === "string") {
      result.push({ type: "input_image", image_url: portable.image_url });
    } else {
      bump(omitted, `tool_result:${blockType || "block"}`);
    }
  }
  if (result.length === 0) return [event.text ?? "", omitted];
  if (result.length === 1 && result[0].type === "input_text") {
    return [String(result[0].text), omitted];
  }
  return [result, omitted];
}

function envelope(timestamp: string, recordType: string, payload: Record<string, any>): Record<string, any> {
  return { timestamp, type: recordType, payload };
}

function messageFingerprint(role: Role | undefined, text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  return JSON.stringify([role ?? null, normalized]);
}

function omissionKey(event: Event): string {
  if (event.kind === "message" && event.role === "system") return "message:privileged_role";
  if (event.kind === "compaction" && event.payload.replacement_history_expanded) {
    return "compaction:replacement_history_expanded";
  }
  if (event.kind === "context") {
    if (event.role === "system" && event.payload.block_type === "image") {
      return "context:privileged_image";
    }
    if (event.payload.source_record_type) return `context:${event.payload.source_record_type}`;
    return `context:${event.payload.block_type ?? "unknown"}`;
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

function parseDate(timestamp: string): Date {
  const d = new Date(timestamp);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

function sortRecord(d: Dropped): Dropped {
  return Object.fromEntries(Object.entries(d).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
