import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UcrmClient, ucrmConnection } from "./client.js";
import { databasePath } from "./store.js";
import { scheduledMode, seed, synchronizeUcrm } from "./sync.js";
import { UcrmCatalogClient, catalogFilters } from "./catalog-client.js";
import { isCatalog } from "./catalog-data.js";
import { seedCatalog, synchronizeCatalogs } from "./catalog-sync.js";

const dataDir = path.resolve(process.env.AGENT_DATA_DIR ?? ".data");
const resources = fileURLToPath(new URL("../../resources", import.meta.url));
const database = databasePath(dataDir);
const directory = path.join(dataDir, "ucrm");
const connection = ucrmConnection();
const controller = new AbortController();
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => controller.abort());
try {
  const [operation, input, csvFile] = process.argv.slice(2);
  if (operation === "import-csv" && input) {
    const client = new UcrmClient(resources, directory, connection);
    const rows = await client.csv(path.resolve(input), AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]));
    console.log(JSON.stringify(await seed(database, rows)));
  } else if (operation === "catalog-import" && isCatalog(input) && csvFile) {
    const client = new UcrmCatalogClient(resources, connection);
    const rows = await client.importCsv(input, path.resolve(csvFile), AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]));
    console.log(JSON.stringify(await seedCatalog(database, input, rows)));
  } else if (operation === "catalog-scheduled" && !input) {
    const client = new UcrmCatalogClient(resources, connection, catalogFilters());
    const result = await synchronizeCatalogs(database, client, AbortSignal.any([controller.signal, AbortSignal.timeout(5_400_000)]));
    console.log(JSON.stringify(result));
    if (result.status !== "completed") process.exitCode = 1;
  } else if (operation === "scheduled" || operation === "full" || operation === "incremental") {
    const client = new UcrmClient(resources, directory, connection);
    const mode = operation === "scheduled" ? scheduledMode(new Date()) : operation;
    const result = await synchronizeUcrm(database, client, mode, AbortSignal.any([controller.signal, AbortSignal.timeout(5_400_000)]));
    console.log(JSON.stringify(result));
    if (result.status !== "completed") process.exitCode = 1;
  } else {
    throw new Error("Usage: ucrm:sync import-csv /path/to/snapshot.csv | incremental | full | scheduled | catalog-import parts|software /path/to/snapshot.csv | catalog-scheduled");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "The UCRM operation failed.");
  process.exitCode = 1;
}
