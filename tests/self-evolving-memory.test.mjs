import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  MemoryStore,
  MemoryArchiveStore,
  MemoryOptimizerService,
  compileMemoryForPrompt,
  verifyClusterPreservation,
  DEFAULT_MEMORY_POLICY,
} from '../dist/memory/index.js';
import { renderMemoryEntry } from '../dist/agent/extra-memory.js';
import { createAgentRuntime } from '../dist/index.js';
import { createWebServer } from '../dist/web/server.js';
import { KnowledgeSnapshots } from '../dist/knowledge-export/snapshot.js';

async function createWorkspaceFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'self-evolving-mem-'));
  const dataDir = path.join(root, '.data');
  await fs.mkdir(path.join(dataDir, 'urovo-product-expert', 'DT630', 'specs'), { recursive: true });
  await fs.mkdir(path.join(dataDir, 'urovo-product-expert', '_shared', 'specs'), { recursive: true });
  await fs.mkdir(path.join(dataDir, 'ums-expert', 'references'), { recursive: true });
  await fs.mkdir(path.join(dataDir, 'sessions'), { recursive: true });
  await fs.mkdir(path.join(dataDir, 'memory', 'urovo-product-expert'), { recursive: true });

  await fs.writeFile(
    path.join(dataDir, 'urovo-product-expert', 'SKILL.md'),
    '---\nname: urovo-product-expert\ndescription: Product skill\n---\nThe runtime injects this entire skill and its current `MEMORY.md` at the start of every user run.\n',
  );
  await fs.writeFile(
    path.join(dataDir, 'ums-expert', 'SKILL.md'),
    '---\nname: ums-expert\ndescription: UMS skill\n---\nUMS rules.\n',
  );
  await fs.writeFile(
    path.join(dataDir, 'urovo-product-expert', 'DT630', 'specs', 'dt630-spec-20261120.md'),
    '# DT630 Specification (2026-11-20)\n\nNFC: Rear & Front dual antenna restored in R2 hardware.\n',
  );
  await fs.writeFile(
    path.join(dataDir, 'urovo-product-expert', '_shared', 'specs', 'pda-pogopin.md'),
    '# PDA POGOPIN Definitions\n\n19 PDA models pinout voltage definitions.\n',
  );
  await fs.writeFile(path.join(root, '.env'), 'API_KEY=SUPER_SECRET_ENV_VALUE\n');
  await fs.writeFile(path.join(dataDir, 'sessions', 'other-user.jsonl'), '{"type":"session","id":"priv-12345678","secret":"PRIVATE_CHAT_SECRET"}\n');

  const mainText =
    '# Skill Memories\n\n' +
    renderMemoryEntry({
      id: 'mem_dt630_nfc',
      kind: 'correction',
      email: 'patrick@urovo.com',
      created: '2026-09-04T10:00:00+08:00',
      updated: '2026-09-04T10:00:00+08:00',
      content: 'DT630 自 2026-03-18 起取消正面 NFC，仅保留背面 NFC。',
    }) +
    renderMemoryEntry({
      id: 'mem_generic_ce',
      kind: 'fact',
      email: 'patrick@urovo.com',
      created: '2026-09-10T10:00:00+08:00',
      updated: '2026-09-10T10:00:00+08:00',
      content: '### CE认证概念\nCE 认证包括 RED 安规 EN 62368 与 EMC 测试，是欧盟通用准入常识。',
    }) +
    renderMemoryEntry({
      id: 'mem_i9600_a',
      kind: 'fact',
      email: 'patrick@urovo.com',
      created: '2026-09-12T10:00:00+08:00',
      updated: '2026-10-16T10:00:00+08:00',
      content: 'i9600 非金融版内部型号为 SQ69BXP，i9600 Mini 金融版内部型号为 SQ69DM，U2S 没有 GPS 定位功能。',
    }) +
    renderMemoryEntry({
      id: 'mem_i9600_b',
      kind: 'fact',
      email: 'patrick@urovo.com',
      created: '2026-09-15T10:00:00+08:00',
      updated: '2026-10-16T10:00:00+08:00',
      content: '补充：i9600 Mini 的内部型号是 SQ69DM（此前参见其他条目）。',
    }) +
    renderMemoryEntry({
      id: 'mem_big_table',
      kind: 'fact',
      email: 'patrick@urovo.com',
      created: '2026-12-02T10:00:00+08:00',
      updated: '2026-12-02T10:00:00+08:00',
      content:
        '### 扫描头写号对照总表\n\n| 型号 | 编码 | 说明 |\n|---|---|---|\n' +
        Array.from({ length: 65 }, (_, i) => `| SE2030-${i} | CODE_${i} | 扫描头写号配置参数说明行 ${i} |`).join('\n'),
    });

  const extraText =
    '# Skill Memories\n\n' +
    renderMemoryEntry({
      id: 'mem_extra_utms',
      kind: 'fact',
      email: 'unknown@email.com',
      created: '2026-11-18T10:00:00+08:00',
      updated: '2026-11-18T10:00:00+08:00',
      content: 'UTMS 日志路径为 /sdcard/UTMS/log。',
    });

  await fs.writeFile(path.join(dataDir, 'memory', 'urovo-product-expert', 'MEMORY.md'), mainText);
  await fs.writeFile(path.join(dataDir, 'memory', 'urovo-product-expert', 'MEMORY_EXTRA.md'), extraText);

  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, dataDir };
}

test('legacy import, compact compilation, verifier gate, and export mirror work seamlessly', async t => {
  const { dataDir } = await createWorkspaceFixture(t);
  const store = new MemoryStore(dataDir);
  assert.equal(await store.hasPersistedStore(), false);

  const state = await store.loadState();
  assert.equal(state.initialOptimizationConfirmed, false);
  assert.equal(state.entries.length, 6);
  assert.equal(state.entries.find(e => e.id === 'mem_dt630_nfc')?.kind, 'errata');

  const compiled = compileMemoryForPrompt(state, DEFAULT_MEMORY_POLICY);
  assert.ok(compiled.text.includes('# Enterprise Memory'));
  assert.ok(!compiled.text.includes('Created-By-Email'), 'AI prompt view must strip metadata bloat');

  // Programmatic Verifier Gate blocks dropping SQ codes or negation polarity
  const sourceEntry = state.entries.find(e => e.id === 'mem_i9600_a');
  const badDropSq = verifyClusterPreservation([sourceEntry], [
    { ...sourceEntry, text: 'i9600 Mini 内部型号为 SQ69DM，U2S 没有 GPS。' }, // dropped SQ69BXP!
  ]);
  assert.equal(badDropSq.ok, false);
  assert.match(badDropSq.reason, /SQ69BXP/);

  const badDropNegation = verifyClusterPreservation([sourceEntry], [
    { ...sourceEntry, text: 'i9600 非金 SQ69BXP，Mini SQ69DM，U2S 定位说明。' }, // dropped 没有/无 negation!
  ]);
  assert.equal(badDropNegation.ok, false);
  assert.match(badDropNegation.reason, /negation/i);

  // Mutation initializes store.json and syncs valid Markdown mirror for KnowledgeSnapshots
  await store.rememberFact({
    kind: 'fact',
    text: 'RT40S 低温加热版标配 5200mAh 耐寒电池',
    scope: ['RT40S', 'SQ47S'],
    actor: 'admin',
    trust: 'T1',
  });
  assert.equal(await store.hasPersistedStore(), true);
  const snap = await new KnowledgeSnapshots(dataDir).get();
  assert.ok(snap.manifest.files.some(f => f.path === 'memory/urovo-product-expert/MEMORY.md'));
});

test('daytime agent enforces session read evidence, chronological errata guard, T3 isolation, hit tracking, and read-guard security', async t => {
  const { root, dataDir } = await createWorkspaceFixture(t);
  let step = 0;
  const toolResults = new Map();

  const llmServer = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    for (const msg of body.messages) {
      if (msg.role === 'tool') {
        toolResults.set(msg.tool_call_id, typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content));
      }
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const sendCalls = calls => {
      res.write(`data: ${JSON.stringify({ id: '1', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: calls.map((c, idx) => ({ index: idx, id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: '1', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    };
    const sendText = text => {
      res.write(`data: ${JSON.stringify({ id: '1', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: '1', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    };

    const currentStep = step++;
    if (currentStep === 0) {
      // 1) Security check: try reading .env and private sessions (must be blocked even with fileTools disabled!)
      // 2) Evidence guard: try reconciling mem_dt630_nfc BEFORE reading dt630-spec-20261120.md (must fail!)
      return sendCalls([
        { id: 'sec_env', name: 'read', args: { path: path.join(root, '.env') } },
        { id: 'sec_sess', name: 'read', args: { path: path.join(dataDir, 'sessions', 'other-user.jsonl') } },
        { id: 'unverified_rec', name: 'memory', args: { action: 'reconcile_fact', id: 'mem_dt630_nfc', content: 'fake', evidence_path: 'urovo-product-expert/DT630/specs/dt630-spec-20261120.md', evidence_date: '2026-11-20', reason: 'not read yet' } },
      ]);
    }
    if (currentStep === 1) {
      // Now legitimately read both knowledge files and archive a reference doc (T3)
      return sendCalls([
        { id: 'read_dt630', name: 'read', args: { path: path.join(dataDir, 'urovo-product-expert/DT630/specs/dt630-spec-20261120.md') } },
        { id: 'read_pogo', name: 'read', args: { path: path.join(dataDir, 'urovo-product-expert/_shared/specs/pda-pogopin.md') } },
        { id: 'arch_doc', name: 'memory', args: { action: 'archive_document', slug: 'rfid-test-matrix', title: 'RFID Test Matrix', scope: ['DT50P'], content: 'DT50P RFID 实测矩阵', markdown_body: '# RFID Matrix\n\n| Tag | Range |\n|---|---|\n| E710 | 20m |\n' } },
      ]);
    }
    if (currentStep === 2) {
      // Now test:
      // a) Chronological guard: older 2025-11-26 date rejected against 2026-09-04 errata!
      // b) T3 archive guard: reading T3 archive and trying to override mem_dt630_nfc rejected!
      // c) Valid newer T2 doc (2026-11-20) reconcile_fact succeeds!
      // d) Valid upsert_index on pda-pogopin.md succeeds!
      return sendCalls([
        { id: 'read_t3', name: 'read', args: { path: path.join(dataDir, 'urovo-product-expert/_shared/memory-archives/rfid-test-matrix.md') } },
        { id: 'stale_rec', name: 'memory', args: { action: 'reconcile_fact', id: 'mem_dt630_nfc', content: 'old manual override', evidence_path: 'urovo-product-expert/DT630/specs/dt630-spec-20261120.md', evidence_date: '2025-11-26', reason: 'older doc' } },
        { id: 't3_rec', name: 'memory', args: { action: 'reconcile_fact', id: 'mem_dt630_nfc', content: 't3 override', evidence_path: 'urovo-product-expert/_shared/memory-archives/rfid-test-matrix.md', evidence_date: '2026-12-02', reason: 'from archive' } },
        { id: 'good_rec', name: 'memory', args: { action: 'reconcile_fact', id: 'mem_dt630_nfc', content: 'DT630 R2硬件已恢复正反双面NFC(2026-11-20新版规格书确认)', evidence_path: 'urovo-product-expert/DT630/specs/dt630-spec-20261120.md', evidence_date: '2026-11-20', reason: 'R2 hardware spec update' } },
        { id: 'good_idx', name: 'memory', args: { action: 'upsert_index', scope: ['PDA', 'POGOPIN'], content: '19款PDA触点电压定义', target_path: 'urovo-product-expert/_shared/specs/pda-pogopin.md' } },
      ]);
    }
    if (currentStep === 3) {
      return sendText('Done turn 1');
    }
    if (currentStep === 4) {
      // Turn 2: read pda-pogopin.md to trigger automatic background hit counter!
      return sendCalls([
        { id: 'hit_pogo', name: 'read', args: { path: path.join(dataDir, 'urovo-product-expert/_shared/specs/pda-pogopin.md') } },
      ]);
    }
    return sendText('Done turn 2');
  });

  llmServer.listen(0, '127.0.0.1');
  await once(llmServer, 'listening');
  t.after(() => { llmServer.closeAllConnections(); return new Promise(r => llmServer.close(r)); });

  const runtime = await createAgentRuntime({
    cwd: root,
    dataDir,
    resourcesDir: path.resolve('resources'),
    fileTools: { enabled: false },
    model: { apiKey: 'test-key', baseUrl: `http://127.0.0.1:${llmServer.address().port}/v1`, modelId: 'fixture' },
  });
  t.after(() => runtime.dispose());

  const session = await runtime.createSession();
  t.after(() => session.dispose());

  await session.prompt('Check DT630 NFC and POGOPIN');
  const byId = Object.fromEntries(toolResults.entries());
  assert.ok(!byId.sec_env.includes('SUPER_SECRET_ENV_VALUE'), '.env must be blocked by read-guard');
  assert.ok(!byId.sec_sess.includes('PRIVATE_CHAT_SECRET'), 'private sessions must be blocked by read-guard');
  assert.match(byId.unverified_rec, /Read .* during this turn/i);
  assert.match(byId.stale_rec, /Chronological guard blocked/i);
  assert.match(byId.t3_rec, /trust tier T3/i);
  assert.match(byId.good_rec, /"action":"reconcile_fact"/);
  assert.match(byId.good_idx, /"action":"upsert_index"/);

  // Turn 2 triggers read hit tracking on pda-pogopin.md
  await session.prompt('Read pogopin again');
  await new Promise(r => setTimeout(r, 450)); // allow 300ms debounced hit flush

  const store = new MemoryStore(dataDir);
  const state = await store.loadState();
  const dt630 = state.entries.find(e => e.id === 'mem_dt630_nfc');
  assert.match(dt630.text, /R2硬件已恢复正反双面NFC/);
  assert.equal(dt630.asOf, '2026-11-20');

  const pogoIdx = state.entries.find(e => e.kind === 'index' && e.refs[0]?.path === 'urovo-product-expert/_shared/specs/pda-pogopin.md');
  assert.ok(pogoIdx);
  assert.ok(pogoIdx.meta.hits >= 2, `expected hits >= 2 after subsequent read, got ${pogoIdx.meta.hits}`);
});

test('bootstrap preview, confirm, dirty-only nightly skip, verifier protection, circuit breaker, and /memory observatory APIs', async t => {
  const { root, dataDir } = await createWorkspaceFixture(t);

  // Create a synthetic winding session log (>=4 search/read calls ending on ums-expert/references/ums_faq.md)
  await fs.writeFile(path.join(dataDir, 'ums-expert', 'references', 'ums_faq.md'), '# UMS Task Mechanism FAQ\nDetails.\n');
  const windingLines = [
    { type: 'session', id: 'sess-winding-1234' },
    { type: 'message', message: { role: 'user', content: 'UMS 配置式任务和 Task 式任务区别在哪？' } },
    {
      type: 'message',
      message: {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'c1', name: 'ls', arguments: { path: path.join(dataDir, 'ums-expert') } },
          { type: 'toolCall', id: 'c2', name: 'find', arguments: { pattern: '*.md', path: path.join(dataDir, 'ums-expert') } },
          { type: 'toolCall', id: 'c3', name: 'grep', arguments: { pattern: 'Task', path: path.join(dataDir, 'ums-expert') } },
          { type: 'toolCall', id: 'c4', name: 'read', arguments: { path: path.join(dataDir, 'ums-expert/references/ums_faq.md') } },
        ],
      },
    },
  ];
  await fs.writeFile(path.join(dataDir, 'sessions', 'winding.jsonl'), windingLines.map(l => JSON.stringify(l)).join('\n') + '\n');

  let optimizerCalls = 0;
  let triggerMassDelete = false;

  const mockOptimizerModel = async (_sys, payload) => {
    optimizerCalls++;
    if (payload.candidates) {
      return {
        parsed: {
          indexes: payload.candidates.map(c => ({
            targetPath: c.targetPath,
            scope: ['UMS', 'Task'],
            clue: 'UMS配置式与Task式任务差异解答',
          })),
        },
        inputTokens: 100,
        outputTokens: 50,
      };
    }
    if (payload.entries) {
      if (triggerMassDelete) {
        return {
          parsed: {
            decisions: payload.entries.map(e => ({
              type: 'delete_generic',
              sourceIds: [e.id],
              reason: 'Simulated runaway mass deletion',
            })),
          },
          inputTokens: 80,
          outputTokens: 40,
        };
      }
      const decisions = [];
      const i9600Group = payload.entries.filter(e => e.id.startsWith('mem_i9600_'));
      if (i9600Group.length) {
        // Deliberately test Verifier Gate if we omit SQ69BXP? Let's keep SQ69BXP & negation valid here so merge succeeds!
        decisions.push({
          type: 'keep_or_merge',
          sourceIds: i9600Group.map(e => e.id),
          reason: '合并重复的 i9600 / Mini 内部代号条目',
          merged: {
            kind: 'fact',
            domain: 'product',
            scope: ['i9600', 'SQ69BXP', 'SQ69DM', 'U2S'],
            asOf: '2026-10-16',
            text: 'i9600非金=SQ69BXP；i9600 Mini金融=SQ69DM；U2S无GPS定位',
          },
        });
      }
      for (const e of payload.entries) {
        if (i9600Group.some(g => g.id === e.id)) continue;
        if (e.id === 'mem_generic_ce') {
          decisions.push({ type: 'delete_generic', sourceIds: [e.id], reason: 'CE/RED 通用常识' });
        } else {
          // Deliberately return minimal DeepSeek-style merged object (omitting kind/domain/asOf + extra field)
          decisions.push({
            type: 'keep_or_merge',
            sourceIds: [e.id],
            rationale: '编译为紧凑电报体',
            extraNote: 'realistic extra field must not break schema validation',
            merged: {
              text: e.text.slice(0, 200),
            },
          });
        }
      }
      return { parsed: { decisions }, inputTokens: 200, outputTokens: 120 };
    }
    return { parsed: { outcome: 'keep', reason: 'unchanged' }, inputTokens: 20, outputTokens: 10 };
  };

  const app = await createWebServer({
    cwd: root,
    dataDir,
    resourcesDir: path.resolve('resources'),
    admin: { account: 'admin', password: 'secret-password' },
    bridgeToken: 'bridge-secret-token-01234567890123456789',
    mcp: { enabled: true, apiKey: 'mcp-secret-token-0123456789' },
    fileTools: { enabled: false },
    model: { apiKey: 'k', baseUrl: 'http://127.0.0.1:9/v1', modelId: 'deepseek-flash' },
    memoryOptimizer: { callModel: mockOptimizerModel },
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => app.close());

  const base = `http://127.0.0.1:${app.server.address().port}`;
  // Unauthenticated /memory redirects to /login; machine tokens rejected on /api/memory/*
  assert.equal((await fetch(`${base}/memory`, { redirect: 'manual' })).status, 302);
  assert.equal((await fetch(`${base}/api/memory/overview`, { headers: { Authorization: 'Bearer mcp-secret-token-0123456789' } })).status, 401);

  const boot = await (await fetch(`${base}/api/auth/status`)).json();
  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Local-Token': boot.token },
    body: JSON.stringify({ account: 'admin', password: 'secret-password' }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];

  const api = async (route, method = 'GET', body) => {
    const res = await fetch(`${base}${route}`, {
      method,
      headers: {
        Cookie: cookie,
        'X-Local-Token': boot.token,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };

  assert.equal((await fetch(`${base}/memory`, { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await fetch(`${base}/memory.js`, { headers: { Cookie: cookie } })).status, 200);

  let overview = (await api('/api/memory/overview')).data;
  assert.equal(overview.state.initialOptimizationConfirmed, false);
  assert.equal(overview.schedule.nextScheduledAt, null, 'nightly 00:00 must wait until initial confirmation');

  // Start Initial Bootstrap Preview
  const started = (await api('/api/memory/optimize/runs', 'POST', { mode: 'bootstrap' })).data.run;
  let previewRun;
  for (let i = 0; i < 100; i++) {
    previewRun = (await api(`/api/memory/optimize/runs/${started.id}`)).data.run;
    if (previewRun.status !== 'running') break;
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(previewRun.status, 'ready_to_confirm');
  assert.equal(previewRun.metrics.deletedGenericCount, 1); // mem_generic_ce removed
  assert.equal(previewRun.metrics.mergedClusterCount, 1); // mem_i9600_a + mem_i9600_b merged
  assert.equal(previewRun.metrics.overflowArchivedCount, 1); // mem_big_table -> _shared/memory-archives/
  assert.equal(previewRun.metrics.addedIndexCount, 1); // winding.jsonl trajectory index!

  // Confirm Initial Optimization -> commits archives, shrinks prompt, activates Nightly 00:00!
  const confirmed = await api(`/api/memory/optimize/runs/${started.id}/confirm`, 'POST', {});
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.data.run.status, 'committed');

  overview = (await api('/api/memory/overview')).data;
  assert.equal(overview.state.initialOptimizationConfirmed, true);
  assert.ok(overview.schedule.nextScheduledAt, 'nightly 00:00 schedule must now be active');
  assert.equal(overview.counts.archiveDocCount, 1);
  assert.ok(overview.prompt.bytes < previewRun.metrics.beforePromptBytes);

  // Dirty-Only Invariant: running nightly immediately when all entries are already compiled & clean makes 0 cluster LLM calls!
  const callsBeforeCleanNightly = optimizerCalls;
  const cleanNightly = (await api('/api/memory/optimize/runs', 'POST', { mode: 'nightly' })).data.run;
  let finishedClean;
  for (let i = 0; i < 50; i++) {
    finishedClean = (await api(`/api/memory/optimize/runs/${cleanNightly.id}`)).data.run;
    if (finishedClean.status !== 'running') break;
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(finishedClean.status, 'committed');
  assert.equal(optimizerCalls - callsBeforeCleanNightly, 0, 'clean compiled entries must never be re-washed');

  // Test Lock, Add, Ledger 1-Click Undo, and Circuit Breaker!
  const created = await api('/api/memory/entries', 'POST', {
    kind: 'errata',
    domain: 'product',
    scope: ['DT610'],
    asOf: '2026-12-02',
    text: 'DT610 标配无内置 ToF，需选配 3D 结构光背夹',
    locked: false,
  });
  assert.equal(created.status, 201);
  const newId = created.data.entry.id;

  const ledger = (await api('/api/memory/ledger')).data.ledger;
  assert.ok(ledger.length >= 2);
  const undoRes = await api(`/api/memory/ledger/${ledger[0].id}/undo`, 'POST', {});
  assert.equal(undoRes.status, 200);
  overview = (await api('/api/memory/overview')).data;
  assert.ok(!overview.entries.some(e => e.id === newId), '1-click Undo must revert newly created entry');

  // Add 10 dirty facts and simulate runaway mass deletion -> Circuit Breaker must pause without mutating live memory!
  for (let i = 0; i < 10; i++) {
    await api('/api/memory/entries', 'POST', {
      kind: 'fact',
      domain: 'product',
      scope: [`M${i}`],
      asOf: '2026-12-02',
      text: `专有机型 M${i} 私有硬件参数 ${i}`,
    });
  }
  const beforeBreakerOverview = (await api('/api/memory/overview')).data;
  triggerMassDelete = true;
  const breakerStart = (await api('/api/memory/optimize/runs', 'POST', { mode: 'nightly' })).data.run;
  let breakerRun;
  for (let i = 0; i < 100; i++) {
    breakerRun = (await api(`/api/memory/optimize/runs/${breakerStart.id}`)).data.run;
    if (breakerRun.status !== 'running') break;
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(breakerRun.status, 'circuit_breaker_paused');
  const afterBreakerOverview = (await api('/api/memory/overview')).data;
  assert.equal(afterBreakerOverview.state.revision, beforeBreakerOverview.state.revision, 'Circuit breaker must protect live memory from runaway deletion');
});

test('1 GiB archive cap, patch_archive/retire_archive/distill_fact boundaries, and bidirectional hot-promotion <-> cold-demotion breathing', async t => {
  const { root, dataDir } = await createWorkspaceFixture(t);
  assert.equal(DEFAULT_MEMORY_POLICY.maxArchiveTotalBytes, 1024 * 1024 * 1024, 'Default archive cap must be 1 GiB');

  // 1) Archive storage cap enforcement + safe patch_archive & retire_archive
  const archives = new MemoryArchiveStore(dataDir);
  await assert.rejects(
    () =>
      archives.write({
        slug: 'over-cap-test',
        title: 'Over Cap',
        scope: ['DT630'],
        markdown: 'x'.repeat(2048),
        origin: 'test',
        maxTotalBytes: 512,
      }),
    /Archive storage limit/,
  );

  // Daytime agent flow for archive_document -> patch_archive (append & replace) -> distill_fact -> retire_archive
  let step = 0;
  const toolResults = new Map();
  const llmServer = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    for (const msg of body.messages) {
      if (msg.role === 'tool') {
        toolResults.set(msg.tool_call_id, typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content));
      }
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const sendCalls = calls => {
      res.write(`data: ${JSON.stringify({ id: '1', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: calls.map((c, idx) => ({ index: idx, id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: '1', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    };
    const sendText = text => {
      res.write(`data: ${JSON.stringify({ id: '1', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: '1', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    };

    const s = step++;
    if (s === 0) {
      return sendCalls([
        { id: 'create_arch', name: 'memory', args: { action: 'archive_document', slug: 'battery-matrix', title: 'Battery Matrix', scope: ['RT40S'], content: 'RT40S电池矩阵', markdown_body: '| Model | Capacity |\n|---|---|\n| RT40S | 5200mAh |' } },
        { id: 'read_pogo', name: 'read', args: { path: path.join(dataDir, 'urovo-product-expert/_shared/specs/pda-pogopin.md') } },
      ]);
    }
    if (s === 1) {
      // Try replace BEFORE reading battery-matrix.md (must block!), append (allowed!), and distill_fact from read T2 doc
      return sendCalls([
        { id: 'unverified_rep', name: 'memory', args: { action: 'patch_archive', slug: 'battery-matrix', patch_mode: 'replace', old_text: '5200mAh', new_text: '5400mAh' } },
        { id: 'append_arch', name: 'memory', args: { action: 'patch_archive', slug: 'battery-matrix', patch_mode: 'append', markdown_body: '| DT50P | 9000mAh |' } },
        { id: 'distill_pogo', name: 'memory', args: { action: 'distill_fact', scope: ['PDA', 'POGOPIN'], content: '19款PDA尾插POGOPIN标准供电均为5V/2A', evidence_path: 'urovo-product-expert/_shared/specs/pda-pogopin.md' } },
        { id: 'read_arch', name: 'read', args: { path: path.join(dataDir, 'urovo-product-expert/_shared/memory-archives/battery-matrix.md') } },
      ]);
    }
    if (s === 2) {
      // Now battery-matrix.md was read: replace succeeds, stripping T3 notice is blocked!
      return sendCalls([
        { id: 'strip_t3', name: 'memory', args: { action: 'patch_archive', slug: 'battery-matrix', patch_mode: 'replace', old_text: 'Archive Notice (Trust Tier T3)', new_text: 'T1' } },
        { id: 'good_rep', name: 'memory', args: { action: 'patch_archive', slug: 'battery-matrix', patch_mode: 'replace', old_text: '| RT40S | 5200mAh |', new_text: '| RT40S | 5200mAh (-30C) |' } },
      ]);
    }
    if (s === 3) {
      // Retire the archive -> moves to trash and archives its index!
      return sendCalls([
        { id: 'retire_arch', name: 'memory', args: { action: 'retire_archive', slug: 'battery-matrix', reason: 'Superseded by official battery hub' } },
      ]);
    }
    return sendText('All done');
  });

  llmServer.listen(0, '127.0.0.1');
  await once(llmServer, 'listening');
  t.after(() => { llmServer.closeAllConnections(); return new Promise(r => llmServer.close(r)); });

  const runtime = await createAgentRuntime({
    cwd: root,
    dataDir,
    resourcesDir: path.resolve('resources'),
    fileTools: { enabled: false },
    model: { apiKey: 'k', baseUrl: `http://127.0.0.1:${llmServer.address().port}/v1`, modelId: 'fixture' },
  });
  t.after(() => runtime.dispose());
  const session = await runtime.createSession();
  t.after(() => session.dispose());

  await session.prompt('Manage battery archive and distill pogopin');
  const byId = Object.fromEntries(toolResults.entries());
  assert.match(byId.unverified_rep, /Read .* before running replace/i);
  assert.match(byId.append_arch, /"action":"patch_archive"/);
  assert.match(byId.distill_pogo, /"trust":"T2"/);
  assert.match(byId.strip_t3, /protected Trust Tier T3/i);
  assert.match(byId.good_rep, /"action":"patch_archive"/);
  assert.match(byId.retire_arch, /"action":"retire_archive"/);
  assert.equal((await archives.list()).length, 0, 'Retired archive must be moved to trash');

  // 2) Bidirectional Breathing: Hot-Index Promotion (L2 -> L1) & Cold-Fact Demotion (L1 -> L2 + [IDX])
  let fakeNow = Date.parse('2026-12-03T00:01:00+08:00');
  const store = new MemoryStore(dataDir);

  // Confirm initial store state and add:
  // - One hot index (6 hits today -> >= default 5 threshold!)
  // - One verbose fact (>350 chars) that will go untouched for 50 days
  // - One errata that must NEVER be demoted even after 50 days
  const upIdx = await store.upsertIndex({
    scope: ['PDA', 'POGOPIN'],
    clue: '19款PDA触点电压定义总表',
    ref: { type: 'file', path: 'urovo-product-expert/_shared/specs/pda-pogopin.md', docDate: '2026-12-01' },
    actor: 'admin',
  });
  for (let i = 0; i < 5; i++) {
    await store.flushHits([upIdx.entry.id]);
  }
  const verboseFact = await store.rememberFact({
    kind: 'fact',
    scope: ['K319'],
    text: 'K319便携蓝牙打印机详细指令集与字库兼容矩阵：' + '支持CPCL与ESC/POS双指令集及GB18030大字库配置细节；'.repeat(18),
    actor: 'admin',
    trust: 'T1',
  });
  const criticalErrata = await store.rememberFact({
    kind: 'errata',
    scope: ['CT58S'],
    text: 'CT58S 标准版不含高频 RFID，仅支持 NFC',
    actor: 'admin',
    trust: 'T1',
  });

  // Mark store confirmed & clean so nightly only runs breathing stages
  const loaded = await store.loadState();
  await store.applyOptimizerResult({
    baseRevision: loaded.revision,
    entries: loaded.entries.map(e => ({ ...e, compiled: true, dirtyReason: null })),
    mode: 'bootstrap',
    summary: 'Seed clean baseline',
  });

  const optimizer = new MemoryOptimizerService({
    dataDir,
    now: () => fakeNow,
    callModel: async (_sys, payload) => {
      if (payload.index) {
        return {
          parsed: {
            shouldPromote: true,
            scope: ['PDA', 'POGOPIN'],
            text: '19款PDA底托POGOPIN统一5V供电；DT50P带额外UART串口触点',
            reason: '近7天高频查询6次，提炼核心供电结论常驻L1',
          },
          inputTokens: 90,
          outputTokens: 45,
        };
      }
      return { parsed: { decisions: [] }, inputTokens: 10, outputTokens: 10 };
    },
  });
  await optimizer.init();
  t.after(() => optimizer.close());

  // Run Nightly #1 (Day 0): Hot index (6 hits >= 5) promotes core summary into L1 working memory!
  const runHot = await optimizer.startRun('nightly');
  for (let i = 0; i < 50 && (await optimizer.getRun(runHot.id)).status === 'running'; i++) {
    await new Promise(r => setTimeout(r, 20));
  }
  const doneHot = await optimizer.getRun(runHot.id);
  assert.equal(doneHot.status, 'committed');
  assert.equal(doneHot.metrics.promotedHotCount, 1);

  let afterHotState = await store.loadState();
  const promoted = afterHotState.entries.find(e => e.status === 'active' && e.promotedFromIndex === upIdx.entry.id);
  assert.ok(promoted, 'Hot index must crystallize a resident L1 fact');
  assert.match(promoted.text, /5V供电/);

  // Advance clock by +50 days with ZERO new hits -> Nightly #2 gracefully demotes cooled promoted fact & verbose K319 fact, while keeping CT58S errata!
  fakeNow += 50 * 86_400_000;
  // Keep pogo index alive so we isolate fact demotion
  await store.savePolicy({ ...DEFAULT_MEMORY_POLICY, coldIndexDays: 120, coldFactDemoteDays: 45 });

  const runCold = await optimizer.startRun('nightly');
  for (let i = 0; i < 50 && (await optimizer.getRun(runCold.id)).status === 'running'; i++) {
    await new Promise(r => setTimeout(r, 20));
  }
  const doneCold = await optimizer.getRun(runCold.id);
  assert.equal(doneCold.status, 'committed');
  assert.ok(doneCold.metrics.demotedColdCount >= 2, `expected >= 2 cooled facts demoted, got ${doneCold.metrics.demotedColdCount}`);

  const afterColdState = await store.loadState();
  assert.equal(afterColdState.entries.find(e => e.id === promoted.id)?.status, 'archived', 'Cooled promoted fact must return to index-only');
  assert.equal(afterColdState.entries.find(e => e.id === verboseFact.entry.id)?.status, 'archived', 'Untouched verbose fact must settle into archive');
  assert.ok(
    afterColdState.entries.some(e => e.status === 'active' && e.kind === 'index' && e.scope.includes('K319')),
    'Settled verbose fact must leave a macro [IDX] compass behind',
  );
  assert.equal(
    afterColdState.entries.find(e => e.id === criticalErrata.entry.id)?.status,
    'active',
    'Critical errata must NEVER be auto-demoted due to inactivity',
  );
});

test('Operational safeguards: narrow markDirtyForPaths, strict candidate quarantine, and stale preview superseding', async t => {
  const { dataDir } = await createWorkspaceFixture(t);
  const store = new MemoryStore(dataDir);
  const docRel = 'urovo-product-expert/products/dt50/spec.md';
  await fs.mkdir(path.join(dataDir, path.dirname(docRel)), { recursive: true });
  await fs.writeFile(path.join(dataDir, docRel), '# DT50 Spec\n\nBattery 4300mAh\n', 'utf8');

  const refFact = await store.rememberFact({
    kind: 'fact',
    domain: 'product',
    scope: ['DT50'],
    text: 'DT50 低温电池选配 4000mAh',
    refs: [{ type: 'file', path: docRel }],
    actor: 'admin:web',
    trust: 'T1',
  });
  const unrefFact = await store.rememberFact({
    kind: 'fact',
    domain: 'product',
    scope: ['DT50'],
    text: 'DT50 内部主板代号 SQ53',
    actor: 'admin:web',
    trust: 'T1',
  });
  const idx = await store.upsertIndex({
    scope: ['DT50'],
    clue: 'DT50 官方规格书',
    ref: { type: 'file', path: docRel, docDate: '2026-12-01' },
    trust: 'T2',
    actor: 'admin:web',
  });
  const untrustedCandidate = await store.rememberFact({
    kind: 'fact',
    domain: 'product',
    scope: ['DT50'],
    text: '未经管理员审核的企业微信外部候选记忆',
    actor: 'wecom:untrusted_user',
    trust: 'T3',
    status: 'candidate',
  });

  // Clear initial dirtyReason on refFact/unrefFact so markDirtyForPaths starts from clean entries
  const seeded = await store.loadState();
  await store.applyOptimizerResult({
    baseRevision: seeded.revision,
    entries: seeded.entries.map(e => (e.status === 'active' ? { ...e, compiled: true, dirtyReason: null } : e)),
    mode: 'nightly',
    summary: 'Seed clean baseline before sync',
  });

  // 1. markDirtyForPaths must ONLY mark active non-index entries with matching refs
  await store.markDirtyForPaths([docRel]);
  const dirtyState = await store.loadState();
  assert.equal(dirtyState.entries.find(e => e.id === refFact.entry.id)?.dirtyReason, 'sync_publication');
  assert.equal(dirtyState.entries.find(e => e.id === unrefFact.entry.id)?.dirtyReason ?? null, null);
  assert.equal(dirtyState.entries.find(e => e.id === idx.entry.id)?.dirtyReason ?? null, null);

  const optimizer = new MemoryOptimizerService({
    dataDir,
    callModel: async (_sys, payload) => {
      if (payload.entries) {
        return {
          parsed: {
            decisions: payload.entries.map(e => ({
              type: 'keep_or_merge',
              sourceIds: [e.id],
              reason: '压紧为电报体',
              merged: { kind: e.kind, domain: e.domain, scope: e.scope, asOf: e.asOf, text: e.text },
            })),
          },
          inputTokens: 40,
          outputTokens: 30,
        };
      }
      return { parsed: { outcome: 'keep', reason: '补充信息保留' }, inputTokens: 20, outputTokens: 15 };
    },
  });
  await optimizer.init();
  t.after(() => optimizer.close());

  // 2. Generate two bootstrap previews back-to-back -> older preview is automatically superseded
  const preview1 = await optimizer.startRun('bootstrap');
  for (let i = 0; i < 50 && (await optimizer.getRun(preview1.id)).status === 'running'; i++) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal((await optimizer.getRun(preview1.id)).status, 'ready_to_confirm');

  const preview2 = await optimizer.startRun('bootstrap');
  for (let i = 0; i < 50 && (await optimizer.getRun(preview2.id)).status === 'running'; i++) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal((await optimizer.getRun(preview2.id)).status, 'ready_to_confirm');
  assert.equal((await optimizer.getRun(preview1.id)).status, 'cancelled', 'Older preview must be auto-cancelled');

  await optimizer.confirmRun(preview2.id);

  // 3. Run silent nightly optimization -> untrusted candidate MUST remain quarantined as `candidate`
  const nightly = await optimizer.startRun('nightly');
  for (let i = 0; i < 50 && (await optimizer.getRun(nightly.id)).status === 'running'; i++) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal((await optimizer.getRun(nightly.id)).status, 'committed');

  const finalState = await store.loadState();
  assert.equal(
    finalState.entries.find(e => e.id === untrustedCandidate.entry.id)?.status,
    'candidate',
    'Untrusted candidate must remain quarantined until manual admin approval',
  );
});
