import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UcrmClient, ucrmConnection } from "./client.js";
import { databasePath } from "./store.js";
import { scheduledMode, seed, synchronizeDatasets, synchronizeUcrm } from "./sync.js";

const dataDir = path.resolve(process.env.AGENT_DATA_DIR ?? ".data");
const resources = fileURLToPath(new URL("../../resources", import.meta.url));
const database = databasePath(dataDir);
const client = new UcrmClient(resources, path.join(dataDir, "ucrm"), ucrmConnection());
const controller = new AbortController();
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => controller.abort());
try {
  const [operation, input] = process.argv.slice(2);
  if (operation === "import-csv" && input) {
    const rows = await client.csv(path.resolve(input), AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]));
    console.log(JSON.stringify(await seed(database, rows)));
  } else if (operation === "scheduled" || operation === "full" || operation === "incremental") {
    const mode = operation === "scheduled" ? scheduledMode(new Date()) : operation;
    const result = await synchronizeUcrm(database, client, mode, AbortSignal.any([controller.signal, AbortSignal.timeout(5_400_000)]));
    const datasets = result.status === "completed"
      ? await synchronizeDatasets(database, client, controller.signal) : {};
    console.log(JSON.stringify({...result, datasets}));
    if (result.status !== "completed") process.exitCode = 1;
  } else {
    throw new Error("Usage: ucrm:sync import-csv /path/to/snapshot.csv | incremental | full | scheduled");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "The UCRM operation failed.");
  process.exitCode = 1;
}
