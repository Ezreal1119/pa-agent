import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { FIELDS, databasePath, inStore } from "../dist/ucrm/store.js";
import { UcrmClient } from "../dist/ucrm/client.js";
import { seed, scheduledMode, synchronizeUcrm } from "../dist/ucrm/sync.js";
import { startupProfile, ucrmReadTools } from "../dist/ucrm/tool.js";
import { ucrmOverview } from "../dist/ucrm/overview.js";

export const assembly = (id, options = {}) => ({
  ...Object.fromEntries(FIELDS.map(field => [field, ""])), ID: id, 内部型号: "SQ66", 产品编码: "CODE-" + id,
  料号: id === "a" ? "2.01.200.00001" : "", 配置类型: "通用型", 产品状态: "已审核", 更新时间: "2026-12-01 14:15:00",
  配置特点: "HS7", 基础配置: "4+64GB", 适配器: "美规", ...options,
});
const date = new Date("2026-12-05T21:00:00.000Z");
const signal = () => AbortSignal.timeout(10_000);
async function fixture(t) {
  const root = await fs.mkdtemp("/tmp/ucrm-fixture-");
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  return {root, db: databasePath(root)};
}

test("snapshot import is idempotent, profiles keep variants distinct, and conditions match a single row", async t => {
  const {db} = await fixture(t);
  const rows = [assembly("a"), assembly("b", {配置特点: "SE2030", 适配器: "欧规", 配置类型: "项目型"}),
    assembly("c", {内部型号: "SQ66V"}), assembly("d", {配置类型: "定制", 定制描述: "CUSTOM_OCR"}),
    assembly("e", {内部型号: "SQ53pro", 更新时间: ""})];
  assert.equal((await seed(db, rows, date)).counts.added, 5);
  assert.equal((await seed(db, rows, date)).counts.unchanged, 5);
  const profile = startupProfile(db, {materialNo: "2.01.200.00001"}).profiles[0];
  assert.equal(profile.model, "SQ66");
  assert.equal(profile.standardTotal, 2);
  assert.equal(profile.customExamples[0].custom, "CUSTOM_OCR");
  inStore(db, store => {
    assert.equal(store.search({model: "sq66", feature: "HS7", adapter: "欧规"}).total, 0);
    assert.equal(store.search({model: "sq66", feature: "SE2030", adapter: "欧规"}).total, 1);
    assert.equal(store.search({model: "SQ53Pro"}).rows[0].内部型号_原始, "SQ53pro");
    assert.equal(store.search({model: "SQ66"}, 10, 0, "type").groups.length, 3);
  });
});

test("full sync checks completeness and preserves previous results or newer live observations", async t => {
  const {db, root} = await fixture(t);
  const initial = [assembly("a"), assembly("b"), assembly("legacy", {更新时间: ""})];
  await seed(db, initial, date);
  const newer = assembly("a", {产品状态: "退回", 更新时间: "2026-12-06 05:03:00"});
  inStore(db, store => store.apply([newer], "2026-12-05T21:04:00.000Z"), true);
  const incomplete = await synchronizeUcrm(db, {query: async () => ({total: 3, complete: false, rows: [initial[0]]})}, "full", signal(), () => date);
  assert.equal(incomplete.status, "failed");
  assert.equal(inStore(db, store => store.search({}).total), 3);
  assert.equal(inStore(db, store => store.meta("through")), undefined);
  const complete = await synchronizeUcrm(db, {query: async () => ({total: 1, complete: true, rows: [initial[0]]})}, "full", signal(), () => date);
  assert.equal(complete.status, "completed");
  assert.equal(complete.counts.inactive, 2);
  assert.equal(inStore(db, store => store.search({}).rows[0].产品状态), "退回");
  const delta = await synchronizeUcrm(db, {query: async criteria => {
    assert.deepEqual(criteria, {since: "2026-12-05"});
    return {total: 0, complete: true, rows: []};
  }}, "incremental", signal(), () => date);
  assert.equal(delta.status, "completed");
  assert.equal(scheduledMode(date), "full");
  const overview = await ucrmOverview(root, false);
  assert.equal(overview.lastFinished, date.toISOString());
  assert.equal(overview.source, "ucrm");
});

test("live verification compares exact identifiers, updates cache, and labels offline and partial results", async t => {
  const {db} = await fixture(t);
  await seed(db, [assembly("a"), assembly("b")], date);
  let online = {total: 1, complete: true, rows: [assembly("a", {产品状态: "已提交"})]};
  const tools = ucrmReadTools(db, {query: async () => {
    if (online instanceof Error) throw online;
    return online;
  }}, signal(), () => {});
  const verify = async args => JSON.parse((await tools[2].execute("call", args)).content[0].text);
  const result = await verify({productCode: "CODE-a"});
  assert.equal(result.source, "ucrm");
  assert.equal(result.rows[0].产品状态, "已提交");
  assert.equal(inStore(db, store => store.search({productCode: "CODE-a"}).rows[0].产品状态), "已提交");
  online = new Error("UCRM login is required.");
  const fallback = await verify({productCode: "CODE-a"});
  assert.equal(fallback.source, "local");
  assert.match(fallback.onlineError, /login/);
  online = {total: 4, complete: false, rows: [assembly("a")]};
  const partial = await verify({productCode: "CODE-b"});
  assert.equal(partial.complete, false);
  assert.equal(partial.matched, 0);
  assert.equal(inStore(db, store => store.search({productCode: "CODE-b"}).total), 1);
  online = {total: 0, complete: true, rows: []};
  assert.equal((await verify({productCode: "CODE-b"})).matched, 0);
  assert.equal(inStore(db, store => store.search({productCode: "CODE-b"}).total), 0);
});

test("configured reader logs in normally, parses HTML rows, reuses session, and accepts an authenticated binding page", async t => {
  const {root} = await fixture(t);
  const row = assembly("a", {定制描述: "fixture value"});
  let logins = 0;
  let rejected = false;
  let invalid = false;
  let probeBlocked = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const form = new URLSearchParams(Buffer.concat(chunks).toString());
    if (req.url === "/ucrms/login") {
      logins++;
      assert.equal(form.get("userid"), "fixture");
      // A real binding page also sets the session cookie before rendering.
      res.setHeader("Set-Cookie", "JSESSIONID=fixture; Path=/ucrms; HttpOnly");
      if (rejected) return res.end("<html>账号绑定</html>");
      res.writeHead(302, {Location: "/ucrms/index"});
      return res.end();
    }
    if (req.url.startsWith("/ucrms/utils/getDictList")) {
      if (probeBlocked) { res.writeHead(302, {Location: "/ucrms/login"}); return res.end(); }
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({code: 200, data: []}));
    }
    assert.equal(req.url, "/ucrms/base/produce/list");
    assert.equal(req.headers.cookie, "JSESSIONID=fixture");
    assert.equal(form.get("materielNo"), "2.01.200.00001");
    if (invalid) return res.end("<html>Not the expected table</html>");
    return res.end(`<p>共 1 条</p><table><thead><tr><th></th>${FIELDS.slice(1).map(field => `<th>${field}</th>`).join("")}</tr></thead>
      <tbody><tr><td><input ids="${row.ID}"></td>${FIELDS.slice(1).map(field => `<td>${row[field]}</td>`).join("")}</tr></tbody></table>`);
  });
  server.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const connection = {baseUrl: `http://127.0.0.1:${server.address().port}/ucrms`, user: "fixture", password: "private-fixture", privateHttp: true};
  const client = new UcrmClient(path.resolve("resources"), root, connection);
  const args = {materialNo: "2.01.200.00001"};
  assert.deepEqual((await client.query(args, 1, signal())).rows, [row]);
  assert.equal((await client.query(args, 1, signal())).complete, true);
  assert.equal(logins, 1);
  invalid = true;
  await assert.rejects(client.query(args, 1, signal()), /valid product assembly page/);
  // An unbound browser returns the binding page, but that session is already
  // authenticated, so the data request must still succeed.
  invalid = false;
  rejected = true;
  const unbound = new UcrmClient(path.resolve("resources"), path.join(root, "unbound"), connection);
  assert.equal((await unbound.query(args, 1, signal())).rows.length, 1);
  // A binding page whose session really is dead must still be rejected.
  probeBlocked = true;
  const blocked = new UcrmClient(path.resolve("resources"), path.join(root, "other"), connection);
  await assert.rejects(blocked.query(args, 1, signal()), /authorized session/);
});
