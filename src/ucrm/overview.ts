import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { databasePath, inStore } from "./store.js";

const exec = promisify(execFile);
async function ucrmTimerStatus() {
  if (process.platform !== "linux") return null;
  const {stdout} = await exec("systemctl", ["show", "product-expert-ucrm.timer",
    "-p", "LoadState", "-p", "UnitFileState", "-p", "ActiveState", "-p", "NextElapseUSecRealtime"], {timeout: 3000});
  const properties = new Map(stdout.trim().split("\n").map(line => {
    const split = line.indexOf("=");
    return [line.slice(0, split), line.slice(split + 1)];
  }));
  if (properties.get("LoadState") !== "loaded") return null;
  const next = new Date(properties.get("NextElapseUSecRealtime") ?? "");
  return {enabled: /^enabled/.test(properties.get("UnitFileState") ?? ""), active: properties.get("ActiveState") === "active",
    next: Number.isFinite(next.getTime()) ? next.toISOString() : undefined};
}
export async function ucrmOverview(dataDir: string, configured: boolean) {
  const file = databasePath(dataDir);
  const timer = await ucrmTimerStatus().catch(() => null);
  const exists = existsSync(file);
  if (!exists && !timer && !configured) return null;
  try {
    const report = exists ? inStore(file, store => {
      const pending = store.meta("lastRun");
      const run = pending ? JSON.parse(pending) : null;
      if (run?.status === "running" && Date.now() - Date.parse(run.started) > 5_400_000)
        run.status = "interrupted";
      return {lastRun: run, lastFinished: store.meta("lastSuccess")};
    }) : {lastRun: null};
    return {source: "ucrm", timer, reportAvailable: true, ...report};
  } catch {
    return {source: "ucrm", timer, reportAvailable: false, lastRun: null};
  }
}
