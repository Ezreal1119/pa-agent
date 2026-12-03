import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { extraMemoryFile, mainMemoryFile } from "../agent/memory-paths.js";
import { parseMemoryEntries } from "../agent/extra-memory.js";
import { safePath } from "../knowledge-sync/core.js";
import {
  canTrustSupersede,
  compileMemoryForPrompt,
  inferDomainFromText,
  inferScopeFromText,
  isAgentArchivePath,
  renderMarkdownMirror,
} from "./compiler.js";
import {
  DEFAULT_MEMORY_POLICY,
  MEMORY_ARCHIVES_REL_DIR,
  type EntryStatus,
  type MemoryDomain,
  type MemoryEntry,
  type MemoryKind,
  type MemoryPolicyConfig,
  type MemoryRef,
  type MemoryStoreState,
  type MutationAction,
  type MutationLedgerEntry,
  type TrustTier,
} from "./types.js";

const MAX_BACKUPS = 30;
const MAX_LEDGER_LINES = 500;
const queues = new Map<string, Promise<unknown>>();
const hitPending = new Map<string, { counts: Map<string, number>; timer: NodeJS.Timeout }>();

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export const stampBeijing = (time = Date.now()) =>
  new Date(time + 8 * 3600_000).toISOString().replace("Z", "+08:00");
export const dateBeijing = (time = Date.now()) => stampBeijing(time).slice(0, 10);

export function applyHitToMeta(
  meta: MemoryEntry["meta"],
  count = 1,
  nowMs = Date.now(),
): MemoryEntry["meta"] {
  const nowIso = stampBeijing(nowMs);
  const today = nowIso.slice(0, 10);
  const cutoff = dateBeijing(nowMs - 14 * 86_400_000);
  const recentHitDates: Record<string, number> = {};
  for (const [d, c] of Object.entries(meta.recentHitDates ?? {})) {
    if (d >= cutoff && Number.isFinite(c) && c > 0) recentHitDates[d] = c;
  }
  recentHitDates[today] = (recentHitDates[today] ?? 0) + count;
  return {
    ...meta,
    hits: meta.hits + count,
    lastHitAt: nowIso,
    recentHitDates,
  };
}

export function recentHitsInDays(entry: MemoryEntry, days = 7, nowMs = Date.now()): number {
  const cutoff = dateBeijing(nowMs - Math.max(0, days - 1) * 86_400_000);
  const map = entry.meta.recentHitDates;
  if (map && Object.keys(map).length) {
    let total = 0;
    for (const [d, c] of Object.entries(map)) {
      if (d >= cutoff && Number.isFinite(c) && c > 0) total += c;
    }
    return total;
  }
  // Fallback when legacy entries only have lastHitAt + hits
  if (entry.meta.lastHitAt && entry.meta.lastHitAt.slice(0, 10) >= cutoff) {
    return entry.meta.hits;
  }
  return 0;
}

function computeStateRevision(entries: readonly MemoryEntry[], confirmed: boolean): string {
  const canonical = entries.map(e => ({
    id: e.id,
    kind: e.kind,
    trust: e.trust,
    status: e.status,
    domain: e.domain,
    scope: e.scope,
    text: e.text,
    asOf: e.asOf,
    reviewAfter: e.reviewAfter ?? null,
    locked: Boolean(e.locked),
    refs: e.refs,
  }));
  return sha256(JSON.stringify({ v: 1, confirmed, canonical }));
}

function legacyEntryToModern(
  raw: { id: string; kind: string; email: string; created: string; updated: string; content: string },
  origin: "main" | "extra",
): MemoryEntry {
  const mappedKind: MemoryKind =
    raw.kind === "correction" ? "errata" : raw.kind === "index" ? "index" : "fact";
  const text = raw.content.trim();
  return {
    id: raw.id,
    kind: mappedKind,
    trust: "T1",
    status: "active",
    domain: inferDomainFromText(text),
    scope: inferScopeFromText(text),
    text,
    asOf: raw.updated.slice(0, 10) || dateBeijing(),
    reviewAfter: raw.kind === "roadmap" ? `${Number(raw.updated.slice(0, 4)) + 1}-01-01` : null,
    locked: false,
    compiled: false,
    dirtyReason: "legacy_import",
    refs: [],
    meta: {
      createdAt: raw.created,
      updatedAt: raw.updated,
      author: origin === "main" ? raw.email || "admin" : `extra:${raw.email || "unknown"}`,
      hits: 0,
      lastHitAt: null,
    },
  };
}

export function validatePolicyConfig(input: unknown): MemoryPolicyConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Memory policy must be a JSON object.");
  }
  const raw = { ...DEFAULT_MEMORY_POLICY, ...(input as Record<string, unknown>) };
  if (typeof raw.nightlyEnabled !== "boolean") throw new Error("nightlyEnabled must be boolean.");
  if (typeof raw.nightlyTime !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(raw.nightlyTime)) {
    throw new Error("nightlyTime must be HH:MM (00:00–23:59).");
  }
  if (typeof raw.timeZone !== "string" || !raw.timeZone.trim()) throw new Error("timeZone is required.");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: raw.timeZone });
  } catch {
    throw new Error("Invalid IANA timeZone.");
  }
  const intRange = (v: unknown, min: number, max: number, name: string) => {
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) {
      throw new Error(`${name} must be an integer between ${min} and ${max}.`);
    }
    return v;
  };
  if (typeof raw.circuitBreakerRatio !== "number" || !Number.isFinite(raw.circuitBreakerRatio) || raw.circuitBreakerRatio < 0.05 || raw.circuitBreakerRatio > 0.8) {
    throw new Error("circuitBreakerRatio must be between 0.05 and 0.80.");
  }
  for (const flag of ["daytimeReconcileEnabled", "daytimeIndexEnabled", "daytimeArchiveEnabled"] as const) {
    if (typeof raw[flag] !== "boolean") throw new Error(`${flag} must be boolean.`);
  }
  if (!["candidate", "admin_only", "direct"].includes(String(raw.wecomWriteMode))) {
    throw new Error("wecomWriteMode must be candidate, admin_only, or direct.");
  }
  if (!Array.isArray(raw.trustedWecomUsers) || raw.trustedWecomUsers.length > 200 || raw.trustedWecomUsers.some(u => typeof u !== "string" || !u.trim() || u.length > 128)) {
    throw new Error("trustedWecomUsers must be an array of valid user IDs.");
  }
  if (typeof raw.customOptimizerPrompt !== "string" || raw.customOptimizerPrompt.length > 8000 || raw.customOptimizerPrompt.includes("\0")) {
    throw new Error("customOptimizerPrompt must be at most 8000 characters without NUL.");
  }
  return {
    nightlyEnabled: raw.nightlyEnabled,
    nightlyTime: raw.nightlyTime,
    timeZone: raw.timeZone,
    promptBudgetBytes: intRange(raw.promptBudgetBytes, 4096, 262144, "promptBudgetBytes"),
    indexBudgetBytes: intRange(raw.indexBudgetBytes, 1024, 65536, "indexBudgetBytes"),
    coldIndexDays: intRange(raw.coldIndexDays, 1, 365, "coldIndexDays"),
    hotIndexPromoteHits: intRange(raw.hotIndexPromoteHits, 0, 100, "hotIndexPromoteHits"),
    coldFactDemoteDays: intRange(raw.coldFactDemoteDays, 7, 365, "coldFactDemoteDays"),
    maxArchiveTotalBytes: intRange(raw.maxArchiveTotalBytes, 10 * 1024 * 1024, 10 * 1024 * 1024 * 1024, "maxArchiveTotalBytes"),
    circuitBreakerRatio: Number(raw.circuitBreakerRatio.toFixed(3)),
    daytimeReconcileEnabled: raw.daytimeReconcileEnabled,
    daytimeIndexEnabled: raw.daytimeIndexEnabled,
    daytimeArchiveEnabled: raw.daytimeArchiveEnabled,
    dailyArchiveQuota: intRange(raw.dailyArchiveQuota, 0, 50, "dailyArchiveQuota"),
    wecomWriteMode: raw.wecomWriteMode as MemoryPolicyConfig["wecomWriteMode"],
    trustedWecomUsers: [...new Set(raw.trustedWecomUsers.map((s: string) => s.trim()))],
    customOptimizerPrompt: raw.customOptimizerPrompt.trim(),
  };
}

export class MemoryStore {
  readonly root: string;
  readonly storeFile: string;
  readonly policyFile: string;
  readonly ledgerFile: string;
  readonly snapshotDir: string;

  constructor(dataDir: string) {
    this.root = path.resolve(dataDir);
    this.storeFile = path.join(this.root, "memory", "store.json");
    this.policyFile = path.join(this.root, "memory", "policy.json");
    this.ledgerFile = path.join(this.root, "memory", "ledger.jsonl");
    this.snapshotDir = path.join(this.root, "maintenance-backups", "memory-store");
  }

  private async ensureRegularDir(parts: string[], create: boolean): Promise<string | undefined> {
    let current = this.root;
    for (const part of parts) {
      current = path.join(current, part);
      if (create) {
        await fs.mkdir(current, { mode: 0o700 }).catch(err => {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        });
      }
      const stat = await fs.lstat(current).catch(err => {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw err;
      });
      if (!stat) return undefined;
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`Memory directory must be an ordinary directory, not a symlink: ${part}`);
      }
    }
    return current;
  }

  private async readSafeUtf8(file: string, required: boolean, maxBytes = 4 * 1024 * 1024): Promise<string | undefined> {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(err => {
      if (!required && (err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    });
    if (!handle) return undefined;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Memory file must be a regular non-linked file: ${path.basename(file)}`);
      if (stat.size > maxBytes) throw new Error(`Memory file exceeds size limit: ${path.basename(file)}`);
      return await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  }

  private async atomicWrite(file: string, dirParts: string[], content: string): Promise<void> {
    const dir = (await this.ensureRegularDir(dirParts, true))!;
    const existing = await fs.lstat(file).catch(err => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    });
    if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1)) {
      throw new Error(`Refusing to write to linked or non-regular file: ${path.basename(file)}`);
    }
    const tmp = path.join(dir, `.${path.basename(file)}-${randomBytes(8).toString("hex")}.tmp`);
    try {
      const handle = await fs.open(tmp, "wx", 0o600);
      try {
        await handle.writeFile(content, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(tmp, file);
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const prev = queues.get(this.storeFile) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    queues.set(this.storeFile, next);
    return next.finally(() => {
      if (queues.get(this.storeFile) === next) queues.delete(this.storeFile);
    });
  }

  async loadPolicy(): Promise<MemoryPolicyConfig> {
    await this.ensureRegularDir(["memory"], false);
    const raw = await this.readSafeUtf8(this.policyFile, false, 65536);
    if (!raw) return { ...DEFAULT_MEMORY_POLICY };
    return validatePolicyConfig(JSON.parse(raw));
  }

  async savePolicy(input: unknown): Promise<MemoryPolicyConfig> {
    const policy = validatePolicyConfig(input);
    return this.enqueue(async () => {
      await this.atomicWrite(this.policyFile, ["memory"], JSON.stringify(policy, null, 2) + "\n");
      return policy;
    });
  }

  private async synthesizeFromLegacyFiles(): Promise<{ state: MemoryStoreState; rawMain: string; rawExtra: string; structured: boolean }> {
    await this.ensureRegularDir(["memory"], false);
    await this.ensureRegularDir(["memory", "urovo-product-expert"], false);
    const mainPath = mainMemoryFile(this.root);
    const extraPath = extraMemoryFile(this.root);
    // Required check: if store.json does not exist, MEMORY.md must exist and be non-empty.
    const rawMain = (await this.readSafeUtf8(mainPath, true)) ?? "";
    if (!rawMain.trim()) throw new Error(`Memory is empty: ${mainPath}`);
    const rawExtra = (await this.readSafeUtf8(extraPath, false)) ?? "";
    const legacyDigest = sha256(`${rawMain}\0${rawExtra}`);

    let entries: MemoryEntry[] = [];
    let structured = true;
    try {
      const mainEntries = parseMemoryEntries(rawMain, "Main memory").map(e => legacyEntryToModern(e, "main"));
      const extraEntries = rawExtra.trim()
        ? parseMemoryEntries(rawExtra, "Extra memory").map(e => legacyEntryToModern(e, "extra"))
        : [];
      const seen = new Set<string>();
      for (const item of [...mainEntries, ...extraEntries]) {
        const id = seen.has(item.id) ? `${item.id}_extra` : item.id;
        seen.add(id);
        entries.push({ ...item, id });
      }
    } catch {
      // Plain-text fixture fallback (e.g. unit test fixtures with raw strings in MEMORY.md).
      structured = false;
      const now = stampBeijing();
      entries = [
        {
          id: "m_legacy_main",
          kind: "fact",
          trust: "T1",
          status: "active",
          domain: "product",
          scope: ["global"],
          text: rawMain.trim(),
          asOf: dateBeijing(),
          locked: false,
          compiled: false,
          refs: [],
          meta: { createdAt: now, updatedAt: now, author: "legacy", hits: 0, lastHitAt: null },
        },
        ...(rawExtra.trim()
          ? [{
              id: "m_legacy_extra",
              kind: "fact" as const,
              trust: "T1" as const,
              status: "active" as const,
              domain: "product" as const,
              scope: ["global"],
              text: rawExtra.trim(),
              asOf: dateBeijing(),
              locked: false,
              compiled: false,
              refs: [],
              meta: { createdAt: now, updatedAt: now, author: "legacy-extra", hits: 0, lastHitAt: null },
            }]
          : []),
      ];
    }

    const revision = computeStateRevision(entries, false);
    return {
      state: {
        version: 1,
        revision,
        initialOptimizationConfirmed: false,
        lastOptimizedAt: null,
        legacySourceDigest: legacyDigest,
        entries,
      },
      rawMain,
      rawExtra,
      structured,
    };
  }

  async hasPersistedStore(): Promise<boolean> {
    await this.ensureRegularDir(["memory"], false);
    const stat = await fs.lstat(this.storeFile).catch(err => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    });
    if (stat && (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1)) {
      throw new Error("Memory store must be a regular non-linked file.");
    }
    return Boolean(stat);
  }

  async loadState(): Promise<MemoryStoreState> {
    await this.ensureRegularDir(["memory"], false);
    const persisted = await this.readSafeUtf8(this.storeFile, false, 8 * 1024 * 1024);
    if (!persisted) {
      return (await this.synthesizeFromLegacyFiles()).state;
    }
    const parsed = JSON.parse(persisted) as MemoryStoreState;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
      throw new Error("Corrupted memory store state.");
    }
    return {
      ...parsed,
      revision: computeStateRevision(parsed.entries, Boolean(parsed.initialOptimizationConfirmed)),
    };
  }

  /** Renders the prompt view used for every run. Preserves raw fixture strings when unpersisted & unstructured. */
  async renderPromptContext(): Promise<{ section: string; revision: string; bytes: number; persisted: boolean }> {
    const persisted = await this.hasPersistedStore();
    if (!persisted) {
      const legacy = await this.synthesizeFromLegacyFiles();
      if (!legacy.structured) {
        const compiled = compileMemoryForPrompt(legacy.state, DEFAULT_MEMORY_POLICY);
        return { section: compiled.text, revision: legacy.state.revision, bytes: compiled.bytes, persisted: false };
      }
      const policy = await this.loadPolicy();
      const compiled = compileMemoryForPrompt(legacy.state, policy);
      return { section: compiled.text, revision: legacy.state.revision, bytes: compiled.bytes, persisted: false };
    }
    const [state, policy] = await Promise.all([this.loadState(), this.loadPolicy()]);
    const compiled = compileMemoryForPrompt(state, policy);
    return { section: compiled.text, revision: state.revision, bytes: compiled.bytes, persisted: true };
  }

  private async writeSnapshotBackup(before: MemoryStoreState, reason: string): Promise<string> {
    const dir = (await this.ensureRegularDir(["maintenance-backups", "memory-store"], true))!;
    const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${reason.replace(/[^a-z0-9_-]/gi, "_")}-${randomBytes(4).toString("hex")}`;
    const file = path.join(dir, `${id}.json`);
    const handle = await fs.open(file, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(before, null, 2) + "\n", "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Bounded snapshot rotation: retain latest MAX_BACKUPS snapshots.
    const files = (await fs.readdir(dir))
      .filter(f => f.endsWith(".json") && !f.startsWith("."))
      .sort();
    if (files.length > MAX_BACKUPS) {
      for (const stale of files.slice(0, files.length - MAX_BACKUPS)) {
        await fs.rm(path.join(dir, stale), { force: true });
      }
    }
    return id;
  }

  private async appendLedger(record: MutationLedgerEntry): Promise<void> {
    await this.ensureRegularDir(["memory"], true);
    const existing = (await this.readSafeUtf8(this.ledgerFile, false, 8 * 1024 * 1024)) ?? "";
    const lines = existing.split("\n").filter(Boolean);
    lines.push(JSON.stringify(record));
    const bounded = lines.slice(-MAX_LEDGER_LINES).join("\n") + "\n";
    await this.atomicWrite(this.ledgerFile, ["memory"], bounded);
  }

  async readLedger(limit = 100): Promise<MutationLedgerEntry[]> {
    await this.ensureRegularDir(["memory"], false);
    const raw = await this.readSafeUtf8(this.ledgerFile, false, 8 * 1024 * 1024);
    if (!raw) return [];
    return raw
      .split("\n")
      .filter(Boolean)
      .map(line => JSON.parse(line) as MutationLedgerEntry)
      .reverse()
      .slice(0, limit);
  }

  async listSnapshots(): Promise<{ id: string; createdAt: string; entryCount: number; confirmed: boolean }[]> {
    const dir = await this.ensureRegularDir(["maintenance-backups", "memory-store"], false);
    if (!dir) return [];
    const files = (await fs.readdir(dir)).filter(f => f.endsWith(".json") && !f.startsWith(".")).sort().reverse();
    const out: { id: string; createdAt: string; entryCount: number; confirmed: boolean }[] = [];
    for (const name of files.slice(0, MAX_BACKUPS)) {
      try {
        const raw = await this.readSafeUtf8(path.join(dir, name), false);
        if (!raw) continue;
        const parsed = JSON.parse(raw) as MemoryStoreState;
        const stat = await fs.lstat(path.join(dir, name));
        out.push({
          id: name.slice(0, -5),
          createdAt: stat.mtime.toISOString(),
          entryCount: parsed.entries?.filter(e => e.status === "active").length ?? 0,
          confirmed: Boolean(parsed.initialOptimizationConfirmed),
        });
      } catch {
        // Ignore unreadable backup files.
      }
    }
    return out;
  }

  private async commitState(
    before: MemoryStoreState,
    nextEntries: MemoryEntry[],
    options: {
      action: MutationAction;
      actor: string;
      summary: string;
      sessionId?: string;
      evidence?: string;
      confirmed?: boolean;
      lastOptimizedAt?: string | null;
      beforeChanged?: MemoryEntry[];
      afterChanged?: MemoryEntry[];
      signal?: AbortSignal;
      syncMirror?: boolean;
    },
  ): Promise<{ state: MemoryStoreState; snapshotId: string; eventId: string }> {
    options.signal?.throwIfAborted();
    const confirmed = options.confirmed ?? before.initialOptimizationConfirmed;
    const nextState: MemoryStoreState = {
      version: 1,
      revision: computeStateRevision(nextEntries, confirmed),
      initialOptimizationConfirmed: confirmed,
      lastOptimizedAt: options.lastOptimizedAt !== undefined ? options.lastOptimizedAt : before.lastOptimizedAt,
      entries: nextEntries,
    };

    const snapshotId = await this.writeSnapshotBackup(before, options.action);
    await this.atomicWrite(this.storeFile, ["memory"], JSON.stringify(nextState, null, 2) + "\n");

    if (options.syncMirror !== false) {
      await this.atomicWrite(
        mainMemoryFile(this.root),
        ["memory", "urovo-product-expert"],
        renderMarkdownMirror(nextState),
      );
    }

    const eventId = `evt_${randomUUID()}`;
    await this.appendLedger({
      id: eventId,
      timestamp: stampBeijing(),
      action: options.action,
      actor: options.actor,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      summary: options.summary,
      ...(options.evidence ? { evidence: options.evidence } : {}),
      snapshotId,
      beforeEntries: options.beforeChanged ?? [],
      afterEntries: options.afterChanged ?? [],
    });

    return { state: nextState, snapshotId, eventId };
  }

  /** Reconcile or retire an outdated fact/errata when backed by verified newer T2 evidence. */
  async reconcileFact(input: {
    id: string;
    mode: "update" | "retire";
    newText?: string;
    scope?: string[];
    evidenceRef: MemoryRef;
    reason: string;
    actor: string;
    sessionId?: string;
    expectedRevision?: string;
    signal?: AbortSignal;
  }): Promise<{ entry: MemoryEntry; revision: string; eventId: string }> {
    return this.enqueue(async () => {
      input.signal?.throwIfAborted();
      const state = await this.loadState();
      if (input.expectedRevision && state.revision !== input.expectedRevision) {
        throw new Error(`MEMORY_CONFLICT: memory changed. Latest revision is ${state.revision}.`);
      }
      const existing = state.entries.find(e => e.id === input.id && e.status === "active");
      if (!existing) throw new Error(`Active memory entry ${input.id} was not found.`);
      if (existing.locked) throw new Error(`Memory entry ${input.id} is locked by the administrator and cannot be modified automatically.`);

      // Anti-Collapse Invariant #1: T3 archive files can NEVER overwrite or retire T1/T2 facts!
      if (input.evidenceRef.type === "archive" || isAgentArchivePath(input.evidenceRef.path)) {
        throw new Error("Agent-archived documents (_shared/memory-archives/) have trust tier T3 and cannot override or retire T1/T2 business memories.");
      }
      const actorTrust: TrustTier = "T2";
      if (!canTrustSupersede(actorTrust, existing.trust)) {
        throw new Error(`Insufficient evidence trust tier to supersede ${existing.id}.`);
      }

      // Chronological Protection: evidence date must not be older than existing errata/fact asOf!
      const evidenceDate = input.evidenceRef.docDate?.slice(0, 10);
      if (!evidenceDate || !/^\d{4}-\d{2}-\d{2}$/.test(evidenceDate)) {
        throw new Error("Provide a valid YYYY-MM-DD evidenceDate from the newer document or ONES record.");
      }
      if (existing.asOf && evidenceDate < existing.asOf.slice(0, 10)) {
        throw new Error(
          `Chronological guard blocked overwrite: existing memory ${existing.id} (asOf ${existing.asOf}) is newer than evidence (${evidenceDate}) and intentionally overrides older sources.`,
        );
      }

      const now = stampBeijing();
      let updated: MemoryEntry;
      if (input.mode === "retire") {
        updated = {
          ...existing,
          status: "archived",
          archivedAt: now,
          archivedBy: input.actor,
          archivedReason: `${input.reason} (absorbed/superseded by ${input.evidenceRef.path} @ ${evidenceDate})`,
          meta: { ...existing.meta, updatedAt: now },
        };
      } else {
        const text = (input.newText ?? "").trim();
        if (!text || text.length > 4000 || text.includes("\0")) {
          throw new Error("Updated memory text must be 1–4000 characters without NUL.");
        }
        updated = {
          ...existing,
          trust: existing.trust === "T1" ? "T2" : existing.trust,
          text,
          scope: input.scope?.length ? input.scope : inferScopeFromText(text).length ? inferScopeFromText(text) : existing.scope,
          asOf: evidenceDate,
          compiled: true,
          dirtyReason: null,
          refs: [input.evidenceRef, ...existing.refs.filter(r => r.path !== input.evidenceRef.path)].slice(0, 4),
          meta: { ...existing.meta, updatedAt: now, author: input.actor },
        };
      }

      const nextEntries = state.entries.map(e => (e.id === existing.id ? updated : e));
      const committed = await this.commitState(state, nextEntries, {
        action: input.mode === "retire" ? "retire_fact" : "reconcile_fact",
        actor: input.actor,
        sessionId: input.sessionId,
        summary: `${input.mode === "retire" ? "Retired" : "Reconciled"} ${existing.id}: ${input.reason}`,
        evidence: `${input.evidenceRef.path} (${evidenceDate})`,
        beforeChanged: [existing],
        afterChanged: [updated],
        signal: input.signal,
      });
      return { entry: updated, revision: committed.state.revision, eventId: committed.eventId };
    });
  }

  /** Create or update an experiential navigation shortcut index (`[IDX]`). */
  async upsertIndex(input: {
    id?: string;
    scope: string[];
    clue: string;
    ref: MemoryRef;
    domain?: MemoryDomain;
    trust?: TrustTier;
    actor: string;
    sessionId?: string;
    ledgerAction?: MutationAction;
    ledgerSummary?: string;
    signal?: AbortSignal;
  }): Promise<{ entry: MemoryEntry; revision: string; created: boolean }> {
    return this.enqueue(async () => {
      input.signal?.throwIfAborted();
      const clue = input.clue.trim();
      if (!clue || clue.length > 500 || clue.includes("\0")) {
        throw new Error("Index summary clue must be 1–500 characters without NUL.");
      }
      const scope = [...new Set(input.scope.map(s => s.trim()).filter(Boolean))].slice(0, 10);
      if (!scope.length) throw new Error("Provide at least one model, topic, or keyword in scope.");

      const state = await this.loadState();
      const now = stampBeijing();
      // Deduplicate by explicit ID or matching (path + anchor) among active indexes.
      const match = state.entries.find(e =>
        e.kind === "index" &&
        e.status === "active" &&
        (input.id ? e.id === input.id : e.refs[0]?.path === input.ref.path && (e.refs[0]?.anchor ?? "") === (input.ref.anchor ?? "")),
      );
      if (match?.locked) throw new Error(`Index ${match.id} is locked and cannot be overwritten.`);

      const entry: MemoryEntry = match
        ? {
            ...match,
            scope: [...new Set([...scope, ...match.scope])].slice(0, 10),
            text: clue,
            asOf: dateBeijing(),
            compiled: true,
            dirtyReason: null,
            refs: [input.ref],
            meta: { ...match.meta, updatedAt: now, author: input.actor },
          }
        : {
            id: `x_${randomBytes(4).toString("hex")}`,
            kind: "index",
            trust: input.trust ?? (isAgentArchivePath(input.ref.path) ? "T3" : "T2"),
            status: "active",
            domain: input.domain ?? inferDomainFromText(`${scope.join(" ")} ${clue}`),
            scope,
            text: clue,
            asOf: dateBeijing(),
            locked: false,
            compiled: true,
            dirtyReason: null,
            refs: [input.ref],
            meta: applyHitToMeta(
              { createdAt: now, updatedAt: now, author: input.actor, hits: 0, lastHitAt: null },
              1,
            ),
          };

      const nextEntries = match
        ? state.entries.map(e => (e.id === match.id ? entry : e))
        : [...state.entries, entry];

      const committed = await this.commitState(state, nextEntries, {
        action: input.ledgerAction ?? "upsert_index",
        actor: input.actor,
        sessionId: input.sessionId,
        summary: input.ledgerSummary ?? `${match ? "Updated" : "Created"} navigation index ${entry.id} -> ${input.ref.path}`,
        evidence: input.ref.path,
        beforeChanged: match ? [match] : [],
        afterChanged: [entry],
        signal: input.signal,
      });
      return { entry, revision: committed.state.revision, created: !match };
    });
  }

  /**
   * Crystallize high-frequency core facts from a verified workspace or archive document into resident L1 memory.
   * Inherits T2 for official workspace docs and T3 for agent-archive docs (never overriding T1/T2 errata).
   */
  async distillFactFromDoc(input: {
    text: string;
    scope: string[];
    domain?: MemoryDomain;
    ref: MemoryRef;
    promotedFromIndex?: string;
    actor: string;
    sessionId?: string;
    signal?: AbortSignal;
  }): Promise<{ entry: MemoryEntry; revision: string; created: boolean }> {
    return this.enqueue(async () => {
      input.signal?.throwIfAborted();
      const text = input.text.trim();
      if (!text || text.length > 1200 || text.includes("\0") || /^## Memory\b/m.test(text)) {
        throw new Error("Distilled resident fact must be concise (1–1200 characters) without NUL or reserved headers.");
      }
      const state = await this.loadState();
      const now = stampBeijing();
      const scope = [...new Set((input.scope.length ? input.scope : inferScopeFromText(text)).map(s => s.trim()).filter(Boolean))].slice(0, 10);
      const trust: TrustTier = input.ref.type === "archive" || isAgentArchivePath(input.ref.path) ? "T3" : "T2";

      // Deduplicate if an active distilled fact already exists for the same index or identical document path + scope
      const existing = state.entries.find(
        e =>
          e.status === "active" &&
          e.kind === "fact" &&
          !e.locked &&
          ((input.promotedFromIndex && e.promotedFromIndex === input.promotedFromIndex) ||
            (e.promotedFromIndex && e.refs[0]?.path === input.ref.path)),
      );

      const entry: MemoryEntry = existing
        ? {
            ...existing,
            trust,
            domain: input.domain ?? existing.domain,
            scope: [...new Set([...scope, ...existing.scope])].slice(0, 10),
            text,
            asOf: input.ref.docDate?.slice(0, 10) || dateBeijing(),
            compiled: true,
            dirtyReason: null,
            refs: [input.ref],
            meta: applyHitToMeta({ ...existing.meta, updatedAt: now, author: input.actor }, 1),
          }
        : {
            id: `m_${randomBytes(4).toString("hex")}`,
            kind: "fact",
            trust,
            status: "active",
            domain: input.domain ?? inferDomainFromText(`${scope.join(" ")} ${text}`),
            scope: scope.length ? scope : ["product"],
            text,
            asOf: input.ref.docDate?.slice(0, 10) || dateBeijing(),
            locked: false,
            compiled: true,
            dirtyReason: null,
            refs: [input.ref],
            promotedFromIndex: input.promotedFromIndex ?? `doc:${input.ref.path}`,
            meta: applyHitToMeta({ createdAt: now, updatedAt: now, author: input.actor, hits: 0, lastHitAt: null }, 1),
          };

      const nextEntries = existing
        ? state.entries.map(e => (e.id === existing.id ? entry : e))
        : [...state.entries, entry];

      const committed = await this.commitState(state, nextEntries, {
        action: "distill_fact",
        actor: input.actor,
        sessionId: input.sessionId,
        summary: `${existing ? "Refreshed" : "Crystallized"} resident fact ${entry.id} from ${input.ref.path}`,
        evidence: input.ref.path,
        beforeChanged: existing ? [existing] : [],
        afterChanged: [entry],
        signal: input.signal,
      });
      return { entry, revision: committed.state.revision, created: !existing };
    });
  }

  /** Retire all unlocked active entries (indexes & distilled facts) pointing to an archived file moved to trash. */
  async retireArchiveEntries(input: {
    relPath: string;
    reason: string;
    actor: string;
    sessionId?: string;
    signal?: AbortSignal;
  }): Promise<{ retiredIds: string[]; revision: string }> {
    return this.enqueue(async () => {
      input.signal?.throwIfAborted();
      const state = await this.loadState();
      const targets = state.entries.filter(
        e => e.status === "active" && !e.locked && e.refs.some(r => r.path === input.relPath),
      );
      if (!targets.length) {
        return { retiredIds: [], revision: state.revision };
      }
      const targetIds = new Set(targets.map(t => t.id));
      const now = stampBeijing();
      const afterChanged: MemoryEntry[] = [];
      const nextEntries = state.entries.map(e => {
        if (!targetIds.has(e.id)) return e;
        const retired: MemoryEntry = {
          ...e,
          status: "archived",
          archivedAt: now,
          archivedBy: input.actor,
          archivedReason: `${input.reason} (${input.relPath})`,
          meta: { ...e.meta, updatedAt: now },
        };
        afterChanged.push(retired);
        return retired;
      });
      const committed = await this.commitState(state, nextEntries, {
        action: "retire_archive",
        actor: input.actor,
        sessionId: input.sessionId,
        summary: `Retired archive ${input.relPath} and ${targets.length} linked memory/index pointer(s)`,
        evidence: input.relPath,
        beforeChanged: targets,
        afterChanged,
        signal: input.signal,
      });
      return { retiredIds: [...targetIds], revision: committed.state.revision };
    });
  }

  async archiveEntry(input: {
    id: string;
    reason: string;
    actor: string;
    sessionId?: string;
    forceUnlock?: boolean;
  }): Promise<{ entry: MemoryEntry; revision: string }> {
    return this.enqueue(async () => {
      const state = await this.loadState();
      const existing = state.entries.find(e => e.id === input.id && e.status !== "archived");
      if (!existing) throw new Error(`Memory entry ${input.id} was not found or is already archived.`);
      if (existing.locked && !input.forceUnlock) {
        throw new Error(`Memory entry ${input.id} is locked.`);
      }
      const now = stampBeijing();
      const updated: MemoryEntry = {
        ...existing,
        locked: input.forceUnlock ? false : existing.locked,
        status: "archived",
        archivedAt: now,
        archivedBy: input.actor,
        archivedReason: input.reason,
        meta: { ...existing.meta, updatedAt: now },
      };
      const nextEntries = state.entries.map(e => (e.id === existing.id ? updated : e));
      const committed = await this.commitState(state, nextEntries, {
        action: existing.kind === "index" ? "delete_index" : "admin_archive",
        actor: input.actor,
        sessionId: input.sessionId,
        summary: `Archived ${existing.id}: ${input.reason}`,
        beforeChanged: [existing],
        afterChanged: [updated],
      });
      return { entry: updated, revision: committed.state.revision };
    });
  }

  /** User-requested explicit fact/errata addition or update, respecting channel governance. */
  async rememberFact(input: {
    id?: string;
    kind?: "errata" | "fact";
    text: string;
    scope?: string[];
    domain?: MemoryDomain;
    asOf?: string;
    reviewAfter?: string | null;
    actor: string;
    trust: TrustTier;
    status?: EntryStatus;
    locked?: boolean;
    refs?: MemoryRef[];
    sessionId?: string;
    expectedRevision?: string;
    signal?: AbortSignal;
  }): Promise<{ entry: MemoryEntry; revision: string }> {
    return this.enqueue(async () => {
      input.signal?.throwIfAborted();
      const text = input.text.trim();
      if (!text || text.length > 16000 || text.includes("\0") || /^## Memory\b/m.test(text)) {
        throw new Error("Memory text must be 1–16000 characters without NUL or reserved headers.");
      }
      const state = await this.loadState();
      if (input.expectedRevision && state.revision !== input.expectedRevision) {
        throw new Error(`MEMORY_CONFLICT: memory changed. Latest revision is ${state.revision}.`);
      }
      const now = stampBeijing();
      const existing = input.id ? state.entries.find(e => e.id === input.id) : undefined;
      if (input.id && !existing) throw new Error(`Memory entry ${input.id} was not found.`);
      if (existing?.locked && input.actor !== "admin") {
        throw new Error(`Memory entry ${existing.id} is locked by the administrator.`);
      }

      const scope = input.scope?.length
        ? [...new Set(input.scope.map(s => s.trim()).filter(Boolean))].slice(0, 10)
        : inferScopeFromText(text);
      const entry: MemoryEntry = existing
        ? {
            ...existing,
            kind: input.kind ?? (existing.kind === "index" ? "fact" : existing.kind),
            trust: input.trust,
            status: input.status ?? existing.status,
            domain: input.domain ?? existing.domain,
            scope: scope.length ? scope : existing.scope,
            text,
            asOf: input.asOf ?? dateBeijing(),
            reviewAfter: input.reviewAfter !== undefined ? input.reviewAfter : existing.reviewAfter,
            locked: input.locked !== undefined ? input.locked : existing.locked,
            compiled: false,
            dirtyReason: "manual_or_chat_update",
            refs: input.refs ?? existing.refs,
            meta: { ...existing.meta, updatedAt: now, author: input.actor },
          }
        : {
            id: `m_${randomBytes(4).toString("hex")}`,
            kind: input.kind ?? "fact",
            trust: input.trust,
            status: input.status ?? "active",
            domain: input.domain ?? inferDomainFromText(text),
            scope: scope.length ? scope : ["global"],
            text,
            asOf: input.asOf ?? dateBeijing(),
            reviewAfter: input.reviewAfter ?? null,
            locked: Boolean(input.locked),
            compiled: false,
            dirtyReason: "new_entry",
            refs: input.refs ?? [],
            meta: { createdAt: now, updatedAt: now, author: input.actor, hits: 0, lastHitAt: null },
          };

      const nextEntries = existing
        ? state.entries.map(e => (e.id === existing.id ? entry : e))
        : [...state.entries, entry];

      const action: MutationAction =
        entry.status === "candidate" ? "candidate_submit" : input.actor === "admin" ? "admin_upsert" : "remember";

      const committed = await this.commitState(state, nextEntries, {
        action,
        actor: input.actor,
        sessionId: input.sessionId,
        summary: `${existing ? "Updated" : entry.status === "candidate" ? "Queued candidate" : "Added"} ${entry.id}`,
        beforeChanged: existing ? [existing] : [],
        afterChanged: [entry],
        signal: input.signal,
      });
      return { entry, revision: committed.state.revision };
    });
  }

  async setLock(id: string, locked: boolean): Promise<{ entry: MemoryEntry; revision: string }> {
    return this.enqueue(async () => {
      const state = await this.loadState();
      const existing = state.entries.find(e => e.id === id);
      if (!existing) throw new Error(`Memory entry ${id} not found.`);
      const updated: MemoryEntry = { ...existing, locked, meta: { ...existing.meta, updatedAt: stampBeijing() } };
      const committed = await this.commitState(
        state,
        state.entries.map(e => (e.id === id ? updated : e)),
        {
          action: "admin_lock",
          actor: "admin",
          summary: `${locked ? "Locked" : "Unlocked"} ${id}`,
          beforeChanged: [existing],
          afterChanged: [updated],
        },
      );
      return { entry: updated, revision: committed.state.revision };
    });
  }

  async restoreEntry(id: string, lockOnRestore = true): Promise<{ entry: MemoryEntry; revision: string }> {
    return this.enqueue(async () => {
      const state = await this.loadState();
      const existing = state.entries.find(e => e.id === id);
      if (!existing) throw new Error(`Memory entry ${id} not found.`);
      const now = stampBeijing();
      const updated: MemoryEntry = {
        ...existing,
        status: "active",
        trust: existing.status === "candidate" ? "T1" : existing.trust,
        locked: lockOnRestore ? true : existing.locked,
        archivedAt: undefined,
        archivedBy: undefined,
        archivedReason: undefined,
        meta: { ...existing.meta, updatedAt: now },
      };
      const action: MutationAction = existing.status === "candidate" ? "candidate_approve" : "admin_restore";
      const committed = await this.commitState(
        state,
        state.entries.map(e => (e.id === id ? updated : e)),
        {
          action,
          actor: "admin",
          summary: `${action === "candidate_approve" ? "Approved candidate" : "Restored"} ${id}${lockOnRestore ? " (locked)" : ""}`,
          beforeChanged: [existing],
          afterChanged: [updated],
        },
      );
      return { entry: updated, revision: committed.state.revision };
    });
  }

  /** Apply a full optimizer batch (Initial Confirmation or Nightly 00:00 Silent Run). */
  async applyOptimizerResult(input: {
    baseRevision: string;
    entries: MemoryEntry[];
    mode: "bootstrap" | "nightly";
    summary: string;
    signal?: AbortSignal;
  }): Promise<{ state: MemoryStoreState; snapshotId: string; eventId: string }> {
    return this.enqueue(async () => {
      const current = await this.loadState();
      if (current.revision !== input.baseRevision) {
        throw new Error("MEMORY_CONFLICT: memory store changed while optimization was running.");
      }
      // Preserve any locked entries untouched as an extra defense-in-depth invariant.
      const byId = new Map(input.entries.map(e => [e.id, e]));
      for (const orig of current.entries) {
        if (orig.locked && orig.status === "active") {
          byId.set(orig.id, orig);
        }
      }
      const merged = [...byId.values()];
      return this.commitState(current, merged, {
        action: input.mode === "bootstrap" ? "bootstrap_optimize" : "nightly_optimize",
        actor: input.mode === "bootstrap" ? "admin:bootstrap" : "agent:nightly-optimizer",
        summary: input.summary,
        confirmed: true,
        lastOptimizedAt: stampBeijing(),
        signal: input.signal,
      });
    });
  }

  /** 1-Click Undo for any single daytime/admin mutation recorded in the ledger. */
  async undoMutation(eventId: string): Promise<{ state: MemoryStoreState }> {
    return this.enqueue(async () => {
      const ledger = await this.readLedger(MAX_LEDGER_LINES);
      const event = ledger.find(e => e.id === eventId);
      if (!event) throw new Error("Mutation event not found.");
      if (!event.beforeEntries.length && !event.afterEntries.length) {
        if (event.snapshotId) return this.rollbackUnlocked(event.snapshotId);
        throw new Error("This batch event has no item diff; use snapshot rollback instead.");
      }
      const state = await this.loadState();
      const beforeMap = new Map(event.beforeEntries.map(e => [e.id, e]));
      const afterIds = new Set(event.afterEntries.map(e => e.id));
      const nextEntries: MemoryEntry[] = [];
      for (const entry of state.entries) {
        if (beforeMap.has(entry.id)) {
          nextEntries.push(beforeMap.get(entry.id)!);
          beforeMap.delete(entry.id);
        } else if (afterIds.has(entry.id)) {
          // Was newly created in that mutation -> remove on undo.
          continue;
        } else {
          nextEntries.push(entry);
        }
      }
      for (const restored of beforeMap.values()) nextEntries.push(restored);
      const committed = await this.commitState(state, nextEntries, {
        action: "undo",
        actor: "admin",
        summary: `Undid mutation ${eventId} (${event.summary})`,
        beforeChanged: event.afterEntries,
        afterChanged: event.beforeEntries,
      });
      return { state: committed.state };
    });
  }

  private async rollbackUnlocked(snapshotId: string): Promise<{ state: MemoryStoreState }> {
    if (!/^[a-zA-Z0-9_-]{8,140}$/.test(snapshotId)) throw new Error("Invalid snapshot ID.");
    const dir = await this.ensureRegularDir(["maintenance-backups", "memory-store"], false);
    if (!dir) throw new Error("Snapshot directory not found.");
    const raw = await this.readSafeUtf8(path.join(dir, `${snapshotId}.json`), true);
    const target = JSON.parse(raw!) as MemoryStoreState;
    if (!target || target.version !== 1 || !Array.isArray(target.entries)) {
      throw new Error("Invalid snapshot file.");
    }
    const current = await this.loadState();
    const committed = await this.commitState(current, target.entries, {
      action: "rollback",
      actor: "admin",
      summary: `Rolled back memory store to snapshot ${snapshotId}`,
      confirmed: target.initialOptimizationConfirmed,
      lastOptimizedAt: target.lastOptimizedAt,
    });
    return { state: committed.state };
  }

  async rollback(snapshotId: string): Promise<{ state: MemoryStoreState }> {
    return this.enqueue(() => this.rollbackUnlocked(snapshotId));
  }

  /** Count how many archive documents were created today (Beijing date) for quota enforcement. */
  async todayArchiveCount(): Promise<number> {
    const today = dateBeijing();
    const state = await this.loadState();
    return state.entries.filter(
      e =>
        e.refs.some(r => r.path.startsWith(MEMORY_ARCHIVES_REL_DIR + "/")) &&
        e.meta.createdAt.slice(0, 10) === today &&
        e.meta.author.startsWith("agent:"),
    ).length;
  }

  /** Mark entries matching changed product directories/files as dirty when `Synchronize` publishes new docs. */
  async markDirtyForPaths(relPaths: readonly string[]): Promise<void> {
    if (!(await this.hasPersistedStore()) || !relPaths.length) return;
    await this.enqueue(async () => {
      const state = await this.loadState();
      const lowered = relPaths.map(p => p.toLowerCase());
      let changed = false;
      const next = state.entries.map(entry => {
        if (entry.status !== "active" || entry.locked) return entry;
        const hitRef = entry.refs.some(r => lowered.some(p => p.endsWith(r.path.toLowerCase()) || r.path.toLowerCase().endsWith(p)));
        const hitScope = entry.scope.some(s => s.length >= 3 && lowered.some(p => p.includes(`/${s.toLowerCase()}/`) || p.includes(`/${s.toLowerCase()}.md`)));
        if (!hitRef && !hitScope) return entry;
        changed = true;
        return { ...entry, dirtyReason: "sync_publication" };
      });
      if (changed) {
        await this.atomicWrite(this.storeFile, ["memory"], JSON.stringify({ ...state, entries: next }, null, 2) + "\n");
      }
    });
  }

  /**
   * Zero-latency background hit tracker called when any Q&A session reads a workspace file.
   * Coalesces updates for 500ms and only persists when `store.json` already exists.
   */
  recordFileReadHit(absOrRelPath: string): void {
    void this.hasPersistedStore()
      .then(async exists => {
        if (!exists) return;
        const realRoot = await fs.realpath(this.root).catch(() => this.root);
        const resolved = path.resolve(this.root, absOrRelPath);
        const realTarget = await fs.realpath(resolved).catch(() => resolved);
        const relCandidate = [path.relative(this.root, resolved), path.relative(realRoot, realTarget)]
          .map(p => p.replace(/\\/g, "/"))
          .find(p => p && !p.startsWith("..") && !path.isAbsolute(p));
        if (!relCandidate) return;

        const state = await this.loadState();
        const matchingIds = state.entries
          .filter(e => e.status === "active" && e.refs.some(r => r.path.replace(/\\/g, "/") === relCandidate))
          .map(e => e.id);
        if (!matchingIds.length) return;

        let bucket = hitPending.get(this.storeFile);
        if (!bucket) {
          const counts = new Map<string, number>();
          const timer = setTimeout(() => {
            hitPending.delete(this.storeFile);
            void this.flushHits(counts).catch(() => {});
          }, 300);
          timer.unref?.();
          bucket = { counts, timer };
          hitPending.set(this.storeFile, bucket);
        }
        for (const id of matchingIds) {
          bucket.counts.set(id, (bucket.counts.get(id) ?? 0) + 1);
        }
      })
      .catch(() => {});
  }

  async flushHits(idsOrCounts: readonly string[] | ReadonlyMap<string, number>): Promise<void> {
    const countMap =
      idsOrCounts instanceof Map
        ? (idsOrCounts as ReadonlyMap<string, number>)
        : new Map((idsOrCounts as readonly string[]).map(id => [id, 1]));
    if (!countMap.size || !(await this.hasPersistedStore())) return;
    await this.enqueue(async () => {
      if (!(await this.hasPersistedStore())) return;
      const state = await this.loadState();
      const nowMs = Date.now();
      let touched = false;
      const next = state.entries.map(entry => {
        const inc = countMap.get(entry.id);
        if (!inc) return entry;
        touched = true;
        return {
          ...entry,
          meta: applyHitToMeta(entry.meta, inc, nowMs),
        };
      });
      if (touched) {
        await this.atomicWrite(this.storeFile, ["memory"], JSON.stringify({ ...state, entries: next }, null, 2) + "\n");
      }
    });
  }
}
