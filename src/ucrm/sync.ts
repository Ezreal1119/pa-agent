import { randomUUID } from "node:crypto";
import { mkdir, chmod } from "node:fs/promises";
import path from "node:path";
import lockfile from "proper-lockfile";
import { UcrmClient } from "./client.js";
import { inStore, validatedRows, type Row } from "./store.js";

export type SyncMode = "incremental" | "full";
type Report = {
  id: string; mode: SyncMode; started: string; finished?: string;
  status: "running" | "completed" | "failed" | "interrupted";
  counts: Record<string, number>;
  error?: string;
};
const dateFormat = new Intl.DateTimeFormat("en-CA", {timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit"});
const weekdayFormat = new Intl.DateTimeFormat("en", {timeZone: "Asia/Shanghai", weekday: "short"});
export const beijingDay = (date: Date) => dateFormat.format(date);
export const scheduledMode = (date: Date): SyncMode => weekdayFormat.format(date) === "Sun" ? "full" : "incremental";
function previousDay(day: string) {
  const date = new Date(day + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}
export async function seed(file: string, rows: Row[], now = new Date()) {
  rows = validatedRows(rows);
  if (!rows.length) throw new Error("The original UCRM snapshot is empty.");
  await mkdir(path.dirname(file), {recursive: true, mode: 0o700});
  const release = await lockfile.lock(path.dirname(file), {stale: 60_000});
  try {
    const snapshotTime = rows.map(row => row.更新时间).filter(value => /^\d{4}-\d{2}-\d{2}/.test(value)).sort().at(-1);
    const day = snapshotTime?.slice(0, 10);
    const observed = day ? new Date(day + "T00:00:00+08:00").toISOString() : "1970-01-01T00:00:00.000Z";
    const result = inStore(file, store => {
      const counts = store.apply(rows, observed, { bootstrap: now.toISOString() });
      if (day && !store.meta("through") && !store.meta("baselineDay")) store.setMeta("baselineDay", day);
      return {...store.overview(), counts};
    }, true);
    await chmod(file, 0o600);
    return result;
  } finally { await release(); }
}
export async function synchronizeUcrm(
  file: string, reader: Pick<UcrmClient, "query">, mode: SyncMode, signal: AbortSignal,
  now: () => Date = () => new Date(),
) {
  await mkdir(path.dirname(file), {recursive: true, mode: 0o700});
  const release = await lockfile.lock(path.dirname(file), {stale: 60_000});
  try {
    const started = now();
    const oldState = inStore(file, store => ({through: store.meta("through") ?? store.meta("baselineDay"), total: Number(store.overview().records)}), true);
    await chmod(file, 0o600);
    const run: Report = {
      id: randomUUID(), mode: oldState.through ? mode : "full", status: "running", counts: {}, started: started.toISOString(),
    };
    const record = () => inStore(file, store => store.setMeta("lastRun", JSON.stringify(run)), true);
    record();
    try {
      const result = await reader.query(run.mode === "incremental" && oldState.through ? {since: previousDay(oldState.through)} : {}, 1_000, signal);
      signal.throwIfAborted();
      if (!result.complete || result.total !== result.rows.length || run.mode === "full" && oldState.total > 0 && !result.total)
        throw new Error("The UCRM scan was incomplete or unexpectedly empty.");
      run.finished = now().toISOString();
      inStore(file, store => {
        run.counts = store.apply(result.rows, run.started, {
          full: run.mode === "full", bootstrap: run.started,
          complete: {through: beijingDay(started), finished: run.finished!},
        });
      }, true);
      run.status = "completed";
    } catch (error) {
      run.finished = now().toISOString();
      run.status = signal.aborted ? "interrupted" : "failed";
      run.counts = {failed: 1};
      run.error = error instanceof Error ? error.message : "The UCRM sync failed.";
    }
    record();
    return run;
  } finally { await release(); }
}

export async function synchronizeDatasets(
  file: string, reader: Pick<UcrmClient, "parts" | "software">, signal: AbortSignal,
  now: () => Date = () => new Date(),
) {
  const observed = now().toISOString();
  const counts: Record<string, number> = {};
  const loaders = [["parts", () => reader.parts(signal)], ["software", () => reader.software(signal)]] as const;
  for (const [name, load] of loaders) {
    signal.throwIfAborted();
    const data = await load();
    if (!Number.isSafeInteger(data.total) || data.total <= 0 || data.rows.length !== data.total)
      throw new Error(`The UCRM ${name} scan was incomplete.`);
    counts[name] = inStore(file, store => store.replaceDataset(name, data.rows, observed), true);
  }
  return counts;
}
