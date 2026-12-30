// Frames from other sites and closed shadow roots, in an owned Firefox or Zen test profile.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {promisify} from 'node:util';
import {MCPClient} from '../../../eval/agent-comparison/mcp-client.mjs';
import {ZenFixture} from '../../../eval/agent-comparison/zen-fixture.mjs';
const exec=promisify(execFile),binary=resolve('packages/firefox-rs/target/debug/callisto-firefox-tab-mcp');

// 127.0.0.1 and localhost are different sites, so the browser isolates them from each other.
let port;
const report=`const report=what=>top.postMessage(what,'*');`;
const pages={
  '/':()=>`<!doctype html><title>Shop</title><h1>Checkout</h1>
<div id="modal" style="position:absolute;left:50%;top:40px;transform:translate(-50%,0)">
<iframe id="pay" title="Card payment" src="http://localhost:${port}/pay" width="420" height="300"></iframe></div>
<div style="height:1600px"></div>
<iframe id="low" title="Newsletter" src="http://localhost:${port}/low" width="300" height="120"></iframe>
<div id="host" style="position:absolute;left:10px;top:400px"></div><p id="log" style="position:absolute;top:480px">Waiting</p>
<script>window.heard=[];onmessage=e=>{heard.push(e.data);log.textContent='Heard '+e.data;};
const root=host.attachShadow({mode:'closed'});root.innerHTML='<button>Hidden action</button>';root.querySelector('button').onclick=()=>heard.push('closed shadow');</script>`,
  '/pay':()=>`<!doctype html><title>Pay</title><form onsubmit="event.preventDefault();report('paid '+card.value)"><label>Card number<input id="card" onkeydown="if(event.key==='F2')report('key')"></label><button>Pay now</button></form>
<iframe title="Bank check" src="http://127.0.0.1:${port}/bank" width="300" height="80"></iframe><script>${report}</script>`,
  '/bank':()=>`<!doctype html><title>Bank</title><button onclick="report('approved')">Approve</button><script>${report}</script>`,
  '/low':()=>`<!doctype html><title>Low</title><button onclick="report('subscribed')">Subscribe</button><script>${report}</script>`,
};
const server=createServer((request,response)=>{response.setHeader('Content-Type','text/html');response.end((pages[request.url]??pages['/'])());});
await new Promise(done=>server.listen(0,done));port=server.address().port;
const url=`http://127.0.0.1:${port}/`,state=await mkdtemp(join(tmpdir(),'callisto-frames-'));
const environment={...process.env,CALLISTO_FIREFOX_STATE_DIR:state};
const client=await new MCPClient(binary,[],environment).initialize();
const fixture=new ZenFixture(client,{kind:process.env.CALLISTO_TEST_BROWSER||'firefox'});
const call=(op,args={})=>fixture.call('callisto_'+op,args);
const heard=()=>fixture.script('return heard.splice(0)');
const ref=(text,label)=>{const found=text.split('\n').find(line=>line.includes(`"${label}"`));assert(found,`${label} missing in\n${text}`);return /\[(ax-\d+)\]/.exec(found)[1];};
try {
  await fixture.start(url);
  for (const mode of ['default','trusted']) {
    await fixture.script("scrollTo(0,0);log.textContent='Waiting'");
    await call('input',mode==='default'?{action:'disable'}:{action:'enable',endpoint:fixture.endpoint});
    const {text}=await call('snapshot');
    assert.match(text,/^frame "Card payment" \{frame_id:\d+\}\n  \[ax-\d+\] textbox "Card number"/m);
    assert.match(text,/^  frame "Bank check" \{frame_id:\d+\}\n    \[ax-\d+\] button "Approve"/m);

    // One plan across the page, a frame of another site, a frame inside that and back.
    const run=await call('run',{steps:[
      {action:'fill',ref:ref(text,'Card number'),value:'4242'+mode},
      {action:'press',key:'F2'},
      {action:'submit',ref:ref(text,'Card number')},
      {action:'click',ref:ref(text,'Approve')},
      {action:'click',ref:ref(text,'Hidden action')},
      {action:'click',ref:ref(text,'Subscribe')},
    ]});
    assert.equal(run.completed,6);
    assert.deepEqual(await heard(),['key','paid 4242'+mode,'approved','closed shadow','subscribed']);
    assert.match(run.page.changes,/^\+ .*"Heard subscribed"/m);
    assert.match(run.page.changes,new RegExp(`^\\+ +\\[ax-\\d+\\] textbox "Card number" =4242${mode}$`,'m'));

    // The page covers the frame, which only the parent document can see.
    await fixture.script("scrollTo(0,0);modal.insertAdjacentHTML('beforeend','<div id=cover style=\"position:absolute;inset:0;background:#333\"></div>')");
    await assert.rejects(call('click',{ref:ref(text,'Approve')}),/Frame is covered/);
    assert.deepEqual(await heard(),[]);
    await fixture.script("cover.remove()");
    assert.equal((await call('click',{ref:ref(text,'Approve')})).completed,true);
    assert.deepEqual(await heard(),['approved']);
    await fixture.script("modal.style.transform='scale(.9)'");
    await assert.rejects(call('click',{ref:ref(text,'Approve')}),/Scaled or rotated/);
    await fixture.script("modal.style.transform='translate(-50%,0)'");
    console.log(`PASS frames with ${mode} input`);
  }

  // A ref must not survive the document it came from.
  const before=ref((await call('snapshot')).text,'Pay now');
  await fixture.script("pay.src=pay.src+'?again'");
  await new Promise(done=>setTimeout(done,700));
  await assert.rejects(call('click',{ref:before}),/stale reference/);
  assert.match((await call('snapshot')).text,/"Card payment"/);
  console.log('PASS a frame that navigated needs new refs');

  // Sharing ends in every frame.
  const last=ref((await call('snapshot')).text,'Subscribe');
  await call('close');
  await assert.rejects(call('click',{ref:last}),/no access to a tab/);
  assert.deepEqual(await heard(),[]);
  console.log(`PASS frames in ${fixture.kind} ${fixture.capabilities.browserVersion}`);
} finally {
  await fixture.close();await client.close();
  await exec(binary,['--stop-relay'],{env:environment});
  await rm(state,{recursive:true,force:true});server.close();
}
