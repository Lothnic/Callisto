const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function fixture(executeScript = async () => {}, siteAccess = false, saved = {}, clock = Date) {
  let listener, updateListener, removeListener, domListener, commitListener, focusListener, permissionListener, grantListener, connectListener, targetListener, createdListener, activatedListener;
  const messages = [];
  class Socket {
    static OPEN = 1;
    constructor() { this.readyState = 0; Socket.last = this; }
    send(message) { messages.push(JSON.parse(message)); }
    close() { this.readyState = 3; this.onclose?.(); }
    open() { this.readyState = 1; this.onopen(); }
    receive(data) { return this.onmessage({data:JSON.stringify(data)}); }
  }
  const browser = {
    storage:{local:{get:async () => ({...saved}),set:async values => {Object.assign(saved,values);},remove:async key => {delete saved[key];}}},
    webNavigation:{getAllFrames:async()=>[{frameId:0,parentFrameId:-1},{frameId:7,parentFrameId:0}],onDOMContentLoaded:{addListener(fn){domListener=fn;}},onCommitted:{addListener(fn){commitListener=fn;}},onCreatedNavigationTarget:{addListener(fn){targetListener=fn;}}},
    windows:{get:async()=>({}),update:async()=>{},onFocusChanged:{addListener(fn){focusListener=fn;}}},
    runtime:{onMessage:{addListener(fn) { listener = fn; }},onConnect:{addListener(fn){connectListener=fn;}}},
    browserAction:{setBadgeText:async () => {}},
    permissions:{contains:async () => siteAccess,onRemoved:{addListener(fn){permissionListener=fn;}},onAdded:{addListener(fn){grantListener=fn;}}},
    tabs:{
      query:async () => [{id:42,active:true,windowId:1}],
      get:async id=>({id,active:true,windowId:1}),
      executeScript,
      update:async id=>({id,active:true,windowId:1}),
      sendMessage:async (_id, m) => { if (m.type === 'action') return {value:{ok:true}}; return {value:true}; },
      onCreated:{addListener(fn){createdListener=fn;}},onActivated:{addListener(fn){activatedListener=fn;}},
      onRemoved:{addListener(fn){removeListener=fn;}}, onUpdated:{addListener(fn){ updateListener = fn; }}
    }
  };
  const context = vm.createContext({browser,crypto:require('node:crypto').webcrypto,WebSocket:Socket,setTimeout,clearTimeout,URL,Date:clock});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../extension/browser-control.js'),'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../extension/network.js'),'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../extension/background.js'),'utf8'), context);
  return {listener,updateListener,tabCreated:tab=>createdListener(tab),tabActivated:event=>activatedListener(event),tabTargeted:event=>targetListener(event),domListener,commitListener,Socket,messages,browser,tabRemoved:id=>removeListener?.(id),focusChanged:id=>focusListener?.(id),permissionsRemoved:p=>permissionListener?.(p),permissionsAdded:()=>grantListener(),connected:port=>connectListener(port)};
}
const code = `127.0.0.1:1234#${'a'.repeat(64)}`;

// Values from the add-on's own context have other prototypes.
const plain=value=>JSON.parse(JSON.stringify(value));

test('a runtime without the session protocol is rejected instead of silently sharing targets',async()=>{
  const saved={};const {listener,Socket}=fixture(async()=>{},false,saved);
  const pairing=listener({type:'pair',code});await new Promise(setImmediate);
  Socket.last.open();await Socket.last.receive({type:'paired',protocol:1});
  assert.match((await pairing).message,/protocol mismatch/);
  assert.equal(saved.callistoPairing,undefined);
});

test('agent sessions keep distinct tabs and cannot retarget or release each other',async()=>{
  const {listener,Socket,messages,browser}=fixture(async()=>{},true);
  browser.tabs.get=async id=>({id,active:true,windowId:id===42?1:2});
  browser.tabs.query=async options=>[{id:options?.windowId===2?43:42,active:true,windowId:options?.windowId||1}];
  const targets=[];
  browser.tabs.sendMessage=async(id,message)=>{if(message.type==='action'){targets.push(id);return {value:{tab:id}};}return {value:true};};
  const ws=await pairFixture({listener,Socket});
  await ws.receive({id:1,session:101,method:'snapshot'});
  assert.equal(messages.at(-1).result.tab,42);
  await ws.receive({id:2,session:202,method:'browser',value:JSON.stringify({action:'tab_select',tab_id:43})});
  assert(!messages.at(-1).error);
  await ws.receive({id:3,session:101,method:'snapshot'});
  assert.equal(messages.at(-1).result.tab,42);
  await ws.receive({id:4,session:202,method:'browser',value:JSON.stringify({action:'tab_select',tab_id:42})});
  assert.match(messages.at(-1).error,/owned by another agent/);
  await ws.receive({id:5,session:202,method:'release_session'});
  await ws.receive({id:6,session:101,method:'status'});
  assert.equal(messages.at(-1).result.sharing,true);
  await listener({type:'stop'});
  await ws.receive({id:7,session:101,method:'status'});
  assert.equal(messages.at(-1).result.sharing,false);
  assert.deepEqual(targets,[42,42]);
});

test('pairing requires server confirmation and stop prevents further sharing', async () => {
  const {listener,Socket,messages} = fixture();
  const connecting = listener({type:'pair',code});
  await new Promise(setImmediate);
  const ws = Socket.last;
  ws.open();
  assert.equal(messages[0].type,'pair');
  assert.match((await listener({type:'share'})).message,/Connect first/);
  await ws.receive({type:'paired',protocol:2});
  assert.match((await connecting).message,/Connected/);
  assert.match((await listener({type:'share'})).message,/shared/);
  await ws.receive({id:1,method:'status'});
  assert.match(messages.at(-1).result.lease_id,/^[0-9]+$/);
  const {lease_id,...publicStatus}=messages.at(-1).result;
  assert.deepEqual(publicStatus,{connected:true,fullAccess:false,execution:{mode:'shared-tab',focusPolicy:'user-controlled',paused:false},sharing:true,active:true,ready:true,continuous:false,browserAccess:false,capabilities:{trustedInput:false,trustedBinding:true,frames:'all',playwrightExecution:false,run:true,extract:true,snapshotPagination:true,runFormControls:true,selectorWait:true,targetedObservation:true,networkInspection:true,backgroundWindow:true,fullBrowserControl:true,canonicalActions:true,focusedSnapshot:true,scopedDiff:true,shortRefs:true,drag:true,recording:true,demonstration:true,namedTabs:true,hiddenTabs:true,siteApproval:true}});
  await listener({type:'stop'});
  const {connected,shared_tabs}=await listener({type:'ui-status'});assert.deepEqual({connected,shared_tabs},{connected:true,shared_tabs:0});
});

test('a rejected connection reports an error instead of claiming success', async () => {
  const {listener,Socket} = fixture();
  const connecting = listener({type:'pair',code});
  await new Promise(setImmediate);
  Socket.last.open();
  Socket.last.close();
  assert.match((await connecting).message,/rejected or connection closed/i);
});

test('stopping while injection is in progress does not leave a shared tab', async () => {
  let finishInjection;
  const {listener,Socket} = fixture(() => new Promise(resolve => { finishInjection = resolve; }));
  await connect({listener,Socket});
  const sharing = listener({type:'share'});
  await new Promise(setImmediate);
  await listener({type:'stop'});
  finishInjection();
  assert.match((await sharing).message,/stopped while the tab was being prepared/i);
  const {connected,shared_tabs}=await listener({type:'ui-status'});assert.deepEqual({connected,shared_tabs},{connected:true,shared_tabs:0});
});

test('navigation is denied without optional permission', async () => {
  const {listener,Socket,messages} = fixture();
  await pairFixture({listener,Socket});
  await Socket.last.receive({id:4,method:'navigate',value:'https://example.com'});
  assert.match(messages.at(-1).error,/needs access to websites/);
});

test('with optional permission, a shared tab reconnects after navigation', async () => {
  const {listener,updateListener,Socket,messages} = fixture(async () => {},true);
  await pairFixture({listener,Socket});
  await Socket.last.receive({id:4,method:'navigate',value:'https://example.com'});
  assert.equal(messages.at(-1).result.navigationStarted,true);
  updateListener(42,{status:'loading'});
  await Socket.last.receive({id:5,method:'status'});
  assert.equal(messages.at(-1).result.ready,false);
  updateListener(42,{status:'complete'});
  await new Promise(setImmediate);
  await Socket.last.receive({id:6,method:'status'});
  assert.equal(messages.at(-1).result.ready,true);
});

 test('browser-wide tools refuse access before permission is granted', async () => {
  const {listener,Socket,messages} = fixture();
  await connect({listener,Socket});
  await Socket.last.receive({id:4,method:'browser',value:JSON.stringify({action:'tabs_list'})});
  assert.match(messages.at(-1).error,/needs full access/);
 });
 test('browser-wide tab discovery works with permission and no shared page', async () => {
  const {listener,Socket,messages} = fixture(async () => {},true);
  await connect({listener,Socket});
  await Socket.last.receive({id:4,method:'browser',value:JSON.stringify({action:'tabs_list'})});
  assert.equal(messages.at(-1).result.tabs[0].id,42);
 });

test('saved browser pairing reconnects after extension startup without another code', async () => {
 const saved={callistoPairing:code};
 const {Socket,listener,messages}=fixture(async () => {},false,saved);
 await new Promise(setImmediate);
 assert(Socket.last);
 Socket.last.open(); await Socket.last.receive({type:'paired',protocol:2});
 assert.equal(messages[0].token,'a'.repeat(64));
 assert.equal((await listener({type:'ui-status'})).connected,true);
 await listener({type:'forget'});
 assert.equal(saved.callistoPairing,undefined);
 assert.equal((await listener({type:'ui-status'})).connected,false);
});

test('successful click navigation is not mistaken for revoked sharing', async () => {
 const {listener,Socket,messages,updateListener,browser} = fixture(async () => {},true);
 await pairFixture({listener,Socket});
 browser.tabs.sendMessage=async (_id,m)=>{
  if(m.type==='action' && m.method==='click') { updateListener(42,{status:'loading'});return {value:{completed:true}}; }
  return {value:true};
 };
 await Socket.last.receive({id:80,method:'click',ref:'ax-1'});
 assert.equal(messages.at(-1).error,undefined);
 assert.equal(messages.at(-1).result.navigationStarted,true);
});

test('user revocation is still rejected when an action acknowledges completion',async()=>{
 const {listener,Socket,messages,browser}=fixture(async()=>{},true);
 await pairFixture({listener,Socket});
 browser.tabs.sendMessage=async(_id,m)=>{if(m.type==='action'){await listener({type:'stop'});return {value:{completed:true}};}return {value:true}};
 await Socket.last.receive({id:90,method:'click',ref:'ax-1'});
 assert.match(messages.at(-1).error,/sharing changed during the action/i);
});
test('batch returns one final snapshot and refuses to continue after revocation',async()=>{
 const {listener,Socket,messages,browser}=fixture(async()=>{},true);
 await pairFixture({listener,Socket});
 await Socket.last.receive({id:92,method:'batch',value:JSON.stringify([{action:'fill_role',role:'textbox',name:'Search',value:'demo'},{action:'submit_role',role:'textbox',name:'Search'}])});
 assert.equal(messages.at(-1).result.completed,2);assert(messages.at(-1).result.snapshot);
 let actions=0;browser.tabs.sendMessage=async(_id,m)=>{if(m.type==='action'){actions++;await listener({type:'stop'});return {value:{completed:true}}}return {value:true}};
 await Socket.last.receive({id:93,method:'batch',value:JSON.stringify([{action:'click_ref',ref:'ax-1'},{action:'click_ref',ref:'ax-2'}])});
 assert.match(messages.at(-1).error,/Run stopped at step 1/);assert.equal(actions,1);
});

test('control stays within the selected window when another window is focused',async()=>{
 const {listener,Socket,messages,browser}=fixture(async()=>{},true);
 await pairFixture({listener,Socket});
 browser.tabs.query=async options=>options.windowId===1?[{id:42,active:true,windowId:1}]:[{id:99,active:true,windowId:2}];
 await Socket.last.receive({id:94,method:'click',ref:'ax-1'});assert.equal(messages.at(-1).error,undefined);
});
test('initial about:blank navigation is retried before sharing',async()=>{
 let attempts=0;const {listener,Socket,browser}=fixture(async()=>{if(++attempts===1)throw new Error('Missing host permission for the tab')},true);
 await connect({listener,Socket});
 browser.tabs.get=async id=>({id,active:true,windowId:1,url:'about:blank',status:'loading'});
 assert.match((await listener({type:'share'})).message,/tab is shared/);assert.equal(attempts,2);
});


test('a page that finishes loading right after a failed attempt is still shared',async()=>{
  // The first attempt meets the blank page of a new tab. The page is there when the add-on looks.
  let attempts=0;const f=fixture(async()=>{if(++attempts===1)throw new Error('Missing host permission for the tab');});
  f.browser.tabs.get=async id=>({id,active:true,windowId:1,status:'complete',url:'https://example.test/'});
  await connect(f);
  assert.match((await f.listener({type:'share'})).message,/shared/);assert.equal(attempts,2);
});

test('a page that does not allow add-ons is refused without a long wait',async()=>{
  let attempts=0;const f=fixture(async()=>{attempts++;throw new Error('Missing host permission for the tab');});
  f.browser.tabs.get=async id=>({id,active:true,windowId:1,status:'complete',url:'https://addons.mozilla.org/'});
  await connect(f);
  assert.match((await f.listener({type:'share'})).message,/Missing host permission/);assert(attempts<=2,`${attempts} attempts`);
});

test('nested extraction respects the enclosing absolute deadline', async()=>{
  let now=0, page=0, clicks=0;
  const {listener,Socket,messages,browser}=fixture(async()=>{},true,{}, {now:()=>now});
  await pairFixture({listener,Socket});
  browser.tabs.sendMessage=async(_id,message)=>{
    if(message.type!=='action')return {value:true};
    const args=JSON.parse(message.value);
    if(args.action==='extract'){now+=100;return {value:{rows:[{page}],has_next:true,omitted:false}};}
    if(args.action==='click_next'){clicks++;page++;now+=2500;return {value:{clicked:true}};}
    return {value:{}};
  };
  await Socket.last.receive({id:200,method:'run',value:JSON.stringify({steps:[{action:'extract',spec:{selector:'.row',fields:{page:{}},paginate:{next:'#next',max_pages:25}}}]})});
  assert.match(messages.at(-1).error,/deadline|budget|within 5 seconds/i);
  assert(clicks<24, 'no new pager clicks after the enclosing deadline');
});


test('revocation during window lookup prevents window closure',async()=>{
  const {listener,Socket,browser,messages}=fixture(async()=>{},true);
  await pairFixture({listener,Socket});
  let release; let entered;
  const started=new Promise(resolve=>{entered=resolve;});
  browser.tabs.query=async options=>{if(options?.windowId===9){entered();await new Promise(resolve=>{release=resolve;});return [];}return [{id:42,active:true,windowId:1}];};
  let removed=false;browser.windows={remove:async()=>{removed=true;}};
  const pending=Socket.last.receive({id:300,method:'browser',value:JSON.stringify({action:'window_close',window_id:9})});
  await started;await listener({type:'stop'});release();await pending;
  assert.equal(removed,false);assert.match(messages.at(-1).error,/ownership changed/i);
});

test('failed tab sharing releases its reservation',async()=>{
  const {listener,Socket,browser,messages}=fixture(async id=>{if(id===43)throw new Error('Missing host permission');},true);
  await connect({listener,Socket});
  await Socket.last.receive({id:301,session:101,method:'browser',value:JSON.stringify({action:'tab_select',tab_id:43})});
  assert.match(messages.at(-1).error,/Missing host permission/);
  let closed=false;browser.tabs.remove=async()=>{closed=true;};
  await Socket.last.receive({id:302,session:202,method:'browser',value:JSON.stringify({action:'tab_close',tab_id:43})});
  assert.equal(closed,true);
});

test('run batches form controls and waits in the document with an absolute deadline',async()=>{
  const {listener,Socket,messages,browser}=fixture(async()=>{},true);
  await pairFixture({listener,Socket});
  const commands=[];
  browser.tabs.sendMessage=async(_id,message)=>{commands.push(message);return {value:{completed:true,matched:true}};};
  const steps=[
    {action:'select_role',role:'combobox',name:'Status',value:'complete'},
    {action:'check_ref',ref:'ax-2',checked:true},
    {action:'hover_role',role:'button',name:'Menu'},
    {action:'submit_role',role:'textbox',name:'Search'},
    {action:'wait_for',selector:'.row',state:'visible',timeout_ms:1000},
    {action:'wait_for',text:'long '.repeat(60).trim(),timeout_ms:1000},
  ];
  const before=Date.now();
  await Socket.last.receive({id:303,method:'run',value:JSON.stringify({steps})});
  assert.equal(messages.at(-1).error,undefined);
  assert.equal(messages.at(-1).result.completed,steps.length);
  assert.deepEqual(commands.map(m=>JSON.parse(m.value).action),['select','check','hover','submit','wait_for','wait_for','feedback']);
  assert(commands.every(m=>m.deadline>=before && m.deadline<=Date.now()+50000));
  assert.equal(new Set(commands.slice(0,4).map(m=>m.deadline)).size,1);
  assert(commands.slice(4,6).every(m=>m.deadline<=Date.now()+1000));
});

test('run rejects invalid waits before dispatching subsequent actions',async()=>{
  const {listener,Socket,messages,browser}=fixture(async()=>{},true);
  await pairFixture({listener,Socket});
  let dispatched=0;browser.tabs.sendMessage=async()=>{dispatched++;return {value:{completed:true}};};
  for(const ms of [undefined,0,-1,1.5,6000,'20']){
    await Socket.last.receive({id:304,method:'run',value:JSON.stringify({steps:[{action:'wait',ms},{action:'click_ref',ref:'ax-1'}]})});
    assert.match(messages.at(-1).error,/Run stopped at step 1.*integer ms/);
  }
  assert.equal(dispatched,0);
});

test('read-only wait resumes across navigation without extending its deadline',async()=>{
  const {listener,Socket,messages,browser,updateListener,domListener}=fixture(async()=>{},true);
  await pairFixture({listener,Socket});
  const waits=[];
  browser.tabs.sendMessage=async(_id,message)=>{
    if(message.type!=='action')return {value:true};
    waits.push(message);
    if(waits.length===1){
      updateListener(42,{status:'loading'});domListener({tabId:42,frameId:0});
      await new Promise(setImmediate);
      throw new Error('The document unloaded');
    }
    return {value:{matched:true}};
  };
  await Socket.last.receive({id:305,method:'run',value:JSON.stringify({steps:[{action:'wait_for',selector:'#result',timeout_ms:1000}]})});
  assert.equal(messages.at(-1).error,undefined);
  assert.equal(messages.at(-1).result.completed,1);
  const waitCommands=waits.filter(message=>JSON.parse(message.value).action==='wait_for');
  assert.equal(waitCommands.length,2);
  assert.equal(waitCommands[0].deadline,waitCommands[1].deadline);
});


test('release revokes all frames and frame navigation requires explicit reselection',async()=>{
 const {listener,Socket,messages,browser,commitListener}=fixture(async()=>{},true);
 await pairFixture({listener,Socket});
 await Socket.last.receive({id:401,method:'frame',value:JSON.stringify({frame_id:7})});
 commitListener({tabId:42,frameId:7});
 await Socket.last.receive({id:402,method:'snapshot'});assert.match(messages.at(-1).error,/selected frame navigated/);
 await Socket.last.receive({id:403,method:'frame',value:JSON.stringify({frame_id:7})});assert.equal(messages.at(-1).error,undefined);
 const revoked=[];browser.tabs.sendMessage=async(id,message,options)=>{if(message.type==='revoke')revoked.push(options.frameId);return {value:true};};
 await listener({type:'stop'});assert.deepEqual(revoked.sort(),[0,7]);
});

function backgroundFixture(){
 const f=fixture(async()=>{},true);
 const tabs=new Map([[42,{id:42,windowId:1,index:0,active:true,pinned:false,cookieStoreId:'firefox-container-5',url:'https://example.test/form'}],[99,{id:99,windowId:1,index:1,active:false,pinned:false}]]);
 const windows=new Map([[1,{id:1,focused:true,state:'normal'}]]),changes=[];
 f.browser.permissions.contains=async request=>!request.permissions?.some(p=>['cookies','history','bookmarks','downloads'].includes(p));
 f.browser.tabs.get=async id=>{if(!tabs.has(id))throw Error('Tab gone');return {...tabs.get(id)};};
 f.browser.tabs.query=async q=>[...tabs.values()].filter(t=>(q?.windowId===undefined||t.windowId===q.windowId)&&(!q?.active||t.active)&&(!q?.currentWindow||windows.get(t.windowId)?.focused)).map(t=>({...t}));
 f.browser.tabs.update=async(id,opts)=>{changes.push({type:'tab',id,...opts});const t=tabs.get(id);if(opts.active)for(const other of tabs.values())if(other.windowId===t.windowId)other.active=false;Object.assign(t,opts);return {...t};};
 f.browser.tabs.create=async opts=>{changes.push({type:'create-tab',...opts});const t={id:100,windowId:opts.windowId,active:opts.active,pinned:false};tabs.set(100,t);return t;};
 f.browser.windows={
  get:async id=>({...windows.get(id)}),
  create:async opts=>{changes.push({type:'create-window',...opts});const t=tabs.get(opts.tabId);t.windowId=9;t.active=true;if(tabs.has(99))tabs.get(99).active=true;const win={id:9,focused:false,state:'normal'};windows.set(9,win);return {...win,tabs:[{...t}]};},
  update:async(id,opts)=>{changes.push({type:'window',id,...opts});if(opts.focused){for(const w of windows.values())w.focused=false;Object.assign(windows.get(id),opts);f.focusChanged(id);}return {...windows.get(id)};},
 };
 const sent=[];f.browser.tabs.sendMessage=async(id,m)=>{sent.push({id,...m});return m.type==='action'?{value:{tab:id}}:{value:true};};
 return {...f,tabs,windows,changes,sent};
}
async function connect(f){const pairing=f.listener({type:'pair',code});await new Promise(setImmediate);const ws=f.Socket.last;ws.open();await ws.receive({type:'paired',protocol:2});await pairing;return ws;}
async function pairFixture(f){const ws=await connect(f);await f.listener({type:'share'});return ws;}

function fullAccessFixture(){
 const f=backgroundFixture();f.browser.permissions.contains=async()=>true;
 let nextTab=100,nextWindow=10;
 f.browser.tabs.show=async id=>{f.changes.push({type:'show',id});f.tabs.get(id).hidden=false;};
 f.browser.tabs.create=async opts=>{
  const t={id:nextTab++,windowId:opts.windowId??1,active:opts.active!==false,pinned:false,cookieStoreId:opts.cookieStoreId??'firefox-default',url:opts.url,openerTabId:opts.openerTabId};
  if(t.active)for(const other of f.tabs.values())if(other.windowId===t.windowId)other.active=false;
  f.tabs.set(t.id,t);f.changes.push({type:'create-tab',...opts});return {...t};
 };
 f.browser.tabs.remove=async id=>{f.tabs.delete(id);};
 f.browser.tabs.move=async(id,opts)=>{f.changes.push({type:'move',id,...opts});Object.assign(f.tabs.get(id),{windowId:opts.windowId});};
 f.groups=new Map();let nextGroup=500;
 f.browser.tabs.group=async({tabIds,groupId,createProperties})=>{
  groupId??=nextGroup++;if(!f.groups.has(groupId))f.groups.set(groupId,{id:groupId,windowId:createProperties.windowId});
  for(const id of tabIds)f.tabs.get(id).groupId=groupId;return groupId;
 };
 f.browser.tabGroups={
  get:async id=>{if(!f.groups.has(id))throw Error('Group gone');return {...f.groups.get(id)};},
  query:async({windowId})=>[...f.groups.values()].filter(group=>group.windowId===windowId).map(group=>({...group})),
  update:async(id,opts)=>Object.assign(f.groups.get(id),opts),
 };
 f.browser.windows.getAll=async()=>[...f.windows.values()];
 const moveTab=f.browser.windows.create;
 f.browser.windows.create=async opts=>{
  if(opts.tabId!==undefined)return moveTab(opts);
  const w={id:nextWindow++,focused:true,state:'normal'};f.windows.set(w.id,w);
  const tab=await f.browser.tabs.create({url:opts.url,windowId:w.id,active:true,cookieStoreId:opts.cookieStoreId});return {...w,tabs:[tab]};
 };
 return f;
}

test('full browser control requires a connected user grant and cannot be enabled by agent actions',async()=>{
 const f=fullAccessFixture();
 assert.match((await f.listener({type:'full-access',enabled:true})).message,/Connect the runtime/);
 const ws=await pairFixture(f);f.browser.permissions.contains=async()=>false;
 assert.match((await f.listener({type:'full-access',enabled:true})).message,/Allow the permissions/);
 await ws.receive({id:1,method:'browser',value:JSON.stringify({action:'full-access',enabled:true})});
 assert.match(f.messages.at(-1).error,/Unsupported browser action/);
 assert.equal((await f.listener({type:'ui-status'})).full_access,false);
});

test('full mode adopts the active page, selects pinned hidden tabs and shares new tabs automatically',async()=>{
 const f=fullAccessFixture(),ws=await pairFixture(f);
 assert.match((await f.listener({type:'full-access',enabled:true})).message,/can now use your browser/);
 await ws.receive({id:1,session:101,method:'status'});assert.equal(f.messages.at(-1).result.fullAccess,true);assert.equal(f.messages.at(-1).result.sharing,false);
 await ws.receive({id:2,session:101,method:'snapshot'});assert.equal(f.messages.at(-1).result.tab,42);
 f.tabs.get(99).pinned=true;f.tabs.get(99).hidden=true;
 await ws.receive({id:3,session:101,method:'browser',value:JSON.stringify({action:'tab_select',tab_id:99})});assert.equal(f.messages.at(-1).result.shared,true);
 await ws.receive({id:4,session:101,method:'snapshot'});assert.equal(f.messages.at(-1).result.tab,99);
 assert.equal(f.tabs.get(99).hidden,true);assert.equal(f.tabs.get(42).active,true);
 f.windows.set(2,{id:2,focused:false,state:'minimized'});
 await ws.receive({id:5,session:101,method:'browser',value:JSON.stringify({action:'tab_create',window_id:2,url:'https://example.test/new'})});
 const created=f.messages.at(-1).result;assert.equal(created.shared,true);assert.equal(created.windowId,2);
 await ws.receive({id:6,session:101,method:'snapshot'});assert.equal(f.messages.at(-1).result.tab,created.id);
 assert.equal(f.windows.get(2).state,'minimized');assert.equal(f.windows.get(2).focused,false);
 await ws.receive({id:7,session:101,method:'browser',value:JSON.stringify({action:'window_create',url:'https://example.test/window'})});
 const window=f.messages.at(-1).result;assert.equal(window.shared,true);
 await ws.receive({id:8,session:101,method:'snapshot'});assert.equal(f.messages.at(-1).result.tab,window.tabs[0].id);
});

test('a new window that repeats tabs of other windows shares the active one',async()=>{
 const f=fullAccessFixture(),ws=await pairFixture(f);await f.listener({type:'full-access',enabled:true});
 const create=f.browser.windows.create;
 f.browser.windows.create=async options=>{
  const window=await create(options);
  const copy={id:77,active:false,windowId:window.id,url:'about:blank'};f.tabs.set(77,copy);
  return {...window,tabs:[copy,...window.tabs]};
 };
 await ws.receive({id:1,session:101,method:'browser',value:JSON.stringify({action:'window_create',url:'https://example.test/window'})});
 const {shared,tabs}=f.messages.at(-1).result;assert.equal(shared,true);
 await ws.receive({id:2,session:101,method:'snapshot'});assert.equal(f.messages.at(-1).result.tab,tabs.find(tab=>tab.active).id);
});

test('a command that arrives while the pairing is saved waits for it',async()=>{
 const f=fixture();let saved;
 f.browser.storage.local.set=()=>new Promise(done=>{saved=done;});
 const pairing=f.listener({type:'pair',code});await new Promise(setImmediate);
 const ws=f.Socket.last;ws.open();
 const confirmed=ws.receive({type:'paired',protocol:2}),command=ws.receive({id:1,method:'status'});
 await new Promise(setImmediate);assert.equal(f.messages.length,1);
 saved();await Promise.all([pairing,confirmed,command]);
 assert.equal(f.messages.at(-1).result.connected,true);
});

test('full mode keeps working in its tab behind the tab a human switched to',async()=>{
 const f=fullAccessFixture(),ws=await pairFixture(f);await f.listener({type:'full-access',enabled:true});
 await ws.receive({id:1,session:101,method:'snapshot'});
 f.tabs.get(42).active=false;f.tabs.get(99).active=true;
 await ws.receive({id:2,session:101,method:'snapshot'});
 assert.equal(f.messages.at(-1).result.tab,42);assert.equal(f.tabs.get(42).active,false);assert.equal(f.tabs.get(99).active,true);
});

test('full mode creates blank tabs without retaining the previous page as an action target',async()=>{
 const f=fullAccessFixture(),ws=await pairFixture(f);await f.listener({type:'full-access',enabled:true});
 await ws.receive({id:1,method:'snapshot'});
 await ws.receive({id:2,method:'browser',value:JSON.stringify({action:'tab_create'})});
 const blank=f.messages.at(-1).result;assert.equal(blank.url,'about:blank');assert.equal(blank.shared,false);
 await ws.receive({id:3,method:'status'});assert.equal(f.messages.at(-1).result.sharing,false);
 await ws.receive({id:4,method:'browser',value:JSON.stringify({action:'tab_navigate',tab_id:blank.id,url:'https://example.test/loaded'})});assert.equal(f.messages.at(-1).result.shared,true);
 await ws.receive({id:5,method:'snapshot'});assert.equal(f.messages.at(-1).result.tab,blank.id);
});

test('activation works for a protected tab without claiming page access',async()=>{
 const f=fullAccessFixture(),ws=await pairFixture(f);await f.listener({type:'full-access',enabled:true});
 f.tabs.get(99).url='about:addons';f.browser.tabs.executeScript=async id=>{if(id===99)throw Error('Missing host permission for the tab');};
 await ws.receive({id:1,method:'browser',value:JSON.stringify({action:'tab_activate',tab_id:99})});
 assert.equal(f.messages.at(-1).result.id,99);assert.equal(f.messages.at(-1).result.shared,false);
 await ws.receive({id:2,method:'snapshot'});assert.match(f.messages.at(-1).error,/does not allow add-ons/);
 await ws.receive({id:3,method:'browser',value:JSON.stringify({action:'tab_select',tab_id:42})});assert.equal(f.messages.at(-1).result.shared,true);
});

test('Stop cancels an in-progress automatic attachment and disables later automatic access',async()=>{
 const f=fullAccessFixture(),ws=await pairFixture(f);await f.listener({type:'full-access',enabled:true});
 let release,entered;const pending=new Promise(resolve=>{entered=resolve;});
 f.browser.tabs.executeScript=async()=>{entered();await new Promise(resolve=>{release=resolve;});};
 const work=ws.receive({id:1,method:'snapshot'});await pending;
 await f.listener({type:'stop'});release();await work;assert.ok(f.messages.at(-1).error);
 await ws.receive({id:2,method:'snapshot'});assert.match(f.messages.at(-1).error,/stopped agent access/);
 assert.equal((await f.listener({type:'ui-status'})).full_access,false);
});

test('Stop during full-mode permission lookup cannot enable access afterward',async()=>{
 const f=fullAccessFixture();await pairFixture(f);let release,entered;
 const pending=new Promise(resolve=>{entered=resolve;});
 f.browser.permissions.contains=async()=>{entered();return new Promise(resolve=>{release=resolve;});};
 const work=f.listener({type:'full-access',enabled:true});await pending;
 await f.listener({type:'stop'});release(true);assert.match((await work).message,/cancelled/);
 f.browser.permissions.contains=async()=>true;assert.equal((await f.listener({type:'ui-status'})).full_access,false);
});

test('Stop while the full-mode badge updates cannot report a successful grant',async()=>{
 const f=fullAccessFixture();await pairFixture(f);let release,entered;
 const pending=new Promise(resolve=>{entered=resolve;});
 f.browser.browserAction.setBadgeText=async({text})=>{if(text==='ALL'){entered();await new Promise(resolve=>{release=resolve;});}};
 const work=f.listener({type:'full-access',enabled:true});await pending;
 await f.listener({type:'stop'});release();assert.match((await work).message,/cancelled/);
 assert.equal((await f.listener({type:'ui-status'})).full_access,false);
});

test('full-mode explicit tab selection transfers an existing agent lease before control',async()=>{
 const f=fullAccessFixture(),ws=await pairFixture(f);await f.listener({type:'full-access',enabled:true});
 await ws.receive({id:1,session:101,method:'snapshot'});
 await ws.receive({id:2,session:202,method:'browser',value:JSON.stringify({action:'tab_select',tab_id:42})});assert.equal(f.messages.at(-1).result.shared,true);
 await ws.receive({id:3,session:101,method:'status'});assert.equal(f.messages.at(-1).result.sharing,false);
 await ws.receive({id:4,session:202,method:'snapshot'});assert.equal(f.messages.at(-1).result.tab,42);
});

test('permission removal and disconnect clear full browser mode',async()=>{
 const f=fullAccessFixture(),ws=await pairFixture(f);await f.listener({type:'full-access',enabled:true});
 f.permissionsRemoved({permissions:['tabs']});await new Promise(setImmediate);assert.equal((await f.listener({type:'ui-status'})).full_access,false);
 await f.listener({type:'full-access',enabled:true});ws.close();assert.equal((await f.listener({type:'ui-status'})).full_access,false);
 await f.listener({type:'forget'});
});

test('prepared background task preserves the exact tab without requiring cookie/history grants',async()=>{
 const f=backgroundFixture(),ws=await pairFixture(f);
 await f.listener({type:'background-share'});
 await ws.receive({id:40,session:101,method:'browser',value:JSON.stringify({action:'background',operation:'start'})});
 assert.equal(f.messages.at(-1).error,undefined);assert.equal(f.tabs.get(42).windowId,9);
 assert.equal(f.tabs.get(42).cookieStoreId,'firefox-container-5');
 assert.deepEqual(f.changes.filter(c=>c.type==='create-window').map(c=>({tabId:c.tabId,focused:c.focused})),[{tabId:42,focused:false}]);
 assert(!f.changes.some(c=>c.type==='window'&&c.focused));
 await ws.receive({id:41,session:101,method:'status'});assert.equal(f.messages.at(-1).result.execution.mode,'background-window');
 await ws.receive({id:42,session:101,method:'snapshot'});assert.equal(f.messages.at(-1).result.tab,42);
 await ws.receive({id:43,session:101,method:'browser',value:JSON.stringify({action:'tab_select',tab_id:99})});assert.match(f.messages.at(-1).error,/needs_attention/);
});

test('pause reserves the exact task tab, resume requires an unfocused window, and take back leaves it open',async()=>{
 const f=backgroundFixture(),ws=await pairFixture(f);
 await f.listener({type:'background-share'});
 await ws.receive({id:50,session:101,method:'browser',value:JSON.stringify({action:'background',operation:'start'})});
 await f.listener({type:'background-control',tab_id:42,action:'pause'});
 await ws.receive({id:51,session:101,method:'click',ref:'ax-1'});assert.match(f.messages.at(-1).error,/paused/);
 f.browser.permissions.contains=async()=>true;
 await ws.receive({id:52,session:202,method:'browser',value:JSON.stringify({action:'tab_select',tab_id:42})});assert.match(f.messages.at(-1).error,/owned by another/);
 f.windows.get(9).focused=true;
 await ws.receive({id:53,session:101,method:'browser',value:JSON.stringify({action:'background',operation:'resume'})});assert.match(f.messages.at(-1).error,/needs_attention/);
 f.windows.get(9).focused=false;
 await ws.receive({id:54,session:101,method:'browser',value:JSON.stringify({action:'background',operation:'resume'})});assert.equal(f.messages.at(-1).error,undefined);
 await f.listener({type:'background-control',tab_id:42,action:'take-back'});
 await ws.receive({id:55,session:101,method:'status'});assert.equal(f.messages.at(-1).result.sharing,false);assert(f.tabs.has(42));assert(f.windows.has(9));
});

test('stopping during background-window creation cannot regrant sharing',async()=>{
 const f=backgroundFixture(),ws=await pairFixture(f);const create=f.browser.windows.create;let release,entered;
 const entry=new Promise(r=>entered=r);f.browser.windows.create=async opts=>{entered();await new Promise(r=>release=r);return create(opts);};
 const work=f.listener({type:'background-share'});
 await entry;await f.listener({type:'stop'});release();const result=await work;
 assert.match(result.message,/changed|stopped/);
 const ui=await f.listener({type:'ui-status'});assert.equal(ui.shared_tabs,0);assert.equal(ui.background_tasks.length,0);
});

test('View pauses before focusing; foregrounding a running agent window pauses it',async()=>{
 const f=backgroundFixture(),ws=await pairFixture(f);
 await f.listener({type:'background-share'});
 await ws.receive({id:70,session:101,method:'browser',value:JSON.stringify({action:'background',operation:'start'})});
 await f.listener({type:'background-control',tab_id:42,action:'view'});
 assert.equal(f.windows.get(9).focused,true);
 await ws.receive({id:71,session:101,method:'status'});assert.equal(f.messages.at(-1).result.execution.paused,true);assert.equal(f.messages.at(-1).result.sharing,false);
 f.windows.get(9).focused=false;
 await ws.receive({id:72,session:101,method:'browser',value:JSON.stringify({action:'background',operation:'resume'})});
 f.windows.get(9).focused=true;await f.focusChanged(9);
 await ws.receive({id:73,session:101,method:'status'});assert.equal(f.messages.at(-1).result.execution.paused,true);
 const sends=f.sent.filter(m=>m.type==='action').length;
 await ws.receive({id:74,session:101,method:'click',ref:'ax-1'});assert.match(f.messages.at(-1).error,/paused/);assert.equal(f.sent.filter(m=>m.type==='action').length,sends);
});

test('background setup refuses pinned tabs and preserves the source window when moving its sole tab',async()=>{
 const f=backgroundFixture(),ws=await pairFixture(f);f.tabs.get(42).pinned=true;
 const rejected=await f.listener({type:'background-share'});assert.match(rejected.message,/Unpin/);assert.equal(f.changes.length,0);
 f.tabs.get(42).pinned=false;f.tabs.delete(99);
 await f.listener({type:'background-share'});
 await ws.receive({id:81,session:101,method:'browser',value:JSON.stringify({action:'background',operation:'start'})});assert.equal(f.messages.at(-1).error,undefined);
 assert(f.changes.some(c=>c.type==='create-tab'&&c.windowId===1&&c.active===false));
});

test('agent requests cannot create a window; explicit preparation starts only after focus returns',async()=>{
 const f=backgroundFixture(),ws=await pairFixture(f);
 await ws.receive({id:90,session:101,method:'browser',value:JSON.stringify({action:'background',operation:'start'})});assert.match(f.messages.at(-1).error,/Prepare background work/);assert.equal(f.changes.length,0);
 const create=f.browser.windows.create;f.browser.windows.create=async opts=>{const result=await create(opts);f.windows.get(1).focused=false;f.windows.get(9).focused=true;return {...result,focused:true};};
 const prepared=await f.listener({type:'background-share'});assert.match(prepared.message,/Agent window prepared/);
 f.windows.get(9).focused=false;f.windows.get(1).focused=true;await f.focusChanged(1);await new Promise(setImmediate);
 await ws.receive({id:91,session:101,method:'status'});assert.equal(f.messages.at(-1).result.execution.paused,false);assert.equal(f.messages.at(-1).result.sharing,true);
});

test('Stop during initial revocation cancels a pending user preparation before it can share again',async()=>{
 const f=backgroundFixture();await pairFixture(f);const send=f.browser.tabs.sendMessage;let entered;const releases=[];
 const entry=new Promise(r=>entered=r);f.browser.tabs.sendMessage=async(id,message,...rest)=>{if(message.type==='revoke'){entered();await new Promise(r=>releases.push(r));}return send(id,message,...rest);};
 const work=f.listener({type:'background-share'});await entry;await f.listener({type:'stop'});for(const release of releases)release();const result=await work;
 assert.match(result.message,/stopped/);assert.equal(f.changes.length,0);assert.equal((await f.listener({type:'ui-status'})).shared_tabs,0);
});

test('named handles survive extension reload and verify a tab token before resolving reused IDs',async()=>{
 const saved={},tokens=new Map();let present=new Set([42]);
 async function create(){
  const f=fixture(async()=>{},true,saved);
  f.browser.sessions={getTabValue:async id=>tokens.get(id),setTabValue:async(id,_key,value)=>{tokens.set(id,value);}};
  f.browser.tabs.query=async()=>[...present].map(id=>({id,active:true,windowId:1}));
  f.browser.tabs.get=async id=>{if(!present.has(id))throw Error('Tab closed');return {id,active:true,windowId:1};};
  await connect(f);
  f.command=async args=>{await f.Socket.last.receive({id:700,method:'browser',value:JSON.stringify(args)});return f.messages.at(-1);};return f;
 }
 let f=await create();
 assert.equal((await f.command({action:'tab_name',tab_id:42,tab_name:'work-form'})).result.tab_name,'work-form');
 const token=tokens.get(42);assert.equal(typeof token,'string');
 // A restored tab can get a different ID; the session token identifies it.
 tokens.delete(42);tokens.set(43,token);present=new Set([43]);delete saved.callistoPairing;
 f=await create();assert.equal((await f.command({action:'tab_resolve',tab_name:'work-form'})).result.id,43);
 assert.equal(saved.callistoNamedTabs['work-form'].id,43);
 // Reusing that numeric browser ID without its token must never select it. Zen does not
 // list tabs of inactive workspaces, so the name has to survive a failed lookup.
 tokens.delete(43);
 assert.match((await f.command({action:'tab_resolve',tab_name:'work-form'})).error,/Named tab not found/);
 tokens.set(43,token);
 assert.equal((await f.command({action:'tab_resolve',tab_name:'work-form'})).result.id,43);
 // After a restart, an unrelated tab can hold the saved ID. Closing it keeps the name.
 tokens.delete(43);tokens.set(44,token);present=new Set([43,44]);delete saved.callistoPairing;
 f=await create();
 f.tabRemoved(43);present.delete(43);await new Promise(setImmediate);
 assert.equal((await f.command({action:'tab_resolve',tab_name:'work-form'})).result.id,44);
 f.tabRemoved(44);await new Promise(setImmediate);
 assert.equal(saved.callistoNamedTabs['work-form'],undefined);
});

test('a URL change within the loading document keeps the share; a new document still ends it',async()=>{
 const f=fixture(),ws=await pairFixture(f),send=f.browser.tabs.sendMessage;let alive=true;
 f.browser.tabs.sendMessage=async(id,message)=>{
  if(message.type!=='alive')return send(id,message);
  if(alive)return true;
  throw Error('Could not establish connection');
 };
 const status=async()=>{await ws.receive({id:1,method:'status'});return f.messages.at(-1).result;};
 f.updateListener(42,{status:'loading',url:'https://example.test/#started'});await new Promise(setImmediate);
 assert.equal((await status()).sharing,true);assert.equal((await status()).ready,true);
 alive=false;
 f.updateListener(42,{status:'loading',url:'https://example.test/next'});await new Promise(setImmediate);
 assert.equal((await status()).sharing,false);
});

test('tab_navigate makes the next command wait for the new page',async()=>{
 const f=fullAccessFixture(),ws=await pairFixture(f);await f.listener({type:'full-access',enabled:true});
 f.tabs.get(99).url='https://example.test/old';
 await ws.receive({id:1,method:'browser',value:JSON.stringify({action:'tab_navigate',tab_id:99,url:'https://example.test/new'})});
 assert.equal(f.messages.at(-1).result.shared,true);
 await ws.receive({id:2,method:'status'});assert.equal(f.messages.at(-1).result.ready,false);
 const snapshot=ws.receive({id:3,method:'snapshot'});
 await new Promise(done=>setTimeout(done,60));assert.equal(f.messages.at(-1).id,2);
 f.domListener({tabId:99,frameId:0});await snapshot;
 assert.equal(f.messages.at(-1).result.tab,99);
});

test('Stop while tab_navigate prepares the tab prevents the navigation',async()=>{
 const f=fullAccessFixture(),ws=await pairFixture(f);await f.listener({type:'full-access',enabled:true});
 f.tabs.get(99).url='https://example.test/old';
 let release;f.browser.tabs.executeScript=()=>new Promise(done=>{release=done;});
 const navigated=[],update=f.browser.tabs.update;f.browser.tabs.update=async(id,change)=>{if(change.url)navigated.push(change.url);return update(id,change);};
 const command=ws.receive({id:1,method:'browser',value:JSON.stringify({action:'tab_navigate',tab_id:99,url:'https://example.test/new'})});
 while(!release)await new Promise(setImmediate);
 await f.listener({type:'stop'});release();await command;
 assert.ok(f.messages.at(-1).error);assert.deepEqual(navigated,[]);
});

test('two clients cannot both take the manually shared tab',async()=>{
 const f=fixture(),ws=await connect(f);
 // A failed command leaves client 101 with a session that has no tab.
 await ws.receive({id:1,session:101,method:'snapshot'});assert.ok(f.messages.at(-1).error);
 await f.listener({type:'share'});
 await Promise.all([ws.receive({id:2,session:101,method:'snapshot'}),ws.receive({id:3,session:202,method:'snapshot'})]);
 const reply=id=>f.messages.find(message=>message.id===id);
 assert.ok(reply(2).result);assert.match(reply(3).error,/no access to a tab/);
});

// Frame 7 is a child of the page and frame 9 a child of frame 7.
async function framedFixture(answer=()=>undefined){
  const fx=fixture(async()=>{},true),sent=[],scopes={0:5,7:6,9:8};
  fx.browser.webNavigation.getFrame=async({frameId})=>({parentFrameId:{0:-1,7:0,9:7}[frameId]});
  fx.browser.tabs.sendMessage=async(_id,message,{frameId=0}={})=>{
    sent.push({frameId,...message});
    const own=answer(message,frameId);if(own!==undefined)return own;
    if(message.type==='ping')return {value:true,ref_scope:scopes[frameId]};
    if(message.type==='frames')return {0:[7],7:[9],9:[]}[frameId];
    if(message.type==='frame-lines')return {lines:['in frame '+frameId],more:false};
    if(message.type==='action')return {value:{ok:true}};
    return {value:true};
  };
  const ws=await pairFixture(fx);let id=0;
  const call=async(method,extra={})=>{await ws.receive({id:++id,session:101,method,...extra});return fx.messages.findLast(message=>message.id===id);};
  return {...fx,call,sent,actions:method=>sent.filter(message=>message.type==='action' && message.method===method)};
}

test('a snapshot gathers visible frames and each ref returns to its own frame',async()=>{
  const {call,actions}=await framedFixture();
  await call('snapshot');
  const {frames}=JSON.parse(actions('snapshot')[0].value);
  assert.deepEqual(frames,{7:{lines:['in frame 7'],more:false}});
  await call('click',{ref:'ax-8000001'});
  await call('page',{value:JSON.stringify({action:'press',key:'Enter'})});
  await call('click',{ref:'ax-5000001'});
  await call('input_prepare',{value:JSON.stringify({action:'click',ref:'ax-6000001'})});
  await call('click',{ref:'ax-99000001'});
  assert.deepEqual(actions('click').map(message=>message.frameId),[9,0,0]);
  assert.equal(actions('page')[0].frameId,9,'a key goes to the frame of the last action');
  assert.equal(actions('input_prepare')[0].frameId,7);
});

test('a frame that does not answer is left out of the snapshot',async()=>{
  const {call,actions}=await framedFixture((message,frame)=>message.type==='frame-lines'?frame===7?new Promise(()=>{}):undefined:undefined);
  const reply=await call('snapshot');
  assert.equal(reply.error,undefined);
  assert.deepEqual(JSON.parse(actions('snapshot')[0].value).frames,{});
});

test('a frame asks its parent document about a point, and only while the tab is shared',async()=>{
  const {call,connected,listener,sent}=await framedFixture(message=>message.type==='frame-point'?{x:1}:undefined);
  await call('snapshot');
  const ask=async(tabId,name='callisto-frame')=>{
    const replies=[];let receive;
    connected({name,sender:{tab:{id:tabId}},onMessage:{addListener(fn){receive=fn;}},postMessage:reply=>replies.push(reply)});
    await receive?.({frame:9,x:3,y:4,deadline:5});return replies[0];
  };
  assert.deepEqual(await ask(42),{x:1});
  assert.deepEqual(sent.find(message=>message.type==='frame-point'),{frameId:7,type:'frame-point',frame:9,x:3,y:4,deadline:5});
  assert.equal(await ask(42,'other'),undefined);
  assert.match((await ask(43)).error,/Sharing stopped/);
  await listener({type:'stop'});
  assert.match((await ask(42)).error,/Sharing stopped/);
});

test('a page that does not load keeps the tab, and only navigation is left',async()=>{
  const {call,browser,updateListener,domListener}=await framedFixture(),open=browser.tabs.executeScript;
  let status;browser.tabs.get=async id=>({id,active:true,windowId:1,status});
  const enter=failure=>{browser.tabs.executeScript=async(...args)=>{if(failure)throw Error(failure);return open(...args);};};
  const event=async change=>{
    if(change){status=change;updateListener(42,{status});}else domListener({tabId:42,frameId:0});
    await new Promise(done=>setTimeout(done,5));
  };
  enter('Missing host permission for the tab');await event('loading');await event('complete');
  assert.match((await call('snapshot')).error,/did not load.*still shared/);
  assert.equal((await call('status')).result.sharing,true);
  assert.equal((await call('navigate',{value:'https://example.test/again'})).result.navigationStarted,true);
  // The failed page reports its DOM only now, while the next page is loading.
  await event('loading');await event();
  const waiting=call('snapshot');
  enter(null);await event();
  assert.equal((await waiting).error,undefined);
  enter('Another failure');await event('loading');await event();
  assert.equal((await call('status')).result.sharing,false);
});

async function allowedFixture(){
 const f=fullAccessFixture(),pairing=f.listener({type:'pair',code,full:true});await new Promise(setImmediate);
 const ws=f.Socket.last;ws.open();await ws.receive({type:'paired',protocol:2});await pairing;
 let id=0;
 return {...f,ws,ask:async(session,method,value,client)=>{
  const number=++id;await f.Socket.last.receive({id:number,session,method,client,...(value===undefined?{}:{value:typeof value==='string'?value:JSON.stringify(value)})});
  return f.messages.find(message=>message.id===number);
 },full:async()=>(await f.listener({type:'ui-status'})).full_access,reconnect:async()=>{
  f.Socket.last.close();const again=f.listener({type:'pair',code});await new Promise(setImmediate);
  f.Socket.last.open();await f.Socket.last.receive({type:'paired',protocol:2});await again;
 }};
}

test('connecting gives full access, which stays after a reconnect until the person stops it',async()=>{
 const f=await allowedFixture();
 assert.equal(await f.full(),true);assert.equal((await f.ask(101,'snapshot')).result.tab,42);
 await f.reconnect();assert.equal(await f.full(),true);assert.equal((await f.ask(101,'snapshot')).result.tab,42);
 await f.listener({type:'stop'});
 for(let round=0;round<2;round++){
  assert.equal(await f.full(),false);
  assert.match((await f.ask(101,'snapshot')).error,/stopped agent access/);
  assert.match((await f.ask(101,'browser',{action:'tab_select',tab_id:99})).error,/stopped agent access/);
  assert.equal((await f.ask(101,'status')).result.sharing,false);
  await f.reconnect();
 }
 await f.listener({type:'full-access',enabled:true});assert.equal((await f.ask(101,'snapshot')).result.tab,42);
});

test('an earlier pairing gets no full access until the person allows it',async()=>{
 const f=fullAccessFixture();await connect(f);
 assert.equal((await f.listener({type:'ui-status'})).full_access,false);
 await f.Socket.last.receive({id:1,session:101,method:'snapshot'});assert.match(f.messages.at(-1).error,/no access to a tab/);
 await f.listener({type:'allow-full'});assert.equal((await f.listener({type:'ui-status'})).full_access,true);
});

test('a permission that arrives after the popup closed turns full access on, but not after Stop',async()=>{
 const f=fullAccessFixture();let granted=false;f.browser.permissions.contains=async()=>granted;
 const pairing=f.listener({type:'pair',code,full:true});await new Promise(setImmediate);
 f.Socket.last.open();await f.Socket.last.receive({type:'paired',protocol:2});await pairing;
 const full=async()=>(await f.listener({type:'ui-status'})).full_access,add=async()=>{granted=true;f.permissionsAdded();await new Promise(done=>setTimeout(done,5));};
 assert.equal(await full(),false);await add();assert.equal(await full(),true);
 granted=false;f.permissionsRemoved({permissions:['tabs']});await new Promise(setImmediate);assert.equal(await full(),false);
 await f.listener({type:'stop'});await add();assert.equal(await full(),false);
});

test('an agent without a tab opens its own page and leaves the page of the person alone',async()=>{
 const f=await allowedFixture(),url='https://example.test/start',navigated=[];
 const update=f.browser.tabs.update;f.browser.tabs.update=async(id,change)=>{if(change.url)navigated.push(id);return update(id,change);};
 const loaded=async work=>{while(!f.changes.some(change=>change.type==='create-tab'))await new Promise(setImmediate);await new Promise(done=>setTimeout(done,5));f.domListener({tabId:[...f.tabs.keys()].at(-1),frameId:0});return work;};
 const reply=(await loaded(f.ask(101,'navigate',url))).result;
 assert.equal(reply.navigationStarted,true);assert.equal(reply.feedback.tab_id,100);
 assert.equal((await f.ask(101,'snapshot')).result.tab,100);
 f.changes.length=0;
 const run=(await loaded(f.ask(202,'run',{steps:[{action:'navigate',url},{action:'click',ref:'ax-1'}]})));
 assert.equal(run.result?.completed,2,run.error);
 assert.equal(f.changes.filter(change=>change.type==='create-tab').length,1);assert.deepEqual(navigated,[]);
 assert.equal((await f.ask(101,'snapshot')).result.tab,100);
});

test('an agent does not take the tab of another agent or the focus of another window',async()=>{
 const f=await allowedFixture();
 assert.equal((await f.ask(101,'snapshot')).result.tab,42);
 assert.match((await f.ask(202,'snapshot')).error,/Another agent uses the active tab/);
 assert.equal((await f.ask(101,'status')).result.sharing,true);
 f.windows.set(1,{...f.windows.get(1),focused:false});f.tabs.get(42).active=false;f.tabs.get(99).active=true;
 assert.equal((await f.ask(101,'snapshot')).result.tab,42);assert.equal(f.windows.get(1).focused,false);
});

test('full access returns after a background task ends',async()=>{
 const f=await allowedFixture();
 await f.listener({type:'background-share'});assert.equal(await f.full(),false);
 const [task]=(await f.listener({type:'ui-status'})).background_tasks;assert.equal(task.tab_id,42);
 await f.ask(101,'status');assert.equal(await f.full(),false);
 await f.listener({type:'background-control',tab_id:42,action:'take-back'});assert.equal(await f.full(),true);
});

const settled=()=>new Promise(done=>setTimeout(done,5));
// A page opens a tab: the browser reports it, brings it forward and names the page it came from.
async function pageOpens(f,{id,openerTabId,windowId=1},...events){
 const front=[...f.tabs.values()].find(tab=>tab.windowId===windowId&&tab.active);
 if(front)front.active=false;
 const tab={id,windowId,active:true,pinned:false,url:`https://example.test/opened-${id}`,openerTabId};f.tabs.set(id,tab);
 for(const event of events)({
  created:()=>f.tabCreated({...tab}),
  activated:()=>f.tabActivated({tabId:id,previousTabId:front?.id,windowId}),
  targeted:()=>f.tabTargeted({sourceTabId:openerTabId,tabId:id}),
 })[event]();
 await settled();return tab;
}
async function twoTabs(f){
 // The agent works in tab 99, the person looks at tab 42.
 assert.equal((await f.ask(101,'browser',{action:'tab_select',tab_id:99},'codex')).result.shared,true);
}
const openedBy=async(f,session)=>(await f.ask(session,'page',{action:'feedback'},'codex')).result.opened_tabs;

test('a tab that the page of an agent opens stays behind and is reported to the agent once',async()=>{
 for(const events of [['created','activated','targeted'],['created','targeted','activated'],['created','activated']]){
  const f=await allowedFixture();await twoTabs(f);
  const tab=await pageOpens(f,{id:300,openerTabId:99},...events);
  assert.equal(f.tabs.get(42).active,true,events.join());assert.equal(tab.active,false);
  assert.equal(f.groups.get(tab.groupId).title,'Callisto · codex');
  assert.deepEqual(plain(await openedBy(f,101)),[{tab_id:300,url:'https://example.test/opened-300'}],events.join());
  assert.equal(await openedBy(f,101),undefined);
 }
});

test('a window that the page of an agent opens becomes a tab next to it',async()=>{
 const f=await allowedFixture();await twoTabs(f);f.windows.set(7,{id:7,focused:true,state:'normal'});
 const tab=await pageOpens(f,{id:301,windowId:7},'created');
 f.tabTargeted({sourceTabId:99,tabId:301});await settled();
 assert.equal(tab.windowId,1);assert.equal((await openedBy(f,101))[0].tab_id,301);
});

test('tabs that the person opens come to the front as usual',async()=>{
 const f=await allowedFixture();await twoTabs(f);
 // From their own page.
 const own=await pageOpens(f,{id:302,openerTabId:42},'created','activated','targeted');
 assert.equal(own.active,true);assert.equal(own.groupId,undefined);assert.equal(await openedBy(f,101),undefined);
 // From the page of the agent, while they look at it.
 await f.browser.tabs.update(99,{active:true});
 assert.equal((await pageOpens(f,{id:303,openerTabId:99},'created','activated')).active,true);
});

test('each agent gets its own labelled tab group and finds it again',async()=>{
 const f=await allowedFixture(),create=async(session,client)=>{
  const {result}=await f.ask(session,'browser',{action:'tab_create',url:'https://example.test/'},client);
  assert.equal(f.tabs.get(42).active,true);return f.groups.get(f.tabs.get(result.id).groupId);
 };
 const first=await create(101,'codex');assert.equal(first.title,'Callisto · codex');
 assert.equal((await create(101,'codex')).id,first.id);
 assert.equal((await create(202,'codex')).title,'Callisto · codex 2');
 assert.equal((await create(303,'claude-code')).title,'Callisto · claude-code');
 await f.ask(101,'release_session');
 assert.equal((await create(404,'opencode')).title,'Callisto · opencode');assert.equal(f.groups.size,4);
 await f.ask(303,'release_session');
 assert.equal((await create(505,'claude-code')).title,'Callisto · claude-code');assert.equal(f.groups.size,4);
});

test('a browser without tab groups still opens tabs',async()=>{
 const f=await allowedFixture();delete f.browser.tabGroups;delete f.browser.tabs.group;
 assert.equal((await f.ask(101,'browser',{action:'tab_create',url:'https://example.test/'})).result.shared,true);
});

test('with site approval an agent uses a site only after the person allows it',async()=>{
 const f=await allowedFixture(),sites=async()=>plain((await f.listener({type:'ui-status'})).sites);
 const read=()=>f.ask(101,'snapshot',undefined,'codex'),actions=()=>f.sent.filter(message=>message.type==='action').length;
 await f.listener({type:'ask-sites',enabled:true});
 const before=actions();
 assert.match((await read()).error,/^approval_needed: "example\.test"\./);assert.equal(actions(),before);
 assert.deepEqual(await sites(),[{site:'example.test',allowed:null,client:'codex'}]);
 await f.listener({type:'site-decision',site:'example.test',allowed:true});
 assert.equal((await read()).result.tab,42);
 await f.listener({type:'site-decision',site:'example.test',allowed:false});
 assert.match((await read()).error,/^The person refused agent access to example\.test/);
 // An agent cannot pass on a decision that nobody asked for, or change one.
 await f.ask(101,'site_decision',{site:'example.test',allowed:true});await f.ask(101,'site_decision',{site:'bank.test',allowed:true});
 assert.match((await read()).error,/refused/);assert.equal((await sites()).length,1);
 // The addresses and pictures of other sites are covered too.
 const tabs=f.tabs.size;
 for(const [method,value] of [['navigate','https://bank.test/'],['browser',{action:'tab_create',url:'https://bank.test/'}],['browser',{action:'window_create',url:'https://bank.test/'}],['run',{steps:[{action:'navigate',url:'https://bank.test/'}]}]])
  assert.match((await f.ask(101,method,value,'codex')).error,/approval_needed: "bank\.test"/,method);
 assert.equal(f.tabs.size,tabs);
 assert.match((await f.ask(101,'browser',{action:'screenshot'})).error,/refused/);
 // Browser facilities that bypass the add-on learn about the site from the status.
 assert.match((await f.ask(101,'status')).result.site_error,/refused/);
 assert.match((await f.ask(101,'browser',{action:'history_search',query:'x'})).error,/decides about each site/);
 // The answer from the agent's chat counts for a site that waits.
 await f.ask(101,'site_decision',{site:'bank.test',allowed:true});
 assert.equal((await sites()).find(({site})=>site==='bank.test').allowed,true);
});

test('site decisions end with Stop, with a forgotten pairing and when approval is switched',async()=>{
 for(const message of [{type:'stop'},{type:'forget'},{type:'ask-sites',enabled:true}]){
  const f=await allowedFixture();await f.listener({type:'ask-sites',enabled:true});
  await f.listener({type:'site-decision',site:'example.test',allowed:true});
  await f.listener(message);const status=await f.listener({type:'ui-status'});
  assert.equal(status.sites.length,0,message.type);assert.equal(status.ask_sites,true,message.type);
 }
});

test('the choice to approve sites survives a browser restart',async()=>{
 const saved={};const first=fixture(async()=>{},true,saved);
 await first.listener({type:'ask-sites',enabled:true});assert.equal(saved.callistoAskSites,true);
 const second=fixture(async()=>{},true,saved);await settled();
 assert.equal((await second.listener({type:'ui-status'})).ask_sites,true);
});

test('an allowed page that redirects to another site is not read before the person decides',async()=>{
 const f=await allowedFixture();await f.listener({type:'ask-sites',enabled:true});
 await f.listener({type:'site-decision',site:'example.test',allowed:true});
 assert.equal((await f.ask(101,'snapshot')).result.tab,42);
 await f.ask(101,'navigate','https://example.test/leave');
 const before=f.sent.filter(message=>message.type==='action').length;
 const reading=f.ask(101,'snapshot');await settled();
 f.tabs.get(42).url='https://bank.test/';f.domListener({tabId:42,frameId:0});
 assert.match((await reading).error ?? 'read',/approval_needed: "bank\.test"/);
 assert.equal(f.sent.filter(message=>message.type==='action').length,before);
});
