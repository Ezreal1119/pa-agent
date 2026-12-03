import test from "node:test";
import assert from "node:assert/strict";
import { onesFixture, system } from "./ones-fixtures.mjs";
import { writeMemory } from "./memory-recall-fixture.mjs";
import { memorySnapshot, retrieveMemory } from "../dist/memory-recall/retrieve.js";
import { withoutRecallHistory } from "../dist/memory-recall/tool.js";
import { previewPrompt } from "../dist/prompts/composition.js";

test("retrieveMemory helper ranks exact model/version and withoutRecallHistory strips legacy recall tool blocks on session resume", async t => {
  const f = await onesFixture(t, { extra: { ones: { enabled: false } } });
  await writeMemory(f.dataDir);
  const memory = await memorySnapshot(f.dataDir);
  const candidates = retrieveMemory(memory, "它支持吗？", { query: "SQ29M R01 协议", identifiers: ["SQ29M", "R01"] });
  assert.deepEqual(new Set(candidates.slice(0, 2).map(c => c.id)), new Set(["mem_target", "mem_extra"]));
  assert.deepEqual(retrieveMemory(memory, "heliotrope", { query: "heliotrope" }), []);

  // Verify legacy session transcripts containing retired `recall_memory` blocks are sanitized cleanly
  const cleaned = withoutRecallHistory([
    { role: "user", content: "old question" },
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "legacy_rc_1", name: "recall_memory", arguments: { query: "SQ29M" } },
        { type: "text", text: "Checking memory" },
      ],
    },
    { role: "toolResult", toolCallId: "legacy_rc_1", toolName: "recall_memory", content: [{ type: "text", text: "{}" }] },
  ]);
  assert.equal(cleaned.length, 2);
  assert.ok(!JSON.stringify(cleaned).includes("recall_memory"));

  const session = await f.create(false);
  await session.prompt("它支持什么协议？");
  assert.match(system(f.requests[0]), /# Enterprise Memory \(rev:/);
  assert.match(system(f.requests[0]), /SQ29M R01 仅支持 M7 协议/);

  const preview = await previewPrompt(f.runtime.config, false, []);
  assert.ok(!preview.tools.some(tool => tool.name === "recall_memory"));
  assert.ok(preview.tools.some(tool => tool.name === "memory"));
});
