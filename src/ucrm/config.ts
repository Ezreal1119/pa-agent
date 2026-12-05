import fs from "node:fs";
import path from "node:path";
import { ucrmConnection, type UcrmConnection } from "./client.js";
import { databasePath } from "./store.js";

export type UcrmOptions = { enabled?: boolean; connection?: UcrmConnection };
export const ucrmPrompt = (resourcesDir: string) => fs.readFileSync(path.join(resourcesDir, "agents/ucrm/system.md"), "utf8");
export function ucrmConfig(resourcesDir: string, dataDir: string, options: UcrmOptions = {}) {
  return {
    enabled: options.enabled ?? false, directory: path.join(dataDir, "ucrm"), database: databasePath(dataDir),
    prompt: options.enabled ? ucrmPrompt(resourcesDir) : "", connection: options.connection ?? ucrmConnection(),
    timeoutMs: 180_000, maxToolCalls: 50, maxModelRequests: 50, maxDelegations: 3, concurrency: 2, queueLimit: 8,
  };
}
