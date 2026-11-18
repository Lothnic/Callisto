import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {MCPClient} from '../eval/agent-comparison/mcp-client.mjs';
const exec=promisify(execFile),binary=resolve(process.env.CALLISTO_FIREFOX_BINARY||'packages/firefox-rs/target/debug/callisto-firefox-tab-mcp');
const decode=result=>JSON.parse(result.content.find(c=>c.type==='text').text);

test('compact discovery, native compatibility and full clients share one relay',async()=>{
 const state=await mkdtemp(join(tmpdir(),'callisto-compact-'));const base={...process.env,CALLISTO_FIREFOX_STATE_DIR:state};delete base.CALLISTO_TOOL_PROFILE;
 let compact,full,native;
 try{
  compact=await new MCPClient(binary,[],base).initialize();
  full=await new MCPClient(binary,[],{...base,CALLISTO_TOOL_PROFILE:'full'}).initialize();
  native=await new MCPClient(binary,[],base).initialize({name:'opencode',version:'contract-test'});
  assert(native.initialization.instructions.includes('Code Mode'));
  assert.deepEqual((await native.request('tools/list')).tools,(await full.request('tools/list')).tools);
  assert(!compact.initialization.instructions.includes('Compose named'));
  const invalid=await native.callTool({name:'callisto_run',arguments:{steps:[{action:'click',ref:'ax-1'},{action:'fill',ref:'ax-2'}]}});
  assert.equal(invalid.structuredContent.dispatch,'not_dispatched');
  const compactTools=(await compact.request('tools/list')).tools,fullTools=(await full.request('tools/list')).tools;
  assert.deepEqual(compactTools.map(t=>t.name),['callisto']);assert(fullTools.some(t=>t.name==='callisto_dialog'));
  assert.match(compactTools[0].description,/already shared/);
  assert.match(compact.initialization.instructions,/pair only when setting up a disconnected runtime/);
  assert.ok(JSON.stringify(compactTools).length*8<JSON.stringify(fullTools).length);
  const run=decode(await compact.callTool({name:'callisto',arguments:{op:'help',args:{op:'run'}}}));
  assert.deepEqual(run.args_schema,fullTools.find(t=>t.name==='callisto_run').inputSchema);
  const index=decode(await compact.callTool({name:'callisto',arguments:{op:'help'}}));
  assert.equal(index.operations.length,fullTools.length);assert.ok(!JSON.stringify(index).includes('inputSchema'));
  const nativeStatus=decode(await full.callTool({name:'callisto_status',arguments:{}}));
  const routedStatus=decode(await compact.callTool({name:'callisto',arguments:{op:'status'}}));
  assert.deepEqual(routedStatus,nativeStatus);
  assert.deepEqual(decode(await compact.callTool({name:'callisto_status',arguments:{}})),nativeStatus);
  for(const args of [{max_chars:999},{offset:-1}]){
   const native=await full.callTool({name:'callisto_snapshot',arguments:args});
   const routed=await compact.callTool({name:'callisto',arguments:{op:'snapshot',args}});
   assert.deepEqual(routed,native);assert.equal(routed.isError,true);
  }
  for (const [op, args, field, hint] of [
    ['browser', {}, 'args.action', /"action":"tabs_list"/],
    ['run', {steps:[{action:'check',ref:'ax-1'}]}, 'args.steps[0].checked', /"checked":true/],
    ['run', {steps:[{action:'press',key:'Enter',ref:'ax-1'}]}, 'args.steps[0].ref', /"key":"Enter"/],
  ]) {
    const result = await compact.callTool({name:'callisto',arguments:{op,args}});
    assert.equal(result.structuredContent.field,field);
    assert.equal(result.structuredContent.dispatch,'not_dispatched');
    assert.match(result.structuredContent.repair,hint);
    assert(result.content[0].text.includes(result.structuredContent.repair));
    assert.deepEqual(result,await full.callTool({name:'callisto_'+op,arguments:args}));
  }
  for(const args of [{op:'relay/shutdown'},{op:'navigate',url:'https://example.com'},{op:'help',args:{op:'made_up'}},{op:'run',args:[]}]){
   assert.equal((await compact.callTool({name:'callisto',arguments:args})).isError,true);
  }
  assert.equal((await full.request('tools/list')).tools.length,fullTools.length);
 }finally{
  await compact?.close();await full?.close();await native?.close();await exec(binary,['--stop-relay'],{env:base,timeout:5000}).catch(()=>{});await rm(state,{recursive:true,force:true});
 }
});

test('an invalid profile fails explicitly before starting a relay',async()=>{
 const state=await mkdtemp(join(tmpdir(),'callisto-profile-'));
 try{await assert.rejects(exec(binary,[],{env:{...process.env,CALLISTO_FIREFOX_STATE_DIR:state,CALLISTO_TOOL_PROFILE:'typo'},timeout:5000}),e=>e.stderr.includes('CALLISTO_TOOL_PROFILE must be auto, compact, native or full'));}
 finally{await rm(state,{recursive:true,force:true});}
});
