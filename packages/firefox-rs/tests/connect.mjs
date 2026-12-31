// The way a person sets Callisto up, in an owned Firefox/Zen profile: enter the code, press
// Connect, and confirm the permissions. Every agent then has access, until Stop.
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
const directory=await mkdtemp(join(tmpdir(),'callisto-connect-'));
const environment={...process.env,CALLISTO_FIREFOX_STATE_DIR:directory,CALLISTO_TOOL_PROFILE:'full'};
const server=createServer((request,response)=>{response.setHeader('Content-Type','text/html');response.end(`<title>Page</title><h1>Page ${request.url}</h1><button onclick="this.textContent='Clicked'">Press</button>`);});
await new Promise(done=>server.listen(0,'127.0.0.1',done));
const url=`http://127.0.0.1:${server.address().port}/`;
const connect=()=>new MCPClient(binary,[],environment).initialize();
const first=await connect(),second=await connect();
const call=async(client,op,args={})=>value(await client.callTool({name:'callisto_'+op,arguments:args}));
const refused=async(client,op,args,reason)=>assert.rejects(()=>call(client,op,args),reason);
const fixture=new ZenFixture(first,{kind:process.env.CALLISTO_TEST_BROWSER||'firefox',allowSystemAccess:true});
const press=async selector=>{
  const element=Object.values(await fixture.request(`/session/${fixture.session}/element`,{using:'css selector',value:selector}))[0];
  await fixture.request(`/session/${fixture.session}/element/${element}/click`,{});
};
const access=wanted=>until(async()=>(await call(first,'status')).fullAccess===wanted);
try {
  // The real manifest, and a profile that answers yes to the browser's permission question.
  await fixture.start(url,{person:true});
  const settings=fixture.settingsURL;
  await fixture.request(`/session/${fixture.session}/url`,{url:settings});
  const code=(await call(first,'pair')).code;
  await fixture.script(`document.querySelector('#code').value=${JSON.stringify(code)}`);
  await press('#pair');
  await access(true);
  assert.equal(await until(()=>fixture.script("return document.querySelector('#connection-title').textContent.includes('full access')&&'yes'")),'yes');

  // The person has the settings page open. Agents leave it alone.
  await refused(first,'snapshot',{},/does not allow add-ons/);
  const opened=await call(first,'navigate',{url:url+'first'});
  assert.match(opened.page.text,/Page \/first/);
  assert.equal(await fixture.script('return location.href'),settings);
  // The first agent works behind this page, so it is still the active tab for the second one.
  await refused(second,'snapshot',{},/does not allow add-ons/);
  const run=await call(second,'run',{steps:[{action:'navigate',url:url+'second'},{action:'click',role:'button',name:'Press'},{action:'wait_for',text:'Clicked'},{action:'read'}]});
  assert.match(run.passage.text,/Page \/second/);
  assert.match((await call(first,'snapshot')).text,/Page \/first/);
  assert.match((await call(second,'snapshot')).text,/Clicked/);
  await call(first,'browser',{action:'tab_create'});
  assert.match((await call(first,'navigate',{url:url+'blank'})).page.text,/Page \/blank/);

  // The bridge restarts: access is still there.
  await exec(binary,['--stop-relay'],{env:environment});
  const third=await connect();
  try {
    await until(async()=>(await call(third,'status')).fullAccess);
    assert.match((await call(third,'navigate',{url:url+'third'})).page.text,/Page \/third/);

    // Stop holds, also after a restart and for tabs that an agent asks for by id.
    await fixture.request(`/session/${fixture.session}/window`,{handle:fixture.handle});
    // The page can still show that it reconnects.
    await until(()=>fixture.script("return !document.querySelector('#stop').disabled && !document.querySelector('#access-actions').hidden"));
    await press('#stop');
    await until(async()=>!(await call(third,'status')).fullAccess);
    await refused(third,'navigate',{url},/stopped agent access/);
    await refused(third,'browser',{action:'tabs_list'},/stopped agent access/);
    await exec(binary,['--stop-relay'],{env:environment});
    await until(async()=>(await call(third,'status')).connected);
    await refused(third,'navigate',{url},/stopped agent access/);
    await until(()=>fixture.script("return !document.querySelector('#full-mode').disabled && !document.querySelector('#access-actions').hidden"));
    await press('#full-mode');
    await until(async()=>(await call(third,'status')).fullAccess);
    assert.match((await call(third,'navigate',{url:url+'again'})).page.text,/Page \/again/);
  } finally {await third.close();}
  console.log(`PASS connect once, own tabs, restart and Stop in ${fixture.kind} ${fixture.capabilities.browserVersion}`);
} finally {
  await fixture.close();
  await first.close();await second.close();
  await exec(binary,['--stop-relay'],{env:environment}).catch(()=>{});
  await rm(directory,{recursive:true,force:true});
  server.closeAllConnections();server.close();
}
