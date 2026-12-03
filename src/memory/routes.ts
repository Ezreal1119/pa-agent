import fs from "node:fs/promises";
import { constants } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { safePath } from "../knowledge-sync/core.js";
import { compileMemoryForPrompt, isColdIndex, renderMarkdownMirror } from "./compiler.js";
import type { MemoryOptimizerService } from "./optimizer.js";
import { dateBeijing } from "./store.js";
import type { MemoryDomain, MemoryKind, MemoryRef } from "./types.js";

function sendJson(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

export async function handleMemoryRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  optimizer: MemoryOptimizerService,
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown>>,
): Promise<void> {
  const store = optimizer.store;
  const archives = optimizer.archives;
  const method = req.method ?? "GET";
  const route = url.pathname.slice("/api/memory/".length);

  try {
    if (route === "overview" && method === "GET") {
      const [persisted, state, policy, archiveFiles, recentRuns, snapshots, nextScheduledAt] = await Promise.all([
        store.hasPersistedStore(),
        store.loadState(),
        store.loadPolicy(),
        archives.list(),
        optimizer.listRuns(15),
        store.listSnapshots(),
        optimizer.nextScheduledAt(),
      ]);
      const compiled = compileMemoryForPrompt(state, policy);
      const active = state.entries.filter(e => e.status === "active");
      const coldCount = active.filter(e => isColdIndex(e, policy.coldIndexDays)).length;
      const totalHits = active.reduce((sum, e) => sum + e.meta.hits, 0);

      return sendJson(res, 200, {
        state: {
          revision: state.revision,
          initialOptimizationConfirmed: state.initialOptimizationConfirmed,
          lastOptimizedAt: state.lastOptimizedAt,
          persisted,
        },
        prompt: {
          bytes: compiled.bytes,
          approxTokens: Math.ceil(compiled.bytes / 3),
          factCount: compiled.factCount,
          indexCount: compiled.indexCount,
          omittedFactCount: compiled.omittedFactCount,
          omittedIndexCount: compiled.omittedIndexCount,
          previewText: compiled.text,
        },
        counts: {
          activeFacts: active.filter(e => e.kind === "fact").length,
          activeErrata: active.filter(e => e.kind === "errata").length,
          promotedFacts: active.filter(e => e.kind === "fact" && Boolean(e.promotedFromIndex)).length,
          activeIndexes: active.filter(e => e.kind === "index").length,
          coldIndexes: coldCount,
          lockedCount: active.filter(e => e.locked).length,
          candidateCount: state.entries.filter(e => e.status === "candidate").length,
          archivedCount: state.entries.filter(e => e.status === "archived").length,
          archiveDocCount: archiveFiles.length,
          archiveTotalBytes: archiveFiles.reduce((sum, f) => sum + f.bytes, 0),
          totalHits,
        },
        policy,
        schedule: { nextScheduledAt },
        entries: state.entries,
        archives: archiveFiles,
        recentRuns,
        snapshots,
      });
    }

    if (route === "ledger" && method === "GET") {
      const limit = Math.min(300, Math.max(1, Number(url.searchParams.get("limit") ?? 100)));
      return sendJson(res, 200, { ledger: await store.readLedger(limit) });
    }

    if (route === "export-markdown" && method === "GET") {
      const state = await store.loadState();
      const md = renderMarkdownMirror(state);
      const bytes = Buffer.from(md, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": 'attachment; filename="MEMORY.md"',
        "Content-Length": bytes.length,
        "Cache-Control": "no-store",
      });
      res.end(bytes);
      return;
    }

    if (route === "doc-preview" && method === "GET") {
      const rawPath = (url.searchParams.get("path") ?? "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
      const top = rawPath.split("/")[0];
      if (
        !rawPath ||
        rawPath.split("/").some(seg => !seg || seg === "." || seg === ".." || seg === "newly_added" || seg === "knowledge-sync") ||
        (top !== "urovo-product-expert" && top !== "ums-expert")
      ) {
        return sendJson(res, 400, { error: "Preview path must be inside published knowledge directories." });
      }
      const abs = await safePath(store.root, rawPath);
      const handle = await fs.open(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 2 * 1024 * 1024) {
          return sendJson(res, 413, { error: "Document is unavailable or exceeds 2 MiB preview limit." });
        }
        const text = await handle.readFile("utf8");
        return sendJson(res, 200, { path: rawPath, bytes: stat.size, text: text.slice(0, 80000), truncated: text.length > 80000 });
      } finally {
        await handle.close();
      }
    }

    if (route === "policy" && method === "PUT") {
      const body = await readBody(req, 65536);
      const saved = await store.savePolicy(body);
      return sendJson(res, 200, { policy: saved, nextScheduledAt: await optimizer.nextScheduledAt() });
    }

    if (route === "entries" && method === "POST") {
      const body = await readBody(req, 65536);
      const kind = (body.kind as MemoryKind | undefined) ?? "fact";
      const scope = Array.isArray(body.scope) ? body.scope.map(String) : [];
      const text = String(body.text ?? "");
      if (kind === "index") {
        const targetPath = String(body.targetPath ?? "").trim().replace(/\\/g, "/");
        if (!targetPath) return sendJson(res, 400, { error: "Index entry requires targetPath." });
        const saved = await store.upsertIndex({
          scope: scope.length ? scope : ["general"],
          clue: text,
          domain: body.domain as MemoryDomain | undefined,
          trust: "T1",
          ref: {
            type: targetPath.includes("_shared/memory-archives/") ? "archive" : "file",
            path: targetPath,
            ...(body.anchor ? { anchor: String(body.anchor) } : {}),
            docDate: String(body.asOf ?? dateBeijing()),
          },
          actor: "admin",
        });
        if (body.locked === true) await store.setLock(saved.entry.id, true);
        return sendJson(res, 201, saved);
      }
      const refs: MemoryRef[] = body.targetPath
        ? [{ type: "file", path: String(body.targetPath).trim(), ...(body.anchor ? { anchor: String(body.anchor) } : {}) }]
        : [];
      const saved = await store.rememberFact({
        kind: kind === "errata" ? "errata" : "fact",
        text,
        scope,
        domain: body.domain as MemoryDomain | undefined,
        asOf: typeof body.asOf === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.asOf) ? body.asOf : dateBeijing(),
        reviewAfter: typeof body.reviewAfter === "string" && body.reviewAfter ? body.reviewAfter : null,
        locked: Boolean(body.locked),
        refs,
        actor: "admin",
        trust: "T1",
        status: "active",
      });
      return sendJson(res, 201, saved);
    }

    const entryAction = route.match(/^entries\/([a-zA-Z0-9_-]{2,80})(?:\/(lock|archive|restore|overflow))?$/);
    if (entryAction) {
      const id = entryAction[1]!;
      const sub = entryAction[2];
      if (!sub && method === "PUT") {
        const body = await readBody(req, 65536);
        const kind = (body.kind as MemoryKind | undefined) ?? "fact";
        const scope = Array.isArray(body.scope) ? body.scope.map(String) : undefined;
        const text = String(body.text ?? "");
        if (kind === "index") {
          const targetPath = String(body.targetPath ?? "").trim();
          if (!targetPath) return sendJson(res, 400, { error: "Index entry requires targetPath." });
          const saved = await store.upsertIndex({
            id,
            scope: scope?.length ? scope : ["general"],
            clue: text,
            domain: body.domain as MemoryDomain | undefined,
            trust: "T1",
            ref: {
              type: targetPath.includes("_shared/memory-archives/") ? "archive" : "file",
              path: targetPath,
              ...(body.anchor ? { anchor: String(body.anchor) } : {}),
            },
            actor: "admin",
          });
          return sendJson(res, 200, saved);
        }
        const refs: MemoryRef[] | undefined =
          body.targetPath !== undefined
            ? body.targetPath
              ? [{ type: "file", path: String(body.targetPath).trim(), ...(body.anchor ? { anchor: String(body.anchor) } : {}) }]
              : []
            : undefined;
        const saved = await store.rememberFact({
          id,
          kind: kind === "errata" ? "errata" : "fact",
          text,
          scope,
          domain: body.domain as MemoryDomain | undefined,
          asOf: typeof body.asOf === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.asOf) ? body.asOf : undefined,
          reviewAfter: body.reviewAfter === null ? null : typeof body.reviewAfter === "string" ? body.reviewAfter : undefined,
          locked: typeof body.locked === "boolean" ? body.locked : undefined,
          refs,
          actor: "admin",
          trust: "T1",
          status: "active",
        });
        return sendJson(res, 200, saved);
      }

      if (sub === "lock" && method === "POST") {
        const body = await readBody(req);
        if (typeof body.locked !== "boolean") return sendJson(res, 400, { error: "Provide boolean locked." });
        return sendJson(res, 200, await store.setLock(id, body.locked));
      }

      if (sub === "archive" && method === "POST") {
        const body = await readBody(req);
        return sendJson(
          res,
          200,
          await store.archiveEntry({
            id,
            reason: typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "Archived by administrator",
            actor: "admin",
            forceUnlock: true,
          }),
        );
      }

      if (sub === "restore" && method === "POST") {
        const body = await readBody(req);
        return sendJson(res, 200, await store.restoreEntry(id, body.lockOnRestore !== false));
      }

      if (sub === "overflow" && method === "POST") {
        const body = await readBody(req);
        const state = await store.loadState();
        const target = state.entries.find(e => e.id === id && e.status === "active");
        if (!target) return sendJson(res, 404, { error: "Active memory entry not found." });
        const firstLine = target.text.split("\n")[0]?.replace(/^#+\s*/, "").trim() || `Archive ${target.id}`;
        const slug = typeof body.slug === "string" && body.slug.trim() ? body.slug.trim() : `archive-${id.slice(-8)}`;
        const title = typeof body.title === "string" && body.title.trim() ? body.title.trim() : firstLine;
        const clue = typeof body.clue === "string" && body.clue.trim() ? body.clue.trim() : firstLine.slice(0, 140);
        const doc = await archives.write({
          slug,
          title,
          scope: target.scope,
          markdown: target.text,
          origin: "admin:overflow",
        });
        const idx = await store.upsertIndex({
          scope: target.scope.length ? target.scope : ["general"],
          clue,
          domain: target.domain,
          trust: "T3",
          ref: { type: "archive", path: doc.relPath, docDate: dateBeijing(), sha256: doc.sha256 },
          actor: "admin",
        });
        await store.archiveEntry({
          id: target.id,
          reason: `Promoted oversized content to ${doc.relPath} (index ${idx.entry.id})`,
          actor: "admin",
          forceUnlock: true,
        });
        return sendJson(res, 200, { archive: doc, index: idx.entry });
      }
    }

    if (route === "optimize/runs" && method === "POST") {
      const body = await readBody(req);
      const mode = body.mode as "bootstrap" | "dry_run" | "nightly" | undefined;
      if (mode !== undefined && !["bootstrap", "dry_run", "nightly"].includes(mode)) {
        return sendJson(res, 400, { error: "Invalid optimization mode." });
      }
      const run = await optimizer.startRun(mode);
      return sendJson(res, 202, { run });
    }

    if (route === "optimize/cancel" && method === "POST") {
      await optimizer.cancelActive();
      return sendJson(res, 200, { ok: true });
    }

    const optRunMatch = route.match(/^optimize\/runs\/([a-zA-Z0-9_-]{8,80})(?:\/(confirm))?$/);
    if (optRunMatch) {
      const runId = optRunMatch[1]!;
      const confirm = optRunMatch[2] === "confirm";
      if (!confirm && method === "GET") {
        const run = await optimizer.getRun(runId);
        const { proposedEntries: _pe, ...publicRun } = run;
        return sendJson(res, 200, { run: publicRun });
      }
      if (confirm && method === "POST") {
        const run = await optimizer.confirmRun(runId);
        const { proposedEntries: _pe, ...publicRun } = run;
        return sendJson(res, 200, { run: publicRun });
      }
    }

    const undoMatch = route.match(/^ledger\/([a-zA-Z0-9_-]{6,80})\/undo$/);
    if (undoMatch && method === "POST") {
      const result = await store.undoMutation(undoMatch[1]!);
      return sendJson(res, 200, { revision: result.state.revision });
    }

    const rollbackMatch = route.match(/^snapshots\/([a-zA-Z0-9_-]{8,140})\/rollback$/);
    if (rollbackMatch && method === "POST") {
      const result = await store.rollback(rollbackMatch[1]!);
      return sendJson(res, 200, { revision: result.state.revision });
    }

    return sendJson(res, 404, { error: "Memory API endpoint not found." });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Memory operation failed.";
    const status = /not found/i.test(message) ? 404 : /MEMORY_CONFLICT|already in progress/i.test(message) ? 409 : 400;
    return sendJson(res, status, { error: message });
  }
}
