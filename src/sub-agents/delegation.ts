import { Type, type Static } from "typebox";

export const SUB_AGENT_DETAIL_GUIDANCE = "By default, request a concise specialist result. Use detail_level=detailed when the user requests itemized results, a complete comparison or timeline, or when you need additional evidence to resolve a specific point.";

export const delegationSchema = Type.Object({
  task: Type.String({ minLength: 1, maxLength: 4000, description: "Specific task. The user's question is attached automatically." }),
  background: Type.String({ maxLength: 32000, description: "Relevant background only. Resolve references from the conversation." }),
  confirmedFacts: Type.Array(Type.String({ maxLength: 8000 }), { maxItems: 40, description: "Verified facts and their sources." }),
  corrections: Type.Array(Type.String({ maxLength: 8000 }), { maxItems: 40, description: "User corrections, preserving exact identifiers." }),
  constraints: Type.Array(Type.String({ maxLength: 8000 }), { maxItems: 40, description: "Limits on the task and its scope." }),
  unresolvedQuestions: Type.Array(Type.String({ maxLength: 8000 }), { maxItems: 40, description: "Missing information and uncertainty." }),
  detail_level: Type.Optional(Type.Union([Type.Literal("summary"), Type.Literal("detailed")], {
    description: "Detail of the returned result. Omit or use summary for a concise answer. Use detailed when itemized findings, a full comparison, or deeper verification are needed.",
  })),
}, { additionalProperties: false });

export type Delegation = Static<typeof delegationSchema>;

export function delegatedResultGuidance(level: Delegation["detail_level"]): string {
  const essentials = "Lead with the conclusion. Include the key supporting evidence, exact identifiers or versions when relevant, what was verified, and any uncertainty that could change the conclusion.";
  if (level === "detailed") {
    return `Detailed result for this task. ${essentials} Include the requested itemized findings, comparison, timeline, or additional evidence within the existing response limits.`;
  }
  return `Summary result for this task. ${essentials} Aim for 1,000–2,000 characters for the whole result, including any structured evidence and limitations. Use fewer characters when sufficient. Exceed this target when needed to preserve essential evidence or uncertainty.`;
}
