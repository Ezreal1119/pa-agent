import fs from "node:fs/promises";
import path from "node:path";
import { BINARY_FILE_EXTENSIONS } from "./config.js";
import { inside } from "./store.js";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

const PRIVATE_DATA_SEGMENTS = new Set([
  "newly_added",
  "knowledge-sync",
  "sessions",
  "web-auth",
  "wecom",
  "wecom-auth",
  "http-api",
  "mcp",
  "usage-ledger",
  "maintenance-backups",
  "memory-injection",
  "question-review",
  "firmware",
  "agent",
  "agents",
]);

/** Always exclude unpublished maintenance & private runtime state; optional roots preserve legacy non-file sessions. */
export function guardNativeReads(
  session: AgentSession,
  roots: string[],
  cwd: string,
  restrictRoots = true,
  excludedRoots: string[] = [],
  onReadAllowed?: (realPath: string) => void,
) {
  const transform = session.agent.beforeToolCall;
  session.agent.beforeToolCall = async (call, signal) => {
    const prior = await transform?.(call, signal); if (prior?.block) return prior;
    if (!["read", "grep", "find", "ls"].includes(call.toolCall.name)) return prior;
    try {
      const args = call.args as { path?: string };
      const requested = path.resolve(cwd, args.path ?? "."); const real = await fs.realpath(requested);
      for (const root of excludedRoots) {
        const resolvedRoot = await fs.realpath(root).catch(() => root);
        if (inside(root, requested) || inside(resolvedRoot, real)) throw new Error("This workspace is reserved for its specialist.");
      }
      if ([requested, real].some(p => p.split(path.sep).some(part => PRIVATE_DATA_SEGMENTS.has(part)))) {
        throw new Error("Read path denied: unpublished maintenance or private runtime files are not readable by chat.");
      }
      if (path.basename(real).startsWith(".") && path.basename(real) !== ".data") {
        throw new Error("Read path denied: hidden configuration files are not readable.");
      }
      if (restrictRoots) {
        const allowed = await Promise.all(roots.map(root => fs.realpath(root).catch(() => undefined)));
        if (!allowed.some(root => root && inside(root, real))) throw new Error("Read path is outside the current session, skills and knowledge roots.");
        if (call.toolCall.name === "read" && BINARY_FILE_EXTENSIONS.has(path.extname(real).toLowerCase())) throw new Error("Use the dedicated file tool for this binary document or image.");
      }
      if (call.toolCall.name === "read") onReadAllowed?.(real);
      return prior;
    } catch (error) { return { block: true, reason: error instanceof Error ? error.message : "Read path denied." }; }
  };
}
