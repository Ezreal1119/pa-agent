import type { UcrmCatalogClient } from "./catalog-client.js";
import { identityField, matchesCatalog, reconcileCatalogRows, searchCatalog, type Catalog, type CatalogCriteria } from "./catalog-data.js";
import { inStore } from "./store.js";

export async function verifyCatalog(
  database: string, client: Pick<UcrmCatalogClient, "lookup">, module: Catalog, criteria: CatalogCriteria, signal: AbortSignal,
) {
  const local = searchCatalog(database, module, criteria);
  const candidate = local.total === 1 ? local.rows[0] : undefined;
  const exactName = candidate && criteria.name?.trim().toUpperCase() === candidate.name.toUpperCase();
  const requested = identityField(criteria);
  if (!requested && !exactName) throw new Error("Provide an exact UCRM row ID, product code, material number, or uniquely matched name.");
  const {id, productCode, materialNo} = requested ? criteria : candidate!;
  const seenAt = new Date().toISOString();
  try {
    const found = await client.lookup(module, {id, productCode, materialNo}, signal);
    signal.throwIfAborted();
    if (!found.complete || found.rows.length !== found.total) throw new Error("The online UCRM catalog lookup returned a partial result.");
    const rows = inStore(database, store => {
      const records = reconcileCatalogRows(store, module, found.rows);
      if (records.some(row => !matchesCatalog(row, {[found.selector.key]: found.selector.value})))
        throw new Error("UCRM did not apply the exact catalog filter.");
      store.applyDataset(module, records.map(row => ({id: row.id, body: row})), seenAt);
      return records.filter(row => matchesCatalog(row, criteria));
    }, true);
    return {dataset: module, source: "ucrm" as const, checkedAt: new Date().toISOString(), total: rows.length, rows: rows.slice(0, 30)};
  } catch (error) {
    signal.throwIfAborted();
    return {...local, onlineError: error instanceof Error ? error.message : "The online UCRM catalog lookup failed."};
  }
}
