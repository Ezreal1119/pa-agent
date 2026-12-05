# UCRM Agent

The specialist reads the Product Assembly list with a normally authorized account. The local SQLite snapshot and cached UCRM session live under `AGENT_DATA_DIR/ucrm`. Keep the original CSV and UCRM credentials outside Git.

## Initialize and enable

From the application directory, build and import the UTF-8 CSV as the same account that runs the Web service. Make the CSV readable to this account for the duration of the import.

```sh
npm run build
npm run ucrm:sync -- import-csv /absolute/path/to/product-assembly.csv
```

The supplied December snapshot imports 3,295 rows and 220 internal models. Re-imports are idempotent. Restart the Web service after the first import, then enable UCRM Agent on **Sub-Agents**. The enabled agent follows the ONES Agent channel scope. Local queries work as soon as the snapshot is available.

## Live reads and daily synchronization

Set `UCRM_BASE_URL`, `UCRM_USER` and `UCRM_PASS` in the server's existing environment configuration. Set `UCRM_TENANT` when the account uses a tenant other than `100`. Python 3 is required. Use the authorized HTTPS entry point or a private HTTP route approved for this integration. Set `UCRM_PRIVATE_HTTP=1` only for the latter. Complete any account binding in the normal UCRM sign-in flow. The reader expects the normal redirect to the authenticated index.

Verify a known product code and material number against UCRM and try a manual incremental run with the same service account.

```sh
npm run ucrm:sync -- incremental
```

After the first successful run, install and enable `deploy/product-expert-ucrm.service` and `deploy/product-expert-ucrm.timer` using the existing VPS systemd workflow. The units assume `/opt/ProductExpertCloud`, service account `productexpert`, and the standard `.data/ucrm` directory. The timer runs at 05:00 Beijing time, with a full reconciliation on Sunday. Use `npm run ucrm:sync -- full` for a manual reconciliation.

The workspace's **Scheduled tasks** panel shows the most recent run, the last successful sync, and change counts. Incomplete scans keep the previous snapshot and sync date. UCRM errors fall back to clearly labeled local data during a chat.


## Accessory and software catalogs

Import the provided CSV files into the existing SQLite store. The importer keeps records outside the scope of the CSV.

```sh
npm run ucrm:sync -- catalog-import parts /absolute/path/to/accessories.csv
npm run ucrm:sync -- catalog-import software /absolute/path/to/software.csv
```

Catalog requests use a fresh authorized login and a dedicated worker. The VPS needs access to the two modules under its UCRM service account. Batch questions use the SQLite snapshot. To enable single-record online checks, configure `UCRM_PARTS_LOOKUP_FIELDS` and `UCRM_SOFTWARE_LOOKUP_FIELDS` as JSON objects mapping `id`, `productCode`, or `materialNo` to the exact filters confirmed for each authorized module. Omit unsupported fields. The reader checks that the whole bounded response matches the filter.

Run `npm run ucrm:sync -- catalog-scheduled` to validate both datasets before enabling `product-expert-ucrm-catalog.timer`. The separate timer runs at 05:00 Beijing time. Each dataset is updated after the full authorized scan passes completeness and identity checks. Scheduled tasks shows the last result for each dataset. A failed run keeps its previous snapshot.
