import { mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

export const FIELDS = ["ID", "SKU", "产品编码", "产品状态", "退回原因", "配置特点", "内部型号",
  "基础配置", "配置类型", "是否主推", "定制描述", "适配器", "料号", "包规", "配件", "产品等级", "更新时间"] as const;
export type Row = Record<(typeof FIELDS)[number], string> & Partial<Record<"内部型号_原始" | "规范化说明" | "数据提示", string>>;
export const standardTypes = ["通用型", "项目型", "项目型-T"];
const aliases = new Map([
  ["K329", "K329"], ["PT261", "PT-261"], ["SQ53PRO", "SQ53Pro"],
  ["GI-2408T PLUS", "GI-2408T Plus"], ["GI-3406T PLUS", "GI-3406T Plus"],
]);
export const modelKey = (value: string) => (aliases.get(value.trim().toUpperCase()) ?? value.trim()).toUpperCase();
export const databasePath = (dataDir: string) => path.join(dataDir, "ucrm", "assembly.sqlite");
export function hasSnapshot(file: string) {
  try { return statSync(file).isFile() && inStore(file, store => Boolean(store.meta("initialized"))); }
  catch { return false; }
}
export type Criteria = {
  model?: string; productCode?: string; materialNo?: string; type?: string; state?: string;
  feature?: string; base?: string; adapter?: string; custom?: string;
};
const exactFields = {model: "model", productCode: "code", materialNo: "material", type: "type", state: "state"} as const;
const textFields = {feature: "配置特点", base: "基础配置", adapter: "适配器", custom: "定制描述"} as const;
const exactValues = {
  model: modelKey,
  productCode: (value: string) => value.trim().toUpperCase(),
  materialNo: (value: string) => value.trim().toUpperCase(),
  type: (value: string) => value.trim(),
  state: (value: string) => value.trim(),
};
export function matchesCriteria(row: Row, criteria: Criteria) {
  const values = {model: row.内部型号, productCode: row.产品编码, materialNo: row.料号, type: row.配置类型, state: row.产品状态};
  for (const key of Object.keys(exactFields) as (keyof typeof exactFields)[]) {
    const value = criteria[key];
    if (value?.trim() && exactValues[key](values[key]) !== exactValues[key](value)) return false;
  }
  for (const key of Object.keys(textFields) as (keyof typeof textFields)[]) {
    const value = criteria[key];
    if (value?.trim() && !row[textFields[key]].toLowerCase().includes(value.trim().toLowerCase())) return false;
  }
  return true;
}
function where(criteria: Criteria) {
  const conditions = ["active=1"];
  const args: SQLInputValue[] = [];
  for (const key of Object.keys(exactFields) as (keyof typeof exactFields)[]) {
    const value = criteria[key];
    if (!value?.trim()) continue;
    conditions.push(`${exactFields[key]}=?`);
    args.push(exactValues[key](value));
  }
  for (const key of Object.keys(textFields) as (keyof typeof textFields)[]) {
    const value = criteria[key];
    if (!value?.trim()) continue;
    conditions.push("instr(lower(json_extract(body, ?)), lower(?))>0");
    args.push(`$."${textFields[key]}"`, value.trim());
  }
  return { conditions: conditions.join(" AND "), args };
}
export function validatedRows(value: unknown): Row[] {
  if (!Array.isArray(value)) throw new Error("UCRM returned an invalid row collection.");
  const seen = new Set<string>();
  return value.map(entry => {
    if (!entry || typeof entry !== "object" || !FIELDS.every(field => typeof entry[field] === "string"))
      throw new Error("UCRM result omitted a required column.");
    const row = Object.fromEntries([...FIELDS, "内部型号_原始", "规范化说明", "数据提示"].flatMap(key =>
      typeof entry[key] === "string" ? [[key, entry[key].trim()]] : [])) as Row;
    if (!row.ID || seen.has(row.ID) || !row.内部型号 || !row.产品编码) throw new Error("UCRM result contained invalid or duplicate record IDs.");
    const canonical = aliases.get(row.内部型号.toUpperCase());
    if (canonical && canonical !== row.内部型号) {
      row.内部型号_原始 ??= row.内部型号;
      row.内部型号 = canonical;
    }
    seen.add(row.ID);
    return row;
  });
}
export class Store {
  private readonly db: DatabaseSync;
  constructor(file: string, writable = false) {
    if (writable) mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
    this.db = new DatabaseSync(file, {readOnly: !writable});
    this.db.exec("PRAGMA busy_timeout=5000");
    if (writable) this.db.exec(`
      CREATE TABLE IF NOT EXISTS records (
        id TEXT PRIMARY KEY, model TEXT NOT NULL, code TEXT NOT NULL, material TEXT NOT NULL,
        type TEXT NOT NULL, state TEXT NOT NULL, updated TEXT NOT NULL, body TEXT NOT NULL,
        active INTEGER NOT NULL, observed TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS records_model ON records(model, active);
      CREATE INDEX IF NOT EXISTS records_code ON records(code, active);
      CREATE INDEX IF NOT EXISTS records_material ON records(material, active);
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS datasets (
        name TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, observed TEXT NOT NULL,
        PRIMARY KEY (name, id)
      );
    `);
  }
  datasetRows(name: string) {
    const exists = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='datasets' AND type='table'").get();
    if (!exists) return [];
    return this.db.prepare("SELECT id, body, observed FROM datasets WHERE name=?").all(name)
      .map(row => ({id: row.id as string, body: JSON.parse(row.body as string) as unknown, observed: row.observed as string}));
  }
  datasetCount(name: string) {
    const exists = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='datasets' AND type='table'").get();
    return exists ? Number(this.db.prepare("SELECT COUNT(*) AS count FROM datasets WHERE name=?").get(name)?.count) : 0;
  }
  datasetTimestamp(name: string) {
    const exists = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='datasets' AND type='table'").get();
    return exists ? this.db.prepare("SELECT MAX(observed) AS observed FROM datasets WHERE name=?").get(name)?.observed as string | null : undefined;
  }
  applyDataset(name: string, rows: {id: string; body: unknown}[], observed: string, options: {
    complete?: boolean; metadata?: Record<string, string>; timestampKey?: string;
  } = {}) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const counts = {added: 0, updated: 0, removed: 0, unchanged: 0};
      const existing = new Map(this.db.prepare("SELECT id, body, observed FROM datasets WHERE name=?")
        .all(name).map(entry => [entry.id as string, entry]));
      const write = this.db.prepare(`INSERT INTO datasets VALUES (?,?,?,?)
        ON CONFLICT(name,id) DO UPDATE SET body=excluded.body, observed=excluded.observed`);
      for (const row of rows) {
        const previous = existing.get(row.id);
        existing.delete(row.id);
        const oldBody = previous ? JSON.parse(previous.body as string) : undefined;
        const updated = (row.body as {updatedAt?: string}).updatedAt;
        const oldUpdated = oldBody?.updatedAt ?? oldBody?.updateDate;
        if (previous && (String(previous.observed) > observed || updated && typeof oldUpdated === "string" &&
          /^\d{4}-\d{2}-\d{2} /.test(oldUpdated) && oldUpdated > updated)) {
          counts.unchanged++;
          continue;
        }
        const body = JSON.stringify(row.body);
        if (!previous) counts.added++;
        else if (previous.body === body) counts.unchanged++;
        else counts.updated++;
        write.run(name, row.id, body, observed);
      }
      if (options.complete) {
        const remove = this.db.prepare("DELETE FROM datasets WHERE name=? AND id=? AND observed<=?");
        for (const id of existing.keys()) counts.removed += Number(remove.run(name, id, observed).changes);
      }
      if (!options.timestampKey || (this.meta(options.timestampKey) ?? "") <= observed) {
        for (const [key, value] of Object.entries(options.metadata ?? {})) this.setMeta(key, value);
      }
      this.db.exec("COMMIT");
      return counts;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  modelIndex(detailed = 30) {
    // One compact line per internal model: how much of it exists, which scanners
    // and platforms it covers, and how much of it is customization.
    const rows = this.db.prepare(`SELECT model,
        json_extract(body, '$."配置类型"') AS type,
        json_extract(body, '$."配置特点"') AS feature,
        json_extract(body, '$."基础配置"') AS base,
        json_extract(body, '$."产品等级"') AS level
      FROM records WHERE active=1`).all();
    type Entry = {model: string; records: number; standard: number; custom: number;
      scanners: Set<string>; platforms: Set<string>; levels: Set<string>};
    const map = new Map<string, Entry>();
    for (const row of rows) {
      const model = String(row.model ?? "");
      if (!model) continue;
      const entry = map.get(model) ?? {model, records: 0, standard: 0, custom: 0,
        scanners: new Set<string>(), platforms: new Set<string>(), levels: new Set<string>()};
      entry.records++;
      const type = String(row.type ?? "");
      if (standardTypes.includes(type)) entry.standard++;
      if (type === "定制") entry.custom++;
      const scanner = scannerOf(String(row.feature ?? ""));
      if (scanner) entry.scanners.add(scanner);
      const platform = platformOf(String(row.base ?? ""));
      if (platform) entry.platforms.add(platform);
      const level = String(row.level ?? "").trim();
      if (level) entry.levels.add(level);
      map.set(model, entry);
    }
    const all = [...map.values()].sort((a, b) => b.records - a.records || a.model.localeCompare(b.model));
    return {
      total: all.length,
      detail: all.slice(0, detailed).map(entry => ({
        model: entry.model, records: entry.records, standard: entry.standard, custom: entry.custom,
        scanners: [...entry.scanners].slice(0, 3), platforms: [...entry.platforms].slice(0, 3),
        levels: [...entry.levels].slice(0, 3),
      })),
      // Long tail stays visible by name only; fetch its detail on demand.
      others: all.slice(detailed).map(entry => entry.model),
    };
  }
  datasetProfile(name: string) {
    // Catalog bodies are already normalized catalog rows.
    const rows = this.db.prepare("SELECT body FROM datasets WHERE name=?").all(name)
      .map(row => JSON.parse(row.body as string) as Record<string, unknown>);
    const count = (key: string) => {
      const tally = new Map<string, number>();
      for (const row of rows) {
        const value = String(row[key] ?? "").trim();
        if (value) tally.set(value, (tally.get(value) ?? 0) + 1);
      }
      return [...tally.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([value, n]) => ({value, count: n}));
    };
    const prices = rows.map(row => Number(row.listPrice)).filter(value => Number.isFinite(value) && value > 0);
    return {
      count: rows.length,
      models: count("model"),
      types: count("type"),
      states: count("state"),
      priceRange: prices.length ? [Math.min(...prices), Math.max(...prices)] : [],
      missingPrice: rows.filter(row => !String(row.listPrice ?? "").trim()).length,
    };
  }
  close() { this.db.close(); }
  meta(key: string): string | undefined {
    return this.db.prepare("SELECT value FROM metadata WHERE key=?").get(key)?.value as string | undefined;
  }
  setMeta(key: string, value: string) {
    this.db.prepare("INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
  }
  overview() {
    const totals = this.db.prepare("SELECT COUNT(*) AS records, COUNT(DISTINCT model) AS models FROM records WHERE active=1").get();
    return {records: Number(totals?.records), models: Number(totals?.models), byType: this.db.prepare("SELECT type, COUNT(*) AS count FROM records WHERE active=1 GROUP BY type").all(),
      dataThrough: this.meta("lastSuccess") ?? this.meta("baselineDay"), source: this.meta("lastSuccess") ? "sync" : "csv" };
  }
  search(criteria: Criteria, limit = 20, offset = 0, groupBy?: "model" | "type" | "state" | keyof typeof textFields) {
    const {conditions, args} = where(criteria);
    const total = Number(this.db.prepare(`SELECT COUNT(*) AS count FROM records WHERE ${conditions}`).get(...args)?.count);
    const rows = this.db.prepare(`SELECT body, observed FROM records WHERE ${conditions} ORDER BY updated DESC, id LIMIT ? OFFSET ?`)
      .all(...args, limit, offset).map(row => ({...JSON.parse(row.body as string) as Row, observedAt: row.observed as string}));
    const groupedTextFields = {feature: textFields.feature, base: textFields.base, adapter: textFields.adapter, custom: textFields.custom};
    const group = groupBy && (Object.hasOwn(groupedTextFields, groupBy)
      ? `json_extract(body, '$."${groupedTextFields[groupBy as keyof typeof groupedTextFields]}"')`
      : (["model", "type", "state"] as const).find(field => field === groupBy));
    const groups = group ? this.db.prepare(`SELECT ${group} AS value, COUNT(*) AS count, COUNT(*) OVER() AS groupCount FROM records
      WHERE ${conditions} GROUP BY 1 ORDER BY count DESC, value LIMIT 100`).all(...args) : undefined;
    return {total, rows, groups, nextOffset: offset + rows.length < total ? offset + rows.length : undefined};
  }
  mentionedModels(question: string) {
    const text = question.toUpperCase();
    return this.db.prepare("SELECT DISTINCT model FROM records WHERE active=1 ORDER BY length(model) DESC").all()
      .map(row => String(row.model)).filter(model => {
        const literal = model.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`(?:^|[^A-Z0-9_-])${literal}(?=$|[^A-Z0-9_-])`).test(text);
      }).slice(0, 2);
  }
  profile(model: string) {
    const all = this.search({model}, -1).rows;
    const standard = all.filter(row => standardTypes.includes(row.配置类型));
    const custom = all.filter(row => row.配置类型 === "定制");
    const selected: Row[] = [];
    const shapes = new Set<string>();
    for (const row of custom) {
      const shape = JSON.stringify([row.配置特点, row.基础配置, row.适配器, row.定制描述.slice(0, 60)]);
      if (shapes.has(shape)) continue;
      shapes.add(shape);
      selected.push(row);
      if (selected.length === 20) break;
    }
    if (selected.length < 20) {
      const selectedIds = new Set(selected.map(row => row.ID));
      selected.push(...custom.filter(row => !selectedIds.has(row.ID)).slice(0, 20 - selected.length));
    }
    return { model: all[0]?.内部型号 ?? model, total: all.length, standard, customTotal: custom.length, customExamples: selected,
      otherTotal: all.length - standard.length - custom.length };
  }
  apply(rows: Row[], observed: string, options: {
    full?: boolean; deactivate?: string[]; bootstrap?: string; complete?: {through: string; finished: string};
  } = {}) {
    const counts = {added: 0, updated: 0, inactive: 0, unchanged: 0};
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const read = this.db.prepare("SELECT body, active, observed, updated FROM records WHERE id=?");
      const write = this.db.prepare(`INSERT INTO records VALUES (?,?,?,?,?,?,?,?,1,?)
        ON CONFLICT(id) DO UPDATE SET model=excluded.model, code=excluded.code, material=excluded.material, type=excluded.type,
        state=excluded.state, updated=excluded.updated, body=excluded.body, active=1, observed=excluded.observed`);
      for (const row of rows) {
        const existing = read.get(row.ID);
        if (existing && (String(existing.observed) > observed ||
          row.更新时间 && existing.updated && String(existing.updated) > row.更新时间)) continue;
        // Online rows have no editorial columns. Retain annotations already present in the imported snapshot.
        const previous = existing ? JSON.parse(existing.body as string) as Row : undefined;
        const body = JSON.stringify({...previous, ...row});
        const kind = !existing ? "added" : existing.body !== body || !existing.active ? "updated" : "unchanged";
        counts[kind]++;
        write.run(row.ID, modelKey(row.内部型号), exactValues.productCode(row.产品编码), exactValues.materialNo(row.料号),
          row.配置类型, row.产品状态, row.更新时间, body, observed);
      }
      const deactivate = this.db.prepare("UPDATE records SET active=0, observed=? WHERE id=? AND active=1 AND observed<=?");
      if (options.full) {
        const present = new Set(rows.map(row => row.ID));
        const active = this.db.prepare("SELECT id FROM records WHERE active=1 AND observed<=?").all(observed);
        for (const row of active) if (!present.has(String(row.id)))
          counts.inactive += Number(deactivate.run(observed, row.id!, observed).changes);
      }
      for (const id of options.deactivate ?? []) counts.inactive += Number(deactivate.run(observed, id, observed).changes);
      if (options.bootstrap) this.setMeta("initialized", this.meta("initialized") ?? options.bootstrap);
      if (options.complete) {
        this.setMeta("lastSuccess", options.complete.finished);
        this.setMeta("through", options.complete.through);
      }
      this.db.exec("COMMIT");
      return counts;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
const scannerOf = (feature: string) => {
  const match = /带[:：]\s*([^/]+)/.exec(feature);
  return (match?.[1] ?? "").trim().slice(0, 28);
};
const platformOf = (base: string) => {
  const android = /安卓(\d+)/.exec(base)?.[1];
  const ram = /RAM:(\d+)GB/.exec(base)?.[1];
  const rom = /ROM:(\d+)GB/.exec(base)?.[1];
  if (!android && !ram && !rom) return "";
  return [android ? "A" + android : "", ram && rom ? ram + "+" + rom : ""].filter(Boolean).join("·");
};

export function inStore<T>(file: string, work: (store: Store) => T, writable = false) {
  const store = new Store(file, writable);
  try { return work(store); } finally { store.close(); }
}
