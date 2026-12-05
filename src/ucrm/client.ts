import { spawn } from "node:child_process";
import path from "node:path";
import { validatedRows } from "./store.js";

export type OnlineRequest = { model?: string; productCode?: string; materialNo?: string; since?: string; feature?: string; base?: string; adapter?: string };
export type UcrmConnection = { baseUrl?: string; user?: string; password?: string; tenant?: string; privateHttp?: boolean; python?: string };
export const ucrmConnection = (env: NodeJS.ProcessEnv = process.env): UcrmConnection => ({
  baseUrl: env.UCRM_BASE_URL, user: env.UCRM_USER, password: env.UCRM_PASS, tenant: env.UCRM_TENANT,
  privateHttp: env.UCRM_PRIVATE_HTTP === "1", python: env.UCRM_PYTHON,
});
const messages: Record<string, string> = {
  "auth-required": "UCRM requires an authorized session. Check the service account and its sign-in setup.",
  "unconfigured": "UCRM online access is not configured.",
  "invalid-page": "UCRM did not return a valid product assembly page.",
  "invalid-csv": "The CSV is missing product assembly columns.",
  "incomplete": "UCRM pagination changed or did not return a complete result.",
  "network": "UCRM could not be reached.",
  "invalid-lookup": "The UCRM catalog filter is invalid.",
};
export class UcrmClient {
  constructor(private resourcesDir: string, private stateDir: string, private connection: UcrmConnection) {}
  private read(mode: string, target: string, input: unknown, signal: AbortSignal) {
    return runUcrmReader(this.resourcesDir, this.connection, "reader.py", [mode, target], input, signal);
  }
  async csv(input: string, signal: AbortSignal) {
    return validatedRows((await this.read("csv", input, null, signal)).rows);
  }
  async query(criteria: OnlineRequest, maxPages: number, signal: AbortSignal) {
    const page = await this.read("query", this.stateDir, {criteria, maxPages}, signal);
    const rows = validatedRows(page.rows);
    if (!Number.isSafeInteger(page.total) || page.total < rows.length ||
        typeof page.complete !== "boolean" || page.complete !== (page.total === rows.length))
      throw new Error("UCRM results did not match the reported total.");
    return {total: page.total as number, complete: page.complete as boolean, rows};
  }
}

export async function runUcrmReader(resourcesDir: string, connection: UcrmConnection, script: "reader.py" | "catalog-reader.py",
  args: string[], input: unknown, signal: AbortSignal) {
  signal.throwIfAborted();
  const raw = await new Promise<string>((resolve, reject) => {
    const {baseUrl, user, password, tenant, privateHttp, python} = connection;
    const child = spawn(python || "python3", [path.join(resourcesDir, "agents/ucrm", script), ...args], {
      env: {
        PATH: process.env.PATH, LANG: "C.UTF-8", PYTHONDONTWRITEBYTECODE: "1", UCRM_BASE_URL: baseUrl, UCRM_USER: user, UCRM_PASS: password,
        UCRM_TENANT: tenant, UCRM_PRIVATE_HTTP: privateHttp ? "1" : undefined,
      },
      stdio: ["pipe", "pipe", "ignore"], signal,
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 32 * 1024 * 1024) {
        child.kill();
        reject(new Error("UCRM response exceeded the size limit."));
      } else chunks.push(chunk);
    });
    child.stdin.on("error", () => {});
    child.on("error", () => reject(signal.reason ?? new Error("The UCRM reader could not start.")));
    child.on("close", code => code === 0 ? resolve(Buffer.concat(chunks).toString("utf8")) : reject(signal.reason ?? new Error("The UCRM reader stopped unexpectedly.")));
    child.stdin.end(JSON.stringify(input));
  });
  const value = JSON.parse(raw);
  if (script === "catalog-reader.py" && value.error === "invalid-csv") throw new Error("The catalog CSV is missing required columns.");
  if (script === "catalog-reader.py" && value.error === "invalid-page") throw new Error("UCRM did not return a valid catalog page.");
  if (value.error) throw new Error(messages[value.error] ?? "The UCRM reader could not complete the request.");
  return value;
}
