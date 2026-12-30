import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const launcher=fileURLToPath(new URL('./callisto.mjs',import.meta.url));
async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
  try { child.kill('SIGTERM'); await exited; } finally { clearTimeout(timer); }
}
function request(child, method, params) {
  return new Promise((resolve, reject) => {
    let output = '', errors = '';
    const timer = setTimeout(() => reject(new Error(`MCP timeout: ${errors}`)), 10000);
    const fail = error => { clearTimeout(timer); reject(error); };
    child.stderr.on('data', b => errors += b);
    child.once('exit', (code, signal) => fail(new Error(`Launcher exited before an MCP response (${signal ?? code}): ${errors}`)));
    child.on('error', fail);
    child.stdout.on('data', b => {
      output += b;
      if (output.includes('\n')) { clearTimeout(timer); resolve(JSON.parse(output.split('\n')[0])); }
    });
    child.stdin.write(JSON.stringify({jsonrpc:'2.0', id:1, method, params}) + '\n');
  });
}
for(const backend of ['firefox-bidi','zen-bidi']) test(`launcher selects explicit ${backend} input without opening a browser`,async()=>{
  const child=spawn(process.execPath,[launcher,backend],{stdio:['pipe','pipe','pipe']});
  try{
    const result=await request(child,'tools/call',{name:'callisto_capabilities',arguments:{}});
    const caps=JSON.parse(result.result.content[0].text);
    assert.equal(caps.backend,'firefox-bidi');assert.equal(caps.mode,'connected');assert.equal(caps.connected,false);
    assert.equal(caps.capabilities.trustedInput,true);assert.equal(caps.capabilities.extensionSharingControls,false);
  }finally{await stopChild(child);}
});
for(const backend of ['chromium','zen']) test(`launcher forwards ${backend} MCP capabilities`,async()=>{
  const state=mkdtempSync(join(tmpdir(),'callisto-launcher-'));
  const env={...process.env,CALLISTO_FIREFOX_STATE_DIR:state};
  const child=spawn(process.execPath,[launcher,backend],{env,stdio:['pipe','pipe','pipe']});
  try {
    const result=await request(child,'tools/call',{name:'callisto_capabilities',arguments:{}});
    const capabilities=JSON.parse(result.result.content[0].text);
    assert.equal(capabilities.schemaVersion,1);
    assert.equal(capabilities.backend,backend==='zen'?'firefox-extension':'chromium-cdp');
    assert.equal(typeof capabilities.mode,'string');
    assert.equal(typeof capabilities.snapshot,'string');
    assert.equal(typeof capabilities.sessionModel,'string');
    for (const name of ['trustedInput','openShadowRoots','upload','existingTabAdoption','cancellation','handoff','run','extract']) {
      assert.equal(typeof capabilities.capabilities[name], 'boolean', `${backend}: missing boolean capability ${name}`);
    }
    assert.equal(capabilities.capabilities.frames,'same-origin');
    for (const name of ['click','keyboard','fill']) assert.equal(typeof capabilities.input[name], 'string');
    assert.equal(typeof capabilities.input.nativeKeyDefaults, 'boolean');
    if (backend === 'zen') {
      assert.equal(capabilities.capabilities.trustedInput,false);
      assert.equal(capabilities.capabilities.existingTabAdoption,true);
      assert.equal(capabilities.input.nativeKeyDefaults,false);
      assert.equal(capabilities.input.keyboard,'synthetic-dom');
    }
  } finally {
    await stopChild(child);
    if(backend==='zen') spawnSync(fileURLToPath(new URL('../packages/firefox-rs/target/release/callisto-firefox-tab-mcp',import.meta.url)),['--stop-relay'],{env,timeout:5000});
    rmSync(state,{recursive:true,force:true});
  }
});

for (const backend of ['chromium', 'zen']) test(`${backend} exposes the common agent tool names and inputs`, async () => {
  const state = mkdtempSync(join(tmpdir(), 'callisto-contract-'));
  const env = {...process.env, CALLISTO_TOOL_PROFILE:'full', CALLISTO_FIREFOX_STATE_DIR: state};
  const child = spawn(process.execPath, [launcher, backend], {env, stdio:['pipe','pipe','pipe']});
  try {
    const result = await request(child, 'tools/list', {});
    const contract = {
      callisto_capabilities: [], callisto_snapshot: [], callisto_navigate: ['url'],
      callisto_find: ['query'], callisto_scroll: ['delta_y'], callisto_click: ['ref'],
      callisto_fill: ['ref','value'], callisto_press: ['key'], callisto_screenshot: [],
      callisto_close: [], callisto_handoff: ['message'],
      callisto_run: ['steps'], callisto_extract: ['selector','fields'],
    };
    for (const [name, properties] of Object.entries(contract)) {
      const tool = result.result.tools.find(entry => entry.name === name);
      assert.ok(tool, `${backend} lacks ${name}`);
      for (const property of properties) assert.ok(tool.inputSchema.properties?.[property], `${backend} ${name} lacks ${property}`);
    }
  } finally {
    await stopChild(child);
    if (backend === 'zen') spawnSync(fileURLToPath(new URL('../packages/firefox-rs/target/release/callisto-firefox-tab-mcp', import.meta.url)), ['--stop-relay'], {env, timeout:5000});
    rmSync(state, {recursive:true, force:true});
  }
});

test('setup registers a Node path that survives upgrades and the relay state directory', t => {
  const directory=mkdtempSync(join(tmpdir(),'callisto-setup-')),bin=join(directory,'bin'),log=join(directory,'log');
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  mkdirSync(bin);
  // Homebrew and similar tools link a fixed path to a versioned directory.
  symlinkSync(realpathSync(process.execPath),join(bin,'node'));
  for(const host of ['codex','claude','opencode'])writeFileSync(join(bin,host),`#!/bin/sh\necho ${host} "$@" >> '${log}'\n`,{mode:0o755});
  const setup=(host,extra={})=>{
    const env={PATH:bin+':/usr/bin:/bin',HOME:directory,...extra};
    const result=spawnSync(join(bin,'node'),[launcher,'setup','zen',host],{env,encoding:'utf8',timeout:10000});
    assert.equal(result.status,0,result.stderr);return result.stdout;
  };
  const command=`${join(bin,'node')} ${launcher} zen`,state={XDG_STATE_HOME:join(directory,'state')};
  setup('codex',state);setup('claude');setup('opencode');
  assert.deepEqual(readFileSync(log,'utf8').trim().split('\n'),[
    `codex mcp add callisto-zen --env XDG_STATE_HOME=${state.XDG_STATE_HOME} -- ${command}`,
    'claude mcp remove --scope user callisto-zen',
    `claude mcp add --scope user --transport stdio callisto-zen -- ${command}`,
    `opencode mcp add --global callisto-zen -- ${command}`,
  ]);
  const server=JSON.parse(setup('json',state)).mcpServers['callisto-zen'];
  assert.deepEqual([server.command,...server.args].join(' '),command);
  assert.deepEqual(server.env,state);
});
