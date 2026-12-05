import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { delegationSchema } from "../sub-agents/delegation.js";
import type { TaskReceipt } from "../sub-agents/tasks.js";
import { inStore, matchesCriteria, type Row } from "./store.js";
import type { UcrmClient } from "./client.js";
import type { UcrmCatalogClient } from "./catalog-client.js";
import { CATALOGS, catalogSummary, searchCatalog, type CatalogCriteria } from "./catalog-data.js";
import { verifyCatalog } from "./catalog-ops.js";

export const UCRM_GUIDANCE = "Call ask_ucrm_agent for UCRM product assembly queries: existing configurations, product codes, material numbers, approval status, and customization details. Pass exact identifiers when known. This is the source for matching a complete configuration to an assembly record. Call the same tool for UCRM accessory or software catalog questions, including part names, compatible models, material numbers and catalog prices. Pass module parts for accessory catalog queries and software for software catalog queries. General model questions can use the product knowledge base.";
export const UCRM_DELEGATION_TOOL = {
  name: "ask_ucrm_agent", label: "Query UCRM",
  description: "Search product assembly records and configuration combinations. Supports internal model, product code, material number, approval status and customization, with live verification for specific records. Also queries UCRM accessory and software catalogs by model, code, material number and name, with catalog pricing and authorized per-record verification.",
};
const field = Type.Optional(Type.String({minLength: 1, maxLength: 300}));
const described = (description: string) => Type.Optional(Type.String({minLength: 1, maxLength: 300, description}));
const identifier = {model: field, productCode: field, materialNo: field};
const filters = {
  model: described("内部型号 (internal model): the short SQ-style code, e.g. SQ66, SQ66V, SQ53ST. Broad match — several rows per model."),
  productCode: described("产品编码 (product code): exact, identifies one configuration. Use when the user names a specific code."),
  materialNo: described("料号 (material number): exact, identifies one configuration. Use when the user asks about a material number."),
  type: described("配置类型 (configuration type): 通用型, 项目型, 项目型-T, 定制. Local snapshot only."),
  state: described("产品状态 (approval state): e.g. 已审核, 已提交, 未提交, 退回. Local snapshot only."),
  feature: described("配置特点 (configuration feature): in practice the scanner head and its combination, e.g. HS7, N6803, SE2030S. Substring match."),
  base: described("基础配置 (base configuration): platform, CPU, memory, screen, battery, radio bands. Substring match."),
  adapter: described("适配器规格 (adapter specification): 中规, 欧规, 英规, 美规 and similar. Accepts the label or the UCRM code."),
  custom: described("定制描述 (customization note): e.g. \"在 DT66-A2 基础上增加腕带\". Substring match. Local snapshot only."),
};
const catalogModule = Type.Union([Type.Literal("parts"), Type.Literal("software")],
  {description: "parts = 配件列表 (accessory catalog), software = 软件列表 (software catalog)."});
const delegation = Type.Object({...delegationSchema.properties, ...identifier,
  module: Type.Optional(Type.Union([Type.Literal("assembly"), Type.Literal("parts"), Type.Literal("software")]))}, {additionalProperties: false});
export type UcrmDelegation = Static<typeof delegation>;
export type UcrmAnswer = TaskReceipt & {answer: string; status: "completed" | "partial" | "failed" | "cancelled" | "interrupted"};
export function makeUcrmDelegation(invoke?: (input: UcrmDelegation, id: string, signal?: AbortSignal) => Promise<UcrmAnswer>) {
  return defineTool({
    ...UCRM_DELEGATION_TOOL, parameters: delegation, promptGuidelines: [UCRM_GUIDANCE],
    async execute(id, args, signal) {
      if (!invoke) throw new Error("UCRM delegation is unavailable in a configuration preview.");
      const {answer, ...receipt} = await invoke(args, id, signal);
      return {content: [{type: "text", text: answer}], details: {ucrmTask: receipt}};
    },
  });
}
export const UCRM_INTERNAL_TOOLS = [
  {name: "get_ucrm_model_profile", label: "Read model profile", description: "Get standard combinations and representative custom configurations for an exact internal model."},
  {name: "search_ucrm_assemblies", label: "Search local UCRM records", description: "Filter, count, and group local product assembly records. Combine conditions on the same row."},
  {name: "verify_ucrm_assembly", label: "Verify in UCRM", description: "Check exact identifiers or a model's configurations against the live system. Pass a product code or material number when known."},
  {name: "search_ucrm_catalog", label: "Search UCRM catalogs", description: "Search the local accessory catalog (module parts) or software catalog (module software) by compatible model, product code, material number, name, status or pack type. Returns counts, groups and paginated rows."},
  {name: "verify_ucrm_catalog", label: "Verify a UCRM catalog record", description: "Verify one accessory or software record against live UCRM by product code or material number, then record confirmed changes in the local snapshot."},
] as const;
const compact = (row: Row) => ({
  id: row.ID, model: row.内部型号, productCode: row.产品编码, materialNo: row.料号,
  state: row.产品状态, type: row.配置类型, feature: row.配置特点, base: row.基础配置,
  adapter: row.适配器, custom: row.定制描述.slice(0, 300), customTruncated: row.定制描述.length > 300,
  updated: row.更新时间, dataNote: row.数据提示,
});
export function startupProfile(file: string, identifiers: Pick<UcrmDelegation, "model" | "productCode" | "materialNo" | "module">, question = "") {
  const {model, productCode, materialNo, module} = identifiers;
  if (module === "parts" || module === "software") {
    const criteria = {model, productCode, materialNo};
    return (model || productCode || materialNo) ? searchCatalog(file, module, criteria, 8)
      : inStore(file, store => ({module, ...catalogSummary(store, module), profile: store.datasetProfile(module)}));
  }
  return inStore(file, store => {
    const overview = store.overview();
    const hit = productCode || materialNo ? store.search({productCode, materialNo}, 5) : undefined;
    const models = model ? [model] : hit?.rows.length ? [...new Set(hit.rows.map(row => row.内部型号))].slice(0, 2) : store.mentionedModels(question);
    return {
      overview, catalogs: Object.fromEntries(CATALOGS.map(name => [name, catalogSummary(store, name)])),
      modelIndex: store.modelIndex(),
      identifiedRows: hit?.rows.map(compact),
      profiles: models.map(target => {
        const profile = store.profile(target);
        const typeCounts: Record<string, number> = {};
        for (const row of profile.standard) typeCounts[row.配置类型] = (typeCounts[row.配置类型] ?? 0) + 1;
        return {...profile, standardTotal: profile.standard.length, typeCounts,
          standard: profile.standard.slice(0, 12).map(compact), customExamples: profile.customExamples.map(compact)};
      }),
    };
  });
}
export function ucrmReadTools(database: string, client: Pick<UcrmClient, "query">, signal: AbortSignal, onCall: () => void,
  catalogClient?: Pick<UcrmCatalogClient, "lookup">) {
  const textResult = (value: unknown) => ({content: [{type: "text" as const, text: JSON.stringify(value)}], details: {}});
  const catalogCriteria = {
    module: catalogModule,
    model: described("适配型号 (parts) / 产品型号 (software), an internal model such as DT50 or SQ66. Broad match; local snapshot only."),
    productCode: described("产品编码 (parts innerCode, software 产品编码). Exact. One of the two identifiers accepted for live verification."),
    materialNo: described("料号 (parts material, software 料号). Exact. One of the two identifiers accepted for live verification."),
    id: described("UCRM row id. Exact; local snapshot only."),
    name: described("配件名称 (parts) / 软件名称 (software). Substring match; local snapshot only."),
    state: described("配件状态 (parts), e.g. ENABLED. Exact; local snapshot only."),
    type: described("parts: packType, the packaging language type (UROVO中文 / UROVO英文) — not a product category. software: usually empty. Exact; local snapshot only."),
  };
  return [
    defineTool({
      ...UCRM_INTERNAL_TOOLS[0], parameters: Type.Object({model: Type.String({minLength: 1, maxLength: 100})}, {additionalProperties: false}),
      async execute(_id, args) { onCall(); return textResult(startupProfile(database, args)); },
    }),
    defineTool({
      ...UCRM_INTERNAL_TOOLS[1], parameters: Type.Object({
        ...filters, limit: Type.Optional(Type.Integer({minimum: 1, maximum: 30})), offset: Type.Optional(Type.Integer({minimum: 0})),
        groupBy: Type.Optional(Type.Union([Type.Literal("model"), Type.Literal("type"), Type.Literal("state"), Type.Literal("feature"),
          Type.Literal("base"), Type.Literal("adapter"), Type.Literal("custom")])),
      }, {additionalProperties: false}),
      async execute(_id, {limit, offset, groupBy, ...criteria}) {
        onCall();
        return textResult(inStore(database, store => {
          const found = store.search(criteria, limit, offset, groupBy);
          const detail = (criteria.productCode || criteria.materialNo) && found.total === 1;
          return {...found, source: "local", dataThrough: store.overview().dataThrough,
            rows: detail ? found.rows : found.rows.map(compact),
            groups: found.groups?.map(group => ({...group, value: String(group.value ?? "").slice(0, 300)}))};
        }));
      },
    }),
    defineTool({
      ...UCRM_INTERNAL_TOOLS[2], parameters: Type.Object(filters, {additionalProperties: false}),
      async execute(_id, criteria) {
        onCall();
        const active = {model: criteria.model?.trim(), productCode: criteria.productCode?.trim(), materialNo: criteria.materialNo?.trim()};
        if (!Object.values(active).some(Boolean)) throw new Error("Provide an internal model, a product code, or a material number.");
        if ([active.productCode, active.materialNo].some(value => /[,;]/.test(value ?? "")))
          throw new Error("Verify one product code or material number per call.");
        const lookup = active.productCode ? {productCode: active.productCode}
          : active.materialNo ? {materialNo: active.materialNo} : {model: active.model};
        const onlineCriteria = active.productCode || active.materialNo ? lookup : {
          ...lookup, feature: criteria.feature?.trim(), base: criteria.base?.trim(), adapter: criteria.adapter?.trim(),
        };
        const at = new Date().toISOString();
        try {
          const result = await client.query(onlineCriteria, 1, signal);
          signal.throwIfAborted();
          return textResult(inStore(database, store => {
            const present = new Set(result.rows.map(row => row.ID));
            const missing = result.complete && (lookup.productCode || lookup.materialNo)
              ? store.search(lookup, -1).rows.map(row => row.ID).filter(id => !present.has(id)) : [];
            store.apply(result.rows, at, {deactivate: missing});
            const matching = result.rows.filter(row => matchesCriteria(row, criteria));
            return {source: "ucrm", checkedAt: new Date().toISOString(), complete: result.complete, remoteTotal: result.total,
              matched: matching.length, returned: Math.min(matching.length, 30),
              rows: matching.length === 1 ? matching : matching.slice(0, 30).map(compact)};
          }, true));
        } catch (error) {
          signal.throwIfAborted();
          return textResult(inStore(database, store => {
            const fallback = store.search(criteria);
            return {source: "local", onlineError: error instanceof Error ? error.message : "UCRM lookup failed.",
              dataThrough: store.overview().dataThrough, ...fallback, rows: fallback.rows.map(compact)};
          }));
        }
      },
    }),
    ...(catalogClient ? [
      defineTool({
        ...UCRM_INTERNAL_TOOLS[3], parameters: Type.Object({...catalogCriteria,
          limit: Type.Optional(Type.Integer({minimum: 1, maximum: 30, description: "Rows to return, default 20."})),
          offset: Type.Optional(Type.Integer({minimum: 0, description: "Pagination offset."})),
          groupBy: Type.Optional(Type.Union([Type.Literal("model"), Type.Literal("state"), Type.Literal("type")], {description: "Also return counts grouped by this key."})),
        }, {additionalProperties: false}),
        async execute(_id, {module, limit, offset, groupBy, ...criteria}) {
          onCall();
          return textResult(searchCatalog(database, module, criteria, limit, offset, groupBy));
        },
      }),
      defineTool({
        ...UCRM_INTERNAL_TOOLS[4], parameters: Type.Object(catalogCriteria, {additionalProperties: false}),
        async execute(_id, {module, ...criteria}: CatalogCriteria & {module: "parts" | "software"}) {
          onCall();
          return textResult(await verifyCatalog(database, catalogClient, module, criteria, signal));
        },
      }),
    ] : []),
  ];
}
