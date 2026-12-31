'use strict';
(() => {
 const byId=id=>document.getElementById(id);let state=null,busy=false,revision=0,taskRevision='',siteRevision='',accessIntent=0,requestingFull=false;
 function notice(text,error=false){byId('notice').textContent=text;byId('notice').dataset.error=String(error);}
 function render(){
  if(!state)return;
  const count=state.shared_tabs,tasks=state.background_tasks;
  const [title,copy]=!state.connected?(state.paired?
     ['Reconnecting to runtime','Start your agent, and Callisto connects by itself. Your choice of access stays.']:
     ['Runtime not connected','Start Callisto in your agent, then enter its pairing code below.']):
   state.full_access?['Agents have full access','They can open and use tabs, read and change websites you are signed in to, and use cookies, history, bookmarks and downloads. An action already sent may finish after you stop.']:
   tasks.length?[tasks.every(t=>t.paused)?'Background work paused':'Background control active','The agent can use only the tab in its window. View pauses it first.']:
   count?[count===1?'Agents can use one tab':`Agents can use ${count} tabs`,'Agents keep working in a shared tab while you use other tabs.']:
   ['Connected · agents have no access','Allow full access, or limit agents to one tab below.'];
  byId('connection-title').textContent=title;byId('connection-copy').textContent=copy;
  byId('pair-form').hidden=!!state.paired;
  byId('access-actions').hidden=!state.connected;
  if(byId('share'))byId('share').disabled=!state.connected||busy;
  if(byId('background-start'))byId('background-start').disabled=!state.connected||busy;
  renderTasks(tasks);renderSites();
  byId('stop').disabled=!count&&!tasks.length&&!state.full_access&&!requestingFull;byId('pair').disabled=busy;byId('forget').disabled=!state.paired||busy;
  byId('full-mode').hidden=!!state.full_access;byId('full-mode').disabled=busy;
  for(const key of ['navigation','network','containers'])byId(key+'-state').textContent=state.permissions[key]?'Enabled':'Not granted';
 }
 function renderSites(){
  byId('site-access').hidden=!state.full_access;byId('ask-sites').checked=!!state.ask_sites;byId('ask-sites').disabled=busy;
  const sites=state.sites??[],signature=JSON.stringify(sites);if(signature===siteRevision)return;siteRevision=signature;
  const root=byId('sites');root.replaceChildren();
  for(const {site,allowed,client} of sites){
   const row=document.createElement('div'),text=document.createElement('p'),actions=document.createElement('div');row.className='site';actions.className='actions';
   text.textContent=allowed===null?`${client} wants to use ${site}`:`${site}: ${allowed?'allowed':'refused'}`;
   for(const [label,decision] of allowed===null?[['Allow',true],['Refuse',false]]:[['Ask again',null]]){
    const button=document.createElement('button');button.textContent=label;button.setAttribute('aria-label',`${label} ${site}`);
    button.addEventListener('click',()=>perform(()=>browser.runtime.sendMessage({type:'site-decision',site,allowed:decision})));actions.append(button);
   }
   row.append(text,actions);root.append(row);
  }
 }
 function renderTasks(tasks){
  const signature=JSON.stringify(tasks);if(signature===taskRevision)return;taskRevision=signature;
  const focusKey=document.activeElement?.dataset?.taskControl,root=byId('background-tasks');root.replaceChildren();root.hidden=!tasks.length;
  for(const [index,task] of tasks.entries()){
   const row=document.createElement('section');row.className='background-task';
   const title=document.createElement('h2');title.textContent=tasks.length===1?'Background task':`Background task ${index+1}`;row.append(title);
   const status=document.createElement('p');status.className='hint';status.textContent=task.reason==='starting'?'Preparing agent window…':task.paused?(task.reason==='ready'?'Ready. Return to your other window to start automatically.':task.reason==='viewing'?'Paused for viewing. Resume from your other window.':task.reason==='needs_attention'?'Paused. Check the agent window, then resume from your other window.':'Paused. Its tab remains reserved.'):'Agent control is active without raising its window. Keep it unminimized.';row.append(status);
   const actions=document.createElement('div');actions.className='actions';
   const resume=task.paused&&task.reason!=='ready';
   for(const [action,label] of [['view','View'],[resume?'resume':'pause',resume?'Resume':'Pause'],['take-back','Take back']]){
    const button=document.createElement('button');button.textContent=label;button.dataset.taskControl=task.tab_id+':'+action;
    button.disabled=task.reason==='starting';if(action==='take-back')button.className='danger';
    button.addEventListener('click',()=>{const work=()=>browser.runtime.sendMessage({type:'background-control',tab_id:task.tab_id,action});if(action==='resume')void perform(work);else void (async()=>{try{const result=await work();notice(result.message,result.message?.startsWith('Error:'));}catch(error){notice(error.message,true);}await refresh();})();});
    actions.append(button);
   }
   row.append(actions);root.append(row);
  }
  if(focusKey)[...root.querySelectorAll('button')].find(b=>b.dataset.taskControl===focusKey&&!b.disabled)?.focus();
 }
 async function refresh(){const stamp=++revision;try{const next=await browser.runtime.sendMessage({type:'ui-status'});if(stamp!==revision)return;if(typeof next?.connected!=='boolean')throw Error('Extension state unavailable. Reload the extension and try again.');state=next;render();}catch(error){if(stamp===revision)notice(error.message,true);}}
 async function perform(work){if(busy)return;busy=true;render();try{const result=await work();if(result?.message?.startsWith('Error:'))throw Error(result.message.slice(7));notice(result?.message||'Updated.');}catch(error){notice(error.message,true);}finally{busy=false;await refresh();}}
 const fullAccess={origins:['<all_urls>'],permissions:['tabs','cookies','bookmarks','history','downloads','sessions','tabHide']};
 const send=async message=>{const result=await browser.runtime.sendMessage(message);if(result?.message?.startsWith('Error:'))throw Error(result.message.slice(7));return result;};
 // The browser shows its question only if it is asked first, directly in the click.
 // It may close the popup meanwhile. The background then finishes without it.
 function allowFull(first){
  const intent=++accessIntent,asked=browser.permissions.request(fullAccess);requestingFull=true;
  asked.catch(()=>{});
  void perform(async()=>{try{
   await first?.();
   const granted=await asked;
   if(intent!==accessIntent)return {message:'Cancelled. Agents have no access.'};
   if(!granted)return {message:'The browser did not get your permission, so agents have no full access. You can allow it later, or share one tab.'};
   return await send({type:'full-access',enabled:true});
  }finally{requestingFull=false;}});
 }
 byId('pair-form').addEventListener('submit',event=>{event.preventDefault();if(busy)return;const code=byId('code').value.trim();if(!/^127\.0\.0\.1:\d{1,5}#[0-9a-f]{64}$/.test(code)){notice('Use the complete pairing code from Callisto, beginning with 127.0.0.1:',true);byId('code').focus();return;}allowFull(()=>send({type:'pair',code,full:true}));});
 byId('full-mode').addEventListener('click',()=>{if(!busy)allowFull(()=>send({type:'allow-full'}));});
 byId('background-start')?.addEventListener('click',()=>perform(async()=>{if(!(await browser.permissions.request({permissions:['tabs']})))return {message:'Tab management was not granted. The tab stays where it is.'};return browser.runtime.sendMessage({type:'background-share'});}));
 byId('share')?.addEventListener('click',()=>perform(()=>browser.runtime.sendMessage({type:'share'})));
 byId('ask-sites').addEventListener('change',event=>{const enabled=event.target.checked;void perform(()=>browser.runtime.sendMessage({type:'ask-sites',enabled}));});
 // Revocation stays available even while another operation is pending.
 byId('stop').addEventListener('click',async()=>{accessIntent++;requestingFull=false;try{notice((await browser.runtime.sendMessage({type:'stop'})).message);}catch(error){notice(error.message,true);}await refresh();});
 byId('forget').addEventListener('click',()=>perform(()=>browser.runtime.sendMessage({type:'forget'})));
 byId('settings')?.addEventListener('click',()=>browser.runtime.openOptionsPage());
 function permission(id,request,success){byId(id).addEventListener('click',()=>perform(async()=>{const granted=await browser.permissions.request(request);if(!granted)return {message:'Permission was not granted. Existing access is unchanged.'};return typeof success==='function'?success():{message:success};}));}
 permission('allow',{origins:['<all_urls>']},'Navigation allowed. Share the tab again to use it.');
 permission('network',{origins:['<all_urls>'],permissions:['webRequest','webRequestBlocking']},'Network access enabled. The agent must start a capture with explicit origins.');
 permission('containers',{permissions:['cookies']},()=>browser.runtime.sendMessage({type:'enable-containers'}));
 window.addEventListener('focus',refresh);setInterval(()=>{if(!document.hidden)void refresh();},1500);void refresh();
})();
