import assert from 'node:assert/strict';
import {chromium} from '../../mini/node_modules/playwright-core/index.mjs';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/snap/bin/chromium',headless:true,args:['--no-sandbox']});
try{
 const page=await browser.newPage({viewport:{width:380,height:800}});
 await page.addInitScript(()=>{
  window.state={connected:false,paired:false,shared_tabs:0,background_tasks:[],permissions:{}};window.messages=[];window.grants=[];
  window.browser={runtime:{sendMessage:async message=>{messages.push(message.type);if(message.type==='ui-status')return structuredClone(state);if(message.type==='pair'){state.connected=true;state.paired=true;return {message:'Connected.'};}if(message.type==='share'){state.shared_tabs=1;return {message:'This tab is shared.'};}if(message.type==='background-share'){state.shared_tabs=1;state.background_tasks=[{tab_id:42,paused:false,reason:null}];return {message:'Background work started.'};}if(message.type==='background-control'){const t=state.background_tasks[0];if(message.action==='take-back'){state.background_tasks=[];state.shared_tabs=0;}else{t.paused=message.action!=='resume';t.reason=message.action==='view'?'viewing':t.paused?'paused':null;state.shared_tabs=t.paused?0:1;}return {message:'Updated task.'};}if(message.type==='full-access'){state.full_access=message.enabled;state.shared_tabs=0;return {message:message.enabled?'Full browser control enabled.':'Full browser control stopped.'};}if(message.type==='ask-sites'){state.ask_sites=message.enabled;state.sites=[];return {message:message.enabled?'Agents now need your approval for each site.':'Agents can use every site.'};}if(message.type==='site-decision'){for(const site of state.sites)if(site.site===message.site)site.allowed=message.allowed;return {};}if(message.type==='stop'){state.full_access=false;state.shared_tabs=0;state.background_tasks=[];return {message:'Sharing stopped.'};}if(message.type==='forget'){state.paired=false;state.connected=false;state.reconnecting=false;return {message:'Pairing forgotten.'};}}},permissions:{request:async permission=>{grants.push(permission);return false;}}};
 });
 await page.goto(pathToFileURL(resolve('packages/firefox-rs/extension/popup.html')).href);
 const title=name=>page.getByRole('heading',{name,exact:true}).waitFor(),notice=()=>page.locator('#notice').textContent(),fullAccess=()=>page.evaluate(()=>!!state.full_access);
 const allow=answer=>page.evaluate(yes=>{browser.permissions.request=async permission=>{grants.push(permission);return yes;};},answer);
 await title('Runtime not connected');assert.deepEqual(await page.evaluate(()=>grants),[]);
 assert.equal(await page.locator('#share').isVisible(),false);assert.equal(await page.locator('#full-mode').isVisible(),false);assert.match(await page.locator('#access-hint').textContent(),/any website you are signed in to/);
 await page.locator('#code').fill('invalid');await page.locator('#pair').click();assert.equal(await page.locator('#code').inputValue(),'invalid');assert.match(await notice(),/complete pairing code/);assert.deepEqual(await page.evaluate(()=>grants),[]);
 // The person refuses the permissions: connected, but without access.
 await page.locator('#code').fill('127.0.0.1:12345#'+'a'.repeat(64));await page.locator('#pair').click();await title('Connected · agents have no access');
 assert.match(await notice(),/did not get your permission/);assert.equal(await fullAccess(),false);assert.equal(await page.locator('#pair-form').isHidden(),true);
 const asked=(await page.evaluate(()=>grants)).at(-1);assert.deepEqual(asked.origins,['<all_urls>']);for(const name of ['tabs','tabHide','sessions','cookies'])assert(asked.permissions.includes(name));
 await allow(true);await page.locator('#full-mode').click();await title('Agents have full access');assert.equal(await page.locator('#full-mode').isHidden(),true);
 // The person decides about each site.
 const ask=page.getByLabel('Ask me before agents use a new site'),site=page.locator('.site');
 assert.equal(await ask.isChecked(),false);await ask.check();assert.match(await notice(),/need your approval/);assert.equal(await page.evaluate(()=>state.ask_sites),true);
 await page.evaluate(()=>{state.sites=[{site:'a-very-long-subdomain-name.of-a-site.example.test:8443',allowed:null,client:'codex'}];window.dispatchEvent(new Event('focus'));});
 await page.getByText('codex wants to use a-very-long-subdomain-name.of-a-site.example.test:8443',{exact:true}).waitFor();assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
 await site.getByRole('button',{name:/^Allow /}).click();await page.getByText(/example\.test:8443: allowed$/).waitFor();
 await site.getByRole('button',{name:/^Ask again /}).click();await site.getByRole('button',{name:/^Refuse /}).click();await page.getByText(/example\.test:8443: refused$/).waitFor();
 await page.locator('#stop').click();await title('Connected · agents have no access');assert.equal(await page.locator('#stop').isDisabled(),true);assert.equal(await page.locator('#site-access').isHidden(),true);
 // One tab only.
 await page.getByText('Limit agents to one tab',{exact:true}).click();await page.locator('#share').click();await title('Agents can use one tab');
 await page.locator('#stop').click();await title('Connected · agents have no access');
 await allow(false);await page.getByText('Work in a separate window',{exact:true}).click();
 await page.locator('#background-start').click();assert.match(await notice(),/not granted/);assert.equal(await page.evaluate(()=>messages.includes('background-share')),false);
 await allow(true);await page.locator('#background-start').click();await page.getByRole('heading',{name:'Background task',exact:true}).waitFor();assert.deepEqual(await page.evaluate(()=>grants.at(-1)),{permissions:['tabs']});
 await page.evaluate(()=>{state.background_tasks[0].paused=true;state.background_tasks[0].reason='ready';window.dispatchEvent(new Event('focus'));});await page.getByText('Ready. Return to your other window to start automatically.',{exact:true}).waitFor();assert.equal(await page.getByRole('button',{name:'Pause',exact:true}).isEnabled(),true);
 await page.evaluate(()=>{state.background_tasks[0].paused=false;state.background_tasks[0].reason=null;window.dispatchEvent(new Event('focus'));});await page.getByRole('button',{name:'Pause',exact:true}).waitFor();
 await page.getByRole('button',{name:'Pause',exact:true}).click();await page.getByRole('button',{name:'Resume',exact:true}).waitFor();assert.equal(await page.locator('#stop').isEnabled(),true);
 await page.getByRole('button',{name:'Resume',exact:true}).click();await page.getByRole('button',{name:'Pause',exact:true}).waitFor();
 await page.getByRole('button',{name:'View',exact:true}).click();await page.getByText('Paused for viewing. Resume from your other window.',{exact:true}).waitFor();
 await page.getByRole('button',{name:'Take back',exact:true}).click();assert.equal(await page.locator('#background-tasks').isHidden(),true);
 await allow(false);await page.locator('#optional > summary').click();await page.locator('#network').click();assert.match(await notice(),/not granted/);
 // Stop while the browser still asks.
 await page.evaluate(()=>{browser.permissions.request=()=>new Promise(resolve=>{window.finishFullGrant=resolve;});});
 await page.locator('#full-mode').click();await page.waitForFunction(()=>typeof window.finishFullGrant==='function');await page.locator('#stop').click();await page.evaluate(()=>window.finishFullGrant(true));await page.getByText('Cancelled. Agents have no access.',{exact:true}).waitFor();assert.equal(await fullAccess(),false);
 await page.evaluate(()=>{state.connected=false;state.reconnecting=true;window.dispatchEvent(new Event('focus'));});await page.getByRole('heading',{name:'Reconnecting to runtime'}).waitFor();
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
 await page.getByText('Recovery and pairing',{exact:true}).click();await page.locator('#forget').click();await page.getByRole('heading',{name:'Runtime not connected'}).waitFor();assert.equal(await page.locator('#pair-form').isVisible(),true);
 await page.evaluate(()=>document.documentElement.style.zoom='2');assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
 console.log('Extension UI: pairing, revocation, explicit permissions, recovery, wrapping and zoom passed.');
}finally{await browser.close();}
