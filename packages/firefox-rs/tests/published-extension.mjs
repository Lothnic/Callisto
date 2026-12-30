// People update the add-on and the bridge separately. Run one plan against the
// published add-ons and against the one in this checkout, in owned test profiles.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {promisify} from 'node:util';
import {MCPClient} from '../../../eval/agent-comparison/mcp-client.mjs';
import {ZenFixture} from '../../../eval/agent-comparison/zen-fixture.mjs';
const exec=promisify(execFile),binary=resolve('packages/firefox-rs/target/debug/callisto-firefox-tab-mcp');
// Source commits of the published versions. 0.3.1 is the oldest that the bridge supports.
const published={
  '0.3.1':'dca1195af6553088fbd3910cd4fdded5da64cf2d',
  '0.4.0':'8df6ce1242fd3315e2ac4b4dfad58ebea6838a51'
};

const page=`<!doctype html><title>Compatibility</title>
<form onsubmit="event.preventDefault();result.textContent='Saved '+entry.value+' '+choice.value+' '+accept.checked">
<label>Entry<input id="entry" onkeydown="window.keys=(window.keys||'')+event.key"></label>
<label>Choice<select id="choice"><option value="a">A</option><option value="b">B</option></select></label>
<label>Accept<input id="accept" type="checkbox"></label><button type="submit">Save</button></form>
<button onclick="window.count=(window.count||0)+1">Count</button>
<p id="result">Waiting</p><ul><li class="row">First</li><li class="row">Second</li></ul>`;
const server=createServer((_request,response)=>{response.setHeader('Content-Type','text/html');response.end(page);});
await new Promise(done=>server.listen(0,'127.0.0.1',done));
const url=`http://127.0.0.1:${server.address().port}/`;
const directory=await mkdtemp(join(tmpdir(),'callisto-published-'));

async function verify(name,extension) {
  const state=join(directory,name+'-state');
  await mkdir(state,{mode:0o700});
  const environment={...process.env,CALLISTO_FIREFOX_STATE_DIR:state};
  const client=await new MCPClient(binary,[],environment).initialize();
  const fixture=new ZenFixture(client,{kind:process.env.CALLISTO_TEST_BROWSER||'firefox',extension});
  const call=(op,args={})=>fixture.call('callisto_'+op,args);
  try {
    await fixture.start(url);
    // The fixture turns on trusted input. Most people use the default DOM input.
    for (const mode of ['default','trusted']) {
      await call('input',mode==='default'?{action:'disable'}:{action:'enable',endpoint:fixture.endpoint});
      await fixture.script("entry.value='';choice.value='a';accept.checked=false;result.textContent='Waiting';window.count=0;window.keys=''");
      const button=/\[(ax-\d+)\] button "Count"/.exec((await call('snapshot')).text)[1];
      const run=await call('run',{steps:[
        {action:'click',ref:button},
        {action:'fill',role:'textbox',name:'Entry',value:'Ada'},
        {action:'press',key:'x'},
        {action:'select',role:'combobox',name:'Choice',value:'b'},
        {action:'check',role:'checkbox',name:'Accept',checked:true},
        {action:'hover',role:'button',name:'Save'},
        {action:'submit',role:'textbox',name:'Entry'},
        {action:'wait_for',text:'Saved'},
        {action:'extract',selector:'.row',fields:{label:{}}}
      ]});
      assert.equal(run.completed,9);
      assert.deepEqual(run.extraction.rows,[{label:'First'},{label:'Second'}]);
      assert.equal(await fixture.script('return count'),1);
      assert.match(await fixture.script('return keys'),/x$/);
      assert.equal(await fixture.script('return document.querySelector("#result").textContent'),`Saved Ada${mode==='trusted'?'x':''} b true`);
      const batch=await call('batch',{actions:[{action:'click',role:'button',name:'Count'},{action:'press',key:'y'},{action:'wait_for',selector:'#result'}]});
      assert.match(batch.snapshot.text,/button "Count"/);
      assert.equal(await fixture.script('return count'),2);
    }
    const image=await client.callTool({name:'callisto_screenshot',arguments:{}});
    assert(image.content.some(part=>part.type==='image'),JSON.stringify(image).slice(0,300));
    await call('console',{action:'start'});
    await fixture.script("console.log('compatibility')");
    assert.equal((await call('console',{action:'stop'})).active,false);

    await call('input',{action:'disable'});
    const read={steps:[{action:'click',role:'button',name:'Count'},{action:'read',selector:'#result'}]};
    if (name==='0.3.1') {
      await assert.rejects(()=>call('run',read),/cannot read passages.*No browser action dispatched/);
      assert.equal(await fixture.script('return count'),2);
    } else assert.match((await call('run',read)).passage.text,/^Saved Ada/);
    console.log(`PASS bridge with the ${name} add-on in ${fixture.kind} ${fixture.capabilities.browserVersion}`);
  } finally {
    await fixture.close();
    await client.close();
    await exec(binary,['--stop-relay'],{env:environment}).catch(()=>{});
  }
}

try {
  const results=await Promise.allSettled([
    ...Object.entries(published).map(async ([version,commit])=>{
      const source=join(directory,version),archive=join(directory,version+'.tar');
      await mkdir(source);
      await exec('git',['archive','--output',archive,commit,'packages/firefox-rs/extension']);
      await exec('tar',['-xf',archive,'-C',source]);
      await verify(version,join(source,'packages/firefox-rs/extension'));
    }),
    verify('checkout','packages/firefox-rs/extension')
  ]);
  for (const result of results) if (result.status==='rejected') throw result.reason;
} finally {
  await rm(directory,{recursive:true,force:true});
  server.closeAllConnections();
  server.close();
}
