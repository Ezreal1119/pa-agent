import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { onesFixture, system } from "./ones-fixtures.mjs";
import { renderMemoryEntry } from "../dist/agent/extra-memory.js";
import { omitOldRecallEvidence, withoutRecallHistory } from "../dist/memory-recall/tool.js";
import { previewPrompt } from "../dist/prompts/composition.js";

test("withoutRecallHistory and omitOldRecallEvidence sanitize legacy recall_memory blocks while runtime injects Enterprise Memory", async t => {
  const f = await onesFixture(t, { extra: { ones: { enabled: false } } });
  const mainFile = path.join(f.dataDir, "memory", "urovo-product-expert", "MEMORY.md");
  await fs.mkdir(path.dirname(mainFile), { recursive: true });
  await fs.writeFile(
    mainFile,
    `# Skill Memories\n\n${renderMemoryEntry({
      id: "mem_target",
      kind: "fact",
      email: "pm@urovo.com",
      created: "2026-11-20T10:00:00+08:00",
      updated: "2026-11-20T10:00:00+08:00",
      content: "SQ29M R01 仅支持 M7 协议。",
    })}`,
    "utf8",
  );

  // Verify legacy session transcripts containing retired `recall_memory` blocks are sanitized cleanly
  const transcript = [
    { role: "user", content: "old question" },
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "legacy_rc_1", name: "recall_memory", arguments: { query: "SQ29M" } },
        { type: "text", text: "Checking memory" },
      ],
    },
    { role: "toolResult", toolCallId: "legacy_rc_1", toolName: "recall_memory", content: [{ type: "text", text: '{"status":"matched"}' }] },
    { role: "user", content: "follow-up question" },
  ];
  const cleaned = withoutRecallHistory(transcript);
  assert.equal(cleaned.length, 3);
  assert.ok(!JSON.stringify(cleaned).includes("recall_memory"));

  const omitted = omitOldRecallEvidence(transcript);
  assert.match(omitted[2].content[0].text, /Legacy memory lookup omitted/);

  const session = await f.create(false);
  await session.prompt("它支持什么协议？");
  assert.match(system(f.requests[0]), /# Enterprise Memory \(rev:/);
  assert.match(system(f.requests[0]), /SQ29M R01 仅支持 M7 协议/);

  const preview = await previewPrompt(f.runtime.config, false, []);
  assert.ok(!preview.tools.some(tool => tool.name === "recall_memory"));
  assert.ok(preview.tools.some(tool => tool.name === "memory"));
});
