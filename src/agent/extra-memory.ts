export interface LegacyMemoryEntry {
  id: string;
  kind: string;
  email: string;
  created: string;
  updated: string;
  content: string;
  start: number;
  end: number;
}

/**
 * Legacy `# Skill Memories` / `## Memory mem_...` parser retained solely so
 * `MemoryStore` can bootstrap/import historical Markdown files into `store.json`.
 */
export function parseMemoryEntries(text: string, label = "Memory"): LegacyMemoryEntry[] {
  if (!text.trim()) return [];
  const headings = [...text.matchAll(/^## Memory (mem_[a-zA-Z0-9_-]+)[ \t]*\r?$/gm)];
  if ((text.match(/^## Memory\b.*$/gm) ?? []).length !== headings.length) {
    throw new Error("Malformed reserved memory entry header; no file was changed.");
  }
  if (text.slice(0, headings[0]?.index ?? text.length).trim() !== "# Skill Memories") {
    throw new Error(`${label} format must start with # Skill Memories and use ## Memory mem_… entries. No file was changed.`);
  }
  const ids = new Set<string>();
  return headings.map((heading, index) => {
    const start = heading.index!;
    const end = headings[index + 1]?.index ?? text.length;
    const block = text.slice(start, end);
    const match = block.match(
      /^## Memory (mem_[a-zA-Z0-9_-]+)[ \t]*\r?\n\s*?- Kind: ([^\r\n]+)\r?\n- Created-By-Email: ([^\r\n]+)\r?\n- Created: ([^\r\n]+)\r?\n- Updated: ([^\r\n]+)\r?\n\s*?### Content\r?\n([\s\S]*)$/,
    );
    if (!match || !match[6]!.trim() || !Number.isFinite(Date.parse(match[4]!)) || !Number.isFinite(Date.parse(match[5]!))) {
      throw new Error(`Invalid ${label.toLowerCase()} entry ${heading[1]}; no file was changed.`);
    }
    const id = match[1]!;
    if (ids.has(id)) throw new Error(`Duplicate memory ID ${id}; no file was changed.`);
    ids.add(id);
    return {
      id,
      kind: match[2]!,
      email: match[3]!,
      created: match[4]!,
      updated: match[5]!,
      content: match[6]!.trim(),
      start,
      end,
    };
  });
}

export function renderMemoryEntry(
  entry: Pick<LegacyMemoryEntry, "id" | "kind" | "email" | "created" | "updated" | "content">,
): string {
  return `## Memory ${entry.id}\n\n- Kind: ${entry.kind}\n- Created-By-Email: ${entry.email}\n- Created: ${entry.created}\n- Updated: ${entry.updated}\n\n### Content\n\n${entry.content}\n\n`;
}
