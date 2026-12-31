'use strict';
let socket = null;
let paired = false;
let rememberedCode = null;
let reconnectTimer = null;
let retryDelay = 1000;
let pairAttempt = 0;
let storageWrites = Promise.resolve();
let nextLease = 0;
let referenceWrites=Promise.resolve();
async function refScope(){
  const allocated=referenceWrites.then(async()=>{
    const saved=await browser.storage.local.get('callistoRefScope');
    const next=(saved.callistoRefScope ?? 0)+1;
    await browser.storage.local.set({callistoRefScope:next});return next;
  });referenceWrites=allocated.catch(()=>{});return allocated;
}
let sharingIntent = 0;
let fullBrowserAccess = false;
// What the person chose last: 'full', 'limited' to tabs they share, or 'off' after Stop.
// Undefined for a pairing from before 0.4.5, until they choose.
let access;
let backgroundSetup = false;
function setAccess(choice) {
  access = choice;
  storageWrites = storageWrites.then(() => choice === undefined ? browser.storage.local.remove('callistoAccess') : browser.storage.local.set({callistoAccess:choice})).catch(() => {});
}
// Turns full access on when the person has allowed it and nothing narrower is in use.
async function ensureFullAccess() {
  const idle = () => access === 'full' && paired && !fullBrowserAccess && !backgroundSetup && [...sessions.values()].every(session=>session.target===null);
  if (!idle() || !(await browser.permissions.contains(fullControlPermissions)) || !idle()) return;
  await setFullBrowserAccess(true);
}
// With full access, the person can still decide about each site that agents use. The
// decisions last until Stop or until the browser closes.
let askSites = false;
let siteDecisions = new Map(); // site to true, false, or the name of the agent that waits
function siteOf(url){
  try{const {protocol,host}=new URL(url);return /^https?:$/.test(protocol)?host.replace(/^www\./,''):null;}catch{return null;}
}
function requireSite(url,client){
  const site=askSites && fullBrowserAccess?siteOf(url):null;
  if(!site || siteDecisions.get(site)===true)return;
  if(siteDecisions.get(site)===false)throw new Error(`The person refused agent access to ${site}. Continue without it; only they can change this, in the Callisto extension.`);
  if(siteDecisions.size<200)siteDecisions.set(site,client || 'An agent');
  throw new Error(`approval_needed: "${site}". The person decides about each site. Ask them to allow it in the Callisto extension, then try again.`);
}
const networkInspector = createNetworkInspector(browser);
function savePairing(code) {
  const write = storageWrites.then(() => code === null ? browser.storage.local.remove('callistoPairing') : browser.storage.local.set({callistoPairing:code}));
  storageWrites = write.catch(() => {}); return write;
}
function reconnectLater() {
  if (!rememberedCode || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!rememberedCode || paired) return;
    void pair(rememberedCode).catch(() => reconnectLater());
  }, retryDelay);
  retryDelay = Math.min(retryDelay * 2, 30000);
}

async function pair(code) {
  const attempt = ++pairAttempt;
  const match = /^127\.0\.0\.1:(\d{1,5})#([0-9a-f]{64})$/.exec(code);
  if (!match || +match[1] < 1 || +match[1] > 65535) throw new Error('Invalid pairing code.');
  await stop(true);
  paired = false;
  if (socket) socket.close();
  const ws = new WebSocket(`ws://127.0.0.1:${match[1]}`);
  socket = ws;
  let resolvePair, rejectPair;
  const confirmation = new Promise((resolve, reject) => { resolvePair = resolve; rejectPair = reject; });
  const timer = setTimeout(() => { rejectPair(new Error('Pairing timed out. Check that the MCP process is running.')); ws.close(); }, 6000);
  ws.onopen = () => ws.send(JSON.stringify({type:'pair',protocol:2,token:match[2],scopedReads:true}));
  ws.onclose = () => { rejectPair(new Error('Pairing rejected or connection closed. Check the code and try again.')); if (socket === ws) { paired = false; socket = null; void stop(true); reconnectLater(); } };
  ws.onerror = () => { rejectPair(new Error('Cannot connect to the local Callisto process.')); if (socket === ws) { paired = false; void stop(true); } };
  ws.onmessage = async event => {
    let request;
    try { request = JSON.parse(event.data); } catch { return; }
    if(request?.type==='pairing_error'){rejectPair(new Error(String(request.message||'Pairing failed.')));ws.close();return;}
    if (request?.type === 'paired' && socket === ws) {
      if(request.protocol!==2){rejectPair(new Error('Callisto protocol mismatch. Update both the extension and runtime.'));ws.close();return;}
      try {
        await savePairing(code);
        if (attempt !== pairAttempt || socket !== ws) { rejectPair(new Error('Pairing was cancelled.')); return; }
        rememberedCode = code; retryDelay = 1000; paired = true;
        await ensureFullAccess().catch(()=>{});
        resolvePair();
      } catch (error) { rejectPair(error); ws.close(); }
      return;
    }
    if (!request || !Number.isSafeInteger(request.id)) return;
    // The runtime may send its first command while the pairing is still being saved.
    await confirmation.catch(()=>{});
    try { const result = await executeCommand(request,ws); if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({id:request.id,result})); }
    catch(error) { if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({id:request.id,error:String(error.message||error)})); }

  };
  try { await confirmation; } finally { clearTimeout(timer); }
}
browser.runtime.onMessage.addListener(async (message,sender) => {
  try {
    if (message.type === 'pause') { await new Promise(resolve=>setTimeout(resolve,Math.min(Number(message.ms)||0,1000))); return; }
    if (message.type === 'open-behind') { await [...sessions.values()].find(session=>session.selected===sender.tab?.id)?.openBehind(message.url); return; }
    if (message.type === 'ui-status') {
      const shared=[...sessions.values()].filter(session=>session.selected!==null);
      const [navigation,network,settings]=await Promise.all([
        browser.permissions.contains({origins:['<all_urls>']}),
        browser.permissions.contains({origins:['<all_urls>'],permissions:['webRequest','webRequestBlocking']}),browser.storage.local.get('callistoAgentContainersEnabled')]);
      return {connected:paired && socket?.readyState===WebSocket.OPEN,paired:!!rememberedCode,reconnecting:!!rememberedCode && !paired,shared_tabs:shared.length,full_access:fullBrowserAccess,
        ask_sites:askSites,sites:[...siteDecisions].map(([site,decision])=>({site,allowed:typeof decision==='boolean'?decision:null,client:typeof decision==='string'?decision:null})),
        background_tasks:[...sessions.values()].map(s=>s.background).filter(Boolean),
        permissions:{navigation,network,containers:settings.callistoAgentContainersEnabled===true}};
    }
    if (message.type === 'pair') { if(message.full===true)setAccess('full'); await pair(message.code); return {message:'Connected.'}; }
    if (message.type === 'allow-full') { setAccess('full'); await ensureFullAccess(); return {}; }
    if (message.type === 'full-access') { setAccess(message.enabled===true?'full':'off'); return await setFullBrowserAccess(message.enabled===true); }
    if (message.type === 'ask-sites') {
      askSites=message.enabled===true;siteDecisions.clear();
      await browser.storage.local.set({callistoAskSites:askSites});
      return {message:askSites?'Agents now need your approval for each site.':'Agents can use every site.'};
    }
    if (message.type === 'site-decision') {
      if(typeof message.allowed==='boolean')siteDecisions.set(message.site,message.allowed);else siteDecisions.delete(message.site);
      return {};
    }
    if (message.type === 'share') { setAccess('limited'); return {message:await share()}; }
    if(message.type==='background-share'){
      if(!(await browser.permissions.contains({permissions:['tabs']})))throw new Error('Allow background tab management first.');
      let result;backgroundSetup=true;
      try{
        const work=share(),intent=sharingIntent;await work;if(intent!==sharingIntent)throw new Error('Sharing stopped during background setup.');
        result=await sessions.get(0).startBackground(undefined,{allowWindowSetup:true});
      }finally{backgroundSetup=false;}
      return {message:result.paused?'Agent window prepared. Return to your other window to start.':'Working in the background. Keep the agent window unminimized.'};
    }
    if(message.type==='background-control'){
      const task=[...sessions.values()].find(s=>s.background?.tab_id===message.tab_id);
      if(!task)throw new Error('That background task is no longer available.');
      if(message.action==='pause'){await task.pauseBackground('paused');return {message:'Task paused. Its tab remains reserved.'};}
      if(message.action==='resume'){await task.resumeBackground();return {message:'Task resumed in the background.'};}
      if(message.action==='view'){await task.viewBackground();return {message:'Task paused for viewing. Resume from your other window.'};}
      if(message.action==='take-back'){await task.stop();await ensureFullAccess();return {message:'Automation stopped. Your tab and window remain open.'};}
    }
    if (message.type === 'stop') { siteDecisions.clear(); setAccess('off'); await stop(); return {message:'Stopped. Agents have no access until you allow it again.'}; }
    if (message.type === 'enable-containers') {
      if(!(await browser.permissions.contains({permissions:['cookies']})))throw new Error('Cookie permission is needed for agent containers.');
      await browser.storage.local.set({callistoAgentContainersEnabled:true});
      return {message:'Agent containers enabled for new tabs and windows. Existing tabs keep their logins.'};
    }
    if (message.type === 'forget') {
      pairAttempt++; rememberedCode = null;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      await savePairing(null);
      siteDecisions.clear(); setAccess(undefined);
      await stop(); paired = false; if (socket) socket.close(); socket = null;
      return {message:'Pairing forgotten. Connect again to authorize this browser.'};
    }
  } catch (error) { return {message:`Error: ${error.message}`}; }
});
browser.windows.onFocusChanged.addListener(id=>{for(const session of sessions.values())void session.focusChanged(id).catch(()=>{});});
browser.tabs.onRemoved.addListener(id=>{void forgetNamedTab(id).catch(()=>{});for(const session of sessions.values())session.removed(id);});
browser.tabs.onUpdated.addListener((id,change)=>{for(const session of sessions.values())session.updated(id,change);});
// A page of an agent can open a tab or a window, which the browser brings to the front.
// The person keeps the tab they were on, and the new tab stays with the agent behind it.
const newTabs=new Set();
browser.tabs.onCreated.addListener(tab=>{
  if(![...sessions.values()].some(session=>session.selected===tab.openerTabId))return;
  newTabs.add(tab.id);setTimeout(()=>newTabs.delete(tab.id),2000);
});
browser.tabs.onActivated.addListener(({tabId,previousTabId})=>{
  // From a tab of an agent that the person looks at, a new tab comes to the front as usual.
  if(!newTabs.delete(tabId) || previousTabId===undefined || [...sessions.values()].some(session=>session.selected===previousTabId))return;
  void browser.tabs.update(previousTabId,{active:true}).catch(()=>{});
  // The browser does not report every such tab as a navigation target.
  void browser.tabs.get(tabId).then(tab=>keepWithAgent(tab.openerTabId,tabId)).catch(()=>{});
});
async function keepWithAgent(source,tabId){
  await [...sessions.values()].find(session=>session.selected===source)?.adopt(tabId);
}
browser.webNavigation.onCreatedNavigationTarget.addListener(event=>{
  void keepWithAgent(event.sourceTabId,event.tabId).catch(()=>{});
});
browser.permissions.onRemoved.addListener(permissions=>{if(fullBrowserAccess&&(permissions.origins?.includes('<all_urls>')||permissions.permissions?.some(p=>fullControlPermissions.permissions.includes(p))))void stop();if(permissions.permissions?.some(p=>['webRequest','webRequestBlocking'].includes(p)) || permissions.origins?.includes('<all_urls>'))networkInspector.revoke();for(const session of sessions.values())session.permissionsRemoved(permissions);});
// Firefox can close the popup while it asks for permissions, so do not rely on the popup.
browser.permissions.onAdded.addListener(()=>{void ensureFullAccess().catch(()=>{});});

// A script in a cross-origin frame cannot see whether the page covers the frame.
// It asks the script in the parent document, through a port of its own.
browser.runtime.onConnect.addListener(port=>{
  const tabId=port.sender?.tab?.id;
  if(port.name!=='callisto-frame' || tabId===undefined)return;
  port.onMessage.addListener(async point=>{
    let reply;
    try{
      const session=[...sessions.values()].find(s=>s.selected===tabId);
      if(!session)throw new Error('Sharing stopped.');
      reply=await session.parentPoint(point);
    }catch(error){reply={error:error.message};}
    try{port.postMessage(reply);}catch{}
  });
});

// Restore the connection and full access, but never a single shared tab.
browser.storage.local.get(['callistoPairing','callistoAccess','callistoAskSites']).then(saved => {
  access ??= saved.callistoAccess;
  askSites = saved.callistoAskSites===true;
  if (typeof saved.callistoPairing === 'string' && !socket && !rememberedCode) {
    rememberedCode = saved.callistoPairing;
    void pair(rememberedCode).catch(() => reconnectLater());
  }
}).catch(error => console.error('Callisto could not restore pairing:',error));

const sessions = new Map();
function newManual(){sessions.set(0,createSession());}
newManual();
async function setFullBrowserAccess(enabled){
  if(!enabled){await stop();return {message:'Stopped. Agents have no access until you allow it again.'};}
  const intent=++sharingIntent,connection=socket;
  if(!paired || connection?.readyState!==WebSocket.OPEN)throw new Error('Connect the runtime first.');
  if(!(await browser.permissions.contains(fullControlPermissions)))throw new Error('Allow the permissions that the browser asks for, then try again.');
  if(intent!==sharingIntent || socket!==connection || !paired)throw new Error('Full browser control was cancelled.');
  await stop(false,false);
  if(intent!==sharingIntent || socket!==connection || !paired)throw new Error('Full browser control was cancelled.');
  fullBrowserAccess=true;
  await browser.browserAction.setBadgeText({text:'ALL'}).catch(()=>{});
  if(intent!==sharingIntent || !fullBrowserAccess || socket!==connection || !paired)throw new Error('Full browser control was cancelled.');
  return {message:'Agents can now use your browser. Stop ends their access.'};
}
async function stop(reset=false,invalidate=true){
  if(invalidate)sharingIntent++;
  fullBrowserAccess=false;
  const work=Promise.all([...sessions.values()].map(session=>session.stop()));
  if(reset){sessions.clear();newManual();}
  await work;
}
async function share(id){const intent=++sharingIntent;await stop(false,false);if(intent!==sharingIntent)throw new Error('Sharing stopped before setup.');return sessions.get(0).share(id);}
browser.webNavigation.onDOMContentLoaded.addListener(event=>{if(event.frameId===0)for(const session of sessions.values())session.domReady(event.tabId);});
browser.webNavigation.onCommitted.addListener(event=>{if(event.frameId!==0)for(const session of sessions.values())session.frameNavigated(event.tabId,event.frameId);});
async function executeCommand(request,connection){
  if(socket!==connection || !paired)throw new Error('Browser connection was revoked.');
  const id=Number.isSafeInteger(request.session)&&request.session>=0?request.session:0;
  let session=sessions.get(id);
  if(request.method==='release_session'){
    if(session)await session.stop();
    if(id!==0)sessions.delete(id);
    return {released:true};
  }
  // The answer that the person gave to a question in their agent.
  if(request.method==='site_decision'){
    const {site,allowed}=JSON.parse(request.value);
    if(askSites && typeof siteDecisions.get(site)==='string' && typeof allowed==='boolean')siteDecisions.set(site,allowed);
    return {};
  }
  if(access==='off' && !['status','release'].includes(request.method))throw new Error('The person stopped agent access. Ask them to open the Callisto extension and choose Allow full access.');
  await ensureFullAccess();
  const manual=sessions.get(0);
  if(id!==0&&request.method==='status'&&(!session||session.target===null)&&manual.target!==null)return manual.executeCommand(request,connection);
  if(id!==0 && request.method!=='status' && (!session || session.target===null) && manual.target!==null){
    // Claim it before waiting, or a command from another client could take it too.
    sessions.set(id,manual);newManual();
    if(session)await session.stop();
    session=manual;
  }
  if(!session){
    if(request.method==='status')return manual.executeCommand(request,connection);
    if(sessions.size>=64)throw new Error('Too many connected sessions; close unused MCP clients.');
    session=createSession();sessions.set(id,session);
  }
  if(typeof request.client==='string')session.client=request.client.slice(0,40);
  const budget = request.method === 'run' ? 50000 : request.method==='demonstrate' ? 125000 : request.method === 'extract' ? 35000 : request.method === 'page' && JSON.parse(request.value ?? '{}').action==='wait_for' ? Math.min(20000,JSON.parse(request.value).timeout_ms ?? 5000) : 10000;
  const deadline=Date.now()+budget;
  if(fullBrowserAccess && !session.background && !['status','browser','release','input_validate'].includes(request.method)){
    const url=session.target===null?firstPage(request):null;
    if(url)return session.openPage(url,request,connection,deadline);
    await session.prepareFullAccess(connection);
  }
  return session.executeCommand(request,connection,deadline);
}
// The page that a command opens before it does anything else.
function firstPage(request){
  if(request.method==='navigate')return webUrl(request.value);
  if(!['run','batch'].includes(request.method))return null;
  const value=JSON.parse(request.value),step=(request.method==='run'?value.steps:value)?.[0];
  return step?.action==='navigate'?webUrl(step.url):null;
}
function createSession(){
let selected = null;
let generation = 0;
let ownership = 0;
let ready = false;
let unreadable = false; // The tab shows a page that no add-on can enter, such as a failed load.
let continuous = false;
let opened = false; // The tab was made for a page that may not have replaced about:blank yet.
let selectedFrame = 0;
let frameStale = false;
let frames = new Map(); // Frames with a page script: frame id to the number that starts their refs.
let actedFrame = 0;
let preparedFrame = 0;
let leaseKey=String(++nextLease);
let reserved=null;
let backgroundTask=null;
let group=null;
let grouping=Promise.resolve();
let openedTabs=[]; // Tabs that the page opened, until the agent has been told about them.
const adopted=new Set();
  const context={get selected(){return selected;},get owner(){return ownership;},share,assertAvailable,guard(expected){if(expected!==ownership)throw new Error('Tab ownership changed before the browser operation.');}};
  function assertAvailable(tabId){
    for(const other of sessions.values())if(other!==context && other.target===tabId)throw new Error('Tab is owned by another agent session. Release it before taking control.');
  }
async function claimTab(tabId,owner){
  context.guard(owner);
  for(const other of [...sessions.values()])if(other!==context&&other.target===tabId){
    if(!fullBrowserAccess){assertAvailable(tabId);return;}
    await other.stop();context.guard(owner);
  }
  assertAvailable(tabId);
}
async function prepareFullAccess(connection){
  const owner=ownership;
  if(!(await browser.permissions.contains(fullControlPermissions)))throw new Error('Full browser permissions were removed.');
  context.guard(owner);
  if(!fullBrowserAccess||socket!==connection||!paired)throw new Error('Full browser control stopped.');
  if(selected===null){
    const [tab]=await browser.tabs.query({active:true,currentWindow:true});context.guard(owner);
    if(!tab)throw new Error('No active tab. Use navigate to open a page, or browser tab_select.');
    if([...sessions.values()].some(other=>other!==context&&other.target===tab.id))throw new Error('Another agent uses the active tab. Use navigate to open a page in your own tab, or browser tab_select.');
    try{await share(tab.id,owner);}
    catch(error){
      if(!/Missing host permission/.test(error.message))throw error;
      throw new Error('The active tab shows a page that does not allow add-ons. Use navigate to open a page in a new tab, or browser tab_select.');
    }
  }
}
// Without a tab of its own, an agent opens a new one instead of replacing the page the person is on.
async function openPage(url,request,connection,deadline){
  requireSite(url,context.client);
  const owner=ownership;
  const tab=await browser.tabs.create({url,active:false});context.guard(owner);
  if(!fullBrowserAccess||socket!==connection||!paired)throw new Error('Full browser control stopped.');
  selected=tab.id;ready=false;unreadable=false;continuous=true;opened=true;generation++;
  void joinGroup(tab.id);
  // The events of a fast page can come before the browser reports the new tab.
  if((await browser.tabs.get(tab.id)).status==='complete')void restorePage(tab.id);
  if(request.method==='navigate')return {navigationStarted:true,feedback:{tab_id:tab.id,frame_id:0,url,ready:false,needs_observation:true}};
  return executeCommand({...request,opened:true},connection,deadline);
}
// Puts a tab of this agent in its own labelled tab group. A browser that has no groups, or
// refuses, leaves the tab where it is.
function joinGroup(tabId){
  const work=async()=>{
    const tab=await browser.tabs.get(tabId);
    const known=group===null?null:await browser.tabGroups.get(group).catch(()=>null);
    if(known?.windowId===tab.windowId){await browser.tabs.group({tabIds:[tabId],groupId:group});return;}
    const others=[...sessions.values()].filter(other=>other!==context),name=context.client || 'agent';
    // An earlier session of the same agent can have left a group with this name.
    const taken=new Set(others.map(other=>other.group));
    const number=others.filter(other=>other.group!==null && (other.client || 'agent')===name).length;
    const title=`Callisto · ${name}${number?` ${number+1}`:''}`;
    const free=(await browser.tabGroups.query({windowId:tab.windowId})).find(existing=>existing.title===title && !taken.has(existing.id));
    group=await browser.tabs.group({tabIds:[tabId],...(free?{groupId:free.id}:{createProperties:{windowId:tab.windowId}})});
    if(!free)await browser.tabGroups.update(group,{title,color:'blue'});
  };
  grouping=grouping.then(work).catch(()=>{});
  return grouping;
}
// Keeps a tab that the agent's page opened with the agent, behind the tab of the person.
async function adopt(tabId){
  if(adopted.has(tabId))return;
  adopted.add(tabId);
  const source=selected,owner=ownership;
  const [tab,from]=await Promise.all([browser.tabs.get(tabId),browser.tabs.get(source)]);
  if(!fullBrowserAccess || backgroundTask || owner!==ownership)return;
  if(tab.windowId!==from.windowId)await browser.tabs.move(tabId,{windowId:from.windowId,index:-1});
  await joinGroup(tabId);
  if(openedTabs.length<20)openedTabs.push(tabId);
}
async function openBehind(url){
  const source=await browser.tabs.get(selected);
  const tab=await browser.tabs.create({url:webUrl(url),active:false,windowId:source.windowId,openerTabId:source.id,cookieStoreId:source.cookieStoreId});
  await adopt(tab.id);
}
async function stop(keepBackground=false) {
  const previous = selected;
  if(!keepBackground)backgroundTask=null;
  const revoked=leaseKey;leaseKey=String(++nextLease);
  if(socket?.readyState===WebSocket.OPEN && previous!==null)socket.send(JSON.stringify({type:'lease_revoked',lease_id:revoked}));
  selected = null; reserved = null; openedTabs = []; selectedFrame = 0; frameStale = false; forgetFrames(); ready = false; unreadable = false; continuous = false; opened = false; generation++; ownership++;
  networkInspector.release(context);
  await browser.browserAction.setBadgeText({text:fullBrowserAccess?'ALL':[...sessions.values()].some(s=>s.target!==null)?'ON':''}).catch(() => {});
  if (previous !== null) {
    const frames=await browser.webNavigation.getAllFrames({tabId:previous}).catch(()=>[{frameId:0}]);
    await Promise.all((frames || [{frameId:0}]).map(frame=>browser.tabs.sendMessage(previous,{type:'revoke'},{frameId:frame.frameId}).catch(()=>{})));
  }
}
async function share(tabId,expectedOwner,{keepBackground=false}={}) {
  if(expectedOwner!==undefined)context.guard(expectedOwner);
  if (!socket || socket.readyState !== WebSocket.OPEN || !paired) throw new Error('Connect first.');
  const tab = tabId === undefined ? (await browser.tabs.query({active:true,currentWindow:true}))[0] : await browser.tabs.get(tabId);
  if (!tab || tab.id === undefined) throw new Error('No active browser tab.');
  if(expectedOwner!==undefined)context.guard(expectedOwner);
  assertAvailable(tab.id);
  const beforeStop=ownership;
  await stop(keepBackground);
  if(ownership!==beforeStop+1)throw new Error('Sharing stopped before the tab was prepared.');
  assertAvailable(tab.id);
  reserved = tab.id;
  const stamp = generation, connection = socket;
  try {
  const hasSiteAccess = await browser.permissions.contains({origins:['<all_urls>']});
  const deadline=Date.now()+8000;
  let mainScope=null,loaded=false;
  // The browser unloads tabs that were not used for long.
  if(tab.discarded)await browser.tabs.reload(tab.id);
  while(true) {
    if(stamp!==generation || socket!==connection || !paired)throw new Error('Sharing was stopped while the tab was being prepared.');
    try {
      await browser.tabs.executeScript(tab.id,{file:'/content.js',runAt:'document_end'});
      const reply=await browser.tabs.sendMessage(tab.id,{type:'ping',ref_scope:await refScope()},{frameId:0});
      mainScope=reply?.ref_scope ?? null;break;
    } catch(error) {
      const pending=await browser.tabs.get(tab.id);
      // The page can finish loading after the attempt failed, so only a failure on a page
      // that had already loaded counts.
      if(Date.now()>=deadline || loaded)throw error;
      loaded=!(tab.discarded || pending.status==='loading' || pending.url==='about:blank');
      await new Promise(resolve=>setTimeout(resolve,50));
    }
  }
  if (stamp !== generation || socket !== connection || !paired) {
    await browser.tabs.sendMessage(tab.id, {type:'revoke'}).catch(() => {});
    throw new Error('Sharing was stopped while the tab was being prepared.');
  }
  selected = tab.id; reserved = null;
  frames.set(0,mainScope);
  ready = true;
  continuous = hasSiteAccess;
  await browser.browserAction.setBadgeText({text:fullBrowserAccess?'ALL':'ON'}).catch(() => {});
  return 'Connected. This tab is shared; Stop agent access revokes it.';
  } catch (error) {
    if (stamp === generation && reserved === tab.id) {
      reserved = null;
      await browser.tabs.sendMessage(tab.id, {type:'revoke'}).catch(() => {});
    }
    throw error;
  }
}


function taskStatus(){return backgroundTask?{mode:'background-window',focusPolicy:'never',tab_id:backgroundTask.tabId,window_id:backgroundTask.windowId,paused:backgroundTask.paused,reason:backgroundTask.reason}:null;}
function taskGuard(task,epoch){if(backgroundTask!==task||ownership!==epoch)throw new Error('Background task changed or stopped during setup.');}
async function startBackground(expectedOwner=ownership,{allowWindowSetup=false}={}){
  context.guard(expectedOwner);
  if(backgroundTask)return taskStatus();
  if(!allowWindowSetup)throw new Error('needs_attention: Prepare background work in the extension first. Firefox/Zen window creation can take focus and requires an explicit user action.');
  if(selected===null)throw new Error('Share the intended tab before starting background work.');
  if(!(await browser.permissions.contains({permissions:['tabs']})))throw new Error('Background work needs the optional tabs permission.');
  context.guard(expectedOwner);
  const tab=await browser.tabs.get(selected);context.guard(expectedOwner);
  if(tab.pinned)throw new Error('Unpin this tab before moving it to an agent window.');
  const task={tabId:tab.id,windowId:null,paused:true,reason:'starting',startOnReturn:false};backgroundTask=task;
  await stop(true);const epoch=ownership;
  try{
    const siblings=await browser.tabs.query({windowId:tab.windowId});taskGuard(task,epoch);
    // Keep the person's window alive even when its only tab is moved.
    if(siblings.length===1){await browser.tabs.create({windowId:tab.windowId,url:'about:blank',active:false});taskGuard(task,epoch);}
    // Firefox ignores focused:false on creation. This path is user-initiated;
    // agents can only operate an already prepared task, never create it silently.
    const window=await browser.windows.create({tabId:tab.id,focused:false,incognito:!!tab.incognito,titlePreface:'[Callisto] '});
    taskGuard(task,epoch);task.windowId=window.id;
    const moved=await browser.tabs.get(tab.id);taskGuard(task,epoch);
    if(moved.windowId!==window.id||moved.cookieStoreId!==tab.cookieStoreId)throw new Error('Moved tab identity or cookie session changed. Inspect the page before continuing.');
    task.reason='ready';task.startOnReturn=true;
    const current=await browser.windows.get(window.id);taskGuard(task,epoch);
    if(!current.focused&&current.state!=='minimized')return await resumeBackground(epoch);
    return taskStatus();
  }catch(error){if(backgroundTask===task)await stop();throw error;}
}
async function pauseBackground(reason='paused'){
  if(!backgroundTask)throw new Error('No background task.');
  backgroundTask.paused=true;backgroundTask.reason=reason;backgroundTask.startOnReturn=false;await stop(true);
  return taskStatus();
}
async function resumeBackground(expectedOwner=ownership){
  context.guard(expectedOwner);const task=backgroundTask;
  if(!task)throw new Error('No background task.');
  if(!task.paused)return taskStatus();
  const tab=await browser.tabs.get(task.tabId);taskGuard(task,expectedOwner);
  if(tab.windowId!==task.windowId)throw new Error('needs_attention: The agent tab moved to another window. Take it back before sharing again.');
  const window=await browser.windows.get(task.windowId);taskGuard(task,expectedOwner);
  if(window.focused||window.state==='minimized')throw new Error('needs_attention: Keep the agent window unminimized and switch to your other window before resuming.');
  await browser.tabs.update(task.tabId,{active:true});taskGuard(task,expectedOwner);
  await share(task.tabId,expectedOwner,{keepBackground:true});const epoch=ownership;taskGuard(task,epoch);
  const checked=await browser.windows.get(task.windowId);taskGuard(task,epoch);
  if(checked.focused||checked.state==='minimized'){await stop(true);throw new Error('needs_attention: The agent window cannot run in its current state.');}
  task.paused=false;task.reason=null;task.startOnReturn=false;return taskStatus();
}
async function viewBackground(){
  const task=backgroundTask;await pauseBackground('viewing');const epoch=ownership;taskGuard(task,epoch);
  await browser.tabs.update(task.tabId,{active:true});taskGuard(task,epoch);
  await browser.windows.update(task.windowId,{focused:true});
}
async function checkBackground(owner){
  if(!backgroundTask)return;
  if(backgroundTask.paused)throw new Error('background_paused: Resume the task explicitly from your other window.');
  const task=backgroundTask,tab=await browser.tabs.get(task.tabId);context.guard(owner);
  const window=await browser.windows.get(task.windowId);context.guard(owner);
  if(tab.windowId!==task.windowId||!tab.active||window.focused||window.state==='minimized'){
    await pauseBackground('needs_attention');throw new Error('needs_attention: Background task paused because its window or active tab changed.');
  }
}

async function waitReady(tabId, owner, connection, commandDeadline=Date.now()+8000) {
  const deadline = Math.min(Date.now()+8000,commandDeadline);
  while (!ready) {
    if (selected !== tabId || owner !== ownership || socket !== connection || !paired) throw new Error('Tab sharing was revoked while waiting for the page.');
    if (unreadable) throw new Error('The page did not load, or it does not allow add-ons. The tab is still shared: navigate to try again or to open another page.');
    if (Date.now() >= deadline) throw new Error('The shared page did not become ready within 8 seconds; inspect before retrying.');
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  if (selected !== tabId || owner !== ownership || socket !== connection) throw new Error('The shared tab changed.');
}
function forgetFrames(){frames=new Map();actedFrame=0;preparedFrame=0;}
async function openFrame(tabId,frameId){
  await browser.tabs.executeScript(tabId,{file:'/content.js',frameId,matchAboutBlank:true,runAt:'document_end'});
  const reply=await browser.tabs.sendMessage(tabId,{type:'ping',ref_scope:await refScope()},{frameId});
  if(selected!==tabId)throw new Error('Tab changed while opening the frame.');
  frames.set(frameId,reply?.ref_scope ?? null);
}
// The frame whose script created a ref. Its number starts with the one of that document.
function frameOf(ref){
  const digits=/^ax-(\d{7,20})$/.exec(ref ?? '')?.[1];
  if(!digits)return undefined;
  const scope=Number(BigInt(digits)/1000000n);
  for(const [frame,known] of frames)if(known===scope)return frame;
}
// What the visible frames below `parent` show, for the snapshot of `parent`.
// A slow or refused frame is left out, so that it cannot hold up the page.
async function readFrames(tabId,parent,options,budget={left:12},depth=0){
  const contents={};
  const ids=await browser.tabs.sendMessage(tabId,{type:'frames'},{frameId:parent});
  if(!Array.isArray(ids) || depth===3)return contents;
  await Promise.all(ids.map(async id=>{
    if(budget.left--<=0)return;
    const work=(async()=>{
      if(!frames.has(id))await openFrame(tabId,id);
      const inner=await readFrames(tabId,id,options,budget,depth+1);
      return browser.tabs.sendMessage(tabId,{type:'frame-lines',options:{...options,frames:inner}},{frameId:id});
    })();
    const content=await Promise.race([work,new Promise(done=>setTimeout(done,1500))]).catch(()=>null);
    if(content?.lines)contents[id]=content;
  }));
  return contents;
}
async function parentPoint({frame,x,y,deadline}){
  const tabId=selected,owner=ownership,info=await browser.webNavigation.getFrame({tabId,frameId:frame});
  if(!info || info.parentFrameId<0)throw new Error('Frame is moving or detached.');
  if(!frames.has(info.parentFrameId))await openFrame(tabId,info.parentFrameId);
  context.guard(owner);
  return browser.tabs.sendMessage(tabId,{type:'frame-point',frame,x,y,deadline},{frameId:info.parentFrameId});
}
function documentChanged(){
  selectedFrame=0;frameStale=false;forgetFrames();ready=false;unreadable=false;generation++;
  if(!continuous)void stop();
}
// While a page loads, Firefox also reports pushState and hash changes as "loading".
// The shared document is still there if its page script answers.
async function locationChanged(id){
  const stamp=generation;
  ready=false;
  const same=await browser.tabs.sendMessage(id,{type:'alive'},{frameId:0}).catch(()=>false);
  if(stamp!==generation || selected!==id)return;
  if(same===true)ready=true;else documentChanged();
}
let restoring = null;
async function restorePage(id) {
  if (selected !== id || !continuous || ready || restoring === generation) return;
  const stamp = generation, connection = socket;
  restoring = stamp;
  try {
    if (!(await browser.permissions.contains({origins:['<all_urls>']}))) throw new Error('Website permission was removed.');
    if (opened) {
      if ((await browser.tabs.get(id)).url === 'about:blank') return;
      if (stamp !== generation) return;
    }
    await browser.tabs.executeScript(id,{file:'/content.js',runAt:'document_end'});
    const reply = await browser.tabs.sendMessage(id,{type:'ping',ref_scope:await refScope()},{frameId:0});
    if (stamp !== generation || selected !== id || socket !== connection || !paired) return;
    frames.set(0,reply?.ref_scope ?? null);
    ready = true;unreadable = false;opened = false;
  } catch (error) {
    if (stamp !== generation || selected !== id) return;
    if (!/Missing host permission/.test(error.message)) { await stop(); return; }
    // Website permission is still there, so the agent can go to another page.
    // The events of a failed load can arrive after the next page began to load.
    const tab = await browser.tabs.get(id).catch(()=>null);
    if (stamp === generation && selected === id && tab?.status === 'complete') unreadable = true;
  }
  finally { if (restoring === stamp) restoring = null; }
}


async function executeCommand(request, connection, deadline = Date.now()+10000) {
  const chosen = selected, stamp = generation, owner = ownership;
  if (request.method === 'release') { await stop(); return {released:true}; }
  if (request.method === 'status') {
    const target = chosen === null ? null : await browser.tabs.get(chosen);
    const [active] = target ? await browser.tabs.query({active:true,windowId:target.windowId}) : [];
    // Browser facilities that read the page without this add-on look here.
    let siteError;try{if(target)requireSite(target.url,context.client);}catch(error){siteError=error.message;}
    return {connected:true,...(siteError?{site_error:siteError}:{}),lease_id:leaseKey,fullAccess:fullBrowserAccess,execution:taskStatus()??{mode:fullBrowserAccess?'full-browser':'shared-tab',focusPolicy:fullBrowserAccess?'agent-controlled':'user-controlled',paused:false},sharing:chosen !== null,active:chosen !== null && active?.id === chosen,ready,continuous,browserAccess:await browser.permissions.contains(fullBrowserPermissions),capabilities:{trustedInput:false,trustedBinding:true,frames:'all',playwrightExecution:false,run:true,extract:true,snapshotPagination:true,runFormControls:true,selectorWait:true,targetedObservation:true,networkInspection:true,backgroundWindow:true,fullBrowserControl:true,canonicalActions:true,focusedSnapshot:true,scopedDiff:true,shortRefs:true,drag:true,recording:true,demonstration:true,namedTabs:true,hiddenTabs:true,siteApproval:true}};
  }
  if (Date.now() >= deadline) throw new Error('Command deadline exceeded; inspect before retrying.');
  if (request.method === 'browser') {
    const args = JSON.parse(request.value);
    if (!browserActions.includes(args.action)) throw new Error('Unsupported browser action.');
    return browserControl(args, context, owner);
  }
  await checkBackground(owner);
  if (chosen === null) throw new Error('Agents have no access to a tab. Ask the person to open the Callisto extension and choose Allow full access, or share a tab there.');
  if(askSites)requireSite(firstPage(request) ?? (await browser.tabs.get(chosen)).url,context.client);
  if (request.method === 'network') {
    const args=JSON.parse(request.value);
    if(args.action==='start'){
      const result=await networkInspector.start(context,chosen,args);
      if(owner!==ownership || chosen!==selected || socket!==connection){networkInspector.release(context);throw new Error('Tab sharing changed while starting network capture.');}
      return result;
    }
    if(args.action==='list')return networkInspector.list(context,args);
    if(args.action==='endpoints')return networkInspector.endpoints(context);
    if(['compare','schema','openapi'].includes(args.action))return networkInspector.analyze(context,args);
    if(args.action==='replay'){
      const spec=networkInspector.replayScope(context,args);
      requireSite(spec.url,context.client);
      const result=await executeCommand({method:'page',value:JSON.stringify({action:'api_replay',...spec})},connection,deadline);
      return networkInspector.replayResult(context,result);
    }
    if(args.action==='rules')return networkInspector.rules(context,args.rules);
    if(args.action==='stop')return networkInspector.stop(context);
    if(args.action==='export')return networkInspector.export(context);
    throw new Error('Unsupported network action.');
  }
  if (request.method === 'frames') return {frames:await browser.webNavigation.getAllFrames({tabId:chosen}),selectedFrame};
  if (request.method === 'frame') {
    const id=JSON.parse(request.value).frame_id;
    const listed=await browser.webNavigation.getAllFrames({tabId:chosen});
    if(!listed.some(frame=>frame.frameId===id))throw new Error('Frame no longer exists; list frames again.');
    await openFrame(chosen,id);
    if(owner!==ownership || chosen!==selected)throw new Error('Tab changed while selecting frame.');
    selectedFrame=id;actedFrame=id;frameStale=false;
    return {frameId:id,snapshot:await executeCommand({method:'snapshot'},connection,deadline)};
  }
  if(request.method==='demonstrate'){
    const args=JSON.parse(request.value);
    await executeCommand({method:'page',value:JSON.stringify({action:'recording',operation:'start'})},connection,deadline);
    let confirmed;
    try{confirmed=await executeCommand({method:'handoff',value:JSON.stringify({prompt:args.message,timeout_ms:args.timeout_ms ?? 50000})},connection,deadline);}
    finally{if(owner===ownership && chosen===selected)await executeCommand({method:'page',value:JSON.stringify({action:'recording',operation:'stop'})},connection,Date.now()+2000).catch(()=>{});}
    const recording=await executeCommand({method:'page',value:JSON.stringify({action:'recording',operation:'list',limit:200})},connection,Date.now()+2000);
    return {...confirmed,recording};
  }
  if (request.method === 'handoff') {
    if(backgroundTask){await pauseBackground('needs_attention');throw new Error('needs_attention: View the paused agent window to complete the human step.');}
    await waitReady(chosen,owner,connection);
    const args=JSON.parse(request.value);
    await showBrowserTab(chosen,context,owner);
    const result=await browser.tabs.sendMessage(chosen,{type:'handoff',prompt:args.prompt,timeout_ms:args.timeout_ms},{frameId:0});
    if(owner!==ownership || selected!==chosen || socket!==connection)throw new Error('Tab ownership changed during handoff.');
    if(!result || result.error)throw new Error(result?.error || 'Handoff page did not respond.');
    return result.value;
  }
  if (request.method === 'extract') {
    const args = JSON.parse(request.value);
    const spec = args.spec ?? args;
    if (!spec.fields || typeof spec.fields !== 'object' || !Object.keys(spec.fields).length || Object.keys(spec.fields).length > 20) throw new Error('Provide 1-20 fields.');
    const maxPages = spec.paginate ? Math.max(1, Math.min(Number(spec.paginate.max_pages) || 10, 25)) : 1;
    const totalLimit = 1000;
    const rows = [];
    let pages = 0;
    let truncated = false;
    const readPage = () => executeCommand({ method: 'page', value: JSON.stringify({ action: 'extract', spec }) }, connection, Math.min(deadline, Date.now() + 10000));
    let one = await readPage();
    for (let page = 0; page < maxPages; page++) {
      if (Date.now() >= deadline) throw new Error('Extraction deadline exceeded; inspect before retrying.');
      if (chosen !== selected || owner !== ownership || socket !== connection) throw new Error('Tab sharing changed during extraction.');
      pages++;
      rows.push(...one.rows);
      if (one.omitted) truncated = true;
      if (rows.length >= totalLimit) { if (rows.length > totalLimit || one.has_next) truncated = true; break; }
      if (!spec.paginate || !one.has_next) break;
      if (page + 1 >= maxPages) { truncated = true; break; }
      const stampBefore = generation;
      try {
        await executeCommand({ method: 'page', value: JSON.stringify({ action: 'click_next', selector: spec.paginate.next }) }, connection, Math.min(deadline, Date.now() + 10000));
      } catch (error) {
        // Only a navigation that actually started can explain a dropped reply.
        if (ready && generation === stampBefore) throw error;
      }
      const before = JSON.stringify(one.rows);
      const until = Math.min(deadline, Date.now() + 5000);
      let candidate = '', since = 0, advanced = false;
      while (Date.now() < until) {
        if (chosen !== selected || owner !== ownership || socket !== connection) throw new Error('Tab sharing changed during extraction.');
        if (!ready) await waitReady(chosen, owner, connection, until);
        let next;
        try { next = await readPage(); }
        catch (error) { if (ready) throw error; await new Promise(resolve => setTimeout(resolve, 100)); continue; }
        const current = JSON.stringify(next.rows);
        if (current !== before && next.rows.length > 0) {
          if (candidate !== current) { candidate = current; since = Date.now(); }
          else if (Date.now() - since >= 200) { one = next; advanced = true; break; }
        } else { candidate = ''; since = 0; }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      if (!advanced) throw new Error('Pagination did not produce a stable, different set of rows within 5 seconds; inspect the page before retrying.');
    }
    const tab = await browser.tabs.get(chosen);
    return {
      url: tab.url,
      title: tab.title || '',
      rows: rows.slice(0, totalLimit),
      count: Math.min(rows.length, totalLimit),
      pages,
      truncated,
    };
  }
  if (request.method === 'run') {
    const args = JSON.parse(request.value);
    const steps = args.steps;
    if (!Array.isArray(steps) || !steps.length || steps.length > 40) throw new Error('Expected 1-40 steps.');
    const started = Date.now();
    let completed = 0;
    let extraction = null;
    let passage = null;
    let verification = null;
    for (const step of steps) {
      if (chosen !== selected || owner !== ownership || socket !== connection) throw new Error('Tab sharing changed during the run.');
      try {
        let command = null;
        if (step.action === 'wait') {
          const ms = step.ms;
          if (!Number.isInteger(ms) || ms < 1 || ms > 5000) throw new Error('wait requires integer ms from 1 to 5000.');
          await new Promise(resolve => setTimeout(resolve, Math.min(ms, Math.max(0, deadline-Date.now()))));
        } else if (step.action === 'wait_for') {
          const timeout = step.timeout_ms ?? 5000;
          if (!Number.isInteger(timeout) || timeout < 100 || timeout > 20000) throw new Error('wait_for timeout_ms must be an integer from 100 to 20000.');
          await executeCommand({ method: 'page', value: JSON.stringify(step) }, connection, Math.min(deadline, Date.now()+timeout));
          verification = {step:completed + 1,matched:true};
        } else if (step.action === 'read') {
          passage = await executeCommand({ method: 'page', value: JSON.stringify(step) }, connection, deadline);
        } else if (step.action === 'extract') {
          extraction = await executeCommand({ method: 'extract', value: JSON.stringify(step) }, connection, deadline);
        } else if (step.action === 'navigate') {
          if (!(request.opened && completed === 0)) await executeCommand({ method: 'navigate', value: step.url }, connection, deadline);
          if (!ready) await waitReady(chosen, owner, connection, deadline);
        }
        else if (step.action === 'scroll') command = { method: 'page', value: JSON.stringify({ ...step, action: 'scroll' }) };
        else if (/^(fill|click|submit|select|check|hover|drag)(_(ref|role))?$/.test(step.action)) {
          const method = step.action.split('_')[0];
          command = { method: 'page', value: JSON.stringify({ ...step, action: method }) };
        } else if (step.action === 'press') command = { method: 'page', value: JSON.stringify({ action: 'press', key: step.key }) };
        else throw new Error('Unsupported run step.');
        if (command) await executeCommand(command, connection, deadline);
        if (Date.now() >= deadline) throw new Error('Command deadline exceeded.');
        completed++;
      } catch (error) {
        throw new Error(`Run stopped at step ${completed + 1} (${step.action}); earlier steps may have completed: ${error.message}`);
      }
    }
    const feedback=await executeCommand({method:'page',value:JSON.stringify({action:'feedback'})},connection,deadline).catch(()=>({unavailable:true,needs_observation:true}));
    return {
      completed, elapsed_ms:Date.now() - started, feedback,
      ...(verification ? {verification} : {}),
      ...(passage ? {passage} : {}),
      ...(extraction ? {extraction} : {}),
      ...(args.snapshot ? {snapshot:await executeCommand({method:'snapshot'},connection,deadline)} : {}),
    };
  }
  if (request.method === 'batch') {
    return executeCommand({method:'run',opened:request.opened,value:JSON.stringify({steps:JSON.parse(request.value),snapshot:true})},connection,deadline);
  }
  if (!['snapshot','click','fill','submit','navigate','page','input_prepare','input_validate'].includes(request.method)) throw new Error('Unsupported action.');
  if(request.method==='input_validate' && JSON.parse(request.value).lease_id!==leaseKey)throw new Error('Trusted input lease was revoked.');
  const input=['page','input_prepare'].includes(request.method)?JSON.parse(request.value):{},ref=request.ref ?? input.ref;
  let frame=frameOf(ref) ?? selectedFrame;
  if(request.method==='input_validate')frame=preparedFrame;
  // Keys go to the frame that holds the focus, which the last action moved.
  else if(input.action==='press' && !ref && frames.has(actedFrame))frame=actedFrame;
  if(frameStale && frame===selectedFrame && request.method!=='navigate')throw new Error('The selected frame navigated; list frames and explicitly select it again.');
  const target = await browser.tabs.get(chosen);
  if (!ready && !(unreadable && request.method==='navigate')) await waitReady(chosen,owner,connection,deadline);
  // The page that was loading can have led to another site.
  if(askSites && request.method!=='navigate')requireSite((await browser.tabs.get(chosen)).url,context.client);
  if (Date.now() >= deadline) throw new Error('Command deadline exceeded; inspect before retrying.');
  if (owner !== ownership || chosen !== selected || socket !== connection) throw new Error('Tab sharing changed before the action.');
  if (request.method === 'navigate') {
    if (!continuous || !(await browser.permissions.contains({origins:['<all_urls>']}))) throw new Error('Navigation needs access to websites. Ask the person to choose Allow full access in the Callisto extension.');
    const url = new URL(request.value);
    if (!['http:','https:'].includes(url.protocol) || url.username || url.password) throw new Error('Only HTTP(S) URLs without credentials are supported.');
    let sameDocument = false;
    try { const current = new URL(target.url); current.hash=''; const next=new URL(url.href);next.hash='';sameDocument=current.href===next.href && target.url!==url.href; } catch {}
    if (owner !== ownership || chosen !== selected || socket !== connection) throw new Error('Tab sharing changed before navigation.');
    selectedFrame=0;frameStale=false;forgetFrames();ready=false;unreadable=false;generation++;
    try { await browser.tabs.update(chosen,{url:url.href}); }
    catch (error) { if(chosen===selected && generation===stamp+1)ready=true;throw error; }
    if (sameDocument && chosen===selected && generation===stamp+1)ready=true;
    return {navigationStarted:true,feedback:{tab_id:chosen,frame_id:selectedFrame,url:url.href,ready:false,needs_observation:true}};
  }
  let value=request.value;
  if(request.method==='snapshot'){
    const options=JSON.parse(value ?? '{}');
    // A continuation reads the captured snapshot again, which already has its frames.
    if(!options.offset)value=JSON.stringify({...options,frames:await readFrames(chosen,frame,options).catch(()=>({}))});
    if (owner !== ownership || chosen !== selected || socket !== connection) throw new Error('Tab sharing changed before the action.');
  }
  if(request.method==='input_prepare')preparedFrame=frame;
  if(ref || input.role)actedFrame=frame;
  let result;
  try { result = await browser.tabs.sendMessage(chosen,{type:'action',method:request.method,ref:request.ref,value,deadline},{frameId:frame}); }
  catch (error) {
    if (owner !== ownership || chosen !== selected || socket !== connection) throw new Error('Tab sharing changed during the action; inspect the page before retrying.');
    // Waiting is read-only and can safely resume in the next document, within
    // the original step deadline. Never replay an interrupted input operation.
    if (request.method === 'page' && JSON.parse(request.value).action === 'wait_for' && (stamp !== generation || !ready)) return executeCommand(request,connection,deadline);
    throw new Error(`Page message interrupted; action outcome is unknown. Inspect before retrying: ${error.message}`);
  }
  if (owner !== ownership || chosen !== selected || socket !== connection) throw new Error('Tab sharing changed during the action; inspect the page before retrying.');
  if (!result || result.error) {
    const reason=result?.error || 'The selected page did not respond.';
    throw new Error(reason);
  }
  if(result.value?.feedback)result.value.feedback={...result.value.feedback,tab_id:chosen,frame_id:frame,ready};
  if(input.action==='feedback' && openedTabs.length){
    const tabs=await Promise.all(openedTabs.splice(0).map(id=>browser.tabs.get(id).catch(()=>null)));
    result.value.opened_tabs=tabs.filter(Boolean).map(tab=>({tab_id:tab.id,url:tab.url}));
  }
  const reply=request.method==='input_prepare'?{...result.value,lease_id:leaseKey,tab_id:chosen,frame_id:frame}:result.value;
  return stamp !== generation ? {...reply,navigationStarted:true} : reply;
}

  Object.assign(context,{
    stop,share,executeCommand,startBackground,pauseBackground,resumeBackground,viewBackground,checkBackground,claimTab,prepareFullAccess,openPage,joinGroup,adopt,openBehind,
    async focusChanged(id){
      if(!backgroundTask)return;
      if(!backgroundTask.paused&&backgroundTask.windowId===id)await pauseBackground('viewing');
      else if(backgroundTask.startOnReturn&&id!==backgroundTask.windowId){
        const task=backgroundTask,window=await browser.windows.get(task.windowId);
        if(backgroundTask!==task||!task.startOnReturn||window.focused||window.state==='minimized')return;
        try{await resumeBackground();}catch{if(backgroundTask===task&&task.startOnReturn){task.startOnReturn=false;task.reason='needs_attention';}}
      }
    },
    removed(id){adopted.delete(id);if(selected===id||backgroundTask?.tabId===id)void stop();},
    updated(id,change){if(selected!==id)return;if(change.status==='loading'){if(change.url && ready)void locationChanged(id);else documentChanged();}if(change.status==='complete')void restorePage(id);},
    frameNavigated(id,frame){if(selected!==id)return;frames.delete(frame);if(selectedFrame===frame)frameStale=true;},
    parentPoint,
    permissionsRemoved(permissions){if(backgroundTask&&permissions.permissions?.includes('tabs')){void stop();return;}if(permissions.permissions?.some(p=>['webRequest','webRequestBlocking'].includes(p)) || permissions.origins?.includes('<all_urls>'))void stop();},
    domReady(id){void restorePage(id);}
  });
  Object.defineProperty(context,'target',{get:()=>selected??reserved??backgroundTask?.tabId??null});
  Object.defineProperty(context,'background',{get:taskStatus});
  Object.defineProperty(context,'group',{get:()=>group});
  return context;
}
