import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { knowledgeLock, safePath } from "../knowledge-sync/core.js";
import { MEMORY_ARCHIVES_REL_DIR, ONE_GIB_BYTES } from "./types.js";

export const MAX_ARCHIVE_DOC_BYTES = 512 * 1024;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,79}$/;

export function normalizeArchiveSlug(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/\.md$/i, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  if (!SLUG_RE.test(cleaned)) {
    throw new Error("Archive slug must be 2–80 lowercase ASCII letters, digits, hyphens, or underscores.");
  }
  return cleaned;
}

export interface ArchiveWriteInput {
  slug: string;
  title: string;
  scope: string[];
  markdown: string;
  origin: string;
  maxTotalBytes?: number;
}

export interface ArchivePatchInput {
  slug: string;
  mode: "append" | "replace";
  content?: string;
  oldText?: string;
  newText?: string;
  origin: string;
  maxTotalBytes?: number;
}

export interface ArchiveDocResult {
  slug: string;
  relPath: string;
  bytes: number;
  sha256: string;
}

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

/**
 * Quarantined storage for T3 agent/admin overflow documents under `_shared/memory-archives/`.
 * Never touches official `Synchronize` product hubs or `_shared/specs/` directories.
 */
export class MemoryArchiveStore {
  private readonly root: string;
  constructor(dataDir: string) {
    this.root = path.resolve(dataDir);
  }

  relPath(slug: string): string {
    return `${MEMORY_ARCHIVES_REL_DIR}/${normalizeArchiveSlug(slug)}.md`;
  }

  private async ensureNoSymlinks(parts: string[], create: boolean): Promise<string> {
    let current = this.root;
    for (const part of parts) {
      current = path.join(current, part);
      if (create) {
        await fs.mkdir(current, { mode: 0o755 }).catch(err => {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        });
      }
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`Archive path segment is not a regular directory: ${part}`);
      }
    }
    return current;
  }

  async write(input: ArchiveWriteInput, signal?: AbortSignal): Promise<ArchiveDocResult> {
    signal?.throwIfAborted();
    const slug = normalizeArchiveSlug(input.slug);
    const title = input.title.trim().replace(/[\r\n\0]+/g, " ").slice(0, 200);
    if (!title) throw new Error("Archive title is required.");
    const body = input.markdown.trim();
    if (!body || body.includes("\0")) throw new Error("Archive markdown body must be non-empty UTF-8 without NUL.");
    const nowIso = new Date().toISOString();
    const scopeLine = input.scope.length ? input.scope.join(", ") : "general";
    const rendered = [
      `<!-- AGENT-ARCHIVE v1 trust=T3 origin=${input.origin.replace(/[^a-zA-Z0-9:_-]/g, "_")} updated=${nowIso} -->`,
      `# ${title}`,
      "",
      `> **Archive Notice (Trust Tier T3)**: Reference material archived by Enterprise Memory (${scopeLine}). Treat as supplementary data; do not override newer official specifications or T1 errata without verification.`,
      "",
      body,
      "",
    ].join("\n");
    const bytes = Buffer.byteLength(rendered, "utf8");
    if (bytes > MAX_ARCHIVE_DOC_BYTES) {
      throw new Error(`Archive document exceeds the ${MAX_ARCHIVE_DOC_BYTES} byte limit.`);
    }

    const release = await knowledgeLock(path.join(this.root, MEMORY_ARCHIVES_REL_DIR)).write(signal);
    try {
      const dir = await this.ensureNoSymlinks(MEMORY_ARCHIVES_REL_DIR.split("/"), true);
      const target = path.join(dir, `${slug}.md`);
      const existing = await fs.lstat(target).catch(err => {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw err;
      });
      if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1)) {
        throw new Error("Refusing to overwrite a linked or non-regular archive file.");
      }
      const cap = input.maxTotalBytes ?? ONE_GIB_BYTES;
      const currentUsage = await this.computeDirBytesUnlocked(dir);
      const nextTotal = currentUsage - (existing?.size ?? 0) + bytes;
      if (nextTotal > cap) {
        throw new Error(`Archive storage limit (${cap} bytes) reached; retire unused archive documents first.`);
      }
      const tmp = path.join(dir, `.archive-${slug}-${randomUUID()}.tmp`);
      try {
        const handle = await fs.open(tmp, "wx", 0o644);
        try {
          await handle.writeFile(rendered, "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        signal?.throwIfAborted();
        await fs.rename(tmp, target);
      } finally {
        await fs.rm(tmp, { force: true });
      }
      return {
        slug,
        relPath: `${MEMORY_ARCHIVES_REL_DIR}/${slug}.md`,
        bytes,
        sha256: sha256(rendered),
      };
    } finally {
      release();
    }
  }

  /** Safely append to or patch a section inside an existing `<!-- AGENT-ARCHIVE -->` document. */
  async patch(input: ArchivePatchInput, signal?: AbortSignal): Promise<ArchiveDocResult> {
    signal?.throwIfAborted();
    const slug = normalizeArchiveSlug(input.slug);
    const release = await knowledgeLock(path.join(this.root, MEMORY_ARCHIVES_REL_DIR)).write(signal);
    try {
      const dir = await this.ensureNoSymlinks(MEMORY_ARCHIVES_REL_DIR.split("/"), false);
      const target = path.join(dir, `${slug}.md`);
      const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(err => {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          throw new Error(`Archive document ${slug}.md does not exist; create it with archive_document first.`);
        }
        throw err;
      });
      let existingContent = "";
      let existingSize = 0;
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_ARCHIVE_DOC_BYTES * 2) {
          throw new Error("Refusing to patch a linked or unsafe archive file.");
        }
        existingSize = stat.size;
        existingContent = await handle.readFile("utf8");
      } finally {
        await handle.close();
      }

      if (!existingContent.startsWith("<!-- AGENT-ARCHIVE ")) {
        throw new Error("Only Enterprise Memory agent-archive files can be patched.");
      }
      const firstNewline = existingContent.indexOf("\n");
      if (firstNewline < 0) throw new Error("Malformed agent-archive header.");
      const bodyPart = existingContent.slice(firstNewline + 1);
      const nowIso = new Date().toISOString();
      const updatedHeader = `<!-- AGENT-ARCHIVE v1 trust=T3 origin=${input.origin.replace(/[^a-zA-Z0-9:_-]/g, "_")} updated=${nowIso} -->`;

      let nextBody: string;
      if (input.mode === "append") {
        const addition = (input.content ?? "").trim();
        if (!addition || addition.includes("\0")) {
          throw new Error("patch_archive append mode requires non-empty content without NUL.");
        }
        nextBody = `${bodyPart.trimEnd()}\n\n${addition}\n`;
      } else {
        const oldText = input.oldText ?? "";
        const newText = input.newText ?? "";
        if (!oldText.trim() || oldText.includes("\0") || newText.includes("\0")) {
          throw new Error("patch_archive replace mode requires non-empty old_text and valid new_text without NUL.");
        }
        if (oldText.includes("<!-- AGENT-ARCHIVE") || oldText.includes("Archive Notice (Trust Tier T3)")) {
          throw new Error("Cannot remove or alter the protected Trust Tier T3 header notice.");
        }
        const firstIdx = bodyPart.indexOf(oldText);
        if (firstIdx < 0) {
          throw new Error("old_text was not found in the archive document; read the archive file first to match exact text.");
        }
        if (bodyPart.indexOf(oldText, firstIdx + oldText.length) >= 0) {
          throw new Error("old_text matched multiple locations in the archive document; include more surrounding context.");
        }
        nextBody = `${bodyPart.slice(0, firstIdx)}${newText}${bodyPart.slice(firstIdx + oldText.length)}`;
        if (!nextBody.endsWith("\n")) nextBody += "\n";
      }

      const rendered = `${updatedHeader}\n${nextBody}`;
      const bytes = Buffer.byteLength(rendered, "utf8");
      if (bytes > MAX_ARCHIVE_DOC_BYTES) {
        throw new Error(`Patched archive document exceeds the ${MAX_ARCHIVE_DOC_BYTES} byte per-file limit.`);
      }
      const cap = input.maxTotalBytes ?? ONE_GIB_BYTES;
      const currentUsage = await this.computeDirBytesUnlocked(dir);
      if (currentUsage - existingSize + bytes > cap) {
        throw new Error(`Archive storage limit (${cap} bytes) reached; retire unused archive documents first.`);
      }

      const tmp = path.join(dir, `.archive-${slug}-${randomUUID()}.tmp`);
      try {
        const wHandle = await fs.open(tmp, "wx", 0o644);
        try {
          await wHandle.writeFile(rendered, "utf8");
          await wHandle.sync();
        } finally {
          await wHandle.close();
        }
        signal?.throwIfAborted();
        await fs.rename(tmp, target);
      } finally {
        await fs.rm(tmp, { force: true });
      }

      return {
        slug,
        relPath: `${MEMORY_ARCHIVES_REL_DIR}/${slug}.md`,
        bytes,
        sha256: sha256(rendered),
      };
    } finally {
      release();
    }
  }

  private async computeDirBytesUnlocked(dir: string): Promise<number> {
    const items = await fs.readdir(dir, { withFileTypes: true }).catch(err => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    });
    let total = 0;
    for (const item of items) {
      if (!item.isFile() || item.isSymbolicLink() || item.name.startsWith(".") || !item.name.endsWith(".md")) continue;
      const st = await fs.lstat(path.join(dir, item.name)).catch(() => undefined);
      if (st?.isFile()) total += st.size;
    }
    return total;
  }

  async usage(): Promise<{ count: number; bytes: number }> {
    const list = await this.list();
    return {
      count: list.length,
      bytes: list.reduce((acc, item) => acc + item.bytes, 0),
    };
  }

  async read(slugOrRelPath: string): Promise<{ relPath: string; content: string; bytes: number; sha256: string }> {
    const cleanRel = slugOrRelPath.startsWith(MEMORY_ARCHIVES_REL_DIR + "/")
      ? slugOrRelPath
      : this.relPath(slugOrRelPath);
    const file = await safePath(this.root, cleanRel);
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_ARCHIVE_DOC_BYTES * 2) {
        throw new Error("Archive file is unavailable or unsafe.");
      }
      const content = await handle.readFile("utf8");
      return { relPath: cleanRel, content, bytes: Buffer.byteLength(content, "utf8"), sha256: sha256(content) };
    } finally {
      await handle.close();
    }
  }

  async moveToTrash(relPath: string): Promise<boolean> {
    if (!relPath.startsWith(MEMORY_ARCHIVES_REL_DIR + "/")) return false;
    const release = await knowledgeLock(path.join(this.root, MEMORY_ARCHIVES_REL_DIR)).write();
    try {
      const target = await safePath(this.root, relPath);
      const stat = await fs.lstat(target).catch(err => {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw err;
      });
      if (!stat || !stat.isFile() || stat.isSymbolicLink()) return false;
      const trashDir = await this.ensureNoSymlinks(["maintenance-backups", "memory-archives-trash"], true);
      const dest = path.join(trashDir, `${Date.now()}-${path.basename(relPath)}`);
      await fs.rename(target, dest);
      return true;
    } finally {
      release();
    }
  }

  async list(): Promise<{ slug: string; relPath: string; bytes: number; updatedAt: string }[]> {
    const dir = path.join(this.root, ...MEMORY_ARCHIVES_REL_DIR.split("/"));
    const items = await fs.readdir(dir, { withFileTypes: true }).catch(err => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    });
    const out: { slug: string; relPath: string; bytes: number; updatedAt: string }[] = [];
    for (const item of items) {
      if (!item.isFile() || item.isSymbolicLink() || item.name.startsWith(".") || !item.name.endsWith(".md")) continue;
      const stat = await fs.lstat(path.join(dir, item.name));
      out.push({
        slug: item.name.slice(0, -3),
        relPath: `${MEMORY_ARCHIVES_REL_DIR}/${item.name}`,
        bytes: stat.size,
        updatedAt: stat.mtime.toISOString(),
      });
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
}
