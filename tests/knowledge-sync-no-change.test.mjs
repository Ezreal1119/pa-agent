import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildPlan } from '../dist/knowledge-sync/validation.js';
import { SyncService } from '../dist/knowledge-sync/service.js';
import { catalog, hash, emptyUsage } from '../dist/knowledge-sync/core.js';
import { formatSyncSummary } from '../dist/sync-notifications/service.js';

const source = 'RFG91/accessories/guide_202611041234/guide.md';
const text = '# Accessories\nCable: USB Type-C.\n';
const feedback = '重复资料，不替换现有附件指南，保留当前版本。';
const base = new Map([[source, text], ['product-knowledge-vault/products/RFG91.md', `# RFG91\n${source}`]]);
const decision = (overrides = {}) => ({ action: 'no_change', existingSource: source,
  noChangeEvidence: { existingHash: hash(text), administratorInstruction: feedback },
  reason: '已比较全文；管理员要求保留现有指南。', summary: '附件指南无需更新，保留当前版本。',
  products: ['RFG91'], slot: 'accessories', oldPaths: [], reviewedPaths: [source],
  versionEvidence: 'No business differences', authorizedException: false, ...overrides });

test('no-change requires current administrator evidence, a current source, and zero changes', () => {
  assert.equal(buildPlan(base, new Map(), decision(), text, feedback).changes.length, 0);
  for (const [d, staged, answer, deletion, association, wecom] of [
    [decision(), new Map(), ''],
    [decision(), new Map(), '请更新'],
    [decision({ noChangeEvidence: { existingHash: '0'.repeat(64), administratorInstruction: feedback } }), new Map(), feedback],
    [decision({ existingSource: 'product-knowledge-vault/products/RFG91.md' }), new Map(), feedback],
    [decision({ existingSource: 'RFG91/accessories/missing/source.md' }), new Map(), feedback],
    [decision(), new Map([['product-knowledge-vault/products/RFG91.md', 'changed']]), feedback],
    [decision({ oldPaths: [source] }), new Map(), feedback],
    [decision({ newPath: 'RFG91/accessories/new/source.md' }), new Map(), feedback],
    [decision({ authorizedException: true }), new Map(), feedback],
    [decision(), new Map(), feedback, true],
    [decision(), new Map(), feedback, false, { path: source }],
    [decision(), new Map(), feedback, false, undefined, {}],
  ]) assert.throws(() => buildPlan(base, staged, d, text, answer, deletion, association, wecom));
});

test('automatic no-change checks exact contents before treating an input as a duplicate', () => {
  const duplicate = decision({ noChangeEvidence: { existingHash: hash(text), basis: 'identical' } });
  assert.equal(buildPlan(base, new Map(), duplicate, text.replaceAll('\n', '\r\n'), '').changes.length, 0);
  assert.throws(() => buildPlan(base, new Map(), duplicate, text.replace('Type-C', 'Type-A'), ''), /Markdown differ/);
  assert.throws(() => buildPlan(base, new Map(), { ...duplicate, noChangeEvidence: { ...duplicate.noChangeEvidence, basis: 'retain_current' }, versionEvidence: '' }, text, ''), /documented comparison/);
  const equivalent = { ...duplicate, noChangeEvidence: { ...duplicate.noChangeEvidence, basis: 'equivalent' } };
  const formatted = '# Cable accessories\n- Cable: USB Type-C.\n';
  assert.equal(buildPlan(base, new Map(), equivalent, formatted, '').changes.length, 0);
  assert.throws(() => buildPlan(base, new Map(), {...equivalent, products: ['Different model']}, formatted, ''), /existing source covering each product/);
  assert.throws(() => buildPlan(base, new Map(), {...equivalent, slot: 'specs'}, formatted, ''), /same document slot/);
});

test('automatic duplicate and equivalent inputs are removed, including after restart, while conflicts stay closed and available', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-autonomous-comparison-'));
  const conflict = text.replace('Type-C', 'Type-A');
  const formatted = '# Cable accessories\n- Cable: USB Type-C.\n';
  const options = { dataDir: root, maxBytes: 1024 * 1024, timeoutMs: 30000,
    modelId: () => 'fixture', redact: error => error.message,
    converter: () => async file => {
      const bytes = await fs.readFile(file);
      return { markdown: bytes.toString(), sourceHash: hash(bytes), version: 8, coverage: [], visual: emptyUsage() };
    },
    planner: () => async input => ({ decision: decision({
      noChangeEvidence: { existingHash: hash(text), basis: input.markdown === text ? 'identical' : input.markdown === formatted ? 'equivalent' : 'retain_current' },
      versionEvidence: input.markdown === conflict ? 'Same edition; cable types differ.' : 'Same edition; each existing specification is unchanged.',
    }), staged: new Map() }),
  };
  let service = new SyncService(options);
  t.after(async () => { await service.close(); await fs.rm(root, { recursive: true, force: true }); });
  for (const [name, value] of base) {
    const file = path.join(service.root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, value);
  }
  await service.init();
  const duplicate = await service.upload('repeat.txt', (async function* () { yield Buffer.from(text); })());
  const equivalent = await service.upload('formatted.txt', (async function* () { yield Buffer.from(formatted); })());
  const differing = await service.upload('different.txt', (async function* () { yield Buffer.from(conflict); })());
  const job = await service.start([duplicate.id, equivalent.id, differing.id]);
  await service.waitFor(job.id);
  const completed = await service.get(job.id);
  const equivalentItem = completed.items.find(item => item.name === 'formatted.txt');
  assert.equal(equivalentItem.status, 'unchanged');
  assert.equal(equivalentItem.sourceDeleted, true);
  assert.deepEqual((await service.incoming()).map(item => item.name), ['different.txt']);
  await service.close();
  // The publication is durable, but the process stopped before it removed the original.
  equivalentItem.status = 'waiting_to_publish';
  equivalentItem.sourceDeleted = false;
  await fs.writeFile(path.join(service.inbox, 'formatted.txt'), formatted);
  await fs.writeFile(path.join(service.directory, 'jobs', job.id + '.json'), JSON.stringify(completed));
  service = new SyncService(options);
  await service.init();
  const report = await service.get(job.id);
  const compared = report.items.find(item => item.name === 'repeat.txt');
  const retained = report.items.find(item => item.name === 'different.txt');
  assert.equal(compared.status, 'unchanged');
  assert.ok(Date.parse(compared.verifiedAt));
  assert.equal(compared.sourceDeleted, true);
  assert.equal(report.items.find(item => item.name === 'formatted.txt').sourceDeleted, true);
  assert.equal(retained.status, 'unchanged');
  assert.equal(retained.cleanupError, undefined);
  assert.deepEqual((await service.incoming()).map(item => item.name), ['different.txt']);
  assert.ok(service.wasAttempted((await service.incoming())[0]));
  await assert.rejects(service.cleanup(job.id, retained.id), /kept for later comparison/);
  assert.deepEqual(await catalog(service.root), base);
});

test('semantic duplicate finishes without library changes and survives restart as unchanged', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-no-change-'));
  const options = { dataDir: root, maxBytes: 1024 * 1024, timeoutMs: 30000,
    modelId: () => 'fixture', redact: error => error.message,
    converter: () => async file => ({ markdown: '# Accessories\nUSB Type-C cable.\n',
      sourceHash: hash(await fs.readFile(file)), version: 5, coverage: ['Fixture'], visual: emptyUsage() }),
    planner: () => async input => ({ decision: input.feedback ? decision() : decision({ action: 'review', noChangeEvidence: undefined }), staged: new Map() }),
  };
  let service = new SyncService(options);
  t.after(async () => { await service.close(); await fs.rm(root, { recursive: true, force: true }); });
  for (const [name, value] of base) {
    const file = path.join(service.root, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, value);
  }
  await service.init();
  const before = await catalog(service.root);
  const uploaded = await service.upload('repeat.txt', (async function* () { yield Buffer.from('Different layout, same guide'); })());
  let job = await service.start([uploaded.id]); await service.waitFor(job.id); job = await service.get(job.id);
  assert.equal(job.items[0].status, 'needs_review');
  let prepared;
  const publish = service.publisher.publish.bind(service.publisher);
  service.publisher.publish = async (id, plan, signal) => {
    prepared = JSON.parse(await fs.readFile(path.join(service.directory, 'jobs', job.id + '.json'), 'utf8'));
    assert.equal(prepared.items[0].plan.decision.action, 'no_change', 'decision must be durable before committing');
    assert.equal(prepared.items[0].status, 'waiting_to_publish');
    return publish(id, plan, signal);
  };
  await service.resync(job.id, job.items[0].id, feedback); await service.waitFor(job.id); job = await service.get(job.id);
  assert.equal(job.items[0].status, 'unchanged', job.items[0].reason);
  assert.equal(job.items[0].sourceDeleted, true);
  assert.equal(job.items[0].plan.changes.length, 0);
  assert.deepEqual(await catalog(service.root), before);
  assert.equal((await service.incoming()).length, 0);
  await service.close();
  // Simulate a restart after transaction commit but before the final report save.
  await fs.writeFile(path.join(service.directory, 'jobs', job.id + '.json'), JSON.stringify(prepared));
  service = new SyncService(options); await service.init();
  job = await service.get(job.id);
  assert.equal(job.items[0].status, 'unchanged');
  assert.equal(job.items[0].stage, 'Completed · no changes');
  assert.match(job.items[0].cleanupError, /No-change completion recovered/);
  await service.cleanup(job.id, job.items[0].id);
  await assert.rejects(service.resync(job.id, job.items[0].id, feedback), /already committed/);
  assert.deepEqual(await catalog(service.root), before);
  const notice = formatSyncSummary({ origin: 'manual', status: 'completed', finished: new Date().toISOString(), total: 1,
    counts: { unchanged: 1 }, items: [{ name: 'repeat.txt', status: 'unchanged', summary: job.items[0].summary }] });
  assert.match(notice, /无需变更 1/); assert.match(notice, /已完成，无需变更/); assert.match(notice, /已入库 0/);
});

test('knowledge changing during a no-change plan preserves the input and blocks completion', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-no-change-stale-'));
  let service;
  const options = { dataDir: root, maxBytes: 1024 * 1024, timeoutMs: 30000, modelId: () => 'fixture', redact: e => e.message,
    converter: () => async file => ({ markdown: text, sourceHash: hash(await fs.readFile(file)), version: 5, coverage: [], visual: emptyUsage() }),
    planner: () => async input => {
      if (!input.feedback) return { decision: decision({ action: 'review', noChangeEvidence: undefined }), staged: new Map() };
      await fs.writeFile(path.join(service.root, source), text + 'New version');
      return { decision: decision(), staged: new Map() };
    },
  };
  service = new SyncService(options);
  t.after(async () => { await service.close(); await fs.rm(root, { recursive: true, force: true }); });
  const file = path.join(service.root, source); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text);
  await service.init();
  const uploaded = await service.upload('repeat.txt', (async function* () { yield Buffer.from(text); })());
  const job = await service.start([uploaded.id]); await service.waitFor(job.id);
  const initial = await service.get(job.id);
  await service.resync(job.id, initial.items[0].id, feedback); await service.waitFor(job.id);
  const item = (await service.get(job.id)).items[0];
  assert.equal(item.status, 'failed'); assert.match(item.reason, /Knowledge changed/);
  assert.equal((await service.incoming()).length, 1);
});
