import {memoryFixturePath} from './memory-fixtures.mjs';
import {MemoryStore} from '../dist/memory/index.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {once} from 'node:events';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {createWebServer} from '../dist/web/server.js';
import {databasePath, FIELDS} from '../dist/ucrm/store.js';
import {seed} from '../dist/ucrm/sync.js';
import {catalogRow} from '../dist/ucrm/catalog-data.js';
import {seedCatalog} from '../dist/ucrm/catalog-sync.js';
import {AgentApi} from '../integrations/wecom-bridge/api.mjs';
import {onesFixture,defaultModel,streamReply,isChild,currentTools,lastUser,system,until} from './ones-fixtures.mjs';

async function fixture(t,settings={},extra={}){
 const cleanup=[];const f=await onesFixture({after:fn=>cleanup.push(fn)},{web:true,ones:settings,extra});
 const key='API_FIXTURE_SECRET_12345678901234567890',bridgeToken='BRIDGE_FIXTURE_SECRET_12345678901234567890';
 const options={...f.options,admin:{account:'test',password:'test-password'},maxConcurrentRuns:1,bridgeToken,httpApi:{enabled:true,apiKey:key,waitMs:0},mcp:{enabled:true,apiKey:key,waitMs:0}};
 let app,base,headers;const clients=[];
 async function start(){
  app=await createWebServer(options);app.server.listen(0,'127.0.0.1');await once(app.server,'listening');base=`http://127.0.0.1:${app.server.address().port}`;
  const status=await(await fetch(base+'/api/auth/status')).json();const response=await fetch(base+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json','X-Local-Token':status.token},body:JSON.stringify(options.admin)});assert.equal(response.status,200);headers={'Content-Type':'application/json','X-Local-Token':status.token,Cookie:response.headers.get('set-cookie').split(';')[0]};
 }
 t.after(async()=>{for(const c of clients)await c.close();await app?.close();for(const fn of cleanup)await fn();});await start();
 const admin=async(route,method='GET',body)=>fetch(base+route,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
 const api=()=>new AgentApi(base,bridgeToken,30000);
 async function apiResult(id){let r;await until(async()=>{const response=await fetch(base+`/api/v1/tasks/${id}`,{headers:{Authorization:`Bearer ${key}`}});r=await response.json();return !['queued','running'].includes(r.status);});return r;}
 async function mcpClient(){const c=new Client({name:'fixture',version:'1.0.0'});await c.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp'),{requestInit:{headers:{Authorization:`Bearer ${key}`}}}));clients.push(c);return c;}
 return {...f,key,admin,api,apiResult,mcpClient,get app(){return app;},get base(){return base;},async restart(){for(const c of clients.splice(0))await c.close();await app.close();await start();}};
}
const parseSse=text=>text.split('\n\n').flatMap(frame=>{const event=frame.split('\n').find(s=>s.startsWith('event: '))?.slice(7),data=frame.split('\n').find(s=>s.startsWith('data: '))?.slice(6);return event&&data?[{event,data:JSON.parse(data)}]:[]});

test('Windows Tools starts from the Sub-Agents switch and diagnoses from its own read-only workspace', async t => {
 const f = await fixture(t);
 const switchRoute = '/api/sub-agents/windows-tools';
 const catalog = async () => (await (await f.admin('/api/sub-agents')).json()).agents.find(entry => entry.id === 'windows-tools');
 assert.match((await catalog()).unavailable, /upload/i);
 assert.equal((await f.admin(switchRoute, 'PUT', {enabled:true})).status, 409);

 const workspace = path.join(f.dataDir, 'windows-tools/workspace');
 await fs.mkdir(path.join(workspace, 'PCTool'), {recursive:true});
 await fs.mkdir(path.join(workspace, 'SNTool'));
 await fs.writeFile(path.join(workspace, 'PCTool/README.md'), 'Snapshot\nWINDOWS_FIXTURE_MESSAGE\nNext line\n');
 await fs.writeFile(path.join(workspace, 'SNTool/README.md'), 'SNTool snapshot\n');
 await fs.writeFile(path.join(workspace, 'PCTool/.private'), 'WINDOWS_FIXTURE_HIDDEN');
 await fs.writeFile(path.join(f.root, 'outside.txt'), 'WINDOWS_FIXTURE_OUTSIDE');
 await fs.symlink(path.join(f.root, 'outside.txt'), path.join(workspace, 'PCTool/link.txt'));
 await f.restart();
 assert.equal((await catalog()).enabled, false);
 assert.equal((await catalog()).supervisorTool.name, 'ask_windows_tools_agent');
 assert.equal((await f.admin(switchRoute, 'PUT', {enabled:true})).status, 200);

 const issue = 'Explain the PCTool fixture error';
 const delegation = {task: issue, background:'A Windows utility error', confirmedFacts:[], corrections:[], constraints:[], unresolvedQuestions:[]};
 const sourcePath = 'PCTool/README.md';
 const diagnostic = 'The fixture reaches the documented failure branch.';
 const replyWithTool = (res, name, args) => streamReply(res, {tool:{name, args}});
 const mainResults = [];
 const childResults = [];
 f.setModel((body, res) => {
  const results = currentTools(body);
  if (system(body).includes('你是 Windows Tools Agent')) {
   childResults.push(body);
   const next = [
    ['grep', {path:'PCTool', pattern:'WINDOWS_FIXTURE', glob:'*', literal:true}],
    ['read', {path:'PCTool/link.txt'}],
    ['read', {path:'PCTool/README.md', offset:2, limit:1}],
   ][results.length];
   return next ? replyWithTool(res, ...next) : streamReply(res, {text:diagnostic});
  }
  mainResults.push(body);
  const next = [
   ['read', {path:path.join(workspace, sourcePath)}],
   ['grep', {path:f.dataDir, pattern:'WINDOWS_FIXTURE_MESSAG[E]', literal:false}],
   ['ask_windows_tools_agent', delegation],
  ][results.length];
  return next ? replyWithTool(res, ...next) : streamReply(res, {text:'Supervisor analysis: The failure happens in the documented branch.'});
 });
 const api = f.api();
 const {id} = await api.json('/sessions','POST',{});
 const done = await api.run(id, issue, [], () => {}, undefined, {botId:'bot', userId:'customer', chatType:'single', at:Date.now()});
 assert.equal(done.failed, false);
 assert.equal(done.run.windowsToolsTasks[0].status, 'completed');
 assert.equal(done.run.agentUsage.windowsTools.requests, childResults.length);
 assert.equal(done.run.usage.requests, childResults.length + mainResults.length);
 assert.deepEqual(childResults[0].tools.map(tool => tool.function.name).sort(), ['find','grep','ls','read']);
 assert.equal(JSON.parse(lastUser(childResults[0]).content).question, issue);
 assert.match(system(childResults[0]), /1,000–2,000 characters/);
 assert.doesNotMatch(system(childResults[0]), /BUSINESS_PRIVATE_MEMORY|BUSINESS_PRIVATE_KNOWLEDGE/);
 const finalChildTools = currentTools(childResults.at(-1));
 assert.match(finalChildTools[0].content, /PCTool\/README\.md:2:WINDOWS_FIXTURE_MESSAGE/);
 assert.doesNotMatch(finalChildTools[0].content, /WINDOWS_FIXTURE_HIDDEN|WINDOWS_FIXTURE_OUTSIDE/);
 assert.match(finalChildTools[1].content, /Linked paths are unavailable/);
 assert.match(finalChildTools[2].content, /2: WINDOWS_FIXTURE_MESSAGE/);
 const finalMainTools = currentTools(mainResults.at(-1));
 assert.match(finalMainTools[0].content, /reserved for its specialist/);
 assert.doesNotMatch(finalMainTools[1].content, /WINDOWS_FIXTURE_MESSAGE/);
 assert.equal(finalMainTools[2].content, diagnostic);
 assert.match(system(mainResults.at(-1)), /formulate your own answer/);
 const rendered = (await api.json(`/sessions/${id}/runs/${done.run.id}/detail`)).answer;
 assert.match(rendered, /Supervisor analysis: The failure happens in the documented branch/);
 assert.match(rendered, /Windows Tools 排障/);
 await f.restart();
 assert.equal((await catalog()).enabled, true);
 assert.equal((await f.admin(switchRoute, 'PUT', {enabled:false})).status, 200);
 const preview = await f.admin('/api/prompt/preview','POST', {instructions:[], mode:'standard'});
 assert.equal(preview.status, 200);
 assert.doesNotMatch(await preview.text(), /ask_windows_tools_agent/);
});

test('Windows Tools returns text after the read budget and keeps truncated analysis as partial', async t => {
 const f = await onesFixture(t, {extra:{windowsTools:{enabled:true}}});
 for (const name of ['PCTool', 'SNTool']) {
  const directory = path.join(f.dataDir, 'windows-tools/workspace', name);
  await fs.mkdir(directory, {recursive:true});
  await fs.writeFile(path.join(directory, 'README.md'), 'Snapshot\n');
 }
 const delegation = {task:'Read startup evidence', background:'', confirmedFacts:[], corrections:[], constraints:[], unresolvedQuestions:[]};
 const read = {name:'read', args:{path:'PCTool/README.md', limit:1}};
 const text = 'The failure occurs during startup.';
 for (const [reply, status] of [[{text}, 'completed'], [{text, stopReason:'length'}, 'partial'], [{text:' '}, 'failed']]) {
  f.setModel((body, res) => currentTools(body).length
   ? streamReply(res, reply)
   : streamReply(res, {tools:Array.from({length:50}, () => read)}));
  const result = await f.runtime.windowsTools.run('diagnosis-parent', 'Analyze the error', delegation, {round:1, toolCallId:'fixture'});
  assert.equal(result.usage.requests, 2);
  assert.equal(result.toolCalls, 50);
  assert.equal(result.status, status);
  if (status === 'completed') assert.equal(result.answer, text);
  if (status === 'partial') assert.equal(result.answer, `${text}\n\n（以上为子 Agent 返回的部分分析。）`);
 }
});

test('Windows Tools searches a delegated GB18030 WeCom log by ID and cannot read other attachments', async t => {
 const f = await fixture(t, {}, {fileTools:{enabled:true, tools:['pdf_read']}});
 const workspace = path.join(f.dataDir, 'windows-tools/workspace');
 for (const name of ['PCTool', 'SNTool']) {
  await fs.mkdir(path.join(workspace, name), {recursive:true});
  await fs.writeFile(path.join(workspace, name, 'README.md'), 'Snapshot\n');
 }
 await f.restart();
 assert.equal((await f.admin('/api/sub-agents/windows-tools', 'PUT', {enabled:true})).status, 200);
 const api = f.api();
 const {id} = await api.json('/sessions', 'POST', {});
 const other = (await api.json('/sessions', 'POST', {})).id;
 const filename = 'PCTool.log';
 const log = Buffer.concat([Buffer.from('ordinary status message\r\n'.repeat(1240) + 'PCTOOL_FIXTURE_ERROR '), Buffer.from('b4edcef3','hex'), Buffer.from(' at startup\r\nending\r\n')]);
 const selected = await api.upload(id, filename, log);
 const unselected = await api.upload(id, filename, Buffer.from('UNSELECTED_FIXTURE_DATA\n'));
 const unbound = await api.upload(id, filename, Buffer.from('UNBOUND_FIXTURE_DATA\n'));
 const foreign = await api.upload(other, filename, Buffer.from('FOREIGN_FIXTURE_DATA\n'));
 const issue = 'What error is in this PCTool log?';
 const delegation = {task:issue, background:'', confirmedFacts:[], corrections:[], constraints:[], unresolvedQuestions:[], detail_level:'detailed'};
 const alias = `attachment:${selected.id}`;
 const diagnostic = 'PCTool.log records a startup error.';
 let childFirst, childFinal, mainFirst, mainFinal;
 const tool = (res, name, args) => streamReply(res, {tool:{name,args}});
 f.setModel((body, res) => {
  const results = currentTools(body);
  if (system(body).includes('你是 Windows Tools Agent')) {
   if (!results.length) {
    childFirst = body;
    return tool(res, 'grep', {path:alias, pattern:'错误', literal:true, limit:2});
   }
   if (results.length === 1) return tool(res, 'read', {path:`attachment:${unselected.id}`, limit:2});
   if (results.length === 2) return tool(res, 'read', {path:alias, offset:1241, limit:1});
   childFinal = body;
   return streamReply(res, {text:diagnostic});
  }
  if (!results.length) {
   mainFirst = body;
   const denied = lastUser(body).content.includes('previous') ? unbound.id : foreign.id;
   return tool(res, 'ask_windows_tools_agent', {...delegation, attachment_ids:[denied]});
  }
  if (results.length === 1) return tool(res, 'ask_windows_tools_agent', {...delegation, attachment_ids:[selected.id]});
  mainFinal = body;
  return streamReply(res, {text:'Startup error found.'});
 });
 const sender = {botId:'bot', userId:'customer', chatType:'single', at:Date.now()};
 for (const [question, ids] of [[issue, [selected.id, unselected.id]], ['Recheck the previous log', []]]) {
  const result = await api.run(id, question, ids, () => {}, undefined, sender);
  assert.equal(result.failed, false);
  assert.equal(result.run.windowsToolsTasks.length, 1);
  assert.equal(result.run.windowsToolsTasks[0].status, 'completed');
  assert.ok(JSON.stringify(mainFirst.messages).includes(selected.id));
  assert.ok(!JSON.stringify(mainFirst.messages).includes('PCTOOL_FIXTURE_ERROR'));
  assert.ok(mainFirst.tools.find(t => t.function.name === 'ask_windows_tools_agent').function.parameters.properties.attachment_ids);
  assert.deepEqual(JSON.parse(lastUser(childFirst).content).attachments, [{path:alias, name:filename, bytes:log.length}]);
  assert.match(system(childFirst), /Detailed result for this task/);
  assert.ok(!JSON.stringify(childFirst.messages).includes(selected.path));
  const childReads = currentTools(childFinal);
  assert.match(childReads[0].content, /1241:PCTOOL_FIXTURE_ERROR 错误 at startup/);
  assert.match(childReads[1].content, /not delegated for the current task/);
  assert.match(childReads[2].content, /1241: PCTOOL_FIXTURE_ERROR 错误 at startup/);
  assert.doesNotMatch(JSON.stringify(childFinal.messages), /UNSELECTED_FIXTURE_DATA|UNBOUND_FIXTURE_DATA|FOREIGN_FIXTURE_DATA/);
  const parentResults = currentTools(mainFinal);
  assert.match(parentResults[0].content, /attached to a message in this conversation/);
  assert.equal(parentResults[1].content, diagnostic);
 }
 assert.deepEqual(await api.download(id, selected), log);
});

test('Supervisor caps a batched call at 50 and Windows Tools reserves its 50th model request to answer', async t => {
 const f = await fixture(t);
 const workspace = path.join(f.dataDir, 'windows-tools/workspace');
 for (const name of ['PCTool', 'SNTool']) {
  await fs.mkdir(path.join(workspace, name), {recursive:true});
  await fs.writeFile(path.join(workspace, name, 'README.md'), 'Snapshot evidence\n');
 }
 await f.restart();
 assert.equal((await f.admin('/api/sub-agents/windows-tools', 'PUT', {enabled:true})).status, 200);
 const issue = 'Explain the PCTool fixture error';
 const delegation = {task:issue, background:'', confirmedFacts:[], corrections:[], constraints:[], unresolvedQuestions:[]};
 const read = {name:'read', args:{path:path.join(f.dataDir, 'urovo-product-expert/SKILL.md')}};
 const childRead = {name:'read', args:{path:'PCTool/README.md'}};
 const diagnostic = 'The snapshot specifies the affected step. The firmware revision is unknown.';
 let childFinal, mainFinal, followupFirst;
 f.setModel((body, res) => {
  const results = currentTools(body);
  if (system(body).includes('你是 Windows Tools Agent')) {
   if (results.length < 49) return streamReply(res, {tool:childRead});
   childFinal = body;
   return streamReply(res, {text:diagnostic});
  }
  if (lastUser(body).content.includes('Follow up')) {
   if (!results.length) { followupFirst = body; return streamReply(res, {tool:read}); }
   return streamReply(res, {text:'Follow-up answer'});
  }
  if (!results.length) return streamReply(res, {tool:{name:'ask_windows_tools_agent', args:delegation}});
  if (results.length === 1) return streamReply(res, {tools:Array.from({length:51}, () => read)});
  mainFinal = body;
  return streamReply(res, {text:'Answer using available results'});
 });
 const api = f.api();
 const {id} = await api.json('/sessions','POST',{});
 const sender = {botId:'bot', userId:'customer', chatType:'single', at:Date.now()};
 const result = await api.run(id, issue, [], () => {}, undefined, sender);
 assert.equal(result.failed, false);
 assert.equal(result.run.windowsToolsTasks[0].status, 'completed');
 assert.equal(result.run.windowsToolsTasks[0].usage.requests, 50);
 assert.equal(result.run.windowsToolsTasks[0].toolCalls, 49);
 assert.equal(childFinal.tools?.length ?? 0, 0);
 assert.match(system(childFinal), /Answer now using the available results/);
 assert.equal(mainFinal.tools?.length ?? 0, 0);
 assert.match(system(mainFinal), /Answer now using the available results/);
 const [childAnswer, ...reads] = currentTools(mainFinal);
 assert.equal(childAnswer.content, diagnostic);
 assert.equal(reads.filter(result => result.content.includes('BUSINESS_PRIVATE_KNOWLEDGE')).length, 49);
 assert.equal(reads.filter(result => result.content.includes('Tool call limit reached')).length, 2);
 assert.equal((await api.run(id, 'Follow up', [], () => {}, undefined, sender)).failed, false);
 assert.ok(followupFirst.tools.some(tool => tool.function.name === 'read'));
});

test('Sub-Agents lists the read-only ONES profile and persists its switch across requests and restarts', async t => {
 const f = await fixture(t);
 const onRoute = '/api/sub-agents/ones';
 await fs.writeFile(path.join(f.root, '.env'), 'ONES_AGENT_ENABLED=true\n');
 f.options.ones.enabled = undefined;
 await f.restart();
 assert.equal((await fetch(f.base+'/sub-agents', {redirect:'manual'})).headers.get('location'), '/login');
 assert.equal((await fetch(f.base+'/api/sub-agents')).status, 401);
 assert.match(await (await f.admin('/')).text(), /href="\/sub-agents"/);
 assert.match(await (await f.admin('/sub-agents')).text(), /Prompt and tools/);
 const profile = await (await f.admin('/api/sub-agents')).text();
 assert.doesNotMatch(profile, /ONES_FIXTURE_SECRET|MODEL_FIXTURE_SECRET/);
 const [ones] = JSON.parse(profile).agents;
 assert.equal(ones.enabled, false);
 assert.equal(ones.supervisorTool.name, 'ask_ones_agent');
 assert.match(ones.prompt, /你是 ONES 售后业务查询专家/);
 assert.ok(ones.mcpTools.includes('get_issue_details'));
 assert.equal(ones.internalTools[0].name, 'finish_ones_task');
 assert.equal(f.mcpRequests.length, 0);
 assert.equal((await f.admin(onRoute, 'PUT', {enabled:true, prompt:'modified'})).status, 400);

 f.setModel((body, res) => {
  if (body.tools.some(tool => tool.function.name === 'ask_ones_agent') || isChild(body)) return defaultModel(body, res);
  return streamReply(res, {text:'Supervisor answered without ONES.'});
 });
 const session = await (await f.admin('/api/sessions', 'POST', {})).json();
 async function run(text) {
  const response = await f.admin(`/api/sessions/${session.id}/run`, 'POST', {text});
  assert.equal(response.status, 200);
  const done = parseSse(await response.text()).find(frame => frame.event === 'done').data;
  assert.equal(done.failed, false);
  return done.run;
 }
 assert.equal((await run('关闭时查询')).onesTasks?.length ?? 0, 0);
 assert.equal(f.requests[0].tools.some(tool => tool.function.name === 'ask_ones_agent'), false);
 assert.equal((await (await f.admin(onRoute, 'PUT', {enabled:true})).json()).agents[0].enabled, true);
 assert.equal((await run('打开后查询同一个会话')).onesTasks[0].status, 'completed');

 const settings = await (await f.admin('/api/agent-settings')).json();
 assert.equal((await f.admin('/api/agent-settings', 'PUT', settings.settings)).status, 200);
 await f.restart();
 assert.equal((await (await f.admin('/api/sub-agents')).json()).agents[0].enabled, true);
 assert.equal((await run('重启后继续查询')).onesTasks[0].status, 'completed');
 assert.equal((await (await f.admin(onRoute, 'PUT', {enabled:false})).json()).agents[0].enabled, false);
 assert.equal((await run('再次关闭后查询')).onesTasks?.length ?? 0, 0);
 assert.equal(f.requests.at(-1).tools.some(tool => tool.function.name === 'ask_ones_agent'), false);
});

test('Sub-Agents keeps ONES inspectable while its MCP token is missing', async t => {
 const f = await fixture(t, {}, {ones:{token:''}});
 const list = await (await f.admin('/api/sub-agents')).json();
 const [ones] = list.agents;
 assert.equal(ones.enabled, false);
 assert.match(ones.unavailable, /ONES_MCP_TOKEN/);
 assert.ok(ones.prompt);
 assert.equal((await f.admin('/api/sub-agents/ones', 'PUT', {enabled:true})).status, 409);
 assert.equal((await f.admin('/api/sessions','POST',{})).status, 201);
});

test('Web delegates with a single main run slot, reports progress/usage, retains details and deletes child history',async t=>{
 const f=await fixture(t);const s=await(await f.admin('/api/sessions','POST',{})).json();
 const response=await f.admin(`/api/sessions/${s.id}/run`,'POST',{text:'查 SQ29M 发布记录'});assert.equal(response.status,200);
 const events=parseSse(await response.text()),done=events.find(e=>e.event==='done').data;
 assert.equal(done.failed,false);assert.equal(done.run.onesTasks.length,1);assert.equal(done.run.usage.input,400);assert.equal(done.run.usage.output,28);assert.equal(done.run.agentUsage.ones.requests,2);assert.equal(done.run.agentUsage.main.requests,2);
 assert.ok(events.some(e=>e.event==='notice'&&e.data.agent==='ones'&&e.data.text.includes('查询 ONES')));
 assert.ok(!events.some(e=>e.event==='tool_progress'));
 const details=await(await f.admin(`/api/sessions/${s.id}/runs/${done.run.id}/tools`)).json();assert.equal(details.calls.find(c=>c.name==='ask_ones_agent').result.details.onesTask.status,'completed');
 const list=await(await f.admin('/api/sessions')).json();assert.equal(list.sessions.length,1);
 const child=path.join(f.dataDir,'agents/ones/parents',s.id);await fs.stat(child);
 assert.equal((await f.admin(`/api/sessions/${s.id}`,'DELETE')).status,200);await assert.rejects(fs.stat(child),{code:'ENOENT'});
});

test('WeCom uses the same strategy, preserves patrick_detail and respects channel ownership',async t=>{
 const f=await fixture(t),api=f.api();const {id}=await api.json('/sessions','POST',{});const notices=[],steps=[];
 const result=await api.run(id,'企微查询 SQ29M',[],(event,data)=>{if(event==='notice')notices.push(data);if(event==='tool_progress')steps.push(data);},undefined,{botId:'bot',userId:'customer',chatType:'single',at:Date.now()});
 assert.equal(result.failed,false);assert.equal(result.run.onesTasks.length,1);assert.ok(notices.some(n=>n.agent==='ones'));
 assert.deepEqual(steps.map(step=>[step.name,step.state]),[['get_issue_details','running'],['get_issue_details','done']]);
 assert.equal(steps[0].id,steps[1].id);
 assert.deepEqual(Object.keys(steps[0]).sort(),['agent','id','name','state']);
 const route=`/sessions/${id}/runs/${result.run.id}/detail`;
 const detail=await api.json(route);assert.match(detail.answer,/主 Agent 已整合/);assert.match(detail.answer,/ONES 查询/);
 await f.restart();assert.deepEqual(await f.api().json(route),detail);
 const web=await(await f.admin('/api/sessions','POST',{})).json();await assert.rejects(f.api().json(`/sessions/${web.id}`),e=>e.status===403||e.status===404);
});

test('HTTP API and MCP both delegate, persist separate usage and maintain private child sessions after restart',async t=>{
 const f=await fixture(t);
 const response=await fetch(f.base+'/api/v1/ask',{method:'POST',headers:{Authorization:`Bearer ${f.key}`,'Content-Type':'application/json'},body:JSON.stringify({question:'HTTP 查询 SQ29M'})});assert.equal(response.status,202);
 const submitted=await response.json();const task=await f.apiResult(submitted.task_id);assert.equal(task.status,'completed');assert.equal(task.usage.input_tokens,400);assert.equal(task.agent_usage.ones.requests,2);assert.equal(task.ones_tasks.length,1);
 const c=await f.mcpClient();const asked=(await c.callTool({name:'ask_product_expert',arguments:{question:'MCP 查询 SQ29M'}})).structuredContent;let mcp;
 await until(async()=>{mcp=(await c.callTool({name:'get_task_result',arguments:{task_id:asked.task_id}})).structuredContent;return mcp.status==='completed';});
 assert.equal(mcp.usage.input_tokens,400);assert.equal(mcp.ones_tasks.length,1);assert.notEqual(mcp.conversation_id,task.conversation_id);
 const children=await fs.readdir(path.join(f.dataDir,'agents/ones/parents'));assert.equal(children.length,2);
 await f.restart();const saved=await f.apiResult(task.task_id);assert.deepEqual(saved.agent_usage,task.agent_usage);assert.deepEqual(saved.ones_tasks,task.ones_tasks);
 const follow=await fetch(f.base+'/api/v1/ask',{method:'POST',headers:{Authorization:`Bearer ${f.key}`,'Content-Type':'application/json'},body:JSON.stringify({question:'继续查刚才的记录',conversation_id:task.conversation_id})});const next=await f.apiResult((await follow.json()).task_id);assert.equal(next.status,'completed');
});

test('stopping a Web question cancels ONES and still records child usage without counting it twice',async t=>{
 const f=await fixture(t),s=await(await f.admin('/api/sessions','POST',{})).json();let waiting=false;
 f.setModel((b,res)=>{if(isChild(b)&&currentTools(b).length){waiting=true;return;}return defaultModel(b,res);});
 const response=await f.admin(`/api/sessions/${s.id}/run`,'POST',{text:'停止测试'});const body=response.text();await until(()=>waiting);
 assert.equal((await f.admin('/api/sub-agents/ones','PUT',{enabled:false})).status,409);
 assert.equal((await (await f.admin('/api/sub-agents')).json()).agents[0].enabled,true);
 assert.equal((await f.admin(`/api/sessions/${s.id}/stop`,'POST',{})).status,200);const events=parseSse(await body);const done=events.find(e=>e.event==='done').data;
 assert.equal(done.run.status,'stopped');assert.equal(done.run.onesTasks.length,1);assert.equal(done.run.onesTasks[0].status,'cancelled');assert.equal(done.run.usage.input,200);assert.equal(done.run.usage.requests,3);
});

test('settings reload closes children and reopens durable context without stale writes',async t=>{
 const f=await fixture(t),api=f.api(),{id}=await api.json('/sessions','POST',{});
 await api.run(id,'first query',[],()=>{});
 const settings=await(await f.admin('/api/agent-settings')).json();const put=await f.admin('/api/agent-settings','PUT',settings.settings);assert.equal(put.status,200);
 const next=await api.run(id,'followup query',[],()=>{});assert.equal(next.failed,false);assert.equal(next.run.onesTasks.length,1);
 const child=f.requests.filter(isChild).at(-1);assert.ok(JSON.stringify(child).includes('first query'));
});

test('startup restores interrupted child usage into the main run even when its completion receipt was never written',async t=>{
 const f=await fixture(t),api=f.api(),{id}=await api.json('/sessions','POST',{});
 const done=await api.run(id,'crash recovery',[],()=>{},undefined,{botId:'bot',userId:'customer',chatType:'single',at:Date.now()});
 const mainDir=path.join(f.dataDir,'sessions');const files=await fs.readdir(mainDir);const mainFile=files.find(n=>n.endsWith('.jsonl')&&(n.includes(id)));
 assert.ok(mainFile);const file=path.join(mainDir,mainFile);const original=(await fs.readFile(file,'utf8')).trim().split('\n').map(JSON.parse);
 const childDir=path.join(f.dataDir,'agents/ones/parents',id,'tasks');const childFile=path.join(childDir,(await fs.readdir(childDir))[0]);const child=JSON.parse(await fs.readFile(childFile,'utf8'));
 assert.equal(child.binding.round,1);const usage=child.result.usage;
 // Emulate a crash after the child model returned usage but before either result
 // was published: the child JSONL has usage checkpoints; main has no receipt.
 child.result.status='running';child.result.usage={input:0,output:0,requests:0,reportedRequests:0};await fs.writeFile(childFile,JSON.stringify(child));
 const entries=original.filter(e=>!(e.type==='custom'&&e.customType==='ones-delegation-v1')).map(e=>{
  if(e.type==='custom'&&e.customType==='web-run-metrics-v1'){
   e.data.status='running';e.data.finishedAt=null;e.data.elapsedMs=null;delete e.data.onesTasks;
   e.data.usage={input:100,output:7,requests:1,reportedRequests:1};
  }return e;
 });
 await fs.writeFile(file,entries.map(e=>JSON.stringify(e)).join('\n')+'\n');const count=f.requests.length;
 await f.restart();const snapshot=await f.api().json(`/sessions/${id}`);const metric=snapshot.runs.find(r=>r.id===done.run.id);
 assert.equal(metric.status,'interrupted');assert.equal(metric.onesTasks.length,1);assert.equal(metric.onesTasks[0].status,'interrupted');assert.deepEqual(metric.onesTasks[0].usage,usage);assert.equal(metric.usage.input,100+usage.input);assert.equal(f.requests.length,count);
 const again=await f.api().json(`/sessions/${id}`);assert.equal(again.runs.find(r=>r.id===done.run.id).usage.input,metric.usage.input);
 const detail=await f.api().json(`/sessions/${id}/runs/${done.run.id}/detail`);assert.match(detail.answer,/ONES 查询/);
});

test('HTTP API cancellation propagates to ONES and preserves stable terminal usage across polling',async t=>{
 const f=await fixture(t);let waiting=false;
 f.setModel((b,res)=>{if(isChild(b)&&currentTools(b).length){waiting=true;return;}return defaultModel(b,res);});
 const response=await fetch(f.base+'/api/v1/ask',{method:'POST',headers:{Authorization:`Bearer ${f.key}`,'Content-Type':'application/json'},body:JSON.stringify({question:'API stop'})});const submitted=await response.json();await until(()=>waiting);
 const stopped=await fetch(f.base+`/api/v1/tasks/${submitted.task_id}/cancel`,{method:'POST',headers:{Authorization:`Bearer ${f.key}`}});assert.ok([200,202].includes(stopped.status));
 const result=await f.apiResult(submitted.task_id);assert.equal(result.status,'cancelled');assert.equal(result.ones_tasks[0].status,'cancelled');assert.equal(result.usage.input_tokens,200);assert.equal(result.usage.model_requests,3);
 assert.deepEqual((await f.apiResult(submitted.task_id)).usage,result.usage);
});

test('unified Enterprise Memory is injected across all four chat entry points while MCP and HTTP API stay read-only', async t => {
 const f = await fixture(t, {}, {ones:{enabled:false}});
 const store = new MemoryStore(f.dataDir);
 await store.rememberFact({ kind:'fact', domain:'product', scope:['SQ29M','R01'], text:'SQ29M R01 仅支持 M7 协议。', actor:'admin:web', trust:'T1' });
 await store.rememberFact({ kind:'fact', domain:'product', scope:['SQ29M'], text:'SQ29M 仅客户测试版开放蓝牙调试。', actor:'admin:web', trust:'T1' });
 f.setModel((body,res)=>streamReply(res,{text:'已根据精简企业记忆核对。'}));
 const question="SQ29M R01 支持什么协议？";
 const start = f.requests.length;

 const created = await (await f.admin('/api/sessions','POST',{})).json();
 const web = parseSse(await (await f.admin(`/api/sessions/${created.id}/run`,'POST',{text:question})).text()).find(frame=>frame.event==='done').data;
 assert.equal(web.failed,false);
 assert.equal(web.run.usage.requests,1);

 const api = f.api(), {id} = await api.json('/sessions','POST',{});
 const wecom = await api.run(id,question,[],()=>{});
 assert.equal(wecom.failed,false);

 const req = await fetch(f.base+'/api/v1/ask',{method:'POST',headers:{Authorization:`Bearer ${f.key}`,'Content-Type':'application/json'},body:JSON.stringify({question})});
 const task = await f.apiResult((await req.json()).task_id);
 assert.equal(task.status,'completed');
 assert.equal(task.usage.model_requests,1);

 const c=await f.mcpClient();
 const asked=(await c.callTool({name:'ask_product_expert',arguments:{question}})).structuredContent;
 let result;
 await until(async()=>{result=(await c.callTool({name:'get_task_result',arguments:{task_id:asked.task_id}})).structuredContent;return result.status==='completed';});
 assert.equal(result.usage.model_requests,1);

 const captured = f.requests.slice(start);
 assert.equal(captured.length,4);
 for (const body of captured) {
  assert.match(system(body),/# Enterprise Memory \(rev:/);
  assert.match(system(body),/仅支持 M7 协议/);
  assert.match(system(body),/仅客户测试版/);
  assert.ok(!JSON.stringify(body).includes('recall_memory'));
 }
 // Web and WeCom expose `memory` tool; HTTP API and MCP are strictly read-only without `memory` tool
 assert.ok(captured[0].tools.some(t=>t.function.name==='memory'));
 assert.ok(captured[1].tools.some(t=>t.function.name==='memory'));
 assert.ok(!captured[2].tools.some(t=>t.function.name==='memory'));
 assert.ok(!captured[3].tools.some(t=>t.function.name==='memory'));
});

test('UCRM uses the existing switch, delegates on WeCom and API, and sends only its local task profile to the specialist', async t => {
 const f = await fixture(t);
 const switchRoute = '/api/sub-agents/ucrm';
 assert.equal((await f.admin(switchRoute, 'PUT', {enabled:true})).status, 409);
 await seed(databasePath(f.dataDir), [{
  ...Object.fromEntries(FIELDS.map(field => [field, ''])),
  ID:'fixture-a', 内部型号:'SQ66', 产品编码:'FIXTURE_READY', 产品状态:'已审核', 配置类型:'项目型',
  更新时间:'2026-12-01 09:00:00', 配置特点:'SE2030', 适配器:'欧规',
 }]);
 await f.restart();
 assert.equal((await f.admin(switchRoute, 'PUT', {enabled:true})).status, 200);
 const preview = await (await f.admin('/api/prompt/preview','POST', {instructions:[], mode:'standard'})).text();
 assert.match(preview, /ask_ucrm_agent/);
 const report = await (await f.admin('/api/sync/overview')).json();
 assert.ok(report.tasks.some(task => task.source === 'ucrm'));
 const issue = 'SQ66 有哪些项目型配置？';
 const delegation = {task:issue, background:'', confirmedFacts:[], corrections:[], constraints:[], unresolvedQuestions:[]};
 const children = [];
 f.setModel((body, res) => {
  const results = currentTools(body);
  if (system(body).includes('You are the UCRM product assembly specialist')) {
   children.push(body);
   if (!results.length) return streamReply(res, {tool:{name:'search_ucrm_assemblies',args:{model:'SQ66',type:'项目型'}}});
   assert.match(results[0].content, /FIXTURE_READY/);
   return streamReply(res, {text:'项目型配置 FIXTURE_READY。'});
  }
  if (!results.length) return streamReply(res, {tool:{name:'ask_ucrm_agent',args:delegation}});
  return streamReply(res, {text:'查到 FIXTURE_READY。'});
 });
 const api = f.api();
 const {id} = await api.json('/sessions','POST',{});
 const done = await api.run(id, issue, [], () => {}, undefined, {botId:'bot', userId:'customer', chatType:'group', chatId:'test-group', at:Date.now()});
 assert.equal(done.failed, false);
 assert.equal(done.run.ucrmTasks[0].status, 'completed');
 assert.equal(done.run.agentUsage.ucrm.requests, 2);
 const first = JSON.parse(lastUser(children[0]).content);
 assert.equal(first.question, issue);
 assert.match(system(children[0]), /1,000–2,000 characters/);
 assert.equal(first.localStartup.profiles[0].standard[0].productCode, 'FIXTURE_READY');
 assert.deepEqual(children[0].tools.map(tool => tool.function.name).sort(), [
  'get_ucrm_model_profile','search_ucrm_assemblies','search_ucrm_catalog','verify_ucrm_assembly','verify_ucrm_catalog',
 ]);
 assert.doesNotMatch(JSON.stringify(children[0]), /BUSINESS_PRIVATE|MODEL_FIXTURE_SECRET/);
 const submitted = await fetch(f.base+'/api/v1/ask',{
  method:'POST', headers:{Authorization:`Bearer ${f.key}`,'Content-Type':'application/json'}, body:JSON.stringify({question:issue}),
 });
 assert.equal(submitted.status, 202);
 const remoteTask = await f.apiResult((await submitted.json()).task_id);
 assert.equal(remoteTask.ucrm_tasks[0].status, 'completed');
 assert.equal(remoteTask.agent_usage.ucrm.requests, 2);
 const mcp = await f.mcpClient();
 const requested = (await mcp.callTool({name:'ask_product_expert',arguments:{question:issue}})).structuredContent;
 let result;
 await until(async () => {
  result = (await mcp.callTool({name:'get_task_result',arguments:{task_id:requested.task_id}})).structuredContent;
  return result.status === 'completed';
 });
 assert.equal(result.ucrm_tasks[0].status, 'completed');
});

test('UCRM supervisor routes a catalog query to the specialist with the relevant local snapshot', async t => {
 const f = await fixture(t);
 const db = databasePath(f.dataDir);
 await seed(db, [{
  ...Object.fromEntries(FIELDS.map(field => [field, ''])),
  ID:'assembly-row', 内部型号:'SQ66', 产品编码:'ASSEMBLY_ONLY', 产品状态:'已审核', 配置类型:'项目型',
  更新时间:'2026-12-01 09:00:00',
 }]);
 await seedCatalog(db, 'parts', [catalogRow('parts', {
  id:'part-row', innerType:'SQ66', innerCode:'CATALOG_PART', material:'001', name:'Example accessory', listPrice:'50',
 })]);
 await seedCatalog(db, 'software', [catalogRow('software', {
  ID:'software-row', 产品型号:'SQ66', 产品编码:'CATALOG_SOFTWARE', 料号:'001', 软件名称:'Example software',
 })]);
 await f.restart();
 assert.equal((await f.admin('/api/sub-agents/ucrm', 'PUT', {enabled:true})).status, 200);
 const query = 'SQ66 有哪些配件？';
 const delegated = {task:query, module:'parts', model:'SQ66', background:'', confirmedFacts:[], corrections:[], constraints:[], unresolvedQuestions:[], detail_level:'detailed'};
 const observed = [];
 f.setModel((body, res) => {
  const results = currentTools(body);
  if (system(body).includes('You are the UCRM product assembly specialist')) {
   if (!results.length) {
    assert.match(system(body), /Detailed result for this task/);
    observed.push(JSON.parse(lastUser(body).content));
    return streamReply(res, {tool:{name:'search_ucrm_catalog', args:{module:'parts', model:'SQ66'}}});
   }
   observed.push(JSON.parse(results[0].content));
   return streamReply(res, {text:'配件：CATALOG_PART'});
  }
  if (!results.length) return streamReply(res, {tool:{name:'ask_ucrm_agent', args:delegated}});
  return streamReply(res, {text:'SQ66 的配件目录中有 CATALOG_PART。'});
 });
 const api = f.api();
 const {id} = await api.json('/sessions','POST',{});
 const done = await api.run(id, query, [], () => {}, undefined, {botId:'bot', userId:'customer', chatType:'single', at:Date.now()});
 assert.equal(done.failed,false);
 assert.equal(done.run.ucrmTasks[0].status,'completed');
 assert.equal(observed[0].localStartup.rows[0].productCode,'CATALOG_PART');
 assert.equal(observed[1].rows.length,1);
 assert.equal(observed[1].rows[0].productCode,'CATALOG_PART');
 assert.doesNotMatch(JSON.stringify(observed),/ASSEMBLY_ONLY|CATALOG_SOFTWARE/);
 const report = await (await f.admin('/api/sync/overview')).json();
 const catalog = report.tasks.find(task=>task.source==='ucrm-catalog');
 assert.deepEqual(catalog.modules.map(module=>[module.name,module.count]),[['parts',1],['software',1]]);
});
