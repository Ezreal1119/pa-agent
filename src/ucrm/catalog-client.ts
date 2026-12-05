import { runUcrmReader, type UcrmConnection } from "./client.js";
import { catalogRow, type Catalog, type CatalogIdentity, type CatalogRow, type CatalogSnapshot } from "./catalog-data.js";

type LookupField = keyof CatalogIdentity;
export type CatalogLookup = CatalogSnapshot & {selector: {key: LookupField; value: string}};
type Filters = Partial<Record<LookupField, string>>;
export type CatalogFilters = Partial<Record<Catalog, Filters>>;

function fields(raw?: string): Filters {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    const entries = Object.entries(value);
    if (entries.some(([key, name]) => !["id", "productCode", "materialNo"].includes(key) ||
      typeof name !== "string" || !/^[a-z][a-z0-9_]{0,48}$/i.test(name) || /^(pageno|pagesize|orderby|offset|limit)$/i.test(name)))
      throw new Error();
    return Object.fromEntries(entries) as Filters;
  } catch {
    return {};
  }
}
export const catalogFilters = (env: NodeJS.ProcessEnv = process.env): CatalogFilters => ({
  parts: fields(env.UCRM_PARTS_LOOKUP_FIELDS), software: fields(env.UCRM_SOFTWARE_LOOKUP_FIELDS),
});

function rows(module: Catalog, input: unknown): CatalogRow[] {
  if (!Array.isArray(input)) throw new Error("UCRM catalog did not return a row list.");
  return input.map(entry => {
    if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || !entry.body ||
      typeof entry.body !== "object" || Array.isArray(entry.body)) throw new Error("UCRM catalog returned a malformed record.");
    const row = catalogRow(module, entry.body, entry.id.trim());
    if (!row.model || !row.productCode || !row.name) throw new Error("UCRM catalog omitted a required record field.");
    return row;
  });
}
export class UcrmCatalogClient {
  constructor(private resourcesDir: string, private connection: UcrmConnection, private filters: CatalogFilters = {}) {}

  private read(module: Catalog, mode: "csv" | "snapshot" | "lookup", input: unknown, signal: AbortSignal, source?: string) {
    // The catalog worker opens a fresh session through normal UCRM sign-in.
    const connection = mode === "csv" ? {python: this.connection.python} : this.connection;
    return runUcrmReader(this.resourcesDir, connection, "catalog-reader.py",
      [mode, module, ...(source ? [source] : [])], input, signal);
  }

  async importCsv(module: Catalog, file: string, signal: AbortSignal) {
    return rows(module, (await this.read(module, "csv", null, signal, file)).rows);
  }

  private async query(module: Catalog, mode: "snapshot" | "lookup", input: unknown, signal: AbortSignal): Promise<CatalogSnapshot> {
    const raw = await this.read(module, mode, input, signal);
    const found = rows(module, raw.rows);
    if (!Number.isSafeInteger(raw.total) || raw.total < found.length || typeof raw.complete !== "boolean" ||
      raw.complete !== (found.length === raw.total)) throw new Error("UCRM catalog pagination was inconsistent.");
    return {total: raw.total as number, complete: raw.complete, rows: found};
  }

  snapshot(module: Catalog, signal: AbortSignal) {
    return this.query(module, "snapshot", null, signal);
  }

  async lookup(module: Catalog, filter: CatalogIdentity, signal: AbortSignal): Promise<CatalogLookup> {
    for (const key of ["id", "productCode", "materialNo"] as const) {
      const value = filter[key]?.trim();
      const name = this.filters[module]?.[key];
      if (value && name) return {...await this.query(module, "lookup", {field: name, value}, signal), selector: {key, value}};
    }
    throw new Error("The exact online filter for this UCRM catalog identifier has not been verified.");
  }
}
