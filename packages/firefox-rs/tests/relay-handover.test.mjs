// Every host shares one relay that outlives its sessions, so an update has to replace it.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync,mkdtempSync,rmSync,utimesSync} from 'node:fs';
import {connect} from 'node:net';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {MCPClient} from '../../../eval/agent-comparison/mcp-client.mjs';

const built=resolve('packages/firefox-rs/target/debug/callisto-firefox-tab-mcp');

test('an update replaces an idle relay and leaves one that another session uses', async t => {
  const directory=mkdtempSync(join(tmpdir(),'callisto-handover-')),env={...process.env,CALLISTO_FIREFOX_STATE_DIR:join(directory,'state')};
  const runtime=(name,written)=>{const path=join(directory,name);copyFileSync(built,path);utimesSync(path,written,written);return path;};
  const before=runtime('before',1000),after=runtime('after',2000),open=new Set();
  t.after(async()=>{
    for(const client of open)await client.close();
    try{execFileSync(after,['--stop-relay'],{env,timeout:5000,stdio:'ignore'});}catch{}
    rmSync(directory,{recursive:true,force:true});
  });
  const start=async path=>{const client=await new MCPClient(path,[],env).initialize();open.add(client);return client;};
  const close=async client=>{open.delete(client);await client.close();};
  const relay=()=>new Promise((done,fail)=>{
    const socket=connect(join(directory,'state/relay.sock'),()=>socket.write('{"id":0,"method":"relay/status"}\n'));
    socket.once('data',data=>{socket.destroy();done(JSON.parse(data).result);}).once('error',fail);
  });
  const written=async()=>(await relay()).build[3];
  const idle=async()=>{while((await relay()).clients>1)await new Promise(done=>setTimeout(done,20));};
  const outdated=client=>/older Callisto runtime.*--stop-relay/.test(client.initialization.instructions);

  const first=await start(before);
  assert.equal(await written(),1000);
  const second=await start(after);
  assert.equal(await written(),1000);
  assert.equal(outdated(first),false);
  assert.equal(outdated(second),true);
  await close(first);await close(second);await idle();

  const third=await start(after);
  assert.equal(await written(),2000);
  assert.equal(outdated(third),false);
  await close(third);await idle();

  const fourth=await start(before);
  assert.equal(await written(),2000);
  assert.equal(outdated(fourth),false);
  const status=await fourth.callTool({name:'callisto_status',arguments:{}});
  assert.equal(JSON.parse(status.content[0].text).connected,false);
});
