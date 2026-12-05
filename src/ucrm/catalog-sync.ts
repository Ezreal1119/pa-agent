import { chmod, mkdir } from "node:fs/promises";
import path from "node:path";
import lockfile from "proper-lockfile";
import { CATALOGS, catalogSummary, datasetMeta, reconcileCatalogRows, validateCatalogRows, type Catalog, type CatalogRow } from "./catalog-data.js";
import type { UcrmCatalogClient } from "./catalog-client.js";
import { inStore } from "./store.js";

type Counts = {added: number; updated: number; removed: number; unchanged: number};
type ModuleReport = {status: "running" | "completed" | "failed" | "interrupted"; counts?: Counts; finished?: string; error?: string};
export type CatalogRun = {
  started: string; finished?: string; status: "running" | "completed" | "completed_with_errors" | "failed" | "interrupted";
  modules: Partial<Record<Catalog, ModuleReport>>;
  counts: Record<string, number>;
};
export const CATALOG_RUN_META = "catalog:lastRun";

export async function seedCatalog(file: string, module: Catalog, rows: CatalogRow[], now = new Date()) {
  validateCatalogRows(rows);
  if (!rows.length) throw new Error("The UCRM catalog CSV is empty.");
  const observed = now.toISOString();
  const summary = inStore(file, store => {
    const counts = store.applyDataset(module, rows.map(row => ({id: row.id, body: row})), observed, {
      metadata: {[datasetMeta(module, "source")]: "csv", [datasetMeta(module, "snapshotAt")]: observed},
      timestampKey: datasetMeta(module, "snapshotAt"),
    });
    return {...catalogSummary(store, module), counts};
  }, true);
  await chmod(file, 0o600);
  return summary;
}

export async function synchronizeCatalogs(
  file: string, reader: Pick<UcrmCatalogClient, "snapshot">, signal: AbortSignal,
  now: () => Date = () => new Date(),
) {
  const lockDir = path.join(path.dirname(file), "catalog-sync");
  await mkdir(lockDir, {recursive: true, mode: 0o700});
  const release = await lockfile.lock(lockDir, {stale: 60_000});
  try {
    const run: CatalogRun = {started: now().toISOString(), status: "running", modules: {}, counts: {}};
    const record = () => inStore(file, store => store.setMeta(CATALOG_RUN_META, JSON.stringify(run)), true);
    record();
    await chmod(file, 0o600);
    for (const module of CATALOGS) {
      const started = now().toISOString();
      const report: ModuleReport = {status: "running"};
      run.modules[module] = report;
      record();
      try {
        signal.throwIfAborted();
        const snapshot = await reader.snapshot(module, signal);
        signal.throwIfAborted();
        if (!snapshot.complete || !snapshot.total || snapshot.rows.length !== snapshot.total)
          throw new Error("UCRM catalog synchronization did not return a complete, nonempty snapshot.");
        const finished = now().toISOString();
        report.counts = inStore(file, store => {
          const rows = reconcileCatalogRows(store, module, snapshot.rows);
          return store.applyDataset(module, rows.map(row => ({id: row.id, body: row})), started, {
            complete: true,
            metadata: {
              [datasetMeta(module, "source")]: "sync", [datasetMeta(module, "snapshotAt")]: started,
              [datasetMeta(module, "lastSuccess")]: finished,
            },
            timestampKey: datasetMeta(module, "snapshotAt"),
          });
        }, true);
        for (const [key, count] of Object.entries(report.counts)) run.counts[key] = (run.counts[key] ?? 0) + count;
        report.status = "completed";
        report.finished = finished;
      } catch (error) {
        report.status = signal.aborted ? "interrupted" : "failed";
        report.finished = now().toISOString();
        report.error = error instanceof Error ? error.message : "UCRM catalog synchronization failed.";
        run.counts.failed = (run.counts.failed ?? 0) + 1;
      }
      record();
    }
    run.finished = now().toISOString();
    const completed = CATALOGS.filter(module => run.modules[module]?.status === "completed").length;
    run.status = completed === CATALOGS.length ? "completed" : completed ? "completed_with_errors" : signal.aborted ? "interrupted" : "failed";
    record();
    return run;
  } finally { await release(); }
}
