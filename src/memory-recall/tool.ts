import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { MEMORY_TOOL_NAME } from "../tools/memory.js";

export const RECALL_TOOL = "recall_memory";

type Messages = AgentSession["messages"];

/**
 * Strip legacy `recall_memory` and `memory(action="get")` calls from older
 * persisted `.jsonl` session transcripts before feeding them into model turns.
 */
export function withoutRecallHistory(messages: Messages): Messages {
  const removedCallIds = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const block of message.content) {
      if (
        block.type === "toolCall" &&
        (block.name === RECALL_TOOL || (block.name === MEMORY_TOOL_NAME && block.arguments?.action === "get"))
      ) {
        removedCallIds.add(block.id);
      }
    }
  }
  if (!removedCallIds.size) return messages;
  return messages.flatMap((message): Messages => {
    if (message.role === "toolResult" && removedCallIds.has(message.toolCallId)) return [];
    if (message.role !== "assistant") return [message];
    const content = message.content.filter(block => block.type !== "toolCall" || !removedCallIds.has(block.id));
    if (content.length === message.content.length) return [message];
    return content.some(block => block.type === "toolCall" || (block.type === "text" && Boolean(block.text.trim())))
      ? [{ ...message, content }]
      : [];
  });
}

export function omitOldRecallEvidence(messages: Messages, all = false): Messages {
  const current = all ? messages.length : messages.findLastIndex(message => message.role === "user");
  return messages.map((message, index) => {
    if (index >= current || message.role !== "toolResult") return message;
    const expanded = message.toolName === MEMORY_TOOL_NAME && (message.details as { memoryRead?: boolean } | undefined)?.memoryRead === true;
    if (message.toolName !== RECALL_TOOL && !expanded) return message;
    return {
      ...message,
      content: [{ type: "text", text: "Legacy memory lookup omitted from historical context." }],
      details: undefined,
    };
  });
}
