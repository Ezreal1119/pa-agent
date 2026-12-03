import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { safePath } from "../knowledge-sync/core.js";
import { MemoryArchiveStore } from "./archives.js";
import { isAgentArchivePath } from "./compiler.js";
import { MemoryStore, dateBeijing } from "./store.js";
import { MEMORY_ARCHIVES_REL_DIR, type MemoryDomain, type MemoryRef, type TrustTier } from "./types.js";

export const MEMORY_TOOL_NAME = "memory";

export interface MemoryCallerContext {
  channel: "web" | "wecom" | "mcp" | "http-api" | "core";
  wecomUserId?: string;
}

export interface TurnEvidenceTracker {
  sessionId: string;
  caller: () => MemoryCallerContext;
  hasReadFile: (relPath: string) => boolean;
  hasOnesSource: (sourceId: string) => boolean;
  latestRevision: () => string | undefined;
  updateRevision: (revision: string) => void;
}

const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

function normalizeRelKnowledgePath(dataDir: string, rawPath: string): string {
  const root = path.resolve(dataDir);
  const candidate = path.isAbsolute(rawPath)
    ? path.relative(root, rawPath)
    : rawPath.replace(/^\.?\/?\.data\//, "");
  const clean = candidate.replace(/\\/g, "/").replace(/^\/+/, "");
  const top = clean.split("/")[0];
  if (
    !clean ||
    clean.split("/").some(seg => !seg || seg === "." || seg === ".." || seg === "newly_added" || seg === "knowledge-sync") ||
    (top !== "urovo-product-expert" && top !== "ums-expert")
  ) {
    throw new Error("Evidence/target path must be inside published urovo-product-expert/ or ums-expert/ directories.");
  }
  return clean;
}

async function verifyKnowledgeFile(dataDir: string, rawPath: string): Promise<{ relPath: string; sha256: string; mtimeDate: string }> {
  const relPath = normalizeRelKnowledgePath(dataDir, rawPath);
  const abs = await safePath(dataDir, relPath);
  const handle = await fs.open(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024) {
      throw new Error("Referenced knowledge file must be a bounded regular file.");
    }
    const bytes = await handle.readFile();
    return {
      relPath,
      sha256: sha256(bytes),
      mtimeDate: new Date(stat.mtimeMs + 8 * 3600_000).toISOString().slice(0, 10),
    };
  } finally {
    await handle.close();
  }
}

export interface CreateSelfEvolvingMemoryToolOptions {
  readOnly?: boolean;
  tracker?: TurnEvidenceTracker;
}

export function createSelfEvolvingMemoryTool(
  dataDir: string,
  options: CreateSelfEvolvingMemoryToolOptions = {},
): ToolDefinition {
  const store = new MemoryStore(dataDir);
  const archives = new MemoryArchiveStore(dataDir);
  const readOnly = Boolean(options.readOnly);

  const actions = [
    Type.Literal("reconcile_fact"),
    Type.Literal("retire_fact"),
    Type.Literal("distill_fact"),
    Type.Literal("upsert_index"),
    Type.Literal("delete_index"),
    Type.Literal("archive_document"),
    Type.Literal("patch_archive"),
    Type.Literal("retire_archive"),
    Type.Literal("remember"),
    // Backwards-compatible aliases for explicit user requests
    Type.Literal("add"),
    Type.Literal("edit"),
    Type.Literal("delete"),
  ];

  const description = [
    "Maintain the self-evolving Enterprise Memory & Navigation Index.",
    "Actions:",
    "1) `reconcile_fact` / `retire_fact`: When a workspace file or ONES record you ACTUALLY read in this turn has a newer date (>= entry asOf) that updates or absorbs an outdated memory entry (`id`), update (`reconcile_fact` with `content`) or retire (`retire_fact`) it. MUST supply `evidence_path` (or `ones_id`), `evidence_date` (YYYY-MM-DD), and `reason`. Never use `_shared/memory-archives/` to override T1/T2 facts.",
    "2) `distill_fact`: When reading a workspace or archive document reveals high-frequency core conclusions/mappings worth keeping directly in resident working memory, crystallize a concise fact (`content` <= 1200 chars, `scope`, `evidence_path` read in this turn).",
    "3) `upsert_index` / `delete_index`: After a multi-step search locates a hard-to-find answer in `urovo-product-expert/` or `ums-expert/`, save a shortcut index (`scope`, `content` clue, `target_path`, optional `anchor`) so future turns can jump directly to `target_path`.",
    "4) `archive_document` / `patch_archive` / `retire_archive`: Manage quarantined reference docs in `" + MEMORY_ARCHIVES_REL_DIR + "/<slug>.md` (1 GiB cap). Create/overwrite (`archive_document` with `slug`, `title`, `scope`, `content` clue, `markdown_body`), incrementally edit (`patch_archive` with `slug`, `patch_mode`='append'|'replace', `markdown_body` or `old_text`+`new_text`), or retire to trash (`retire_archive` with `slug`, `reason`).",
    "5) `remember` (or `add`/`edit`/`delete`): Only when the current user explicitly asks to remember, correct, or forget a fact without a local document.",
  ].join(" ");

  const jsonResult = (details: Record<string, unknown>) => ({
    content: [{ type: "text" as const, text: JSON.stringify(details) }],
    details,
  });

  return defineTool({
    name: MEMORY_TOOL_NAME,
    label: "自治业务记忆与索引",
    executionMode: "sequential",
    description,
    parameters: Type.Object(
      {
        action: Type.Union(actions, { description: "Memory maintenance operation." }),
        id: Type.Optional(Type.String({ minLength: 2, maxLength: 80, description: "Target memory or index ID (e.g. m_..., x_..., mem_...)." })),
        content: Type.Optional(Type.String({ minLength: 1, maxLength: 16000, description: "Compact AI-oriented fact text, or short clue summary for upsert_index / archive_document." })),
        kind: Type.Optional(Type.String({ pattern: "^[a-z][a-z0-9_-]{0,31}$", description: "Optional category: errata or fact." })),
        scope: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 80 }), { maxItems: 10, description: "Product models, SQ codes, or topic keywords." })),
        domain: Type.Optional(Type.Union([
          Type.Literal("product"),
          Type.Literal("ums"),
          Type.Literal("ones"),
          Type.Literal("windows-tools"),
          Type.Literal("global"),
        ])),
        target_path: Type.Optional(Type.String({ minLength: 3, maxLength: 400, description: "Target knowledge file path relative to .data (e.g. urovo-product-expert/_shared/...)." })),
        anchor: Type.Optional(Type.String({ maxLength: 160, description: "Optional section heading or worksheet name." })),
        evidence_path: Type.Optional(Type.String({ minLength: 3, maxLength: 400, description: "Authoritative workspace file read during this turn." })),
        ones_id: Type.Optional(Type.String({ minLength: 2, maxLength: 160, description: "Authoritative ONES issue/release ID queried during this turn." })),
        evidence_date: Type.Optional(Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "YYYY-MM-DD date of the newer document or ONES record." })),
        reason: Type.Optional(Type.String({ minLength: 2, maxLength: 1000, description: "Concise reason for reconciling, retiring, or archiving." })),
        slug: Type.Optional(Type.String({ minLength: 2, maxLength: 80, description: "Filename slug for archive_document / patch_archive / retire_archive (lowercase a-z0-9_-)." })),
        title: Type.Optional(Type.String({ minLength: 2, maxLength: 200, description: "Document title for archive_document." })),
        markdown_body: Type.Optional(Type.String({ minLength: 2, maxLength: 500000, description: "Full Markdown document body for archive_document, or appended section for patch_archive (append)." })),
        patch_mode: Type.Optional(Type.Union([Type.Literal("append"), Type.Literal("replace")], { description: "Partial edit mode for patch_archive." })),
        old_text: Type.Optional(Type.String({ minLength: 1, maxLength: 64000, description: "Exact existing snippet to replace in patch_archive (replace mode)." })),
        new_text: Type.Optional(Type.String({ minLength: 0, maxLength: 64000, description: "Replacement snippet for patch_archive (replace mode)." })),
        expected_revision: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$", description: "Optional optimistic concurrency revision." })),
      },
      { additionalProperties: false },
    ),
    execute: async (_callId, args, signal) => {
      if (readOnly) {
        throw new Error("Memory writes are disabled in read-only MCP / HTTP API sessions.");
      }
      signal?.throwIfAborted();
      const policy = await store.loadPolicy();
      const tracker = options.tracker;
      const caller = tracker?.caller() ?? { channel: "core" as const };
      const sessionId = tracker?.sessionId;
      const actorBase =
        caller.channel === "web"
          ? "admin"
          : caller.channel === "wecom"
            ? `wecom:${caller.wecomUserId ?? "unknown"}`
            : `agent:${caller.channel}`;

      // 1. Reconcile or retire outdated memory using verified T2 workspace file or ONES evidence
      if (args.action === "reconcile_fact" || args.action === "retire_fact") {
        if (!policy.daytimeReconcileEnabled) {
          throw new Error("Daytime autonomous fact reconciliation is currently disabled by administrator policy.");
        }
        if (!args.id) throw new Error(`${args.action} requires id.`);
        if (args.action === "reconcile_fact" && !args.content?.trim()) {
          throw new Error("reconcile_fact requires updated compact content.");
        }
        if (!args.evidence_path && !args.ones_id) {
          throw new Error(`${args.action} requires concrete evidence_path or ones_id read during this turn.`);
        }
        let ref: MemoryRef;
        if (args.evidence_path) {
          const verified = await verifyKnowledgeFile(dataDir, args.evidence_path);
          if (isAgentArchivePath(verified.relPath)) {
            throw new Error("Agent-archived files (_shared/memory-archives/) have trust tier T3 and cannot override or retire business facts.");
          }
          if (tracker && !tracker.hasReadFile(verified.relPath)) {
            throw new Error(`Read ${verified.relPath} during this turn before using it as reconciliation evidence.`);
          }
          ref = {
            type: "file",
            path: verified.relPath,
            ...(args.anchor ? { anchor: args.anchor } : {}),
            docDate: args.evidence_date ?? verified.mtimeDate,
            sha256: verified.sha256,
          };
        } else {
          const onesId = args.ones_id!.trim();
          if (tracker && !tracker.hasOnesSource(onesId)) {
            throw new Error(`ONES source ${onesId} was not observed in this turn's ask_ones_agent results.`);
          }
          if (!args.evidence_date) {
            throw new Error("ONES reconciliation requires evidence_date (YYYY-MM-DD).");
          }
          ref = { type: "ones", path: onesId, docDate: args.evidence_date };
        }

        const saved = await store.reconcileFact({
          id: args.id,
          mode: args.action === "retire_fact" ? "retire" : "update",
          newText: args.content,
          scope: args.scope,
          evidenceRef: ref,
          reason: args.reason ?? "Updated from newer workspace/ONES evidence",
          actor: `agent:daytime(${actorBase})`,
          sessionId,
          expectedRevision: args.expected_revision,
          signal,
        });
        tracker?.updateRevision(saved.revision);
        return jsonResult({
          action: args.action,
          id: saved.entry.id,
          status: saved.entry.status,
          revision: saved.revision,
          eventId: saved.eventId,
          ref,
        });
      }

      // 1b. Crystallize high-frequency core conclusions from a read workspace/archive document into resident L1 memory
      if (args.action === "distill_fact") {
        if (!policy.daytimeReconcileEnabled) {
          throw new Error("Daytime autonomous fact distillation is currently disabled by administrator policy.");
        }
        const srcRaw = args.evidence_path ?? args.target_path;
        if (!srcRaw || !args.content?.trim()) {
          throw new Error("distill_fact requires evidence_path (read during this turn) and concise content.");
        }
        const verified = await verifyKnowledgeFile(dataDir, srcRaw);
        if (tracker && !tracker.hasReadFile(verified.relPath)) {
          throw new Error(`Read ${verified.relPath} during this turn before distilling facts from it.`);
        }
        const saved = await store.distillFactFromDoc({
          text: args.content,
          scope: args.scope ?? [],
          domain: args.domain as MemoryDomain | undefined,
          ref: {
            type: isAgentArchivePath(verified.relPath) ? "archive" : "file",
            path: verified.relPath,
            ...(args.anchor ? { anchor: args.anchor } : {}),
            docDate: args.evidence_date ?? verified.mtimeDate,
            sha256: verified.sha256,
          },
          actor: `agent:daytime(${actorBase})`,
          sessionId,
          signal,
        });
        tracker?.updateRevision(saved.revision);
        return jsonResult({
          action: "distill_fact",
          id: saved.entry.id,
          trust: saved.entry.trust,
          created: saved.created,
          evidence_path: verified.relPath,
          revision: saved.revision,
        });
      }

      // 2. Create or update experiential navigation shortcut index
      if (args.action === "upsert_index") {
        if (!policy.daytimeIndexEnabled) {
          throw new Error("Daytime navigation index creation is currently disabled by administrator policy.");
        }
        const targetRaw = args.target_path ?? args.evidence_path;
        if (!targetRaw || !args.content?.trim()) {
          throw new Error("upsert_index requires target_path and a short content clue.");
        }
        const verified = await verifyKnowledgeFile(dataDir, targetRaw);
        if (tracker && !tracker.hasReadFile(verified.relPath)) {
          throw new Error(`Read ${verified.relPath} in this turn to confirm its contents before indexing it.`);
        }
        const scope = args.scope?.length ? args.scope : [path.basename(verified.relPath, ".md")];
        const saved = await store.upsertIndex({
          id: args.id,
          scope,
          clue: args.content,
          domain: args.domain as MemoryDomain | undefined,
          ref: {
            type: isAgentArchivePath(verified.relPath) ? "archive" : "file",
            path: verified.relPath,
            ...(args.anchor ? { anchor: args.anchor } : {}),
            docDate: verified.mtimeDate,
            sha256: verified.sha256,
          },
          actor: `agent:daytime(${actorBase})`,
          sessionId,
          signal,
        });
        tracker?.updateRevision(saved.revision);
        return jsonResult({
          action: "upsert_index",
          id: saved.entry.id,
          created: saved.created,
          target_path: verified.relPath,
          revision: saved.revision,
        });
      }

      if (args.action === "delete_index") {
        if (!args.id) throw new Error("delete_index requires an index id (x_...).");
        const state = await store.loadState();
        const target = state.entries.find(e => e.id === args.id && e.status === "active");
        if (!target || target.kind !== "index") {
          throw new Error("delete_index can only archive an active navigation index entry.");
        }
        const saved = await store.archiveEntry({
          id: args.id,
          reason: args.reason ?? "Removed outdated/unused navigation index",
          actor: `agent:daytime(${actorBase})`,
          sessionId,
        });
        tracker?.updateRevision(saved.revision);
        return jsonResult({ action: "delete_index", id: saved.entry.id, revision: saved.revision });
      }

      // 3. Archive oversized table / valuable reference material into _shared/memory-archives/ + create [IDX]
      if (args.action === "archive_document") {
        if (!policy.daytimeArchiveEnabled) {
          throw new Error("Daytime document archiving is currently disabled by administrator policy.");
        }
        if (!args.slug || !args.title || !args.markdown_body || !args.content?.trim()) {
          throw new Error("archive_document requires slug, title, content (short index clue), and markdown_body.");
        }
        if (caller.channel !== "web") {
          const usedToday = await store.todayArchiveCount();
          if (usedToday >= policy.dailyArchiveQuota) {
            throw new Error(`Daily archive document quota (${policy.dailyArchiveQuota}) reached.`);
          }
        }
        const scope = args.scope?.length ? args.scope : [args.slug];
        const doc = await archives.write(
          {
            slug: args.slug,
            title: args.title,
            scope,
            markdown: args.markdown_body,
            origin: `agent:${caller.channel}`,
            maxTotalBytes: policy.maxArchiveTotalBytes,
          },
          signal,
        );
        const indexed = await store.upsertIndex({
          scope,
          clue: args.content,
          domain: args.domain as MemoryDomain | undefined,
          trust: "T3",
          ref: {
            type: "archive",
            path: doc.relPath,
            docDate: dateBeijing(),
            sha256: doc.sha256,
          },
          actor: caller.channel === "web" ? "admin" : `agent:daytime(${actorBase})`,
          sessionId,
          ledgerAction: "archive_document",
          ledgerSummary: `Archived ${doc.relPath} (${doc.bytes} bytes) + linked index`,
          signal,
        });
        tracker?.updateRevision(indexed.revision);
        return jsonResult({
          action: "archive_document",
          archive_path: doc.relPath,
          bytes: doc.bytes,
          index_id: indexed.entry.id,
          revision: indexed.revision,
        });
      }

      if (args.action === "patch_archive") {
        if (!policy.daytimeArchiveEnabled) {
          throw new Error("Daytime document archiving is currently disabled by administrator policy.");
        }
        if (!args.slug) throw new Error("patch_archive requires slug.");
        const mode = args.patch_mode ?? (args.old_text !== undefined ? "replace" : "append");
        const targetRel = archives.relPath(args.slug);
        if (mode === "replace" && tracker && !tracker.hasReadFile(targetRel)) {
          throw new Error(`Read ${targetRel} during this turn before running replace on it.`);
        }
        const doc = await archives.patch(
          {
            slug: args.slug,
            mode,
            content: args.markdown_body ?? args.content,
            oldText: args.old_text,
            newText: args.new_text,
            origin: `agent:${caller.channel}`,
            maxTotalBytes: policy.maxArchiveTotalBytes,
          },
          signal,
        );
        const state = await store.loadState();
        const existingIdx = state.entries.find(
          e => e.kind === "index" && e.status === "active" && e.refs[0]?.path === doc.relPath,
        );
        const scope = args.scope?.length ? args.scope : existingIdx?.scope?.length ? existingIdx.scope : [doc.slug];
        const clue =
          mode === "replace" && args.content?.trim()
            ? args.content.trim()
            : existingIdx?.text ?? args.content?.trim() ?? `Reference archive ${doc.slug}`;
        const indexed = await store.upsertIndex({
          id: existingIdx?.id,
          scope,
          clue,
          domain: (args.domain as MemoryDomain | undefined) ?? existingIdx?.domain,
          trust: "T3",
          ref: {
            type: "archive",
            path: doc.relPath,
            docDate: dateBeijing(),
            sha256: doc.sha256,
          },
          actor: caller.channel === "web" ? "admin" : `agent:daytime(${actorBase})`,
          sessionId,
          ledgerAction: "patch_archive",
          ledgerSummary: `Patched archive ${doc.relPath} (${mode}, ${doc.bytes} bytes)`,
          signal,
        });
        tracker?.updateRevision(indexed.revision);
        return jsonResult({
          action: "patch_archive",
          mode,
          archive_path: doc.relPath,
          bytes: doc.bytes,
          index_id: indexed.entry.id,
          revision: indexed.revision,
        });
      }

      if (args.action === "retire_archive") {
        if (!policy.daytimeArchiveEnabled) {
          throw new Error("Daytime document archiving is currently disabled by administrator policy.");
        }
        if (!args.slug) throw new Error("retire_archive requires slug.");
        const isTrusted = caller.channel === "web" || caller.channel === "core" || Boolean(caller.wecomUserId && policy.trustedWecomUsers.includes(caller.wecomUserId));
        if (!isTrusted && policy.wecomWriteMode !== "direct") {
          throw new Error("Untrusted callers cannot retire archive documents.");
        }
        const targetRel = archives.relPath(args.slug);
        const moved = await archives.moveToTrash(targetRel);
        if (!moved) {
          throw new Error(`Archive document ${targetRel} was not found.`);
        }
        const retired = await store.retireArchiveEntries({
          relPath: targetRel,
          reason: args.reason ?? "Retired obsolete archive document",
          actor: caller.channel === "web" ? "admin" : `agent:daytime(${actorBase})`,
          sessionId,
          signal,
        });
        tracker?.updateRevision(retired.revision);
        return jsonResult({
          action: "retire_archive",
          archive_path: targetRel,
          retired_entry_ids: retired.retiredIds,
          revision: retired.revision,
        });
      }

      // 4. Explicit user remember / add / edit / delete
      const isTrustedWecom = Boolean(caller.wecomUserId && policy.trustedWecomUsers.includes(caller.wecomUserId));
      const isDirectAuthorized =
        caller.channel === "web" ||
        caller.channel === "core" ||
        isTrustedWecom ||
        (caller.channel === "wecom" && policy.wecomWriteMode === "direct");

      if (caller.channel === "wecom" && !isDirectAuthorized && policy.wecomWriteMode === "admin_only") {
        throw new Error("Direct memory writes from WeCom are restricted to administrators and whitelisted experts.");
      }

      if (args.action === "delete") {
        if (!args.id) throw new Error("memory delete requires id.");
        if (args.content !== undefined || args.kind !== undefined) {
          throw new Error("memory delete only accepts id (and optional reason / expected_revision).");
        }
        if (!isDirectAuthorized) {
          throw new Error("Untrusted WeCom callers cannot delete global memories directly.");
        }
        if (args.expected_revision) {
          const cur = await store.loadState();
          if (cur.revision !== args.expected_revision) {
            throw new Error(`MEMORY_CONFLICT: memory changed. Latest revision is ${cur.revision}.`);
          }
        }
        const saved = await store.archiveEntry({
          id: args.id,
          reason: args.reason ?? "Deleted on explicit user request",
          actor: actorBase,
          sessionId,
        });
        tracker?.updateRevision(saved.revision);
        return jsonResult({ action: "delete", id: saved.entry.id, revision: saved.revision });
      }

      if (args.action === "add" && args.id !== undefined) {
        throw new Error("memory add must not supply id.");
      }
      if (args.action === "edit" && !args.id) {
        throw new Error("memory edit requires id.");
      }
      if (!args.content?.trim()) {
        throw new Error(`memory ${args.action} requires non-empty content.`);
      }
      if (!isDirectAuthorized && args.id) {
        throw new Error("Untrusted WeCom callers cannot overwrite existing global memory entries; submit a new note for review instead.");
      }

      const mappedKind: "errata" | "fact" =
        args.kind === "errata" || args.kind === "correction" ? "errata" : "fact";
      const trust: TrustTier = isDirectAuthorized ? "T1" : "T3";
      const status = isDirectAuthorized ? "active" : "candidate";

      const saved = await store.rememberFact({
        id: args.action === "edit" ? args.id : args.action === "remember" ? args.id : undefined,
        kind: mappedKind,
        text: args.content,
        scope: args.scope,
        domain: args.domain as MemoryDomain | undefined,
        actor: actorBase,
        trust,
        status,
        sessionId,
        expectedRevision: args.expected_revision,
        signal,
      });
      tracker?.updateRevision(saved.revision);
      return jsonResult({
        action: args.action,
        id: saved.entry.id,
        status: saved.entry.status,
        trust: saved.entry.trust,
        revision: saved.revision,
        note:
          status === "candidate"
            ? "Queued as candidate memory for administrator / nightly review."
            : "Saved to Enterprise Memory (takes effect on next run).",
      });
    },
  });
}
