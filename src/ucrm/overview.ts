import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { catalogSummary, CATALOGS } from "./catalog-data.js";
import { CATALOG_RUN_META, type CatalogRun } from "./catalog-sync.js";
import { databasePath, inStore } from "./store.js";

const exec = promisify(execFile);
async function ucrmTimerStatus(unit: "product-expert-ucrm.timer" | "product-expert-ucrm-catalog.timer") {
  if (process.platform !== "linux") return null;
  const {stdout} = await exec("systemctl", ["show", unit,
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
  const timer = await ucrmTimerStatus("product-expert-ucrm.timer").catch(() => null);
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


export async function ucrmCatalogOverview(dataDir: string) {
  const file = databasePath(dataDir);
  const timer = await ucrmTimerStatus("product-expert-ucrm-catalog.timer").catch(() => null);
  if (!existsSync(file) && !timer) return null;
  try {
    const data = existsSync(file) ? inStore(file, store => {
      const saved = store.meta(CATALOG_RUN_META);
      const run = saved ? JSON.parse(saved) as CatalogRun : null;
      if (run?.status === "running" && Date.now() - Date.parse(run.started) > 5_400_000) run.status = "interrupted";
      const modules = CATALOGS.map(name => {
        const summary = catalogSummary(store, name);
        const module = run?.modules[name];
        const status = run?.status === "interrupted" && module?.status === "running" ? "interrupted" : module?.status;
        return {name, ...summary, ...module, status};
      });
      return {lastRun: run, modules};
    }) : {lastRun: null, modules: []};
    if (!timer && !data.lastRun && !data.modules.some(module => module.count > 0)) return null;
    return {source: "ucrm-catalog", timer, reportAvailable: true, ...data};
  } catch {
    return {source: "ucrm-catalog", timer, reportAvailable: false, lastRun: null, modules: []};
  }
}
