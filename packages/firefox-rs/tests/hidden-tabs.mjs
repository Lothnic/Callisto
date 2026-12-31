// Agents work in hidden tabs of an owned Firefox/Zen profile while a person keeps their own tab.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {promisify} from 'node:util';
import {MCPClient} from '../../../eval/agent-comparison/mcp-client.mjs';
import {ZenFixture,until,value} from '../../../eval/agent-comparison/zen-fixture.mjs';
const exec=promisify(execFile),binary=resolve('packages/firefox-rs/target/debug/callisto-firefox-tab-mcp');
const state=await mkdtemp(join(tmpdir(),'callisto-hidden-')),environment={...process.env,CALLISTO_FIREFOX_STATE_DIR:state,CALLISTO_TOOL_PROFILE:'full'};
const pages={
  '/person':`<title>Person</title><input id="typing"><script>window.interruptions=[];document.addEventListener('visibilitychange',()=>interruptions.push(document.visibilityState));</script>`,
  '/form':`<title>Form</title><body style="background:rgb(10,200,30)"><label>Name<input id="name"></label><label><input type="checkbox" id="agree">Agree</label><div style="height:3000px"></div>
    <button id="save" onclick="setTimeout(()=>done.textContent='Saved '+document.querySelector('#name').value+' '+agree.checked,30)">Save</button><p id="done"></p>
    <a href="/linked" target="_blank">Linked page</a><button onclick="window.open('/scripted')">Scripted page</button><button onclick="window.open('/sized','x','width=300,height=300')">Sized page</button>`,
};
const server=createServer(({url},response)=>{response.setHeader('Content-Type','text/html');response.end(pages[url]??`<title>${url}</title><h1>Page ${url}</h1>`);});
await new Promise(done=>server.listen(0,'127.0.0.1',done));
const port=server.address().port,site=`http://127.0.0.1:${port}`,other=`http://localhost:${port}`;
const connect=(name,capabilities)=>new MCPClient(binary,[],environment).initialize({name,capabilities});
const owner=await connect('fixture'),claude=await connect('claude-code',{elicitation:{}}),codex=await connect('codex');
const call=async(client,op,args={})=>value(await client.callTool({name:'callisto_'+op,arguments:args}));
const refused=(client,op,args,reason)=>assert.rejects(()=>call(client,op,args),reason);
const fixture=new ZenFixture(owner,{kind:process.env.CALLISTO_TEST_BROWSER||'firefox',allowSystemAccess:true});
const control=(action,args={})=>fixture.fixtureControl({action:'fixture_'+action,...args});
const diagnostics=async()=>(await call(owner,'browser',{action:'tabs_list'})).fixture_diagnostics;
const front=async()=>(await diagnostics()).windows.map(window=>window.tabs.find(tab=>tab.active).url);
const interruptions=()=>fixture.script('return window.interruptions');
try {
  await fixture.start(site+'/person');
  await control('full_access',{enabled:true});
  await fixture.script('window.interruptions.length=0;document.querySelector("#typing").focus()');

  // Two agents fill in forms at the same time. Neither changes what the person sees.
  const save=async(client,name)=>{
    const opened=await call(client,'navigate',{url:site+'/form'});
    assert.match(opened.page.text,/Name/);
    const started=Date.now();
    const run=await call(client,'run',{steps:[{action:'fill',role:'textbox',name:'Name',value:name},{action:'check',role:'checkbox',name:'Agree',checked:true},{action:'click',role:'button',name:'Save'},{action:'wait_for',selector:'#done',text:'Saved'},{action:'read',selector:'#done'}]});
    assert.equal(run.passage.text,`Saved ${name} true`);
    return Date.now()-started;
  };
  const times=await Promise.all([save(claude,'Ada'),save(codex,'Grace')]);
  assert(Math.max(...times)<4000,`hidden pages slowed the agents down: ${times} ms`);
  const image=await claude.callTool({name:'callisto_browser',arguments:{action:'screenshot',format:'png'}});
  assert.equal(image.content[0].mimeType,'image/png');assert(image.content[0].data.length>1000);

  // Each agent has its own group, and what its page opens stays there.
  const open=async(role,name)=>{
    const {page,feedback}=await call(claude,'run',{steps:[{action:'click',role,name}]});
    const [tab]=page?.opened_tabs ?? feedback.opened_tabs ?? [];
    assert(tab,`${name}: the agent was not told about the new tab`);
    return tab;
  };
  const first=await open('link','Linked page');
  assert.deepEqual(await interruptions(),[]);
  await open('button','Scripted page');await open('button','Sized page');
  await until(async()=>JSON.stringify(await front())===JSON.stringify([site+'/person']));
  const listed=(await call(owner,'browser',{action:'windows_list'})).windows;
  assert.equal(listed.length,1);
  const groups=new Map((await diagnostics()).groups.map(group=>[group.title,group.id]));
  assert.deepEqual([...groups.keys()].sort(),['Callisto · claude-code','Callisto · codex']);
  const members=title=>listed[0].tabs.filter(tab=>tab.groupId===groups.get(title)).map(tab=>new URL(tab.url).pathname).sort();
  assert.deepEqual(members('Callisto · claude-code'),['/form','/linked','/scripted','/sized']);
  assert.deepEqual(members('Callisto · codex'),['/form']);
  await call(claude,'browser',{action:'tab_select',tab_id:first.tab_id});
  assert.match((await call(claude,'snapshot')).text,/Page \/linked/);

  // The browser unloads old tabs. Selecting one loads it again.
  await control('discard_tab',{tab_id:first.tab_id}).catch(()=>{});
  await call(codex,'browser',{action:'tab_select',tab_id:first.tab_id});
  assert.match((await call(codex,'snapshot')).text,/Page \/linked/);
  assert.deepEqual(await front(),[site+'/person']);

  // Browser input works in a hidden tab as well, and its new tabs go to the agent too.
  await call(owner,'navigate',{url:site+'/form'});
  await call(owner,'input',{action:'enable',endpoint:fixture.endpoint});
  const trusted=await call(owner,'run',{steps:[{action:'fill',role:'textbox',name:'Name',value:'Alan'},{action:'click',role:'button',name:'Save'},{action:'wait_for',selector:'#done',text:'Saved Alan'},{action:'click',role:'link',name:'Linked page'},{action:'wait',ms:500}]});
  assert.equal(trusted.trusted,true);assert.equal(trusted.feedback.opened_tabs?.[0].url,site+'/linked');
  assert.deepEqual(await front(),[site+'/person']);

  // The person decides about each site: in the agent, or in the add-on for other hosts.
  await control('ask_sites',{enabled:true});
  const questions=[];
  claude.answer=({params})=>{questions.push(params.message);return {action:params.message.includes('localhost')?'decline':'accept'};};
  assert.match((await call(claude,'navigate',{url:site+'/allowed'})).page.text,/Page \/allowed/);
  await call(claude,'navigate',{url:site+'/again'});
  assert.equal(questions.length,1);assert.match(questions[0],/^Allow claude-code to use 127\.0\.0\.1:\d+ /);
  await refused(claude,'navigate',{url:other+'/no'},/refused agent access to localhost/);
  await refused(claude,'run',{steps:[{action:'read'},{action:'navigate',url:other+'/no'}]},/refused agent access/);
  assert.equal(questions.length,2);
  await refused(claude,'browser',{action:'history_search',query:'a'},/decides about each site/);
  await control('decide_site',{site:`localhost:${port}`});
  await refused(codex,'navigate',{url:other+'/later'},/approval_needed: "localhost/);
  await control('decide_site',{site:`localhost:${port}`,allowed:true});
  assert.match((await call(codex,'navigate',{url:other+'/later'})).page.text,/Page \/later/);
  await control('ask_sites',{enabled:false});

  // A question for the person needs them to see the page.
  await refused(codex,'handoff',{prompt:'Please confirm.',timeout_ms:1000},/timed out/);
  assert.deepEqual(await front(),[other+'/later']);
  console.log(`PASS hidden tabs, groups, opened tabs and site approval in ${fixture.kind} ${fixture.capabilities.browserVersion}; forms took ${times} ms`);
} finally {
  await fixture.close();
  await Promise.all([owner,claude,codex].map(client=>client.close()));
  await exec(binary,['--stop-relay'],{env:environment}).catch(()=>{});
  await rm(state,{recursive:true,force:true});
  server.closeAllConnections();server.close();
}
