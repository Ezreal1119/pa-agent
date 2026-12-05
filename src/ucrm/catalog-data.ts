import { inStore, modelKey, type Store } from "./store.js";

export const CATALOGS = ["parts", "software"] as const;
export type Catalog = (typeof CATALOGS)[number];
export const isCatalog = (value: unknown): value is Catalog => CATALOGS.some(name => name === value);
export type CatalogCriteria = {
  id?: string; model?: string; productCode?: string; materialNo?: string; name?: string; state?: string; type?: string;
};
export type CatalogGroup = "model" | "state" | "type";
export type CatalogIdentity = Pick<CatalogCriteria, "id" | "productCode" | "materialNo">;
export type CatalogRow = {
  id: string; name: string; model: string; productCode: string; materialNo: string; description: string;
  state: string; type: string; moq: string; listPrice: string; ordinaryPrice: string; agentPrice: string; updatedAt: string;
};
export type CatalogSnapshot = { total: number; complete: boolean; rows: CatalogRow[] };
const identityFields = ["id", "productCode", "materialNo"] as const;
export const identityField = (criteria: CatalogIdentity) => identityFields.find(field => criteria[field]?.trim());
const scalar = (value: unknown) => typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
const normalized = (input: string) => input.trim().toUpperCase();

export function catalogRow(name: Catalog, raw: Record<string, unknown>, id = scalar(raw.id ?? raw.ID)): CatalogRow {
  const part = name === "parts";
  // UCRM headers carry stray spaces ("List Price (人民币)"), so keep a space-free index too.
  const tight: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) tight[String(key).replace(/\s+/g, "")] = value;
  const date = scalar(raw.updatedAt ?? raw.updateDate ?? raw.updateDateStr ?? raw["更新时间"]);
  return {
    id,
    name: scalar(raw.name ?? raw[part ? "配件名称" : "软件名称"]),
    model: scalar(raw.model ?? raw.innerType ?? raw["产品型号"]),
    productCode: scalar(raw.productCode ?? raw.innerCode ?? raw["产品编码"]),
    materialNo: scalar(raw.materialNo ?? raw.material ?? raw["料号"]),
    description: scalar(raw.description ?? raw.describe ?? raw["描述"]),
    state: scalar(raw.state ?? raw.status ?? raw["配件状态"]),
    type: scalar(raw.type ?? raw.packType ?? raw["类型"]),
    moq: scalar(raw.moq ?? raw.MOQ),
    listPrice: scalar(raw.listPrice ?? tight["ListPrice(人民币)"] ?? tight["ListPrice"] ?? raw["目录价"]),
    ordinaryPrice: part ? scalar(raw.ordinaryPrice) : "",
    agentPrice: part ? scalar(raw.agentPrice) : "",
    updatedAt: /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(date) ? date.replace("T", " ") : "",
  };
}

export function matchesCatalog(row: CatalogRow, filters: CatalogCriteria) {
  if (filters.model?.trim() && modelKey(row.model) !== modelKey(filters.model)) return false;
  for (const key of [...identityFields, "state", "type"] as const) {
    const value = filters[key];
    if (value?.trim() && normalized(row[key]) !== normalized(value)) return false;
  }
  return !filters.name?.trim() || normalized(row.name).includes(normalized(filters.name));
}

export function storedCatalog(store: Store, module: Catalog) {
  return store.datasetRows(module).filter(entry => entry.body && typeof entry.body === "object" && !Array.isArray(entry.body))
    .map(entry => ({
      row: catalogRow(module, entry.body as Record<string, unknown>, entry.id),
      observedAt: entry.observed,
    }));
}

function key(row: CatalogRow) {
  return row.productCode && row.model && row.name
    ? JSON.stringify([normalized(row.productCode), normalized(row.materialNo), modelKey(row.model), normalized(row.name)])
    : undefined;
}

export function reconcileCatalogRows(store: Store, module: Catalog, rows: CatalogRow[]) {
  const local = storedCatalog(store, module);
  const byFields = new Map<string, string | null>();
  for (const {row} of local) {
    const fields = key(row);
    if (!fields) continue;
    byFields.set(fields, byFields.has(fields) ? null : row.id);
  }
  // Keep source IDs. Recover a missing ID only from a uniquely matched existing record.
  const result = rows.map(row => {
    if (row.id) return row;
    const fields = key(row);
    const known = fields && byFields.get(fields);
    return known ? {...row, id: known} : row;
  });
  validateCatalogRows(result);
  return result;
}

export function validateCatalogRows(rows: CatalogRow[]) {
  const ids = new Set<string>();
  for (const row of rows) {
    if (!row.id || !row.name || !row.model || !row.productCode || ids.has(row.id))
      throw new Error("UCRM catalog data has missing fields or ambiguous record identifiers.");
    ids.add(row.id);
  }
  return rows;
}

export const datasetMeta = (module: Catalog, field: "source" | "snapshotAt" | "lastSuccess") => `catalog:${module}:${field}`;
export function catalogSummary(store: Store, module: Catalog) {
  return {
    count: store.datasetCount(module),
    snapshotSource: store.meta(datasetMeta(module, "source")) ?? "existing snapshot",
    snapshotAt: store.meta(datasetMeta(module, "snapshotAt")) ?? store.datasetTimestamp(module),
    lastSuccess: store.meta(datasetMeta(module, "lastSuccess")),
  };
}

export function searchCatalog(file: string, module: Catalog, criteria: CatalogCriteria, limit = 20, offset = 0, groupBy?: CatalogGroup) {
  return inStore(file, store => {
    const results = storedCatalog(store, module).filter(({row}) => matchesCatalog(row, criteria));
    results.sort((a, b) => b.row.updatedAt.localeCompare(a.row.updatedAt) || a.row.id.localeCompare(b.row.id));
    const grouped = new Map<string, number>();
    if (groupBy) for (const {row} of results) {
      const value = row[groupBy];
      grouped.set(value, (grouped.get(value) ?? 0) + 1);
    }
    const groups = groupBy ? [...grouped].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
      .slice(0, 100).map(([value, count]) => ({value, count})) : undefined;
    return {
      source: "local" as const, dataset: module, ...catalogSummary(store, module), total: results.length, groups,
      rows: results.slice(offset, offset + limit).map(({row, observedAt}) => ({...row, observedAt})),
      nextOffset: offset + limit < results.length ? offset + limit : undefined,
    };
  });
}
