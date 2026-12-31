'use strict';
(() => {
  // executeScript may be invoked again when the person re-shares this tab.
  if (globalThis.__callistoTabBridge) return;
  globalThis.__callistoTabBridge = true;
  const nodeRefs = new WeakMap();
  let current = new Map();
  let refScope = null, refSequence = 0;
  let enabled = true;
  let lease = 0;
  let handoff = null;
  let preparedInput = null;
  const pendingWaits = new Set();
  const pendingRequests = new Set();
  function finishHandoff(error) {
    if (!handoff) return;
    const pending=handoff; handoff=null;
    clearTimeout(pending.timer); pending.banner.remove();
    pending.resolve(error ? {error} : {value:{confirmed:true}});
  }
  const titlePrefix = '[Callisto] ';
  const hasTitleMarker = title => title === titlePrefix.trimEnd() || title.startsWith(titlePrefix);
  const withoutTitleMarker = title => title === titlePrefix.trimEnd() ? '' : title.startsWith(titlePrefix) ? title.slice(titlePrefix.length) : title;
  // Some pages rewrite their title whenever it changes, for example to keep an unread count
  // first. Restoring the marker each time would never end: it hangs the tab, and a page that
  // adds to the title makes it grow until memory runs out. Such a page keeps its own title.
  let marked = false, contested = false, pageTitle = null, restores = 0, restoresSince = 0;
  function showMarker() {
    const title = document.title;
    if (contested || hasTitleMarker(title)) return;
    const shown = pageTitle === null ? null : (titlePrefix + pageTitle).trimEnd();
    if (shown && title.includes(shown)) {
      contested = true;
      document.title = pageTitle || title.replace(shown, '').trim();
      return;
    }
    if (Date.now() - restoresSince > 1000) { restoresSince = Date.now(); restores = 0; }
    if (++restores > 5) { contested = true; return; }
    pageTitle = title;
    document.title = titlePrefix + title;
  }
  const titleObserver = new MutationObserver(() => { if (marked) showMarker(); });
  function mark() {
    if (window !== window.top) return;
    marked = true;
    showMarker();
    titleObserver.observe(document.head,{childList:true,subtree:true,characterData:true});
  }
  function unmark() {
    if (window !== window.top) return;
    marked = false; titleObserver.disconnect();
    document.title = withoutTitleMarker(document.title);
  }
  // Firefox shows closed shadow roots to extensions.
  const shadow = el => el?.openOrClosedShadowRoot ?? el?.shadowRoot ?? null;
  const frameIdOf = target => browser.runtime.getFrameId?.(target) ?? -1;
  function focusedElement() {
    let el=document.activeElement;
    while(shadow(el)?.activeElement)el=shadow(el).activeElement;
    return el;
  }
  function deepest(hit,x,y) {
    while(shadow(hit)){
      const inner=shadow(hit).elementFromPoint(x,y);
      if(!inner || inner===hit)break;
      hit=inner;
    }
    return hit;
  }
  function newRef() {
    const bits = crypto.getRandomValues(new Uint32Array(2));
    return `ax-${(BigInt(bits[0]) * 4294967296n + BigInt(bits[1])).toString()}`;
  }
  function reference(el) {
    let ref = nodeRefs.get(el);
    if (!ref) {
      if(refScope!==null && refSequence>=999999)throw new Error('Document reference capacity reached; navigate before assigning more refs.');
      ref = refScope===null ? newRef() : `ax-${BigInt(refScope)*1000000n+BigInt(++refSequence)}`;
      nodeRefs.set(el, ref);
    }
    current.set(ref, el);
    return ref;
  }
  function role(el) {
    const explicit = el.getAttribute('role')?.trim().split(/\s+/)[0];
    if (explicit) return explicit;
    if (el.tagName === 'BUTTON') return 'button';
    if (el.tagName === 'A' && el.hasAttribute('href')) return 'link';
    if (el.tagName === 'TEXTAREA') return 'textbox';
    if (el.tagName === 'SELECT') return 'combobox';
    if (el.tagName === 'INPUT') {
      const type = el.type;
      if (['checkbox','radio'].includes(type)) return type;
      if (['button','submit','reset'].includes(type)) return 'button';
      return type === 'search' ? 'searchbox' : 'textbox';
    }
    if (/^H[1-6]$/.test(el.tagName)) return 'heading';
    const textRoles={P:'paragraph',LI:'listitem',TD:'cell',TH:'columnheader',DT:'term',DD:'definition',PRE:'code',BLOCKQUOTE:'blockquote'};
    return textRoles[el.tagName] || '';
  }
  const clean = text => String(text || '').replace(/\s+/g,' ').trim();
  function composedClosest(el,selector) {
    for(let node=el;node;node=node.parentElement||node.getRootNode()?.host)if(node.matches(selector))return node;
    return null;
  }
  function composedContains(el,node) {
    for(;node;node=node.parentElement||node.getRootNode()?.host)if(node===el)return true;
    return false;
  }
  function hitTest(el) {
    const box=el.getBoundingClientRect();
    const x=Math.max(0,box.left)+(Math.min(innerWidth,box.right)-Math.max(0,box.left))/2;
    const y=Math.max(0,box.top)+(Math.min(innerHeight,box.bottom)-Math.max(0,box.top))/2;
    return {x,y,received:composedContains(el,deepest(document.elementFromPoint(x,y),x,y))};
  }
  function name(el) {
    const labelled = el.getAttribute('aria-labelledby');
    const root = el.getRootNode(), ids = root.getElementById ? root : document;
    const labels = labelled?.split(/\s+/).map(id => clean(ids.getElementById(id)?.textContent)).filter(Boolean).join(' ');
    return clean(el.getAttribute('aria-label') || labels || [...(el.labels || [])].map(e=>e.innerText).join(' ') || el.getAttribute('alt') || el.getAttribute('placeholder') || el.innerText || el.getAttribute('title') || (el.matches('input[type=button],input[type=submit],input[type=reset],button[type=submit]') ? el.value || {submit:'Submit',reset:'Reset'}[el.type] : ''));
  }
  function visible(el) {
    const rect = el.getBoundingClientRect(), css = getComputedStyle(el);
    return !!rect.width && !!rect.height && css.display !== 'none' && css.visibility === 'visible' && !composedClosest(el,'[hidden],[inert],[aria-hidden="true"]');
  }
  function* elements(root, selector) {
    for (const el of root.querySelectorAll('*')) {
      if (el.matches(selector)) yield el;
      if (shadow(el)) yield* elements(shadow(el), selector);
    }
  }
  function queryDeep(root,selector) {
    const matches=[...root.querySelectorAll(selector)];
    if(root.nodeType===Node.ELEMENT_NODE && shadow(root))matches.push(...queryDeep(shadow(root),selector));
    for(const el of root.querySelectorAll('*'))if(shadow(el))matches.push(...queryDeep(shadow(el),selector));
    return matches;
  }
  function clearPreparedInput(){
    if(!preparedInput)return;
    const {el,nonce}=preparedInput;
    if(el?.getAttribute('data-callisto-target')===nonce)el.removeAttribute('data-callisto-target');
    if(document.documentElement.getAttribute('data-callisto-lease')===nonce)document.documentElement.removeAttribute('data-callisto-lease');
    preparedInput=null;
  }
  function selectValue(el,value){
    const enabled=[...el.options].filter(o=>!o.disabled && !o.parentElement.disabled);
    const exact=enabled.find(o=>o.value===value);if(exact)return exact.value;
    const labels=enabled.filter(o=>clean(o.label)===value);
    if(labels.length===1)return labels[0].value;
    throw new Error(`Select value or unique label required. Enabled options: ${JSON.stringify(enabled.slice(0,30).map(o=>({label:clean(o.label),value:o.value})))}`);
  }
  async function prepareInput(args,deadline){
    if(typeof args.nonce!=='string' || !/^[a-f0-9]{64}$/.test(args.nonce))throw new Error('Invalid input binding nonce.');
    if(!['bind','click','fill','press','hover','check','select','submit','drag'].includes(args.action))throw new Error('Unsupported trusted input action.');
    clearPreparedInput();
    let el;
    if(args.action==='press'){
      el=focusedElement();
      if(!el || el===document.body)throw new Error('Focus a control before pressing a key.');
    }else if(args.action!=='bind'){
      if(args.ref)el=current.get(args.ref);
      else if(args.selector){
        if(typeof args.selector!=='string' || args.selector.length>500)throw new Error('Invalid native input selector.');
        const matches=queryDeep(document,args.selector);if(matches.length!==1)throw new Error('Native input selector must match exactly one element.');el=matches[0];
      }else{
        const until=Math.min(deadline,Date.now()+2000),expected=lease;
        for(;;){
          if(!enabled || lease!==expected)throw new Error('Sharing changed while resolving input.');
          const matches=[...elements(document,'button,a[href],input,textarea,select,[role]')].filter(el=>visible(el) && role(el)===args.role && name(el)===args.name);
          if(matches.length>1)throw new Error('Role locator must match exactly one visible element.');
          if(matches.length){el=matches[0];break;}
          if(Date.now()>=until)throw new Error('Trusted input role locator did not match.');
          await pause(25);
        }
      }
      if(!el?.isConnected)throw new Error('Unknown or stale reference; capture a new snapshot.');
    }
    let dropTarget=null;
    if(args.action==='drag'){
      if(el.draggable)throw new Error('Trusted HTML5 drag/drop is unsupported by this Firefox adapter. Explicitly disable trusted input for synthetic HTML drag/drop, or use handoff.');
      dropTarget=current.get(args.target_ref);
      await actionable(args.target_ref,'click',deadline);
    }
    let submit_via='click';
    if(args.action==='submit'){
      const form=el.form;if(!form || !HTMLFormElement.prototype.checkValidity.call(form))throw new Error('Target needs a valid associated form.');
      const submitSelector='button[type=submit],button:not([type]),input[type=submit],input[type=image]';
      const button=el.matches(submitSelector)?el:[...form.elements,...form.querySelectorAll('input[type=image]')].find(node=>node.matches(submitSelector) && !node.disabled && visible(node));
      if(button)el=button;else if(el.matches('input:not([type=checkbox]):not([type=radio]),textarea'))submit_via='enter';else throw new Error('No supported native submit control.');
    }
    if(args.action==='check' && (!el.matches('input[type=checkbox]') || typeof args.checked!=='boolean'))throw new Error('Trusted check requires a checkbox and checked boolean.');
    let select_steps;
    if(args.action==='select'){
      if(!(el instanceof HTMLSelectElement) || el.multiple)throw new Error('Trusted select requires a single native select.');
      args.value=selectValue(el,args.value);
      const options=[...el.options].filter(option=>!option.disabled && !option.parentElement.disabled);
      select_steps=options.findIndex(option=>option.value===args.value);
      if(select_steps<0 || select_steps>200)throw new Error('No supported enabled select option.');
    }
    const point=el?await actionable(reference(el),args.action==='fill'?'fill':'click',deadline):null;
    // An older bridge would send these coordinates to the page instead of the frame.
    if(el && ownInput && args.frame_input!==true)throw new Error('Trusted input in a frame of another site needs a newer Callisto bridge.');
    if(el)el.setAttribute('data-callisto-target',args.nonce);
    document.documentElement.setAttribute('data-callisto-lease',args.nonce);
    preparedInput={...args,el,lease,submit_via,select_steps,dropTarget};
    const inputPoint=(target=el)=>{
      const rect=target.getBoundingClientRect();let x=Math.max(0,rect.left)+(Math.min(innerWidth,rect.right)-Math.max(0,rect.left))/2,y=Math.max(0,rect.top)+(Math.min(innerHeight,rect.bottom)-Math.max(0,rect.top))/2,view=window;
      if(!ownInput)for(let host;view!==view.top;view=host.ownerDocument.defaultView){host=view.frameElement;const r=host.getBoundingClientRect();x+=r.left+host.clientLeft;y+=r.top+host.clientTop;}
      return {x,y};
    };
    const coordinates=point?inputPoint():{};
    if(dropTarget){const drop=inputPoint(dropTarget);coordinates.target_x=drop.x;coordinates.target_y=drop.y;}
    preparedInput.inputPoint=inputPoint;
    return {nonce:args.nonce,url:location.href,action:args.action,...coordinates,frame_input:Boolean(el) && ownInput,submit_via,select_steps,...(args.action==='select'?{value:args.value}:{}),skip:args.action==='check' && el.checked===args.checked};
  }
  let snapshotCache=null,diffBaselines=new Map(),snapshotRevision=0,domVersion=0;
  const feedback=()=>({url:location.href,title:withoutTitleMarker(document.title),document_revision:documentRevision,dom_version:domVersion,needs_observation:true});
  const documentRevision=newRef();
  new MutationObserver(records=>{if(records.some(record=>record.type!=='attributes' || !record.attributeName?.startsWith('data-callisto-')))domVersion++;}).observe(document.body,{subtree:true,childList:true,characterData:true,attributes:true});
  const visibleFrames=()=>queryDeep(document,'iframe,frame').filter(el=>{const box=el.getBoundingClientRect();return box.width>=20 && box.height>=20 && visible(el);});
  // A child frame in a snapshot: its header and, indented, what its own script captured.
  function frameLines(el,captured,query){
    const id=frameIdOf(el),content=captured?.[id];
    let address='';try{const {protocol,host}=new URL(el.src);if(protocol.startsWith('http'))address=host;}catch{}
    const label=clean(el.title || el.getAttribute('aria-label') || el.name || address).slice(0,100);
    if(!content)return query || id<0 || !visibleFrames().includes(el)?[]:[`frame ${JSON.stringify(label)} {frame_id:${id}, contents not read}`];
    if(!content.lines.length && query)return [];
    return [`frame ${JSON.stringify(label)} {frame_id:${id}${content.more?', more with frame':''}}`,...content.lines.map(line=>'  '+line)];
  }
  // Enough for a form or a login box. An advertisement must not fill the snapshot.
  function captureForParent(options){
    const {query,include_text,preserve_refs,frames}=options;
    const value=snapshot({query,include_text,preserve_refs,frames,max_chars:6000});
    const lines=value.text?value.text.split('\n'):[];
    return {lines:lines.slice(0,80),more:value.truncated || value.capture_truncated || lines.length>80};
  }
  const separators=/[\s|·•,;:()[\]]+/;
  // Whether the names of the lines inside a list item, cell or paragraph already say all of its text.
  function repeats(text,names){
    const cut=text.length>200,words=text.slice(0,200).split(separators).filter(Boolean);
    if(cut)words.pop();
    const inner=names.flatMap(name=>name.split(separators)).filter(Boolean);
    if(inner.join('').includes(words.join('')))return true; // Inline elements can touch without a space.
    const left=new Map();for(const word of inner)left.set(word,(left.get(word)||0)+1);
    return words.every(word=>{const count=left.get(word)||0;left.set(word,count-1);return count>0;});
  }
  function snapshot(options = {}) {
    if(options.preserve_refs){const previous={current,snapshotCache,diffBaselines:new Map(diffBaselines)};try{return snapshot({...options,preserve_refs:false});}finally{current=previous.current;snapshotCache=previous.snapshotCache;diffBaselines=previous.diffBaselines;}}
    const offset=options.offset ?? 0,maxChars=options.max_chars ?? 12000;
    if(!Number.isInteger(offset) || offset<0 || offset>10000 || !Number.isInteger(maxChars) || maxChars<1000 || maxChars>30000)throw new Error('Invalid snapshot offset or max_chars.');
    if(options.diff!==undefined && typeof options.diff!=='boolean')throw new Error('diff must be boolean.');
    if(offset===0){
      if(options.query!==undefined && (typeof options.query!=='string' || !options.query || options.query.length>200))throw new Error('Snapshot query must be 1-200 characters.');
      let root=document;
      if(options.selector!==undefined){
        if(typeof options.selector!=='string' || !options.selector || options.selector.length>500)throw new Error('Invalid observation selector.');
        let matches;try{matches=queryDeep(document,options.selector);}catch{throw new Error('Invalid observation selector.');}
        if(matches.length!==1)throw new Error('Observation selector must match exactly one element, including open shadow roots.');
        root=matches[0];
      }
      const focus=options.focus ?? 'all';
      if(!['all','main','modal','auto'].includes(focus))throw new Error('focus must be all, main, modal or auto.');
      if(options.retain_navigation!==undefined && typeof options.retain_navigation!=='boolean')throw new Error('retain_navigation must be boolean.');
      if(options.selector!==undefined && focus!=='all')throw new Error('Choose selector or focus, not both.');
      if(root===document && focus!=='all'){
        const modal=queryDeep(document,'dialog[open],[role=dialog],[aria-modal=true]').filter(visible);
        const main=queryDeep(document,'main,[role=main]').filter(visible);
        const roots=focus==='modal'?modal:focus==='main'?main:modal.length?modal:main;
        if(roots.length!==1)throw new Error(`focus=${focus} requires exactly one visible region; use selector or focus=all.`);
        root=roots[0];
      }
      const scope={selector:options.selector ?? null,query:options.query ?? null,include_text:options.include_text!==false,focus,retain_navigation:options.retain_navigation!==false};
      current=new Map();const lines=[];let total=0,captureTruncated=false;
      const controls='button,a[href],input,textarea,select,[role],h1,h2,h3,h4,h5,h6';
      const selector='iframe,frame,'+(scope.include_text?controls+',p,li,td,th,dt,dd,pre,blockquote,div,span,label,summary,figcaption':controls);
      const candidates=function*(){
        const seen=new Set();
        const emit=function*(nodes){for(const node of nodes)if(!seen.has(node)){seen.add(node);yield node;}};
        if(root!==document && root.matches(selector))yield* emit([root]);
        if(root!==document && shadow(root))yield* emit(elements(shadow(root),selector));
        yield* emit(elements(root,selector));
        if(root!==document && focus!=='all' && scope.retain_navigation){
          for(const region of elements(document,'header,nav,[role=banner],[role=navigation]'))if(visible(region))yield* emit(elements(region,controls));
        }
      };
      const names=[],containers=[];
      const close=next=>{
        while(containers.length && !(next && composedContains(containers.at(-1).el,next))){
          const {at,text}=containers.pop();
          if(lines.length===at+1 ? text : !repeats(text,names.slice(at+1)))continue;
          total-=lines[at].length+1;lines.splice(at,1);names.splice(at,1);
        }
      };
      let omitted=0;
      if(root!==document){for(const el of elements(document,controls))if(visible(el)&&!composedContains(root,el)&&!(focus!=='all'&&scope.retain_navigation&&composedClosest(el,'header,nav,[role=banner],[role=navigation]')))omitted++;}
      for(const el of candidates()){
        if(!visible(el))continue;
        close(el);
        if(el.matches('iframe,frame')){
          for(const line of frameLines(el,options.frames,scope.query)){
            if(lines.length>=5000 || total+line.length>500000){captureTruncated=true;break;}
            lines.push(line);names.push('');total+=line.length+1;
          }
          continue;
        }
        let r=role(el),fullName;
        if(!r && scope.include_text && !composedClosest(el.parentElement,'button,a[href],[role],p,li,td,th,dt,dd,pre,blockquote') && !(el.tagName==='LABEL' && el.control)){
          fullName=clean([...el.childNodes].filter(node=>node.nodeType===Node.TEXT_NODE).map(node=>node.textContent).join(' '));if(fullName)r='text';
        }
        if(!r)continue;fullName ??=name(el);
        if(scope.query && !`${r} ${fullName} ${el.type==='password'?'':el.value || ''}`.toLowerCase().includes(scope.query.toLowerCase()))continue;
        const interactive=!['heading','none','presentation','paragraph','listitem','cell','columnheader','term','definition','code','blockquote','group','row','table','region','text'].includes(r);
        let line=`${interactive?`[${reference(el)}] `:''}${r} ${JSON.stringify(fullName.slice(0,200))}`;
        if(el.disabled || el.getAttribute('aria-disabled')==='true')line+=' {disabled}';
        if(r==='textbox' || r==='searchbox' || r==='combobox' && el.matches('input,textarea')){const value=el.type==='password'?'[REDACTED]':clean(el.value).slice(0,200);if(value)line+=` =${value}`;}
        if(lines.length>=5000 || total+line.length>500000){captureTruncated=true;break;}
        if(el instanceof HTMLSelectElement){
          const enabled=[...el.options].filter(o=>!o.disabled&&!o.parentElement.disabled);
          line+=` options=${JSON.stringify(enabled.slice(0,5).map(o=>({label:clean(o.label).slice(0,40),value:o.value.slice(0,40)})))}${enabled.length>5||enabled.some(o=>o.label.length>40||o.value.length>40)?' {options_truncated}':''}`;
        }
        if(['listitem','paragraph','cell','columnheader','term','definition','blockquote','text','none','presentation'].includes(r) && (fullName || !['cell','columnheader'].includes(r)))containers.push({el,at:lines.length,text:fullName});
        lines.push(line);names.push(fullName.slice(0,200));total+=line.length+1;
      }
      close(null);
      let output=lines,orderChanged=false,baseRevision=null;
      if(options.diff){
        const previous=diffBaselines.get(JSON.stringify(scope)),before=previous?.lines || [];
        baseRevision=previous?.revision ?? null;
        const subtract=(source,other)=>{const counts=new Map();for(const line of other)counts.set(line,(counts.get(line)||0)+1);return source.filter(line=>{const count=counts.get(line)||0;if(count){counts.set(line,count-1);return false;}return true;});};
        output=[...subtract(lines,before).map(line=>'+ '+line),...subtract(before,lines).map(line=>'- '+line)];
        const old=new Set(before),now=new Set(lines);
        orderChanged=JSON.stringify(before.filter(line=>now.has(line)))!==JSON.stringify(lines.filter(line=>old.has(line)));
      }
      const revision=`${documentRevision}:${++snapshotRevision}`;
      const baselineKey=JSON.stringify(scope);
      diffBaselines.delete(baselineKey);diffBaselines.set(baselineKey,{lines,revision});
      if(diffBaselines.size>8)diffBaselines.delete(diffBaselines.keys().next().value);
      snapshotCache={scope,omitted,lines:output,refs:current,revision,baseRevision,orderChanged,version:domVersion,captureTruncated,diff:options.diff===true,url:location.href,title:withoutTitleMarker(document.title)};
    }else{
      if(!snapshotCache)throw new Error('No captured snapshot; request offset 0 first.');
      for(const key of ['selector','query','include_text','focus','retain_navigation'])if(options[key]!==undefined && options[key]!==snapshotCache.scope[key])throw new Error('Snapshot continuation scope changed; request offset 0.');
      if(options.revision!==undefined && options.revision!==snapshotCache.revision)throw new Error('Snapshot revision changed; request offset 0.');
      if(options.diff!==undefined && options.diff!==snapshotCache.diff)throw new Error('Snapshot continuation diff mode changed.');
      current=snapshotCache.refs;
    }
    const cache=snapshotCache,lines=[];let chars=0,cursor=offset;
    while(cursor<cache.lines.length){const line=cache.lines[cursor];if(chars+line.length+(lines.length?1:0)>maxChars)break;lines.push(line);chars+=line.length+(lines.length>1?1:0);cursor++;}
    const truncated=cursor<cache.lines.length,warnings=['DOM-derived snapshot; CSS-generated text and canvas content are omitted.'];
    if(cache.omitted)warnings.push(`${cache.omitted} controls/headings outside the selected region omitted.`);
    if(cache.captureTruncated)warnings.push('Capture limit reached; use a targeted selector or query for additional content.');
    if(truncated)warnings.push('Continue with next_offset and revision to read this captured snapshot.');
    return {url:cache.url,title:cache.title,text:lines.join('\n'),offset,next_offset:truncated?cursor:null,truncated,revision:cache.revision,base_revision:cache.baseRevision,order_changed:cache.orderChanged,diff:cache.diff,live_changed:cache.version!==domVersion,capture_truncated:cache.captureTruncated,omitted:cache.omitted,scope:cache.scope,warnings};
  }
  async function actionable(ref, action, deadline) {
    deadline = Math.min(deadline, Date.now() + 2000);
    const expectedLease = lease;
    let lastError;
    for (;;) {
      try { return await checkActionable(ref, action, deadline, expectedLease); }
      catch (error) {
        // Only retry preconditions: an input event is never dispatched twice.
        // A check that ran out of time says less than the reason before it. Its timer can end
        // just before the deadline, so do not compare the clock again.
        if (!/^(Target is moving\.|Target is covered or not receiving events\.|Frame is moving or detached\.|Frame is covered or outside the parent viewport\.)$/.test(error.message)) throw lastError && /^(Action deadline|The page around this frame did not respond)/.test(error.message) ? lastError : error;
        if (Date.now() >= deadline) throw error;
        lastError = error;
      }
      await pause(Math.min(25, Math.max(0, deadline - Date.now())));
      if (Date.now() >= deadline) throw lastError;
    }
  }
  // The browser delays the timers of a hidden tab to once a second. The add-on's own are not.
  function pause(ms) {
    if (document.hidden) return browser.runtime.sendMessage({type:'pause',ms}).catch(() => {});
    return new Promise(resolve => setTimeout(resolve,ms));
  }
  function nextFrame(deadline) {
    if (document.hidden) return pause(Math.min(20, Math.max(0, deadline - Date.now())));
    // The timer also resolves on throttled pages where animation frames stop.
    return new Promise(resolve => {
      let frame;
      const timer = setTimeout(() => { cancelAnimationFrame(frame); resolve(); }, Math.min(50, Math.max(0, deadline - Date.now())));
      frame = requestAnimationFrame(() => { clearTimeout(timer); resolve(); });
    });
  }
  // A link to a new tab would take the person's window to that tab. From a hidden tab, the
  // add-on opens the page behind instead, unless the page handles the click itself.
  function clickElement(el) {
    const openBehind = event => {
      const link = event.composedPath().find(node => node.localName === 'a' && node.href);
      if (event.defaultPrevented || link?.target !== '_blank' || link.hasAttribute('download') || !/^https?:/.test(link.href)) return;
      event.preventDefault();
      void browser.runtime.sendMessage({type:'open-behind',url:link.href}).catch(() => {});
    };
    if (document.hidden) window.addEventListener('click',openBehind);
    try { el.click(); } finally { window.removeEventListener('click',openBehind); }
  }
  function hostElement(view){try{return view.frameElement;}catch{return null;}}
  // Whether trusted input must go to this frame itself. Its parent can run in another process.
  let ownInput=false;
  // The frames around `view` up to the page, or up to a cross-origin parent.
  function framesAround(view){
    const frames=[];
    for(let host;view!==view.top && (host=hostElement(view));){
      refuseScaled(host);
      const parent=host.ownerDocument.defaultView;
      frames.push({host,parent,rect:host.getBoundingClientRect()});view=parent;
    }
    return {frames,view};
  }
  // A moved frame, such as a centered dialog, keeps its scale and can be followed.
  function refuseScaled(host){
    const parent=host.ownerDocument.defaultView,unset=value=>!value || value==='none';
    for(let ancestor=host;ancestor;ancestor=ancestor.parentElement||ancestor.getRootNode()?.host){
      const css=parent.getComputedStyle(ancestor),matrix=unset(css.transform)?null:new DOMMatrixReadOnly(css.transform);
      const moveOnly=!matrix || (matrix.is2D && matrix.a===1 && matrix.b===0 && matrix.c===0 && matrix.d===1);
      if(!moveOnly || !unset(css.scale) || !unset(css.rotate) || (css.zoom && !['1','normal'].includes(css.zoom)))throw new Error('Scaled or rotated frame input is unsupported.');
    }
  }
  // Follows a point of this document through its frames and refuses covered or moving ones.
  function throughFrames(frames,x,y){
    for(const {host,parent,rect} of frames) {
      const now=host.getBoundingClientRect();
      if(!host.isConnected || ['x','y','width','height'].some(key=>Math.abs(now[key]-rect[key])>.25))throw new Error('Frame is moving or detached.');
      x+=now.left+host.clientLeft;y+=now.top+host.clientTop;
      if(deepest(parent.document.elementFromPoint(x,y),x,y)!==host)throw new Error('Frame is covered or outside the parent viewport.');
    }
    return {x,y};
  }
  // A cross-origin parent is checked by the script in that document, through the add-on.
  function throughParent(view,point,deadline){
    return new Promise((resolve,reject)=>{
      const port=browser.runtime.connect({name:'callisto-frame'});
      const timer=setTimeout(()=>finish({error:'The page around this frame did not respond.'}),Math.max(1,deadline-Date.now()));
      const finish=reply=>{clearTimeout(timer);port.disconnect();reply.error?reject(new Error(reply.error)):resolve(reply);};
      port.onMessage.addListener(finish);
      port.onDisconnect.addListener(()=>finish({error:'The page around this frame is no longer available.'}));
      port.postMessage({frame:frameIdOf(view),...point,deadline});
    });
  }
  // Answers throughParent for a child frame of this document.
  async function framePoint({frame,x,y,deadline}){
    const expected=lease,host=queryDeep(document,'iframe,frame').find(el=>frameIdOf(el)===frame);
    if(!host || !visible(host))throw new Error('Frame is moving or detached.');
    const at=()=>{const box=host.getBoundingClientRect();return {x:box.left+host.clientLeft+x,y:box.top+host.clientTop+y};};
    const inside=({x,y})=>x>=0 && y>=0 && x<innerWidth && y<innerHeight;
    if(!inside(at()))host.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
    if(!inside(at())){const point=at();window.scrollBy({left:point.x-innerWidth/2,top:point.y-innerHeight/2,behavior:'instant'});}
    refuseScaled(host);
    const {frames,view}=framesAround(window);
    const own={host,parent:window,rect:host.getBoundingClientRect()};
    await nextFrame(deadline);await nextFrame(deadline);
    const point=throughFrames([own,...frames],x,y);
    if(view!==view.top)await throughParent(view,point,deadline);
    if(!enabled || lease!==expected)throw new Error('Sharing changed before the action.');
    if(handoff)throw new Error('Human handoff is pending; wait for confirmation.');
    return {};
  }
  async function checkActionable(ref, action, deadline, expectedLease) {
    if (!enabled) throw new Error('Sharing stopped.');
    if (expectedLease !== lease) throw new Error('Sharing changed before the action.');
    if (handoff) throw new Error('Human handoff is pending; wait for confirmation.');
    const el = current.get(ref);
    if (!el || !el.isConnected) throw new Error('Unknown or stale reference; capture a new snapshot.');
    if (!visible(el)) throw new Error('Target is not visible.');
    if (el.matches(':disabled') || composedClosest(el,'[aria-disabled="true"]')) throw new Error('Target is disabled.');
    if (action === 'fill' && (el.readOnly || el.getAttribute('aria-readonly') === 'true' || !(el.matches('input,textarea') || el.isContentEditable))) throw new Error('Target is not editable.');
    if (Date.now() >= deadline) throw new Error('Action deadline exceeded; inspect before retrying.');
    // Nearest scrolls only as needed, including nested overflow containers;
    // repeated centering can itself animate sticky layouts in Zen.
    el.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
    const {frames,view}=framesAround(window);
    await nextFrame(deadline);
    const a = el.getBoundingClientRect();
    await nextFrame(deadline);
    if (!enabled) throw new Error('Sharing stopped.');
    if (expectedLease !== lease) throw new Error('Sharing changed before the action.');
    if (handoff) throw new Error('Human handoff is pending; wait for confirmation.');
    if (Date.now() >= deadline) throw new Error('Action deadline exceeded; inspect before retrying.');
    const b = el.getBoundingClientRect();
    if ([a.x-b.x,a.y-b.y,a.width-b.width,a.height-b.height].some(n => Math.abs(n) > .25)) throw new Error('Target is moving.');
    const {x,y,received} = hitTest(el);
    if (!received) throw new Error('Target is covered or not receiving events.');
    const point=throughFrames(frames,x,y);
    ownInput=view!==view.top;
    if(ownInput){
      await throughParent(view,point,deadline);
      // The page had time to change while its parent answered.
      const now=el.getBoundingClientRect(),again=hitTest(el);
      if([now.x-b.x,now.y-b.y,now.width-b.width,now.height-b.height].some(n=>Math.abs(n)>.25))throw new Error('Target is moving.');
      if(!again.received)throw new Error('Target is covered or not receiving events.');
      throughFrames(frames,x,y);
      if(expectedLease!==lease)throw new Error('Sharing changed before the action.');
      if(handoff)throw new Error('Human handoff is pending; wait for confirmation.');
      if(Date.now()>=deadline)throw new Error('Action deadline exceeded; inspect before retrying.');
    }
    if (!enabled) throw new Error('Sharing stopped.');
    if (!el.isConnected || !visible(el)) throw new Error('Target changed before the action.');
    if (el.matches(':disabled') || composedClosest(el,'[aria-disabled="true"]')) throw new Error('Target is disabled.');
    if (action === 'fill' && (el.readOnly || el.getAttribute('aria-readonly') === 'true')) throw new Error('Target is not editable.');
    return el;
  }
  // innerText that also covers shadow roots, which it leaves out.
  function renderedText(scope) {
    const mixed=new Set();
    const mark=root=>{
      for(const el of [...(root.nodeType===Node.ELEMENT_NODE?[root]:[]),...root.querySelectorAll('*')]){
        if(!shadow(el) && el.tagName!=='SLOT')continue;
        for(let node=el;node && !mixed.has(node);node=node.parentElement||node.getRootNode()?.host)mixed.add(node);
        if(shadow(el))mark(shadow(el));
      }
    };
    if(!scope)return undefined;
    mark(scope);
    const read=(node,parent)=>{
      if(node.nodeType===Node.TEXT_NODE)return getComputedStyle(parent).visibility==='visible'?node.textContent.replace(/\s+/g,' '):'';
      if(node.nodeType!==Node.ELEMENT_NODE || !displayed(node))return '';
      const inline=/^(inline|contents)/.test(getComputedStyle(node).display);
      let text;
      if(!mixed.has(node))text=node.innerText ?? '';
      else {
        const assigned=node.tagName==='SLOT'?node.assignedNodes({flatten:true}):[];
        const children=assigned.length?assigned:(shadow(node) ?? node).childNodes;
        text=[...children].map(child=>read(child,node)).join('').replace(/ *\n */g,'\n').replace(/\n{3,}/g,'\n\n');
      }
      return inline || !text.trim()?text:`\n${text.replace(/^\n+|\n+$/g,'')}\n`;
    };
    // innerText of an element that is not displayed is its source, such as a style sheet.
    const displayed=el=>getComputedStyle(el).display!=='none';
    return mixed.size?read(scope).trim():scope.innerText;
  }
  function waitFor(args, commandDeadline) {
    const timeout = args.timeout_ms ?? 5000;
    if (!Number.isInteger(timeout) || timeout < 100 || timeout > 20000) throw new Error('wait_for timeout_ms must be an integer from 100 to 20000.');
    const bySelector = args.selector !== undefined;
    const byText = args.text !== undefined;
    const state = args.state ?? 'visible';
    if (!['visible','hidden','attached','detached'].includes(state)) throw new Error('Invalid wait state.');
    if (bySelector) {
      if (typeof args.selector !== 'string' || !args.selector || args.selector.length > 500) throw new Error('wait_for requires a selector (1-500 characters).');
      try { queryDeep(document,args.selector); } catch { throw new Error('Invalid wait selector.'); }
      if (byText && state !== 'visible') throw new Error('Text within a selector requires state visible.');
    }
    if ((!bySelector || byText) && (typeof args.text !== 'string' || !args.text || args.text.length > 500)) {
      throw new Error('wait_for requires text (1-500 characters) or a selector.');
    }
    const needle = byText ? args.text.toLowerCase() : null;
    const deadline = Math.min(commandDeadline, Date.now() + timeout);
    return new Promise((resolve, reject) => {
      let next = 0, observer;
      const finish = error => {
        next++; observer.disconnect(); pendingWaits.delete(finish);
        error ? reject(new Error(error)) : resolve({matched:true});
      };
      const check = () => {
        const turn = ++next;
        if (!enabled) return finish('Sharing stopped.');
        if (handoff) return finish('Human handoff is pending; wait for confirmation.');
        if (Date.now() >= deadline) return finish('wait_for timed out; inspect the page before retrying.');
        let matched;
        if (bySelector) {
          const matches = queryDeep(document,args.selector);
          if (byText) {
            matched = matches.some(el => visible(el) && (renderedText(el) ?? '').toLowerCase().includes(needle));
          } else {
            const el = matches[0];
            matched = state === 'attached' ? !!el : state === 'detached' ? !el : state === 'visible' ? !!el && visible(el) : !el || !visible(el);
          }
        } else matched = (renderedText(document.body) || '').toLowerCase().includes(needle) === ['visible','attached'].includes(state);
        if (matched) return finish();
        void pause(Math.min(50, Math.max(0, deadline - Date.now()))).then(() => { if (turn === next) check(); });
      };
      pendingWaits.add(finish);
      observer = new MutationObserver(check);
      observer.observe(document.documentElement,{childList:true,subtree:true,attributes:true,characterData:true});
      check();
    });
  }
  function readPassage(args) {
    const limit = args.max_chars ?? 800;
    if (!Number.isInteger(limit) || limit < 256 || limit > 4000) {
      throw new Error('read max_chars must be an integer from 256 to 4000.');
    }
    let scope = document.body;
    if (args.selector !== undefined) {
      if (typeof args.selector !== 'string' || !args.selector || [...args.selector].length > 500) {
        throw new Error('read selector must be 1–500 characters.');
      }
      let matches;
      try { matches = queryDeep(document,args.selector).filter(visible); }
      catch { throw new Error('Invalid read selector.'); }
      if (matches.length !== 1) throw new Error('read selector must match exactly one visible element.');
      [scope] = matches;
    }
    const source = {url:location.href,title:withoutTitleMarker(document.title)};
    const rendered = renderedText(scope);
    if (typeof rendered !== 'string') throw new Error('This scope does not expose rendered text.');
    let start = 0;
    if (args.query !== undefined) {
      if (typeof args.query !== 'string' || !args.query || [...args.query].length > 100) {
        throw new Error('read query must be 1–100 characters.');
      }
      const literal = args.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = new RegExp(literal,'iu').exec(rendered);
      if (!match) return {...source,found:false};
      const contextBefore = Math.floor((limit - match[0].length) / 2);
      start = Math.max(0, Math.min(match.index - contextBefore, rendered.length - limit));
    }
    let end = Math.min(start + limit,rendered.length);
    // Keep the excerpt contiguous without splitting a surrogate pair at its edges.
    if (rendered.charCodeAt(start) >= 0xDC00 && rendered.charCodeAt(start) <= 0xDFFF) start++;
    if (rendered.charCodeAt(end - 1) >= 0xD800 && rendered.charCodeAt(end - 1) <= 0xDBFF) end--;
    return {...source,found:true,text:rendered.slice(start,end),truncated_before:start>0,truncated_after:end<rendered.length};
  }
  // Structured extraction. Keep aligned with packages/mini/src/extract.ts; unlike it, this also searches open shadow roots.
  function extractPage(spec) {
    if (!spec || typeof spec.selector !== 'string' || !spec.selector || spec.selector.length > 500) throw new Error('A row selector (1-500 characters) is required.');
    const entries = Object.entries(spec.fields || {});
    if (!entries.length || entries.length > 20) throw new Error('Provide 1-20 fields.');
    let rows = [];
    try { rows = queryDeep(document,spec.selector); }
    catch { throw new Error('Invalid row selector.'); }
    const limit = Number.isInteger(spec.limit) ? Math.max(1, Math.min(spec.limit, 1000)) : 500;
    const out = [];
    for (const row of rows.slice(0, limit)) {
      const item = {};
      for (const [name, rawField] of entries) {
        if (typeof name !== 'string' || !name || name.length > 50) throw new Error('Invalid field name.');
        const field = typeof rawField === 'string' ? {selector: rawField} : rawField;
        if (!field || typeof field !== 'object') throw new Error('Invalid field specification.');
        let element = row;
        if (field.selector !== undefined) {
          if (typeof field.selector !== 'string' || !field.selector || field.selector.length > 500) throw new Error('Invalid field selector.');
          try { element = queryDeep(row,field.selector)[0]; } catch { throw new Error('Invalid field selector.'); }
        }
        if (!element) { item[name] = null; continue; }
        const raw = field.attribute ? element.getAttribute(field.attribute) : element.textContent;
        const text = clean(raw);
        if (field.type === 'number') {
          // The first number in the text, so that "Rs. 1,234" and "128 reviews" work.
          const number = Number(/(?<![\w.])[-+]?\.\d+|(?:(?<![\w.])[-+])?(?:\d{1,3}(?: \d{3})+(?!\d)|\d[\d,]*)(?:\.\d+)?(?:[eE][-+]?\d+)?/.exec(text)?.[0].replace(/[, ]/g, '') ?? NaN);
          item[name] = Number.isFinite(number) ? number : null;
        } else item[name] = text.slice(0, 300);
      }
      if (spec.include_text) item._text = clean(renderedText(row)).slice(0, 500);
      out.push(item);
    }
    let has_next = false;
    if (spec.paginate) {
      let next = null;
      try { [next] = queryDeep(document,spec.paginate.next); } catch { throw new Error('Invalid next-page selector.'); }
      const disabled = !next || next.hasAttribute('disabled') || next.getAttribute('aria-disabled') === 'true' || next.classList.contains('disabled');
      has_next = !disabled && (next.tagName !== 'A' || Boolean(next.getAttribute('href')));
    }
    return {url:location.href,title:withoutTitleMarker(document.title),rows: out, has_next, omitted: rows.length > limit};
  }
  let recording={active:false,events:[],dropped:0};
  for(const type of ['click','input','change','keydown'])document.addEventListener(type,event=>{
    if(!enabled || !recording.active || !event.isTrusted)return;
    const target=event.composedPath()[0];
    if(!(target instanceof Element) || composedClosest(target,'[data-callisto-handoff]'))return;
    if(type==='keydown' && !['Enter','Tab','Escape'].includes(event.key))return;
    const entry={type,at:Date.now(),target:{role:role(target),name:name(target).slice(0,200)}};
    if(type==='input'||type==='change')entry.value=target.type==='password'?'[REDACTED]':String(target.value ?? '').slice(0,1000);
    if(type==='keydown')entry.key=event.key;
    if(recording.events.length===200){recording.events.shift();recording.dropped++;}
    recording.events.push(entry);
  },true);
  browser.runtime.onMessage.addListener(async function handle(message) {
    if (message.type === 'ping') { if(refScope===null && Number.isSafeInteger(message.ref_scope) && message.ref_scope>0)refScope=message.ref_scope; enabled = true; mark(); return {value:true,ref_scope:refScope}; }
    if (message.type === 'alive') return enabled;
    if (message.type === 'frames') return enabled ? visibleFrames().map(frameIdOf).filter(id=>id>0) : [];
    if (message.type === 'frame-point') { try { return await framePoint(message); } catch (error) { return {error:error.message}; } }
    if (message.type === 'frame-lines') return enabled ? captureForParent(message.options) : null;
    if (message.type === 'revoke') { enabled = false; lease++;snapshotCache=null;diffBaselines.clear();recording={active:false,events:[],dropped:0};clearPreparedInput(); for(const request of pendingRequests)request.abort();pendingRequests.clear();for (const finish of pendingWaits) finish('Sharing stopped.'); finishHandoff('Sharing stopped during human handoff.'); current.clear(); unmark(); return {value:true}; }
    if (message.type === 'handoff') {
      if (!enabled || handoff) return {error:'Sharing stopped or a handoff is already pending.'};
      if (typeof message.prompt!=='string' || !message.prompt.trim() || message.prompt.length>1000 || !Number.isInteger(message.timeout_ms) || message.timeout_ms<1000 || message.timeout_ms>120000) return {error:'Invalid handoff prompt or timeout.'};
      return new Promise(resolve=>{
        const banner=document.createElement('div');
        banner.setAttribute('data-callisto-handoff','');
        banner.setAttribute('role','status');
        banner.style.cssText='position:fixed;top:12px;right:12px;z-index:2147483647;max-width:360px;padding:16px;background:#102333;color:white;border:2px solid #55aaff;border-radius:8px;font:14px system-ui;box-shadow:0 4px 24px #0008';
        const title=document.createElement('strong'); title.textContent='Callisto needs your help';
        const prompt=document.createElement('p'); prompt.textContent=message.prompt;
        const button=document.createElement('button');button.textContent='Continue with agent';
        button.addEventListener('click',event=>{if(event.isTrusted)finishHandoff();});
        banner.append(title,prompt,button);document.documentElement.append(banner);
        handoff={banner,resolve,timer:setTimeout(()=>finishHandoff('Human handoff timed out; inspect the page before continuing.'),message.timeout_ms)};
      });
    }
    if (message.type !== 'action') return undefined;
    try {
      if (!enabled) throw new Error('Sharing stopped.');
      const deadline = Number.isFinite(message.deadline) ? message.deadline : Date.now() + 10000;
      if (Date.now() >= deadline) throw new Error('Command deadline exceeded; inspect before retrying.');
      if (handoff && message.method !== 'snapshot') throw new Error('Human handoff is pending; wait for confirmation.');
      if(message.method==='input_prepare')return {value:await prepareInput(JSON.parse(message.value),deadline)};
      if(message.method==='input_validate'){
        const args=JSON.parse(message.value),prepared=preparedInput;
        if(!prepared || prepared.nonce!==args.nonce || prepared.lease!==lease || document.documentElement.getAttribute('data-callisto-lease')!==args.nonce)throw new Error('Trusted input binding expired.');
        if(prepared.el && (!prepared.el.isConnected || prepared.el.getAttribute('data-callisto-target')!==args.nonce))throw new Error('Trusted input target changed.');
        if(prepared.el && !args.finish){
          await actionable(reference(prepared.el),prepared.action==='fill'?'fill':'click',deadline);
          if(prepared.dropTarget){
            // Scrolling to the drop target can move the source away.
            await actionable(reference(prepared.dropTarget),'click',deadline);
            if(!hitTest(prepared.el).received)throw new Error('Drag source and target must be visible together.');
          }
          prepared.coordinates=prepared.inputPoint();
          if(prepared.dropTarget){const point=prepared.inputPoint(prepared.dropTarget);prepared.coordinates.target_x=point.x;prepared.coordinates.target_y=point.y;}
        }
        if(args.keyboard){
          const focused=focusedElement();
          if(focused!==prepared.el)throw new Error('Trusted input focus changed; inspect before retrying.');
        }
        if(args.finish){
          if(prepared.action==='check' && prepared.el.checked!==prepared.checked)throw new Error('Checkbox did not retain requested state.');
          if(prepared.action==='select' && prepared.el.value!==prepared.value)throw new Error('Select did not retain requested value.');
        }
        return {value:{valid:true,...(prepared.el && !args.finish?prepared.coordinates:{})}};
      }
      if (message.method === 'snapshot') return {value:snapshot(message.value ? JSON.parse(message.value) : {})};
      if (message.method === 'page') {
        const args = JSON.parse(message.value);
        if(args.action==='feedback')return {value:feedback()};
        if(args.action==='recording'){
          if(args.operation==='start')recording={active:true,events:[],dropped:0};
          else if(args.operation==='stop')recording.active=false;
          else if(args.operation!=='list')throw new Error('recording operation must be start, list or stop.');
          const limit=args.limit ?? 100;
          if(!Number.isInteger(limit)||limit<1||limit>200)throw new Error('recording limit must be 1–200.');
          return {value:{active:recording.active,events:recording.events.slice(-limit),dropped:recording.dropped,document_revision:documentRevision}};
        }
        if(args.action==='api_replay'){
          const url=new URL(args.url),method=args.method ?? 'GET',expectedLease=lease;
          if(!['GET','HEAD'].includes(method) || url.origin!==location.origin || !args.origins?.includes(url.origin) || url.username || url.password)throw new Error('Replay requires GET/HEAD to the shared page origin.');
          const controller=new AbortController();pendingRequests.add(controller);
          const timer=setTimeout(()=>controller.abort(),Math.max(1,Math.min(5000,deadline-Date.now())));
          try{
            const pageFetch=typeof globalThis.content?.fetch==='function'?globalThis.content.fetch.bind(globalThis.content):window.fetch.bind(window);
            const response=await pageFetch(url.href,{method,credentials:'include',mode:'same-origin',redirect:'error',cache:'no-store',signal:controller.signal});
            const result={url:response.url,status:response.status,method};
            if(method!=='HEAD' && /(?:application|text)\/(?:[\w.+-]*\+)?json/i.test(response.headers.get('content-type') || '')){
              const reader=response.body.getReader(),chunks=[];let size=0;
              for(;;){const part=await reader.read();if(part.done)break;size+=part.value.length;if(size>65536){await reader.cancel();throw new Error('Replay JSON response exceeds 64 KiB.');}chunks.push(part.value);}
              const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
              try{result.json=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{throw new Error('Replay response is not valid UTF-8 JSON.');}
            } else {await response.body?.cancel();result.body_omitted=true;}
            if(!enabled || expectedLease!==lease || handoff)throw new Error('Sharing changed during API replay.');
            return {value:result};
          }finally{clearTimeout(timer);pendingRequests.delete(controller);}
        }
        if (args.action === 'wait_for') return {value:await waitFor(args,deadline)};
        if (args.action === 'read') return {value:readPassage(args)};
        if (args.action === 'press') {
          if(typeof args.key!=='string' || args.key.length>40)throw new Error('Invalid key.');
          // The plus key itself follows the separator, as in Control++.
          const [,held,key]=/^(?:(.*)\+)?(\+|[^+]+)$/s.exec(args.key)||[],parts=held===undefined?[]:held.split('+');
          const modifiers={Control:'ctrlKey',Alt:'altKey',Shift:'shiftKey',Meta:'metaKey'};
          if(!key || parts.some(part=>!modifiers[part]))throw new Error('Unsupported key chord.');
          const focused=focusedElement();
          if(!focused || focused===document.body)throw new Error('Focus a control with fill or click before pressing a key.');
          const target=await actionable(reference(focused),'press',deadline);
          const options={key,bubbles:true,cancelable:true,composed:true};
          for(const part of parts)options[modifiers[part]]=true;
          target.dispatchEvent(new KeyboardEvent('keydown',options));
          target.dispatchEvent(new KeyboardEvent('keyup',options));
          return {value:{completed:true,synthetic:true,defaultBrowserBehavior:false}};
        }
        if (args.action === 'text' || args.action === 'find') {
          const text = renderedText(document.body);
          if (args.action === 'text') return {value:{text:text.slice(0,30000),totalChars:text.length,truncated:text.length>30000}};
          if (typeof args.query !== 'string' || !args.query || args.query.length>200) throw new Error('query is required (1–200 characters).');
          const matches = []; let offset = 0;
          while (matches.length < 10) {
            const index = text.toLowerCase().indexOf(args.query.toLowerCase(),offset);
            if (index < 0) break;
            matches.push({offset:index,text:text.slice(Math.max(0,index-120),index+args.query.length+120)});
            offset = index + args.query.length;
          }
          return {value:{matches}};
        }
        if (args.action === 'extract') return {value: extractPage(args.spec)};
        if (args.action === 'click_next') {
          if (typeof args.selector !== 'string' || !args.selector || args.selector.length > 500) throw new Error('A next-page selector is required.');
          let next;
          try { [next] = queryDeep(document,args.selector); } catch { throw new Error('Invalid next-page selector.'); }
          if (!next) throw new Error('No next-page control matched the selector.');
          if (next.hasAttribute('disabled') || next.getAttribute('aria-disabled') === 'true' || next.classList.contains('disabled')) throw new Error('The next-page control is disabled.');
          const target = await actionable(reference(next), 'click',deadline);
          clickElement(target);
          return {value:{clicked:true}};
        }
        if (args.action === 'scroll') {
          const x = args.delta_x ?? 0, y = args.delta_y ?? 0;
          if (![x,y].every(n => typeof n === 'number' && Number.isFinite(n) && Math.abs(n)<=100000)) throw new Error('Invalid scroll deltas.');
          window.scrollBy({left:x,top:y,behavior:'instant'}); return {value:{completed:true,feedback:feedback()}};
        }
        if (['fill','click','submit','select','check','hover'].includes(args.action)) {
          let target = args.ref;
          if (!target) {
            if (typeof args.role !== 'string' || typeof args.name !== 'string') throw new Error('ref or exact role and name are required.');
            const locatorDeadline=Math.min(deadline,Date.now()+2000);
            const locatorLease=lease;
            while (!target) {
              if(!enabled)throw new Error('Sharing stopped.');
              if(locatorLease!==lease)throw new Error('Sharing changed while locating the target.');
              const matches=[...elements(document,'button,a[href],input,textarea,select,[role]')].filter(el=>visible(el) && role(el)===args.role && name(el)===args.name);
              if(matches.length>1)throw new Error('Role locator must match exactly one visible element.');
              if(matches.length===1){target=reference(matches[0]);break;}
              if(Date.now()>=locatorDeadline)throw new Error('No visible element matched the exact role and name within 2 seconds.');
              await pause(25);
            }
          }
          if (['fill','click','submit'].includes(args.action)) return handle({type:'action',method:args.action,ref:target,value:args.value,deadline});
          args.ref = target;
        }
        const el = await actionable(args.ref,args.action,deadline);
        if(args.action==='drag'){
          const destination=await actionable(args.target_ref,'click',deadline),expected=lease;
          await actionable(args.ref,'click',deadline);
          if(!enabled||expected!==lease)throw new Error('Sharing changed before drag dispatch.');
          const transfer=new DataTransfer();
          const fire=(target,type)=>{const box=target.getBoundingClientRect();return target.dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer:transfer,clientX:box.x+box.width/2,clientY:box.y+box.height/2}));};
          const started=fire(el,'dragstart');
          if(!started)return {value:{completed:false,cancelled:true,synthetic:true,feedback:feedback()}};
          fire(destination,'dragenter');const accepted=!fire(destination,'dragover');
          if(accepted)fire(destination,'drop');fire(el,'dragend');
          return {value:{completed:accepted,drop_accepted:accepted,synthetic:true,feedback:feedback()}};
        }
        if (args.action === 'upload') {
          if (!el.matches('input[type=file]') || !Array.isArray(args.files) || !args.files.length || args.files.length>10) throw new Error('Expected file input and 1–10 files.');
          if (!el.multiple && args.files.length>1) throw new Error('This input accepts only one file.');
          const transfer = new DataTransfer(); let total=0;
          for (const file of args.files) {
            if (typeof file.name!=='string' || typeof file.data!=='string' || file.data.length>14000000) throw new Error('Invalid file.');
            const bytes=Uint8Array.from(atob(file.data),c=>c.charCodeAt(0)); total+=bytes.length;
            if(total>10*1024*1024)throw new Error('Uploads exceed 10 MiB.');
            transfer.items.add(new File([bytes],file.name,{type:'application/octet-stream'}));
          }
          el.files=transfer.files;
          el.dispatchEvent(new Event('input',{bubbles:true,composed:true}));
          el.dispatchEvent(new Event('change',{bubbles:true}));
        } else if (args.action === 'hover') {
          const r = el.getBoundingClientRect(), options = {bubbles:true,clientX:r.x+r.width/2,clientY:r.y+r.height/2};
          for (const type of ['pointerover','pointerenter','pointermove']) el.dispatchEvent(new PointerEvent(type,options));
          for (const type of ['mouseover','mouseenter','mousemove']) el.dispatchEvent(new MouseEvent(type,options));
        } else if (args.action === 'select') {
          if (!(el instanceof HTMLSelectElement))throw new Error('Target must be a native select.');
          el.value=selectValue(el,args.value); el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true}));
        } else if (args.action === 'check') {
          if (!el.matches('input[type=checkbox]') || typeof args.checked !== 'boolean') throw new Error('Expected a checkbox and checked boolean.');
          if (el.checked !== args.checked) el.click();
          if (el.checked !== args.checked) throw new Error('The checkbox did not retain the requested state.');
        } else throw new Error('Unsupported page action.');
        return {value:{completed:true,synthetic:true,feedback:feedback()}};
      }
      const el = await actionable(message.ref,message.method,deadline);
      if (message.method === 'submit') {
        const form = el.form;
        if (!(form instanceof HTMLFormElement)) throw new Error('Target is not associated with a form.');
        if (!HTMLFormElement.prototype.checkValidity.call(form)) throw new Error('Form validation failed; complete the required fields before submitting.');
        const submitter = el.matches('button,input') && ['submit','image'].includes(el.type) ? el : [...form.elements].find(node=>node.matches('button[type=submit],button:not([type]),input[type=submit]') && !node.disabled);
        HTMLFormElement.prototype.requestSubmit.call(form,submitter);
      } else if (message.method === 'click') clickElement(el);
      else if (message.method === 'fill') {
        if (typeof message.value !== 'string' || message.value.length > 100000) throw new Error('Invalid value.');
        el.focus();
        if (el.isContentEditable) el.textContent = message.value;
        else {
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto,'value')?.set;
          if (!setter) throw new Error('Unsupported editable element.');
          setter.call(el,message.value);
        }
        el.dispatchEvent(new Event('input',{bubbles:true}));
        el.dispatchEvent(new Event('change',{bubbles:true}));
      } else throw new Error('Unsupported action.');
      return {value:{completed:true,feedback:feedback()}};
    } catch (error) { return {error:String(error.message || error)}; }
  });
})();
