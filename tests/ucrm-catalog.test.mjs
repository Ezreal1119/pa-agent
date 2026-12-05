import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { UcrmCatalogClient, catalogFilters } from "../dist/ucrm/catalog-client.js";
import { catalogRow, searchCatalog } from "../dist/ucrm/catalog-data.js";
import { verifyCatalog } from "../dist/ucrm/catalog-ops.js";
import { seedCatalog, synchronizeCatalogs } from "../dist/ucrm/catalog-sync.js";
import { databasePath, inStore } from "../dist/ucrm/store.js";
import { ucrmCatalogOverview } from "../dist/ucrm/overview.js";
import { startupProfile, ucrmReadTools } from "../dist/ucrm/tool.js";

const part = (id, changes = {}) => catalogRow("parts", {
  id, innerType: "SQ66", innerCode: "P100", name: "Battery", material: "2.01.00",
  updateDate: "2026-12-01 10:00:00", listPrice: 0, agentPrice: "", cost: "private",
  ...changes,
});
const software = (id, changes = {}) => catalogRow("software", {
  ID: id, 产品型号: "SQ66 Pro", 产品编码: "SW01", 料号: "05", 软件名称: "Software", "List Price(人民币)": "12",
  ...changes,
});
const at = new Date("2026-12-05T21:00:00Z");
const signal = () => AbortSignal.timeout(10000);
const page = (rows, total = rows.length) => ({rows, total, complete: total === rows.length});

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ucrm-catalog-"));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  return {root, db: databasePath(root), reader: new UcrmCatalogClient(path.resolve("resources"), {})};
}

test("CSV imports retain quoted fields, multiple records per code, prices, and dataset isolation", async t => {
  const {root, db, reader} = await fixture(t);
  const parts = path.join(root, "parts.csv");
  const soft = path.join(root, "software.csv");
  await fs.writeFile(parts, 'id,innerType,innerCode,material,name,describe,listPrice,ordinaryPrice,agentPrice,cost,updateDate\na,SQ66,P1,001,Battery,"Spare, extended",0,1,,10,2026-12-01 10:00:00\nb,SQ660,P1,002,"Battery, standard",,9,,5,10,2026-12-02 10:00:00\n');
  await fs.writeFile(soft, '\uFEFFID,产品型号,产品编码,料号,软件名称,描述,List Price(人民币)\ns,SQ66,SW1,0002,Software,"first\nsecond",12\n');
  const imported = await reader.importCsv("parts", parts, signal());
  const importedSoftware = await reader.importCsv("software", soft, signal());
  assert.equal((await seedCatalog(db, "parts", imported, at)).counts.added, 2);
  assert.equal((await seedCatalog(db, "software", importedSoftware, at)).count, 1);
  assert.equal((await seedCatalog(db, "parts", imported.slice(0, 1), at)).counts.unchanged, 1);
  const found = searchCatalog(db, "parts", {model: "sq66"});
  assert.equal(found.total, 1);
  assert.equal(found.rows[0].listPrice, "0");
  assert.equal(found.rows[0].agentPrice, "");
  assert.equal(found.rows[0].materialNo, "001");
  assert.equal(found.rows[0].description, "Spare, extended");
  assert.equal(found.rows[0].cost, undefined);
  assert.equal(searchCatalog(db, "parts", {productCode: "P1"}, 1).nextOffset, 1);
  assert.equal(searchCatalog(db, "software", {}).rows[0].description, "first\nsecond");
  assert.equal(startupProfile(db, {module: "software", model: "SQ66"}).total, 1);
});

test("targeted online verification updates stable records and preserves the cache for unauthorized or imprecise responses", async t => {
  const {db} = await fixture(t);
  await seedCatalog(db, "parts", [part("a"), part("b", {name: "Charger"})], new Date("2026-12-01T00:00:00Z"));
  const selector = {key: "materialNo", value: "2.01.00"};
  let remote = {...page([part("a", {listPrice: 20, updateDate: "2026-12-07 10:00:00"})]), selector};
  const client = {lookup: async (dataset, filter) => {
    assert.equal(dataset, "parts");
    assert.equal(filter.materialNo, "2.01.00");
    if (remote instanceof Error) throw remote;
    return remote;
  }};
  const result = await verifyCatalog(db, client, "parts", {name: "Battery"}, signal());
  assert.equal(result.source, "ucrm");
  assert.equal(result.rows[0].listPrice, "20");
  assert.equal(searchCatalog(db, "parts", {id: "a"}).rows[0].listPrice, "20");
  assert.equal(searchCatalog(db, "parts", {}).rows.length, 2);

  remote = {...page([part("a"), part("c", {material: "other"})]), selector};
  const rejected = await verifyCatalog(db, client, "parts", {materialNo: "2.01.00"}, signal());
  assert.equal(rejected.source, "local");
  assert.match(rejected.onlineError, /exact/);
  assert.equal(searchCatalog(db, "parts", {id: "c"}).total, 0);

  remote = {...page([part("a")], 300), selector};
  assert.match((await verifyCatalog(db, client, "parts", {materialNo: "2.01.00"}, signal())).onlineError, /partial/);
  remote = new Error("UCRM requires an authorized session.");
  const tools = ucrmReadTools(db, {}, signal(), () => {}, client);
  assert.equal((await tools[3].execute("q", {module: "parts", model: "SQ66"})).content[0].type, "text");
  const offline = JSON.parse((await tools[4].execute("q", {module: "parts", materialNo: "2.01.00"})).content[0].text);
  assert.equal(offline.source, "local");
  assert.match(offline.onlineError, /authorized/);
});

test("scheduled updates are independent and full reconciliation preserves newer observations", async t => {
  const {root, db} = await fixture(t);
  await seedCatalog(db, "parts", [part("a"),part("b")], at);
  await seedCatalog(db, "software", [software("s")], at);
  const result = await synchronizeCatalogs(db, {snapshot: async module => {
    if (module === "parts") return page([], 2);
    return page([software("s", {"List Price(人民币)": "40"})]);
  }}, signal(), () => new Date("2026-12-06T21:00:00Z"));
  assert.equal(result.status, "completed_with_errors");
  assert.equal(result.modules.parts.status, "failed");
  assert.equal(result.modules.software.counts.updated, 1);
  assert.equal(searchCatalog(db, "parts", {}).total, 2);
  assert.equal(searchCatalog(db, "software", {}).rows[0].listPrice, "40");
  const overview = await ucrmCatalogOverview(root);
  assert.equal(overview.source, "ucrm-catalog");
  assert.equal(overview.modules[1].lastSuccess, "2026-12-06T21:00:00.000Z");

  const valid = await synchronizeCatalogs(db, {snapshot: async module => {
    if (module === "software") return page([software("s")]);
    inStore(db, s => s.applyDataset("parts", [{id:"b",body:part("b",{listPrice:100})}], "2026-12-07T21:01:00.000Z"), true);
    return page([part("c")]);
  }}, signal(), () => new Date("2026-12-07T21:00:00Z"));
  assert.equal(valid.status, "completed");
  assert.equal(valid.modules.parts.counts.removed, 1);
  assert.equal(searchCatalog(db, "parts", {id: "b"}).rows[0].listPrice, "100");
  assert.equal(searchCatalog(db, "parts", {id: "a"}).total, 0);
});

test("catalog accepts an authenticated binding page and rejects a dead session", async t => {
  let mode="binding";
  const requests=[];
  const server=createServer(async (req,res)=>{
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    const data=Buffer.concat(chunks).toString();
    if(!req.url.startsWith("/ucrms/utils/getDictList")) requests.push(req.url);
    if(req.url==="/ucrms/login"){
      res.setHeader("Set-Cookie","JSESSIONID=catalog-test; Path=/ucrms; HttpOnly");
      if(mode==="binding") return res.end("当前浏览器未绑定账号，请先绑定");
      if(mode==="dead") return res.end("<html>Login failed</html>");
      res.writeHead(302,{Location:"/ucrms/index"});
      return res.end();
    }
    if(req.url.startsWith("/ucrms/utils/getDictList")){
      if(mode==="dead"){ res.writeHead(302,{Location:"/ucrms/login"}); return res.end(); }
      res.setHeader("Content-Type","application/json");
      return res.end(JSON.stringify({code:200,data:[]}));
    }
    assert.match(req.headers.cookie??"",/JSESSIONID=catalog-test/);
    if (req.url==="/ucrms/base/part/listData/100/1"){
      if (data!=="{}") assert.deepEqual(JSON.parse(data),{material:"2.01.00"});
      return res.end(JSON.stringify({data:{count:1,list:[{id:"a",innerType:"SQ66",innerCode:"P100",material:"2.01.00",name:"Battery",listPrice:0}]}}));
    }
    assert.equal(req.url,"/ucrms/product/config/showSoftwareInfo");
    assert.equal(new URLSearchParams(data).get("materialFilter"),"05");
    res.end('<p>共 1 条</p><table><tr><th></th><th>产品型号</th><th>产品编码</th><th>料号</th><th>软件名称</th><th>ListPrice(人民币)</th></tr><tr><td><input ids="s"></td><td>SQ66</td><td>SW01</td><td>05</td><td>Software</td><td>12</td></tr></table>');
  });
  server.listen(0,"127.0.0.1");
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  await once(server,"listening");
  const cfg={baseUrl:`http://127.0.0.1:${server.address().port}/ucrms`,user:"fixture",password:"fixture",privateHttp:true};
  const filters=catalogFilters({UCRM_PARTS_LOOKUP_FIELDS:'{"materialNo":"material"}',UCRM_SOFTWARE_LOOKUP_FIELDS:'{"materialNo":"materialFilter"}'});
  const client=new UcrmCatalogClient(path.resolve("resources"),cfg,filters);

  // An unbound browser still gets an authenticated session, so the snapshot works.
  assert.equal((await client.snapshot("parts",signal())).total,1);

  // Without a configured exact filter the client must not guess.
  await assert.rejects(client.lookup("software",{id:"s"},signal()),/not been verified/);

  // A login that never yields a usable session must be rejected.
  mode="dead";
  await assert.rejects(client.snapshot("parts",signal()),/authorized session/);

  // The normal bound path, with configured exact filters.
  mode="bound";
  const results=await client.lookup("parts",{materialNo:"2.01.00"},signal());
  assert.equal(results.rows[0].listPrice,"0");
  assert.equal(results.selector.key,"materialNo");
  const soft=await client.lookup("software",{materialNo:"05"},signal());
  assert.equal(soft.rows[0].id,"s");
  assert.equal(soft.rows[0].listPrice,"12");
  assert.ok(requests.includes("/ucrms/base/part/listData/100/1"));
});
