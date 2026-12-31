// Run with node tests/extension-content.mjs; uses the mini workspace's Playwright.
// This exercises DOM behavior in disposable Chromium, not Firefox extension APIs.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from '../../mini/node_modules/playwright-core/index.mjs';
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/snap/bin/chromium', headless: true, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  await page.setContent('<label for="email">Email</label><input id="email"><label for="password">Password</label><input id="password" type="password" value="secret"><button id="send">Send</button><button id="disabled" disabled>Disabled</button><script>window.clicked=0;send.onclick=()=>window.clicked++</script>');
  await page.evaluate(() => { window.browser = {runtime:{onMessage:{addListener(fn){ window.callistoListener = fn; }}}}; });
  await page.addScriptTag({ path: fileURLToPath(new URL('../extension/content.js', import.meta.url)) });
  const invoke = (message) => page.evaluate(m => window.callistoListener(m), message);
  const snapshot = await invoke({type:'action', method:'snapshot'});
  assert(!snapshot.value.text.includes('secret'));
  assert(snapshot.value.text.includes('[REDACTED]'));
  const ref = label => snapshot.value.text.split('\n').find(line => line.includes(`"${label}"`)).match(/\[(ax-\d+)\]/)[1];
  const freshRef = async label => (await invoke({type:'action',method:'snapshot'})).value.text.split('\n').find(line => line.includes(label)).match(/\[(ax-\d+)\]/)[1];
  await page.evaluate(() => {
    window.inputEvents = [];
    for (const type of ['input', 'click']) document.addEventListener(type, event => window.inputEvents.push({type, trusted:event.isTrusted}), true);
  });
  assert.equal((await invoke({type:'action',method:'fill',ref:ref('Email'),value:'hello@example.com'})).value.completed,true);
  assert.equal(await page.locator('#email').inputValue(), 'hello@example.com');
  await page.locator('#email').evaluate(el=>el.addEventListener('keydown',event=>{window.keySeen={key:event.key,ctrl:event.ctrlKey,trusted:event.isTrusted};}));
  const pressed=await invoke({type:'action',method:'page',value:JSON.stringify({action:'press',key:'Control+a'})});
  assert.equal(pressed.value.defaultBrowserBehavior,false);
  assert.deepEqual(await page.evaluate(()=>window.keySeen),{key:'a',ctrl:true,trusted:false});
  for (const [key,ctrl] of [['+',false],['Control++',true]]) {
    await invoke({type:'action',method:'page',value:JSON.stringify({action:'press',key})});
    assert.deepEqual(await page.evaluate(()=>window.keySeen),{key:'+',ctrl,trusted:false});
  }
  assert.equal((await invoke({type:'action',method:'click',ref:ref('Send')})).value.completed,true);
  assert.equal(await page.evaluate(() => window.clicked), 1);
  assert.deepEqual(await page.evaluate(() => window.inputEvents), [{type:'input',trusted:false},{type:'click',trusted:false}]);
  assert.match((await invoke({type:'action',method:'click',ref:ref('Disabled')})).error, /disabled/i);
  await page.evaluate(()=>{
    document.title='Fixture';
    document.body.insertAdjacentHTML('beforeend','<form id="form"><label for="query">Search</label><input id="query" role="combobox" name="q" required><button type="submit">Find</button></form>');
    window.submitted=0;document.querySelector('#form').onsubmit=e=>{e.preventDefault();window.submitted++};
  });
  await invoke({type:'ping'});
  assert.equal(await page.title(),'[Callisto] Fixture');
  await page.evaluate(()=>{document.title='Site updated'});
  await page.waitForFunction(()=>document.title==='[Callisto] Site updated');
  const queryRef=await freshRef('combobox "Search"');
  assert.equal((await invoke({type:'action',method:'submit',ref:queryRef})).error,'Form validation failed; complete the required fields before submitting.');
  await invoke({type:'action',method:'fill',ref:queryRef,value:'browser research'});
  const filled=await invoke({type:'action',method:'snapshot'});
  assert(filled.value.text.includes('combobox "Search" =browser research'));
  assert.equal((await invoke({type:'action',method:'submit',ref:queryRef})).value.completed,true);
  assert.equal(await page.evaluate(()=>window.submitted),1);
  await page.evaluate(()=>{
    const host=document.createElement('div'); document.body.append(host);
    host.attachShadow({mode:'open'}).innerHTML='<button>Shadow action</button>';
    host.shadowRoot.querySelector('button').onclick=()=>window.shadowClicked=true;
  });
  const shadowRef=await freshRef('"Shadow action"');
  assert.equal((await invoke({type:'action',method:'click',ref:shadowRef})).value.completed,true);
  assert.equal(await page.evaluate(()=>window.shadowClicked),true);
  await page.evaluate(()=>{const host=[...document.querySelectorAll('div')].find(el=>el.shadowRoot);host.inert=true;});
  assert.match((await invoke({type:'action',method:'click',ref:shadowRef})).error,/not visible/);
  await page.evaluate(()=>{
    document.body.insertAdjacentHTML('afterbegin','<div id="clipped" style="height:50px;overflow:auto"><div style="height:100px"></div><button onclick="window.clippedClicked=true">Clipped control</button></div>');
  });
  const clippedRef=await freshRef('"Clipped control"');
  assert.equal((await invoke({type:'action',method:'click',ref:clippedRef})).value?.completed,true);
  assert.equal(await page.evaluate(()=>window.clippedClicked),true);
  await page.evaluate(()=>{
    document.body.insertAdjacentHTML('beforeend','<section id="observed"><p>Invoice total: 42 dollars</p><button>Open invoice</button></section>');
    const host=document.createElement('div');host.id='observed-shadow';document.body.append(host);host.attachShadow({mode:'open'}).innerHTML='<p>Shadow invoice: 99 dollars</p><button>Shadow invoice</button><div class="shadow-row">S1</div>';
  });
  const observe=options=>invoke({type:'action',method:'snapshot',value:JSON.stringify(options)});
  const observed=await observe({selector:'#observed',max_chars:1000});
  assert(observed.value.text.includes('Invoice total: 42 dollars'));
  assert(observed.value.text.includes('button "Open invoice"'));
  assert(!observed.value.text.includes('Clipped control'));
  assert(!(await observe({selector:'#observed',include_text:false})).value.text.includes('42 dollars'));
  const queried=await observe({selector:'#observed-shadow',query:'99 dollars'});
  assert(queried.value.text.includes('Shadow invoice: 99 dollars'));
  const shadowRows=await invoke({type:'action',method:'page',value:JSON.stringify({action:'extract',spec:{selector:'.shadow-row',fields:{value:{}}}})});
  assert.deepEqual(shadowRows.value.rows,[{value:'S1'}]);
  assert.match((await observe({selector:'[['})).error,/Invalid observation selector/);
  assert.match((await observe({selector:'button'})).error,/exactly one/);
  await page.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<input type="file" aria-label="Attachment">'));
  const uploadRef=await freshRef('"Attachment"');
  const uploaded=await invoke({type:'action',method:'page',value:JSON.stringify({action:'upload',ref:uploadRef,files:[{name:'fixture.bin',data:'AAH/'}]})});
  assert.equal(uploaded.value.completed,true);
  assert.deepEqual(await page.evaluate(async()=>[...new Uint8Array(await document.querySelector('input[type=file]').files[0].arrayBuffer())]),[0,1,255]);
  const human=invoke({type:'handoff',prompt:'Complete the fixture step.',timeout_ms:5000});
  await page.getByText('Callisto needs your help',{exact:true}).waitFor();
  assert.match((await invoke({type:'action',method:'click',ref:shadowRef})).error,/handoff is pending/);
  await page.getByRole('button',{name:'Continue with agent'}).click();
  assert.equal((await human).value.confirmed,true);
  await page.evaluate(()=>{
    const frame=document.createElement('iframe');frame.id='fixture-frame';frame.srcdoc='<button onclick="window.wasClicked=true">Frame action</button>';const wrapper=document.createElement('div');wrapper.append(frame);document.body.prepend(wrapper);
  });
  await page.frameLocator('#fixture-frame').getByRole('button',{name:'Frame action'}).waitFor();
  const child=page.frames().find(frame=>frame!==page.mainFrame());
  await child.evaluate(()=>{window.browser={runtime:{onMessage:{addListener(fn){window.callistoListener=fn;}}}};});
  await child.addScriptTag({path:fileURLToPath(new URL('../extension/content.js',import.meta.url))});
  const frameInvoke=message=>child.evaluate(m=>window.callistoListener(m),message);
  const frameSnapshot=await frameInvoke({type:'action',method:'snapshot'});
  const frameRef=frameSnapshot.value.text.match(/\[(ax-\d+)\]/)[1];
  assert.equal((await frameInvoke({type:'action',method:'click',ref:frameRef})).value.completed,true);
  await page.evaluate(()=>{
    const cover=document.createElement('div');cover.id='frame-cover';const r=document.querySelector('#fixture-frame').getBoundingClientRect();
    cover.style.cssText=`position:fixed;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;background:red;z-index:1000`;document.body.append(cover);
  });
  assert.match((await frameInvoke({type:'action',method:'click',ref:frameRef})).error,/Frame is covered/);
  await page.locator('#frame-cover').evaluate(el=>el.remove());
  await page.locator('#fixture-frame').evaluate(el=>{el.parentElement.style.transform='scale(1.1)';});
  assert.match((await frameInvoke({type:'action',method:'click',ref:frameRef})).error,/Scaled or rotated frame/);
  await page.evaluate(()=>{
    document.body.insertAdjacentHTML('beforeend','<table id="extract-grid"><tbody><tr><td>Alpha</td><td>3</td></tr><tr><td>Beta</td><td>5</td></tr></tbody></table>');
  });
  const extracted=await invoke({type:'action',method:'page',value:JSON.stringify({action:'extract',spec:{selector:'#extract-grid tbody tr',fields:{name:'td:nth-child(1)',total:{selector:'td:nth-child(2)',type:'number'}}}})});
  assert.deepEqual(extracted.value,{url:'about:blank',title:'Site updated',rows:[{name:'Alpha',total:3},{name:'Beta',total:5}],has_next:false,omitted:false});
  const limited=await invoke({type:'action',method:'page',value:JSON.stringify({action:'extract',spec:{selector:'#extract-grid tbody tr',fields:{name:'td:nth-child(1)'},limit:1,include_text:true}})});
  assert.equal(limited.value.rows.length,1);
  assert.equal(limited.value.omitted,true);
  assert.match(limited.value.rows[0]._text,/^Alpha 3$/);
  assert.match((await invoke({type:'action',method:'page',value:JSON.stringify({action:'extract',spec:{selector:'[[',fields:{name:'td'}}})})).error,/Invalid row selector/);
  // A short animation must settle within one action, without replaying a click.
  await page.evaluate(()=>{
    document.body.insertAdjacentHTML('afterbegin','<button id="moving" style="position:relative">Moving action</button>');
    window.movingClicks=0;moving.onclick=()=>window.movingClicks++;
    const start=performance.now();
    window.motion=setInterval(()=>{moving.style.left=`${(performance.now()-start)/2}px`;},10);
    setTimeout(()=>clearInterval(window.motion),220);
  });
  const movingRef=await freshRef('"Moving action"');
  assert.equal((await invoke({type:'action',method:'click',ref:movingRef})).value?.completed,true);
  assert.equal(await page.evaluate(()=>window.movingClicks),1);
  await page.evaluate(()=>{
    document.body.insertAdjacentHTML('afterbegin','<button id="covered">Covered action</button><div id="cover" style="position:fixed;inset:0;background:white;z-index:9999"></div>');
    window.coveredClicks=0;covered.onclick=()=>window.coveredClicks++;
    setTimeout(()=>document.querySelector('#cover').remove(),120);
  });
  const coveredRef=await freshRef('"Covered action"');
  assert.equal((await invoke({type:'action',method:'click',ref:coveredRef})).value?.completed,true);
  assert.equal(await page.evaluate(()=>window.coveredClicks),1);
  await page.evaluate(()=>setTimeout(()=>document.body.insertAdjacentHTML('beforeend','<div id="async-result">'+'ready '.repeat(60)+'</div>'),100));
  const wait=spec=>invoke({type:'action',method:'page',value:JSON.stringify({action:'wait_for',...spec})});
  assert.equal((await wait({selector:'#async-result',state:'visible',timeout_ms:1000})).value?.matched,true);
  assert.equal((await wait({text:'ready '.repeat(60).trim(),timeout_ms:1000})).value?.matched,true);
  assert.equal((await wait({selector:'#missing',state:'hidden',timeout_ms:1000})).value?.matched,true);
  assert.match((await wait({selector:'[[',timeout_ms:100})).error,/Invalid wait selector/);
  assert.match((await wait({selector:'#missing',timeout_ms:100})).error,/timed out/);
  await page.evaluate(()=>setTimeout(()=>document.querySelector('#async-result').remove(),50));
  assert.equal((await wait({selector:'#async-result',state:'detached',timeout_ms:1000})).value?.matched,true);
  await page.evaluate(()=>{
    document.body.insertAdjacentHTML('afterbegin','<div id="persistent-cover" style="position:fixed;inset:0;background:white;z-index:9999"></div>');
  });
  const bounded=await invoke({type:'action',method:'click',ref:coveredRef,deadline:Date.now()+150});
  assert.match(bounded.error,/deadline|covered/);
  assert.equal(await page.evaluate(()=>window.coveredClicks),1);
  await page.locator('#persistent-cover').evaluate(el=>el.remove());
  // Disabled/read-only state must be checked again after waiting for stability.
  await page.evaluate(()=>{
    requestAnimationFrame(()=>{covered.disabled=true;});
  });
  assert.match((await invoke({type:'action',method:'click',ref:coveredRef})).error,/disabled/);
  const pendingWait=wait({selector:'#never-arrives',timeout_ms:5000});
  await page.waitForTimeout(60);
  await invoke({type:'revoke'});
  await invoke({type:'ping'});
  assert.match((await pendingWait).error,/Sharing stopped/);
  await page.evaluate(()=>{
    document.body.innerHTML='<form id="multi"><button name="first">First</button><button name="second">Second</button></form><div class="row">A</div><button id="hidden-next" style="display:none" onclick="document.body.dataset.clicked=1">Next</button>';
    document.querySelector('form').onsubmit=event=>{event.preventDefault();window.submitter=event.submitter.name;};
  });
  const second=await freshRef('"Second"');
  assert.equal((await invoke({type:'action',method:'submit',ref:second})).value.completed,true);
  assert.equal(await page.evaluate(()=>window.submitter),'second');
  const hidden=await invoke({type:'action',method:'page',value:JSON.stringify({action:'click_next',selector:'#hidden-next'})});
  assert.match(hidden.error,/not visible/);
  assert.equal(await page.evaluate(()=>document.body.dataset.clicked),undefined);
  await page.evaluate(()=>{
    document.body.innerHTML=Array.from({length:450},(_,i)=>`<button onclick="window.lastClicked=${i}">Control ${i}</button>`).join('');
  });
  const compact=await invoke({type:'action',method:'snapshot',value:JSON.stringify({max_chars:1000})});
  assert(compact.value.truncated && compact.value.text.length<=1000);
  assert(compact.value.text.endsWith('"'));
  assert(compact.value.next_offset>0 && compact.value.next_offset<450);
  await page.evaluate(()=>document.body.insertAdjacentHTML('afterbegin','<div id="new-observation">New generic text</div><button>Inserted later</button>'));
  const wrongRevision=await invoke({type:'action',method:'snapshot',value:JSON.stringify({offset:compact.value.next_offset,revision:'wrong'})});
  assert.match(wrongRevision.error,/revision/i);
  const lastPage=await invoke({type:'action',method:'snapshot',value:JSON.stringify({offset:compact.value.next_offset,max_chars:30000})});
  assert.equal(lastPage.value.revision,compact.value.revision);
  assert.equal(lastPage.value.live_changed,true);
  assert(!lastPage.value.text.includes('Inserted later'));
  assert.equal(lastPage.value.truncated,false);
  assert.equal(lastPage.value.next_offset,null);
  assert.equal(lastPage.value.text.split('\n').length,450-compact.value.next_offset);
  assert(lastPage.value.text.includes('"Control 449"'));
  const lastRef=lastPage.value.text.split('\n').at(-1).match(/\[(ax-\d+)\]/)[1];
  await invoke({type:'action',method:'snapshot',value:JSON.stringify({preserve_refs:true})});
  assert.equal((await invoke({type:'action',method:'click',ref:lastRef})).value?.completed,true);
  assert.equal(await page.evaluate(()=>window.lastClicked),449);
  const emptyPage=await invoke({type:'action',method:'snapshot',value:JSON.stringify({offset:450})});
  assert.equal(emptyPage.value.text,'');
  assert.equal(emptyPage.value.truncated,false);
  assert.match((await invoke({type:'action',method:'snapshot',value:JSON.stringify({offset:-1})})).error,/Invalid snapshot/);
  const delta=await invoke({type:'action',method:'snapshot',value:JSON.stringify({diff:true,max_chars:1000})});
  assert.equal(delta.value.diff,true);
  assert(delta.value.text.includes('New generic text'));
  assert(delta.value.text.includes('Inserted later'));
  const unchanged=await invoke({type:'action',method:'snapshot',value:JSON.stringify({diff:true,max_chars:1000})});
  assert.equal(unchanged.value.text,'');
  await page.evaluate(()=>document.body.innerHTML='<div>Repeated text</div><div>Repeated text</div><button id="one">One</button><button id="two">Two</button>');
  const beforeDuplicates=await invoke({type:'action',method:'snapshot'});
  await page.evaluate(()=>document.querySelector('div').remove());
  const duplicateDelta=await invoke({type:'action',method:'snapshot',value:JSON.stringify({diff:true})});
  assert.equal(duplicateDelta.value.base_revision,beforeDuplicates.value.revision);
  assert.equal(duplicateDelta.value.text,'- text "Repeated text"');
  await page.evaluate(()=>document.body.insertBefore(document.querySelector('#two'),document.querySelector('#one')));
  const reordered=await invoke({type:'action',method:'snapshot',value:JSON.stringify({diff:true})});
  assert.equal(reordered.value.order_changed,true);
  assert.equal(reordered.value.text,'');
  await page.evaluate(()=>{
    document.body.innerHTML=`<input type="button" value="Archive"><input type="reset"><span id="shared">Unrelated</span>
      <div id="tab" role="tab" aria-label="Shadow tab" style="display:block;width:120px;height:30px"></div><div id="labelled"></div>
      <div id="pager"></div><p id="saving">Saving changes</p>
      <ul>${['Rs. 1,234','128 reviews','4.5 stars','item-5','1,23,456.50','1 299','Rs.500','-2.5e3','.5','none'].map(text=>`<li class="number">${text}</li>`).join('')}</ul>`;
    document.querySelector('#tab').attachShadow({mode:'open'}).innerHTML='<div style="width:120px;height:30px">Tab</div>';
    document.querySelector('#tab').onclick=()=>{window.tabClicked=true;};
    document.querySelector('#labelled').attachShadow({mode:'open'}).innerHTML='<span id="shared">Quantity</span><input aria-labelledby="shared">';
    document.querySelector('#pager').attachShadow({mode:'open'}).innerHTML='<button class="next">Next</button>';
    document.querySelector('#pager').shadowRoot.querySelector('button').onclick=()=>{window.paged=true;};
  });
  const act=async args=>{const reply=await invoke({type:'action',method:'page',value:JSON.stringify(args)});assert(!reply.error,reply.error);return reply.value;};
  const names=(await invoke({type:'action',method:'snapshot'})).value.text;
  for(const control of ['button "Archive"','button "Reset"','textbox "Quantity"'])assert(names.includes(control),names);
  await act({action:'click',role:'button',name:'Archive'});
  await act({action:'click',role:'tab',name:'Shadow tab'});
  assert.equal(await page.evaluate(()=>window.tabClicked),true);
  const numbers=await act({action:'extract',spec:{selector:'.number',fields:{value:{type:'number'}},paginate:{next:'.next'}}});
  assert.deepEqual(numbers.rows.map(row=>row.value),[1234,128,4.5,5,123456.5,1299,500,-2500,.5,null]);
  assert.equal(numbers.has_next,true);
  await act({action:'click_next',selector:'.next'});assert.equal(await page.evaluate(()=>window.paged),true);
  const gone=act({action:'wait_for',text:'Saving changes',state:'hidden',timeout_ms:3000});
  assert.equal(await Promise.race([gone.then(()=>'matched'),new Promise(done=>setTimeout(()=>done('waiting'),200))]),'waiting');
  await page.evaluate(()=>document.querySelector('#saving').remove());
  assert.equal((await gone).matched,true);
  // A container is listed only for text that the lines inside it leave out.
  const linesOf=async html=>{await page.evaluate(html=>{document.body.innerHTML=html;},html);return (await invoke({type:'action',method:'snapshot'})).value.text.replace(/\[ax-\d+\] /g,'').split('\n');};
  assert.deepEqual(await linesOf('<ul><li><a href="#">Home</a></li><li><a href="#">Cart</a> 3 items</li><li><a href="#" aria-label="All guides">See all</a></li><li>Plain</li></ul>'),
    ['link "Home"','listitem "Cart 3 items"','link "Cart"','listitem "See all"','link "All guides"','listitem "Plain"']);
  assert.deepEqual(await linesOf('<ul><li><a href="#">2</a> of 2</li><li><p><a href="#">Nested</a></p></li><li><b><a href="#">Old</a></b><i><a href="#">New</a></i></li></ul>'),
    ['listitem "2 of 2"','link "2"','link "Nested"','link "Old"','link "New"']);
  assert.deepEqual(await linesOf('<table><tr><td>Price</td><td></td><td><button>Buy</button></td></tr></table>'),['cell "Price"','cell ""','button "Buy"']);
  assert.match((await linesOf(`<li>${'word '.repeat(60)}<a href="#">word</a></li>`))[0],/^listitem "word/);
  // Text inside web components is read like the rest of the page.
  await page.evaluate(()=>{
    document.body.innerHTML='<h1>Browser support</h1><x-table><span slot="note">Slotted note</span></x-table><p>After</p>';
    const root=document.querySelector('x-table').attachShadow({mode:'open'});
    root.innerHTML='<style>p{color:red}</style><p>Firefox 71 <b>supported</b></p><p hidden>Secret draft</p><div>Note: <em><slot name="note"></slot></em></div><x-cell style="display:block"></x-cell>';
    root.querySelector('x-cell').attachShadow({mode:'open'}).innerHTML='Nested <i>cell</i>';
  });
  assert.deepEqual((await act({action:'read'})).text.split(/\n+/),['Browser support','Firefox 71 supported','Note: Slotted note','Nested cell','After']);
  assert.equal((await act({action:'read',query:'firefox 71'})).found,true);
  assert.equal((await act({action:'wait_for',text:'nested cell',timeout_ms:500})).matched,true);
  assert.equal((await act({action:'find',query:'Slotted'})).matches.length,1);
  // Neither end of this drag is visible while the other one is.
  await page.evaluate(()=>{
    document.body.innerHTML='<div style="height:100px;overflow:auto"><button>Source</button><div style="height:1000px"></div><button>Destination</button></div><form><input aria-label="Field"><input type="image" alt="Send image" width="20" height="20"></form>';
  });
  const nonce='b'.repeat(64),prepare=args=>invoke({type:'action',method:'input_prepare',value:JSON.stringify({...args,nonce})});
  assert((await prepare({action:'drag',ref:await freshRef('"Source"'),target_ref:await freshRef('"Destination"')})).value);
  assert.match((await invoke({type:'action',method:'input_validate',value:JSON.stringify({nonce})})).error,/visible together/);
  for(const [role,name] of [['textbox','Field'],['textbox','Send image']])assert.equal((await prepare({action:'submit',role,name})).value.submit_via,'click');
  await page.evaluate(()=>document.body.innerHTML='<input aria-label="First"><input aria-label="Other">');
  const inputNonce='a'.repeat(64);
  assert((await invoke({type:'action',method:'input_prepare',value:JSON.stringify({action:'fill',role:'textbox',name:'First',nonce:inputNonce})})).value);
  await page.locator('[aria-label="Other"]').focus();
  const focusChanged=await invoke({type:'action',method:'input_validate',value:JSON.stringify({nonce:inputNonce,keyboard:true})});
  assert.match(focusChanged.error,/focus changed/);
  const interrupted=invoke({type:'handoff',prompt:'This step will be revoked.',timeout_ms:5000});
  await page.getByText('This step will be revoked.',{exact:true}).waitFor();
  await invoke({type:'revoke'});
  assert.match((await interrupted).error,/Sharing stopped/);
  assert.equal(await page.title(),'Site updated');
  assert.match((await invoke({type:'action',method:'click',ref:ref('Send')})).error, /sharing stopped/i);
  // A page can insist on its own title. Neither side may keep rewriting it: that hangs the tab
  // and, with a page that adds a prefix, grows the title until the browser runs out of memory.
  for (const [name,restore,free] of [
    ['prefix',"if(!document.title.startsWith('(3) '))document.title='(3) '+document.title","(3) Next"],
    ['exact',"if(document.title!==window.wanted)document.title=window.wanted","Next"]
  ]) {
    const rival=await browser.newPage();
    await rival.setContent('<title>(3) Inbox</title><p>Mail</p>');
    await rival.evaluate(restore=>{
      window.browser={runtime:{onMessage:{addListener(fn){window.callistoListener=fn;}}}};
      window.wanted=document.title;window.rewrites=0;
      const insist=new Function(restore);
      new MutationObserver(()=>{if(++window.rewrites<200)insist();}).observe(document.head,{childList:true,subtree:true,characterData:true});
    },restore);
    await rival.addScriptTag({path:fileURLToPath(new URL('../extension/content.js',import.meta.url))});
    const send=message=>rival.evaluate(m=>window.callistoListener(m),message);
    await send({type:'ping'});
    await rival.waitForTimeout(100);
    const {rewrites,title}=await rival.evaluate(()=>({rewrites:window.rewrites,title:document.title}));
    assert(rewrites<20,`${name}: the page and Callisto rewrote the title ${rewrites} times`);
    assert(title.length<40,`${name}: the title grew to ${title.length} characters`);
    assert.equal((await send({type:'action',method:'snapshot'})).value.title,'(3) Inbox');
    await rival.evaluate(()=>{window.wanted='Next';document.title='Next';});
    await send({type:'revoke'});
    await rival.waitForTimeout(50);
    assert.equal(await rival.title(),free);
    await rival.close();
  }
  // The parent of a frame says why a click cannot work, and then stops answering. The reason
  // counts, also when the timer of the last check ends just before the deadline.
  const outer=await browser.newPage();
  await outer.route('**/*',route=>route.fulfill({contentType:'text/html',body:route.request().url().includes('shop')?'<iframe src="http://bank.test/"></iframe>':'<button>Pay</button>'}));
  await outer.goto('http://shop.test/');
  await outer.frameLocator('iframe').getByRole('button').waitFor();
  const inner=outer.frames()[1];
  await inner.evaluate(()=>{
    let asked=0;const timer=window.setTimeout.bind(window);window.setTimeout=(work,ms)=>timer(work,ms>100?ms-5:ms);
    window.browser={runtime:{getFrameId:()=>7,onMessage:{addListener(fn){window.callistoListener=fn;}},connect(){
      let answer;return {disconnect(){},onDisconnect:{addListener(){}},onMessage:{addListener(fn){answer=fn;}},
        postMessage(){if(!asked++)timer(()=>answer({error:'Frame is covered or outside the parent viewport.'}),0);}};
    }}};
  });
  await inner.addScriptTag({path:fileURLToPath(new URL('../extension/content.js',import.meta.url))});
  const ask=message=>inner.evaluate(m=>window.callistoListener(m),message);
  const pay=(await ask({type:'action',method:'snapshot'})).value.text.match(/\[(ax-\d+)\]/)[1];
  assert.match((await ask({type:'action',method:'click',ref:pay})).error,/^Frame is covered/);
  await outer.close();
  console.log('DOM bridge checks passed (disposable Chromium).');
} finally { await browser.close(); }
