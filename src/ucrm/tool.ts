import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { delegationSchema } from "../sub-agents/delegation.js";
import type { TaskReceipt } from "../sub-agents/tasks.js";
import { inStore, matchesCriteria, type Row } from "./store.js";
import type { UcrmClient } from "./client.js";

export const UCRM_GUIDANCE = "Call ask_ucrm_agent for UCRM product assembly queries: existing configurations, product codes, material numbers, approval status, and customization details. Pass exact identifiers when known. This is the source for matching a complete configuration to an assembly record. General model questions can use the product knowledge base.";
export const UCRM_DELEGATION_TOOL = {
  name: "ask_ucrm_agent", label: "Query UCRM",
  description: "Search product assembly records and configuration combinations. Supports internal model, product code, material number, approval status and customization, with live verification for specific records.",
};
const field = Type.Optional(Type.String({minLength: 1, maxLength: 300}));
const identifier = {model: field, productCode: field, materialNo: field};
const filters = { ...identifier, type: field, state: field, feature: field, base: field, adapter: field, custom: field };
const delegation = Type.Object({...delegationSchema.properties, ...identifier}, {additionalProperties: false});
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
] as const;
const compact = (row: Row) => ({
  id: row.ID, model: row.内部型号, productCode: row.产品编码, materialNo: row.料号,
  state: row.产品状态, type: row.配置类型, feature: row.配置特点, base: row.基础配置,
  adapter: row.适配器, custom: row.定制描述.slice(0, 300), customTruncated: row.定制描述.length > 300,
  updated: row.更新时间, dataNote: row.数据提示,
});
export function startupProfile(file: string, identifiers: Pick<UcrmDelegation, "model" | "productCode" | "materialNo">, question = "") {
  const {model, productCode, materialNo} = identifiers;
  return inStore(file, store => {
    const overview = store.overview();
    const hit = productCode || materialNo ? store.search({productCode, materialNo}, 5) : undefined;
    const models = model ? [model] : hit?.rows.length ? [...new Set(hit.rows.map(row => row.内部型号))].slice(0, 2) : store.mentionedModels(question);
    return {
      overview, identifiedRows: hit?.rows.map(compact),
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
export function ucrmReadTools(database: string, client: Pick<UcrmClient, "query">, signal: AbortSignal, onCall: () => void) {
  const textResult = (value: unknown) => ({content: [{type: "text" as const, text: JSON.stringify(value)}], details: {}});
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
  ];
}
