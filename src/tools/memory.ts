import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  createSelfEvolvingMemoryTool,
  MEMORY_TOOL_NAME,
  type CreateSelfEvolvingMemoryToolOptions,
  type MemoryCallerContext,
  type TurnEvidenceTracker,
} from "../memory/tools.js";

export { MEMORY_TOOL_NAME, type MemoryCallerContext, type TurnEvidenceTracker };

export function createMemoryTool(
  dataDir: string,
  options: CreateSelfEvolvingMemoryToolOptions = {},
): ToolDefinition {
  return createSelfEvolvingMemoryTool(dataDir, options);
}
