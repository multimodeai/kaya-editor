import { KAYA_PREFIX, OVERLAY_STYLE } from './constants.js';

export const OVERLAY_SCRIPT = `
(() => {
  const base = '__KAYA_BASE__';
  const html = document.documentElement;
  const state = { annotate:false, queued:[], ended:false, lastReply:'', suppressClick:false, ctx:null, ref:null,
    sendFailed:'', offline:'' };
  const clientId = 'c' + Math.random().toString(36).slice(2, 12);

  // Kaya's dark default should only paint a page that sets no background of its
  // own. A white body under Kaya's dark html showed as a white box in a black frame.
  (function chooseBaseTheme(){
    const baseStyle = document.getElementById('kaya-base');
    if(!baseStyle) return;
    const sheet = baseStyle.sheet;
    if(sheet) sheet.disabled = true; else baseStyle.disabled = true;
    const painted = function(el){
      if(!el) return false;
      const s = getComputedStyle(el);
      const color = s.backgroundColor || '';
      const hasColor = color !== '' && color !== 'transparent' && color !== 'rgba(0, 0, 0, 0)';
      return hasColor || (s.backgroundImage && s.backgroundImage !== 'none');
    };
    const own = painted(html) || painted(document.body);
    if(own){ if(baseStyle.parentNode) baseStyle.parentNode.removeChild(baseStyle); }
    else { if(sheet) sheet.disabled = false; else baseStyle.disabled = false; }
  })();

  // Staged annotations live in sessionStorage so a reload - deliberate, accidental,
  // or a browser crash - never silently destroys work the user has already typed.
  // Keyed per reviewed file, not per origin: ports are recycled across sessions, so
  // an origin-only key can restore one file's notes onto a different artifact.
  // sessionStorage also clears when the tab closes, the right lifetime for unsent notes.
  const STAGE_KEY='kaya:staged:' + '__KAYA_SESSION_KEY__';
  // The reviewer's own Annotate on/off choice, kept across artifact reloads so a
  // revision landing does not flip them out of the mode they were working in.
  const MODE_KEY='kaya:annotate:' + '__KAYA_SESSION_KEY__';
  function saveStage(){
    try{ sessionStorage.setItem(STAGE_KEY, JSON.stringify({ queued: state.queued, draft: composerInput ? composerInput.value : '' })); }
    catch(_e){ /* private mode / quota - staging is best-effort, never block the UI */ }
  }
  function loadStage(){
    try{
      const raw=sessionStorage.getItem(STAGE_KEY); if(!raw) return null;
      const v=JSON.parse(raw); return v && Array.isArray(v.queued) ? v : null;
    }catch(_e){ return null; }
  }
  function esc(s){ return String(s==null?'':s).replace(/[&<>"]/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]; }); }
  // Cut between characters, never inside one: an emoji is two UTF-16 units, and a
  // cut between them saved half an emoji in the label kept with each sent note.
  function clip(s,n){ s=String(s==null?'':s).replace(/\\s+/g,' ').trim(); if(s.length<=n) return s; const c=s.charCodeAt(n-1); return s.slice(0, c>=0xd800&&c<=0xdbff ? n-1 : n)+'\\u2026'; }

  const root = document.createElement('div'); root.id='kaya-overlay';

  const nav = document.createElement('header'); nav.id='kaya-nav'; nav.setAttribute('aria-label','Multimode Kaya Editor review');
  nav.innerHTML = '<div class="kaya-brandwrap"><span class="kaya-brand">Kaya</span><span class="kaya-brand-sub">Editor</span></div>'
    + '<div class="kaya-nav-right">'
    + '<button class="kaya-overflowbtn" data-overflow style="display:none">0 layout issues</button>'
    + '<label class="kaya-toggle"><input type="checkbox" data-kaya-annotate-toggle><span class="kaya-switch"></span>Annotate</label>'
    + '<div class="kaya-reviewswrap" data-reviews-wrap style="display:none"><button class="kaya-reviewsbtn" data-reviews-btn>Reviews</button><div class="kaya-reviews" data-reviews></div></div>'
    + '<button class="kaya-convobtn" data-convo-show style="display:none" title="Show the conversation">Conversation</button>'
    + '<div class="kaya-menuwrap"><button class="kaya-menubtn" data-menu-btn aria-label="Menu">\\u22ee</button>'
    + '<div class="kaya-menu" data-menu>'
    + '<div class="kaya-menu-file" data-menu-file>artifact</div>'
    + '<button class="kaya-menu-item" data-menu-reload>Reload artifact</button>'
    + '<button class="kaya-menu-item" data-menu-copy>Copy file path</button>'
    + '<button class="kaya-menu-item" data-menu-export>Export standalone HTML</button>'
    + '<button class="kaya-menu-item kaya-menu-danger" data-menu-end>End session</button>'
    + '</div></div></div>';

  const hl = document.createElement('div'); hl.id='kaya-hl';

  const pop = document.createElement('div'); pop.id='kaya-pop';
  pop.innerHTML = '<div class="kaya-pop-head" data-pop-head></div>'
    + '<textarea data-pop-input placeholder="Tell the agent what to change here..."></textarea>'
    + '<div class="kaya-pop-hint">Enter to queue \\u00b7 \\u2318 + Enter to send now \\u00b7 paste an image to attach it<span data-pop-att></span></div>'
    + '<div class="kaya-pop-error" data-pop-error></div>'
    + '<div class="kaya-pop-actions"><button class="kaya-pop-cancel" data-pop-cancel>Cancel</button><button class="kaya-pop-queue" data-kaya-queue data-pop-queue>Queue</button></div>';

  const convo = document.createElement('aside'); convo.id='kaya-convo';
  convo.innerHTML = '<div class="kaya-convo-head"><span class="kaya-convo-title">Conversation</span><span class="kaya-presence" data-presence></span><span class="kaya-count" data-count>0</span><button class="kaya-hidebtn" data-convo-hide title="Hide the conversation" aria-label="Hide the conversation">\\u00bb</button></div>'
    + '<div class="kaya-nolisten" data-nolisten>No agent is listening. Anything you send now waits in the queue until one polls - ask your agent to run <b>kaya poll</b>.</div>'
    + '<div class="kaya-log" data-log data-kaya-reply></div>'
    + '<div class="kaya-pending" data-pending></div>'
    + '<div class="kaya-otherbanner" data-otherbanner><span data-otherbanner-text>This review is open in another tab.</span> <button data-takeover>Take over here</button></div>'
    + '<div class="kaya-connbar" data-connnotice></div>'
    + '<div class="kaya-composer"><textarea data-input placeholder="Write a message for the agent..."></textarea>'
    + '<div class="kaya-atterror" data-att-error></div>'
    + '<div class="kaya-sendhint" data-sendhint></div>'
    + '<div class="kaya-endedline" data-endedline role="status"></div>'
    + '<div class="kaya-send-row"><button class="kaya-btn-primary" data-send>Send to Agent</button><button class="kaya-btn-ghost" data-end>Send &amp; End</button></div></div>';

  root.appendChild(nav); root.appendChild(hl); root.appendChild(pop); root.appendChild(convo);
  html.appendChild(root);
  // Keys pressed in Kaya's own panel stop here. Left to bubble, they reached the
  // artifact's document and window handlers, and a slide deck that cancels Space
  // or a letter shortcut ate those keys out of the note being typed.
  ['keydown','keypress','keyup'].forEach(function(type){ root.addEventListener(type, function(e){ e.stopPropagation(); }); });

  const q = function(sel,r){ return (r||convo).querySelector(sel); };
  const logEl = q('[data-log]'); const composerInput = q('[data-input]'); const pendingEl = q('[data-pending]'); const countEl = q('[data-count]');
  const presenceEl = q('[data-presence]'); const noListenEl = q('[data-nolisten]');
  const connNoticeEl = q('[data-connnotice]'); const composerError = q('[data-att-error]');
  const endedEl = q('[data-endedline]');
  const annBox = nav.querySelector('[data-kaya-annotate-toggle]');
  const overflowBtn = nav.querySelector('[data-overflow]');
  if(overflowBtn) overflowBtn.addEventListener('click', cycleOverflow);
  const popHead = pop.querySelector('[data-pop-head]'); const popInput = pop.querySelector('[data-pop-input]');
  const popError = pop.querySelector('[data-pop-error]');
  function showError(el, text){ el.textContent=text; el.classList.toggle('kaya-show', !!text); }
  const TOO_MANY_IMAGES='Image not attached: a note holds up to 10 images.';
  function imageRoom(){
    const edited=state.editing!=null && state.queued[state.editing];
    return 10-state.pendingAttachments.length-((edited && edited.attachments)||[]).length;
  }
  // Only unsent work the reviewer can see holds a reload back: queued notes, and
  // an open note box with text or an image in it.
  function safeToReload(){
    return !state.queued.length
      && !(pop.classList.contains('kaya-show') && (popInput.value || state.pendingAttachments.length));
  }

  // On a wide screen the conversation can be folded away to give the artifact the
  // full width. The choice is kept per review across reloads, and the navbar
  // button that brings it back says what is waiting in it.
  const CONVO_KEY='kaya:convo:' + '__KAYA_SESSION_KEY__';
  // How many agent replies this tab has shown, kept with the choice: the artifact
  // reloads whenever the agent edits it, and a reply that landed while the panel
  // was folded must still read as new afterwards.
  try{
    state.convoHidden = sessionStorage.getItem(CONVO_KEY)==='hidden';
    const seen=sessionStorage.getItem(CONVO_KEY+':seen'); if(seen!=null) state.seenReplies=Number(seen)||0;
  }catch(_e){}
  function markRepliesSeen(){
    state.seenReplies=state.agentReplies||0; state.unseenReplies=0;
    try{ sessionStorage.setItem(CONVO_KEY+':seen', String(state.seenReplies)); }catch(_e){}
  }
  const convoShowBtn = nav.querySelector('[data-convo-show]');
  function syncConvoBtn(){
    const hidden = convo.classList.contains('kaya-collapsed');
    convoShowBtn.style.display = hidden ? 'inline-flex' : 'none';
    if(!hidden) return;
    const parts=['Conversation'], problem=connectionProblem();
    if(problem) parts.push(problem.label);
    if(state.queued.length) parts.push(state.queued.length+' queued');
    if(state.unseenReplies) parts.push(state.unseenReplies===1 ? '1 new reply' : state.unseenReplies+' new replies');
    convoShowBtn.textContent=parts.join(' \\u00b7 ');
    convoShowBtn.classList.toggle('kaya-new', !!(state.unseenReplies || problem));
  }
  function layout(){
    const bottom = window.innerWidth < 980;
    const hidden = !!state.convoHidden && !bottom;   // a narrow screen keeps its bottom dock
    convo.classList.toggle('kaya-dock-bottom', bottom);
    convo.classList.toggle('kaya-dock-right', !bottom);
    convo.classList.toggle('kaya-collapsed', hidden);
    html.style.paddingTop = '52px';
    if(bottom){ html.style.paddingRight=''; html.style.paddingBottom='44vh'; }
    else { html.style.paddingBottom=''; html.style.paddingRight = hidden ? '' : '400px'; }
    syncConvoBtn();
  }
  function setConvoHidden(on){
    state.convoHidden=on;
    if(!on) markRepliesSeen();
    try{ sessionStorage.setItem(CONVO_KEY, on ? 'hidden' : 'shown'); }catch(_e){}
    // The artifact just changed width: let its own layout code and Kaya's
    // overflow check see that, as they would for a window resize.
    window.dispatchEvent(new Event('resize'));
  }
  convo.querySelector('[data-convo-hide]').addEventListener('click', function(){ setConvoHidden(true); });
  convoShowBtn.addEventListener('click', function(){ setConvoHidden(false); });
  layout(); window.addEventListener('resize', layout);

  function isOurs(el){ return !el || root.contains(el); }
  // Controls keep working in annotate mode so the page stays usable: form fields
  // and anything built as an ARIA widget (tabs, toggles, menus). Links are NOT in
  // this list: a plain click annotates a link, and Cmd/Ctrl-click follows it.
  // Before, any click on a link in annotate mode navigated away from the review.
  const WIDGET_ROLES="[role='button'],[role='checkbox'],[role='combobox'],[role='menuitem'],[role='menuitemcheckbox'],[role='menuitemradio'],[role='option'],[role='radio'],[role='switch'],[role='tab'],[role='treeitem']";
  // Cmd-click opens a link on a Mac, Ctrl-click elsewhere. On a Mac, Ctrl-click
  // is the right-click gesture, so it must never be read as "follow".
  const IS_MAC=/Mac|iPhone|iPad/.test(navigator.platform||navigator.userAgent||'');
  function followKey(e){ return IS_MAC ? e.metaKey : e.ctrlKey; }
  // Enter that confirms an input-method conversion (Chinese, Japanese, Korean)
  // is part of typing the word, not a request to queue or send the note.
  function composing(e){ return e.isComposing || e.keyCode===229; }
  function isNative(el){
    if(!el || !el.closest) return false;
    if(el.closest("button,input,select,textarea,option,optgroup,label,summary,[contenteditable]:not([contenteditable='false']),[data-kaya-action]")) return true;
    const widget=el.closest(WIDGET_ROLES);
    if(!widget) return false;
    const link=el.closest('a[href]');
    return !(link && widget.contains(link));   // a real link inside a widget is still annotatable
  }
  function isSvg(el){ return !!(el && el.ownerSVGElement !== undefined && el.namespaceURI==='http://www.w3.org/2000/svg'); }
  function selectorFor(element){
    if(!element || element===document.body || element===html) return 'body';
    // Count matches in the ARTIFACT only. Kaya's own chrome is full of generic
    // divs, and counting those made the uniqueness check bail on selectors that
    // were in fact unique within the document being reviewed.
    const countIn = function(q){
      try{ return Array.prototype.filter.call(document.querySelectorAll(q), function(n){ return !isOurs(n); }).length; }
      catch(_e){ return -1; }
    };
    // An id inside a diagram is the most stable anchor available (Mermaid emits
    // e.g. flowchart-Decision-3), so short-circuit on it - unless the artifact
    // repeats the id, when it names more than one element.
    if(element.id){ try{ const byId='#'+CSS.escape(element.id); if(countIn(byId)===1) return byId; }catch(_e){} }
    const parts=[]; let cur=element;
    while(cur && cur.nodeType===1 && cur!==document.body && parts.length<5){
      // SVG tagName preserves case (linearGradient, clipPath) - lowercasing it
      // produces a selector that matches nothing.
      let part = isSvg(cur) ? cur.tagName : cur.tagName.toLowerCase();
      if(cur.id) part+='#'+CSS.escape(cur.id);
      // className on SVG is an SVGAnimatedString, never a string: use classList.
      else if(cur.classList && cur.classList.length) part+='.'+Array.from(cur.classList).slice(0,2).map(function(c){return CSS.escape(c);}).join('.');
      parts.unshift(part); cur=cur.parentElement;
    }
    let sel = parts.join(' > ')||'body';
    // A selector that matches more than one element is worse than useless: the
    // agent cannot tell which element was meant, anchor validation resolves the
    // wrong node and reports a fresh note as stale, and a click on the second
    // element reopens the first one's queued note. Disambiguate with
    // nth-of-type, walking outward until the selector resolves uniquely; if no
    // shorter form does, the full path from <body> always will.
    try{
      if(countIn(sel) !== 1){
        const chain=[]; let node=element;
        while(node && node.nodeType===1 && node!==document.body){
          const tag = isSvg(node) ? node.tagName : node.tagName.toLowerCase();
          let piece = tag;
          if(node.id){ const byId='#'+CSS.escape(node.id); if(countIn(byId)===1){ chain.unshift(byId); break; } }
          const parent=node.parentElement;
          if(parent){
            const sibs=Array.from(parent.children).filter(function(c){
              return (isSvg(c)?c.tagName:c.tagName.toLowerCase())===tag;
            });
            if(sibs.length>1) piece += ':nth-of-type('+(sibs.indexOf(node)+1)+')';
          }
          chain.unshift(piece);
          if(countIn(chain.join(' > '))===1) break;
          node=parent;
        }
        if(node===document.body) chain.unshift('body');
        const exact=chain.join(' > ');
        if(exact && countIn(exact)===1) sel=exact;
      }
    }catch(_e){ /* selector probing is best-effort; fall back to the simple form */ }
    return sel;
  }
  // Inside a diagram, resolve to a meaningful node - one with an id, or a <g> -
  // rather than a raw <path> the user cannot identify.
  function svgTarget(el){
    let cur=el;
    while(cur && isSvg(cur)){
      if(cur.id || cur.tagName==='g') return cur;
      cur=cur.parentElement;
    }
    return el && el.closest ? (el.closest('svg') || el) : el;
  }
  function refFor(el){
    // A diagram node names itself with its own <title>; its textContent would run
    // that title and the visible label together.
    if(isSvg(el)){
      const own=Array.prototype.find.call(el.children||[], function(c){ return c.tagName==='title'; });
      const named=own && clip(own.textContent, 70);
      if(named) return named;
    }
    const t=clip(el.textContent, 70);
    if(t) return t;
    if(el.id) return el.id;
    return 'the '+(isSvg(el)?el.tagName:el.tagName.toLowerCase())+' element';
  }
  function placeHl(rect, lock){ hl.style.display='block'; hl.style.left=rect.left+'px'; hl.style.top=rect.top+'px'; hl.style.width=rect.width+'px'; hl.style.height=rect.height+'px'; hl.classList.toggle('kaya-lock', !!lock); }
  // A box around one section is useful; a box that spans every section (a
  // page-level wrapper, <body>, or an element as tall as the whole document) is
  // just noise. Treat those as "not a target" so we never highlight the whole page.
  function coversPage(el, rect){
    if(el===document.body || el===document.documentElement) return true;
    const pageH=Math.max(document.documentElement.scrollHeight, window.innerHeight);
    return rect.height >= pageH*0.85;
  }
  function hideHl(){ hl.style.display='none'; hl.classList.remove('kaya-lock'); }

  function setAnnotate(on, remember){
    state.annotate=on; annBox.checked=on;
    try{ syncLbMode(); }catch(_e){}
    html.classList.toggle('kaya-annotate', on);
    if(!on){ hideHl(); closePop(); }
    if(remember){ try{ sessionStorage.setItem(MODE_KEY, on ? 'on' : 'off'); }catch(_e){} }
  }
  annBox.addEventListener('change', function(){ setAnnotate(annBox.checked, true); });

  document.addEventListener('mousemove', function(e){
    if(!state.annotate || pop.classList.contains('kaya-show')) return;
    const el=isSvg(e.target)?svgTarget(e.target):e.target;
    if(isOurs(el) || !el || el.nodeType!==1){ hideHl(); return; }
    const r=el.getBoundingClientRect();
    if(coversPage(el, r)){ hideHl(); return; }
    placeHl(r, false);
  }, true);

  document.addEventListener('mouseup', function(){
    if(!state.annotate) return;
    setTimeout(function(){
      const sel=window.getSelection && window.getSelection();
      const text=sel ? sel.toString().trim() : '';
      if(!text || !sel.rangeCount) return;
      const anchor=sel.anchorNode && (sel.anchorNode.nodeType===1 ? sel.anchorNode : sel.anchorNode.parentElement);
      if(isOurs(anchor)) return;
      state.suppressClick=true; setTimeout(function(){ state.suppressClick=false; }, 350);
      try { const r=sel.getRangeAt(0).getBoundingClientRect(); placeHl(r, true); openPop(r.left, r.bottom, '\\u201c'+clip(text,80)+'\\u201d', { selector:selectorFor(anchor), selectedText:text }); } catch(_e){}
    }, 0);
  }, true);

  document.addEventListener('click', function(e){
    if(!state.annotate || isOurs(e.target)) return;
    if(state.suppressClick){ state.suppressClick=false; return; }
    if(isNative(e.target)) return;
    if(followKey(e) && e.target.closest && e.target.closest('a[href]')) return;  // follow the link
    const el=isSvg(e.target)?svgTarget(e.target):e.target; const r=el.getBoundingClientRect();
    if(coversPage(el, r)) return;  // never annotate the whole page - let the click pass through
    e.preventDefault(); e.stopPropagation();
    placeHl(r, true);
    const selector=selectorFor(el);
    // Clicking something that already has a queued note reopens that note
    // rather than stacking a second one on the same element.
    const existing=state.queued.findIndex(function(it){ return it.selector===selector && !it.selectedText; });
    openPop(e.clientX, e.clientY, refFor(el), { selector:selector, anchorText:anchorTextOf(el) }, existing===-1 ? null : existing);
  }, true);

  function openPop(x, y, ref, ctx, editIndex){
    state.ctx=ctx; state.ref=ref;
    state.editing = editIndex==null ? null : editIndex;
    const editing = state.editing!=null && state.queued[state.editing];
    popHead.innerHTML=(editing ? 'Edit note on ' : 'Annotate ')+'<b>'+esc(ref||'your message')+'</b>';
    popInput.value = editing ? (editing.note||'') : '';
    showError(popError, '');
    if(imageRoom()<0){ state.pendingAttachments.splice(imageRoom()); showError(popError, TOO_MANY_IMAGES); }
    popQueueBtn.textContent = editing ? 'Save' : 'Queue';
    if(state.showAttachCount) state.showAttachCount();
    pop.classList.add('kaya-show');
    renderEndedLine();
    const pw=pop.offsetWidth||322, ph=pop.offsetHeight||190;
    let px=Math.min(x, window.innerWidth-pw-12); px=Math.max(12, px);
    let py=Math.min(y+10, window.innerHeight-ph-12); py=Math.max(60, py);
    pop.style.left=px+'px'; pop.style.top=py+'px';
    popInput.focus();
  }
  function closePop(){
    pop.classList.remove('kaya-show'); state.ctx=null; state.ref=null; state.editing=null; hideHl();
    showError(popError, '');
    // Anything pasted onto an abandoned note is abandoned with it, or it would
    // silently reattach to whatever note is written next.
    if(state.pendingAttachments && state.pendingAttachments.length){
      state.pendingAttachments.length=0;
      if(state.showAttachCount) state.showAttachCount();
    }
    renderEndedLine();
  }
  pop.querySelector('[data-pop-cancel]').addEventListener('click', closePop);
  const popQueueBtn=pop.querySelector('[data-pop-queue]');
  popQueueBtn.addEventListener('click', function(){ queueFromPop(false); });
  popInput.addEventListener('keydown', function(e){
    if(composing(e)) return;
    if(e.key==='Enter' && (e.metaKey||e.ctrlKey)){ e.preventDefault(); queueFromPop(true); }
    else if(e.key==='Enter' && !e.shiftKey){ e.preventDefault(); queueFromPop(false); }
    else if(e.key==='Escape'){ e.preventDefault(); if(popInput.value.length || (state.pendingAttachments||[]).length) return; closePop(); }
  });
  function queueFromPop(sendNow){
    const note=popInput.value.trim(); if(!note) return;
    const ctx=state.ctx||{};
    if(state.editing!=null && state.queued[state.editing]){
      const it=state.queued[state.editing];
      it.note=note; it.display=note; it.agentText=note;
      it.attachments=(it.attachments||[]).concat(state.pendingAttachments.splice(0));
      renderPending(); markAsks(); closePop();
      if(sendNow) send(false);
      return;
    }
    addQueued({ ref:state.ref, note:note, display:note, agentText:note, selector:ctx.selector, selectedText:ctx.selectedText,
                anchorText:ctx.anchorText||null, anchorHash:ctx.anchorText?hashText(ctx.anchorText):null, anchorState:'ok',
                attachments:state.pendingAttachments.splice(0) });
    closePop();
    if(sendNow) send(false);
  }

  // ---- self-validating anchors ----
  // A note anchored to a selector silently becomes a lie when the agent rewrites
  // the artifact. Rather than versioning the document (a core rewrite), each note
  // carries a fingerprint of what it was attached to and re-checks itself.
  function anchorTextOf(el){ return clip(el && el.textContent, 120); }
  function hashText(t){
    const s=String(t==null?'':t); let h=0;
    for(let i=0;i<s.length;i++){ h=(Math.imul(31,h)+s.charCodeAt(i))|0; }
    return (h>>>0).toString(36);
  }
  // Deepest element whose text contains the anchor. Returns null when absent or
  // ambiguous - a note we cannot place unambiguously is stale, never guessed.
  function findByAnchorText(text){
    if(!text) return null;
    const all=document.body ? document.body.querySelectorAll('*') : [];
    const hits=[];
    for(let i=0;i<all.length;i++){
      const el=all[i];
      if(isOurs(el)) continue;
      if(clip(el.textContent,400).indexOf(text)!==-1){
        // keep only the deepest: drop any ancestor already collected
        for(let k=hits.length-1;k>=0;k--){ if(hits[k].contains(el)) hits.splice(k,1); }
        hits.push(el);
      }
    }
    return hits.length===1 ? hits[0] : null;
  }
  function validateAnchors(){
    let changed=false;
    for(let i=0;i<state.queued.length;i++){
      const it=state.queued[i];
      if(!it.anchorHash){ if(it.anchorState!=='ok'){ it.anchorState='ok'; changed=true; } continue; }
      let next='stale';
      let el=null;
      try{ el = it.selector ? document.querySelector(it.selector) : null; }catch(_e){ el=null; }
      if(el && !isOurs(el)){
        next = hashText(anchorTextOf(el))===it.anchorHash ? 'ok' : 'stale';
      } else {
        const moved=findByAnchorText(it.anchorText);
        if(moved){ it.selector=selectorFor(moved); next='moved'; }
      }
      if(it.anchorState!==next){ it.anchorState=next; changed=true; }
    }
    if(changed) renderPending();
  }

  function addQueued(item){ state.queued.push(item); renderPending(); }
  function renderPending(){
    saveStage();
    countEl.textContent=String(state.queued.length);
    countEl.classList.toggle('kaya-on', state.queued.length>0);
    if(!state.queued.length) state.sendFailed='';
    renderConnectionNotice();
    renderEndedLine();
    pendingEl.innerHTML=state.queued.map(function(it,i){
      const st = it.anchorState||'ok';
      const badge = st==='stale' ? '<span class="kaya-pi-badge kaya-stale">anchor lost</span>'
                  : st==='moved' ? '<span class="kaya-pi-badge kaya-moved">re-anchored</span>' : '';
      const n=(it.attachments||[]).length;
      const clip = n ? '<span class="kaya-pi-badge kaya-att">'+n+' image'+(n===1?'':'s')+'</span>' : '';
      const ref = it.ref ? '<div class="kaya-pi-ref">'+esc(it.ref)+badge+clip+'</div>' : (badge+clip);
      return '<div class="kaya-pitem" data-edit="'+i+'" title="Click to edit before sending"><div class="kaya-pi-body">'+ref+'<div class="kaya-pi-note">'+esc(it.display||it.note||'')+'</div></div><span class="kaya-pi-x" data-i="'+i+'">\\u00d7</span></div>';
    }).join('');
  }
  pendingEl.addEventListener('click', function(e){
    const x=e.target && e.target.getAttribute && e.target.getAttribute('data-i');
    if(x!=null){ state.queued.splice(Number(x),1); renderPending(); markAsks(); return; }
    // Anywhere else on a queued note opens it for editing before it is sent.
    const item=e.target && e.target.closest && e.target.closest('[data-edit]');
    if(!item) return;
    const i=Number(item.getAttribute('data-edit')); const it=state.queued[i]; if(!it) return;
    const r=item.getBoundingClientRect();
    openPop(Math.max(12, r.left-340), r.top, it.ref, { selector:it.selector, selectedText:it.selectedText, anchorText:it.anchorText }, i);
  });

  // Whether an agent is actually listening is invisible otherwise: the panel
  // looks identical when one is polling and when nothing is attached at all, so
  // notes get written into a queue nobody is draining.
  function renderPresence(p){
    if(!presenceEl) return;
    const listening = p==='listening', working = p==='working', replied = p==='replied';
    presenceEl.textContent = listening ? 'Agent listening' : working ? 'Agent working' : replied ? 'Agent replied' : 'No agent listening';
    presenceEl.className = 'kaya-presence' + (listening ? ' kaya-live' : working ? ' kaya-busy' : replied ? ' kaya-replied' : ' kaya-off');
    if(noListenEl) noListenEl.classList.toggle('kaya-show', p==='waiting' && !state.ended);
  }
  let historyKey='';
  // Receipt lines read "[addressed] n3 - what was done". Colour the outcome so a
  // reviewer can see at a glance which notes were done, deferred or turned down.
  function receiptHtml(text){
    return esc(text).replace(/^\\[(addressed|deferred|rejected)\\] (n\\d+)/gm, function(_m, outcome, id){
      return '<span class="kaya-rc kaya-rc-'+outcome+'">'+outcome+'</span> <span class="kaya-nid">'+id+'</span>';
    });
  }
  // Where each sent note is: waiting for the agent, seen by it, being worked
  // on, then the outcome the agent's receipt gave it.
  function statusPill(m, presence){
    if(!m.status) return '';
    let label=m.status, cls=m.status;
    if(m.status==='sent'){ label='waiting for agent'; }
    else if(m.status==='seen'){ if(presence==='working'||presence==='listening'){ label='agent working'; cls='working'; } else { label='seen by agent'; } }
    const tip = m.statusNote ? ' title="'+esc(m.statusNote)+'"' : '';
    return ' <span class="kaya-ns kaya-ns-'+cls+'"'+tip+'>'+esc(label)+'</span>';
  }
  function renderHistory(hist, presence){
    const key=hist.length+':'+(hist.length?(hist[hist.length-1].text||'').length:0)+':'+(presence||'')+':'+hist.map(function(m){ return m.status||''; }).join(',');
    if(key===historyKey) return; historyKey=key;
    if(!hist.length){ logEl.innerHTML='<div class="kaya-empty">No messages yet.<br>Flip on <b>Annotate</b>, click a box or select some text, add a note, then <b>Send to Agent</b>.</div>'; return; }
    let round=0, out='';
    for(let k=0;k<hist.length;k++){ const m=hist[k];
      if(m.role==='agent'){ round++; out+='<div class="kaya-msg agent"><span class="kaya-who">Agent <span class="kaya-round">Round '+round+'</span></span>'+receiptHtml(m.text)+'</div>'; }
      // The id ties a note to the agent's receipt line for it ("[addressed] n3 - ...").
      else { out+='<div class="kaya-msg you"><span class="kaya-who">You'+(m.id?' <span class="kaya-nid">'+esc(m.id)+'</span>':'')+statusPill(m, presence)+'</span>'+(m.ref?'<span class="kaya-ref">'+esc(m.ref)+'</span>':'')+esc(m.text)+'</div>'; }
    }
    logEl.innerHTML=out; logEl.scrollTop=logEl.scrollHeight;
  }

  // The whole queue goes out as ONE request and is only cleared locally once the
  // server confirms it was persisted. A partial/sequential send made it possible
  // for one flaky request to silently drop every item queued behind it while the
  // UI had already cleared them - this way a failure leaves state.queued
  // untouched, so nothing typed is ever lost and the user can just retry.
  // ---- pasted images ----
  // "it looks wrong here" plus a screenshot beats a paragraph describing it.
  // Uploaded as soon as it is pasted so the note carries a local path the agent
  // can just open, rather than base64 riding inside the feedback text.
  function attachmentsFrom(e){
    const out=[]; const items=(e.clipboardData&&e.clipboardData.items)||(e.dataTransfer&&e.dataTransfer.items)||[];
    for(let i=0;i<items.length;i++){
      if(items[i].kind!=='file') continue;
      const f=items[i].getAsFile();
      if(f && /^image\\//.test(f.type)) out.push(f);
    }
    return out;
  }
  function readAsBase64(file){
    return new Promise(function(res){
      const r=new FileReader();
      r.onload=function(){ const s=String(r.result||''); res(s.slice(s.indexOf(',')+1)); };
      r.onerror=function(){ res(null); };
      r.readAsDataURL(file);
    });
  }
  async function serverReason(r){
    try{ const d=await r.json(); if(d && d.error) return d.error; }catch(_e){}
    return 'error '+r.status;
  }
  async function uploadAttachment(file){
    const limit=5*1024*1024;
    if(file.size>limit) return { error:'Image not attached: it is larger than 5 MB.' };
    const data=await readAsBase64(file); if(!data) return { error:'Image not attached: the file could not be read.' };
    try{
      const r=await fetch(base+'/attach',{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({ mime:file.type, name:file.name||'pasted', data:data })});
      if(!r.ok){
        return { error:'Image not attached: '+(await serverReason(r))+'.' };
      }
      return await r.json();
    }catch(_e){ return { error:'Image not attached: the review server could not be reached.' }; }
  }
  // Pending uploads for the note being written right now, moved onto the item
  // when it is queued.
  state.pendingAttachments=[];
  function wireAttach(el, badge, errorEl){
    const take=async function(e){
      const files=attachmentsFrom(e); if(!files.length) return;
      e.preventDefault();
      if(el.readOnly) return;
      showError(errorEl, '');
      for(let i=0;i<files.length;i++){
        const a=await uploadAttachment(files[i]);
        if(!a.path) showError(errorEl, a.error);
        else if(imageRoom()<1) showError(errorEl, TOO_MANY_IMAGES);
        else state.pendingAttachments.push(a);
      }
      badge();
    };
    el.addEventListener('paste', take);
    el.addEventListener('drop', take);
    el.addEventListener('dragover', function(e){ if(attachmentsFrom(e).length||((e.dataTransfer||{}).types||[]).indexOf('Files')!==-1) e.preventDefault(); });
  }

  // The artifact as rendered, with Kaya's own chrome stripped back out so the
  // agent gets the page under review rather than the reviewer's UI around it.
  function domSnapshot(){
    try{
      const clone=document.documentElement.cloneNode(true);
      const drop=clone.querySelectorAll('#kaya-overlay,#kaya-overlay-style,#kaya-overlay-script,#kaya-base');
      for(let i=0;i<drop.length;i++) drop[i].remove();
      const html='<!doctype html>'+clone.outerHTML;
      return html.length>2000000 ? null : html;   // oversized: send the notes without it
    }catch(_e){ return null; }
  }
  async function send(endAfter){
    if(state.ended){
      if(state.queued.length){ state.sendFailed='this review had ended'; renderConnectionNotice(); }
      return false;
    }
    if(!state.queued.length){ state.sendFailed=''; renderConnectionNotice(); }
    const msg=composerInput.value.trim();
    // Notes typed in another tab stay in that tab and are sent only from there.
    // Ending from here would strand them, so Send & End holds off and says why;
    // nothing is sent and nothing ends. An empty Send says where the notes are.
    const elsewhere=state.elsewhere||0;
    if(elsewhere && (endAfter || (!msg && !state.queued.length))){
      const notes = elsewhere===1 ? '1 unsent note' : elsewhere+' unsent notes', them = elsewhere===1 ? 'it' : 'them';
      showSendHint(endAfter
        ? 'Not ended: your other tab on this review still holds '+notes+', and ending now would strand '+them+'. Send '+them+' from that tab first, or choose End session in the \\u22ee menu to end anyway.'
        : 'Nothing to send from this tab. Your other tab on this review holds '+notes+': send '+them+' from there.');
      return false;
    }
    hideSendHint();
    if(msg){ state.queued.push({ ref:null, note:msg, display:msg, agentText:msg, attachments:state.pendingAttachments.splice(0) }); composerInput.value=''; showError(composerError, ''); renderPending(); }
    if(!state.queued.length && !endAfter) return true;
    sendBtn.disabled=true; endBtn.disabled=true;
    const items=state.queued.map(function(it){
      // A stale anchor means the location reference cannot be trusted: say so
      // rather than let the agent act on a pointer that no longer resolves.
      const outText = it.anchorState==='stale' ? '[stale] '+it.agentText : it.agentText;
      return { text: outText, tag:'comment', selector: it.selector, selectedText: it.selectedText, ref: it.ref||null, attachments: it.attachments||[] };
    });
    // Resolves to why the batch was not delivered, or '' once it was.
    const post=async function(snapshot){
      try{
        const r=await fetch(base+'/feedback',{method:'POST',headers:{'content-type':'application/json'},
          body:JSON.stringify({ items:items, endSession: !!endAfter, snapshot: snapshot, client: clientId })});
        if(r.ok) return '';
        if(r.status===409){ state.ended=true; return 'this review had ended'; }
        return 'the review server refused it ('+(await serverReason(r))+')';
      }catch(_e){ return 'the review server could not be reached'; }
    };
    let failure=await post(domSnapshot());
    // The snapshot is a nice-to-have; the notes are not. If the batch was
    // rejected, try once more without it rather than lose what was typed.
    if(failure && !state.ended) failure=await post(null);
    if(failure){ applyEnded(); state.sendFailed=failure; renderConnectionNotice(); return false; }  // rejected/failed atomically - state.queued was never touched, so it is still all there to retry
    state.queued=[]; renderPending();
    if(endAfter) state.ended=true;
    applyEnded();
    refresh();
    return true;
  }
  // Restore anything staged before the last reload, and keep the composer draft too.
  (function restoreStage(){
    const v=loadStage(); if(!v) return;
    if(v.queued.length){ state.queued=v.queued; renderPending(); validateAnchors(); }
    if(v.draft && composerInput && !composerInput.value){ composerInput.value=v.draft; }
  })();
  if(composerInput){ composerInput.addEventListener('input', saveStage); }
  popInput.addEventListener('input', renderEndedLine);
  (function wirePasteTargets(){
    const popAtt=pop.querySelector('[data-pop-att]');
    const show=function(){
      const n=state.pendingAttachments.length;
      if(popAtt) popAtt.textContent = n ? ' \\u00b7 ' + n + ' image' + (n===1?'':'s') + ' attached' : '';
      countEl.classList.toggle('kaya-on', state.queued.length>0 || n>0);
      renderEndedLine();
    };
    wireAttach(popInput, show, popError);
    wireAttach(composerInput, show, composerError);
    state.showAttachCount=show;
  })();
  const sendHintEl=q('[data-sendhint]');
  function showSendHint(text){ sendHintEl.textContent=text; sendHintEl.classList.add('kaya-show'); }
  function hideSendHint(){ sendHintEl.classList.remove('kaya-show'); }
  // Why notes are not getting through right now, or null. The short label goes on
  // the navbar button, as the notice itself is hidden while the panel is folded.
  function connectionProblem(){
    const n=state.queued.length;
    if(state.sendFailed && (n || !state.ended)){
      return { label:'Not delivered', text:'Not delivered: '+state.sendFailed+'.'
        +(n ? ' Your '+n+' note'+(n===1?' is':'s are')+' still kept here.' : '')
        +(state.ended ? ' Reopen the review, then press Send again.' : ' Press Send (or Send & End) again.') };
    }
    if(state.offline) return { label:'Not connected', text:state.offline+' Any unsent notes are still kept here. Kaya keeps trying to reconnect.' };
    return null;
  }
  function renderConnectionNotice(){
    const problem=connectionProblem();
    showError(connNoticeEl, problem ? problem.text : '');
    syncConvoBtn();
  }
  // Sign off when this tab goes away, so a reload is never counted as a second
  // tab still holding the notes the reload has just restored here.
  window.addEventListener('pagehide', function(){ try{ fetch(base+'/state?client='+clientId+'&leaving=1',{keepalive:true}); }catch(_e){} });
  // Last-resort guard: warn before leaving with unsent notes still staged.
  window.addEventListener('beforeunload', function(e){
    if(!state.queued.length || state.leaving) return;
    e.preventDefault(); e.returnValue=''; return '';
  });

  const sendBtn=q('[data-send]'); const endBtn=q('[data-end]');
  // Once the review is ended (Send & End, or ended elsewhere) the agent stops
  // polling, so anything typed here would queue with nobody listening. Reflect
  // that: disable the composer and say how to continue.
  // An ended review says so beside the greyed-out buttons, and says what became
  // of anything typed but not sent.
  function renderEndedLine(){
    let text='';
    if(state.ended){
      const popOpen=pop.classList.contains('kaya-show'), images=state.pendingAttachments.length>0;
      const editing=state.editing!=null && state.queued[state.editing];
      let n=state.queued.length;
      if(popOpen && !editing && (popInput.value.trim() || images)) n++;
      if(composerInput.value.trim() || (images && !popOpen)) n++;
      text='This review has ended. '+(n
        ? 'Your '+(n===1 ? 'unsent note is' : n+' unsent notes are')+' kept here. Reopen the review to send '+(n===1 ? 'it' : 'them')+': run kaya again.'
        : 'To reopen it, run kaya again.');
    }
    // Rewritten only on change, so a screen reader hears it once.
    if(endedEl.textContent!==text) showError(endedEl, text);
  }
  function applyEnded(){
    const e=state.ended;
    // A half-typed note stays selectable for copying: read-only, not disabled.
    composerInput.readOnly=e; composerInput.disabled=e && !composerInput.value;
    sendBtn.disabled=e; endBtn.disabled=e;
    composerInput.placeholder = e ? 'Review ended - run kaya again to reopen and continue.' : 'Write a message for the agent...';
    convo.classList.toggle('kaya-ended', e);
    renderEndedLine();
  }
  sendBtn.addEventListener('click', function(){ send(false); });
  endBtn.addEventListener('click', function(){ send(true); });
  composerInput.addEventListener('keydown', function(e){ if(composing(e)) return; if(state.ended) return; if(e.key==='Enter' && (e.metaKey||e.ctrlKey)){ e.preventDefault(); send(false); } });

  // ---- navbar overflow menu ----
  const menu = nav.querySelector('[data-menu]');
  const menuWrap = nav.querySelector('.kaya-menuwrap');
  const menuFileEl = nav.querySelector('[data-menu-file]');
  let filePath = '';
  fetch(base+'/health').then(function(r){ return r.json(); }).then(function(d){ filePath=d.file||''; if(menuFileEl) menuFileEl.textContent = (filePath.split('/').pop()) || 'artifact'; }).catch(function(){});
  function closeMenu(){ menu.classList.remove('kaya-open'); }
  nav.querySelector('[data-menu-btn]').addEventListener('click', function(){ menu.classList.toggle('kaya-open'); });
  document.addEventListener('mousedown', function(e){ if(!menuWrap.contains(e.target)) closeMenu(); }, true);
  nav.querySelector('[data-menu-reload]').addEventListener('click', function(){ closeMenu(); state.leaving=true; window.location.reload(); });
  nav.querySelector('[data-menu-copy]').addEventListener('click', function(){ closeMenu(); if(navigator.clipboard && filePath) navigator.clipboard.writeText(filePath); });
  nav.querySelector('[data-menu-export]').addEventListener('click', function(){ closeMenu(); const a=document.createElement('a'); a.href=base+'/export'; a.download=''; document.body.appendChild(a); a.click(); a.remove(); });
  nav.querySelector('[data-menu-end]').addEventListener('click', async function(){ closeMenu(); try{ await fetch(base+'/end?by=user',{method:'POST'}); state.ended=true; applyEnded(); refresh(); }catch(_e){} });

  // ---- reviews switcher: shows every open Kaya session so you can see what is
  // latest and jump between them (server aggregates them, no cross-port CORS) ----
  const reviewsWrap = nav.querySelector('[data-reviews-wrap]');
  const reviewsBtn = nav.querySelector('[data-reviews-btn]');
  const reviewsEl = nav.querySelector('[data-reviews]');
  function relTimeUI(ms){ const s=Math.round(ms/1000); if(s<10)return'just now'; if(s<60)return s+'s ago'; const m=Math.round(s/60); if(m<60)return m+'m ago'; return Math.round(m/60)+'h ago'; }
  async function refreshReviews(){
    try{
      const r=await fetch(base+'/sessions'); if(!r.ok) return; const d=await r.json();
      const sessions=(d.sessions)||[];
      if(sessions.length<=1){ reviewsWrap.style.display='none'; reviewsEl.classList.remove('kaya-open'); return; }
      reviewsWrap.style.display='inline-flex';
      reviewsBtn.textContent='Reviews ('+sessions.length+')';
      const now=Date.now();
      reviewsEl.innerHTML=sessions.map(function(s){
        const cur=s.self?' kaya-rev-current':'';
        const tags=(s.self?'<span class="kaya-rev-you">this tab</span>':'')+(s.ended?'<span class="kaya-rev-ended">ended</span>':'');
        const meta=s.historyLen+' msg'+(s.historyLen===1?'':'s')+' \\u00b7 '+relTimeUI(now-(s.lastActivity||now));
        return '<button class="kaya-rev-item'+cur+'" data-rev-url="'+esc(s.url)+'"><span class="kaya-rev-name">'+esc(s.name)+tags+'</span><span class="kaya-rev-meta">'+esc(meta)+'</span></button>';
      }).join('');
    }catch(_e){}
  }
  reviewsBtn.addEventListener('click', function(){ reviewsEl.classList.toggle('kaya-open'); refreshReviews(); });
  reviewsEl.addEventListener('click', function(e){ const b=e.target.closest && e.target.closest('[data-rev-url]'); if(!b) return; reviewsEl.classList.remove('kaya-open'); if(b.classList.contains('kaya-rev-current')) return; const u=b.getAttribute('data-rev-url'); if(u) window.open(u, u); });
  document.addEventListener('mousedown', function(e){ if(reviewsWrap && !reviewsWrap.contains(e.target)) reviewsEl.classList.remove('kaya-open'); }, true);
  refreshReviews(); window.setInterval(refreshReviews, 4000);

  // ---- multi-tab awareness ----
  const bannerEl = q('[data-otherbanner]');
  const bannerTextEl = bannerEl.querySelector('[data-otherbanner-text]');
  const takeoverBtn = bannerEl.querySelector('[data-takeover]');
  // Shown when another tab is the main one, and whenever another tab holds
  // unsent notes: taking over does not move them, they are sent from that tab.
  function renderOtherTabs(d){
    const behind = (d.clients||1) > 1 && !!d.primary && d.primary!==clientId;
    const n = state.elsewhere;
    bannerTextEl.textContent = n
      ? 'Your other tab on this review holds '+(n===1 ? '1 unsent note. It stays in that tab: send it from there.' : n+' unsent notes. They stay in that tab: send them from there.')
      : 'This review is open in another tab.';
    takeoverBtn.style.display = behind ? '' : 'none';
    bannerEl.classList.toggle('kaya-show', behind || n>0);
    if(!n) hideSendHint();
  }
  takeoverBtn.addEventListener('click', function(){ fetch(base+'/claim?client='+clientId,{method:'POST'}).catch(function(){}); bannerEl.classList.remove('kaya-show'); });

  // ---- declarative asks ----
  // The agent DECLARES a question in the artifact markup; the overlay renders the
  // control and owns the answer shape. That is what makes the answer genuinely
  // typed - the agent never hand-writes the widget, so it cannot drift.
  //   <div data-kaya-ask="segment"
  //        data-kaya-label="Which segment first?"
  //        data-kaya-options="clinics|csu-labs|legal"
  //        data-kaya-recommended="csu-labs"></div>
  // data-kaya-recommended is optional: it must equal one option exactly. That option
  // is drawn as the main button with a "Recommended" tag; nothing is pre-picked.
  // Inert by construction: a document with no [data-kaya-ask] behaves exactly as
  // it did before this existed.
  function askText(id, value){ return '[ask] ' + id + ' = ' + value; }
  function answerAsk(id, value, label){
    // One answer per question: choosing again replaces the staged answer rather
    // than queueing a contradictory second one.
    for(let i=state.queued.length-1;i>=0;i--){
      if(state.queued[i].askId===id) state.queued.splice(i,1);
    }
    addQueued({ ref: label||id, note: askText(id,value), display: (label||id)+': '+value,
                agentText: askText(id,value), selector:'[data-kaya-ask="'+id+'"]',
                selectedText:null, askId:id });
    markAsks();
  }
  // A button looks picked when the question's current answer begins with its option:
  // the queued answer if there is one, otherwise the last one sent.
  function currentAnswer(id){
    const item=state.queued.find(function(it){ return it.askId===id; });
    if(item) return item.agentText;
    const sent=(state.history||[]).filter(function(m){ return m.role==='you' && String(m.text).startsWith(askText(id,'')); }).pop();
    return sent ? sent.text : '';
  }
  function markAsks(){
    document.querySelectorAll('[data-kaya-ask]').forEach(function(el){
      const id=el.getAttribute('data-kaya-ask'), answer=currentAnswer(id);
      let picked=null;
      const buttons=el.querySelectorAll('.kaya-ask-opt');
      // Whole words only, and the longest match, so "no" is not picked by "not sure"
      // and "patch" is not picked by "patch later" when both are options.
      buttons.forEach(function(x){
        const opt=x.getAttribute('data-kaya-value'), text=askText(id,opt);
        if(!answer.startsWith(text) || /^[\\p{L}\\p{N}]/u.test(answer.slice(text.length))) return;
        if(picked===null || opt.length>picked.length) picked=opt;
      });
      buttons.forEach(function(x){ x.classList.toggle('kaya-on', x.getAttribute('data-kaya-value')===picked); });
    });
  }
  function hydrateAsks(){
    const nodes=document.querySelectorAll('[data-kaya-ask]');
    for(let i=0;i<nodes.length;i++){
      const el=nodes[i];
      if(el.getAttribute('data-kaya-hydrated')==='1') continue;
      const id=el.getAttribute('data-kaya-ask');
      const raw=el.getAttribute('data-kaya-options')||'';
      const opts=raw.split('|').map(function(o){return o.trim();}).filter(Boolean);
      if(!id || !opts.length) continue;
      const label=el.getAttribute('data-kaya-label')||'';
      let rec=el.getAttribute('data-kaya-recommended');
      if(rec!==null){
        rec=rec.trim();
        if(opts.indexOf(rec)<0){
          console.warn('[kaya] data-kaya-recommended="'+rec+'" matches no option of ask "'+id+'"; ignored');
          rec=null;
        }
      }
      el.setAttribute('data-kaya-hydrated','1');
      const wrap=document.createElement('div'); wrap.className='kaya-ask';
      if(label){ const l=document.createElement('div'); l.className='kaya-ask-label'; l.textContent=label; wrap.appendChild(l); }
      const row=document.createElement('div'); row.className='kaya-ask-row';
      opts.forEach(function(opt){
        const b=document.createElement('button');
        b.type='button'; b.className='kaya-ask-opt'; b.textContent=opt;
        if(rec!==null && opt===rec){
          b.classList.add('kaya-rec');
          const tag=document.createElement('span'); tag.className='kaya-ask-tag'; tag.textContent='Recommended';
          b.appendChild(document.createTextNode(' ')); b.appendChild(tag);
        }
        b.setAttribute('data-kaya-action','ask');
        b.setAttribute('data-kaya-value', opt);
        b.addEventListener('click', function(){
          answerAsk(id, opt, label);
        });
        row.appendChild(b);
      });
      wrap.appendChild(row); el.appendChild(wrap);
    }
  }
  hydrateAsks();
  // The queue was restored before these buttons existed, so mark them now.
  markAsks();
  validateAnchors();
  let ofT=null;
  function scheduleOverflow(){ clearTimeout(ofT); ofT=setTimeout(checkOverflow, 250); }
  scheduleOverflow(); window.addEventListener('resize', scheduleOverflow);

  // ---- overflow check (Feature A) ----
  // A container that scrolls sideways ON PURPOSE is correct, not a defect - wide
  // tables and code blocks are supposed to live in their own overflow-x box.
  // The real defect is the PAGE scrolling sideways, so that is what we test.
  let overflowHits=[], overflowIdx=0;
  function scrollableAncestor(el){
    let cur=el && el.parentElement;
    while(cur && cur!==document.body && cur!==html){
      const ox=getComputedStyle(cur).overflowX;
      if(ox==='auto'||ox==='scroll') return cur;
      cur=cur.parentElement;
    }
    return null;
  }
  function checkOverflow(){
    overflowHits=[];
    const pageOverflows = html.scrollWidth > window.innerWidth + 1;
    if(pageOverflows){
      const vw=window.innerWidth;
      const all=document.body?document.body.querySelectorAll('*'):[];
      for(let i=0;i<all.length;i++){
        const el=all[i];
        if(isOurs(el)) continue;
        if(scrollableAncestor(el)) continue;          // deliberately contained
        const ox=getComputedStyle(el).overflowX;
        if(ox==='auto'||ox==='scroll') continue;      // scrolls on purpose
        const r=el.getBoundingClientRect();
        if(r.width>0 && r.right > vw + 1) overflowHits.push(el);
      }
      // keep the outermost offenders only; children inherit the parent's overflow
      overflowHits=overflowHits.filter(function(el){
        return !overflowHits.some(function(o){ return o!==el && o.contains(el); });
      });
    }
    renderOverflow();
  }
  function renderOverflow(){
    const n = overflowHits.length || 0;
    if(!overflowBtn) return;
    overflowBtn.style.display = n ? '' : 'none';
    overflowBtn.textContent = n===1 ? '1 layout issue' : n+' layout issues';
  }
  function cycleOverflow(){
    if(!overflowHits.length) return;
    const el=overflowHits[overflowIdx % overflowHits.length]; overflowIdx++;
    el.scrollIntoView({ block:'center', behavior: reduceMotion()?'auto':'smooth' });
    revealMarker(el);
  }
  // A smooth scroll down a long page can run well past a second, so a marker
  // placed on a timer was left where the target sat mid-scroll. Follow the
  // target each frame until it has held still, so the marker ends on where it
  // settled. A hover or click that takes the marker over ends the follow.
  let revealRun=0;
  function revealMarker(el){
    const run=++revealRun, start=performance.now();
    let last='', stillSince=start, mine='';
    (function frame(){
      if(run!==revealRun) return;
      if(mine && (hl.style.display==='none' || hl.style.left+','+hl.style.top!==mine)) return;
      const r=el.getBoundingClientRect(), now=performance.now();
      const at=r.left+','+r.top+','+r.width+','+r.height;
      if(at!==last){ last=at; stillSince=now; }
      placeHl(r, true); mine=hl.style.left+','+hl.style.top;
      if(now-stillSince<200 && now-start<4000) requestAnimationFrame(frame);
    })();
  }
  function reduceMotion(){ try{ return matchMedia('(prefers-reduced-motion: reduce)').matches; }catch(_e){ return false; } }

  // ---- zoom lightbox (Feature B) ----
  // A hover affordance, never a plain click: zoom must not compete with annotate.
  const ZOOM_SEL='img, svg, .mermaid, [data-kaya-zoom]';
  const lb=document.createElement('div'); lb.id='kaya-lightbox';
  lb.innerHTML='<button class="kaya-lb-close" data-lb-close aria-label="Close">\u00d7</button><div class="kaya-lb-stage" data-lb-stage></div>';
  const zoomBtn=document.createElement('button');
  zoomBtn.id='kaya-zoombtn'; zoomBtn.type='button'; zoomBtn.textContent='Zoom';
  zoomBtn.setAttribute('data-kaya-action','zoom');
  let zoomTarget=null, lbSource=null;
  let lbScale=1, lbX=0, lbY=0, dragging=false, dragSX=0, dragSY=0;

  function showZoomBtn(el){
    zoomTarget=el;
    const r=el.getBoundingClientRect();
    if(r.width<48 || r.height<48){ hideZoomBtn(); return; }
    zoomBtn.style.display='block';
    zoomBtn.style.left=Math.min(r.right-64, window.innerWidth-72)+'px';
    zoomBtn.style.top=Math.max(r.top+8, 60)+'px';
  }
  function hideZoomBtn(){ zoomBtn.style.display='none'; zoomTarget=null; }
  function applyLb(){
    const stage=lb.querySelector('[data-lb-stage]');
    stage.style.transform='translate('+lbX+'px,'+lbY+'px) scale('+lbScale+')';
  }
  function syncLbMode(){ lb.classList.toggle('kaya-annotating', !!state.annotate); }
  function openLb(el){
    lbSource=el;
    syncLbMode();
    const stage=lb.querySelector('[data-lb-stage]');
    // Clone: the artifact DOM is never moved or mutated.
    stage.innerHTML='';
    stage.appendChild(el.cloneNode(true));
    lbScale=1; lbX=0; lbY=0; applyLb();
    lb.classList.add('kaya-show');
    html.style.overflow='hidden';
  }
  function closeLb(){
    lbSource=null;
    lb.classList.remove('kaya-show');
    lb.querySelector('[data-lb-stage]').innerHTML='';
    html.style.overflow='';
  }
  lb.addEventListener('click', function(e){ if(e.target===lb || e.target.hasAttribute('data-lb-close')) closeLb(); });
  lb.addEventListener('wheel', function(e){
    if(!lb.classList.contains('kaya-show')) return;
    e.preventDefault();
    const prev=lbScale;
    lbScale=Math.min(8, Math.max(0.25, lbScale * (e.deltaY<0?1.12:0.89)));
    // zoom about the cursor
    const cx=e.clientX-window.innerWidth/2, cy=e.clientY-window.innerHeight/2;
    lbX-=cx*(lbScale/prev-1); lbY-=cy*(lbScale/prev-1);
    applyLb();
  }, { passive:false });
  lb.addEventListener('mousedown', function(e){
    if(state.annotate) return;            // annotate mode: clicks select, never pan
    if(e.target.hasAttribute('data-lb-close')) return;
    dragging=true; dragSX=e.clientX-lbX; dragSY=e.clientY-lbY; lb.classList.add('kaya-grabbing');
  });
  window.addEventListener('mousemove', function(e){ if(!dragging) return; lbX=e.clientX-dragSX; lbY=e.clientY-dragSY; applyLb(); });
  window.addEventListener('mouseup', function(){ dragging=false; lb.classList.remove('kaya-grabbing'); });
  lb.addEventListener('dblclick', function(){ lbScale=1; lbX=0; lbY=0; applyLb(); });
  window.addEventListener('keydown', function(e){ if(e.key==='Escape' && lb.classList.contains('kaya-show')) closeLb(); });
  zoomBtn.addEventListener('click', function(e){ e.preventDefault(); e.stopPropagation(); if(zoomTarget) openLb(zoomTarget); });
  // Annotating while zoomed has to resolve back to the ARTIFACT, not the clone -
  // a selector generated against the clone would never match anything real.
  // Walk the child-index path up the clone, then replay it down the original.
  function mapCloneToSource(node){
    const stage=lb.querySelector('[data-lb-stage]');
    const cloneRoot=stage && stage.firstElementChild;
    if(!cloneRoot || !lbSource || !cloneRoot.contains(node)) return null;
    const path=[]; let cur=node;
    while(cur && cur!==cloneRoot){
      const parent=cur.parentElement; if(!parent) return null;
      path.unshift(Array.prototype.indexOf.call(parent.children, cur));
      cur=parent;
    }
    let out=lbSource;
    for(let i=0;i<path.length;i++){
      out = out && out.children ? out.children[path[i]] : null;
      if(!out) return null;
    }
    return out;
  }
  lb.addEventListener('click', function(e){
    if(!state.annotate) return;
    if(e.target===lb || e.target.hasAttribute('data-lb-close')) return;
    const src=mapCloneToSource(isSvg(e.target)?svgTarget(e.target):e.target);
    if(!src) return;
    e.preventDefault(); e.stopPropagation();
    closeLb();
    const r=src.getBoundingClientRect();
    placeHl(r, true);
    openPop(Math.min(r.left+20, window.innerWidth-340), Math.min(r.top+20, window.innerHeight-220),
            refFor(src), { selector:selectorFor(src), anchorText:anchorTextOf(src) });
  }, true);

  // Mounted here, after their declarations - appending earlier hits the TDZ.
  root.appendChild(lb); root.appendChild(zoomBtn);

  // Whether Annotate starts on. The reviewer's own last choice for this review
  // wins; otherwise the artifact decides with <html data-kaya-annotate="on">
  // (a layout to mark up) or "off" (a page of choices to click). Default off.
  (function initialAnnotate(){
    let saved=null;
    try{ saved=sessionStorage.getItem(MODE_KEY); }catch(_e){}
    const declared=(html.getAttribute('data-kaya-annotate')||'').toLowerCase();
    const on = saved==='on' ? true : saved==='off' ? false : declared==='on';
    if(on) setAnnotate(true, false);
  })();

  document.addEventListener('mouseover', function(e){
    if(lb.classList.contains('kaya-show')) return;
    if(isOurs(e.target)) return;
    const el=e.target && e.target.closest ? e.target.closest(ZOOM_SEL) : null;
    if(el) showZoomBtn(el); else if(e.target!==zoomBtn) hideZoomBtn();
  }, true);

  window.kaya = {
    // Exposed so artifact authors (and tests) can resolve the same selector Kaya
    // would record for an element - including inside SVG, where tag case and
    // classList handling differ from HTML.
    selectorFor: function(el){ return selectorFor(el); },
    svgTarget: function(el){ return svgTarget(el); },
    queuePrompt: function(prompt, opts){ opts=opts||{}; addQueued({ ref:null, note:prompt, display: opts.text || prompt, agentText: prompt, selector: opts.selector||null, selectedText: opts.selectedText||null }); },
    sendQueuedPrompts: function(){ send(false); }
  };

  logEl.innerHTML='<div class="kaya-empty">No messages yet.<br>Flip on <b>Annotate</b>, click a box or select some text, add a note, then <b>Send to Agent</b>.</div>';
  async function refresh(){
    let d=null;
    try{
      const r=await fetch(base+'/state?client='+clientId+'&staged='+state.queued.length);
      if(r.ok) d=await r.json();
      else state.offline='The review server refused this page ('+(await serverReason(r))+').';
    }catch(_e){ state.offline='Cannot reach the review server.'; }
    if(!d){ renderConnectionNotice(); return; }
    state.offline='';
    try{
      state.history=d.history||[];
      renderHistory(state.history, d.presence); markAsks();
      renderPresence(d.presence);
      state.ended=Boolean(d.ended); applyEnded(); renderConnectionNotice();
      state.elsewhere = d.stagedElsewhere||0;
      renderOtherTabs(d);
      state.agentReplies = state.history.filter(function(m){ return m.role==='agent'; }).length;
      if(state.seenReplies==null || !convo.classList.contains('kaya-collapsed')) markRepliesSeen();
      state.unseenReplies = Math.max(0, state.agentReplies-state.seenReplies);
      syncConvoBtn();
      // The agent rewrote the artifact on disk -> reload so the body reflects it
      // (the conversation persists on the server). While the reviewer has anything
      // unsent it waits, and the first check-in that finds it safe reloads.
      if(d.fileMtime){
        if(state.fileMtime==null){ state.fileMtime=d.fileMtime; validateAnchors(); }
        else if(d.fileMtime!==state.fileMtime){
          state.fileMtime=d.fileMtime;
          state.needsReload=true;
        }
      }
      if(state.needsReload && safeToReload()) location.reload();
    } catch(_e){}
  }
  refresh(); window.setInterval(refresh, 1200);
})();
`;

// `sessionKey` scopes the client's staged-annotation drawer to the reviewed file.
// Pass the file path (or any stable per-review id); it is hashed to keep the
// user's directory layout out of the served HTML.
function stageKeyFor(sessionKey) {
  const s = String(sessionKey || 'default');
  let h = 0;
  for (let i = 0; i < s.length; i++) { h = (Math.imul(31, h) + s.charCodeAt(i)) | 0; }
  return (h >>> 0).toString(36);
}

// `base` is where this review's API lives: /__kaya for a single-file server, or
// /s/<key>/__kaya when one shared server hosts many reviews on one port.
export function overlayMarkup(sessionKey, base = KAYA_PREFIX) {
  const script = OVERLAY_SCRIPT.replaceAll('__KAYA_SESSION_KEY__', stageKeyFor(sessionKey)).replace('__KAYA_BASE__', base);
  return `<style id="kaya-overlay-style">${OVERLAY_STYLE}</style><script id="kaya-overlay-script">${script}</script>`;
}

// Where a browser would see the end tag </name>: the first one outside comments,
// <template> content and raw-text elements (script, style, textarea, title...).
// A plain regex took the first "</body>" anywhere, so an artifact script that
// only mentioned it, say in a template string, got Kaya's overlay pasted into
// its source: the artifact's script broke and the overlay never loaded.
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript']);
// Index just past the ">" that closes a start tag; a quoted value may hold ">".
function tagEnd(html, from) {
  let quote = '', afterEq = false;
  for (let i = from; i < html.length; i++) {
    const c = html[i];
    if (quote) { if (c === quote) quote = ''; continue; }
    if (c === '>') return i + 1;
    if (afterEq && (c === '"' || c === "'")) { quote = c; afterEq = false; continue; }
    if (c === '=') afterEq = true; else if (!/\s/.test(c)) afterEq = false;
  }
  return -1;
}
export function endTagIndex(html, name) { return tagIndex(html, name, false); }

// Where a browser would see the start tag <name>, by the same rules. Inside
// <svg> and <math> a <title> names the drawing, not the page, so those are
// skipped too: a tab whose only <title> was in a comment or an inline diagram
// showed the bare address, since Kaya believed the page had named itself.
export function startTagIndex(html, name) { return tagIndex(html, name, true); }

const FOREIGN = new Set(['svg', 'math']);
function tagIndex(html, name, opening) {
  const tags = /<!--|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/g;
  let template = 0, foreign = 0; let m;
  while ((m = tags.exec(html))) {
    if (m[0] === '<!--') {
      const empty = /^<!---?>/.exec(html.slice(m.index, m.index + 6));   // <!--> and <!---> close at once
      if (empty) { tags.lastIndex = m.index + empty[0].length; continue; }
      const close = /--!?>/g;
      close.lastIndex = m.index + 4;
      if (!close.exec(html)) return -1;
      tags.lastIndex = close.lastIndex;
      continue;
    }
    const tag = m[2].toLowerCase();
    if (m[1]) {
      if (tag === 'template' && template) template--;
      else if (opening && FOREIGN.has(tag) && foreign) foreign--;
      else if (!opening && tag === name && !template) return m.index;
      continue;
    }
    if (opening && tag === name && !template && !foreign) return m.index;
    const end = tagEnd(html, tags.lastIndex);
    if (end === -1) return -1;
    tags.lastIndex = end;
    if (tag === 'template') template++;
    else if (opening && FOREIGN.has(tag)) { if (html[end - 2] !== '/') foreign++; }
    else if (RAW_TEXT.has(tag)) {
      const close = new RegExp(`</${tag}(?=[\\s/>])`, 'ig');
      close.lastIndex = tags.lastIndex;
      if (!close.exec(html)) return -1;
      tags.lastIndex = close.lastIndex;
    }
  }
  return -1;
}

// Put markup just before the real </body>, or at the end when there is none.
export function insertBeforeBodyEnd(html, markup) {
  const at = endTagIndex(html, 'body');
  return at === -1 ? `${html}\n${markup}` : html.slice(0, at) + markup + html.slice(at);
}

export function injectOverlay(html, sessionKey, base) {
  return insertBeforeBodyEnd(html, overlayMarkup(sessionKey, base));
}

// Default the review canvas to dark. Injected early (top of <head>) so an
// artifact that declares its own theme still wins. In the browser,
// chooseBaseTheme removes it from a page that paints its own html or body
// background, so only pages that leave both unset keep this dark default.
export function injectBaseTheme(html) {
  const style = '<style id="kaya-base">html{background:#0b0b0b;color-scheme:dark}body{background-color:#0f0f0f;color:#e8e8e8}</style>';
  return insertAfterStartTag(html, 'head', style) ?? insertAfterStartTag(html, 'html', style) ?? `${style}${html}`;
}

// Put markup just after the real start tag <name>, or null when there is none.
// A regex took the first "<head" anywhere, so a comment mentioning <head> got
// Kaya's markup and hid it.
function insertAfterStartTag(html, name, markup) {
  const at = startTagIndex(html, name);
  const end = at === -1 ? -1 : tagEnd(html, at + name.length + 1);
  return end === -1 ? null : html.slice(0, end) + markup + html.slice(end);
}

// Give the browser tab a meaningful name (the file being reviewed) so multiple
// open sessions are easy to tell apart, instead of "127.0.0.1". Only fills in a
// title when the artifact does not already declare its own.
export function injectTitle(html, name) {
  if (startTagIndex(html, 'title') !== -1) return html;
  const tag = `<title>${String(name || 'Kaya review').replace(/[<>&]/g, '')}</title>`;
  return insertAfterStartTag(html, 'head', tag) ?? insertAfterStartTag(html, 'html', `<head>${tag}</head>`) ?? `<head>${tag}</head>${html}`;
}
