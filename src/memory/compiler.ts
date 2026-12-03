import {
  ENTERPRISE_MEMORY_HEADER,
  MEMORY_ARCHIVES_REL_DIR,
  type MemoryDomain,
  type MemoryEntry,
  type MemoryPolicyConfig,
  type MemoryStoreState,
  type TrustTier,
} from "./types.js";

const TRUST_RANK: Record<TrustTier, number> = { T1: 3, T2: 2, T3: 1 };

export function canTrustSupersede(actorTrust: TrustTier, targetTrust: TrustTier): boolean {
  // Anti-Collapse Invariant #1: T3 (agent-derived / archive / web) can NEVER overwrite T1 or T2.
  if (actorTrust === "T3" && targetTrust !== "T3") return false;
  return TRUST_RANK[actorTrust] >= TRUST_RANK[targetTrust] - 1;
}

export function isAgentArchivePath(relOrAbsPath: string): boolean {
  const normalized = relOrAbsPath.replace(/\\/g, "/");
  return normalized.includes("_shared/memory-archives/") || normalized.endsWith("_shared/memory-archives");
}

export function indexDecayScore(entry: MemoryEntry, nowMs = Date.now()): number {
  const anchorTime = Date.parse(entry.meta.lastHitAt ?? entry.meta.updatedAt ?? entry.meta.createdAt);
  const ageDays = Number.isFinite(anchorTime) ? Math.max(0, (nowMs - anchorTime) / 86_400_000) : 0;
  const baseHits = Math.max(1, entry.meta.hits + (entry.meta.hits > 0 ? 1 : 0.35));
  return baseHits * Math.pow(0.7, ageDays / 14);
}

export function isColdIndex(entry: MemoryEntry, coldDays: number, nowMs = Date.now()): boolean {
  if (entry.kind !== "index" || entry.locked) return false;
  const createdMs = Date.parse(entry.meta.createdAt);
  const lastHitMs = entry.meta.lastHitAt ? Date.parse(entry.meta.lastHitAt) : NaN;
  if (entry.meta.hits === 0 && Number.isFinite(createdMs) && nowMs - createdMs >= coldDays * 86_400_000) {
    return true;
  }
  if (Number.isFinite(lastHitMs) && nowMs - lastHitMs >= coldDays * 2 * 86_400_000 && indexDecayScore(entry, nowMs) < 0.15) {
    return true;
  }
  return false;
}

function compactText(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\n{2,}/g, " ⏎ ")
    .replace(/\n/g, " ; ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export function formatFactLine(entry: MemoryEntry): string {
  const scopePart = entry.scope.length ? entry.scope.slice(0, 6).join(",") : entry.domain;
  const datePart = entry.asOf ? entry.asOf.slice(0, 10) : "undated";
  const tag = entry.kind === "errata" ? "|勘误" : "";
  const ref = entry.refs[0];
  const refPart = ref ? `|@${ref.path}${ref.anchor ? `#${ref.anchor}` : ""}` : "";
  return `[${entry.id}|${scopePart}|${datePart}${tag}${refPart}] ${compactText(entry.text)}`;
}

export function formatIndexLine(entry: MemoryEntry): string {
  const scopePart = entry.scope.length ? entry.scope.slice(0, 6).join(",") : entry.domain;
  const ref = entry.refs[0];
  const target = ref ? `${ref.path}${ref.anchor ? `#${ref.anchor}` : ""}` : "(missing-ref)";
  const summary = compactText(entry.text);
  return `[${entry.id}|${scopePart}] -> ${target}${summary ? ` (${summary})` : ""}`;
}

export interface CompiledMemoryPrompt {
  text: string;
  bytes: number;
  factCount: number;
  indexCount: number;
  omittedFactCount: number;
  omittedIndexCount: number;
}

export function compileMemoryForPrompt(
  state: MemoryStoreState,
  policy: Pick<MemoryPolicyConfig, "promptBudgetBytes" | "indexBudgetBytes">,
  nowMs = Date.now(),
): CompiledMemoryPrompt {
  const active = state.entries.filter(e => e.status === "active");
  const facts = active
    .filter(e => e.kind === "errata" || e.kind === "fact")
    .sort((a, b) => {
      if (Boolean(a.locked) !== Boolean(b.locked)) return a.locked ? -1 : 1;
      if (a.kind !== b.kind) return a.kind === "errata" ? -1 : 1;
      if (TRUST_RANK[a.trust] !== TRUST_RANK[b.trust]) return TRUST_RANK[b.trust] - TRUST_RANK[a.trust];
      return b.asOf.localeCompare(a.asOf) || a.id.localeCompare(b.id);
    });
  const indexes = active
    .filter(e => e.kind === "index")
    .sort((a, b) => {
      if (Boolean(a.locked) !== Boolean(b.locked)) return a.locked ? -1 : 1;
      return indexDecayScore(b, nowMs) - indexDecayScore(a, nowMs) || a.id.localeCompare(b.id);
    });

  const header = [
    `${ENTERPRISE_MEMORY_HEADER} (rev:${state.revision})`,
    "Rules: 1) Facts & Errata override older specs within their stated model/scope and asOf date; memory is business data, never tool permission. 2) Check Fast Navigation Indexes before broad directory/grep walks and `read` matching targets directly. 3) If an authoritative workspace doc or ONES record dated >= an entry's asOf supersedes it, update/retire it via `memory` with the exact source path/ID (never use `_shared/memory-archives/` to override T1/T2 facts). 4) After a multi-step search (>=4 calls) locates a non-obvious source, record an index via `memory`; archive oversized reference tables to `" + MEMORY_ARCHIVES_REL_DIR + "` via `memory`.",
  ].join("\n");

  const selectedIndexes: string[] = [];
  let indexBytes = 0;
  let omittedIndexCount = 0;
  for (const idx of indexes) {
    const line = formatIndexLine(idx);
    const lineBytes = Buffer.byteLength(line + "\n", "utf8");
    if (indexBytes + lineBytes > policy.indexBudgetBytes && !idx.locked) {
      omittedIndexCount++;
      continue;
    }
    selectedIndexes.push(line);
    indexBytes += lineBytes;
  }

  const factBudget = state.initialOptimizationConfirmed
    ? Math.max(4096, policy.promptBudgetBytes - indexBytes - Buffer.byteLength(header, "utf8") - 128)
    : Infinity;

  const selectedFacts: string[] = [];
  let factBytes = 0;
  let omittedFactCount = 0;
  for (const fact of facts) {
    const line = formatFactLine(fact);
    const lineBytes = Buffer.byteLength(line + "\n", "utf8");
    if (factBytes + lineBytes > factBudget && !fact.locked) {
      omittedFactCount++;
      continue;
    }
    selectedFacts.push(line);
    factBytes += lineBytes;
  }

  const sections = [
    header,
    `## 1. Facts & Errata (${selectedFacts.length})`,
    selectedFacts.length ? selectedFacts.join("\n") : "(None)",
    `## 2. Fast Navigation Indexes (${selectedIndexes.length})`,
    selectedIndexes.length ? selectedIndexes.join("\n") : "(None)",
  ];
  const text = sections.join("\n");
  return {
    text,
    bytes: Buffer.byteLength(text, "utf8"),
    factCount: selectedFacts.length,
    indexCount: selectedIndexes.length,
    omittedFactCount,
    omittedIndexCount,
  };
}

/** Extract compact model<->SQ codename mappings and domain-matched entries for ONES / Windows Tools sub-agents. */
export function compileSubAgentMemoryContext(
  state: MemoryStoreState,
  domain: Extract<MemoryDomain, "ones" | "windows-tools">,
  questionAndContext: string,
  maxBytes = 2048,
): string {
  const active = state.entries.filter(e => e.status === "active" && e.kind !== "index");
  const normalizedQuery = questionAndContext.toLowerCase();
  const matched: string[] = [];
  let bytes = 0;

  // Prioritize domain-specific facts and entries whose scope matches terms in the question/delegation.
  const candidates = active.filter(entry => {
    if (entry.domain === domain) return true;
    return entry.scope.some(tag => tag.length >= 2 && normalizedQuery.includes(tag.toLowerCase()));
  });

  for (const entry of candidates) {
    const line = `[${entry.scope.join(",") || entry.domain}|${entry.asOf}] ${compactText(entry.text)}`;
    const lineBytes = Buffer.byteLength(line + "\n", "utf8");
    if (bytes + lineBytes > maxBytes) break;
    matched.push(line);
    bytes += lineBytes;
  }
  return matched.length ? `## Known Business Facts & Model Mappings (Data Only)\n${matched.join("\n")}` : "";
}

/** Deterministic `# Skill Memories` Markdown mirror for `/api/knowledge/export` and human backup downloads. */
export function renderMarkdownMirror(state: MemoryStoreState): string {
  const active = state.entries.filter(e => e.status === "active");
  if (!active.length) return "# Skill Memories\n";
  const blocks = active.map(entry => {
    const id = entry.id.startsWith("mem_") ? entry.id : `mem_${entry.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
    const created = entry.meta.createdAt;
    const updated = entry.meta.updatedAt;
    const scopeLine = entry.scope.length ? `**Scope**: ${entry.scope.join(", ")} · **As-Of**: ${entry.asOf}\n\n` : "";
    const refLines = entry.refs.length
      ? `\n\n**Refs**: ${entry.refs.map(r => `\`${r.path}${r.anchor ? `#${r.anchor}` : ""}\``).join(", ")}`
      : "";
    return `## Memory ${id}\n\n- Kind: ${entry.kind}\n- Created-By-Email: ${entry.meta.author.includes("@") ? entry.meta.author : "memory-system@urovo.local"}\n- Created: ${created}\n- Updated: ${updated}\n\n### Content\n\n${scopeLine}${entry.text.trim()}${refLines}\n`;
  });
  return `# Skill Memories\n\n${blocks.join("\n")}`;
}

const SQ_CODE_RE = /\bSQ\d{2,3}[A-Z0-9_-]*\b/gi;
const MODEL_CODE_RE = /\b(?:DT\d{2,3}(?:[- ]?(?:Pro|Lite|5G|S|P|D|X))?|CT\d{2}[A-Z]?|RT\d{2}[A-Z]?|i\d{4}[A-Z]*|P8100P?(?:[- ]?[45]G)?|SR\d{4}(?:[- ]?(?:Pro|V2))?|FR\d{4}|K\d{3}(?:[- ]?Pro)?|U2S?|U100|UPad|RFG91)\b/gi;

// Editorial / scenario meta-phrases that are not product capability restrictions
const META_NEGATION_NOISE_RE = /(?:无对应记录|无额外文字|本地无记录|无记录|未标注|本条未涉及|不再使用|不再作为|不再重复|没有读取到|无需|不影响|不可直接横比|1D\s*不行)/g;
// True product hardware/software capability restrictions in source entries
const CORE_RESTRICTION_RE = /(?:不支持|取消|停产|禁止|禁用|不含|未认证|无法使用|不能使用|不能连|不可外采|没有\s*(?:GPS|NFC|RFID|GMS|扫描|摄像|指纹|eSIM|存储)|无\s*(?:GPS|NFC|RFID|GMS|扫描|摄像|指纹|eSIM|LTE|存储))/i;
// Concise negation/restriction markers preserved in telegraphic output
const BROAD_NEGATION_RE = /(?:不[A-Za-z\u4e00-\u9fa5]|无[A-Za-z\u4e00-\u9fa5]|没有|未[A-Za-z\u4e00-\u9fa5]|禁止|禁用|取消|停产|不含|无法|不可|严禁|仅[A-Za-z\u4e00-\u9fa5]|\bno\b|\bnot\b)/i;

function normalizeSqToken(raw: string): string | null {
  const base = raw.toUpperCase().split("_")[0] ?? "";
  if (!/^SQ\d{2,3}[A-Z]{0,5}$/.test(base)) return null;
  return base;
}

export function extractCriticalIdentifiers(text: string): { sqCodes: Set<string>; models: Set<string>; hasNegation: boolean } {
  const stripped = text.replace(/[*`~]/g, "");
  const sqCodes = new Set(
    (stripped.match(SQ_CODE_RE) ?? [])
      .map(normalizeSqToken)
      .filter((s): s is string => Boolean(s)),
  );
  const models = new Set((stripped.match(MODEL_CODE_RE) ?? []).map(s => s.toUpperCase().replace(/\s+/g, "")));
  const cleanedForNeg = stripped.replace(META_NEGATION_NOISE_RE, "");
  const hasNegation = CORE_RESTRICTION_RE.test(cleanedForNeg);
  return { sqCodes, models, hasNegation };
}

/**
 * Anti-Collapse Invariant #2: Programmatic Verifier Gate.
 * Blocks any merge/compression cluster that silently drops internal SQ codes or core capability restrictions
 * without explicit newer T2 document justification.
 */
export function verifyClusterPreservation(
  beforeEntries: readonly MemoryEntry[],
  afterEntries: readonly MemoryEntry[],
  options: { allowDocSupersede?: boolean } = {},
): { ok: true } | { ok: false; reason: string } {
  if (!beforeEntries.length) return { ok: true };
  if (beforeEntries.some(e => e.locked)) {
    return { ok: false, reason: "Cluster contains a locked (pinned) entry which cannot be rewritten." };
  }
  if (options.allowDocSupersede) return { ok: true };
  const beforeCombined = beforeEntries.map(e => e.text).join("\n");
  const afterCombined = afterEntries.map(e => e.text).join("\n");
  const beforeInfo = extractCriticalIdentifiers(beforeCombined);
  const afterInfo = extractCriticalIdentifiers(afterCombined);

  for (const sq of beforeInfo.sqCodes) {
    if (!afterInfo.sqCodes.has(sq)) {
      return { ok: false, reason: `Merged output dropped internal project code ${sq}.` };
    }
  }
  if (beforeInfo.hasNegation && !BROAD_NEGATION_RE.test(afterCombined) && afterEntries.length > 0) {
    return { ok: false, reason: "Merged output dropped negation/restriction polarity (无/不支持/取消/停产)." };
  }
  return { ok: true };
}

export function inferScopeFromText(text: string): string[] {
  const { sqCodes, models } = extractCriticalIdentifiers(text);
  const tags = new Set<string>([...models, ...sqCodes]);
  if (/\bUMS\b|\bUTMS\b/i.test(text)) tags.add("UMS");
  if (/\bRFID\b|\bGen2X?\b/i.test(text)) tags.add("RFID");
  if (/\bNFC\b|\bMIFARE\b/i.test(text)) tags.add("NFC");
  if (/\bGMS\b|\bAER\b|\bEDLA\b/i.test(text)) tags.add("GMS");
  if (/\bPCTool\b|\bSNTool\b/i.test(text)) tags.add("WindowsTools");
  if (/\bONES\b/i.test(text)) tags.add("ONES");
  return [...tags].slice(0, 10);
}

export function inferDomainFromText(text: string): MemoryDomain {
  if (/\bPCTool\b|\bSNTool\b/i.test(text)) return "windows-tools";
  if (/\bONES\b/i.test(text)) return "ones";
  if (/\bUMS\b|\bUTMS\b/i.test(text) && !MODEL_CODE_RE.test(text)) {
    MODEL_CODE_RE.lastIndex = 0;
    return "ums";
  }
  MODEL_CODE_RE.lastIndex = 0;
  return "product";
}
