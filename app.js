/* ============================================================
   The Wanderer Outdoors — Single-Page App (SPA)
   - Modular full-page internal views (/treks, /winter-camps, etc.)
   - Dedicated Trip Detail pages (/treks/:slug or /trip/:id)
   - Visitor mode by default on every fresh visit & refresh
   - Private Control Room is served only from /admin/
   - Universal Book Now across all bookable categories
   - WhatsApp message generation & Supabase booking recording
   - Unique Booking IDs & Branded printable receipts
   - Real Google Reviews integration / verified link support
   - Blog reader & searchable FAQ accordions
   - In-place editable content in Admin mode
   - Persists via Supabase + localStorage
   ============================================================ */

(() => {
  'use strict';

  const STORAGE_KEY = 'wandererOutdoors.v2';
  const DEFAULT_STATE = window.WO_DEFAULTS;

  // --------------------------------------------------------------
  // State Initialization & Migration
  // --------------------------------------------------------------
  let state = loadState();
  let serverMode = false;
  let adminKey = null;          // signed-in editor email
  let activeView = 'home';      // current active view
  let currentTrip = null;       // trip for detail view
  let currentArticle = null;    // article for blog view
  let lastBookingRecord = null; // last submitted booking for receipt

  function deepClone(o){ return JSON.parse(JSON.stringify(o || {})); }

  function mergeWithDefaults(remote){
    const d = deepClone(DEFAULT_STATE);
    if(!remote || typeof remote !== 'object') return d;

    ['site', 'seo', 'brand', 'hero', 'contact', 'booking', 'footer', 'googleReviews', 'customTrip', 'buttonLinks'].forEach(k => {
      if(remote[k] && typeof remote[k] === 'object') Object.assign(d[k], remote[k]);
    });

    if(remote.views && Array.isArray(remote.views) && remote.views.length) {
      d.views = remote.views;
    }

    if(remote.theme && typeof remote.theme === 'object'){
      Object.assign(d.theme, remote.theme);
      if(remote.theme.heading) Object.assign(d.theme.heading, remote.theme.heading);
      if(remote.theme.body)    Object.assign(d.theme.body, remote.theme.body);
      if(remote.theme.sections) d.theme.sections = remote.theme.sections;
    }

    if(remote.highlights && typeof remote.highlights === 'object') {
      Object.assign(d.highlights, remote.highlights);
    }

    if(Array.isArray(remote.sections) && remote.sections.length){
      d.sections = remote.sections.map(sec => {
        const defSec = (DEFAULT_STATE.sections || []).find(s => s.key === sec.key || s.id === sec.id);
        if(sec.subsections === undefined && defSec && Array.isArray(defSec.subsections)){
          sec.subsections = deepClone(defSec.subsections);
        } else if(!Array.isArray(sec.subsections)){
          sec.subsections = [];
        }

        // NOTE: Default items are NOT auto-inserted here – doing so would undo user deletions.
        // Strip lingering built-in default IDs that the editor has permanently deleted:
        const PURGED_DEFAULT_IDS = new Set([
          'w_kedarkantha','w_brahmatal','w_deoriatal','w_kuari',
          'w_kids_manali','w_wildlife_ranthambore','w_intl_vietnam'
        ]);
        sec.items = (sec.items || [])
          .filter(it => !PURGED_DEFAULT_IDS.has(it.id))
          .map(it => window.WO_normalizeItem ? window.WO_normalizeItem(it) : it);
        return sec;
      });
    }

    if(Array.isArray(remote.extraSections)){
      d.extraSections = remote.extraSections.map(sec => {
        sec.items = (sec.items || []).map(it => window.WO_normalizeItem ? window.WO_normalizeItem(it) : it);
        return sec;
      });
    }

    if(Array.isArray(remote.blogs) && remote.blogs.length) d.blogs = remote.blogs;
    if(Array.isArray(remote.faqs) && remote.faqs.length)   d.faqs = remote.faqs;
    if(Array.isArray(remote.reviews) && remote.reviews.length) d.reviews = remote.reviews;
    if(remote.positions) d.positions = remote.positions;

    return d;
  }

  function loadState(){
    try{
      const raw = localStorage.getItem(STORAGE_KEY);
      if(!raw) return deepClone(DEFAULT_STATE);
      return mergeWithDefaults(JSON.parse(raw));
    }catch(e){
      console.warn('[App] Could not load saved state, using defaults.', e);
      return deepClone(DEFAULT_STATE);
    }
  }

  function saveState(){
    try{
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    }catch(e){
      console.error('[App] Could not save to localStorage:', e);
    }
    if(serverMode && adminKey){
      setSyncStatus('saving');
      pushContent();
    }
  }

  async function fetchContent(){
    try{
      if(window.Backend && Backend.previewOnly){const draft=localStorage.getItem("wo.preview.content.v2");if(draft)return JSON.parse(draft);}
      if(!window.Backend || !Backend.configured()) return null;
      return await Backend.loadContent();
    }catch(e){
      return null;
    }
  }

  let pushTimer = null;
  function pushContent(){
    if(!serverMode) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(async () => {
      if(!adminKey){ setSyncStatus('error'); return; }
      setSyncStatus('saving');
      const res = await Backend.saveContent(state);
      if(res && res.ok){
        setSyncStatus('saved');
      }else if(res && res.auth){
        setSyncStatus('error');
        promptPasscode(() => pushContent());
      }else{
        setSyncStatus('error');
      }
    }, 400);
  }

  function setSyncStatus(kind){
    const el = $('#syncStatus');
    if(!el) return;
    if(!serverMode){
      el.textContent = 'Offline copy';
      el.style.color = '#fbbf24';
      return;
    }
    if(kind === 'saving'){ el.textContent = 'Saving…'; el.style.color = '#fbbf24'; }
    else if(kind === 'saved'){ el.textContent = 'Saved to site ✓'; el.style.color = '#22c55e'; }
    else if(kind === 'error'){ el.textContent = 'Save failed'; el.style.color = '#f87171'; }
    else { el.textContent = ''; }
  }

  // --------------------------------------------------------------
  // DOM Helpers
  // --------------------------------------------------------------
  function $(sel, root=document){ return root.querySelector(sel); }
  function $$(sel, root=document){ return Array.from(root.querySelectorAll(sel)); }
  function escapeHtml(str){ return String(str||'').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
  function h(p){ return (p||'id') + '_' + Math.random().toString(36).slice(2, 9); }

  // Cryptographically secure booking reference (no Math.random for the ref).
  // 12 random bytes => 96 bits of entropy; collisions are infeasible.
  function generateBookingRef(){
    try {
      const yr = new Date().getFullYear();
      const arr = new Uint8Array(12);
      (window.crypto || window.msCrypto).getRandomValues(arr);
      let s = '';
      for (let i = 0; i < arr.length; i++) s += arr[i].toString(16).padStart(2, '0');
      return 'WO-' + yr + '-' + s.toUpperCase();
    } catch(e){
      // Fallback only if crypto is unavailable (exceedingly rare).
      return 'WO-' + new Date().getFullYear() + '-' + h('r').toUpperCase();
    }
  }

  // Cryptographically secure, unguessable receipt token (24 bytes => 192 bits).
  function generateReceiptToken(){
    try {
      const arr = new Uint8Array(24);
      (window.crypto || window.msCrypto).getRandomValues(arr);
      let s = '';
      for (let i = 0; i < arr.length; i++) s += arr[i].toString(16).padStart(2, '0');
      return s;
    } catch(e){
      return h('tk') + h('tk') + h('tk');
    }
  }

  // True if a string looks like an unguessable receipt token (long hex).
  function looksLikeToken(s){
    return typeof s === 'string' && /^[0-9a-f]{32,}$/i.test(s);
  }

  // --------------------------------------------------------------
  // Section & Item Lookups
  // --------------------------------------------------------------
  function allSections(){
    return [].concat(state.sections || [], state.extraSections || []).filter(s=>s && s.hidden!==true);
  }

  function findSection(keyOrId){
    if(!keyOrId) return null;
    return allSections().find(s => s.key === keyOrId || s.id === keyOrId);
  }

  function bookTypeFor(sec){
    if(!sec) return 'Trek';
    if(sec.bookType) return sec.bookType;
    const map = {
      treks:'Trek', winter:'Winter Camp', summer:'Summer Camp',
      tours:'Tour', outings:'Outing', corporate:'Corporate Event'
    };
    if(map[sec.key]) return map[sec.key];
    const k = (sec.kicker || sec.title || '').toLowerCase();
    if(k.includes('trek')) return 'Trek';
    if(k.includes('winter')) return 'Winter Camp';
    if(k.includes('summer')) return 'Summer Camp';
    if(k.includes('tour')) return 'Tour';
    if(k.includes('outing')) return 'Outing';
    if(k.includes('corp')) return 'Corporate Event';
    return sec.kicker || 'Adventure';
  }

  function findTrip(identifier, preferredSectionKey){
    if(!identifier) return null;
    const sections = allSections();
    // 1. If preferredSectionKey is passed (e.g. 'winter' in #/winter/:slug), search that section first
    if(preferredSectionKey){
      const sec = sections.find(s => s.key === preferredSectionKey || s.id === preferredSectionKey);
      if(sec && Array.isArray(sec.items)){
        for(const item of sec.items){
          if(item.id === identifier || item.slug === identifier) return { item, sec };
        }
        const targetSlug = window.WO_slugify ? window.WO_slugify(identifier) : identifier.toLowerCase();
        for(const item of sec.items){
          const s = item.slug || (window.WO_slugify ? window.WO_slugify(item.name) : '');
          if(s === targetSlug) return { item, sec };
        }
      }
    }
    // 2. Search all sections by exact ID or exact slug
    for(const sec of sections){
      for(const item of (sec.items || [])){
        if(item.id === identifier || item.slug === identifier) {
          return { item, sec };
        }
      }
    }
    // 3. Search all sections by fuzzy slugified name
    const targetSlug = window.WO_slugify ? window.WO_slugify(identifier) : identifier.toLowerCase();
    for(const sec of sections){
      for(const item of (sec.items || [])){
        const s = item.slug || (window.WO_slugify ? window.WO_slugify(item.name) : '');
        if(s === targetSlug) return { item, sec };
      }
    }
    return null;
  }

  // --------------------------------------------------------------
  // Router (Client-side SPA with History API + Hash fallback)
  // --------------------------------------------------------------
  function parseRoute(){
    let hash = window.location.hash.slice(1);
    if(hash.startsWith('/')) hash = hash.slice(1);
    let path = hash;
    if(!path){
      // Check pathname if served with clean URL rewrite
      const p = window.location.pathname.replace(/^\/|\/$/g, '');
      if(p && !p.includes('.')) path = p;
    }
    return (path || '').split('?')[0];
  }

  function navigate(route, replace=false){
    const clean = String(route || '').replace(/^\/+/, '');
    const url = clean ? ('#/' + clean) : '#/';
    if(replace){
      history.replaceState({ route: clean }, '', url);
    }else{
      history.pushState({ route: clean }, '', url);
    }
    handleRoute();
  }
  window.navigate = navigate;

  function handleRoute(){
    const raw = parseRoute();
    const parts = raw.split('/').filter(Boolean);
    const viewName = parts[0] || 'home';

    window.scrollTo({ top: 0, behavior: 'instant' });

    if(viewName==='gallery'||viewName==='highlights'){
      history.replaceState({route:'home'},'', '/#/home');
      activeView='home';renderActiveView();updateNavState('home');
      requestAnimationFrame(()=>{const button=document.querySelector('.wo-highlights-more');if(button&&button.getAttribute('aria-expanded')==='false')button.click();document.getElementById('highlights')?.scrollIntoView({behavior:'instant'});});
      return;
    }
    // Blog article routes must be resolved before the generic section router.
    // Without this branch, /blog/:slug falls back to the blog listing, so cards
    // appear clickable but never open their full article.
    if(parts[0] === 'blog' && parts.length >= 2){
      let articleKey = '';
      try { articleKey = decodeURIComponent(parts.slice(1).join('/')); }
      catch(e) { articleKey = parts.slice(1).join('/'); }
      const slugifyArticle = value => window.WO_slugify ? window.WO_slugify(value) : String(value || '').toLowerCase().trim().replace(/[^\w\s-]/g, '').replace(/[\s_-]+/g, '-');
      currentArticle = (state.blogs || []).find(b => b.published !== false && (
        String(b.slug || '') === articleKey || String(b.id || '') === articleKey || slugifyArticle(b.title) === articleKey
      )) || null;
      activeView = 'blog-article';
      renderActiveView();
      updateNavState('blog');
      return;
    }

    // Handle Trip Detail routes: e.g. /treks/:slug or /trip/:id
    if(parts.length >= 2){
      const tripMatch = findTrip(parts[1], parts[0]);
      if(tripMatch){
        currentTrip = tripMatch;
        activeView = 'trip-detail';
        renderActiveView();
        updateNavState(parts[0]);
        return;
      }
      // Receipt lookup route: /receipt/:token  (SECURE, unguessable token)
      // We deliberately do NOT expose the full bookings table to anonymous
      // visitors. The public link carries only an unguessable receipt_token,
      // resolved via Backend.getBookingByToken() (a SECURITY DEFINER function).
      // Legacy /receipt/:ref (no token) links cannot be resolved publicly and
      // show a friendly "contact us" notice instead.
      if(parts[0] === 'receipt' || parts[0] === 'receipts'){
        const tokenOrRef = parts[1];
        renderPublicReceipt(tokenOrRef);
        return;
      }
    }

    // Direct trip lookup if someone went to /trip-slug
    const directTrip = findTrip(viewName);
    if(directTrip && viewName !== 'treks' && viewName !== 'tours' && viewName !== 'winter-camps' && viewName !== 'summer-camps' && viewName !== 'outings' && viewName !== 'corporate'){
      currentTrip = directTrip;
      activeView = 'trip-detail';
      renderActiveView();
      updateNavState(directTrip.sec.key);
      return;
    }

    // Map route alias to view ID
    const routeMap = {
      '': 'home',
      'home': 'home',
      'treks': 'treks',
      'winter': 'winter',
      'winter-camps': 'winter',
      'summer': 'summer',
      'summer-camps': 'summer',
      'tours': 'tours',
      'outings': 'outings',
      'corporate': 'corporate',
      'corporate-retreats': 'corporate',
      'gallery': 'gallery',
      'highlights': 'gallery',
      'reviews': 'reviews',
      'testimonials': 'reviews',
      'blog': 'blog',
      'faq': 'faq',
      'faqs': 'faq',
      'contact': 'contact',
      'booking': 'booking'
    };

    activeView = routeMap[viewName] || 'home';
    renderActiveView();
    updateNavState(activeView);
  }

  function updateNavState(current){
    $$('.primary-nav a').forEach(a => {
      const href = a.getAttribute('href') || '';
      const navKey = a.dataset.nav;
      const isMatch = navKey === current || href.replace(/^#?\//,'') === current;
      a.classList.toggle('active-link', !!isMatch && current !== 'home');
    });
  }

  // --------------------------------------------------------------
  // Navigation Bar Rendering
  // --------------------------------------------------------------
  function renderNav(){
    const nav = $('#primaryNav');
    if(!nav) return;
    nav.innerHTML = '';

    const views = (state.views || DEFAULT_STATE.views).filter(v => v.enabled !== false && v.inNav !== false && !['gallery','highlights'].includes(v.id) && !/^\/?(gallery|highlights)\/?$/.test(v.path||''));
    views.forEach(v => {
      const a = document.createElement('a');
      a.href = '#' + (v.path ? (v.path.startsWith('/') ? v.path : '/' + v.path) : '/' + v.id);
      a.textContent = v.title || v.id;
      a.dataset.nav = v.id;
      if(v.id === 'booking') a.className = 'nav-book';
      a.addEventListener('click', (e) => {
        e.preventDefault();
        navigate(v.path || v.id);
        $('.primary-nav').classList.remove('open');
      });
      nav.appendChild(a);
    });
  }

  // --------------------------------------------------------------
  // Views Rendering Engine
  // --------------------------------------------------------------
  let revealObserver = null;
  function enhanceViewMotion(root){
    if(revealObserver) revealObserver.disconnect();
    if(!window.IntersectionObserver || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    // Reveal content as it arrives in the visible viewport, not before it appears.
    const elements = root.querySelectorAll('.wo-film-intro .kicker, .wo-film-intro h2, .wo-film-intro > p, #featured-adventures > div:first-child .kicker, #featured-adventures > div:first-child h2, #featured-adventures > div:first-child a, .wo-highlights, .wo-highlights > .wrap > .kicker, .wo-highlights > .wrap > h2, .wo-highlights > .wrap > p, .wo-highlights .wo-arc, .wo-highlights .wo-arc-controls, .wo-highlights .wo-highlights-more, .wo-home-finale, .category-header > *, .trip-hero-content > *, .trip-block, .trip-card, .blog-card, .review-card, .custom-trip-cta, .booking-head, .view-gallery h1, .view-reviews h1, .view-blog h1, .view-contact h1, .view-faq h1');
    revealObserver = new IntersectionObserver(entries => {
      entries.forEach(entry => {
        if(!entry.isIntersecting) return;
        const el = entry.target;
        revealObserver.unobserve(el);
        if(!el.classList.contains('wo-motion-ready')) return;
        el.classList.remove('wo-motion-ready');el.classList.add('wo-enter');
        const finish=event=>{if(event.target!==el)return;el.classList.remove('wo-enter');el.removeEventListener('animationend',finish);};
        el.addEventListener('animationend',finish);
      });
    }, {threshold:0.025,rootMargin:'0px 0px -14% 0px'});
    elements.forEach((el,i) => {
      const delay=el.matches('.wo-highlights,.wo-highlights .kicker,.wo-film-intro .kicker,#featured-adventures .kicker')?0:
        el.matches('.wo-highlights h2,.wo-film-intro h2,#featured-adventures h2')?190:
        el.matches('.wo-highlights > .wrap > p,.wo-film-intro > p')?360:
        el.matches('.wo-highlights .wo-arc')?170:Math.min((i%3)*90,180);
      el.style.setProperty('--wo-delay',delay+'ms');
      el.style.setProperty('--wo-x','0px');
      const isTrip=el.matches('.trip-card'),isHighlights=el.matches('.wo-highlights');
      if(isTrip||isHighlights){
        el.classList.add('wo-sweep');
        el.style.setProperty('--wo-sweep-x',isHighlights?'100%':((Array.from(el.parentElement.children).indexOf(el)%2===0)?'-105%':'105%'));
      }else if(el.matches('.wo-home-finale'))el.classList.add('wo-finale-motion');
      else if(el.matches('.wo-highlights .wo-arc'))el.classList.add('wo-carousel-motion');
      else if(el.matches('h1,h2,h3,.kicker,p'))el.classList.add('wo-text-motion');
      // No hidden containers: ready items are still legible if scrolling rapidly.
      if(el.getBoundingClientRect().top>innerHeight*.80){el.classList.add('wo-motion-ready');revealObserver.observe(el);}
    });
  }
  function showBrandIntro(){
    if(parseRoute() && parseRoute() !== 'home') return;
    if(window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    try{
      if(sessionStorage.getItem('wo-intro-seen')) return;
      sessionStorage.setItem('wo-intro-seen','1');
    }catch(e){ return; }
    const intro = document.createElement('div');
    intro.className = 'wo-intro';
    intro.setAttribute('aria-hidden','true');
    intro.innerHTML = '<div class="wo-intro-inner"><img src="/assets/logo.png" alt=""><span>Live. Travel. Explore.</span></div>';
    document.body.appendChild(intro);
    document.body.classList.add("wo-intro-playing");
    setTimeout(() => {intro.remove();document.body.classList.remove("wo-intro-playing");}, 1200);
  }

  function renderActiveView(){
    const container = $('#appMain');
    if(!container) return;
    viewCleanups.splice(0).forEach(fn=>fn());
    container.innerHTML = '';

    const wrap = document.createElement('div');
    wrap.className = 'spa-view active';

    switch(activeView){
      case 'home':
        wrap.appendChild(buildHomeView());
        break;
      case 'treks':
      case 'winter':
      case 'summer':
      case 'tours':
      case 'outings':
      case 'corporate':
        wrap.appendChild(buildCategoryView(activeView));
        break;
      case 'trip-detail':
        wrap.appendChild(buildTripDetailView(currentTrip));
        break;
      case 'gallery':
        wrap.appendChild(buildGalleryView());
        break;
      case 'reviews':
        wrap.appendChild(buildReviewsView());
        break;
      case 'blog':
        wrap.appendChild(buildBlogListView());
        break;
      case 'blog-article':
        wrap.appendChild(buildBlogArticleView(currentArticle));
        break;
      case 'faq':
        wrap.appendChild(buildFaqView());
        break;
      case 'contact':
        wrap.appendChild(buildContactView());
        break;
      case 'booking':
        wrap.appendChild(buildDedicatedBookingView());
        break;
      default:
        // Check if it's an extra section
        const extraSec = allSections().find(s => s.key === activeView || s.id === activeView);
        if(extraSec){
          wrap.appendChild(buildCategoryView(extraSec.key || extraSec.id));
        }else{
          wrap.appendChild(buildHomeView());
        }
    }

    container.appendChild(wrap);
    enhanceViewMotion(wrap);

    // Wire editable content if admin mode is on
    if(document.body.classList.contains('admin-mode')){
      $$('[data-edit]', container).forEach(el => makeEditable(el));
    }
  }

  // --------------------------------------------------------------
  // 1. Home View
  // --------------------------------------------------------------
  function renderTripDocuments(item,parent){
    const docs=(item.documents||[]).filter(d=>d && (d.type==='text'?d.text.trim():/^https:\/\//i.test(d.url) || (Backend.previewOnly && /^data:(application\/pdf|image\/(?:jpeg|png|webp|gif|avif));base64,/i.test(d.url))));
    if(!docs.length)return;
    const section=document.createElement('section');section.className='trip-block wo-documents';
    const title=document.createElement('h3');title.textContent='Trip details & brochures';section.appendChild(title);
    docs.forEach((d,i)=>{
      const article=document.createElement('article');article.className='wo-doc';
      const heading=document.createElement('h4');heading.textContent=d.title||('Trip information '+(i+1));article.appendChild(heading);
      if(d.type==='text'){const p=document.createElement('p');p.className='wo-long-text';p.textContent=d.text;article.appendChild(p);}
      else if(d.type==='image'){
        const img=document.createElement('img');img.src=d.url;img.alt=heading.textContent;img.loading='lazy';article.appendChild(img);
        const btn=document.createElement('button');btn.className='btn-ghost mini';btn.textContent='View full poster';btn.onclick=()=>openLightbox(d.url,[d.url]);article.appendChild(btn);
      }else{
        const link=document.createElement('a');link.className='btn-ghost';link.textContent='Open PDF brochure ↗';link.target='_blank';link.rel='noopener noreferrer';
        if(d.url.startsWith('data:')){link.href='#';link.onclick=(e)=>{e.preventDefault();const bytes=Uint8Array.from(atob(d.url.split(',')[1]),c=>c.charCodeAt(0));const url=URL.createObjectURL(new Blob([bytes],{type:'application/pdf'}));window.open(url,'_blank','noopener');setTimeout(()=>URL.revokeObjectURL(url),120000);};}
        else link.href=d.url;
        article.appendChild(link);
      }
      section.appendChild(article);
    });parent.appendChild(section);
  }

  // A scroll-directed short film. The visual panels are an illustrative story, not trip footage.
  let viewCleanups=[];
  // Catalogue-backed, private recommendation quiz (no booking or customer-data storage).
  function woTripAgeRule(item){
    const t=[item.name,item.subsection,item.desc].filter(Boolean).join(' ').toLowerCase();
    const range=t.match(/(?:ages?|aged|age\s*group)\s*[:(\s]*([0-9]{1,2})\s*(?:[-–—]|to)\s*([0-9]{1,2})\b|\b([0-9]{1,2})\s*[-–—]\s*([0-9]{1,2})\s*(?:years?\s*old|yrs?\b)/i);
    const minimum=t.match(/(?:ages?|aged|minimum age|age\s*group)\s*[:(\s]*([0-9]{1,2})\s*(?:\+|and above|or above|and up)|\b([0-9]{1,2})\s*\+\s*(?:years?|yrs?)\b/i);
    const child=/\b(kids?|children|youth|teenagers?|school students|junior)\b/.test(t)||/\b(\d+)\s*[-–]\s*(1[0-7])\s*(?:years? old|yrs?)/i.test(t);
    if(range)return {min:Number(range[1]||range[3]),max:Number(range[2]||range[4]),child,known:true};
    if(minimum)return {min:Number(minimum[1]||minimum[2]),max:null,child,known:true};
    return {min:null,max:null,child,known:false};
  }
  function woRankAdventures(catalogue,answers){
    const interests={trek:/trek|hike|summit|trail|mountain|fort|waterfall|rappell|climb/i,water:/waterfall|kayak|raft|lake|river|beach|water|swim/i,nature:/forest|wildlife|nature|safari|farm|bird|flower|jungle|star|camp/i,culture:/heritage|culture|village|temple|monastery|tour|city|history|local/i,camp:/camp|tent|bonfire|night|star|outdoor/i};
    const result=[];
    for(const {item,sec} of catalogue){
      const rule=woTripAgeRule(item),age=answers.age;
      if(!Number.isFinite(age)||age<1||age>100)continue;
      if(rule.known&&(age<rule.min||(rule.max!==null&&age>rule.max)))continue;
      if(age<18&&!rule.known)continue;
      if(age>=18&&rule.child)continue;
      const label=[item.name,item.subsection,sec.title,sec.key,item.desc,...(item.highlights||[])].join(' ');
      const chosen=interests[answers.interest];
      if(chosen&&!chosen.test(label))continue;
      let score=chosen?6:1, reasons=[chosen?'Matches your outdoor interests':'Explore a listed adventure'];
      const duration=String(item.days||'').toLowerCase(),days=Number(duration.match(/\d+/)?.[0]||0);
      if(answers.duration==='day'&&days===1){score+=4;reasons.push('Day trip');}
      if(answers.duration==='weekend'&&days>=2&&days<=3){score+=4;reasons.push('Short getaway');}
      if(answers.duration==='long'&&days>=4){score+=4;reasons.push('Multi-day experience');}
      if(answers.duration!=='any'&&days&&((answers.duration==='day'&&days!==1)||(answers.duration==='weekend'&&(days<2||days>3))||(answers.duration==='long'&&days<4)))score-=3;
      const strenuous=/summit|expedition|high altitude|challenging|strenuous|advanced|technical|rafting|rappelling/i.test(label);
      const relaxed=/family|heritage|farm|nature walk|safari|stargazing|lakeside|leisure|easy/i.test(label);
      if(answers.pace==='easy'&&strenuous)continue;
      if(answers.pace==='easy'&&relaxed){score+=3;reasons.push('Relaxed outdoor theme');}
      if(answers.pace==='active'&&/trek|hike|kayak|adventure|camp/i.test(label)){score+=3;reasons.push('Active outdoor theme');}
      if(answers.pace==='challenge'&&strenuous){score+=3;reasons.push('Adventure-focused theme');}
      if(rule.known){score+=2;reasons.push(rule.max===null?'Listed minimum age '+rule.min+'+':'Listed age '+rule.min+'–'+rule.max);}
      else reasons.push('Age eligibility not listed — confirm with the team');
      if(score>0)result.push({item,sec,score,reasons});
    }
    return result.sort((a,b)=>b.score-a.score).slice(0,4);
  }
  function woAdventurePicker(){
    const catalogue=allSections().flatMap(sec=>(sec.items||[]).filter(item=>item&&item.name&&item.hidden!==true&&item.visibility?.booking!==false).map(item=>({item,sec})));
    const modal=document.createElement('dialog');modal.className='wo-discovery-dialog';modal.setAttribute('aria-labelledby','wo-discovery-title');
    modal.innerHTML='<div class="wo-discovery-head"><div><span class="kicker">The Wanderer Outdoors</span><h2 id="wo-discovery-title">Find your adventure match.</h2></div><button type="button" class="wo-discovery-close" aria-label="Close recommendations">×</button></div><div class="wo-discovery-tabs" role="group" aria-label="Explore options"><button type="button" data-tab="quiz" aria-pressed="true">Trip finder</button><button type="button" data-tab="map" aria-pressed="false">Explore destinations</button></div><div class="wo-discovery-body"><div data-panel="quiz"><p>Tell us a little about your adventure mood. We will match you with listed trips, not make a booking.</p><form class="wo-quiz-form"><label>Age of the traveller<input name="age" type="number" inputmode="numeric" min="1" max="100" required placeholder="Enter age"></label><label>What gets you outdoors?<select name="interest"><option value="any">A bit of everything</option><option value="trek">Mountain trails & summits</option><option value="water">Lakes, waterfalls & water activities</option><option value="nature">Forests, wildlife & nature</option><option value="culture">Culture, local life & sightseeing</option><option value="camp">Camping & nights under the stars</option></select></label><label>What is your preferred pace?<select name="pace"><option value="easy">Relaxed and beginner-friendly</option><option value="active">Active, with a little challenge</option><option value="challenge">Adventure and a bigger challenge</option></select></label><label>How long can you get away?<select name="duration"><option value="any">Flexible</option><option value="day">One day</option><option value="weekend">2–3 days</option><option value="long">4 days or more</option></select></label><button type="submit" class="btn-primary wo-quiz-submit">Show my matches ↗</button></form><div class="wo-quiz-results" aria-live="polite"></div><p class="wo-quiz-note">Your answers stay in this window. Age, fitness, weather, availability and final eligibility must be confirmed with the trip team before booking.</p></div><div data-panel="map" hidden><p>Choose a destination from the published trip catalogue to explore its location.</p><div class="wo-map-places"></div><div class="wo-map-result"></div><p class="wo-quiz-note">The map is for orientation, not a route or meeting point. Maps load only when you choose a destination.</p></div></div>';
    const close=modal.querySelector('.wo-discovery-close'),form=modal.querySelector('form'),results=modal.querySelector('.wo-quiz-results');
    const tabs=[...modal.querySelectorAll('[data-tab]')];
    function tab(name){tabs.forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.tab===name)));modal.querySelectorAll('[data-panel]').forEach(p=>p.hidden=p.dataset.panel!==name);}
    tabs.forEach(b=>b.onclick=()=>tab(b.dataset.tab));
    close.onclick=()=>modal.close();modal.addEventListener('click',e=>{if(e.target===modal)modal.close();});
    function openTrip(item,sec){modal.close();if(item.buttonLinks?.details)openConfiguredDestination(item.buttonLinks.details);else navigate((sec.key||'treks')+'/'+(item.slug||window.WO_slugify?.(item.name)||item.id));}
    form.addEventListener('submit',e=>{
      e.preventDefault();const f=new FormData(form),age=Number(f.get('age')),matches=woRankAdventures(catalogue,{age,interest:f.get('interest'),pace:f.get('pace'),duration:f.get('duration')});
      results.replaceChildren();const heading=document.createElement('h3');heading.textContent=matches.length?'Your adventure matches':'No clear match for these answers';results.appendChild(heading);
      if(!matches.length){const p=document.createElement('p');p.textContent=age<18?'No listed trip has matching interests and a clearly stated eligible age. Please ask the Wanderer team about suitable options.':'Try changing your interests or pace, or explore the full catalogue.';results.appendChild(p);}
      matches.forEach(({item,sec,reasons})=>{const card=document.createElement('article');card.className='wo-match-card';const name=document.createElement('strong');name.textContent=item.name;const meta=document.createElement('p');meta.textContent=[item.days,item.dates,item.cost?'₹'+item.cost:null].filter(Boolean).join(' · ');const reason=document.createElement('small');reason.textContent=reasons.join(' · ');const button=document.createElement('button');button.type='button';button.className='btn-ghost';button.textContent='View trip details ↗';button.onclick=()=>openTrip(item,sec);card.append(name,meta,reason,button);results.appendChild(card);});
    });
    // Match only actual catalogue names to recognized destination names; never invent a venue or route.
    const places=[['Panchgani',/panchgani/i],['Koyna',/koyna/i],['Devkund Waterfall',/devkund/i],['Andharban',/andharban/i],['Rajmachi',/rajmachi/i],['Rajgad Fort',/rajgad/i],['Vasota Fort',/vasota/i],['Manali',/manali/i],['Hampta Pass',/hampta pass/i],['Spiti Valley',/spiti/i],['Meghalaya',/meghalaya/i],['Ladakh',/ladakh/i],['Kedarkantha',/kedarkantha/i],['Valley of Flowers',/valley of flowers/i],['Pune',/pune/i],['Vietnam',/vietnam/i]];
    const placesEl=modal.querySelector('.wo-map-places'),mapResult=modal.querySelector('.wo-map-result');
    places.forEach(([name,pattern])=>{const trips=catalogue.filter(({item})=>pattern.test(item.name));if(!trips.length)return;
      const button=document.createElement('button');button.type='button';button.className='btn-ghost';button.textContent=name;button.onclick=()=>{placesEl.querySelectorAll('button').forEach(b=>b.setAttribute('aria-pressed',String(b===button)));mapResult.replaceChildren();const map=document.createElement('iframe');map.title='Map of '+name;map.loading='lazy';map.referrerPolicy='no-referrer';map.src='https://maps.google.com/maps?q='+encodeURIComponent(name+(name==='Vietnam'?'':', India'))+'&output=embed';const link=document.createElement('a');link.href='https://www.google.com/maps/search/?api=1&query='+encodeURIComponent(name+(name==='Vietnam'?'':', India'));link.target='_blank';link.rel='noopener noreferrer';link.textContent='Open in Google Maps ↗';mapResult.append(map,link);trips.forEach(({item,sec})=>{const b=document.createElement('button');b.type='button';b.className='btn-ghost';b.textContent=item.name+' ↗';b.onclick=()=>openTrip(item,sec);mapResult.appendChild(b);});};placesEl.appendChild(button);
    });
    if(!placesEl.children.length)placesEl.textContent='No mapped destinations are listed yet.';
    document.body.appendChild(modal);modal.addEventListener('close',()=>modal.remove(),{once:true});viewCleanups.push(()=>{if(modal.open)modal.close();modal.remove();});modal.showModal();
    return modal;
  }

  function woSetupHeroParallax(hero){
    if(window.matchMedia('(prefers-reduced-motion: reduce)').matches||state.hero.imageFit==='contain'||state.hero.imageFit==='fill')return;
    hero.classList.add('wo-parallax-hero');let frame=0;
    const update=()=>{frame=0;if(!hero.isConnected)return;const r=hero.getBoundingClientRect();const max=Math.min(36,r.height*.045);hero.style.setProperty('--wo-parallax',Math.min(max,Math.max(0,-r.top*.09))+'px');};
    const scroll=()=>{if(!frame)frame=requestAnimationFrame(update);};window.addEventListener('scroll',scroll,{passive:true});window.addEventListener('resize',scroll);scroll();
    viewCleanups.push(()=>{cancelAnimationFrame(frame);window.removeEventListener('scroll',scroll);window.removeEventListener('resize',scroll);});
  }

  function buildAdventureStory(){
    const sec=document.createElement('section');
    sec.className='wo-film';sec.id='adventure-story';
    const chapters=[
      {name:'The everyday',title:'Another day. Another deadline.',line:'Same roads. Same rush. When did life become a countdown to Friday?',pos:'0% 0%'},
      {name:'The escape',title:'Switch off the noise.\nSwitch on the wonder.',line:'One road out of the city. A thousand reasons to look up.',pos:'100% 0%'},
      {name:'The discovery',title:'Out of breath.\nBack to life.',line:'A new trail, a little courage, strangers who start to feel like friends.',pos:'0% 100%'},
      {name:'Your match',title:'What kind of wanderer are you?',line:'A few answers. An adventure that fits you.',pos:'0% 100%',action:'quiz'},
      {name:'The feeling',title:'Where does your heart take you?',line:'Come back with muddy shoes, a lighter mind and stories you will tell for years.',pos:'100% 100%',action:'explore'}
    ];
    sec.innerHTML='<div class="wo-film-intro wrap"><div><p class="kicker">A story for the restless</p><h2>There is more to life than the everyday.</h2></div><p>Scroll through a little escape, or play the journey.</p></div><div class="wo-film-track"><div class="wo-film-stage"><div class="wo-film-visual" aria-hidden="true"></div><div class="wo-film-shade"></div><div class="wo-film-top"><span>THE WANDERER OUTDOORS</span><span class="wo-film-chapter"></span></div><div class="wo-film-copy"><h3></h3><p></p><button class="wo-film-cta" hidden>Find your adventure ↗</button></div><div class="wo-film-bottom"><div class="wo-film-dots" aria-label="Story chapters"></div><div class="wo-film-controls"><button type="button" aria-label="Previous scene">←</button><button type="button" class="wo-film-play">Play story ▶</button><button type="button" aria-label="Next scene">→</button></div></div><div class="wo-film-progress"><i></i></div></div></div><p class="wo-film-credit wrap">An illustrative, AI-created visual story · Inspired by the Sahyadri outdoors.</p>';
    const track=sec.querySelector('.wo-film-track'),stage=sec.querySelector('.wo-film-stage'),visual=sec.querySelector('.wo-film-visual'),copy=sec.querySelector('.wo-film-copy'),dots=sec.querySelector('.wo-film-dots'),play=sec.querySelector('.wo-film-play'),cta=sec.querySelector('.wo-film-cta');
    let index=-1,timer=0,raf=0,playing=false,manualUntil=0;
    const reduced=window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    chapters.forEach((chapter,i)=>{
      const layer=document.createElement('div');layer.className='wo-film-scene';layer.style.backgroundPosition=chapter.pos;visual.appendChild(layer);
      const dot=document.createElement('button');dot.type='button';dot.setAttribute('aria-label',chapter.name);dot.onclick=()=>{stop();jump(i);};dots.appendChild(dot);
    });
    function show(i){
      i=Math.max(0,Math.min(chapters.length-1,i));if(index===i)return;index=i;
      const chapter=chapters[i];visual.querySelectorAll('.wo-film-scene').forEach((layer,j)=>layer.classList.toggle('is-current',j===i));
      dots.querySelectorAll('button').forEach((b,j)=>b.setAttribute('aria-pressed',String(i===j)));
      sec.querySelector('.wo-film-chapter').textContent=String(i+1).padStart(2,'0')+' / '+String(chapters.length).padStart(2,'0')+' · '+chapter.name;
      copy.querySelector('h3').textContent=chapter.title;copy.querySelector('p').textContent=chapter.line;cta.hidden=!chapter.action;cta.textContent=chapter.action==='quiz'?'Find my trip match ↗':'Find your adventure ↗';
      copy.classList.remove('wo-film-in');void copy.offsetWidth;copy.classList.add('wo-film-in');
      sec.querySelector('.wo-film-progress i').style.width=((i+1)/chapters.length*100)+'%';
    }
    function jump(i){i=Math.max(0,Math.min(chapters.length-1,i));show(i);manualUntil=Date.now()+1800;if(!reduced&&!window.matchMedia('(max-width:720px)').matches){const top=track.getBoundingClientRect().top+window.scrollY,range=Math.max(0,track.offsetHeight-stage.offsetHeight);window.scrollTo({top:top-Number.parseFloat(getComputedStyle(stage).top||0)+range*(i+.12)/chapters.length,behavior:'smooth'});}}
    function stop(){clearInterval(timer);playing=false;play.textContent='Play story ▶';}
    function update(){
      raf=0;if(!track.isConnected||reduced||playing||Date.now()<manualUntil)return;
      const bounds=track.getBoundingClientRect(),sticky=Number.parseFloat(getComputedStyle(stage).top)||0,range=track.offsetHeight-stage.offsetHeight;
      if(window.matchMedia('(max-width:720px)').matches){
        // The film stays in normal mobile flow instead of reserving an empty scroll track.
        const start=innerHeight*.65,end=Math.max(76,innerHeight*.12);
        if(bounds.top<=start&&bounds.bottom>end){const p=Math.max(0,Math.min(.999,(start-bounds.top)/(start-end)));show(Math.floor(p*chapters.length));}
        return;
      }
      if(range>0&&bounds.top<=sticky&&bounds.bottom>0){const p=Math.max(0,Math.min(.999,(sticky-bounds.top)/range));show(Math.floor(p*chapters.length));stage.style.setProperty('--film-drift',((p*chapters.length)%1*6)+'%');}
    }
    const scroll=()=>{if(!raf)raf=requestAnimationFrame(update);};
    const interrupt=()=>{if(playing)stop();};
    window.addEventListener('scroll',scroll,{passive:true});window.addEventListener('resize',scroll);window.addEventListener('wheel',interrupt,{passive:true});window.addEventListener('touchstart',interrupt,{passive:true});
    sec.querySelector('[aria-label="Previous scene"]').onclick=()=>{stop();jump(index-1);};
    sec.querySelector('[aria-label="Next scene"]').onclick=()=>{stop();jump(index===chapters.length-1?0:index+1);};
    play.onclick=()=>{if(playing){stop();return;}playing=true;play.textContent='Pause ❚❚';jump(0);timer=setInterval(()=>{if(index===chapters.length-1){stop();return;}jump(index+1);},4600);};
    cta.onclick=()=>{stop();if(chapters[index]?.action==='quiz'){const picker=woAdventurePicker();manualUntil=Infinity;picker.addEventListener('close',()=>{manualUntil=Date.now()+1800;},{once:true});return;}const featured=document.getElementById('featured-adventures');if(featured)featured.scrollIntoView({behavior:reduced?'instant':'smooth'});else navigate('treks');};
    viewCleanups.push(()=>{stop();cancelAnimationFrame(raf);window.removeEventListener('scroll',scroll);window.removeEventListener('resize',scroll);window.removeEventListener('wheel',interrupt);window.removeEventListener('touchstart',interrupt);});
    show(0);return sec;
  }

  function buildHomeView(){
    const home = document.createElement('div');
    home.className = 'view-home';

    // Hero Section
    const heroSec = document.createElement('section');
    heroSec.className = 'hero';
    heroSec.id = 'top';
    heroSec.innerHTML = `
      <div class="hero-overlay"></div>
      <div class="wrap hero-inner">
        <h1 data-edit="hero.title">${escapeHtml(state.hero.title)}</h1>
        <p data-edit="hero.subtitle">${escapeHtml(state.hero.subtitle)}</p>
        <div class="hero-actions">
          <a id="heroCta" href="${escapeHtml(state.hero.ctaHref || '#/treks')}" class="cta" data-edit="hero.ctaText">${escapeHtml(state.hero.ctaText || 'Plan an Adventure')}</a>
          <button class="admin-only btn-ghost" id="editHeroCtaUrlBtn" style="margin-left:10px;">URL</button>
          <a class="wa-hero" id="heroWa" href="${escapeHtml((state.buttonLinks && state.buttonLinks.homeWhatsApp) || ('https://wa.me/' + (state.contact.whatsapp||'917387778296').replace(/\D/g,'')))}" target="_blank" rel="noopener">
            <svg viewBox="0 0 32 32" aria-hidden="true"><path d="M16.04 4C9.96 4 5.02 8.94 5.02 15.02c0 2.2.6 4.26 1.64 6.02L5 28l7.1-1.62a11 11 0 0 0 3.94.72h.01C22.12 27.1 27 22.15 27 16.08 27 9.98 22.1 4 16.04 4zm0 2.2c3.83 0 6.94 3.12 6.94 6.95 0 3.83-3.11 6.94-6.94 6.94-1.2 0-2.36-.3-3.37-.87l-.48-.27-4.03 1.03 1.08-3.93-.31-.5a6.9 6.9 0 0 1-1.06-3.7c0-3.83 3.11-6.65 7.17-6.65zM12.9 10.3c-.2 0-.5.07-.76.36-.27.28-1.02 1-.99 2.43.03 1.44 1.05 2.83 1.2 3.03.14.19 2.02 3.3 5.02 4.5 2.48.99 2.99.79 3.53.74.54-.05 1.75-.72 2-1.41.25-.69.25-1.28.18-1.4-.07-.13-.26-.2-.54-.35-.28-.14-1.65-.81-1.9-.9-.26-.09-.44-.14-.63.14-.19.28-.72.9-.89 1.08-.16.19-.33.21-.61.07-.28-.14-1.18-.44-2.25-1.39-.83-.74-1.39-1.66-1.55-1.94-.16-.28-.02-.43.12-.57.13-.13.28-.33.42-.5.14-.16.19-.28.28-.47.1-.19.05-.35-.02-.5-.07-.14-.62-1.55-.87-2.1-.22-.55-.45-.46-.62-.47l-.56-.01z"/></svg>
            <span>WhatsApp <strong>${escapeHtml((state.contact.whatsapp||'917387778296').replace(/\D/g,'').replace(/^91/,''))}</strong></span>
          </a>
        </div>
      </div>
      <button class="bg-replace admin-only" data-replace-bg="hero">Change hero background</button>
    `;
    applyHeroBg(heroSec);
    const heroCtaEl = heroSec.querySelector("#heroCta");
    if(heroCtaEl) heroCtaEl.addEventListener("click", function(e){ e.preventDefault(); openConfiguredDestination(state.hero.ctaHref || "#/treks"); });
    home.appendChild(heroSec);
    woSetupHeroParallax(heroSec);
    home.appendChild(buildAdventureStory());

    // Quick Category Discovery Pills
    const disc = document.createElement('div');
    disc.className = 'wrap';
    disc.style.cssText = 'padding:32px 24px 10px;';
    disc.innerHTML = `
      <div style="display:flex;gap:12px;overflow-x:auto;padding-bottom:12px;" class="cat-pill-row">
        <a href="#/treks" data-section-nav="treks" class="btn-ghost" style="flex:none;">⛰ Sahyadri & Himalayan Treks</a>
        <a href="#/winter-camps" data-section-nav="winter-camps" class="btn-ghost" style="flex:none;">❄ Winter Camps</a>
        <a href="#/summer-camps" data-section-nav="summer-camps" class="btn-ghost" style="flex:none;">🌸 Summer Camps</a>
        <a href="#/tours" data-section-nav="tours" class="btn-ghost" style="flex:none;">🚐 Plan a Custom Trip</a>
        <a href="#/outings" data-section-nav="outings" class="btn-ghost" style="flex:none;">🌿 Day Outings</a>
        <a href="#/corporate" data-section-nav="corporate" class="btn-ghost" style="flex:none;">🤝 Corporate Offsites</a>
      </div>
    `;
    $$('a', disc).forEach(a => a.addEventListener('click', (e) => {
      e.preventDefault();
      const key = a.dataset.sectionNav;
      const section = key ? findSection(key) : null;
      const destination = section && section.buttonLinks && section.buttonLinks.nav;
      openConfiguredDestination(destination || a.getAttribute('href'));
    }));
    home.appendChild(disc);

    // Featured Adventures Across Categories
    const featWrap = document.createElement('div');
    featWrap.className = 'wrap';
    featWrap.id = 'featured-adventures';
    featWrap.style.cssText = 'padding:40px 24px;';
    featWrap.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:flex-end;margin-bottom:28px;flex-wrap:wrap;gap:14px;">
        <div>
          <span class="kicker" style="font-size:12px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:var(--ember);display:block;margin-bottom:6px;">Featured Adventures</span>
          <h2 style="font-size:clamp(26px,3.5vw,36px);margin:0;letter-spacing:-.5px;">Upcoming summits &amp; trails.</h2>
        </div>
        <a href="${escapeHtml((state.buttonLinks && state.buttonLinks.featuredTrips) || '#/treks')}" class="btn-ghost" id="viewAllTreksBtn">${escapeHtml((state.buttonLinks && state.buttonLinks.featuredTripsLabel) || 'View all treks & camps ▸')}</a>
      </div>
    `;
    const viewAllBtn = featWrap.querySelector('#viewAllTreksBtn');
    if(viewAllBtn) viewAllBtn.addEventListener('click', (e) => { e.preventDefault(); openConfiguredDestination((state.buttonLinks && state.buttonLinks.featuredTrips) || '#/treks'); });

    const grid = document.createElement('div');
    grid.className = 'trips-grid';

    // Gather top 6 featured trips across sections
    const sampleTrips = [];
    allSections().forEach(sec => {
      const sectionIdentity = [sec.key, sec.id, sec.title, sec.kicker, sec.bookType].filter(Boolean).join(' ').toLowerCase();
      if(sec.key === 'tours' || sec.id === 'tours' || /\btour(s)?\b|circuit tour|curated circuit/.test(sectionIdentity)) return; // Custom trips are enquiry-led, never fixed tour cards.
      (sec.items || []).slice(0, 2).forEach(it => sampleTrips.push({ item: it, sec }));
    });
    sampleTrips.slice(0, 6).forEach(({ item, sec }) => {
      grid.appendChild(buildTripCardEl(item, sec));
    });
    featWrap.appendChild(grid);
    home.appendChild(featWrap);

    // Highlights Teaser Section
    home.appendChild(buildHighlightsSectionEl());

    // Quick Booking CTA Banner
    const ctaBanner = document.createElement('div');
    ctaBanner.className = 'wrap wo-home-finale';
    ctaBanner.style.cssText = 'padding:20px 24px 60px;';
    const ctaTitle = (state.buttonLinks && state.buttonLinks.homeCTATitle) || 'Ready to explore the outdoors?';
    const ctaSubtitle = (state.buttonLinks && state.buttonLinks.homeCTASubtitle) || 'Speak directly with our instructors on WhatsApp or book your spot in under 2 minutes.';
    const ctaBtnLabel = (state.buttonLinks && state.buttonLinks.homeReserveLabel) || 'Reserve a Spot';
    ctaBanner.innerHTML = `
      <div style="background:var(--forest);color:#fff;border-radius:var(--radius);padding:44px 36px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:20px;box-shadow:var(--shadow-lg);">
        <div style="max-width:620px;">
          <h3 style="color:#fff;font-size:28px;margin:0 0 10px;">${escapeHtml(ctaTitle)}</h3>
          <p style="color:#d5e5db;margin:0;font-size:16px;">${escapeHtml(ctaSubtitle)}</p>
        </div>
        <div style="display:flex;gap:12px;flex-wrap:wrap;">
          <button class="btn-primary" id="homeBookBtn" style="background:var(--ember);font-size:15px;padding:14px 28px;">${escapeHtml(ctaBtnLabel)}</button>
          <a class="btn-ghost light" href="https://wa.me/${escapeHtml((state.contact.whatsapp||'917387778296').replace(/\D/g,''))}" target="_blank" rel="noopener">WhatsApp Us</a>
        </div>
      </div>
    `;
    ctaBanner.querySelector('#homeBookBtn').addEventListener('click', (e) => { e.preventDefault(); openConfiguredDestination((state.buttonLinks && state.buttonLinks.homeReserve) || '#/contact'); });
    home.appendChild(ctaBanner);

    return home;
  }

  // --------------------------------------------------------------
  // 2. Category Views (Treks, Winter Camps, Summer Camps, Tours, etc.)
  // --------------------------------------------------------------
  function buildCategoryView(secKey){
    const sec = findSection(secKey);
    const view = document.createElement('div');
    view.className = 'view-category wrap';

    // Keep custom-trip enquiry and show fixed packages when the editor adds them.
    if(!sec && (secKey === 'tours' || (sec && (sec.key === 'tours' || sec.id === 'tours' || /\btour(s)?\b|circuit tour|curated circuit/.test([sec.key, sec.id, sec.title, sec.kicker, sec.bookType].filter(Boolean).join(' ').toLowerCase()))))) {
      view.appendChild(buildBreadcrumbsEl([
        { title: 'Home', path: '' },
        { title: (sec && (sec.title || sec.kicker)) || 'Curated Circuit Tours' }
      ]));
      const custom = document.createElement('section');
      custom.className = 'custom-trip-cta';
      const customCfg = state.customTrip || {};
      custom.innerHTML = `<div class="custom-trip-card" style="background:${escapeHtml(customCfg.background || '#1F4D36')};color:${escapeHtml(customCfg.text || '#ffffff')}"><span class="kicker">${escapeHtml(customCfg.kicker || 'Your journey, your way')}</span><h2>${escapeHtml(customCfg.title || 'Plan Your Trip With Us')}</h2><p>${escapeHtml(customCfg.description || 'Tell us where you want to go, when you want to travel, and what kind of experience you have in mind. We’ll help curate a trip around you.')}</p><a class="btn-primary" href="#/contact" id="customTripContactBtn" style="background:${escapeHtml(customCfg.buttonBackground || '#D9582B')};color:${escapeHtml(customCfg.buttonText || '#ffffff')}">${escapeHtml(customCfg.buttonTextLabel || 'Plan My Trip')}</a></div>`;
      custom.querySelector('#customTripContactBtn').addEventListener('click', function(e){ e.preventDefault(); const d=(customCfg.buttonUrl||'#/contact'); openConfiguredDestination(d); });
      view.appendChild(custom);
      return view;
    }

    if(!sec){
      view.innerHTML = `
        <div style="padding:80px 20px;text-align:center;">
          <h2>Section not found</h2>
          <p class="muted">This category may have been moved or removed.</p>
          <button class="btn-primary" onclick="window.history.back()">Go Back</button>
        </div>
      `;
      return view;
    }

    // Breadcrumbs
    view.appendChild(buildBreadcrumbsEl([
      { title: 'Home', path: '' },
      { title: sec.title || sec.kicker || sec.key }
    ]));

    // Header
    const secColors = sec.colors || {};
    if(secColors.background) view.style.backgroundColor = secColors.background;
    if(secColors.text) { view.style.color = secColors.text; view.style.setProperty('--sec-text', secColors.text); }
    if(secColors.heading) view.style.setProperty('--heading-color', secColors.heading);
    if(secColors.accent) { view.style.setProperty('--ember', secColors.accent); view.style.setProperty('--trip-button-bg', secColors.accent); }
    const head = document.createElement('div');
    head.className = 'category-header';
    if(secColors.heading) head.style.color = secColors.heading;
    if(secColors.text) head.style.setProperty('--body-color', secColors.text);
    if(secColors.accent) head.style.setProperty('--ember', secColors.accent);
    if(secColors.background) head.style.backgroundColor = secColors.background;
    head.innerHTML = `
      <span class="kicker" data-edit="sections.${sec.key}.kicker">${escapeHtml(sec.kicker || sec.key)}</span>
      <h1 data-edit="sections.${sec.key}.title">${escapeHtml(sec.title || '')}</h1>
      <p data-edit="sections.${sec.key}.intro">${escapeHtml(sec.intro || '')}</p>
      ${sec.buttonLinks && sec.buttonLinks.ctaEnabled ? `<a class="btn-primary section-custom-cta" href="#/${escapeHtml(sec.buttonLinks.cta || 'contact')}" style="background:${escapeHtml(secColors.accent || '#D9582B')}">${escapeHtml(sec.buttonLinks.ctaLabel || 'Enquire Now')}</a>` : ''}
    `;
    view.appendChild(head);
    const sectionCta = head.querySelector('.section-custom-cta');
    if(sectionCta) sectionCta.addEventListener('click', function(e){ e.preventDefault(); openConfiguredDestination((sec.buttonLinks && sec.buttonLinks.cta) || '#/contact'); });

    // Tours category is a custom-trip enquiry pathway, not a grid of fixed packages.
    // Match the route and the actual section metadata to handle older saved content too.
    const secIdentity = [secKey, sec.key, sec.id, sec.title, sec.kicker, sec.bookType].filter(Boolean).join(' ').toLowerCase();
    if(secKey === 'tours' || sec.key === 'tours' || sec.id === 'tours' || /\btour(s)?\b|circuit tour|curated circuit/.test(secIdentity)) {
      const custom = document.createElement('section');
      custom.className = 'custom-trip-cta';
      const customCfg = state.customTrip || {};
      custom.innerHTML = `<div class="custom-trip-card" style="background:${escapeHtml(customCfg.background || '#1F4D36')};color:${escapeHtml(customCfg.text || '#ffffff')}"><span class="kicker">${escapeHtml(customCfg.kicker || 'Your journey, your way')}</span><h2>${escapeHtml(customCfg.title || 'Plan Your Trip With Us')}</h2><p>${escapeHtml(customCfg.description || 'Tell us where you want to go, when you want to travel, and what kind of experience you have in mind. We’ll help curate a trip around you.')}</p><a class="btn-primary" href="#/contact" id="customTripContactBtn" style="background:${escapeHtml(customCfg.buttonBackground || '#D9582B')};color:${escapeHtml(customCfg.buttonText || '#ffffff')}">${escapeHtml(customCfg.buttonTextLabel || 'Plan My Trip')}</a></div>`;
      custom.querySelector('#customTripContactBtn').addEventListener('click', function(e){ e.preventDefault(); const d=(customCfg.buttonUrl||'#/contact'); openConfiguredDestination(d); });
      view.appendChild(custom);
      if(!(sec.items||[]).length)return view;
    }

    // Subsections Filter Tabs (Interactive & Editable)
    let activeSubsection = 'all';
    const validSubsections = (sec.subsections || []).map(s => String(s || '').trim()).filter(Boolean);
    let subTabsBar = null;

    if (validSubsections.length > 0) {
      subTabsBar = document.createElement('div');
      subTabsBar.className = 'category-subsections-bar';

      function renderSubTabs() {
        subTabsBar.innerHTML = '';
        const allBtn = document.createElement('button');
        allBtn.className = 'subsec-tab-btn' + (activeSubsection === 'all' ? ' active' : '');
        allBtn.textContent = 'All (' + (sec.items || []).length + ')';
        allBtn.addEventListener('click', () => {
          activeSubsection = 'all';
          renderSubTabs();
          const sInp = view.querySelector('#categorySearchInput');
          renderCards(sInp ? sInp.value : '');
        });
        subTabsBar.appendChild(allBtn);

        validSubsections.forEach(subName => {
          const count = (sec.items || []).filter(it => (it.subsection || '').toLowerCase() === subName.toLowerCase()).length;
          const btn = document.createElement('button');
          btn.className = 'subsec-tab-btn' + (activeSubsection.toLowerCase() === subName.toLowerCase() ? ' active' : '');
          btn.textContent = subName + ' (' + count + ')';
          btn.addEventListener('click', () => {
            activeSubsection = subName;
            renderSubTabs();
            const sInp = view.querySelector('#categorySearchInput');
            renderCards(sInp ? sInp.value : '');
          });
          subTabsBar.appendChild(btn);
        });
      }

      renderSubTabs();
      view.appendChild(subTabsBar);
    }

    // Search and filter input
    const filterBar = document.createElement('div');
    filterBar.className = 'filter-bar';
    filterBar.innerHTML = `
      <input type="text" class="filter-search" placeholder="Search ${escapeHtml(sec.title || 'trips')} by name, date or cost…" id="categorySearchInput" />
      <span class="muted" style="font-size:13px;" id="itemCountLabel">${(sec.items || []).length} adventures available</span>
    `;
    view.appendChild(filterBar);

    // Trips Grid
    const grid = document.createElement('div');
    grid.className = 'trips-grid';
    grid.id = 'categoryTripsGrid';

    function renderCards(filterText=''){
      grid.innerHTML = '';
      const q = filterText.toLowerCase().trim();
      const items = (sec.items || []).filter(it => {
        if(activeSubsection !== 'all'){
          if((it.subsection || '').toLowerCase() !== activeSubsection.toLowerCase()){
            return false;
          }
        }
        if(!q) return true;
        return (it.name || '').toLowerCase().includes(q) ||
               (it.dates || '').toLowerCase().includes(q) ||
               (it.subsection || '').toLowerCase().includes(q) ||
               (it.batches || []).some(b => String(b).toLowerCase().includes(q)) ||
               (it.cost || '').toLowerCase().includes(q) ||
               (it.desc || '').toLowerCase().includes(q);
      });
      const countLabel = view.querySelector('#itemCountLabel');
      if(countLabel){
        countLabel.textContent = items.length + ' adventure' + (items.length === 1 ? '' : 's') + ' available';
      }
      if(!items.length){
        grid.innerHTML = `<p class="muted" style="grid-column:1/-1;padding:40px;text-align:center;">No matching adventures found in this category.</p>`;
        return;
      }
      items.forEach(it => {
        grid.appendChild(buildTripCardEl(it, sec));
      });
    }

    renderCards();
    const searchInp = filterBar.querySelector('#categorySearchInput');
    searchInp.addEventListener('input', (e) => renderCards(e.target.value));

    view.appendChild(grid);
    return view;
  }

  function openConfiguredDestination(destination){
    const raw = String(destination || '').trim();
    if(!raw) return false;
    if(raw.startsWith('#/')) { navigate(raw.slice(2)); return true; }
    if(raw.startsWith('/')) { navigate(raw.slice(1)); return true; }
    if(/^https?:\/\//i.test(raw) || /^mailto:/i.test(raw) || /^tel:/i.test(raw) || /^https:\/\/wa\.me\//i.test(raw)) { window.open(raw, '_blank', 'noopener'); return true; }
    navigate(raw.replace(/^#?\/?/, '')); return true;
  }

  // --------------------------------------------------------------
  // 3. Trip Card Element (used in Home & Category views)
  // --------------------------------------------------------------
  function buildTripCardEl(item, sec){
    const card = document.createElement('div');
    card.className = 'trip-card';
    card.dataset.itemId = item.id;
    const itemColors = item.colors || {};
    if(itemColors.background) card.style.backgroundColor = itemColors.background;
    if(itemColors.text) card.style.color = itemColors.text;
    if(itemColors.heading) card.style.setProperty('--trip-heading-color', itemColors.heading);
    if(itemColors.buttonBackground) card.style.setProperty('--trip-button-bg', itemColors.buttonBackground);
    if(itemColors.buttonText) card.style.setProperty('--trip-button-text', itemColors.buttonText);

    const coverUrl = (item.coverImage && item.coverImage.url)
      ? item.coverImage.url
      : (sec.gallery && sec.gallery[0] ? (typeof sec.gallery[0] === 'string' ? sec.gallery[0] : sec.gallery[0].url) : '');

    const badgeText = item.days || (sec.bookType || bookTypeFor(sec));
    const slug = item.slug || (window.WO_slugify ? window.WO_slugify(item.name) : item.id);
    const detailRoute = (sec.key || 'treks') + '/' + slug;

    card.innerHTML = `
      <div class="trip-card-media ${item.imageFit === 'contain' ? 'fit-contain' : item.imageFit==='fill'?'fit-fill':''}">
        ${coverUrl ? `<img class="wo-cover-photo" src="${escapeHtml(coverUrl)}" alt="${escapeHtml(item.name)}" loading="lazy">` : ''}
        ${badgeText ? `<span class="trip-badge">${escapeHtml(badgeText)}</span>` : ''}
      </div>
      <div class="trip-card-body">
        <h3>${escapeHtml(item.name || 'Untitled')}</h3>
        <div class="trip-card-meta">
          ${item.dates ? `<span>📅 ${escapeHtml(item.dates)}</span>` : ''}
          ${item.days ? `<span>⏱ ${escapeHtml(item.days)}</span>` : ''}
          ${item.subsection ? `<span class="trip-subsec-badge">🏷️ ${escapeHtml(item.subsection)}</span>` : ''}
        </div>
        ${(() => {
          const cardBatches = getEffectiveBatches(item);
          if(!cardBatches.length) return '';
          return `
          <div class="trip-card-batches">
            <small>⚡ Upcoming Batches:</small>
            <span>${escapeHtml(cardBatches.slice(0, 2).join(' · '))}${cardBatches.length > 2 ? ' +' + (cardBatches.length - 2) + ' more' : ''}</span>
          </div>`;
        })()}
        ${item.desc ? `<p class="trip-card-desc">${escapeHtml(item.desc)}</p>` : ''}
        <div class="trip-card-footer">
          <div class="trip-card-price">
            <strong>₹${escapeHtml(item.cost || 'On request')}</strong>
            <small>per person</small>
          </div>
          <div class="trip-card-actions">
            <button class="btn-ghost mini" data-action="view-trip">${(item.documents||[]).length?'Trip details & brochures':'Details'}</button>
            ${item.visibility?.booking!==false?'<button class="book-now mini" data-action="book-card-item">Book Now</button>':''}
          </div>
        </div>
      </div>
    `;

    const coverPhoto=card.querySelector(".wo-cover-photo");if(coverPhoto)coverPhoto.style.objectPosition=item.imagePosition||"center";
    const cardBody = card.querySelector('.trip-card-body');
    if(itemColors.background && cardBody) cardBody.style.backgroundColor = itemColors.background;
    if(itemColors.text && cardBody) cardBody.style.color = itemColors.text;
    const detailsBtn = card.querySelector('[data-action="view-trip"]');
    const bookBtn = card.querySelector('[data-action="book-card-item"]');
    if(itemColors.buttonBackground){ detailsBtn.style.backgroundColor=itemColors.buttonBackground; if(bookBtn)bookBtn.style.backgroundColor=itemColors.buttonBackground; }
    if(itemColors.buttonText){ detailsBtn.style.color=itemColors.buttonText; if(bookBtn)bookBtn.style.color=itemColors.buttonText; }
    card.style.cursor = 'pointer';
    card.addEventListener('click', (e) => {
      if(e.target.closest('button') || e.target.closest('a')) return;
      const dest = (item.buttonLinks && item.buttonLinks.details) || '';
      if(dest) openConfiguredDestination(dest); else navigate(detailRoute);
    });
    detailsBtn.addEventListener('click', () => {
      const dest = (item.buttonLinks && item.buttonLinks.details) || '';
      if(dest) openConfiguredDestination(dest); else navigate(detailRoute);
    });
    if(bookBtn)bookBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const dest = (item.buttonLinks && item.buttonLinks.book) || '';
      if(dest) openConfiguredDestination(dest); else bookThis(sec.key, item.id, item);
    });

    return card;
  }

  // --------------------------------------------------------------
  // 4. Dedicated Trip Detail View (NO EMPTY BLOCKS)
  // --------------------------------------------------------------
  function buildTripDetailView(tripObj){
    const view = document.createElement('div');
    view.className = 'trip-detail-wrap wrap';

    if(!tripObj || !tripObj.item){
      view.innerHTML = `
        <div style="padding:80px 20px;text-align:center;">
          <h2>Adventure Not Found</h2>
          <p class="muted">The requested trip could not be found or has been moved.</p>
          <button class="btn-primary" onclick="window.history.back()">Back</button>
        </div>
      `;
      return view;
    }

    const item = tripObj.item;
    const sec  = tripObj.sec;
    const vis  = item.visibility || {};

    // Breadcrumbs
    view.appendChild(buildBreadcrumbsEl([
      { title: 'Home', path: '' },
      { title: sec.title || sec.kicker || sec.key, path: sec.key },
      { title: item.name }
    ]));

    // Trip Hero Banner
    const coverUrl = (item.coverImage && item.coverImage.url)
      ? item.coverImage.url
      : (sec.gallery && sec.gallery[0] ? (typeof sec.gallery[0] === 'string' ? sec.gallery[0] : sec.gallery[0].url) : '');

    const hero = document.createElement('div');
    hero.className = 'trip-hero' + (item.imageFit === 'contain' ? ' fit-contain' : '');
    if(coverUrl){
      hero.style.backgroundImage = `url('${coverUrl}')`;
      hero.style.backgroundPosition=item.imagePosition||'center';
      if(item.imageFit==='fill')hero.style.backgroundSize='100% 100%';
      hero.style.cursor = 'pointer';
      hero.title = 'Click to view full photo';
      hero.addEventListener('click', (e) => {
        if(e.target.closest('button') || e.target.closest('a')) return;
        if(typeof openLightbox === 'function') openLightbox(coverUrl,[coverUrl]);
      });
    }
    hero.innerHTML = `
      <div class="trip-hero-overlay"></div>
      <div class="trip-hero-content">
        <span class="kicker">${escapeHtml(sec.kicker || bookTypeFor(sec))}</span>
        <h1>${escapeHtml(item.name)}</h1>
        <div class="trip-pills-bar">
          ${item.cost ? `<span>💰 ₹${escapeHtml(item.cost)}</span>` : ''}
          ${item.days ? `<span>⏱ ${escapeHtml(item.days)}</span>` : ''}
          ${item.dates ? `<span>📅 ${escapeHtml(item.dates)}</span>` : ''}
          ${item.subsection ? `<span>🏷️ ${escapeHtml(item.subsection)}</span>` : ''}
          ${item.pickup ? `<span>📍 ${escapeHtml(item.pickup)}</span>` : ''}
        </div>
      </div>
    `;
    if(coverUrl){if(item.imageFit === 'contain')hero.style.backgroundImage='none';hero.classList.add('wo-has-photo');const photo=document.createElement('img');photo.className='wo-trip-full-photo';photo.src=coverUrl;photo.alt=item.name;hero.prepend(photo);}
    view.appendChild(hero);

    hero.classList.add('wo-trip-title');
    // Main 2-column layout (Left: content blocks, Right: sticky booking card)
    const grid = document.createElement('div');
    grid.className = 'trip-main-grid';

    // Left Column: Content Blocks
    const leftCol = document.createElement('div');
    leftCol.className = 'trip-content-col';

    // Gallery Block (NO EMPTY BLOCKS)
    const galleryImgs = (item.gallery && item.gallery.length)
      ? item.gallery.map(g => (typeof g === 'string' ? g : g.url)).filter(Boolean)
      : [];
    if(vis.gallery !== false && galleryImgs.length > 0){
      const galBlock = document.createElement('div');
      galBlock.className = 'trip-block';
      galBlock.innerHTML = `<h3>📸 Photo Gallery</h3>`;
      const galGrid = document.createElement('div');
      galGrid.className = 'gallery';
      galleryImgs.forEach((src, idx) => {
        const ph = document.createElement('div');
        ph.className = 'ph';
        ph.style.backgroundImage = `url('${src}')`;
        ph.addEventListener('click', () => openLightbox(src, galleryImgs));
        galGrid.appendChild(ph);
      });
      galBlock.appendChild(galGrid);
      leftCol.appendChild(galBlock);
    }

    // Description Block (NO EMPTY BLOCKS)
    if(vis.description !== false && item.desc && item.desc.trim()){
      const descBlock = document.createElement('div');
      descBlock.className = 'trip-block';
      descBlock.innerHTML = `
        <h3>🏔 Overview</h3>
        <p class="wo-long-text">${escapeHtml(item.desc)}</p>
      `;
      leftCol.appendChild(descBlock);
    }

    renderTripDocuments(item,leftCol);

    // Upcoming Batches & Schedule Block
    const batches = getEffectiveBatches(item);
    if(batches.length > 0){
      const batchBlock = document.createElement('div');
      batchBlock.className = 'trip-block';
      batchBlock.innerHTML = `
        <h3>📅 Upcoming Departure Batches</h3>
        <p class="muted" style="font-size:13.5px;margin-bottom:14px;">Select from our scheduled departure dates below to reserve your spot.</p>
        <div class="batch-list-grid">
          ${batches.map(b => `
            <div class="batch-row" style="display:flex;justify-content:space-between;align-items:center;padding:12px 16px;background:var(--bg-soft,#f7f5f0);border-radius:10px;border:1px solid var(--line);margin-bottom:8px;gap:12px;flex-wrap:wrap;">
              <div>
                <strong style="color:var(--forest,#1F4D36);font-size:14px;">📅 ${escapeHtml(b)}</strong>
                ${item.pickup ? `<div style="font-size:12px;color:var(--muted);margin-top:2px;">⏱ ${escapeHtml(item.days || 'Guided adventure')} · 📍 ${escapeHtml(item.pickup)}</div>` : (item.days ? `<div style="font-size:12px;color:var(--muted);margin-top:2px;">⏱ ${escapeHtml(item.days)}</div>` : '')}
              </div>
              <button class="btn-primary mini book-batch-direct-btn" data-batch="${escapeHtml(b)}" style="padding:7px 16px;font-size:12.5px;">Book This Batch ▸</button>
            </div>
          `).join('')}
        </div>
      `;
      batchBlock.querySelectorAll('.book-batch-direct-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          const bVal = btn.dataset.batch;
          bookThis(sec.key, item.id, item, bVal);
        });
      });
      leftCol.appendChild(batchBlock);
    }

    // Highlights Block (NO EMPTY BLOCKS)
    const hls = Array.isArray(item.highlights) ? item.highlights.filter(Boolean) : [];
    if(vis.highlights !== false && hls.length > 0){
      const hlBlock = document.createElement('div');
      hlBlock.className = 'trip-block';
      hlBlock.innerHTML = `
        <h3>✨ Trip Highlights</h3>
        <ul class="highlights-list">
          ${hls.map(h => `<li>${escapeHtml(h)}</li>`).join('')}
        </ul>
      `;
      leftCol.appendChild(hlBlock);
    }

    // Itinerary Block (NO EMPTY BLOCKS)
    const itin = Array.isArray(item.itinerary) ? item.itinerary.filter(it => it && (it.title || it.desc)) : [];
    if(vis.itinerary !== false && itin.length > 0){
      const itinBlock = document.createElement('div');
      itinBlock.className = 'trip-block';
      itinBlock.innerHTML = `
        <h3>🗺 Detailed Itinerary</h3>
        <div class="itinerary-list">
          ${itin.map(d => `
            <div class="itinerary-item">
              <span class="day-tag">${escapeHtml(d.day || 'Day')}</span>
              <h4>${escapeHtml(d.title || '')}</h4>
              <p class="wo-long-text">${escapeHtml(d.desc || '')}</p>
            </div>
          `).join('')}
        </div>
      `;
      leftCol.appendChild(itinBlock);
    }

    // Inclusions & Exclusions Block (NO EMPTY BLOCKS)
    const incs = Array.isArray(item.inclusions) ? item.inclusions.filter(Boolean) : [];
    const excs = Array.isArray(item.exclusions) ? item.exclusions.filter(Boolean) : [];
    const hasInc = vis.inclusions !== false && incs.length > 0;
    const hasExc = vis.exclusions !== false && excs.length > 0;
    if(hasInc || hasExc){
      const incBlock = document.createElement('div');
      incBlock.className = 'trip-block';
      incBlock.innerHTML = `
        <h3>📋 Inclusions &amp; Exclusions</h3>
        <div class="incl-excl-grid">
          ${hasInc ? `
            <div class="incl-box">
              <h4>Included in Package</h4>
              <ul>${incs.map(i => `<li>${escapeHtml(i)}</li>`).join('')}</ul>
            </div>
          ` : ''}
          ${hasExc ? `
            <div class="excl-box">
              <h4>Not Included</h4>
              <ul>${excs.map(e => `<li>${escapeHtml(e)}</li>`).join('')}</ul>
            </div>
          ` : ''}
        </div>
      `;
      leftCol.appendChild(incBlock);
    }

    // Things to Carry Block (NO EMPTY BLOCKS)
    const gear = Array.isArray(item.thingsToCarry) ? item.thingsToCarry.filter(Boolean) : [];
    if(vis.thingsToCarry !== false && gear.length > 0){
      const carryBlock = document.createElement('div');
      carryBlock.className = 'trip-block';
      carryBlock.innerHTML = `
        <h3>🎒 Things to Carry</h3>
        <div class="carry-grid">
          ${gear.map(g => `<span class="carry-pill">${escapeHtml(g)}</span>`).join('')}
        </div>
      `;
      leftCol.appendChild(carryBlock);
    }

    // Trip FAQs Block (NO EMPTY BLOCKS)
    const faqs = Array.isArray(item.faqs) ? item.faqs.filter(f => f && (f.q || f.a)) : [];
    if(vis.faq !== false && faqs.length > 0){
      const faqBlock = document.createElement('div');
      faqBlock.className = 'trip-block';
      faqBlock.innerHTML = `
        <h3>❓ Frequently Asked Questions</h3>
        <div class="faq-wrap">
          ${faqs.map(f => `
            <details class="faq-card">
              <summary>${escapeHtml(f.q)}</summary>
              <div class="faq-answer">${escapeHtml(f.a)}</div>
            </details>
          `).join('')}
        </div>
      `;
      leftCol.appendChild(faqBlock);
    }



    // Payment Info Block (NO EMPTY BLOCKS)
    if(vis.payment !== false){
      const payBlock = document.createElement('div');
      payBlock.className = 'trip-block';
      // Use the item's configured payment settings, falling back to global booking config.
      const itemPay = item.payment || {};
      const globalBk = state.booking || {};
      const payUpiId = itemPay.upiId || globalBk.upiId || '7387778296@upi';
      const payInstructions = itemPay.instructions || globalBk.instructions || 'Bookings are accepted via UPI, Google Pay, PhonePe or Bank Transfer. Verification is completed by our coordinators on WhatsApp within 24 hours.';
      const payQr = itemPay.qrImage || globalBk.qrImage || '';

      payBlock.innerHTML = `
        <h3>💳 Payment &amp; Confirmation</h3>
        <p>${escapeHtml(payInstructions)}</p>
        <div style="background:var(--bg-soft);padding:14px 18px;border-radius:10px;font-size:14px;border:1px dashed var(--line);margin-top:10px;">
          <div><strong>UPI ID:</strong> <code>${escapeHtml(payUpiId)}</code></div>
          <div style="margin-top:4px;"><strong>Coordinator Phone:</strong> +91 ${escapeHtml((state.contact.whatsapp||'7387778296').replace(/\D/g,''))}</div>
          ${payQr ? `<div style="margin-top:10px;text-align:center;"><img src="${escapeHtml(payQr)}" alt="UPI QR Code" class="payment-qr-image" style="width:min(100%, 220px);height:auto;aspect-ratio:1/1;max-width:220px;object-fit:contain;background:#fff;padding:8px;border-radius:10px;border:1px solid #ddd;display:block;margin-inline:auto;" /></div>` : ''}
        </div>
      `;
      leftCol.appendChild(payBlock);
    }

    grid.appendChild(leftCol);

    // Right Column: Sticky Booking Sidebar
    const rightCol = document.createElement('div');
    rightCol.className = 'trip-sidebar';

    if(vis.booking !== false){
      const bookCard = document.createElement('div');
      bookCard.className = 'trip-book-card';
      bookCard.innerHTML = `
        <div class="price-row">
          <div>
            <div style="font-size:12px;color:var(--muted);text-transform:uppercase;font-weight:700;">Price per seat</div>
            <div class="cost">₹${escapeHtml(item.cost || 'On request')} <small>INR</small></div>
          </div>
          <span class="receipt-status-tag status-paid" style="font-size:11px;">Verified Guide</span>
        </div>
        <div style="margin-bottom:18px;font-size:13.5px;color:var(--muted);">
          <div>📅 <strong>Dates:</strong> ${escapeHtml(item.dates || 'Regular batches')}</div>
          ${item.subsection ? `<div style="margin-top:6px;">🏷️ <strong>Category:</strong> ${escapeHtml(item.subsection)}</div>` : ''}
          ${(batches && batches.length > 0) ? `
            <div style="margin-top:10px;">
              <label for="detailBatchSelect" style="display:block;font-size:11.5px;font-weight:700;color:var(--forest,#1F4D36);text-transform:uppercase;margin-bottom:4px;">Select Preferred Batch:</label>
              <select id="detailBatchSelect" style="width:100%;padding:8px 10px;border:1px solid var(--line);border-radius:8px;font-size:13px;background:#fff;color:var(--text);font-family:inherit;">
                ${batches.map(b => `<option value="${escapeHtml(b)}">${escapeHtml(b)}</option>`).join('')}
              </select>
            </div>
          ` : ''}
          <div style="margin-top:8px;">⏱ <strong>Duration:</strong> ${escapeHtml(item.days || 'Guided trip')}</div>
          ${item.pickup ? `<div style="margin-top:4px;">📍 <strong>Pick-up / Meeting Point:</strong> ${escapeHtml(item.pickup)}</div>` : ''}
        </div>
        <button class="btn-primary trip-book-cta" id="detailBookBtn">Book This Adventure ▸</button>
        <div class="trip-sidebar-wa">
          Or <a href="https://wa.me/${escapeHtml((state.contact.whatsapp||'917387778296').replace(/\D/g,''))}?text=${encodeURIComponent('Hi, I am interested in ' + item.name + ' (' + (item.dates||'') + '). Please share details.')}" target="_blank" rel="noopener" style="color:#128c3e;font-weight:700;">Chat on WhatsApp</a>
        </div>
      `;
      bookCard.querySelector('#detailBookBtn').addEventListener('click', () => {
        const batchSelect = bookCard.querySelector('#detailBatchSelect');
        const selectedBatch = batchSelect ? batchSelect.value : '';
        bookThis(sec.key, item.id, item, selectedBatch);
      });
      rightCol.appendChild(bookCard);
    }

    grid.appendChild(rightCol);
    view.appendChild(grid);
    return view;
  }

  // --------------------------------------------------------------
  // 5. Gallery & Highlights View
  // --------------------------------------------------------------
  function buildGalleryView(){
    const view = document.createElement('div');
    view.className = 'view-gallery wrap';
    view.appendChild(buildBreadcrumbsEl([
      { title: 'Home', path: '' },
      { title: 'Highlights & Gallery' }
    ]));
    view.appendChild(buildHighlightsSectionEl());
    return view;
  }

  function buildHighlightsSectionEl(){
    const sec=document.createElement('section');sec.className='highlights wo-highlights';sec.id='highlights';
    sec.innerHTML=`<div class="wrap"><span class="kicker light" data-edit="highlights.kicker">${escapeHtml(state.highlights.kicker||'Highlights')}</span><h2 data-edit="highlights.title">${escapeHtml(state.highlights.title||'Trips on film.')}</h2><p data-edit="highlights.subtitle">${escapeHtml(state.highlights.subtitle||'A taste of trails, summits and sunsets.')}</p><div class="wo-arc" aria-label="Trip highlights carousel"></div><div class="wo-arc-controls"><button type="button" aria-label="Previous highlight">←</button><button type="button" class="wo-arc-pause">Pause loop ❚❚</button><button type="button" aria-label="Next highlight">→</button><span class="wo-arc-count" aria-live="polite"></span></div><button type="button" class="wo-highlights-more" aria-expanded="false" aria-controls="wo-all-highlights">Explore more <span>↗</span></button><div class="wo-all-highlights" id="wo-all-highlights" hidden></div><a class="wo-ig-link" href="https://www.instagram.com/the_wanderer_outdoors/" target="_blank" rel="noopener noreferrer">Follow our adventures on Instagram ↗</a><button class="btn-ghost light admin-only" id="addVideoBtn">+ Add highlight</button></div>`;
    const original=(state.highlights.items||[]).filter(Boolean);
    // Curated, verified links from the company's Instagram profile. No scraped media or live API credentials.
    const social=[
      {type:'iglink',href:'https://www.instagram.com/the_wanderer_outdoors/reel/DhBD0WFxvPd/',thumb:'data:image/webp;base64,UklGRvSbAABXRUJQVlA4IOibAADQaQGdASoXAXQBPmUkjUWkIaEabdZEQAZEoBIgWLfE7Y+qfsAi/5J7+gD3MT1PqC3HlIuetVaVvAf9D4F/jvzL+B/tX+Z/4H9v9q//F7xfov8V/xP9l6h/yn7l/qv7x+8nxW/d/+f/lfFv4jf5HqEflP9I/039z/eX/HfDN9L/zP9B3XWvf4//uf5L2CPaf7H/wP8f/nf/D/qPSp/zP8z+8fuZ+nf4j/tf5T96f9x9gX8y/sH/F/xP73fv/9G/7T/4+L79z/1X7UfAF/Rv7t/1v8j/oP/B/p///9rv9V/7v9X/t/3k9tH6N/lf/Z/oP9l8hH81/tv/V/xH+o//H+z///1af/z/ifAj9sP/1/xfhZ/aX/5jfbxxorpVTfJPahz1Ae6Fft3hs6bO8PUEz8mnLkd2K60bbf1fD1Y7V27twgaFIn32h5eNZ2Sa8LFjROWWH0BexA7htF3LuLDvG9HhzwWyELLgg6GZuotFXVSUrdVoBkKDOq+cN904LMnJ/vOH5Vos5cwGLIZN7/umPRFv+/BrI5uTjzNSK3wQoDlbvtmXl1cijzf3yluTycKCRjFxd+70lGOBY3KsZRcLSDiudTzMXNw0/avrSXIjdaCTZQ7N6QBBOhUnlxbr9+AsA/PzjjZlr4ctGoultcAeyhkFRjDPS+nNUq2AIdKimr7lrWfcdW9grdbVdr0vt3pfbZSCZLpJHCfkfJvE5paxJ0I7t39PzU+TBA8v+bvUmcKg+rbGTCAco6jEAT6Ko6RwFLXMcTyLamu7W65OKs6OBMr7Puez0Fyw8lEiPG2YmCIe3E03LAGki7C/rGEBfVUfpHRPk3lqlwYxVSZmxVHIxkJeKHb0vnfdBW2rfqFpPSh/wOXu277QEdeO7efRX1YBW1MgDUg1gt9XQwggRt5wX+dx6vEQPxdbfVfEyT+4YEhcGzNreq3LFyn2I6L5TfNYy0bnw2MmnhItOy79Y41JSy6vqiU2VhNgQsiKqdacA9qsCuLaKmx9p384/Yweg/yPpeo7TQjGjH6uKX2Fynb+lbh/TXplZvIGWCCpR7bIRhettKNLr1YeHx5Da0Yrd4aH/YN61amo4sl73n5SsXzfD63mP/uJhbzjqdj+q+Pth1srQorOp2dgaxFffcOovjQphBkHCz1cMuqlqF4ksuXwTeoPq9CzwnnDWTlKGrqd6nzYaiCupVppGAJSDhFk4aXaIsKO3UiVW4kMoX5wZeQg/roIhs4lq/mTKi21gAO3xeHeQ8zadYZD3vNEDRyO4kE6f2SHEYngFwtXNaf33oTCjHPiCUd/Rnhltn7B1eEDAyqPp2mnHqMpL5186HU4uA/kXNDPw4NglrAEq1rdREUEJyq/Q4xRr1Hl13llf62PIIPMX/XX4Om2z4NkYvJb+zN9N/b5E/yKWVCtDyD4x66iUXsUOzUzgfb983bbPnDhe4Fd5TQBosdrtd2/GaftOlaLnxmuoF24tMcqJk2XcU1PItVkOl4VWf9iQYasYWcm2aRGekiFzfdtqrrsO98GVW7Mu9qZFgTBpJr5SmhdgmUYr29aReAScmzGMlZ07oAjG/udJGsRuccB/DKFeNlLKr+UPTKN2Y06v8PGHpOfeyoIfjFUqb0zH2qzorfBC/82XWVf16j17qOXrLiFfWg3YWHSlv5RaO/vpgApzWME42Yf8WSnYQ+1Oet3ovecKBoPCFKG201fHW6QHxj5ZLWBH37pwSv6A+eCn8iG+KXXZuw/upT8INVLZACtXOF8J39ZTJyY1aB2DW41WjmhS+RokXdT6gnlsgYfEmfWL61EzHEwN46HgozB92QZEYmPjwjZ8w3ed1DFAnCSn8LtZjCCzDM4YcCoHlgmDEJIrpGZK228m9QLyRm7E0FWowdGqCvDs6GxpocBL6movaIQluKVRox4Wm7cwGKksaC6MK14hM1KHk3Aa2XcjkdjNgRwYAve4NBPo1S4N0trBGebd1f4oL9HPY5bdLO5ZhlU8HyIU3DwTK9C/GKT/kWWIEdBuoO6sxvgX9eswo5bGrP6rfDFrv4YRwvgZdKufMcxVgA2Z+VQQK/wL8JBEbNA//kxbRDHUzHMNjkHTVz3qaEkX2Dpsio2Asdts5x4O3b4UqQxIcexjp4ywRvhU/Ue2fRk9sczizzYwwWwqMfACLKut5bEHd57paji4tyT5tXawuU78ZO6EM402g6TBn4gEcgdHOgZ0xWVeUGBFfxNEcf1fxnFEmjUX2SNLXbeTOv/NkRvyBNW733YaPad0HAbYlXuPA4p/QVV3tE0eHct8QhsX1s4gJZMFWXzmzTzbJgOfpU+L2qzmM7Yb1GG9pRZ9z6Y11thb3xVmsCTxXZjB+jUoaNp8ngtnE/hbOLsGZotIZ5IIXD73LDjONdru7HNML5GbgO183zYXmN4sgnP4Ji8Z4nCpo2owekohIbMbCAMVwH5aKHcTMg7Va3euyeYBdFCnuLN5V/EugKr50Rp6MwdGKzY7OSt8vM1BxftE0/KLYAE1N8RhGhJ4WzfeKXwGB3kDrS2IIQOo9DZhLCVhzlcxWFbRdSy9TBLLgmbHBPdKIMo/f5lslU0lxVJKCJO072PszM+u8I3hqDPXMQSBfAXud7LGauaa9Rz/57RUAWghD1T3/KHCUawA2cQwI1z4K8fq3JhclFX5Ad/wTKd1LCltnWmvStB5hneUss/H/AXlyLlIW1reNEqTBri7PW2irHkuTjzJXPcCY6Q/yMd9HxeCG/+lBAfUwo3ChEQBZGoUa6//BZ0mVEQvvyALtN+qqKo3aSQMeT3hLPbqekAHHpue+yNOof/nkz0ZC6fLcz5cdm60lGRJC4T3uFLpu58VKe8nhEx15QdejWLaG10/Zu7+KFWlhkww89WqUdxeMKCC7AoDWqHabLuwpfomkQGWPWfFk4Ae6RnaqfboFIvax0mnlpYoNs/m6HCfgIualqa6XTbiRl9fmRGczDYGG7C0omUrh9QMX//EyJ0dWA4cTSeDpWd8+eeCD6GLJQC3HBFdPtHJv2ZM4QuagSwVOy+vqPid4TxvcxMWgNYGA6oJAl0KZDUC4mKsR6tmKvjDunienam+sntPj4C16X1o7N8kW8Q+BOI686Hq2vV/2RtKkE7e7PN1uuLXX0x9fG/ELYYus/sinvn1/9JL0sllMFCCWsHRDUZWfVBYoyCQSct0LmWfNlTaq0u581F0cTHIRHLhPRF6g61hN+OQKOMySkirFbZmleV/8wd5q23UKuWPrN1L9c3cNau0pyTbTnYgN0ZjkCLML0F1Zd97uYLkT4aGNnykok0Ostpu3koHmkbwsW344U1SZuuPEYtA8qSYFX6EA+tdGnkNN5Z2g6nKUCKnoMwOQxynaBqozzn2lJxdS5xLovw8lZvW8AlyPMP/JNYqsl4CRG6WucZCR/R4XyOAu7N0LjSTFw+vOjubF+xZX0dHm6wLaENq/sV2aI6tWybKdZg4OMcpLb7tk9CfQDVQFWIkJyXOIfePj5N9nlu6xtJDb608Xcg2xzyQhNzgzu+ErW69j92FKaIdQ1oGFAXQL73DCpRW2KZBMGvB7yxmC9V3at02nVIZzndw4XvtztIMiH64PwoFqoO2b0Q9rB06jjzrwprcFNn6UY/2b9gtH9/FyhqU7GiuoyFjNzW/RwzS8iprC/L8cqlB0HjMii2Nu6Fuwuq/vGBfLx7sKd8pcRdTN9vnr4FSPZ+brYBexnRKOQEn2rsGrOsCXualoRsBxADsF5H8bJwY2k660BsJx2hbqc38nVD2d4QkrrxxDDdk6STB5cQRjhaF1mqh4ezRj4zAwJ3Ei7uqLaSbfbX6APKEgbyfrVXWKLd+NLe9wJjnBQEAZMGfAkriNEfL80ZgAD+8LbX4PRvQhASQcHCvXLDwtSFQ8d+jpejmEZhINd+B67MF54by6Vx6vR0ZDYjIQQk5E16pVTB3UOk3JbG0B5VvtWmGlqIFfVjtUrN8i1v8uXOBDKDppD5dxWkIz1kN+9Yr88+QXry+M+sXkztOgFcyIFV1QjeG4e2HEeqPiKy3WfcQoorXLQrzrr76CxOEziqH54zPRZ7c5QpOdXy3uvZI1QPvw3WBLgNVKAE9Ny3zN9My7eB1fn+oSn3wJ3F0HBXLAu6m7fx4yGJxfqg3NUK//TwRyP9e+M5p8nH+ZBk8kPnxOJV4rvakLtG841Rpp8QlmZXjG52RqIucVw01L6kse8YJWyN9xCvZEHotCsIzeYaPGu+X6SR5OJ+W8lAAHKZ9sGZHrUoMnZnt+UQ6ZcBlEBBZthOhyZWtT3MzzsqsvfmmCknvajK4OjUwdbRmWxLxviHPTM1qdzcRuKo1sPR6cEYoynoMx1OQwJMqMU5k66tiL56E0NmX5lLqfsY40Jw+AI6W4ZHdOUFeGmMwev4E8WlWTjOuyClOJmxi76GRz1VWb0FQpcjtK1FwVjYJwIDOU468l/pOOhSWR58kfJbvUgne0lYsulFf9pTGdPSieMvy3J3lwHraeD+JPPSQv4RP9mnQpazySffan7h7++DUeaL1prVOzm3LX3sbDfjaBEGoAkHgnOkeFIcpJ8/xzgeucSjRuj2moFTtmlKCItPQWGxmxtomWC1a53tjTF4t4xWWvK6ndSCLZDkTyxfwqUgcs0ArU7CQzUFbSYZUklCROx6tIyOs+/RQLK1wfEkOLr7Rr2ShpPsXPAP8UUYyDaJCkg/kPAgm/Roriuoy1g1ASbk8dew/GglaaKvO14CX6OEPLMDeeY7Xwd3lximZjJp070R59HsHw1VWbBOsSp0G33/G4ypmLO5pw9eK0wmu2cS0mXfk0jVG97hpCLJnEXrwgeJXXbYva1wfNfajumpQrUR3zdqu1Vj+u0BHwJwnTSN+H7bBJ7usFyjGmaQYB2vbYzQm5zxZx+lWsmXb8MXDzbUOz/HXc7nTAdoKY9shozMeHzAEFsOmtkGhSmZCTEhwjSMa/d39uQ406dhR9tmNJkySQQG3fAuNBfwF9Ym09dK2PU70NHH8zUZqEUWINeLvxWfdXJ8BGwBP104gcfYhr+WRukIScMk8bSoIAH3dRaMke6g+VsHNHb36iwNCcxVcpPCI2PPu0pDZe7mOKbh99U7/1KlzkPlRRDaG8oQ3hvcWyAs9qDNJUVUfez3qmfhXKWBnXT+LKtL5PiMiGJhorH20ivaKdJlKyYfBz9T3ZfrEzxiK6FvUpDc8jJeVA+wEdpnVnGhfZ79ilCWSlFSvp+Cse9qDG517R/AI5USfDtN26nHtUsshLGEuaJx5SdoZf0eYm56BnhiZohdj8DwDvD8tQqNv8L+IYYrOz07WKEQuvGxD8zicKD+WShdpWyy01DZAPAGDm1dU3E3D3lxyM24nT7Bb0MvVcK0gI5GPypu/jMhZPJwlFZcvs6i2SX42UEYnso/HsrUEU+saXe+k0JeJSxSDvKdGN24uy4qJykNkHnz6u74uB7qHP8pPsVvYP49/nD18m6wAZErjZXlrqjog7pTkQwyG4yO4Zzyq5fYdN/uMTqfjWGrtEGs6JCljyQzvWnCK/BGFHF3/P7Vg0k9nFPSNdFT3KyxPcdR1nliAb1yGGwhCsGmEuIXA8FjegtBdlkM/11EY/mB2Beip2Ab4o+ycXsaLH5PhCLM46iRXW0QodcH0hve2Si4Jzl+rHNIQEZoBOwcmOM+FFmwQyYvrpUfq3HjB4zueImfhfv6VtBMTm1jEMAQ29O2Tcg/LqXkHgdxHrAQrZ7LeSXl0WZHpz7MVqK3TuRSZyVrHQX7ZRxt1FjNmJoJPNYw3+O/Dltzj8NWROeETTBDPU/1u7XuC5NVGPZQJzhVfai16B7iBUe29uEIP4u2ax2sdCyvso3dQFmHsbOnXtlSYC0S0whNdlyxXyHKedzixys2+5OrPSr8xPBv0ZlAPhl0bFShKoYcWoF1B+x6/u4bAjn3kOw800hZjgy842X1nGn4Ezkm8B+vuy1diPsoRecw/guHrvTrhOyf3XUgn5olgiJOYjpqn1qGJmPkCNp/75t4xb4+isoh1BHUfVJBPeLtTxXoJBHUCu0tIxUkEyUuR25ykSZbyvzOwwejh6JwQkKGmnWoraAcZCyh2Esv7qCQY5ITU97pBxwsdU860yPDL3DDJOuzmgwHjUxQGo496j9sGF8C1Ao+kU8dOMVW5DQMhgVZ/mtF5kLtXY1q6HBPjlp9O6I87Zt8xty6LDtYJXsoG4+hGUAN5nf7vkwv2ZD4l7wUul5FA4+diLRod3xyNDYIEiipuKG79/xNFYtoOhrA9IKHCwFtrC9CBXPnLdjyJaNLhQ09n4ME2AzX++MDmCJDHfUVNXuMCymKt1BmqbLTTjm3IQRQCcHuPMoMj9f26PpnokblvUoKII9EAAVFBQURFVT1LLLsrkcIrUeYgZ+5scUNQwg7VaJv3GBgKsNVVbye9rmMJCQkvxxHZcPGBT2lC53PJv1kdc+g8y2ro/otQa0yqumSyqSzODxZzWZbZnu8/VwiqlB3HIGb3BKxN+oXBWMln/WRDquujxFcLGmrqr1sv3pXnpME0xp2ynS24q3M4/ASqdBdX5Rolu+AswbjAXbvmYCnLucsPejlXvS6pM34Rs7ovp27XFtMbQsQdzpY/AVXBaWQf1xzSo4MNye3c+5tSVYlrNsunh5rx9GthjySwnu0rHrHZaiwcP1AaZaZSSWlCM+cmOOG9CuWXHl/ck5K2wwB8kGkWmivfBy88xSNmBBgiooM64Hh4Cm5jhOQdtNaS3zXoQCqaFm28w0n51mwqXAjr2kuHrWCC+XeOkG6CceOdPN83PaBY4ONrpi5Dypgu4OMgOqlvC6cc1qbw8uE+YnSmJIPrIDT4nnquxTefshIeX2eEVqSnPzZoH6Ja+5jEWihkM5PdV9DVceI/E0bh0xND/482CoVG0H5jVYiZ0CZ7qDN0AkrtgI3Zj/U86oNR1sosw3JtaHi5ywPqWDptrpHbBmoXg9oxGSv8oTm8hiPdOwZnfn7tZdl+kDvmRQRPrqdOSz3576LZOenocKHiquQN2yDUjqo8VTxB8MY6D/CtizHLNllRI2Dgp4/fu/KENwPulrNlpqzHHriphIEjxAUZ/iVNpahvlGOfZTedt58039xexQxb8qF45gxVncdjbRix2T/mgRQmWWWxwcnb1JzKq3oQYzhrFYA/nLKBg2+CfJY68PPqJ8+lnzqdsb5saB4Fj1nZRwyPhhplK1wf5Mfdx0i4Mvr/RCoqvIUKmCm1F7hyRmmyg4000Chij7EgnTcKzIaET+TmB/17feAMi4mPT1Wdt7XvO7QXqwSwvPUBKhSUhxmnQti5b5rZ+sl8hl6V70m5jh+VZDNIyiKCkaStr46BvAKFCAI/nexRLAgG0NoPscrwqeONOtNJGtIjNnb4VdIMwYAabnZIvlQfrbOnhkkeHP92qLjc8VqCSU0fb6bZayM96oi1TOIYQuTyo8dtsk89P1kHnddj/0TjmduOABOoilNz/3WWYirK5HFZkYAxO5oY7H0lXKl3oYlVuEHxMZqrJBecHfRlMwFXONCu+1PErMDyhgeoTL6Z5z8D3LcR4vjVGhrwTAwsFS8Phz6NuCqQ/Aal+Ig1dRVXiY0UNjA8oNTThABeIBDahbpDugG/3wT4kHbhxPfFG0jc9pEPoYSA7S32rjeET/lMgLfOxiYhCn1jv35KMhsH221/YRLgZFMvkazYHqy4MlkybU9UNc99s4eKabNjpT3E/1ECA9u8QTSLQjSIbkKXICF1Rg1H7qAY1gO4TA1o/DQYIEoklrorCBbybRjj/T/ObrGRiKlfgB+2vdWmEbiFyAERI3UHrPHxB/azWNzOw0uBP41VwDhKmNmDL4MRgTrrreQFG9MRk0mH1KIUWkKr/R3JjBY/ruueSQ8ni0BxIBuB6HKq8I52SJGRuSFNRIk6wah+PdlPrHAjsdjiIZA1zGuu7uxBxX0JkQVVp0niy1ASlUt6WgwB+viE1AMnms1nFh+gc9SHSEn+4RsdPZB2FMsS0ziRrWfrHvN2HvoKudAwossvu6wLfCds6t0fgdVtY/VWd0mEXbtmNwP26nU7Ka4RAZ4nPfeNB1LpACBHhDZRZvWiGN7JxjViGIPAfOOzkw1CgrlOfe+px2TYzIi4iNIUQ81QIdJaRik7X10YKDyFx5CwbVWI9CM09kYct1PBxi+OnZK2PzNvsZWTkeplO61kaUa5oYGG1RQ18koIDLsPtyvToeSBMkBVfXrT7HfT1EthWZkE1TEeiNIDcP0hWCwGmSZIDDiiL/QmSoALvrNzV2U1erErzbyXOEGG6eRLrrCvUEozXMZb5gqG/aubw5WoLzUMl4etAAPgDi/RdCZBC/+quoxl8NEJlPoaNw0X/8YChe2y3Xxpu8HMujuuDe9hHYthMnjuxzIZn3xwofRITeEuYXucT5N064xmsB0N8wAwGtHQCqSeiwdQs3zLFUhm5a6t/Pj1BeyrFEexnurqiwYrMqrkCu0gX/q3IsflZNkVD7sjzVToSLdXKVGh9VrLqQxeZV+VZjiS3JJom7wu02bv02YIkVsatgypY2yOOhlM6GEplhNOUy2XZXJfvGyA5Nmj5MosaZvlb3PWJcyaEUhKUob8ZSW3hu8vK0biViK2vgTM+cAkp+3fA/4cSoIQ6Mo7KNPOY4f/tIxJEWCteSrM9sOzzwUcjpNN+xoqJDOHhjQPxzBckMC7VnELb/N28XplXcqdVrmIIUK/5wbteUrMMRYAexgI8ELTTR2Od6qvCV99UiDm6xNQ+XxRKbZzHsX4ZeadiF7w29G3eQddEFNNglbktbU3PsCVSikrkro/7nuk3L7L42PPTxrjIlDI0RerHUBfevUvo5tlIucHjP3tVB6CZj61/QRlU5+UU/kc9epTIPrg1/pSwzAxs6Kk/S/FvpG0yAcZChFyrOG4Tz9ZIBrzV/o4cJuPz/UMrafK9rwCujKAqdBbXDpZ/OMrZQGCBWePs0rCgTOBgQYqVSQVfv2+gjMmlZXpcAZu/M5/bhuvOEM8mXdgGla5ROL9lE3jXp7+hwLDCVASNJGv28+4yCUPxtkWlPH8rJTNE6R6nOFwPBKnERM1GCayWO+cu7vHcOJ9OS8Kkbb1XHIUKhIunvEMuYQlhOi0lJSDEZbmeoOHiBUdX8+vFyoMUoNpznnW90M1KUITgSpm1mmRBTx+Uf16yhnVoJUF4dkCBbnORDZoB0o0i1EG811D8iS2SXveFP52Qn1VlvWOtIqvdQBVEZn3uMbQbm4UpwzQXkee9eaxq4hQ7cgWyVBtfO3j39PoqvLwLUAluGyGUKZnUHXb7ZjErzeNagysiyL1/Al+0WABug9X2dKC7FWYL8XoKgmhpElRKzPm6358hL6VHINHAM70u9UOZYwsJuLeTsebXNSGH9FN+Ccl3TpJQGdP9es7By2TZ1W/q4VCEPSNnanMgBr+3Vbv2Js0DWZEcCJOr6pcqp6U2ZVf31p77k2irZ+npIzj+4vhZYTf0gCJEOyzJ/8TpIPkmCWzForlPta3qLGnlb8oa3f5DDKNOF41DaatxD3iW0PUb+RTyjnIvynjPCxwoJsxU9Mml4C1ct/xrYFT7yWu1kmB0RLViVCtuy+FYXNROPYcSokWw3BP7yyv3jwXyKoVmuSUtPspmdcJh+BQI/j9By7w8qyVi/UbOR6alSm6xLtkkxt68vryt909nxC/zFTTVTrqa8HsOPezfsi9i3hI9qH1f41NbLqyJCFap/jh7UUEuTSptH5GXiwXQiueiz1g8VK0YFrrhVM4L7XwTdSLwZ8nmU80vZJ/bV1ESwse6viiLoir7PpaZm94yaBJAbAAyW7K+xFQCyQIK6kaK2tSvdQiWvJIsqZyqrWKW5lM8pc1sZr/IK29TxMgCv0CAzEuRsb8/C082quK9j2q7H4eXhkQbMUc3I5ZY/dAK3Nn5QuqHVLITJKNGr9Ff//OcDm5FeIPMw2FubFXrvDSrNb03rgpvH/j6jJSEti+KDc+P85UZkj+qbdthV7w37y2ZQRbhTIDeGo45cTGkB41LVxNTXtJAJYcTq69nPHOMC+1GrLxqKxuwwZa25toAHUGy/iAhv3EHopGpGt73qn6ZWT5wjeyCj3SZ2RKEnJCS8qJfJ//ESvgXYRLG2a2oy57dKoddaxUNOppysRUFF0G7q0IfmhMOAL2rUPxqzKac3IAh+wDD28KwRZjv4Oq040udG9P5e8wCKciHfxTvixaT2ntlGC+ymS8u9xvgQCpi5rmXzQcyPdt/gjX8V73E6ozRC/hUNKk2x1qw/skM/T1tVwo9qNiJC83Bq8FvDVYnw+OqXGaJr/jArjADoIqaB5Xe5jbsv6JyAe5/7CVFHFRpVeE3VcRqMGZK1vJ3iOle2Y6sFtEbYZcw/t/E1PqzFtEQdo+OLIkv91MyUKN0sQhxDaPRQfERCf+7STbrTB5Uas+BZ3lxRHCbUeRl/tWFYkCK1+GpUOjEQgqqLkATcUxls6FTPIECiaEfl+1qAIv6YnogNOYOPDas8Dvhn8HIBOS8Jm90PuF7fSj6cqHSiDT2zL7xNz3C4E0uz9KiGWL2o14WPONokcdXrPukXi0XiYsF4Ms3nTu/pCgNex5IhUbB7wfHes4vnqsazvEE3o7OLtDJCtaTb81fmDrYOVBsILrQbCDr3oBUhzMMV0fIMIbJg0DwYqMgiO/4ev9JUooOoAjpSQ+Xc3tFgRdvIiGA6s6mVNsrEN8dbW60C27DPClrLZZWmsy4lfafjLV5LZp3Kjg5HjrKKDpv4fwSXcEc4K16EzJVYHu9I00Mjt5NGfNWGVTbmfC07Nisvy2RX+myD31gLmiJVuxCzCbZgEqVPnM4+/IJRWJbzw/Fa5dqLEh0xBLjeFmyVHkDvIdSCB8LsCj/6uPMyDj2QsUnWlCjqgsMwFd2f+uc/mm/4s0W04d8tb7Nf9eAhjO6k/eBa+Mn3u7iuq1vkZpgnFTAu0XIPKNe8Oq+sES5ZEX79/ZVRFmdLXcq45xvjdXvfEmBNnQwvMxlvQJLy/mQUehuNVcr1L/oML1rBGrn9b3Wq2Jn+PdEX49hjiBjbNv+Ft+ea5AwKIT54zK9Y1YVVBzEqbCCcjnf0NuPnRz4clql2+LdwbZMT59n3OLa1NMEA/ieFfF3QhhsdlquI2Fq/1jAUqf1t3zPkXR+cTxP86T3lyJ2yGmzQqqz7DEG01XUEvZeOuJ/pD3gkRVxQ75uwgeyF666uXgt+cxN3Yk4ZeajOa77g1uvV4dUK1e64V4B04oIHXP4kfIRW7WcxkRHAahUQgdByhCCZmDZib+K44Elm2i0Q4YHpuftb/JsjJMSAY8dRhZB2+S2Xbpdr8xhu+0KGxW/VVLDCMHo/xasQwgQkdbX2+n/aT8F10G/2eV3/mmnUj4/2W0aLllAiJ36+V9Xaq5S/yNWd3OJRyOpsI8BqbBywwsb3QAZqPrAl3w1tJMz74A6AwuYkrVnATCS5XM7fA9uAM1vqO/p9q/xVfapmWsm1O5QsqgD109ykOodkNg7Bbkc+WIrc9NSQ4uf/Q6sX4hytffilyhrqdj1boYFcuPBXJK7q1WXC8L0ZZ6xnlcMe5P4l4JjmMn6ClfSVkW7sHCuxRt7rmomhb7KLGRbz1hRcVgLKzUpWbjCugDpOJu8SIcyHtgfOLFASrs+Vn2vCz5HQaXd6DcvDLgMNFKB4NtjC4IjwsgX1aev/tCIJFwVL/ETPoUOt/j8ueTd3PpR5uopmeOMVEiLTJzC0iIn6VMttyn+p6A57NeZv/pEH7Xd9vjCjachZ/0cWQ74EALtJqhyPiwL0mTbZ3r66hD2uoz+VB/l1xA0qxlh/iJJjj78hV2zSrfuJx/YxePfqx5BxmqGLpUEf8TQRHKU1kzLW2/A+KYxhwJDMsZ9Ju3ZKwa4Zu7DCoF3j6iiK6pgOpbPm4qSo128UQPZtE5FUKIuDR6jNPCKfQu8UtRiq9dR3eISyaTnMRbLvTH/v/l52dBzBdGPIg4TtykEhZ+esMi+qY+EKnn5JVtDgj+4qn9a6TKV4/AEHfH0P7pbdGC7muJHTfNUr/0m5s/3KSvbfw+mZdaUDlbS+njZN1886cZ9PYjGVszLQ+ZFlm4BSRbu3lBTnxRpfFEEKMWiExvcvpoUl4IH7Onmov+Jxy3wtOA1qA7FakavtA5LXZ6drF7pQcZIBX73ZYYA73P2h5ZJx8AU6AzYqpQxC/FdsP/6JPHq5G3/gTldZbVi6RCGV3E0AWTf2KbR87/c1B0bWDh4EIGcTfpij0qc5IM4kwyM+V9PS4i76TydxeK0JZVdIDPMXibF4JZZnK62E+xQ176xRpjfN2UIO4QmC2PqGpswdk09mu02XDTFb6Xu7Y0deyQMjoevPjg9koTGIExthdSp0h6Fe95lEgU3j9PJkcoFa6OyoprjsmdnkqI/2WMbBT6dgcSovuKgcNiTmf6uQeDBAL7/mMvtp5ILo7jODfyHRSDre57tTrmmn7A/x/maIuRXHmGoUlFFsLM1mLJq8dtdGdDa55fDzmTho1U2ekNJhy8VPEj2r9BN01GbP3qRqRMgET0FBGdTFWIL/Ww8hvOQjqIwMQv+OwK/n6m0pEUJ9obUK1qUvNz/LtLRsHY6EASWxWEAHzVSoZYaDrLQhU1ag5NUak7hkdpZf36Brrdug6S4pNWlO5i7sNLBWmdhMjfFzwIUXfDfHLNg1Mn5VYTjoWhH4Y18Jj/84BnMugyMA4L3Eo7dTYtsEC4zwE0D8PBKm38lCQ06HmoCxtb26VJvIbhL89P9kUEdWSkbT+HhHM5TZrnwyZ8nYxzU8TFqdx+po2LqsG919xH/1PsqH88aI6s91ROQvpSuy84w3wY8jIQdgHpK3sIYUGkb2F0lW7hEsUVwsQEw9FM5+WH5JNHD83Z9vSxijV8eCPydlVjInWrSBuFebLi6fNBfRzWyFnsqKtubsXJlvsTz/EnQOTGLFZgxP6oapXGqvNePqVrthfvRir9L0/kGQUiKBoUFtoLPQRORtEOTEkNlyzKOjqlKNsdGBALbOF6/VDLnzVxfVMKieKqv3vGarNcWY42GTPsPgoLd7gEWZFba+N/BuNgobyaSByh/YUGLJHVwDw9Ahit+dOTT4VOxN+wxmYhCscMHU5oCI/xkA6tyslKQXJmBYTxHX/d49VosyvZ845LnMwyFZMVeABK7nLb+xOmCN7JqBmuYOv4qfm+zHy/lPvtDC1+ibKf8blXQqp19+N/OwAc7PVudDsNGXxSjCGSZwdvEbO5cYsXC6/Js6Utu19fqeSudojCWZ2pD8NBGCJUpy6FMXraMQjYXkTrtdGIs+fG8NRzGHlwy4oEPF35t2nH7b6Rf7yrUqI3foYH0v029E7ca5z/6pmoIo6siTqNBH+oOjVw39VWSTHmz7I89tSYCnU73jEz92GBQQeCPRiCohUAWO4LaBh+ZdozzuhpzA7NLNxlfoBpiOnIm3ci0WoLscm3jrt+Suew83PbEMQgu0i/+X6LD/4xYvaPeEn/Kp/Su61X2fgFTBbwZVc5IaKDpXQanXF2Fcme8QpYnaz1+rDiZigbtyBt/g1dPDU9gVWCNpd61dTCZ5XSY/yhkdUq+zQJW0hfs348/tlzparuOYaqXscUk6ci4aTMZN7apeyl1cojXy5DisfagABgCiR2dxKz/5mBkoxHYKdqyKwY1lDqffbIF0USSWzZjJ3tDt1UPztEP22BD6FecP6OTvHiLSiHFaSt6ZGu1MvxLP3l9kJZY5gtkf588K63ithZyZ9bZxFSumFMOHD01VK1ug9qGb6ouz1TpqsME2jLXqa2uneZvZiRN3vh9dyBA7DjZQZcoVWN24JNXshlzChv48LFX6mQ26/2Qy0/5YRUs5hmGeWaVL2CdU8PjN5QdaZQ3d1Gp4n+dPd1ZfkQ7ijlaVZdjtKXrwK3SqOb7xZucq8388+4EdD9Qe4EQo8IzswZokiVl6NPieggl96d4YqsAGx+4kNtMx5iKARvhl1cGQrZfSfkkJUBQyZb24aYYnuQth40mxClNLyP7QMbtveh6OtTf0DHWUkVisk+9tkcNiWRsrCQdePGccQVgv7kuPJGRUtlM3yAvy1cp43LjLtPf7c1NPIf8M4SvWoo40VWLN6W3KM3S/+0/DqgQDFr/yCKG8OnaM5tLnedQxaDUuimu4xFvLp34c6RpUdUWFse21JqCejJ17hqzJZf5/zQuFOM3S1PNPzcuwXgdDj4tJeh1+ZAdVXRD+M20um/mYoxi1j5kc2/UkiPXju4pED0jXH7A1TJrP4Zt8KrGlnpHUxUbqzt6ZVvEOT/GuBYgB4rWLLYzY38fcd903/7sX18oI1t8cPJxXxcgCctbrf3a4M4aQT/ufaQOSG9kUh6XpbL3QqXmJ43TBrrrsQTtQxHZaCZvc9nPTJVxfWkvLEBvuVQhVhXf/1EN/ZNYhfF80Px3IhOoyLa81kfxhdunRejrZUCY/vTVIN+mArtRXcAQoJa/vI5Ug5ELYHZvJjUVqpFJdM6Uu3/TrYS3gjtmEZRDuzI/45z2lD/wHnq8Eic2ag8PVq3i7bn63tvVVgCHHrMtog37pcuTeoWQqMeMCzlsDSUh7wAkWyO6+FujHW0+EWl0sx6kS11CdKgf9/IU5WsumpgQoYzJ5k9HXHhhFKRys/oihwCzYBXk8gKeT0vSMrkWFucIK2K6nn97TQT9ImTuqsod+09nzi8K5z1xb8oCwBsTrM4gdTJVg5ilQodfhW/I+uE1Xec3MKNK7XHcCfP5bkaBPPJhSXJbvN/nDo1Wu0cPntN4SI6p1CPRORijJfY+u1FxmcW/sPm/Yv4tH1Xswfyh/SY41bdiX/CT9USwUAJbIUEnVUJQV24u2gLwX71DH+49obETSLtvhmnFRzGArlBoM9ue/Mjtca5zlw4egi7LFNQK5UUy6OBsIk/250An/FvTX/vipW9k/HTBTv7eRhqbsTjwPIBRasYvL3d/dLdD06mqWeV8R4do+v03Jbs/iqKQBKlvz0ZK4ay5oHEUiXcdNiPkOVVzuWEU1cpul8d3UhC+ET1LRxWsUixo9UzyNkd/s0orCn9hayX4Jq1X2H7iVt7cv4ORh2wlepwgY5TjrumLZQu+60iEdRP+DHFQZ5ZDR/oTRBLJp247crJf8NZVWEMetCqyxVy3+MSzegKxwUMTdkrDshZrwQas1zd1lUXfcRPaK43aGohJH1PrEyA1Y5JnT8UWa4PbiwI0jzHcOf0w7xnUVYM1WfgGQlI1JCAxyqDRace46IWfDqIoYGlLn4Rf2Jmb2mJ56o9TyZcrnbDI4r/of8fjdio2e8NdMwBcjRkYs6CMMx2X4u00Bgyqk7RYMbvxN/kpRKvnISSDiWDqID+dRS5o4wm+Z4euGb9z8nToKD17OsNG8hTX6hNFWOZgLqkJX7zHF6VMTWZdaOu7nddVkxXMjypVyphF8OdFKtbfpiPrIJcBpoULBwDABFTWnUnv0H1zq9/IG5e1mT5rtUFvN8AKo4mz7uTv66xAu5gNCjSAn+8i4PqGMJfaxKkt0FZTK30JiuI5QSG14Jb4MDTPJviT9284Wv3E9XCpn83UPnuMUfIcdn1TuoAJrsFePGlVeehg2dzfT359YeejpAy7044m0cJ8AXvO+zwJUPbzQz4PUWAUxpnthYqKoD7oQp8fTVOy3GM+x5ndaT8YRtNh1un7CBY7i/OU7vKUWsoTI8++Q2SztMBq7wN3To4UuCodjrleHOF035L/sbnzrkXhC2375WVy8qEaIxZuqjUdSyJiEWPBKWGP6ZQrKwbja4vQBqpH3LLkFvHZlaaacyhqp4koBZDbYOq0jHtL2zrqoWfY/6tE2Hu5cI9QUyfNWnOnpet1iSc1pSALd1elLyO9QvFTrF6CnRYa9apdYnXt7F34PBcdrS5X85z31mWbfj1lWAYieNFf5NXb3pnliNjOE6Cj5/tKDoS4AzqaZjGTCUA2LJQGLDc90TF7F732v9hOqtPyedcQr820ccls7tmdfDmyNPbU/3T5LTP+rnUu1mA3bZjv/vzH4NhWm5BydCZFMyBTBhT/tzp90Zv5gJ0GFhLbBxolBF3d56kHBtdpv6FB2APeqKfc1KLz7Ovz1uk1HNSvRjyaUgT68ZQ1z/py7ZPiYv7yqpxSZUaDPeip68OK6IdEEkiGL/EiPOyRGed/RiTp44rmdQ73PnPyicXrt2IMQZmPMy7o+NEWJLdE1Ql97Li0Ilg8+4dY2Omm773ShgM+/H9dzqZKED1uEUoo23iI60I00XLDujrmyvDPFqoS8+GdCVqWytdB45AIvZ+BGj2fb58wjPpvYB68lvGDfb2oGvB0IupnPTdK8uAdFSpUH/pVH57BCylM8m3Tyl8PyqslWQdS8C4bNnYBfakuv9w0ESYHgeLmaASY7jzqU9AxXmZI3HRcoEt9cy/yRwgqSTD6IuQn4te5ztn9PV9OMSF+ozctXfCxTPpUtON4Ixshruxszmw7BXh1CQa3lYi2oxORC8Yuh5DdKDcc9xWJzmCjXvZkoh4/47yfdKmZ/cADaxWzKZn0x0keJN7mDtxmETxVgnNmSUUebwxeP9S5CCAlvbPyZoeK8uMuL+pCvRPBVtXgOGB/LeD9UgP65nyHnsWTdoItjbZDMNuPxlAlU3FF6bGJl+Zbk3vvKWnxruB3p8Uq6HjFtxW7cuT8SrXGd6gYHkMHEaRMmbyZchwOpphG/sVx4toXd/EzN073SmrleLo048Gpf/CjQszEpgWKSlvh0095cYIhsvmghQDY9KVNXMDlS+cFvyM87LtVshjGByzIu8CEKhQwM2sv2Ti1JqGZB1CHdvT0XQ1BJB267chAyAY+XE8RLf8GLKInjh5vrIqX7qoednWyUNi7ewtr8hpml1VOI49Ye5nprBG+cXIy5lnO/+17X1k9RMdxPglBmeeHD4zHkwW30HP7t2Xz++DBQJMSqXHoky+H5HE4wJN8wdToxCPTV+VQluiXQ/iTLkfUHo5zCbkpsPnw5hai77JEZb8iWeYFCSe/Z9TVknxQDAwcLjWIlpKVBGwEIg9jK+so023edUeevaVGw/yXQTrBBbJKN7F3LKlERKqMbmuVTnfhj13qgDYBpSUBfuz7Zf10vBivQfyZvPFHdQISaejWwiVhdfJ8SDDEVA3isBZ0QQa8kymlpZRda0+GePcw9gkxvmHnkkaZOKJQrpo9FpAAjVi45602upZCyBEGlK1s2bx2AralARSnj/nL2GadE3ZEl4d1YP/6PwcMhx3BgXz0yCccPb9FO8ZEwu/waNAoMsuCVovujqTzqZcgJtPjKhmV4pqanRJ9Jocuz94Aga7g9VpqZ77GxJnjJ1AuDVYbavd+3nWjYcLVSPnTk2p7c5GaxTDyyfQxU0CG8OGWYbEEYgeajSddg2EV0cbodGDN5918UVn3KYlDeIlEnnUK9D+fq04Bdwe+K4J3eAOu3SJSLoXEb6Gx0aTB97KGPe6bOkUGg4GluPoQgpOcLrpf9cAglT0eks+/o7BMlSUaw2iqc1nMr0lCwie8/u22pmLcDh1/aYEMhMRSAC98RdIF8yBvO2FNzyACSIyF/wRfWzegLNgHB1K/6M6XdmTyNuvrqQ55BC0CfSlTAbb+k1ZNxfA5P5bzeMgAyuFBp5/bLTg9Iuryp4k8zgLgSnM/weHbpnk03VxAMRRvbeo6i4ubOD2Vas2EYaWxcSH/SB8jQLPY9WQJY92RPhxCu5a8nKDztzsoiEUlJnWt0RoZnSZeoD11HWZ1oS0fdFFfgTDLa/VohEXZEJHsYcvYAzW+qGOtsHzeYtst3e831r/+fhzXtWA+dRGY2oT7eEZCnJUbapz+WU/5oKx1aZMKUPEFk9zAbl24PTNynwB78yQ2bksjpysaVgt4gvJ24wJFWkVwAxg5ZBCEtXCy8/lWgGF6oHTQhCQ8MIxe7qHY0gmkW3gmC/F3WWrNMC11pew+N9unjtGqcbmHIqGM+vzabdi6SIt5LLiJplh/9FLckIuHSaCSwM1A2ybgybmESqOby8rILrUuJ5K7NJvHXGRxtSJqXerHkfeIJbCnVBGalt+L0P43ju/Cueyywnbc4R15F+LIRG40bnE8k7cX/8SuWkcmu42Kq1oOmLGQcEp/h9QsF5VXKFnNCFw+xA3Bys0u4PdOhp8oso52bLcpgUoFCQN2OzxxkFpCYQJ0tuv4+Xy5RbDleZ2XQTFf2NQrubpeohlkIkEOgH1uwb0D6ZitHR3Nw1tl0gcyUqfdVPBtOSUeVMNvwH/0o14jYgw6CfcNw/XPTKOT+IPUz6Gf5bYhMxx3WC1EEVEbHi69OxxSPXA37Wa3FfTYOqRUz5M4UKAw5qkdM9k3vGij+eVdn9ji51LGwUskZkXmrYvbzmfx18h+xvltWe/lK4TGrEpj8yAGRMRtXzbrgbf5n2jCda2A5UnyQ86FlazHkWmdXOf6EkaYhcaYBQZIAgisk0tGfOtmHJzjMtHl0Pp1eqyD2/hsvaP58UdfN95mlGFYAUVdSmunvp8aqy4moNeLSgWQlH1mPwfUbDdRyWUTXV96mufrmc0RFqY+734VhKUUBbFDW3su72JJAHNw72Q93i8R8ERKVhhfqDmil3+sDQL245qStK5WuwNnFoOk+92q/tm7rqfV9tb1WLzHyMWWAwF15YBGj9INFMefeacZX/VLVniiCrdzLeIC4YrZDJoydnJ0XGQA2g62fNWPpCbkHJ+8J/pkyhpLcoQHZFJoUdHsJWnjr39Hep05dP2Jh//E3f7g3s7ZK+Q1+PlDMMTvqxUv8ElEjP2rreG+Hhtb9Q+WA1UaBxKdmAKZbH+QT2p65SvYy4UWeQ4u2NUe7O73cn8snNC0K8AN+GL6oZr2sxHXUWgHf1VVvp79zlV0aocjv1U/46gg23z9XvkX9d928g/0BSb8tG4TPY8ql1wNOkjKnwaYWx3EemqjPd6Y3l8uX0T1ydk3JZi5halzSsV2148Ufb+EsT9LKIEUKZL9i744sVGaAaG9/GYGn1U/t1NVT8pZ26Zp9dmJ2SaXcO/cVF54cP9rpAXEhjpFQ7xsVPT4dqoxM07pyMm2QvEXvtjbmYat4KhfkfjK6f79nBO7t+lymWb/yBCU5CJeDSvtZJ0cWHXxkLB6yp8RuiUigFtOWN/JWlJlZQkjBdg2i3cA11ZsJP/K4o/dwXFC2T37BuTPT2svGHx9U2trPrnxVA/5WjbwQ3wudEDwhiiPGLTDuh68k/YHtkRtNn+WTC5iXH7u3GB36yNAqpjq+PzfQxLKJkZpRM+du8paLXNgOq+dhYsGmsmWlq4m9ZrrsPkfEcWLE3Dya4VBbcbM0VtkkAm5NBcOYtJQz3+OxbPARFsaf+K4gKtFWHUCzjUf4QieL3n6VmUXXu860xdWcDiSB4yZXUXti8LkwQC3sf8DHIyga6CGJ6yiMs2PjRcyhByqcKLaz+8ZHrkyuwMl+hLih8g+rPOJ10Ie0OnHG49QrK6jdsX+udcvF6PnncZCEr2JNkuoYsQcj0F9OfavxMWA0pxAYx3rYGW5Al2UFAIBmwXg4F1cyphowyMGAetLmS66duNL1W/aypPEjU4Jqta3RzJvkUxQbLXv+bSZhBaASknijHXJnPBsE6IsOCznKZpmALHI1gfviLSOkb2UWnQX9fdlNmA7a/0HbRAWJBNWsYJcg4iPH0LkYB5nL5OgF+tneRHmOy4jOTzhVz1C2AYiEfroP8jQrmbj18f6QT67qsiq2yciAYJ+sCar9uZMd5tA1my+KhmQDpg7ipj31YJuJt/K7Ke8cYcEH27vV+1ZYO9Iia+9YIwUCHUVQp6NwaL9ViZ19Vr3Q8zA2ztlkCSmwcnbSsCuA5O6z+o1Bi39fjfhLC7Y7zCr5CgFnikiAZUg58eKSRuvoL9V5mH2IqqViYebJzhRFxDmWGukMqsvsA64TeMOmYFMP/DGexVKxnttQdylcRj7CfiqsywDqmy4Aeb+z3I8pvEdrHUztW/yI6MiPs9NdP1hon3sSQV1uO2KNMcjVW7NcwFxHJMsiPzvYdGmlH71eHsc33JeDLptFD/Kcc+ZARlRD1aOXWzKkditMYPnubt0F25eVoGRh9AtuxUrhsoiKBlmMJz7teXG/ACn2a8kmVJdRTN9IUZsCPwTljj271pe4Vz4EqmJ6+ZD9k1Jp+lE3Jn25mxhiYjmEF3n3KPZ90eGBBMRgSaDuoiM6A8BiElT0Gh4LKKeC0LlVd42UGiStj9yLI5ZrAhtYmdHEoRWWZ4s5LwhQBHC/ZbrZ5MgOyucVOpQIRWTU/3wuiwJBYnyGzmlsRWrEtnfvE1zoJU90TEtmbO4/aHM367FkK5LfplHL7CFVrQTpAE9RnbwKYVQRUXrNuLP0pRtQFJQJRPMfDvnG3Y+R2QlOrMn+axaQohNgqDPdlua90dGoOd8VmMLmDBZ/Qb1yD/b0cGYC0sGaWCcRuUVENoYozjrQEgxRFOPNT3jqYB++10dhPkyc+Xw5XN5b9gn3BppgAEkGeUfS9GvRynhOHU2konVa+P3jSQVw5QVlkmFLldYS3GIArfidoYE6xuB20wCSm/mGX7URbgqUQHCb5b5iJgfG8ZI8Wv90MBiJdn3IYjM2TNPUkxMRPuzo8HO5IoWNFvpTImzJSyTH91C5E98BWrAZh+EuyITWn6POm72trOzJ0G3pA6K8Y7QncOEelnakygax9LC1uUygxonfuUeSHnLCtWc1VonAlZtdvq80CNr4uR67UOv4p6ntbbrelAf8IYrxFIqwpmSCD4sJkAAC9ZQIHrrjkrJD18JWwknR6wVzbotDFiDyvYW/dZWl5KPT1TFYoj5pTF5YVyp73qmwDXfgCeHSHwwioOVeSRa5FptJqhS4CAjh8ZpueEhP0LLtsVCtG70aAb0zCPOggqQgOI7VS2w652Z5NiHJTJDRzvosDDLeU5RGmT/Ng/JvVWmrewh4OFAkuYp7w3RSYT47Qp5+1SJu5GA1d+3vi9MUwbyXPyiN9kVQfvitV9MHDTWy/x0IChhdsDnDH/bmmCzxHfz+RXP6ohLARKFy/HVDOQUWPEiGJDKghCx/rm5wXqcvNfd29iar3CzkxHeP/D6j9F0E9dD4OX728zkoAtPCSp4R+LZ/wqxjUbHw+6ijv/7+WXIIZ1mSILd+OQJAudoW6797Km7clNV8nTq4aAN4ckFZcGF2DpGiTtMwjg3pwzkNnRFR2q5VIYrLpYrncHTpI5GspAejL9KnB3Agufuj9wqBAEOxGL6WLo/zwSM1E1R5FY9xucBhnlCuCaX8o2IhxJJkN1kQPuDEbCl8VptMBlwFWPbV4WZouP/PyNHJtyXOYTXIAGuidT+DhqNxA/+aqVMZaEAiFgbISQC4o8MmJ4WV6hrwAtUVeWJDgLvOPydGq9y5rsK/p8eaZg4cMkzU5tnZg7hL2f2GZ1ynCcsCR5VPA9O87toZN+XRlsO0q0poVxzP3O1hn0XelEI+neLvNIZ51S3uDivH4zhAjy16XFpkxklC4ZM6QIocb9m+puGeb/qFXbAiky+AoQTR4E3+fXpUdq4apvKDJ4HvNxV3mBxeT7DvCsiPYB0koMQuaXWRNefVUTFCpKI9w2RDcgICVa4s22l6zbHtoORguZZDvjNpHRyevn6Y0oDDvqGnlzpz/g83Cwgh7sVJFZLW8n/nFTkBZrhBn412fRIhK8gri2JyLi+0AIqxc5+hp5y/kuAMMtZgbJPOQk2QyvzO86Sv14iTF/s4HBzhlj7Ef8SzqoYZvnpqOi+VXBVoKkJ4aXN1wvqr1Aj/slu547qDdz58NoSpxo5j6w5PpK4KVLU64RQD8K3imF1g/ByqiA6bQCdWvWF+i0rrQw2HnQDxZf2AjV6+FsMvmWA+CrxrZ5wGhXcGppHlVfIEWsIQv+gNdcDdzzCBSD+6EB9VhQVejeeH7jG/iu3KNxDH9GQaFMGceNU1TEJZFS45fv2/vtmhcISw+FEowALVFtfsQv1/ix7DT42XzgJJcMTvYnFEPbrlnJwB7I9U+fnk4tR0kxmpjVQgAFSaEXq1UJ0CGSJ42U41FJG3DQvUBUojEYxL9+Er+J1AZDTQDOdzgcfBjEc1ACJzB10kB+OtJBoFLUmmCWg0FfVs0xxQ9N00OfMoulKnSH5WzVILTOAS7rF61NyfGNHmYN8I5b1cKJ2FKunBHwTLHWHCtDeI3C+MiMx5jLpl+ZWNWLrok9XYtBeERI0zILuj8sOi3EZKF+9/pv+qVK6oBn3hW7E9L9hRjw66V/NtB6+NoZxCVZ6WEVtVOEfJWO5ud0Dz++57FAmAxKNVwQGNi9SStar48HTxyWugSkTNYwLElMvB7do8RwohB6FM5GX0axMUv96pWqdqk/CxOV66jH6K1WdeIZqGu3FYd5Urf+HPBQm0kl99ASOC627WtbmEn4kcoijeCaQtG2JDqixuzCQMrXfouALeMAW2s6/7qul/d2plMBKuqk/jJgtVOgOoQBSWc5qmfMntWC/3Jfl/xy8OYqE3EiUECpSP/ga5mFCYMcYoX3BaUywif0vRNbRVUG0DY7CinRP5B5TXDJOxPMfXnzsprlKqaCmSuAHHm5+zLZpfmqBPesNZKAdGPJFT1RBviaqauplrA3ssh3wqtPhrnfwyeIQStq7LZ2AGNmLQT06S6HaBrf+5NfB4cL+uiIVauAU7l2b9ATmBfoUnbFEMjhhk3jmdR3nZlLidLdUaYhRWifxRT05OrvDLTzTxLUUpVc1+7PbFwlm+wqinqd6fJ8cqaZ4sKCIBurTcHqbsEcziXixM16jQUNT9iV2US08OZo1TlNf82dJfBnWTWrlIs3qEYye9M6sTjKsRjQWuUMi0bRd5WWj1SG4DmYKoQ1Go9f9Ihd0IA59vgRKM0UKXQJu5ERimg8H/AWTfK4g5opKtZKCbhMiLKb3IKtGANHVQYOpmre7n4qfplSniTDZzE2N2SNrZ6KeToRZsXi33DMFBI457AC/rj6rSrYT0C3djpMbfsdy5WwcaZsdZqbZW4tZU7eLNZDCL977WPY4iv0db5imeqwQhlxOyZpdnIrQb8voNrEE0shtIeHvtnBrFJN6Lyp5LYptd0dLi7jhZjjfCU4YIu3nN+b39idRxtCPcoICmY/cYd/IQe64AdPCy+KoYagDEnYYFejBBRhleDYRjQ/R9bON8IoGDkjS74rr13D2Qvel5MnlrwPtinJ/WqCE/rZRfwSpXxVlW0Fw9CZanxeI0VHQhEYu8vcMHxY6vgC0mnvhgJhqReCLSr7er1zI4wY6lbnAxcTqQqGyDp6pMFm7004cF7vTfldHioKbvxZQcxieBnbZ2FmP9N2heFlVoyvR52EmWV1kbe+3RaD9jUpAlRAVWh7ED99/zX4KR9MOjXYSQbfulqp+d9Cyvc+QM8n/rFsD+q9GIS0Qv8nG7NCIJfGR/2WmZxOltSxeeJgLPDJrXm7VU9sz7fUIPlHJr2PUroqHIfvfBORD1v+Y+xd5/GhexyYxVmygMGqBZWxZNB88gNKTGW+OC0PSLxnxkYBDi+wwf7/lV3IZMZ90AWL+Xv0rS5jb2b/PtogLfR3QJv9Rd7HcNlVVmJ8uSzPOk8385eTdrD3NmG++a2bExcYlowdYwatNFnxcXDSprEIl1e+DLSNpSJ2IAS0K+uHagU5XvsfOmAyov+7G0tuGfz4C69ZDZSMRYcSaEoEbpvltamfV7dXvZmQPCspd6bxeZuJSXQpOKzNUUBWt1N+LZuZiuH80iDF6aMD+QBsqr3530kB4XoObWmkEV0tNddncNFHFoSHcBl194YnzPBURzLMD+DUtZSLHb2hsTAgXjHSTrGHlXlhOQPohtAwBrJjB1nThfMI+dxpahkYjNWwIP3B/AXuG9yvCr/87EfWYbVOga1tq6THsgsiaepUF9bCZO1mHWve2MgNyQ032W6bBdk+c8K00UZDhjxxKOIV6VVaxfJuoeZDdIIBC1vVrvPzQirkmcdqsjnuN0tgtOOh3PY2mTdvRhXxoGNOzJJHs8WE1U9jx7oRWfCh3NEWIliMuYU4/9Gps0jSJ8kJPpx3Q+uj3ON/tRo4tQaGsA1063AricSJ/45BWcknCGd/srGf1ewt0Icmys/bdVXv6IiFNJL30ayE9tVcWV6fNOCU2NyTMXg1lQjfNXAwwfoWJWf5x4lfa92tX5BGOFGXh5AVVhsvdCyXXin3yBLV/IXHJMPGP+RtmiG2WHJiauaHQ/b6S3EGlhskQeERqWgGrUvbBYisc0Rxh98nUqVTvAox9qrrmywbRHNVHZcZNolDAQDqHDVVdAdx0eM/IN7tfKAfhqcEwA7Wa8fIf72uvLYG/3K1Px9TpFU/sP5I25Xp89WtAf4vlLreIplUJjUE+xwf8y/axVa11PTAdLFApUapPc8Fgrtbey/cHyh9On5STrZpyDGAnvXNpLxv8Emwh28OlKD+VghUGdnxFbwzIdgOG2eOMdmjDlfy8f5p0HxGb6Z1odqTZZRJOitr9AlkbeWjRiqgjEjukUelslHy61uSbKsiXf/aUZQ+ZGiFZ5XU7Kkt3dbNkWlJ8ew2gYI2ZB+0Rzh6k7w1NB3dERkdT0l51urduM8vfXVCStS0F7i0po7BLtLOw4UhPQOKIYqBS/jqDp8NZiGey0igsQURmVKPe7S+gIr0anfjxEbF2CZa49JnHacO8eQd+HKQJN7iXo9lycNs47TP0ovWfNL5gTKtLXxt6uaxYS8LHPpgro/2YDiGIY7w81oxe0WqjHTJe18VwxsON7G43dG/vUweLVQ/VuFjwOoAWB8Rr7g5eFNFknISjyoi8pUnZpt5hZms3vbhskWO8hU9IWGe/6iBZoSp7gT502BtbUoeorH32C7ok6ZZlN1bAlzmJw1oVieMKh+tXBF8qtbpopNO6tjMXDiCTVBQ/+5yqzjzdm4J3bKRf/NKlaP7MZorj99hfwdGs+sXfa2DXq6XC2dljrGC9/JMJhsVaJTWCFfxVM/kUEC+qymUbHJQvucOIAK/TZQzOFFPFBpt24SCD2PIXp/AlBEcXOnojGzqfd+X/izt/n1wozgsF4E5jrxc7vxQY6vtohduwRGweL5jyuZ/OGcahxOxnyoiLNqQ/1Vfbenaw//Khl7iS84TBLOdJ9vIJmYa+fV5oSkfi0l/ELzpOX941kqFnUQ8LaO33ZC6JYqZcByxQRU2xv07lBTepLT4aFaHhsO/l0PP5Lyt8gCL1PJWsMBdZ3z6K9ZBdKB8bihIdM4lKq2Axh9hvzIzf1A1uwhoadbUuYyAqtZV4Cp5846Vnc/gvPbXUOyE0CTzQLXtPzbA2fIPuuBREIuOif8Q8pOB2drEst0eHjzcxf3NneV72VuLTDXIKmPwmRFXas9BwvwQCtiT3CODxDNL7S0MmlFcYnCn0xpLdqMhriwwjNvIMeFhT+EpRfn0c9bJHodYmsEQjroiElC1pFSCb74pzAZl+ggNH9pAubLS6ZvmyCJR0xx3Z9/x9BJWwJeEcfp6PPb2K0BSR1teQ+ZF8tm691o/XOTvngsEJD4ikdgprs5XZfsYqU3V2tz/pT9U/JQEbkKsW71KQFL7hcZexkld9g2VYEnCMyeAxdusN9V/roZf3LPHNRsOu++/402LGEUu5b4pXj9L7Hr0Ua5Q1AKrpCbVDpvTXBRv2Kw+xhAW0twnc7DVKsFbLcjdatiNVlGELBkoQ1T0Hq2GW120cgPGgfW8Yc+rWUoXjbmWn8HXlc1olrQZWhG6c2p/Fb5P3ZedXX3c/V1NBdVlr5kbPkColYeeMEnIv+Aka5/PzGsRKHMJCUCpM6frcBFywIIrBMjglv7wyZyJIHjEZLbYRlb8bpK9b5IVx1vJ/fgF4Me6DWByzc5jL2Sxkpwq7kb8Bkw4u90oAarWTNK3m2U/0/TBROwOMiWBrRDTh8ebZrC+CLJQO+enHXVdWBzvY1jPJ+hnj0ziWWl1YBJ8KacDIxBugw1uWwdvPq+6MIrNWHESKozb0k8Fm03M8vPjHYoqBl0lNvKrSoU6IBUBBn5qAVV8jLrC66i4NER7ydODv55L0UarhDK/xuM9P/bVWMll/4FCHX9jwzn38NT4GDDPYIByvCwOejUaIdcoyl+B+18jSLmoWLHjMB1SaRUVnQvEBxpUAUie9ku+V7KTss9OGEemK2C1z1uzgvGKrkJtX1GlPPncjwakOt5rBGyVLl/7MgXekxW6c9TRWcqoTzTbHeWmrwEPqbIFJ5t7VhdPOQviomIKMnkH1YaYFLis2id9U2H5nRZ6o82EsC0BO4l27Amy/mJjCWEPZkNX7pKDW7350rIST1ZuuaOGNln+Df0JEZ0iag5jqTRgSuuBpPCg2f9nbnvnWQKIZIha9+Dk0R1hMEA+G8XYd/Uy0ZmClJTZwc+r7ANrB8xSNsIZ/h085ODqVG5HRaSX0hiFEAmSE/TP/EoeULa/6vtTx4sUOfkwdCSN4oUJKivSsGK10GN2e9UI4z2dIV/gs8x46zRR6ctbBpTpzf+5763TbADH0IutsKEtm9xVJkEf+zPyTRK6w04/UbuFz0BqlxhBuUeXNhiS4XKeG31NGshodvKfYQyN/3DNmH8/eW4jirvuu9MxkCZvZFEy4nUonvHHIZY5aetZ3dcf8sbd38ykupGW5MoU+lcoQH90DzBbRZNIGjiq9ky2R7/Q00VvI9ch5Wv4PYmAnp1PigqtP/woZYA9jRS3xnBQxZixY531PahqIt8jC1zESVsmkLEyLpwuBDeSWBxHiNW6H6958g0qyRcltfKCbGM6w3AwJXRAaCzZB6EP7T5r96IlA1O8M9khJzM3/fDDjHAHJv/w2p/bubrMXB18odXLTtdxWfgdkc3vWbhhoIfiKHq7zR2otgF32qpyV+PrRnoT54nRMV81QrfqowxD976OxyxXFgGv3QKaz0i1T6aVlW5DqB7EbWxAQkhNFpqMliKEJkDcKEmOCVq5ylnbSk/lkN85366EQ6WQtuXrkFP3e5xAJz4H+GToiVSm7U3UEOqMFvu4ni40zX7CEPWY+U1hDburZTCe+Kv9sPnetJkq2UfqVEuqcOpkERvRtu5XLLoaau1kxBK+yVthyox/QCeZkG/CJ5MiXAPM2krSY3jBxdxwWFLOXpTaNyFiwNR/EJssZkL5Pw9izJ8e1e6PLU7sya8udQbDr93zVsysPA8JDIegTkXNFfzhINf9V8OXULUDn3C47mGH8+2JziP29YquU59Mb7X932w3owNX6iT6V+ZkzBQVkkCmN4rakJZ3+uim3eNGoPOKEVVk0fjc3oUqHJDZjd0gcSB7H2GabfU6gxi4KcaC2X6/IUEI5pNWwGcXhuYVAxbLwAHqaEfLrQnq6zo/+7UVreOIgBDGyHhdGvry5QHiDfsVpJ9uO7I1Nv4U22mW1jh6/NmZRZ9oAmeirZTvpjN6HsyPcGM3WUhMcq+u04rhEAji1xKelPDRZnLZUlc6ghulrQ81eiIkebHxMdZ7SHgCiKyw1hzp83oyMT82WZw6yMX8+sdxrLipa1oQmakQWZcxbHtYQW265B6Z9BT7I4PSB5im1nkJNeHMZcBz5XgpYyyzcnnaj6dgm333z6827sBdR90ASqXPL/GJV49jMHUQU43GDH/odNRsLE5gLk4qeLidrKlh31n5YKUmGLwTl5ZvVn/lQPQlXXMSmWth/yPXdfr77vh2wT/rBiPj859iaI864Sz7IcGLwP7BruQXWE49BJxn2nV7hw9zvcU5fZA9+gUEAn6SetfVJIIqWJAE4m6CBoQNtdeoBK+G/QR78CGZAepdwqBIQD16+tCvdpts9jrfNf76NUk9LEiVm12LpqZzNJCCp5lEpXhUEAus4/8GBz3qnAFQIOF/rK5euhuyyZ5UYt6+BR0Lde5lbnq0SOfpOA6S2dvxKGz2gIFP93PI/dQAEJ+gpJ4m17Iz8GHcxlT6PX4ykq11EpZXrWdxN71iZCysUu1lUQeIu66RbKK8qVWiSKlhEwJ7uPniqlcOio0fackhqKcG6mbFJIMhPDTNk8LL5dsM5qf70SuRhRLbLNOkGGYqNG6QvjQk4nLBUUcfbeXHoPacSr+/AZ91c1omBCMx+Jj0Re2WPL+QqFlmc9D9SX7h6ffsWspR0QE8pGrMJNazEwd6bAHQY6pUw2DNB1qt/83scOUM8FN8+IhSUWI5hImIEgeSFUm1LwAtAD0IuII4yx5pWwxnQxq6SzGQ2UtOU8x82v3FyWdXral9PMCIz62seaX8e+s0xTLeFWofAt8+CtfplWdFf7sixbxUD7AVQLppZ4PwtzK/xhKxNo73eO7Oq+M00HgtHVayMLJUGSmFUZ3i55PfgdR5yD6qB8HtieMnsPgcSdbFH2+7XJDY69i6Yh5YhKZv/3xDl5spKiXQM9ddTJP/X43GU/nTe/WL9dMNRvVequrFRWchZ40S+xGDTtIwUghi97EplP5DwPGfKHwz/PrSNTNXADKdjFT4WaZRuQrRCFfqZDNX2mqWcu0cQ51V/mvIyEleWqzOkBIOS6In17Pi4SicgqBaZe4AoxXzqq3OeEroWxsojNs/2LSPEDeJBDmeqnBgVn2AF+l1MpV0tJNh4EsPB1mFAxKsm7QOwaVgw6XfwRpvJPGmUs8NzukgWR/onl+wkTP8i5xTL1D5dwyvTQ2Bx0RK2PixLXm04OXhbLKGIrS+DJE1ebO9ovwHXgsU8zahnBkzsiWo2LJ1pfV0A+2YLUKLtHVVhfT6O8qZu39WrV+pgwWxy+strU/b+XH5XANCyCdMeTnDBOqP54DLKwnAL3+tdQzTCMai4LdOAvAP6giE4uJX9GwtvSfI5IPzTWr/ETsdp9ee05YicnNBJ+GjBD2HX1Frwn3qWajKI6odcqPeOewAxXWtiW/UPr5B4rqz8mCwYuktio72qivQkBBoUJdkmvrOhYEALC7TKPJM+hLRN6FG2Vk3y1s//j7MjQqczyC7TJTk1r3K9sj7WPfDZFHacHEO03gE4W87lJMb9bI3kcSpuvJdz99mJjIkEtTriNrzTXHj2XapFoq+A49e7emFQYBpDXoOEc8w0tNF+/QOFIwMl7LZaSz2leJWN5tSAobpElp2Mz+Rt7Ns1KTHQPNmah7TxLoUQ0jq7p/CBIFYpho4f3tK440P/1CwQ+kA0ljGBM/Ohc5iCl/TRa+15OWuOFz+lyELMDyDVDQPwjuFpWj0MLDtkeYBWDwTjVAbub8lWiwbOhpJBsTYGyckspgz+x0iLvdSsvy3l4mEoGfw8l9+dxqywmvuKpwGfhSjvYR6Fbdcnoc/K19ObRAVEi9xkTcGY63lf9V4ZfpNHXj2MeWw5vI0hny3oIVOhSw8fyJR9eo/NqC+u7Jx1+zbc3eyqtKuMH8x/9vYvIPTgI/Mah5vMQ7bKzxzedTCo/8fIPKSEAWROOINpxmJq3XqkweBO3Jc7RWzyrubP41VJcUcvtIsfWxOSbgWfHPkXAkYW2nrahEqQR2iqeQAqAckSgCOSFJgnc/n85Djbm4phfLy9LMZ4vuS0py6DbDfPxCooBXfOf9p8hugf0xqzDQ0i5K1rPCozQbkeCScdiF4LJ9OcgBNPSm+/EYjKv5B6CHueW9drvpZh6emLiNp/ksRPH4GVm5LwCVKwVjijLyetyH5j0hGc2GbcK9Haxgb3fkfo8fzsu9/8DIWyRKFI6bZcTDiuBv72Nd2UROizALvssvpeiOQw7+5x/jGOaMK006iL80gBKNkSWUb3emvuG4EAoVTiXKNxojtgBTD3nndFsHIX5X9aM9PUUwTERXIiR68dtsCYw8qhR5UqIGLdjd1NKNxphTgDJjwPpZMktPqTv1YpjxzHt1/3YbAq9uDTaVfw+gwQd35J7jdGLJe50A4gfll+kTd14rwUYtf1U4BIfL28KiLOlLvxdNwaeqmV6JWLiSLNyGJyPmTcKXO1gYIIKHyRa9a8bUrLx52mjjGJqoQO0f+NwJtVJttrGizrZiyEuivPFghBwUdtDJf27v3DGFpVaJwFoSVrg49D+o5VC3ZJYrfzQ5IV5SpEhZIJiCE2arU71CrfqFhq212hMWQ24L8UXefur9fi8Tu3607ao3Birnna4TeNUHDMDh9kSAdDPJ7Dh1YQsM31x4nsRY1cflAqJLTvHmyOwJMjF4BHmv0jNjwP+uHiAGbsr8wb14WvbSmcnoZa4pZcfRIlhi8SH//vQ03Q7fEVx9wSu8r4AhHpKbfqDxoAotPPcXrDrvrccu8dim7owOswi9yO4wC5pJrc6DeMFMRiziyaBwGKF3j5VdxXoAFYFlRGMNm/pz8foUNUJZ21vUUPVJ9vq1rxkMVdKWRIlJKxXdH98vJ+/OkOQZFDzDe545+qJqhFV6QbyS5GwYY5YVRePkVRIhDajwVu8d4OKJ+4lneIwB1lU71t5gBXtRG7yJQ22SkuTiP69ltjXh0LEbqfDa3++wrNhlbVkIu+GHmlEQMCpuG82/BIPByQJNSNKk30sVG7AnJy0scEgoyb+E42YJPxWxLvTscbpkgZACHDQ8cER7FnRUZjS3gx7ev7yw8LGPPzJnHKKhr68gPWAEzqbeyuRiPrknlqUVYVUfNxxXelW+VAIBhb/gF/C6AKsu7FLm/8ikoS99VDvUGUw1srmvKDW23LVqwe5Ua5Tnnp7rh5n5Hr5Q5aYTuiu/FkaJbYvV489xOglabcBUXmKPO07Yzl5wCTSCl3Q/v8JzxcTOr6ukYu86nd6jYrv6VO9sUeUgYhuYlxCguDIC/jUvIWw3p+94nNq9ofM3fSBmyXvsQM2B+afTK4l5o6jAALVYgkU24b27zlbkJWo5xqaZJI6aKREOIroMd6STd9uhbVO6KTnUMTfpO5hzHYxqLUltnKHnWLBka/lk30P/V20h/U2+Wf9r/FfqUxlZMajpelBbAXK/5mU1LTjWFkhKm0dfYgvy7DIi78c+7JTsB9deubMz9Etg7k4xrmjICNGQ9WUJuZWW267X8SC+k+aZ/+80GVZH14O5yyWnB44uiw/8HAy5qKZgUCqqhaKL4Bi6jR8A8GNhRR7qVditLAjGjP8PDqDnewtZqF91j036ungdbM9+v3oCgz0QmL5QmFTNl/KomzPf+SMPGw2Pt9WpiRjCpjYXjdP4YwppKq/YfxTx2ecioe+WXPMCArr7eaI35jO7LzbC9zhesJTVqtUe8zj5HWP+0GwQBnGViMsSvYP3a7MrscXQgn8F1+s+sxqB0Jn84L5FiR3K1euQu1+t+rCfSCPBLPTkINT7m60CXTzkCktpsKmhL3hte1b2H7f9JGp1QQyOtvpi7V0cGEfGI5c15iBJ0lMuZmvxeJeUtBX2A+1VeIg1DPT2M7lFseG0h5UN5Bdd9SPm0CdTKRoh0iwF6O37RVE3NRzX1rcJO7Il78TbTk7ukWFuwIjHW+0t3t1/fxMz7+JuDe25oiRUeu8VpKl/IUyTcHTKr528EebQvwF4W8SfrsbGcE+IQoFXZS3z2pQFP+uyX81WuKgC9fThHjpr+a+FA/t0A2/SMmNVeCmwp3gqZwIP5ezxvYfB2avK/9GdMQiY8l1T+D8uEb22u6FIZnS9qBdD+Sc2850IV5YYUn9LLBBz/MZ38n0jQEom/CAGAPD4gpXkhKeOsSphAQbvrFDkc/7yQ+sCdLoK8TpxAq9VA/ppjBzlGccvk0L2V34iCeya1NuAdM0bI4NBacLRX+xZ7ZSb4Efikv0uwGeAyFtJe1kSqA9xDp7w0lpPngyPl7Rz+vlU/jUkUbtAhcpUmLyVi9MODuSNy8iGOF3Q7wp/zaLUjkC46fdPmknl8y/uJTDNXwxlqknclnxu3a6aYnM0IKT49t8xYhXV6Yo6FHQNL1wgOyRy7Mtjkhgf/BjXdnIVm93Qobl8sG34TJ9sENhPr4CjokN7+nkMwz+s745BIQ+uDeqf7wHGKYCtI0wI8mMfpr8NAopWB9mxz4Mu8+w1VRuVPDvA9SWJNMLtXAbTXbjcOa9dNZl50zJUBmDUJ4+z0Y/HKc9EmzO8nvASGXzc+CphkMeyvwbh7K0GErb9EH2KzgQXMKHm88zgeoPHeSF+JH36Hvfx4UzqC5ZURHEPWRg9xAu3ITfl/ir7ljVMSstiRvvxDVzRJ/ufRJ8NRPt2Qmr6+qeT83VqsnRy/wbeKRV+/GZtYfB4N1o1YRVSp4RTXoS46YEx4xios99ONXxjE663cI9A1deUbA8G3rD1fMAhgdl2Dt06CKFB4sQpoYzgmUaG2GoYEA7whRvYn2eZEMIccnuGob+NahOYi0mG1tu2jARpvJEvYGu/tOoAnmLJVrHBbtnF8ngsfALGYGUkdgD7H4hH34qgvsVPgkQOWBWtGzNh0UiCwGg90ZOP+I1YGqdDBhEz24NeznrEl3o6/c6O3fGSCESUiVnhOtp6RMuHNgNsWWbROOv+8DfPfjKvLHdahtjK9RZxW3JpNrDtkc0XAZcjaOFU+5lqlo+8wrSS/jMui0lpbFCXKX9xEkLHFNuS8o5G8D+/LEiB8+xMtYUmFP3EXvAdmobqz2CgmXj1pfQkux96Yi2+p9FZ22Y1TZZ1jln/B/ouIOpRXTp6885MgiJidLPrmtumdJ/lLkhBh7QEqeIszub53MKZncHMkq7Qd3eb9xeWCHHv88xwpY0+pWis8InGMiUX/ofkLuqlxIB/kN0yg3pXHZRGcRigpXzM7GROoP57tXd932hy1DvyI+DpLls6MmG5A7pD77tjAJV8V8nZ+5DhXrLUukSZo4I748ZWzyYpaHyhy2h9F89HanCIsTS+kJbxFplChtZtLqBN6WouGsEBds/YmPDKSOCEG2oSBdgINAKhDJ0vvw6kMqtV2mg0Ol//vg1bQxEj5LYXGetmnSLrbIePq9l8sRwuR6TALgYB/Q366JMcilwyyRhvoGxDq9I9/cMR1C5FExo6cyzg3CtzRejGJOkcUn0ypTWX+p3VG2ym1cqFo6iLfHEndXNnBmCqFcQzUXe9RgNrFoAghFyxu44yijw4RAFbHalh8v3B4fFWQUu8zXvq50H5PCX1kwOqGeaJE4Fk61szelgHwr93rDDVP1zdlAY+R1osIRPxqRD/rGLFWDlyccCGlQkLpuWaBWtcymoErbUZWfPJsJc4oOPmY5AGjfn6IP7vRc4O5J0EJ5+cPpFv098jOA8AsT54nxv8sE5JNtXb69ixGp2oa17CViNEXdZ/wHz6dwtuVz7GzDISIzrmKbhoDhjVQYEoMTjkrPIe7NebdrSQ6cqbwIrrqF63UQ2+b5gUpotYnWY0kPg7TwqMC32ulPgqceIyjYJlXHcnhfjekIOgADxanaEBdAPEG0/XNcFJ9cs6c2+f7L803jPW0IoelDsZhcF1qGZ1uHR2O+5xfDLN9sH9+zcjLV03FOJqOqkkJBGI32tp7EvG+OSxWy19Tg7RG59Ddf2dcz/qMN+OefKSxC4xJJ7//JD/pFSplZ3RMZXRIAtGo2RAGElvcoDIL7DsIzV+xhcpLNCalUhC5VDMN0MthJutuMWOr83htEkUZ2/iWFoWXo+1CXcUAWG/XIqC+6vvDFTHgQXX3NK16JZlDFvCjpvEnoeuHbisl8JaYu44wv/b2++z2JRsLHfaC0aajZeXqxsH4SPO1/ppDuRguuMe4pbN0OJCAxkYyBPiex2Ke97Ak6hEzvla4tvocTBqIV6ZW6Fwib9ewDCKxPd5VIrjGwS+RVc92Z9aL9yYoAqMUa5Pig9lndMo0kZ17yiNp4GnCdABUZMoGl5K58JzXKSkkmDrMHt7Jx5lHIE1gXZhw2ELmyslAI/hOiJrOhG6nFGfEnYxmKIw8gDcYfYCAoO4poQc79olE8fn4RAMOYP7DMNpQuFXj1H2sve9H0gb4wOh7P3hH0qrjs4SdxGJg5M/BJC27AXfTgDsedeS8VeaXDaLwMD6cExsm03E+KL3YfzLZK7RiYAtl+LXPt0OogEcmqDY7KsNPpXRN3FV6x04QjFUnXkg0z6NWJPGan3Dfj6N3i8chc32JQ8NV6NqMcys7MAOa9GVEuT968EOK2rASUjG7/TnFpYVvTaZszmSfEkM8fXV4V8FiKyMEknujd0cA1/qP1svDn0MrlshilKoRxeFjYHI9mXvocApeKDXUgeEi4xFeK5Y1Q8Of1OoOD0DD0GinVGki1peX73l6vyrleyy1XNL6BuDvFUS7LlF0tszx+wHenVbDZI6hQE/LI2lALkAmJUNT63Js95j4l+C0o7eKWMq1Wa0Wed09BLvW6zieq2opbp6m/gurfqrmQycgpxt9acdNo2AmQseGlQ1YT06NTToL8GXRo38dLlGP800DR1sJzvbVoSx2eqZYVDQyWoWFfm/PfI+vRA2AiVTTYMYDqaCqTmoQ6m+UeJP/6fYhp+tho/2o00nOwOZTazkHnhaaHGliITqABkTzwZwtFhmqElXPdGThOsWDTxFCmGS4hPE3pjhI6suKZjR40M6+jzfZL9WGoJ4rpHt56O/ukzeEx4uSszrWZyzSc+l7eknsT37+fzmHju3FTtNiISewgkIFGdMjvUDKAGEvoy0AmundlromXd/4pShBhGbLk5VA9MIqbcoH+IbSysY7q71+Sz3afKTMBUsn6M/Ug+u7na71MDrGYOwj7yU/rfxWizkLs8UJ3epeC7bi9D8KHX1PVjGVCbrDUYBpFEMsTEC1E/9Nd2k4sVvjHufsMaBHGxguQcHWWCz+1fc2SD1kQ3gtD8/SZl9flZl8R8o2ZEiltm9SK6iiY/lj0cQtSKSA+ZEZ754XKWa/SwGkzJ84CBW1I8UGGqXZQrWJYGJ0PpzIR5nSNjcwR4S2V6zjQW4DKQzxLZhrp6sf29fH0zaOUNE/OevYUIgzPv/qmtWWkyI/JEH9rfRzFTUtZkt4t2dpf9+yIIAD4DrMnJquuREt62vUTfAQlYqcyRf+ftHL34/FpW3gmJDwaqfTpif7J+RmGVCN6+TKrktX1d/3Tj4D78qVur8b13t+t0jd1j1+Ou4ZA4hcrTAyOkqT3g53C5MRwu2m9Ocf9xzfCAdm5FQWy2nrq/iDs6GiAp22fybT8L5ZNokcKyPSJRnF9nVErNfGQsWMK0K9M/RHguw1I7fFseLUkAE6nkiL4zEVollyXgmLvTipTekKEXLTbL/meFDRgTYmx3SHNFAs2kUSWWaUThFb2dzMUZQp5ygm7O7BIDtcPgt9YoNTwB+Z/IJL+D8Ao5g4gPbdPIrA0jywq2MwSNaHxml8vlrAIaHApk4+Gb0Sa4+oe8kffSBNzMdRn5XN6eRm/JNmuVibCHpBBtfZfmKkGpMqgGoZwqo0n92PqKzSL/zaApS4vZvMSH5sQVu8KPcwvGsYm+DfdWq//yr7JlbJVXGIQdeQmWaIuy6gaT6Rw6SMr0bijfXmvx9w7eOToTzcMfgQgIPDE3q1Xa5o01Gm2mlh8rsCH7zGMYfTM44vVsofR1MC8xbfYgEtvn8Yibyo+j/9IvBqYkGF+tAzTfZXcUeGypp/pRX1CTbYMIQSPxrHBn1kR18raMATD7gbWX6UzXJnJYqFW6P6jE21FS6iZAwJzjYbUfKMOuVTfhzFJ+egx5ddD35qIFvuiGnJ8Sgxnhw4hyK1XLT25uOjOcwKutVSIlhOJVCTC+RZPrG0xocllu0oIjTbFTr5ur0GxTkGVVF5YnGcOgENupoWVd4o09QMNgg9AB2hGtF1C22wgTtoKqus7MbeqeAn3vVaI37T6xrAWbJsqBtvZ4ENMxHebWUD9Lzm6n0hM52kzcKxsKGkI+RJvH0ToHk/MeRhQ41U7VxFl8Q/EitMA/xTnwpEFAmKXzWl8Mm8XpiVEnEyl0zGTUKTSByENzwIS3D+dbmQSGC5xCTTKwE4AHf5kpGASeSH2YcpEPIaTBgYDjiz+WudZlO0okwE89hj3tbcuCCT7p6PY8aEU/MG5kxyG4clokR5Q/w1BJEnByz8cdD463WUIgDyVZ9t3gGsUJFNAXxhZQW4T1ABfK8vlRImRWHQoCLVB2NTRKb8vzVmJA3SLnfBJlowJYnBN9ybT5JfND8/woRxFL6rw/04uq83wKEWbo1u9EgkDGhj3yjrWNt0DzgEeCmdZ6dZnUzXWVFteT/7rf5j8INx4BwQiuCRG2ENhXhoPufrbgBa1zvakHVeXF165ZL+Kgd0zk6lTnqcDRhYyNsNzR+Mg6vM0VQsiXcK65bu+SxTIX5GKm8YisGY0oG9htTKlWi7orquM1z7HCsUlRnNz1ke6/hq0YCdK8nZ8Tp/qKxmjgDacxdZ7EP3WnpzU+Evq+xEKDjgrGCt5ixLKs27eFFBCrgzs1w6uSagme+UtG/3Lb7IlCyrLMoRqG74dIk7ip7h5t4br+Fq2ryKinbLQjR15Z8V8ovQ4+6EROTsKR5ae8JafcGLn9h7hK0HRgZ0qxZsmhUd2zhZrvI3IlQKBP7sbsouDno5ne0WZVVevmgcTG8sV/K3H1f4DtXv3yFi1czyXtzxnSKunzJND6CC9+FlkBwdHW+7BbNS8T8tkTmOTRCaY8QhZh1sluW6DeO0z5wNje7XwbR2VlqL1JASm2Djt11vCcOj4UjoAf6cAiUgeSLswprOO8/UEFfeOWJWRHx+C+e/ANnmxpLluExxVq7FcQOREg4WP3/Y4FDI891wJLwdr7gAG9Vd8nEgJdmmysk7eHn/e9WruHrqGzIztlNBrmN2TzcpucjwpH2whP7Oj2KoDDzmQ8XwNm6XizUPjMeAfeoJ+ajsojWPNfM8YCapvovjImfePnCJChCg7F8ZoYuQX+//xwpM2wIoHgXcW/+C9mvQPNmIxbg14JcgO9Umxmv2YLY0hlASSzTBHzqn2AZhHuyxYaO6SSWiqvXo/aMt0r77MsuJGK+GNy7HR7SUrfChe0pCvIi4DH1IT/aFKyjZe5Mrn8eBGwGvdUPXbmWwStCj4K2iGLUt5peZWhgivCvUej1T4BkC4McN0E/YfxY3ecBwqOP+hgcxV6fh5ZgawGiErOuCnXZRCWmfI0wk0BhHxBxiVUM73C3nDBqrmru3N4HgJSkS8RWHRUfmFYtddKJYpXBp9zBxBbg889z85msLAxB2nxZQeQlHXD8ox+nevMgRRRJPy59/5BVvg7HwabppQt3QhJb9f1H6UcuYyhzMCXv5ne8hUGSOLGbM2awnbHngoM4kj3Emq+BYT4A/+P4WVZbXqYF5W2AiJ4PwsVm+PtzI8hSebd8q8+pYYCLSaKpsIwXrZxasa6kH9B6Bh0V75mnpgfbKV1t2Bg6le1Rk5GpoGOJiNIzPW77VVm4C9i/9VGhyKkiPgkHEbZhE1z0Fca+xgYwwc2bveJtgqJn4jUXPRaEdhRAGOc7T1KdcfOZCOR3uWgQn5+DGt3KErFIRz2s0NxCJBU1cdDBWJNQgwTJx/ZrzEKPBkcde5GFjtE7tdySi5wtNMWDMay7E+yssY2Vt1oOeKPumtGJaEgaFG9QfEnnnBIzMmzTK8TldGp2K4Fymw550q8McZPDPzkMJ81tQui8wqG2/LI7A8RS17Vf9Pecbk/AbKlPv/JHtIszkRn1EX6YsXVFThAMZG687dZm6yS7Ys/HmhwNSBy9WqPiASPYS16pA8A9NoNFoKtHkErpEVKqfWrrkEzKkJ56S4G2f46zRFslgp0h8p/HrBH+/U34rBwjtAUMjckItcbCdVkVrbZVwEitmhgkidkjutSyYWlToc3BkPgfvgPTc9jUSlXA5vMMH2WC7UAMwcYE5tzyIy0EU8Tlyu4XRAIgwo8KWFQF5oUovLUvu0bqTg7hQiKFtk6Jel/UVDrJ0n4iZOGJYLv3i16kQoIammzVnho9hAiAR2xcRKrWf9M2bR4DMl5oVAserHbRNRdCjV7x1xUZe2mWZAvFyrFmD+BRgf3D2BvNmrR6bDFc5KRQVthFnmjELy8sIQryfXol6YwGcO8VQxtXTAXOMnr+ybzljEmW7ueBnUMM0E6kkFJREOzyqRgm0AFzlEIsLNQyYUjjjLFDVjS8oZjtpwHoqYgJKz7d5LG5BAVKcNF3Jh5QUKN92Y2u6DQztYfv1oPOeBea6L4J3fSAF37yNL1oNLbTGjM66e1BBXqlsfpNx9B7pjdwgt9mxB54SmF/GZ4j7mKD/q4tVkQhV5PeICTuwecYZS7v6Cz0bYOR/5LDH4ZIBpjT/wU62i9qUxKVNZ+JFBu5jStP+EaHkX+S5ri39XAfFwarPvqH5e4vmoXr4PIypKXk1aDrEr/j6Hrp6ZVGA5/IZaThsZTLkMxwwmNB+IYekvf/cGDS43+6P6TveFuCbQQABkKJ1xkhQqizdUC+Q2cbiijxrGxyRDt4Cfqnh/BciEhyOT1c2f7v5pvUn+J1hkgDZ0nubMOANsQfRwvy2BAzGcRoNmDdfYlxLhiDJygiJ3ar5EWEfw+d8kJzVH9jmkxlt3Mjpjr98pRuUMJxXujcd0kX22/IplH11CPyLThwjyhD4vIhDo5cYtWEtN/k3+9UtnDbp0TYIM5f28AwQwkziSib3+IV8k/iz+OIbH/YfAb+dlCggrBy61inMeExZcc9sYYHHG5Li8L8dVRTZk/ljWgq/J0rHz7WmMQbEOnPON4Zwo73gOqePrFcAwGNIaYReUOHWXl6FlGJvTvBI2EgOf1UuOMhXLMSmyEu6Z/rbfxsT234QOO4HTe2d4b70xcA/DPSuXJi11vL/Z+93+6jgKr5MRl5VY6fB3W68GtseJCCYccYTYiXvByY30uGibjDnLsmnUIFbLyHOuEfFRq5TzRdPEN9DXDoX6RdNnWDxtERY9nnwGxbi5XSSdKMURk4lcSsuGNxIYJE6DahiQV/RmS+pY+8M+7A9OOzXTVVioP8HNJ1OewXDTlNLmjxJ0xZ9dkiazWllQIPYyBQELs+OpIcsopbQPX6EzSt0f1mD0H0gxdtwQ/cOSSW2rmLPsU1AL2HVaZjV4QzJIbHyLdrWkQtwblwas4hl0/jv1CjnvnExgxgIRlFhbYDnO9O+ZITJPeu050flDTfaCdK4zE3nLKPlhvWfd8/MdkYGSLO6DRoBDg3QpCv4IQQonGVGZTj3ZlmMMaa5Ef4EUKcgBM7NRpYyhC6nhI++1xm4mfb9G5CSHDgOJGZiv6fRN8OvOCn3gjTw/9rmXO8Z5LXV2WbXwa0Y0lFc/r84PnMTk86a6FV9cRQt/ZH2q0WCWOuBDp8VxE3utnSPAgC9sNy42RMqEGKBLmDys/sD8KAJlm8qyAMZLNVD8qj/LQKm56OJLeRCuV7HbL5QiSwiWPrJMy0qLID3HHEVQ1jZBvrfns52vlUW5j2/PS01bv8MussbCyN4NBM7fVG1sWHGyYizmdQ3Dkrlhbnp/9uvlunHY3WthDfmDjrfeeVoF3onQx5oDavU1jwSu+NSUOTmduVyBjd98KnevgcAAII++QqJCQAnJTLLsAxDm52j74QPDA6hpVB9yUcIOZUDc26uw30YkQxYa7wyCbRd7lR02VIFlo6x9MpLXosf3jGf2UMulkEk/hjinV5iVVD5lGxKZg3pcZnmNiF9rgMtrldVsFRNHpiTNIWHE2BRX0V2qjrZXYpuyV+fMsNiLfrX5G+gf+X6hHDoATOyQMRYbIZg7Mr2vPPatBr7dA/JtiFblNUWasol5B3v7GfhiTubBUIzbTrOKeKm+7DB5hDTMir8wARaWIbxXBVhyt5OShVIjgtMwtG5+d0mOwGL+bhgm+lzTZpiqgTCIHHVUEbaqN7iL1CJoJ4k0upDowrDq1UYuOC+T263xG5Qbg/h/sAEHB7Y19ZJNDd3tbZiVDaWQAYrsS3NcmAtt3FhpOlrfJL7nKK8APV+o+bGCoO9cnFu9nTqEKJNAnvqHH3UrSkFJWIHr19eYr//QCh80o+ZFul809nzfl35YJy29rgHhvqxHhgfpOyq1sFeTiTV99OIsmfBTMFwJI9LutA/rc1Sy/i3mmnApl36jzYiYIc+Fez8xVMfbWFeTDA5QLR13wj1rjf+OBvH+62zc7R0pp9AKAC1BOFPH+wSnRySa81EFmArtMYktCn4Z3dC8wuH8QX20k9/7pqz+Rh2NPVrghcBSK8NHfNfHe3xawbwxhmWA6Vd17YvHSO3V2xLM36DLNqFdMCkE1jRxMZypmF5ngcDdzaqc74PZDfezZS8jrlxDR9qhBpsZoiTQJ/zWAmP0n/mZ8jINhURlrD0jqVHDL4Xq4mqdzz4haLO7TsKrMOUQdoHWq/QuOpWFTpoKj8+cs9HLG5gC54OjPuiwaD1nr49uBVgKbNImVaIQFt4FFQAnH2aNonhAERBy6yW9ieCFE+FydrX3EhKwOvdyd0H/8Qiy9sd/rN/vaBF0xGgNxvZNTlnCzABTWRi5k/xIB+0EH7P8KEn4xhn5QezOamdiBHJ4POUYhHmQeX9iDka7DF03q/AQ8tkne2ixQF/NRQH0dDQLSLfo0ISUUMUauKQjMidoPDuwjzVJJnmQd5uq76+cGESIsXltRBRDPYKdsEcJGI/Exzgxk1TDBXIPNc6Ng0B43vpZFiJmkEsPlNPfaW5A0sJ2reoohaLK7B/fu4kGKy2otZ4YzExPC1o9mEK4Kja/dg/vbH4cpJ4wcsopABO8OkjLqKlO5mC9sgrL48Sl63dnkcSiK7X9enJ0BDkR0djk4JpLZ7f0DWbXrtqkBKAj9S2ZXl3zBUrGvk1hwdMpZFUehnJmOtYECuxUNSCyMXNzezTLFne5DC6MOT/GRgLV/RjFUMpL/fcSN00PZJdmpQq27o9K/9UCf7FPQ2MUDOgIEpU4aWuzqOxVQS2PTuO71RQFi6UKJstfbEoMb1TGkGxRGVQQ6r/0XchHyWOG8fsea3PPVI8PUpRsWEYpbHcD73D5pPCsUqiUvnf5Tq/flu/KpTAdDk23ACdC9MhlK0EKlzPRrmcYj1wb0Q0TyRtPtiGpvQwUyGdMjtfEbk9ht8cr8/YuxlvExzopLJ0ujXEgj0RejZI2lT7DUqdlim+GYk7agUlgTCqHI/7lMfbWAOX9d2eGpxXo/O0uXh6efB6S5Cg12Hqk9f8tEhJCzGtcRtJ2dGA6h0IZxdeHAZrzaJ/0Zat3QegP/ysnzXGsiVeP3iaaPqyCturMjHxjZ6pzEgsB69nICGOlSLUdqVR/zfbhF5W/LhBxsSIMmJLnYiYcImfpApn7/1pOdYMttJ660ZocVWPk9l7aW4fPq1DqX2zYszutbgPugsjctADsWlTim1ivnY7jSiBRvMDykSb0NLDShi7/miXhmAi1BVgL8MKpyKq3zIskSKadPsvV0wWHUzx1EE2udYmJPBjOhy2qEso305fOsr3XsQFPTBQo4fRkREHDTGRT5YljseMDgvHWbTqdltCe2tDHGxS43OZawJH5lrXWr7GPJUBFxFR17x3CTWk6OZ42YqT0jmFdPNzZLqO3AQLvRd8VmdjKh1fFoQlaHruudNnxhI0QHCptGKUm7rMnoaVoZx/9wOK6k9x0wDUltYxRVrqUvulkOPkCHGSPhDzDZ98MuMCW/MSZF09R5iqOTddPawY7C+fkDlHzTQcTCnqiN6GyST9x7I7Ulb1jG6wmD2i3Sn0E/mFeWCAvVHk+g+d3OJ7VBXZz3oQG5Yk/ck14Gq9Te/KU1JnUinTPc8jQpjWfc0XOMxb3ETdHx2Ui1xB71wNk518jy0aEoAowEKc41DW5ZqMCIQJd6StPZiF/UtdNeFF+RoMcFNHgAxRSP8CSvb9BCZ57AgUej/+reh6gie8MV+QzfdciUumk6GanpIV3n3yOucYrbfJjUn31CiEKfaKHlSzsVQInhx4NBXEWOp9WvlvcG+Uwonu0r2pe2ZKdEimIZonuuSQ+W7kWHPDaxqLVL3LZqt65uIuiI+Zc4JqrKNW8IUx5Zh2bOcAiUTQYjD0lWNNfxHPKfTsWyvVE8EfrKupK2KX2yUZC7EgFsJqbSyg6nMNMm7VYQWwcpZ/T3+OATyd0ijxss+djr2HqLU05LSjFy+nC6Fik2fVcxmmKPf3f9oHi6dc1u3RWuo5jGhTVKUxjLvXayKGsgRnjhJ+uLl/o2MswzuDRtvNQtVTd/A7Gqe1e2Q8YTmrvHxZqcTuL7mt4KTji1Oh5Y+NT6chgrQTfCDq2/9Yz6sIQ6FR7Tz/AulkVA8lKcPVms8VEXnQ4Loc3/uTsIFFznL7wefSBS/6mybxpUml+p6S8BIjrnISst7YTCUGA6PRBb2JATlIvgbQMpLvZRVOfXfhhW75tXrQ97X2509bFgYSr+WIjlRPJxTm9PfCY6DpSOHriKN6xyVwhS6+fBkOq67WlIwt7RdWvYP2DfwyZKSlxSUghIBQMHPo/eUGVfnduAAgKwrKmQazG4X17KFjo2Hk9wtmXBJOvzsAMmGpeBJCQJ2l9xREayQK8HnBaxukaPsZFouu/5I3TAhQHtPNxcDL8yyieh8cm91JHGQbnQw5c6b/c9kXkYjIdJtAZajIF//0BaBrpn99Vo0YM+nIY0YyHwtngWjds3+ZDg9SQ6DmrlHVqXkM272ya+VDw7f8kG6kIVaX4ek8iMGv9pVpoIIY0nIPQOFWTU5Da+RZfLoSG1T61S6uvELj8zHY/OeqtgeIycjCJtQ5wkuQgv9tYjFZ2cCyVM5XCJPMok9xADLcILnqGwF1EXNiyuJ3y+uzeMI33c9C267/oeliA+50b4pExypv8M308qUoETzRs5ln2dTTcMAL4yLiplq14bgDyvXP+BvHTaMjK1oGoGuQMpSO9/LwwaZcTQCTeDpu71TOYs2EqGY2SlLIn3CqeHzGsy0vmyF25cgF4PiybUO2/UWPAaRT0FzFFPo3lMOCqdwP81wzcf76bR/h426dW4gw+gtfB6pkTT0nVlI0LNDS6bbBM2h1jvNTXCCbZn3ld6iFhrl/uZrLC1YZxSSVbsY3QYJBA1HsODo8jix6q8KyZmsl2C69aJod65sO++GP+B5cRkkEKk2Gqj2sL3BxHGXksoC7fIpe3Pe/PTEIjVzhOq1CTZ7hLmUOUEK7j9OS0lNHhVDVrxv6T9edcYo2N/1uFUbTV43rFd47h6w5nvOpa+ltjFWvlXDsnh+HeqXNxq0BcLP3OgQ3ukr8i/g47oAH6eQ+toPx4/wV4MMJUNoq8w2tTHPIQKAz2FsbPG3l6gl3a4Yt9RZtTlKAgrv98djfJ6tBzyuUynO2WkQvvmgRozMz780THt7hZiQC5ym9u0udCby8qeQooM8EF3C5lnksZe3YckgBjatPrtI/GKhlxq515awsMNySQopXu/ElFEE0byINxupsZFmK8WXPHkTzq8bQeL3SCi+nm1j7u1sIknt3+hN7G4Mo3zwuWoP441/iQ/iP+XwaVN6oQp0fxXhUzZogeuhOqF4IimgoCFQv87zednzP1Y7fgcBstuCs5HNOb6YqdV1+kBKKjXOZxcLu2vXERtr0k9qqDtlFd97gFs5Y3QlNoNrddgbm4cL5ojwNqs39URZntDvCpt58b7C/mryMFcedpH/A+izX9cvvoPXJTOS+iWszuH2ovdr5I42TDWgP8w3N/Sh5pappuWa7VZzE9GYiVC4Yk3pwP5P1xQ0QHcT7oHYhiJ5fqgT8jQsvGGGrRpO8a4tD9rtYdeLDmZiAhfziYMHL659OD2mTh1FeHcEPs3fnVlIGkaE4eFPqPcMe5++sJrMk9Z7+i3foIbQxGfBodjgj/jB+BtRoxddYtjK7lgv17CxA0IP0FO5khiNFidXnXAmfO0W8S7IbaE2LTGMD8JV43bdiUykjFDzchRubNA0F2HdSL6yCNXrWptz5vmeiUMFPda7HsYVydnOTKldtK5lT07qikOEnvNY86BEsf74gNnoOw9QQACjCd0/Q0Ii9+Nl8ieGhQSdxWb2Ux1BoXWEyVQ+7kWLzpMawYsaq6DeSzvdTZdjvhxXGewwcKb5u+q7/ZRjqVC63IsWg6GrNpdnPOyVrqC1vQhf2HBBeEj87BUHl7QqDfAninDNIqHU/uJHCzOUzkKI84WqN7QF3UrY8AmxiAphj2Q6uqLGaRFrF/fLFlbx/V/0XwM8qjwbbbkpa4vLOUfH1sKvjCmn6IWNKC0OjvCRqCkcOK+IrzMfY1ia61rpsSxPSTXLa+HGntlnUF4n1W7PC71EGenpdpz2RFsxXX1cUq/e1HCXlWrL/P4Tqu+oB5gdyauofnzZ+sOfOFpQRv2ze9jpp+PnthQL7fInozcHlKctDFGCUGJO+era3dvjBAFsmm9pp6612OSvIV4bfewzq6D2zFN96ZKNpUdhN650/bMWDlCPSXmJLCTHXBLIRL7x4vYIoTOQoMMqfgXamGPfUB7FfHAbtd3597Z3w03cwD5FVZRhsvJMY+/pFBuhCLLxNUJUyEYh9Sz21/SBcxYvWLKXLkL5KRXTq8ehfg3m4KACdpSZ8XaD0rouuAlQaQwna1GQ5XVDJXM1Dv2Au1LV+oi0m3nutIZh5JEHxwMJPURM5n4rtrCsznp01cNsKkXh30O46M1HvXFV7ETmXVohppHCk8Q5S2HElDlHsh/RNKlO2C3UdAJ3uRctOUiLviC9iO2nZi6DWFKUxdK4NzyY34PB6nsRWIMghZ767aOKHEj+srJmAOd33E6ei+pXWanmdSdjTpD0uZ81+SEuHNRMp0Ca7iHumBxKLNxDXTaE8mVBmtHLUriKTHN2L737WBmxiJlQcEurN0FRcksUOnLOkoqaq+x/OhtGmUDF6xM0nIxRgi5znVNtRyGyIZRMI0DIo8B7HYxbwzEU0HpimAZTm1Cs8OuuTVauhza1UlyEvf2wW3YE+idtw5S+EgCbHj1YCCQwUFG/myyTJV/2RUMpI6+tuSTUtwwJcqgtnYoyIHRtQUKWYyjEtAoP0TLsQr5nYAHSgWcIuyn63sBlzy7ynXY00gdGruDxiNt1H/wAXW9rYlIidnQ34m0vgZjAv04zSdiweUb/vnLARgesab5C4cgLcrUFmGvOH+XRHAMLqHTNBo2R7mxuxoS8YeAcPRXW0vy7KTisxQf0wF34NFZCwiftmolFRr0CHlfwMPnBf5y8rG5ZFiThq9XL7gBmzaPsbMXS1zW06TBXNww9zV34v6DnpsVbzhp0bo2Wd0RGmv3vITHlW5YKQTPX7RuL1cQjxVrMK45EC9T+Us2PC8WqZ25tEiX4xOR6IehcszaCqtv48Z0t3A9fzUOGmCcFjOyDBimzDUSuqcE2EJ8f3C4OAG1H9EO/fBF2MLVzKPhlBwVf00uikyneulXuZpoYw1PQ6Dya6P1R78yj2tCOM2KVsmopz40UmGrjepjHRRdZLDvJS0NdL69eTRv+IW77Qt96itJ5/b6LUIF9twS9x+36ZECrn3P2BnSROon8oXS7RTj3cBl+5bhlhFJwzHeqLO4NODqKifGWbMe2+AQtexS6YZVPLbNI2WTLEIXugWb8IvmNd6VT5zBPPu5oxAh6ZjEXbmKu6yjEvygaPR6e/77yLRglH0lKuCmVJf3Fb99BCbSNm2BnndW3DwCWdXXUYkiEvanv1cCo2vJNpZW6802DgvtDqIu/MNe+oCm4rgMYRNymredpBXSI9ICBGs/xEb0pFR+McTkMMWnsbvK1SuwruuZi4r5L6RsMEDZTXtFVru+HveitffIB9Kdugf1EmKQvbzJafbewkPmlquuu2eqd70VHFXKcQTWvImC/Jaa2kL59hpxLIcgpQXgNlEknQJ3lCJlncSn68w4shr7J00o/rkh4GNwDsYhzyvNI6bwq0vWf4HEd7KT7njALKl8fi6DRLc6qYq72VqFCN92NTFi6NMAihrgh9t7K9wSrqUxHBa7GwZUJbd4QZeNceVBymAo1Bfajhk0YkJ2yq1dV2aUlbe9lzKK7Pi7Q+MjcRjKiOX8JLv3AG2cfJsfyaWlaxSAJXLgqKJvUZjOHVSg8+cqcB2U32eK/ZKRp5RmmYY3kV5EbjTBznYaQ5qD0yNQFFRV5eRoxwAnIS/6FQjcfr5cH9GGAkcRilqqILae/oRyF4mkCOTJJ/1WxTL1zra3s7h8RYaPKhQKEeVuJ1H9mXUXDcAX/H5O9mcaVeus7geLm5r5Cyuj/Cbmwx4s7od3yWmaQBb3GJoTP5jy9AHFnz48HUR1oNgUCKBYhq4V5utA8loEFonarjiiIpIuLTsSv3Gtdbm5FPmJT0Y11Lz8FVQWG/tmWgEw1G0TNpia+Zs0j+zE74yPUdr+8JRRf6FeDSCxL10rOUwlRd/GVCxIi/TtxyysKtVcMW9ZMzFiqHzqyWSjzvIZM17KGSsYjdE/OLfR+FDTDNw3s1sGDbFMPuY3vVGR3C19XW3+kwptOhQFUSiE8VzD/Wxz9XZenoBufgYu6jbhPMVIeMXgt2Zn9CMNym7MXPMZ6oWomuXt7k8jsqwgHQkndgfr6nKqNjnfEmPyfnkQZm8PnwrklcEkCMuuG7FMHwQaznz1Kj1YUffyJahrMDnJ/LAgcuX4CIHgOVp32N+aVkl2KfwoUG3WCvRwIAzAzqSZ/79nmVrrUG+BGR159308MtdhRnnZ0IjmOxoTPv81805rip5W8OlIi1bvmWEt7TN43LakyAAWnlfDC/z/Y0CYspQTrIno8/2Stf5EqFRdmTfnWLmGZoqZImEN2TnqmKAlEnuj3BlzmF8/0etuDwzWh/LyC2jxGZzPN0rBdeFeBJ6QToN2UIWu2xZlATbct4C/vnEgPenEOMezMsDezYNkjPlb3qiGIaBW/VwFwcouIyBTdpjRva49qINmFtCz2i9WqRC7mJYmZ9UwyxPYHhSuWTnxr98y/xYMdupmpjSu79dY5B9sdnLkvF+qX29Q1erUEwIl6dhH9GOpq3bSa4TARLTkH9HUk0DGpqdG9+fQcnemJwxLWL01r3LCipDZETO5tCbK9Z5LG9Brq2DdI70RmFFaCNY+Bue0HOwom1qig3hn4JhBI7plcjodclwVvt4WP8kWvTz+qcWADb9evhcg8by5JsrFToMl9DNh81fUH7NQ1u9ouu+iXmMacjvktB218SgmZAAplxcvB2irIjaWo7N2DMrBMA6OWlOokbxkRleh4psxQkJcZCaEM9Dyz2oXhuOsHRZbQ0w32QI/xWnNumJEovfAbYL9AkdEk6jtndTZ8RTjSRccIZo9sD4LxvVlsZqJo9pqUsTx1m0LKlu9QewvAVyZaUoyQCATV4K0FNTGmKuBVFPDgtuzv1hv2uRbSdBZBWTAjsZF4i97j9eNo2kdBf3IktZO0dQQUa3bL1uH81WIUF58WEz8GOuygY7a6OC+w4nxrUkn7AYOTWRXhC1LFF0DJnNm/jWhgPwFb5Z0i7tKULYbO7fn6grZbUllVA0bzgosh1/btR8dskcTGi1O5qtmCPYzKfh2DQGW0I33gaMh0/p/HLDticQ2fWr51MSjGhn5mtVDDpXbNikHr7/ELnCF1ZNS8LxHkMU2eZ3CWedr47eQpVeIHihmBu9J7rEjTf0G0UItn3aGx3EHOPGiCsOUmf7BwFIHO7oUT3wgVoAPDrThQxVEMCrVlhIoQPw9n40Ap8yQszsmK0Nc1ovLfQYLkwrwt0Cd8rOwScrcCO+CWvvcXxqsFCK+ApZ+IUDYj4ZJ0vj+XRv/ZzffN09VKNgZGN3yU9KQjEEyMKm++pTjBHb4YUhzECCY3HzS3hV1OYg9Eo8EqH6QUnZ9yWzwHdS2JSv8JpdgK1OLn8brN6tW3rxsl9YiP9FPJxUxHJhPS3iR1d2onkYsZN490RXJXKRwZGprWEycJ1e52C/PvM0i6c6fATBBQfQX0aNUXF+9laqkxOVaysfg/etpt83omEId7JYJqjKNqZ4VkJS5Ad14GCcgAtmN6CXoMnFPxFELoYC6/4RH1wj4EttWQUIKhnaC+QrOIorS6DzqB+2jkHjKG1F5L6kwZA7uK6jREUDzev4o0YAXfjgdv3M8t1G0WwF8lSReqKw+QuMARtqIYxocdgi5xhAyvWuQEMGhPig7P1aGeFBPrW9/43F/w3JBbN7CrGcMTzugR+IlE6pMjusazIJWVEJ5lBdTXi18Y2k5k9JyXBdSQcSg0e2kO2bE3Rk8OBNy9UndHQcNfHTsTbJ08H9YVPfVnzTSv4Xt3Y6c8vi7CANjS3tess1GeiYHtO0ZHD1/1CzoT5a1b6K1Spl2VcZ+4HLw6eEL/ZMSHC84R8TeLQu3832Wctvvd9HJ+6GB2sqV5Xnb6IREc0bn4FFvIZmv6WbSHvHKQc5ca+P8vhpD6Y5qh3qF636334IWhUZaSIlXAMBUb3rxZBJ2lxxiaFqVmfIfohit4xGfnHP8uQ7RukDBMQDc02mRaU1skurT4S18SIkhBwATN+P7RYLobGNE20eOhHXscMO0v/Pb2PxGTuL5oPzekc9Vqejlx8UoWkdMHKRpmyxBCRW2xwTGyrD9Ot8lSjvFzk/QgKci8VofSiq4P6X7n8oQqqLCXHHgeXZGwpsFHZaBu4Dz4vHNxevcXtkGxdKWhTHi9QoQ55drKEkFdbIqk58SWLSdXdjLWmo2o0I7zgsihZB153ZtEjR0mkgVGXW19wie0/XkLarwrO2riWP/rxRtmqq4qZSTzeIum3BuwS1FsbWbXCkjj1t3Ch+4Av39hAO6cEJQnvT0K9KddJ3CKlOPGVk5SKmFG0JDHH8FqqdVBt7bo8ahFnT7TfGn8SpjINQcAC05B3mAMjfB4pc6DkLgBKCLYrOz1zOQ1GWQbz4qLzli2Es5ZSlgi5UEF0Um+n42CJjldlFqf46BxUM+ssGvkAyCzhovi+GZ8PiWbQB6udbycDQQOqnyVgFNGnKzkoI79C8zStezSoL0vmgC7W7SVUo1u9NSvXKBKTQHcQY+39CEjCzq0eNEvKp0w+DLISyHyqAuh0+CgpS0yELvHj7R4qsqJQK+fURHUC84xBc46s659uNTzhgG1qgn1DF0PmRbBCcB86Rm/rWU59+tCg8cLbIU1y1mrH3ua4aCE+jF2GH4DKqhXiQBChDUsRQZU6jHdUCimk+iJvqNg/c88BRGfJxC+qMz2DfnB/7tNi7X4Zd6slFKVHSA+c7Rx8ODWtiOFqn5QptCeDuSc5Ms2cuepCuRKe9xSvTHt3gviRHNyqE95zDsIEKrL82xhF8yJBblATp0hm8OGKoBkU07Ifk4alUXc4aHKn+jIZM2P1EyU/RFoaWVpn/fiBtkUMcgHauMck9DjtVW9BJVZkoQmm8xeK5yU7P+PHggLz4BJZUMAuXQ1QXbOHvu3Hia1Af/jXDdNOCe8TNX1FtDNzI2kvVEKZGKhN0ugJyy9wNMWiRI+GycIdQC9aNfuGDNxr4vfgGBxRcngJsqhtWN6mZvzUiTJXXG8M5qSc3LsxT/leVZailjUDyS2xoMgnN8evEQWRxv1qFAbaCPVvYY0B+LlzAqocXjABTGaHD0EpJ244y5WcSNgFJVDyEgtzqpvjae126EytGYILkTLN3lUpwahzLoo60lyQ0kuT02e9DKViOFUTwn+g8HliL+oCqmVxck/JJUFKob4hVnlwSwVefyOLHJJ7Bz0bgzzD8nQ0zVpqtg3/Fu2uVgjtGmNaZTbM1xmz8DCnQgFQoNnSos2rfQxNYzcQVfk3g/nl8kpgD7HFe//kqdvtRSdYuMTGiDsvR7bcsdbuhKDwhqjTJ+WGJIxG8JnbYXShk9UnPoukd0g5e5ibtofJl34Lp6myrwRg/3UisN87LNgJJjBZfRZ8FEnKDE3RkILbFXMzdDztarM63JYutI/Ws9xsZY3bla2wYk/x5Y2JX/A2JqjFQUoi4+XznmTGg1hwD4HpBj8mEmxiTnB3HHtrN+9K6gOTNn/450UXL0c3bP9WmJC53VzlaSqIW6fCkobb3VUA8vPtMrACRjGT/b2ULEF+nc3xgdq/L3NGDLAFQ2485UVdrLmqESCg3h/q/eZxVa8IWv5UnadYqkgyDESZLruI4Ygiy9EN08/oAGl0WdJNUdnPE9aiyOtG77EPyEkSlRtF4sJvxbk0pto/KNUfYzyrDcS5mwrNbrt3QKVejw/dk304oFQhd8fg/Xrod+eg/0VJnRizEH6shXaZquu63Knm4bUys90dz6ZgzCu6zKCV8sBWhaUK5QcSENP8zK2KjjKIetEbYctqsiI0v75nMDEN7C45mCSiSTY2Q3F/fZWc/CvVr2KaFUTtYQ31cSI36NjF794W3mD7/gSsIKohAYUEGHYow1mPNKEv1IVleJkpl+W/qNZMZyyodGqtHT/6ERpqv2YuYKMmnjCVmR0zllKuNx8u6YqOgbwuniUEhLGfA08LKdk81maCv6Faf683NnCJUWHo+aNBeq+j8hIEWd0l5BVpgUOgvMKgMk0v2z62ghJj7CrbTFhJ2dlfIt06lIgmRoGNsQ1IePcmcsVlI+isO1CEsEeD0Ws1bUwf6yjr2ntZVIXHqRLR2Ie+Q1j7Q9JrJcHauax7+p8Q6njEJOWBfQjhkgf+nQ9PzjUUFSMerUJ4wPA4Aq2T+7j7SoIJPzqG0DYxA8q5E3IKvUAR83sFrgLkIp63nqM/l/Hc4QUKbl8X+1OnNJkBFjKnxrLoQ0hpY/XfFqXx18SzmEgWdgW+gZtD7No5ZW2EU4VsxdUzE9iOFPhKC1zkkYyLLcDnk1yzaaYv5o2Qpg3XyECl3AtcLTYHOYpausbFQXxiIej1nHYRF1AMvkXrWJiYE4IOSivbiF4oZ6UjNhdR7wrkos+dRCgwz08ZyvRilTv2iqc5ZyllbtelZql1HOI1uv5nAtJHf/okuFx8hbeBSlT6DszifmvpupNdQiD10BFYPZMmhgTeyjMyCj7ZIPWx2YmODeFvSVgV9L9kyEuK6OJ/CwOR5n9lnnoPFZJmdcogtEckx94h4tcsFeuChVWeJyoRWfrfr333foWGAA8tsIGqgV87lsuYhXvCkdTMVT2Lw+e8ixVSia13MR2ExuXnrbJcMar8XLpNT/CV2QW4/hrSQyGIEbI0R4PyWAmpyV0gd3lT7t5u+P39oJy/f91ivZTkDT7oxAK1jDIv439REdhZk6AfzA2YG/9BJ/E4GB4XI3QCnmL/0yxi0WxiB6YsFi2LTp3VBFCJXoE88UY0VeFUSrxgpIDdfaaMDg/Yx6eiFTXx2iqNU1XN5veSVZjvu12WCmAku0MYT7scF1DHdlwbCs/eTHBQNWERAQBPX53v5u6ocJEJh04xkH9F/7giX5gpqTiCJNTX0fnWrYREeBqK5bjOXPq+zspTUmO4pBWjdpkfqwT6pYdut+GyMJys5sKumZqQ5TotBZLOtEnH2sSqVTETnRjDWfqk2OfF5xNE62aOqU9ZmVxclvdZ1fVK9djVXwzJkawgDfRKhC0y5jHpIqnrkUuT4zb8SIdczwkTa+NOYfVQviAAR/98Flyi2Gl9jHBWs46y0p500nuafnn0THEAQtlaTli5eKsyEDljBhWVHADaelNffMrYjBHPWg0BuFiI1wcFscAO0a8GzHvpDwbMpbuPhDPGZeSe0yBbHQ9QXlBeVeFRsQMC/01q+T3H6hXHQQ2hIiqp0IcprleLlaSdiUj4JSH7vLevHqeM70xnNl01qoP2Gip14YiVz8Y5D2+IpEF+hT7RZ/4xHtHy0mcIuuWWu7UPRx5lL5NCG4zjao7lY4ICzPxVp+JJtuQNsRfNuChe1dtEnrZVMxPELSI0pr6+Q8u9697PX7HMlCqL/MCXIiTCskZq3K/WzaTvxdt7Y0Hy0v4bQvDWomC2pdF8I1+trV1aAw6C6VQi+DXKrmoL+UJ2Xm1lC2fR+jfTM+QSK0x7gAy2NRnoVBFWqZhV074CmIGsZdOV5xXvC4ABVtiSYDfz8cxkL8Lx+SxAMtMamUS3ETYQEi2Cza7lZXYDi7ZfnOpQjUfq8N0m9u8R9tEOqFy+rRq970JpzVXovTM+/FTTrVwNPd+2hk0E+QXpj8dkhvGn0nssiwRn4Bwvv4XeWK0wMXuWa/9Fem7RQjXlxLHwxadkAGc+mmkBEvC2LvL3ab2AkJFYYzZcCI3RgiomlYxTYNJoCmxHdLkFi6sotyByXzO810vZf0s3EMdxOJSOcVMpmgl9LJ0l9W9CYrxHZcBqhfem7uaqcxO5adjFSFz1jhBN/AlZFofTdwCEoFPzGvbUObxu/q6II3k81Ihgaj1aDvXjNJncA2hWluCeWAzMwKAVbe9qtjVlyzhT3VGYAxjzftfqL++vCwOERTs63i74PoYipN6aGvu4ceOsxToZehC8mHhS3gIFG/RWIL0kgXBM236zmiiADIFjVMyLd9yIVhyIs6PdUy5BSIH0XnOVaukuxOoGGWAWKzpYK6qZIAOl5gYmcCYW9RWT4xQQIfoVD7CT3aqMTpaoytn4KC6og6lYrR7X4PEwUAYAFGYI207RczB2AYb+OPx+vmTKHguviMxUDAlQMQywD1AD2588t1937AVkcOSzCcVsFLjjOAjZMHvsFb2tCqdpMgFQIP36MWZ24xXHfgSYEphpT1qB42gMw4hFUBWBOy+kxWfxdooSUyO8bGIRHpIQLIDdwiVeEggklKRKVGl8BafIhZjStgCO8gmZHJAMney8PmKELQY2BDDJHxkTmTp6eKwcIb0wIKSz2MZPfUKQIp/58OYsIyfH881Zeuhf7ZU8gMy9I1I+Up5VxBTMqALztcxVNT3z/62S/Wmo0AgQJgNDPRM/wrhVOe4yOVvJTT3HTRTR6QigPrRlhV+D8cAJ45ndsK5BVImhhVSsbKcQ2J3oQ1CTeepWSFmAjZmV7JsAKnsTijAQYZNsJTmI8T5Dj0qstF1Oka0AlASWjcAIlxlgCGZZAz5IVFjY8i6vNrt/+UvELnufzW1zF/Y7fWQqpahZtNgJzdE3fhZGYn2/XhW7JTGH2FoFfXw1CfLihwge4eQpg0lbfpumHGPKxYF/N2NBvd6eyfbIec2YpDItiQ+dSF2gziASVHPq4PXC3Qud2kBT5oSu+YM+Av/jmbOAynJMgtC+15YLnCrQoA1IYWA1oiIHGU2ywyrE3DBM3EdjF6Fi3rGN5MsPbgMo6vHYVCJISrsDkji8HV84nLU1rCr0JB/YKeOfESbS+pEi5xRtAMnTv4zIAqgBatep+1Wzy+8o9Y3xMwhbY2Hg06PoBD3RSMVAAA=',caption:'Family outings · Little adventures, big memories',kind:'Family outings',theme:'family'},
      {type:'iglink',href:'https://www.instagram.com/thehiddenoasispune/reel/Dg9-2R4IAer/',thumb:'data:image/webp;base64,UklGRkxRAABXRUJQVlA4IEBRAADwGwGdASoXAXQBPm0ukkekIiGhKTT9KIANiUzheMs1QvMZkjGAMgF4lwgCcgeNXsxZL9pfPX8975d/MflTGawX+hf7nm2Pkf+H2A/1b0aPLf9mXOfbrV65f9J9Zfexcxc8evzf+Y/535TedPm7+c+63s2ZH+2//l9Eftm/H/yf7ufFX/H8M/oT/v+op7m/4PqcRUr03sL+5H3j/seil+P/5vTL7H/9z7m/sD/m39o/4Hrf/1fIa/C/8f2B/6H/d//H/oPeA/zf/t96vvj/Xv9h/8P9r8DP9D/xH/e9eD/5+6L93f//7v37Xf/MVld/cd6UlrVolPnaDMoHBaJq6Ee1AbyIbTIYasGHToyxjV/8+wkgHEGuA3jt/SEZR2nKuMNYOasidw/Ox5xNbp7AbefMVM4ULkkqU1MSo5LwdIC/4n+ZB8Qwm5UJL46+ipBYx99PGMlBhHIqc+2yLu9V9g10pY14+vQOatTz7AzbSfG38qSsBthuEGRcX9qcEb6q11HTV6AHXSlYJdfL1ymqrSjJ4XIi5BY4M0k/En2XcX59D8u+I79vGqfmHa6ccIawI5aJODVpGTdsLldfwz20vpsxbWgEcAyJZ+oV0HSR+efXmtcnABc35X3X0D40XZLiLE4xjCVgdBDu+niFeUnCvtm1tA6cz6M4wqVyrAizCgouBykcSu+3t2amoIdK87evEih8jetnE9bvV8DlB7ijWkF7NsOBYOEP4C7rliDq0S/r720oCu/PRXQadWGLBnKxUkGBw8XAPljnp2GympKXnrRKKunv+JK3mnJG5KxiYLa5rlPd7hIiNQG5QSgJCcDK0ddMaSgnDXXmFZ8z4v02075ynXSkzfolOrEEgqk47meflExpJUnRkYZ4mMhN8FFztsO7LkxlZquV/tgIfe8apLsRavsdY9byr8+SS0CVGj3Y1cHTzEn+2sXB1jdsELWhxrUmiAsogcvzw7E+OGpv7cOvEqF3GpCldj8X/P5is2EPivrjUchRJa5WiKNiH+vgMNP22054fIAfdb2VC8jWPxxmvt4xF2OdUZuxEDhVmF6tSUtTvrEBvy2DfKsVIkZUzHyo55/uf7xQGi7hkY2HorAKHzRes5lWTRS5yzkajumFvkfVhvAAxGtj3j8rNMeVL2Y2A7R+Gb8waWylwD/PC5XFYrUiDe5NEl2sOpVgjNeZO96t+Wu/f/CNiWKAljS6t8tlpcoe+svDGrj+TYs/kKQHmfYrqogUPlDTddHaTjPCR6UQJO6jfFrYWjbBVa31eLSallbpl1ZjstN3H3G1QuLl7mwoSyRRpW8TXtVmTl9FO6OlUP/SVgn1bmSZ6Mc+f+ilP0wbnSw9KjhH4Og17rh6KS+2pynzEx5nlN45XZpCJg74zpTp4ofneNOi6LWfrp1eViw4SZ97l7FW1rGqRCAZ2paKFwfLsA0zHCqc2/D9KHoAM0CTWc2r5DxhG12VC1t6Bg+HSCVcCwn6XCGP7aSA9Bya2ZLyFPhd82qhsMjcBPI92BZH9M84cc28M0iD8PfYsxpnNy05xZxO3lt3DVjFgqF6uXBGMOsuB3lqbzlDrilWbfQrKYI5hr6+YeQFbNfMb3AQcndYuRF24yfXrnOobDP13zY/tNskBBz2SnKXx0XGziJe2v/R9Eo4BUskZwSbAD1DwCfQqKABYGjbN6UwoJWANIf4UdnnASExsJWRKIf1tE31OJqLRcjUlI+r8oc1i5tR510P7So9RvVkmekTDEeo5mC127PT6q4fCktBUMU0eXFFwOGJzM8rHE8Y3E6n7PGHdb4rrWZpdWZXxmFQbtwbpAs1NpJ/cSLeoYKEe8PE0dTmvaUiUdpFZz6CrNrpsGvFCu6NHB6CAzmZBrZlLLqHDUzcbeQLyZAukwHtGHO7TCnIqcn/8e+R0c5bUSGjX7dQ9acrxgjjcg1Y3lBIk2825hdLaFk5EW4vS+yOfh/gAn3U7GJagUKueLs6nPpFYEfOhQSJ0qJ1tK2AxqNFahb3IYwP9h4Nn3pnKKQKMfhm6mbqVrG2LzpRi/YHjFfKPX1DT3WUr0D6b5g+fvgZIP0Ft6B89zKPrF7xQaoC32EOx6TAk6W56xSiTXzBRuYZae0uDFOyWIploukqbqQiVifnMMlNEZrrBfXIo06eEKOuNhSZBv84mfAD26BQ9i6Kzrsw5WfW7r3fAIXVAaVAqUfqxE2mShs3xpi3u2AohaeP3Sk7TddcHGbLm5GWTwr6ZX8a+EqAvGhdno+MHr8NRLPTAWCmAgcSGwx1mmaBJxRiPZgs4BJlmqLt2MuNoCZRTNFpMF6Y/i834GgPca4zS8hPcMX5U/C7+VxENBVSJ6ClTf/BLWMO1ILFBDUDlzZFvvvRxxc3K/JRbSp5dszwQ1HrQYY5lIlsVZXf+YQWhAVgyy+ZID7vduBfcZc3BG1UzHsupfGe/crutE1M2sX9U/x4Ek6G/Dsd9u2GWYz9B61GRpmA+ET/RDFYq3xv7cI/uvzAv5cSPXHBwIXN/JCMugXc2zOhoH8btCgNZ4CvVctbQofH6lwC32K9dfRVQVryy9TApA0YXXF/4Y7lVFfHkUkR9VtOdAq9PhwraqfhsYZgg/F2pPgqGfPDS43LNFRjOQjbrpvHyQ/fqRztQi7Nm2FvWeJhor6u72ji3e9FdRVZin925g1p+97Um67xrX8KoabWb2EyPYHrAqMGl9fxmYRKAWzb8RpM7gaJPGATeF2ny8WEcq5WujQT92Swqfx9Qo4KThaZ4TWQlpyFxF9TXg1pFuulDk7vO7w1WYX8xPQ6vGM84JMGSTRlcvCwfissXRo8FxxkJMjY4N9SdetMJHVW3OcZW790K7OpIjbwSFRknKfe7t1j5ec7s0OTruSv4ynyorjNzwrui///wP8EYEqg+pwLnlnIVsoGo/yIscdbk24yEcUDB6ADW+U7td9WD8jHnmvm0uYclEyO9qrIBMR2Z1YN4s7vipoNemyuazJFAwmoeXJVIVnDuI/MsevZCj8ambSNgYdMrpr3YisiMZP0bK3OBwAA3H9fW/fxwuLB/qZgbDSD//YLc/4Dwjd9qIx43ZoZ5wYJqdbe65krI5nxx83Nbe4IuABMFDdE0I1BTMYnsJdMaQv/GsVfIqTX6s/vV0KLos/r1+1ptnydbAUZvIbEc4gsWMwThwAs/paN94Dv1e7hzddaZpdrUf1svRuqnTi/196ja8D64kPI0MuL2jabLtqrdaCObBMWCfUys0JdeyFj5jJG/KEG8L7Bq91O25My3yCRmhn8NF6br3wU693HtDshY2HdUkCY9h2OB2HPpGVR4Sjmy8Vx9B658YJW6c06Q5uSiG2a9Pz7VAtqVnct+l5kjPzZoN4nY7cta4N6x6SmuB4wx/Ne38vBdPe/wP7OeIx7OTWQvKRCqqMRMLV8ZMqJ0jA6VPh9Vc830lW2sQ3be8D/cEkiQhKrHt1b3IE1Hucv77uyloulhs/GGrwHqnODBvoRzn0G4c0yXTOeLq4u3+zy9eS26hXGkHYl3CFkcW4Nv/nYHTMajkUdW/+yD1jQPSAbGfkaO8J9OwdMWNGt7Flsaaj9b/s/Xz46HLgmIKiV24VwvdlodseNSsKMZsR+cmv0GQhR8NlccI+s9pMh72OZF+hq632Rmdo9eAu6kYEglw4kf0OXp3nIr3zJzX7LaxBXkTJhsuxi84gvwpBD97/Xw7dHg/cZ1YmjJrQGoh9YXBsWq09xYXopp5v4tTfewBySBlFo4EE7fZsSoGviMr3WHkVU+mUHbMAhFHn4D9hEYxCgYhefgf53q4ip8Pc33cAW13MjCWqs2nbYblDl9c+C9xpfAZ/OXKY4vJkmGks8xluIWqkciXLGnGIEraM+5jbn+xOsj4EzRp/aYGYTqlH79ohy2uP8jqlRut5KdTFYMX7XDXT00BGkETuwUiFNpXu6U/2/7S1jWzdHe109X86Xr0QQZbp5OI4Fviy41zLm4FOm8re4W2CQubHJ1yEIVBO6qs/FYv6fNY/EoUHoJoenvyFLH+f/fvDuvecWUIq8kxjEyn5s4K/EeUqT+dHQHLh7a91JPDLUF0NHLS1vWO0mseAC5h7U4E43JKKuGIUYzjSgkHhlWbUOhIVzICaEBevVnMRVgzJG+Yz5+nDLwvQtKJEMWJ5MBRMCfbCHwqkTkiDvyVkza/dT1BJLvgYmbhKE/mVUkxRMR+PVXPadd9eeSEpjqDDNXvflRkdrC5qnJf+nG2a8FHAcpD91crdAcuyz0GiAYUasMIMc1Ex5Y/Je3cyDaMbRxeFzXJgsqzkPkIuuz0iq7+Qf2suiC8T+advst9rCZz90MEKw2AEmGhiEWevzfXn/wBELV47xSCulVLE2x++JM5u/9368cspQahAlpCTbYAvtGwfKpS98fj2xX30H2ToA743gthB+hfDrKIVE5BOoWhbcSQsjgNTf3DdTHPo2aWLHt8PYQOGioMcnqOXABFazsvJvrNG9Uebd/KQdT15BUP4SY1Z2eSsACTDJ/usaawGEFhvIXDDgrzQc5GceGb8AEalfKKZxxnPInOLPF4ikgOY8jrA/a4S7eKz4/MegMtVPkxTpB8GSU96ilXMwHNSTsC6SLFDv9YvHGR9aH0UQqaiItOmmzzf0vH+rb9VPnxw37ZZeJbxblTuoSpzhbT9KL3S+pPlGoAjgw5640q5XfZHTIIpxRdVb6aUXAAqLm/+Sp/rwCwt7tKUq9k7TLb1dIA2HVy5AMe229eUINSwqCSCybs3PxSf/vbk28DUSMWhz11jmwQcj8rbAJ/EYQsl3ULY8b5fGkyunN2CSjdpwLz8lVuAFWxFUK40VB4RUf0P+YKQj+EYhnCcG0ICwszgNCNvnk0Q1AcoVCi7lpSiMiz5GcGgtozlrCMjJgYQqTHx8NXpdifSf5CJGKzOQkbw4XAQxTS1ttG6gElPVIulEYFeuTT50CKIveE8BQhvoVfWXqLFRz6u/oXSMpVYB7QBv1grRXwirJvMIB5ioZdCRKMkgKKdm327mMm+N5BFQULN3Iptvrlh/7tIYmXCIEP/t+7uLl/WyJMRrbBEM6uPz1ZcYEunYyTId7WMmIBcQYdqqwQV+b+f4bE/s10S6+TYAoPBRAFQHplbFce3Z7LyATJ5xwk903zOKDLsxgAU7KKDIiT+G1DRZil9ZNAfcO0e65knTaMTV1QxNhVUb6WYgDl7zuvt9Z/RJIgO4ZZFk9DaCNxnXtSWnesq3iy3tq8/BZL6ESS81i9/fcevBpbflso+2BZya6vf9aTfQeeF5lQs5TA7/vO7KJzqn/3z0Z1X1Qn+/XLBju48VOMnR8hygpDaDwXyZ6C8AHP4wxcpw0EbaMSu5+e+1t1JdAjbY6Ydh1FVyrHQcn7UehQrEcEVLjWY5DPoAm8vzcSE+T/GseTHDeiZbgfuYVwQQKjmLOleTLjvRb7IfrsfXOpZ5SXjESSA1CJaUgoUanAFYAEi+X0XhP5N+G7oRhXcaHybhKxjDn8NLL9cIpd8/xKGY/0scn/8Gv95UtXsh+5XjOGZMPB9tnd/Xv/8ufsNxtCyHyfDzXf8WPybxlR1VJqSE2rs4Zv/Ou5WQ62UIAc+YAerDSTIBHRZ4ZiHHgUVNMfHxZOPEIQHigmIS5igYxlZ8v4///C1YTdfqs9FRX45VS4fJydp4z+v6ub2L6vKqkKFddZ3MmJELotJ6KN3X1gCAiAvowQLVM2ENNJLDWC76j45U8QiuP5n3tRaS3yYSNUORwVUHiPME9xh4iQJ0XJYWy08j+RMQMtBb3HhbslPK1HT4xELxwimIuJ/Z3Unid5KTZPlUzGAQvX+Q80mFjopLtkX2/UTbsmjo8f9+nH5FGNVmbnzLFQy08T9Ovkxgjr6KcBejYW7HJS9ikhw6Z9OJAxQQOiXMpYQJKYzuxzflHbItZ1ID9SAYClGJDCM2kmVJPXowfWM7gN8QD1aFE3lDEm3lXce+5Gk0HibXfm3IebvrC9IKeOihE8dPuEhsZT1yMUmvxVoAqEPe3GoyGRZmdaAg2RrJxXqY1ZMk8L2cAKBCOcI9ESEwcGmnOD0lLjrR5jir2anhXLuCf2WVu1BKC3HQ4MAFq+zB0xI2Ubsxqv8bFG6nCXmnBC6R/yj5a3mRri8o7qPGJWFfxBcvHHStMasP4Iifq6YEe8hZ9ef/3AjbOLOYd1gfMK7HBguVj1/MZzwSfXuIgDrNskTCeGjrpd+pNS75gKT0wnfstayQRgIlRCSuE7dG3huxbsrqbjMwQiHql8G2pwm6WUZ3XYe5SWd3eBAFSyMbxurEZytoltrd5o5eeu7LcNM1nPFuvR2voVmaFO//vwWpVZUKq6SmEEkWLq40wuLkTLW0cw29RMOU6mtFHg/8HNwOjwZZonCsIt347W4S6rwPmTemPz02T4ydKnqZTJ4MOSvHsca+oQg3bH8xF53Sg0bfCchKQ3zukKWQiSO3+rkUlEnPPBPbYy2p3ulxtlSb3loY2YiwgGlIEm40m05tervWfOLfBy2HwAIkdTyWG9yIerzgCNBMkr15olSEZEaQ/cHKH1Gaui0uO+itjAXoDvU9aZmBIQ7f7LDgigoGCedb5povauJRSBjjvbUFpclMxz54LqsMoWawKEAqQ/xkVOIQeL/GrgbX9fv+hC+W+QQkXq2d50uMhnfFHFtuUskwdPsJSffPFRstwXRnzIMISIy2AqnP5R1gmsPX2iQ/GiSHa4WITf6UODjDcGWuKOvf1z2NXyxncGNmr70zcZ5JPWiVW9RPY6hebEPoP6iUJtgFyS666fs0Bq18vuqiCN+K4jq3Uen+OOacKe6Qp4gg5+r5N6L7r9dOEiBrIQyyD9nIuXMEXxswgKLY979Q7KjKL4aYYH/5NBi7YosH5gKIV80A93lOf0yIYt4v4RPKlTx+I3/ADjY8arz4mZWgsWaeecP1wGC5+zk8S/NTu8DT1w+zYV1fn24GAWb8wI4k5k2KdcOyuMXhCK7YgyImju9Ogec36gVVETClvGEWvlggifXJ0MZR4dC0OLynJjAj88vtnSujzHuXto24PjIAPK0RCYtgWisHDtuAZg2IUCloHtUXJsYczoDdVaBQdvaQRjGP5nH7InU2qV2/elMthwKFBYr09k0R9iAiqc+SEBDVrdGqi/sQhcy7ojg51I2bZB+1nkLlfmxSqwc5NjCHqMLdY3YTlaQT1HGnGR6XuXzDZ622hpasIecXZtC4AlQ9ks8fj0TXIP2gnXBvtPPogx4VYambkNBPsPrc7UWmPoQnH+ZRCBmQexHSAua04pD3KDPznjwUE5V7E78fP+O4vLgXuTV6JD8vqVOY1KyF93k60CIP+5dtKeZWGDXywM8yCdPoH0qudpmOYWkBCPrEU9LNCqO5icPoDs/AnyyAWCjJollOM+jPNQTfmqi7yo/AqID+vuGGAfEVl8cm3h4UoY9aR1o+Gt4rzgOHaK+DvsBo1xKQK8y9GUxNZnZ4LwEJEG8mK10D0JfUVCoIYoDCxEw9ZF/aEFaMiACLT+yaBNrlyGd6FFb17//E9VLXR8RSTDIBcdSu13pOqcZ3RTeENU6e8IJdn6lJMP7MPQgQvO1GdENLgiHtIWrKbQBembFWOoTKKtIufm209YIZtvsss7BOpPVSFuKqmRkf8SITGT4o2D7Xcl5wuLot5smW33RxRaog4GlBhSobh0xV25Amro83KDzPyQhSD85wUppbXmm/K2J22zBX3NXAfk0QbRceDWXoF3EWlIo9N8A0YaKJE1qRRRzNIZrOgVFr248Sw5D9tOtCX8Gf1rF6OTIwtZA6XVNYFGVDlInjGB5Rw3ecqqUiAT+dPvCp5WFJDJqSKVGBSCEmxf9dRtmOPEHkqpauJevuF8cF/OUMj/LUf6lNmQIwWNsNB16mpZg9mKg0fP3yk+1LYFxW4drMERVrr/YE3CNdcN1O1mxjD1szzqnrMISBd2LpRYdnPOig5eJFSzj6x0VvMYQqnbcJk8NdJ1p6OQ7uKEV72LsQanN1YtbNRc1ls6LoKdIwDsmhW1TFTzIzYh6nO3kvoKGH2lds3d59is2QSmayQEyivtI5Zs2PFfaM5sjKwf1aMBVVvd02XfttMFDKlFGv97PVh15FNBVCv5cidvw8MSInmFxDORw79+dd0oNPzqzpnU4+hoq0UF9zz9TFJU4PDnhpJym+Dvo6NnFuD/FzHrFO0aB55dgBPz0DPLpX8mSSGjBO5Wh5/mVSptoQJGgFLmpQWwvURoKGDKJt57a5JrYb0ZN/073P9EXvDb8b54Hb4vQhGP1Fz4xwAYEwna0IbnK/d4xN5M9NfqvB+nDCF27A/whjxTpI+THUK54op3hzeGwxjUJEmM2O2/AE7qXAEqcFg+5E7zpQGwygX1X8qDfiNtpm+RuBgGi0x7u1ZuH5SNa7IT1O72MX/0ZUYdCks8AfqZOvgUYrBDXhOQt2mFkUfB9TSsvY5+Fk7nkLM4TlmkWUwyYlV+YP8yzv/xXkOlJREt6inDrKmJ9aku/MKMYtHxTvO+tyQ78krHJRxS1NJ+TWTBreBF8Y9mFPuKlq7qmN+71RxS6n+K3AOYddBT0w2e7pP3pNQ7kdMfZVnIM2Z6aUELOoA+ocx0jg3hblKHSb4DgEmaELYSh8fvrV83AhkyojAMvDN5qvgTDMgXKylHKkvaFd1xuwsNARyejI2Wn1++jBJ07Z4O+AnlvwHsemHPzwTIzoktaItgDbRavopxDl+qWSmZQ4Je3g6xXzLpVqEN8cUzLPx3L6TtIAZ9dbML1TDD5RXiUJeS+xtuxn5zqzVDNrulMSx9HsYl8zh3am7Ua8ex1nl1x4tqfeKUPxpEa+OonxNpV/5PNJMAWy4Z86cGetiucEOXsAp3fJBYinnYySW5ONSflitWx1reD9cqVvHMxKmaLR6+0tCM+zemUkIl2QKKjzwQopPdqNVtJY8z4wqKOeIWhHghxbtVjGtNUGdfBR8EK4rwdJ4zkVzOVNl9T0N1hH3ATP3YOqVpnWJ7cT0VP1owPvBQw0jS5CeXEvUKuF7R166foo574/4toCJmf9ymozDF43fGiNvOcurXuCL5qf6IalKffOy5m7EavBxAyXY/R3c8qCnaNQr7XxzcAYgfq7mcDl45xjtWtrpORN4Ls4g8bRuwJ1xSD+Bg1THbsi3srzB1eek8QDCfcfCESeahQC/AGW7x6Hapy2EQdLhN0Z+gPQ/fkTYN/0Fq+kSzFI698TrbfS1bM5V3ZLuVqSw4qt+js2chfTA25qtQ+AvUYBM/udkBMotM981aoR/sjP2xZMj+HyrBI6BxKhvKY3nz2sDy9fgSlep2TPZ0d86XOCl1uPaPJm/imqFu9/wYGyDLvEtL0B+WJYOfMSUDYEm6Qij4aoPxyfLRV15teKBV9KcuJm6A6AGtmLUgnMbt9/g2FZcE7FtOIDgPwNmX1FuLw9AqAbGj956ETD4sbWjpwPZPqHF2BIK5C4jni7GUBIjqN5sSvirxzVMeDmzoauszTB7eajPL9H2Frz0m+kXhNteUNBDp514mIJJIXuQTxWlsaQqqpsm9o6iUVrgGKwjimdhD4ooxnoIvSZX/1sGWM9eTQAoP3NtSR5ZpfzB5HLrWnoqit0j3/4aYMsTcFggJRUBoWrdvlNhMvbylf4J+djZkA/lEZXSNHb6C+0GAlr7pOwJpbQq1eNbuNAWu/pm4A5C5FUTVW5/8j7WrBVB0wjse5ghHivj5lx604zfGI7ey7Q9P17eBmPmqaN9A+YAj146x08WG787I7qkXuYM807eDECGYObBrwRCovgKoJjmNAnaJxBPOkgNINuygl4/9mYW/DCLrqHHBpbuLvGfcfr9CKr0k/q5PvNxy/UQN6q27y4Q3C0MQ5iSIRNosWa4zXzqWo3gRWM5qfPeV8bk1taUaaUH55hOsVaBhcvVknR2dysERWlW4MDi59hGrvh6cnD8a9sNXFjBol3PJr0IqnLHGJ9oHeY/GjIGAAxA2pfeM7FFZh2wLlIWBlR6NLabipoCs3hjQM0P+5CP2QpvyxGKSiK5xY29hfTIn6X8i1m7ab7XcuK5Iqpz0by/Kx5q6a+OsJsbm1fMli+5vEdZI60KxmsyJWf/yZpvwe13N4iXgTqFCqTE5DI3cYV8IWqdmUdb4/n0uI5Onn3vQa6Hifc0PmQ72KFlMUR3U3GTE4r1KouNST1dTzuPfBqVhoi0vwn3YShd/whbsjrdrabZA7d2U/v2P0gpx63qkSxKLbTiCsgkuDsSB68378wfCQw0ea2uSvTCXw2QeiWGM0QRtRL2wIFFBXdsr27EV5GGUPXA1zY8w54+xs/XVTMF2gaHYgp9xaBnBt+kiYKhL6q3VKRy9adxZmQVF7dVNVORmE1tl792HRwRJLRwu0K9s4MUZG3UcBDjaLjFGz1St7x/XAIqT+0nTUVum4/6TND9bV+fEAO/7WalhRiv6/7lINoNldHXEWVt5qxYjMkCQpM7G2mFfZenm3ylrj5TJKDhn69fC8U/cLmv6x27tXQf6qVNDWR1RdYJ4MTv5yoGeAbaoLPNqeFcmMlyOSGjE33o/9a7y1pcrJKuJ0p5pm/HSy+yV6IgybY6hTlT5vmoN8Pq31HZuE20PXUUycTL9lFBMqxJTWGO1iQjVZgmhhPiuZuHMGTKkCc3bLyIw/GzcIpsqzUC8NnbjH7VlRWuwbfLZR0zQu8qNWMBiTrQWIExnP8wYbZzy6wMMG7+Prk2OGpncnpCmRBX0KbmnEHkhYxMrswwTVb3ECs4tcKb5sWfAcwgMRIbTw00WD/3GzHd0HchU3IB0/UglxwTIY/zEnrz02cXO6aGKJwcA1gEnT/puf7ZamTCAQsSqlssMWuCRQ7N/IZR8R0JKGldUWg4Mz9K5UP3XeFYnMAB/VeWqNPsYOd+iJVAcMpeMYDuAL/dqs8XSPuKBDigX3AlgQQBG22RQSjL0TOGhl3qeRoePeilDQG9EOnXhxBfslnBcZYEQMw3spoSig7S7IJPnF4BYEgWCNsFYNYX6v4oNeMTb1YSyjYqblmh6JvEtHHswSkyJ6yQ5uLFxHoFyGxrK4OW2Sb002DUTE9Js9bmZR9BmBvOG5+S3D8cGe/RKzmbiiO7JVZeXm9gcuZSPEai8DD8Hy/6AfwwczUBlu4GJfPy6NISU+OorpwgyWZZxsfAXbw37AlGqXyeUw88M6PrFHXZOpJAH5fWQN7j5f/NvP34jjNwhsrTh1xUmVyyvH2UP/n0rciZxiNaPVIwaZF9mBYHbpDvs+GoJzuDHKBUYrI5gPCPyJKmG8V4hp3yB0PKW7kXT/DQD3xP+h01D98rUv8IFswRys9DlxLVByWXMA6ZzF99d+1jOaUPxcnXY2GMTUPtHn/VVEEZceV1xLiYdfOlJFGlP8uSkP/PVzR3oMPOiQOV9Qtft2loMRrBCT4YPcgLWbQaL/5+S4Zyz4mdnMhzTSGWx8+B5Uhffs0GbPwwRd1VCyXS8lWP93peeHsrlaimBmvGSHy0VT9lsvIwbldX3T+0VU+YBaGsGk3dn33ItfR/yOg3sdwKZQedtb0TP4qKCkgmHyJ3slWuCl5ufA9vzXYFoWIwSrW5vpE9nfsvqxt5Er+vsLMJc3uqF04bS6mqFBW8zS5Oaa1YKdmfpFM2Bh2IzoTbOr4m4jfZgS7nLoZ5shw6NmkGe4yX4EGuvRZrY2OPhz0DHjuUQrqb4NFTSzWfOJVRIwEaz9uXAlITiJ/fPHKgkKVVwAoHF6XeNL4AnHCitQ7bBN+YUxlSubTFCDBVhidP2irzjFg6CjoT7F7v3ymaqIB4yHDKKnu0Ri7+VKphc9zdUEtt77lQPvMpFh4b7GFYkWqG3+L7D++rU0hp6cWZXtk5X62FzxfztUHVBj1uzlKo+zbtJza28Noc/qHCM1HSDFtTNT0gFYGubCiD+uwa62SndTUsQEb7uskGXkaI1Lq45vXDNB1XMTCIvU96AZv1WT7ykofgJ/fhHHwN6SqMfo6vIazJA3eUvoBwlXaW+LFbwGX0MnZkaa994NTPj3E/AuO1jTTiQds2e5DE7aVCa3883GuondsxJA3xz4Z1gavVA0XAF20RYpISXe0C0m4Wfo49LTkVeAt1jd3EnaqipTqFS00rTKUrN/M49jsc9QlveubSN9GWfO131X0lV0wBixvBo6gucXQ5+yDWnlxbIy7pyr+hF8gziEKLPTGnyfhRXxlGEQsWN3bBG1qG0hPBE2/zqJ7OqhadzT0rcIP5qgUrhcEzRk2dRaJSkL+EGKGNb/fA+3y84QsBrE7DdPVLKSqgjv1JXiQmz791TlNSsBlPoMewItQYnmyBIPsjZJETgM0DijoV/ffQzbgQMxejUh+PYSGaVHGuhTtKU7skLJRO2E2JxUTHOHLjdh4uv2N51+ptyWxdMEWXT6ZittPkUAdXWnoNv/bT/utWrRjS7fKFrO7vaM/Nmnfv3hPoEhq6FaaoPSCowoxdrWUArLLU2oYguLcWweqGbwukGmGUm8h9CpDk9fuzVzwwojoZIuSczzixrSImxvw6s0uEP2QkHl7LBfiIeLOQfJQHgg5Qk7kSWtTTkRATYtZWjCWUG3HM1HrvZJCw/vbGBcQj2ypS6VzO22+25KnCAvqq1PIRaZTUNTX+wPrl/wj8+oSHXbpED7fti8OsfZwlUJapzgW0DsRapcxYdgsHHATwuovBolPGrOtRXxWu3PjIQDm9WbGCZSRWLDgrYnqZwLSLJEMWUJ130H/eWnJ41jTWtBx3cbBdOM8WmrZBIp5cLZShPh735mY6oPcAP2OWykG1h7SEjmWSfGOzFEmrScNZLntxwxdIO0wCUGiD0RIPi0yyn78SvqenL0wI2j/j/cwhC06WkUZ2sMJqvOLDIiZPSXSpquKVkn9zZy+J8YHQ//DU4UA0LliHPeJRD8pkwuRfl7OxcXfvlzEMmv82b+njacTax05bLttRchwuibRIthO5UEdTLlNfNUExyl8O8cY89EmDTcJ0GoQtu9SwXB8/veZqXwfxw/me3tp+SIJzABBdO7OaA09W/yd3CFA4gzDt387phLefe9xIsvdUofjei7xtByeOEBCY25AZCJegqE6Ii2eUSYLKgjJQAROMpk+9+t4c04bGhOxg08I8dw2gXJtARc5EM5G4hlwJ44OKkdb8TRzqKKi3M5le2+bxAfec83pzcJ9DfLEa85xTPQH4ROvFzPJeKlQhIOZYT6dapNBSEbTq04z5DiirPDm5uMTF1ipAjIFqgz1olwkuxFR7FYELTIOLdD97YgR8fnmRt5vbGWc1sAv69uZs7A645YXOCEKD0xsDEF+liJ73ADFRLfOA+TuA5aaV2PT0kmjVk+8tvJgJkL0RpiMQmTZej1YqPdzJrut289vUHvG4w6aD6tUdyTeZhtCEFAKReNbxvnskXP0N8l05VwZhuP7KgHD41LHMwB7OVsIEFSwwHfkfqgZ0vH0T93t6Uux43s4Da6y7xSJEOt4tnFqVA6HviOYYftJG7Z3+oOVZFongI7nwMLNNbR03ouDr6JTbUQt94aEmgD7qVA92dbkzabZhyNF6HYxOyotBWmB3LTL0HGc0Bqz034jcArUZm+7Zlr3HnulOzPx9UqFq2b9dtxja/fAAqI5VYgMLL13ys46pKBUMXsBrVRnq/iAYIzav3dsgDafpl6oLxrT+Rm0QA/AL0iuAfd0k7boOH9U6klSbKAkSyhY3DzMpJqkVodqIHJ+lWiMcKwz1ON1KTBJXpsnMbWE84qSTctWcxrM+0DiqAnC2puwK6UdKRLswuLUU3fECVeiMAHk+o7viQzU69O1Jv76jytSI6lzkEsa71fzeZKYJsMbTBawgzh3ZdpFygThfTHphN2ZXbgAmxFhYFrOFhQ1Tei6xnvJ+Qw6k5+UAdOVyVuKoqCsy3PxKIdbp5EZytro/1dkukX8+2qNUJm4ldBkmcXKmEcXdKba6StWUFW7yuLfIDDUoUlfzMnnYHFk1HHCmrpiAqek6GrCsdK71O11TRW430YmY0zo34OL8rwRwPBamNu6L/jmDGx1F0b6QiY+30EIgtjnUOz8t9rYgzrhH4ohNk8VUK7e4RC28cDXXgg0VIM3JceYIDkSi6t58Kr7C19i+D4u7K+9ZJ4vzPKnwiPX9tyHJi0rgMag/4N0v4qU2WN3voQY3iMgn+YO2HHCPiPsrPy65E8msJwz0AhZF1pWC9845c3oD1nx+U/8+cbSc930ZvAHgiyiTGbUylkqEniA0KmNOYdumFKuulZJBf9DieLgItPOoZoCqJLI2o53fwG4Ufb6ceWz1W9bZtnFnXv3Nffqr1MJjRUVSZN1wiWtiy2BewtHz6u56xiHJKVgGyWKgDc8paRvcEbHVL4WkXqsGJWnci2+8n3T5nwjOPmI+DL8WjaeHBY8GnRVhSBHpL+0L8oloZ9vhBIV7Q/tfYqNZ7fIe6F4NKldGBvLLBllbZqzEOu38RDZ3lHDqBK7GuiAGeNMBXj5gr4XSljeKEzVXyMmNID8ZV5o+d1dSWy7uaodii3rbqJJKJNYpLSPQRpaBQVMAYtvFcAuYfUSVu9c3QzGgtRrdAOR4vXcMfxKRo1DEzcg92KAzk8LAPo8GGbrdpr+Wsbd8v2ojmAjEohb4DDuMRDbb743XhxbCzWPwndkMJ0LaG/qas7eo2w7MwpesFcrpu5Js9yegIdxaMDpi3c/Ph1BJSy4F2kNt+Q8ldYrKS4TSZOzzZlFQYRY5bBFhsCcp01C+b+ASCh8BAhXZCiwUepaio1CRSDr1Ie856ZpfQI7BrjDmrPIvUs989D45H1KS6Ebm1BOMEij5SHtKrzxjC29GskigV9r3/sy8YnDVydvn4SdHgZE6NmOWoe9JLPZIc/77djIH0XnwF7tQX+TFFpQQmW2mVdWxDroGQELYWQw1aLQZdCTFa7HezvEDK3sxr2hIESCLBd1/GcaUIb9s4PH14psAnQgOGbctZXT3Dp6c0X6rfdy5fC045G48KkFe7yVin485rNV+JnMoscBZj0qnGV+9r+zpi6bG3OAld5ILLiPpiTx+6qotqVeANWWc2iSLhu9/lSG3kB2NZB/l6tf4twGsX2iRdCsxuFqZiBOiSRLiO4NeFS97Pnpb0zy/NqgM7j5ddMWuC7x45Wf2wkAvATpuObrMyAUAqK9wYOcpbibXlPL5zuybwyM91b8l3eCrRBorPPoMNZTa7Xxn+2tsGL7dVSQZiaaJML/F9J5qo7PSeZtVzeTBJesclQn5FS91MrH6UZs6xFJVFU5N6x9xraeJjlBKnmE7ApcPWURj/2EYypnYmgTp9VRJYqybbYkclU3FJBzo6kpa5sxNY46kjBGZSVFqAOOWaalyr8aqZoAfvFnTBGfrJMSihAmZXNVvTYOmps4Cn6slRMI/LtWsFq/Yb6ymQl9ZaJShcxRwN11Rb2x6IPG0H7RfqVLzdzD2MKlHD+Q2HNS7PDwBl2DlLJUEyKV0n287ThOP9LmhpoXqWgNAUT3qmgaMoN593xQ4f+ZPTLZ098a4TZglo8v6RAZLbs9DDMxXDRmbLHEs7XccXxI6q3DvJEqeAjgCqaXNg02PNwRiGB/cjVZmzYPssMonQIDjqgSaX5QM/OSa8kEg+kIArU31iBiz+Fu9HdmWFuUkomEwDer0uHtZ2kUD5/yo1Txmha3HOMpx766kdSK/8930lgFAP3Q3T8DE+Iqlw7p4efLVCHTk6oifa3OedEf+K6ZoIYNOFru/uZdwT7svX+8PdA8kcwmdsYQY9DMblI3Eh+zYZK1rRc6UsbK6VTO72sVgBUtaiEE0ChOWndXj/BZZWsrbbuOwPG1EPVDv6jeDYrn1kox617IROCkQVsbRrBd7YAjAV/5R3d5ot+2l7A+sFjPHBpa+mCHlCvMZh/t0ha79l/HSHgG02CENroiEWThhrRd51KEOobp2yFedVLuCIwOWAwTrxvyRDTWDlEReoC0A2MX+Q3l/RGW9RPLVyzCDTvYhmAdd1n2Lg9xlyO35x+c5nNjZ97sY5BCttJgHAnCHFjfm/HOv5SFrjTlW9u8pJb1Cxh/9ab5tJRpnk6yqQD63j2KSTwrxdV/PBAUtPnEawSbCPoNqbiGa46kLB2y+IGIKT5G689vUeGG9kj69WkbMQP9V/7JqJoRuGrnGWlKgF0N07EBuPX6DNZHZ6YGAU/5WEn5RZw8ZjGwNJ3j3bgenG++kRYfHNwvS6Q1wdJx98TdagG8pE9P1w267ypir5CMthoel+eMhTfr0A6dLiaColx1XnuoKTm8hFppmCLNY6TX5c/alIpxKjd46jWOlOFzpeQXeDvEr3S6JBQe1njKrB6RkWs6iJce33MnvDsBPcN96LJsAQImG22+6Rrum7lZgoVVIpdRTQi/OY8n7mCY2P98lOqLoepty5izbG8Gu6gudomUnuCcoc1eD3BevdQ9UScA+kyb1J5yOVuk0KDUOCE43oL3MtsX33MNCgMJ2L/9Zz3MkRhTKJk0VtPpHO+80v7TvgY7TAxLnv5wyoz7fNh+0VcOpVWhCqH3LPZWB56sQKuvqiwDOxOmAhdLkWkPR8LAHET/Qlv4m+AWzISjSKsA1KudJ4tkpaxf7qUHMOeam/isXBwze23rQwF4JRRyTMHVgC4knwwUQvM8Dlop0jPc8NSY9nwU7+J2aRLPSvNrPxS2DloUj+64ed/j7JqqDrBTFONde3WaN91uwIstUBQBkvdsIpsbwWV9kd5HVymT4IalJ3wxOA5YZXX7CGDmJeyWJdf+7rhT7Tj0TwBEQCsufh10pKZKEq6Jv3M0mdyb8nlJru/ej8oOAruLC6Rq+K7s96JM6gvrcufkT/r91iH7uybe7sbJcwbe/IRsMd4nkHtGHZ5fl+89c+Q70Bk+IshB+ROZ14yurje1QE0Legwp+R9g3HuucG8HXTUTglYmyAJoM02hstTLbaknNOLtniWAV7VyWWkFqZZzK/k8B+pE6z1Rp4cQdoGXJOIwYHrp7/ZvbwdBcLd/1MUxrKp8Ks9uizb12HMxHcTD+upNCynKNriB+6o6rb90avbDDA9vM20bswnkbeZnBbr1yZ7Ya7rp41d5KXqTnPRcWYYBWa7DHDckG+UvoeP6/Pcz+og/sDaNSknJc4+z9/Z5v3YS5dcKBUpvNi7ATqk6RD0Dp0qfWs6qQdbvInhRuqpwgUEcB4rligAmnq/GbZ3uztY4bASqO/WVKQ9DnVUwYyA/mq9bv+vGZLMT+Q7b7wnlIXoS4jYOphEGgjUMccp5PDfIldT1NxlpyGpy9g5PNPCdA44juHwohrKuvRTFm14m804vFLbSTgqXiKlUNPmeRr/T1kArA6BcR2CeCGJyqu+tADPCAu5S4d+Exr/oXqm7KeuqzfqmlDe4mRS268pVtDqH1zvtYB54feCbueY8RD6Cw7G+bysRHmMp1rL6XCCmGMD53kble8OsW3iQjEqnmcdQiXnqDp1GpR+EIkINjhoI0HB+yEunfLCQp45EtPRLzVbQRoVRMtCad7/Zg/F9Ck60rvRap6kGj+eptAeVQ5FvT9bxFyq6rKGmff97leOkQDhCT/wbH4IrnTYeBgu9lnRAbwx41J7Kgl8K9AiWSd/DXnP8hYOKMfDpzMKyJ/X+4thpDb4C0lFEPkrkiLYnoPKhAJJe7Q/wK4wSbojhZGc00UyYuZkdiHj46XE5quNX9gXZyj1oEP5tLCriK4mNsTTqOufUxhCHDs+eadhqoHOm1MGndoqN745l4F6C1gTpdP7smklPxRrF46A/aKCpFOpWTCUjVjk6WFKWIb+5McFWSVfDbPlkYwAZBOf7YEuD8Qa8UJC+ups0f9n3rYptTQcgD5crkUQdP6EjA3aUAONpuFUumd21NsnfnW18jVtmwFGwFrMoGUdiWPN2zFPkAs8HIMS/WkSw5ePPzN++JNIh1usvqOR+Uu578CHCXJAOCrGmWpwIUfkjYNSl2UoQGDoqq/RmFLEs7XnvtP4rfrN6cW2w63aZW1fhUdzstkkJch5fSjnm9joySwdRolSAvIMVtOM2lBsIhZ0Ws6JyXuRcKr+rw9QtJ+TaXJz/Mp1Uq2Q5ZS7JMBp/BbvqJKjYLTlcFErciYS/JOiTuUQptS+ojvieDziuA2DrA0juFQiZlPHjMKiKyaArJqLCSGyZr1lQA+8B/nUFyHYbIEirCpxOVHcmlAU/FlSAhR7cK/V//BQIHtmHpdPjl03t6KtVJsm/DTFJkXfExMxQZ3S0/+a2c51VlsBTWafTkyiGgdMRFijuKdFw/vwmjmNxW4dgLk7SEb5RcjhAiUZyG1oDszyKQnNJDjh/9tV7k1+CWvOvHpXaoBUWbo1YOEZy7zMw6QSCS1wgmNIq/qnYEryY7NRQ70tPij2B2LWPbOHvd3ld6ZUtllesgitAaBSTrQfglIAbC2pTioDrjso4JoATwIcXb/u4oqK6IaADOtQ5DhGcK2TkWmpy1nJMvmgsnBcyXCjKwxopwEd2YzjoIfQrDwYIt87G4+Betwhi/sxHbv+VoQkBHeH5ARdD8iV6MHO2wq+jfXcAbqrj5S4os6ewGzB74+fD6XRdAoyjRUttA5DFUFQMzd8btopi+bJliFKA3locYK07FImF5+DKWc1DHua5lwnyWjN/ZMsQoC3DSlsOhUDNScYwQNZfIqeZNvNeboKZqNP2nlr9qVv6fE6gICK3w5vGOvgLM0BokvPsIEwkh7HcEHmaxbH6hehLU8iryp+8X02mNxCN1QFLrF+UR+xwfKEl4gVfY4KTN//jxzmf8YLtF4rI0mr2KVvEEUx1lT/WyPOpMeyV0auZqZH+zxN2V8b4CyxQvN5GDd6Shy/vLZDafwWr1okgTn7r5jriSr64Cga0jgAsm+3SqioQUimtjaKYgApKVNR43R3sfeaUV0E7/4Y7YFTDu7QdjpXK4gCTT3PKOr7QSN5RfSsdpfqzeBtxK/dAfjcqNo4jRDzGGeo6kNJdSAqbyLe4AZwBzEx1agEEBwQBBlJy0YWImHs66/C8ftMDYigK4pQuJ09z8483BvcJZRb0I0//pO9mlxc8huuiZThHgZudF/WoqqOURmDCpQhyLwkXvnHyuddDQ40tOivTq6QYwWjAEabZ+m3euW7SGlVPn8vE2Kgzd8UVfmX8PrLae0zn7JPnWTpHdV2iaFy6W2l3eONk7hnmauGF0VmRayxR0kJzS7O/JBCRik7EPUDkA2sQJ7FdDyFRFdKu2VRgORym4r15EE95Mmg6r+/za1Vc4FKccxlBonYLHbDQdXJjoTlsQkTCd7PNiLfh1Ed/hRRG+P41yK936FDiBnNL35Kc4Effehd0cxO8w1bRo4O6l2SOWAV8CChBSAWt1XTnuR9te4fYPOOSgEwTSERHK7kaA5IuEPCefxYkdcBESRH70Iho5tUhEz3N40mYgrsMdTeeiYwZcrVI7wkoazm3wnTlWJcJ1O2SkuXDQAov+hT5mj1vlxBvU9ADNuT1UNPXXU7rZ5Ast+NsVyXCn7w0q0lwyVGrlnmlU+NEToCLO1GCmHO36bTjS7DrfUoNZvC+p7xcwJtgpee4RTHFfPWFTrn5cVDg04djjLW4oLwMKh8w5gdBpWmL2BGoEk+FdAQBqFpaOCkapaKFDQo33MK/Xbv0WzoHTOc2T0QSjgcImaEnpmVtCFJp5bkO8svYB87wvwtAGh1YNQV39rTlhtjTd5JaL64kKha9GFVA431FQy8B0/sqZZ7rzklOr9YCcE3qgoUvIeRBJO05UwwVTec4DFFknnrGLZ4Mhd80jzgJJsh6NxR/BvwlY/TLgla2x/2BRrqk2WtT47kdkBst735/ChIGJGXarO4C/hOPwjM9vzGUzNHdnMPJDuBGcHzv2UKratrP1k3LWF5eH1DidYFodREs/T8qlExl4fb6Ns3HRbOi/mkpX+AQ+thMMJ1yg07PPtjO5mMFpdI1p/r8j41xcluysueNtYUVADB6OTLWUhjY2n7mFF5q6KQf5V/TGX+NP2Kv2wLWRjQgMFh37I1pdW+Km1kRV3Fts3W7amRY1wR0euiDEcjxXqfky8zeY3SgbucJeMZVWgAdcR9GZvBl7mmrn2Za4Fw6W7jihI5dOIOH7GN6FuzHsLjQ5W3wJWPJp/+nPy+6+f8FNfkm7JWuhWXdI/4lf94P9s3EMsC3ig3/NTatoc4umCIY5a+YP3hkPW1FT8eKv7RAi+Gru2vLNYYQpx4Oo9lvQllFp++x/aCV8a3S5bqfZjFhBinv1cHmRbo0L6/6BWxGq49BmUZ1A7+4RSkQIrJuy9tWyniwDwVUYr5rnLqSa47wom1U9JqZylV7bzUtY9I1+gr2y09BR9zRQXuL8aFJ6Dx/vaZ9eSmSwT0qetElU34v5m1FAHtohtrJb6bjRIqPY8cIH93IjDWffx6/vP/hyAzvYzu6oeMms7FT1qXdCBR8qe+7iVc1p5GTgxn/guKQ1DyG7nkwzGQA3MmrS4jFHhD8I/6AM8nALr1Rr+c6flC/C9pL+Jj6fm2ug/iYPxaEYR3n1q5SZ3YIau/ZcBudJeTVNuriXHHkhQA1bK6GVWHAqS0FkXMk7zBS7P4sZwAAp6pKYySKgWDeyyF6z2GR3oAULoTTHD44amhoIVhr9LhIXeDOTDI4sgWXbF4vN9e40tt3kRbvPW0BK3cTNgvSZnbRTs1bwKCJEyiq2+5GQtD2e7uP0+j5iGyn+8a/JCLQATaXPTPhLX4QO5Ka1FqWr95gqC5RSzzllCU3LSeS+NqGbrS2nl0rAM0ffoGuWsDbTjyPHjoFDcMtQ5ddCSDZyfYg7q4Vj9T258scqPKBgRHI2zJ5e/FpMwxp+i+t11jA4ovSfuNutD/svFGgklsLm+/X03vihIiVCyHqY9LIhUTIlaw5offee7TZsYJQBJmwRiCyz4sha/TlNMtG6YJ6/8crtQokeikPaFeONqe+g93PW/NoFwASeEGnYF9WF7Cjq1yT6jZBGbZGIlVrXlNRxCBOszi+Z/FRExSVVyqPtC1k1NhsxJb+reFtYT4uCADhkNczWY/6NzS5NPXQcrZmru/fNnbt1MpNjWQbOeibfvikiXpKGw0RGJTTDBGoxKcCt/Jtoxh4AqTe6h3XR8eGPmzc9pmG7QkYfCCFfHfHPh8c1PmuIL9wgnDsQwt73/pU7i3PCHCK2SjrfwgcmDzTZLq660P+Q5nDsdd7uaQCD7hu1nh09vmFp2m76xrhz7M7gtYw9QROOtLZP9sCZfT4UbwuUC6yr8KkZsGx1Kk3SIGZA4BMxDtxDNBqrqRtQ+M1qcKCNpR3XXQLVmjVxjMaFUBjz30BnPk5hS4bnA3J4aLWf8naBHoBP80Dj4gMK3Iq8pNw1WS5KjSCI1A9NAoZKDZ7q/G2BWtQmL6V4cWtx9zout9pVZIko031Pwo5I/bKBhT4vfL++NwDyjWIL7+iWtZX2+0dfw894yI5O0sa1AWBQV3+vCd04+17hvBhMVKnet12ytPODB5JvcpEDneO8aC+19THG6LnGm0fFCX2FniyPycA1ArMF3gXSYrsx/be1fYPuuUOdFp4cV0uvyo635RT9nj1tXOwgde3Bq6XhKWEKo8Yu3gAIfV9NESf4Cu9PKnlXXuJZyKlmNriutc0wYv7RY9m25seN18eaX4n5HFOyJH95fkoEoEMEYXTs/7jpXU+Gh53ju0rC3qGGYAOstd030ySLFhm1ryZSgtJAnVUIwcHDqvHcgtlsML1bqxMaZWWUl3rDKaHU3UVCFtN4gdQbeTrnJr7xl1INatXqEWx2Tjt1vQSAaSnIQzr8yf0EWdlUSFoeHJerOob/0ZSK9mK5p/yC7tqZq8ncszySz5OMUaOuBTNU7uTob98ZXvuzqLWJhnRGdVZRoVuzOGyJL8Zc2aj4iu++vdl9rWwmxavOkYDfAhXVWQri3E5v6CeHsQ+oJb7eQPIXG179KZBWYBsBBj1XAoxp9kLSa8GYCT65ZAyvPZBWMI77/r8rOpJ/3hSj11rvQTbEzt7g02iLlo/Hmz9AJwdwmIvOQmsjFgn2ruJO1/TGTOgmN5CPdfiSfhO86ylQNDn/Ie+6GczpcPxTt8HnSWvn8abL/fV/fM9S45YOcdR2bXAJbndSW5TeObFcmFEhWpyV7A3V0w5LebWwCEBqrduAbiCDGWbTOs6HZJN00ipJgLiOmhj8dfhG4TbLQeS3hD451ojjPw1QeGk5ivW7fB4gAybNDuE7bKj2CUOWIki8tiIh1ncQUHpkYJpAnsl3WgsW62gVLvT9VFWfOOZ33oaV7zvNc/7DSugIk+POA8ynJzHv/z7xd7Y4UiTYSq8F2dHvqjFi05Gwd4GD3B0GV2Vr8imAsqrhmfk1T2Xl+5LJhTmlxLqIa1BF7xgdURZzxxauOfoXjuJPQQJPtNvqp5mCoCIyhOsefEAi2hGHw1oQwL+vKZucBvJPKNVwv7ppOfk/mHIeHkXe0MyNUtX/jVyip5wuMcl9eG4/RrliFWEQMsBIDahXHHbJEJdq4Aa6XDIWREqT9uguQzEE4H2dQEIYCA/YnK0hRV1A9EpbY+jbuv2k60+toNYOUu2hjgHdY1KYlpVO0KQhk75yMXJuaTCWVP0FoKO+tQbub55sJw/1HbEvvbCTQuFm1pENBw3/xM0CQmg70unal0Bg1+i+A05XiV9+cvxnP8Ra1D4sMoixy2k+tdoqF/vNQnlZyv39BjW0Uhzxxcx563e7qRzQe66vmMp90//75S8yXyBKmkpWcqY/5cYL6WsgQpNSTGdM1lq0D2gDl3MkredEjlnwLD88c2hDWU2lWzbK1oMKpdHkXxoQ1q4TgFUzAkeazFFgrXRipox91Qytlf0MkBv1gMy/xSqn2SKrb085/dtp5t5fZ7icdKHKcedBoGKuT9K2SGrO+zPE4NARuQczfj2qRDZ87Pg3FqxvhmqS+N46JAtaWKrYNt6Rn1TYgLR8NnUb2cnk9Tg65uTCQBaOBP+Us6o2vitNRlszm6L/zcdnW/Cz0Vi7OsBI2AH01q5Ai96VvG6swAAfuBumAAmkPsUogSR6t8VZMwPXmFWHPuv4PoqE/1VxOBWy9rTSNX4UxJo3fjMT+RGwNcub94Q6Ddfd5PJZ7g9mPEQ+7S3ZStJiCBd4BR2JtZO8W+ok8QWzCx+krHSpqaNo5cOArxDzOoDMAm941ykYhcfx1WdW20ruATN3/5rddbQ/khGapxlP5vOrsg+7j3bqF0mjzr5/bWaOMA524Ig1JQBoVSl9E7InAwzbBM8kjPQu7Yk89ys1TygmrmI5mlfhZSUGA6G6uqOb7DOV7dERoBRwBFsycLft+K5gdSYrElq2N+UWidiiyi1kFkhfVM5rMpSqVlz0WN+KuzIAaqsADLrUMgoK/l650RK+4Hb+YYn1zKuIDIpCAIwHxPo9FWzBqt1kSXoVCHx/DgN4DjixiCBpmb2S6N/CfH7gkYwA1ewvZKMwwCBrxsySIxaZwN/NY4OBmQbRWnLuXLwC6A/oeaZWk6+ug53immnLvkICgV6nBO7KzuOOVustLC/ne7ay0qFXPLsU3j2c8FaqfuphjPNk31Ng/MiCtLQpj04pMFfdxATrPLy9ago/SdZYMTVekYEMQ7jplca+Tvag3QABl+aF442GEJHhD1/5KBImFd8DCbQ74Pl/U62/gL1gsmkp6PXd3vSC8FrO3IUHBFXXsMhl/2QGQIhzk9ykDWgtn30vkSFAx5hNOcfJXdRV37/K2jkeVS0ugT2bQl/2Ln16t0M6p6ei8pt0nE3qsYXU99h/rhDQWFCHbVRBWWKpuYlZL5Fynpqf9ax+QRtLZjUYqFV/RohxL+slsC0r6b8OGjm0WMqtfsRlmZGxawa5wCC9Og/nqWQXyw/4LBQCBl1rOMFhBhT8oQhqApg4w+c83rCOupPJfzqcll91Xd9jaymd1Qjek2uFhgmCupy0sVpGeD9S8j9IblmkYQ551iwcpWLzKpOmYyXdGQyVyJUEEE4CGHv+klIY+tFs+ZrXQjL9zjW+DIZC/+W4pnwPQVYT1qAGN0yc1s4vXUBeAS6lLaN0mAHc2QT3jGlf2Dc+E1S3kr9LZBuBKYoNH0KDYJudrhEioHIR7GxmSee0QFhKxF5MEtdeTfheutxaQJCiAeULne2TAylPrw41u8PkMOLmRztcNlq11Ef0ODWRj6ZsUuHyBXO54zeVoTwnqwCtbs1jtL+2Y5ihOer6CDGEaQwfsUm5OxINkEua+ubw6rI4/JGjXXl1+/tNI6LVCYHkb5pZ5Y0a/x+zri8SqpZ/s3uduGvrWCfBBd6TmVCuMStovrJKOx1lY/droT+VaCIah6PTO2enZJI552YufPuxEaFGSe3iNAnmFfSrJ8vg+VgfLzrApAUqC9Ce7/Q1W2jCG2Es82N58hduZYrgr6fzUgUWqvValYW8Bwc/+sFcvphUUtYSOg5BP8Ww+Bs/zmwOU1lrY4PvIVccrZWvH7FI0TWsajHCtuAUOTM5yv2poOGCWsFG+eHd8UV2JY73HpiMHTsVdqRaS7oO1TGenMYqMu5evY3o3AmkC8+IDEJ+pkcquvYuvTcW8TTs44Jd0oCycpCGIf2W6y5mLZxqhGqtKB/Dh/cMlx3vZ6PI4YNM36x7qaqlKxMmRxLZIdMK53x1ytM7VQWTv+aqSbedXJaYN2UAljRBdoSHSo1IwxZnOxh2FSQcRBC/zcswAAimG6XYS1OAmzzEIGC3IVDP/2a+a9hnaJUDLhZhcZ6auAZomSxDlZ4nQf10r478I3RSwCGqzK2G0zzL5jm+bX7Y7Rp5C20nom3T89gh6YuOxXez3kqZjNPdJxtBhNDdM+gDLJmIm2viFVITk6btvIGmKIIN6trfxIEVP/k3//JMLUxmaXQwbaY4bNBEi3lDn/iz+vw7/PtdNz/ZLm19GHfkXVh9UJSQR49G3wCT9QpeoYbDnskOrn2ayQSSv27lvlcWFXpLckjFK22R/ret81xyelhgXR9xb0+wZZw5Jx47rPfjdwMGrKk/wWJs4I44vf4baCfTz/1TSEAzBxyRrJIQz0kbgAJdMEQNmAVxkbzHAHZjy6Vjwe1ry6soX2KzPUG80TkRFsTyd7F/cIVKk+IkAY50fScZlptfG33tOWUGI4Aw88e0DGhInL16rdrzTRJyCjE2K1GjC9z3dbinXvjHcE6WqC8mUUW2vhQfRDcehyPMgxrOOZGj87MnyKBLQJBWAj2efubRJvlIM/SzXRKZy2b5tSpxwybIGTg8kO83OmUsGrygSvj+RZm9i8ekA6+3StOpXOzpwKf4tD1c5/xiqr7VR+ya0xZwA0cZLPDz3E1ZqROP3ob1DsVRBVJ0IzjNJSy2F9U7LQInMg9SThlao9un5ZBVbrecKPHZ69Sf0iyv/GH5p5Yb0TwE3l63IcJ1uGWtnTnzE5ePfFMsciwZ4svbTX/bgqrIHRjs9YPRnethqwegt99JNGF6dVzP0GppLEeUECw/TP9uzA+NvxUDmZwEONvUmnlLlYVGbwyUJLBs/s8z4FQbXQwMs7wdNt2eghr/7LQtaMuiLo6cPMePvOw0frtRmqnk7EPMVtzaXCoMxiEnVjdcwOhIWtr93f80/TTjzqLMih21f+GNc6oCuTbparCwV9RC5TKxGzyD/4kXqTCkLcq7Cx0WL4XLfREZtlkmx4ZI64Ft7ypYjUjb9N6gUgdrUgs7YPMuPQAcgPYakPs5GVo0H9FEmRnhRO+Ysy9xaiumKsQL96WO+Ijx9f6ucLfS2IAEdJDApuV9twec9/XboZhknPlgIOX8swlX7I/RlyPwWT1FjGH5qTnPlBfTLcYozTdzRHoN/huqzWwtXrAc4AIPVFt4p2G+FvSQNzgIQm6gH4l/V5Gr/D7BW+/4YAkdmvTNeNnNweMJfJSl/I4PJZeSPcZyBtmbZowGZ3uAznSvQhcNgMscVoSoj7APrrGV5UhGL4FNsWUBi6SNjtP/pTlqyEms7aLa+iluMr7CR8poqCCkdnaSvWKSe/QG7rprj0NBo9WavlpFS+3uI71Xo6SuRW5mhNKd3F5yKBjsw3Y5S4zsqTZvaYTXYl+yP+/BGZZkikCnfMarco79KZ0E9ylpw6lLaH5cJluxO8t/82JOw++eQ5YrRcF5GVxxEErIA0MRR6VUquBIvGIIXVmGzrikeh7qUjWm3Zw1fO1tuAIW3WCFBVYI+bckh6XwaYLho13hNEE8nxiklcJLIVbk5SzeBQxmDLXCHHdk9tmh+akoONrcWh7kwXS+SrbCeY0x75eY5Udr+c4/VFwLOka18gZJcUu1BqMz44Q4Rp4Q4WQO9Z/sLvpo+B4pwyVBAwQpLmHLtJruzl1wPvjYtWh/F4kXuPvFusM9DOUaYge/FyYOYpgq4C+FnesAoaRV6I4oBhvHMhT4fMhpmmfFlJWC73kflmj2DRjK/q5g3vYeWmyfOvq4NryH1ARL10DibflO2uHGqfcLJgShaL8617wRBN/3e2vEsBo3AGcQbZBDpyUBsMnf6W8FpRm6+AWW51vG0PrtbwROP/RaeA0Sj2+aqNQZ6mLo+MZA4DMXweRSuBEHn2FIRXUQ8zPkZFRQ86H7r/OpHEdZP4vSrAxg9Nzq/9Oe4NIYuUBkY40S8/2lL/Dyq4wLz6LiNFwQbnaRPivWFH0ydxkXCs1zRRhs3wnZVWqSAjn/1YNBCrmzhEldsaxVvyGfyMpY8m7dtU7lufntzFaeLfj/Rpx9znh9FnPv+0ddHj8czwanFp1sk+I+EiKausTjDF1ofbKGl6o+N5QNmT7DDZS1W7RwGwPLwNcZyboLqi3QwX9QYrd9APaLKUqXcfipCzmMgx5KvmYjTJa67mg5VdWj9Lpt7COfEBIIINGKIDHsEGUCi7GZGURUJXexd49wu+kgnE/jduBozRoGXPWIBVM1CyPLoqLHgri80B2v5vV7dliBOV2iKvN2rbJXPkLMflVi8El2WguD/aSLWUKpkbVffeoAWpRPiKpRUCGil7lPMcJQKad4Cwx9M7qC5GZS5ewIZja3EKzkHyIfbcRuG2rzH/TcOWXwo38/FkGztqOSKYgKzVljx02MWMAl7L1tGSRPQPsUxKsOPoZrEiq037/XXSklEv/oEdAka5IHYLKwS1PQFk+GpsTi6mxhmozg2mPcps1vrBKGYV7s/DRw6EwpyI6AtrMkSZe017GljfCzVveWMgj1Ck+wJhYXfKo4LhhyGU+2dfYVp3KXKqALHxzuLKI/q/eHkyhGzDp943U1kT5jZr2lAT8suNlT61F11zP/jp38PIiYbwsnR+cdHF0PltvEZ9iJaBNYDQGKwCdngOrnmiqGIe8AE4S7Vg8W63SVNjl/kdp360bRmWN0wYjvSV+Tx8Xf50/KpZnMSgEJ101BeB3bbreCUmziraL0CgEc5JvA9KPKl8IN/SqtJKdGIegBU0zfuWfK4geABFMi4fgBpL9jJuulp7k4gQAOesQGdv2zNSTOn5PfhCE9UqhszCL8gtqEsnOb4Ff9M1jBC4Eg5hy8Zy0VFVy3MJ1MIDHI+Feb0fTbj42CGgFn6pDLaC9ebYLbJoAkbM8Zw2RIiADoxcyVEag/HGDaszTXQB8kN26ZMVaSEHh3ANIZJf9mQqxy527/5GFAVVUAGgMHUirK0AOj7AT9rplwP6srykKAxeMJkGT/1h+UAC4AAAA',caption:'The Hidden Oasis · Farm experiences',kind:'Farm trails',theme:'farm'},
      {type:'iglink',href:'https://www.instagram.com/stories/highlights/18045745039679988/',caption:'Rajgad',kind:'Sahyadri treks',theme:'trek'},
      {type:'iglink',href:'https://www.instagram.com/stories/highlights/18073195648779028/',caption:'Aadrai',kind:'Sahyadri treks',theme:'forest'},
      {type:'iglink',href:'https://www.instagram.com/stories/highlights/18100700551904769/',caption:'Ladakh',kind:'Himalayan journeys',theme:'mountain'},
      {type:'iglink',href:'https://www.instagram.com/stories/highlights/18121784386516721/',caption:'Manali',kind:'Mountain escapes',theme:'mountain'},
      {type:'iglink',href:'https://www.instagram.com/stories/highlights/18087518114625232/',caption:'Rajmachi',kind:'Sahyadri treks',theme:'trek'}
    ];
    const configured=Array.isArray(state.highlights.socialLinks)?state.highlights.socialLinks.filter(x=>x&&x.enabled!==false&&/^https:\/\/www\.instagram\.com\//.test(x.href||'')).map(x=>({...social.find(y=>y.href===x.href),...x,type:'iglink'})):social;
    const items=[...configured.slice(0,2),...original,...configured.slice(2)],arc=sec.querySelector('.wo-arc'),all=sec.querySelector('.wo-all-highlights'),pause=sec.querySelector('.wo-arc-pause'),more=sec.querySelector('.wo-highlights-more'),reduced=window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if(!items.length){arc.hidden=true;sec.querySelector('.wo-arc-controls').hidden=true;more.hidden=true;return sec;}
    let center=0,paused=reduced,inView=false,timer=0,observer=null;
    function mediaLink(hl){
      if(hl.type==='iglink')return hl.href;
      if(hl.type==='ig'&&/^[\w-]+$/.test(hl.code||''))return 'https://www.instagram.com/p/'+hl.code+'/';
      if(hl.type==='yt'&&/^[\w-]+$/.test(hl.videoId||''))return 'https://www.youtube.com/watch?v='+hl.videoId;
      if(hl.type==='video'&&/^https:\/\//.test(hl.src||''))return hl.src;
      return null;
    }
    function card(hl,i,loop){
      const c=document.createElement('article');c.className='wo-highlight-card';c.dataset.idx=i;
      const matched=hl.type==='iglink'&&allSections().flatMap(x=>x.items||[]).find(x=>String(x.name||'').toLowerCase().includes(String(hl.caption||'').toLowerCase())&&hl.caption);
      const imgSrc=hl.thumb||(hl.type==='photo'||!hl.type?(hl.src||typeof hl==='string'&&hl):null)||(matched&&matched.coverImage?.url)||null;
      if(imgSrc&&typeof imgSrc==='string'){const img=document.createElement('img');img.alt=hl.caption||'Trip highlight';img.loading='lazy';img.onerror=()=>{img.remove();const fallback=document.createElement('div');fallback.className='wo-highlights-art theme-'+(hl.theme||'trek');fallback.innerHTML='<span>WANDERER<br>OUTDOORS</span>';c.prepend(fallback);if(!mediaLink(hl)){const b=c.querySelector('.wo-highlight-open');if(b){b.textContent='Photo unavailable';b.disabled=true;}}};img.src=imgSrc;c.appendChild(img);}
      else{const backdrop=document.createElement('div');backdrop.className='wo-highlights-art theme-'+(hl.theme||'trek');backdrop.innerHTML='<span>WANDERER<br>OUTDOORS</span>';c.appendChild(backdrop);}
      const cap=document.createElement('div');cap.className='wo-highlight-caption';
      const label=document.createElement('span');label.textContent=hl.kind|| (mediaLink(hl)?'Watch the original':'Trip highlight');cap.appendChild(label);
      const title=document.createElement('strong');title.textContent=hl.caption||'From the trails';cap.appendChild(title);
      const button=document.createElement('button');button.type='button';button.className='wo-highlight-open';button.textContent=mediaLink(hl)?'View original ↗':'View photo ↗';
      button.onclick=()=>{if(loop&&i!==center){move(i-center);return;}const link=mediaLink(hl);if(link)window.open(link,'_blank','noopener,noreferrer');else if(imgSrc){const photos=original.filter(x=>x.type==='photo'&&x.src).map(x=>x.src);openLightbox(imgSrc,photos.includes(imgSrc)?photos:[imgSrc]);}};cap.appendChild(button);c.appendChild(cap);
      if(loop){c.addEventListener('click',e=>{if(e.target===button)return;if(i!==center)move(i-center);});}
      return c;
    }
    const cards=items.map((hl,i)=>card(hl,i,true));cards.forEach(c=>arc.appendChild(c));
    function draw(){cards.forEach((c,i)=>{let delta=(i-center+items.length)%items.length;if(delta>items.length/2)delta-=items.length;c.style.setProperty('--arc-i',delta);c.style.setProperty('--arc-dist',Math.abs(delta));c.style.zIndex=String(10-Math.abs(delta));c.classList.toggle('is-active',delta===0);c.classList.toggle('is-outside',Math.abs(delta)>2);c.setAttribute('aria-hidden',String(Math.abs(delta)>2));c.querySelector('button').tabIndex=Math.abs(delta)>2?-1:0;});sec.querySelector('.wo-arc-count').textContent=(center+1)+' / '+items.length;}
    function move(d){center=(center+d+items.length)%items.length;draw();}
    function syncTimer(){clearInterval(timer);if(inView&&!paused)timer=setInterval(()=>move(1),3500);pause.textContent=paused?'Play loop ▶':'Pause loop ❚❚';}
    function shift(d){paused=true;syncTimer();move(d);}
    sec.querySelector('[aria-label="Previous highlight"]').onclick=()=>shift(-1);sec.querySelector('[aria-label="Next highlight"]').onclick=()=>shift(1);pause.onclick=()=>{paused=!paused;syncTimer();};
    let startX=null;arc.addEventListener('pointerdown',e=>{startX=e.clientX;});arc.addEventListener('pointerup',e=>{if(startX!==null&&Math.abs(e.clientX-startX)>45)shift(e.clientX<startX?1:-1);startX=null;});
    arc.addEventListener('focusin',()=>{paused=true;syncTimer();});arc.addEventListener('pointerenter',()=>{clearInterval(timer);});arc.addEventListener('pointerleave',syncTimer);
    if(window.IntersectionObserver){observer=new IntersectionObserver(entries=>{inView=entries[0].isIntersecting;syncTimer();},{threshold:.25});observer.observe(arc);}
    else{inView=true;syncTimer();}
    more.onclick=()=>{const open=more.getAttribute('aria-expanded')==='true';more.setAttribute('aria-expanded',String(!open));all.hidden=open;more.innerHTML=open?'Explore more <span>↗</span>':'Show less <span>↑</span>';if(!open&&!all.childElementCount)items.forEach((hl,i)=>all.appendChild(card(hl,i,false)));};
    sec.querySelector('#addVideoBtn').onclick=addHighlight;
    viewCleanups.push(()=>{clearInterval(timer);if(observer)observer.disconnect();});draw();syncTimer();return sec;
  }

  function addHighlight(){
    openModal({
      title:'Add highlight',
      fields:[
        { key:'type', label:'Type (photo / video / yt / ig)', placeholder:'photo' },
        { key:'src',  label:'Image / Video URL', placeholder:'https://…' },
        { key:'videoId', label:'YouTube Video ID (if type=yt)', placeholder:'dQw4w9WgXcQ' },
        { key:'code', label:'Instagram shortcode (if type=ig)', placeholder:'Cxxxxxx' },
        { key:'caption', label:'Caption' }
      ],
      onSave:(vals)=>{
        const item = {
          id: h('hl'),
          type: vals.type || 'photo',
          caption: vals.caption || ''
        };
        if(item.type === 'photo') item.src = vals.src;
        else if(item.type === 'video') item.src = vals.src;
        else if(item.type === 'yt') item.videoId = vals.videoId;
        else if(item.type === 'ig') item.code = vals.code;
        (state.highlights.items = state.highlights.items || []).push(item);
        saveState();
        renderActiveView();
      }
    });
  }

  // --------------------------------------------------------------
  // 6. Reviews View & Google Reviews Integration
  // --------------------------------------------------------------
  function buildReviewsView(){
    const view = document.createElement('div');
    view.className = 'view-reviews wrap';
    view.appendChild(buildBreadcrumbsEl([
      { title: 'Home', path: '' },
      { title: 'Traveller Reviews' }
    ]));

    // Header — reviews view has no specific section config; use empty colors object as safe default
    const secColors = {};
    const head = document.createElement('div');
    head.className = 'category-header';
    head.innerHTML = `
      <span class="kicker">Verified Feedback</span>
      <h1>What our travellers say.</h1>
      <p>Stories from summit climbs, valley crossings and winter night camps with The Wanderer Outdoors.</p>
    `;
    view.appendChild(head);

    // Google Reviews Integration Banner
    view.appendChild(buildGoogleReviewsBannerEl());

    // Approved Customer Testimonials Grid (manual, clearly labelled)
    const manualWrap = document.createElement('div');
    if((state.reviews || []).length || g_showManual()){
      const sub = document.createElement('h3');
      sub.style.cssText = 'font-size:20px;margin:8px 0 4px;';
      sub.textContent = 'Verified Customer Testimonials';
      manualWrap.appendChild(sub);
    }
    const revGrid = document.createElement('div');
    revGrid.className = 'review-grid';
    revGrid.style.cssText = 'margin:18px 0 40px;';

    const revs = (state.reviews || []).filter(r => r && (r.text || r.name));
    revs.forEach(rv => {
      const card = document.createElement('div');
      card.className = 'review-card';
      if(rv.photo){
        const im = document.createElement('img');
        im.className = 'review-photo';
        im.src = rv.photo;
        im.alt = rv.name || '';
        card.appendChild(im);
      }
      const p = document.createElement('p');
      p.className = 'review-text';
      p.textContent = '“' + (rv.text || '') + '”';
      card.appendChild(p);
      const by = document.createElement('div');
      by.className = 'review-by';
      by.innerHTML = `<strong>${escapeHtml(rv.name||'Explorer')}</strong> <span class="muted">${escapeHtml(rv.role ? '· ' + rv.role : '')}</span>`;
      card.appendChild(by);
      revGrid.appendChild(card);
    });
    manualWrap.appendChild(revGrid);
    view.appendChild(manualWrap);

    // Optional LIVE Google Reviews section (server-proxied, never exposes a key)
    const g = state.googleReviews || {};
    if(g.enabled && g.method === 'places' && g.placeId){
      const liveWrap = document.createElement('div');
      liveWrap.className = 'google-live-reviews';
      liveWrap.style.cssText = 'margin:10px 0 60px;';
      liveWrap.innerHTML = `
        <h3 style="font-size:20px;margin:0 0 4px;">Google Reviews</h3>
        <div style="display:flex;align-items:center;gap:10px;margin-bottom:14px;">
          <span class="google-stars" style="font-size:18px;color:#EA4335;">★★★★★</span>
          <span class="muted" id="gCount">loading…</span>
        </div>
        <div id="gReviewsGrid" class="review-grid" style="margin:0;"></div>
        <div id="gReviewsState" class="muted" style="margin-top:12px;font-size:13px;line-height:1.5;"></div>`;
      view.appendChild(liveWrap);
      setTimeout(() => loadGoogleReviewsInto(liveWrap), 40);
    }

    return view;
  }

  function g_showManual(){
    const g = state.googleReviews || {};
    return g.showManual !== false;
  }

  // Fetches live Google reviews from the server proxy (/api/google-reviews).
  // The Google API key is NEVER sent to the browser — it lives in the server
  // environment (.env). We handle loading / empty / error / unavailable states
  // honestly and always fall back to the manual testimonials + Google link.
  function loadGoogleReviewsInto(wrap){
    if(!wrap) return;
    const g = state.googleReviews || {};
    const grid = wrap.querySelector('#gReviewsGrid');
    const stateEl = wrap.querySelector('#gReviewsState');
    const countEl = wrap.querySelector('#gCount');
    if(!g.placeId){
      if(countEl) countEl.textContent = '';
      if(stateEl) stateEl.textContent = 'Google reviews are not configured yet.';
      return;
    }
    const limit = g.limit || 5;
    fetch('/api/google-reviews?placeId=' + encodeURIComponent(g.placeId) + '&limit=' + encodeURIComponent(limit))
      .then(r => {
        const ct = r.headers && r.headers.get ? r.headers.get('content-type') : '';
        if(!r.ok || !ct || ct.indexOf('application/json') === -1) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(data => {
        const reviews = (data && data.reviews) || [];
        if(countEl) countEl.textContent = (data.rating ? data.rating + ' · ' : '') + reviews.length + ' shown';
        if(!reviews.length){
          if(stateEl) stateEl.textContent = 'No Google reviews to display right now — but you can leave one from the button above.';
          return;
        }
        reviews.forEach(rv => {
          const c = document.createElement('div');
          c.className = 'review-card';
          const stars = rv.rating ? '★ '.repeat(Math.max(1, Math.min(5, rv.rating))) : '';
          c.innerHTML = `
            <p class="review-text">“${escapeHtml(rv.text || '')}”</p>
            <div class="review-by">
              <strong>${escapeHtml(rv.author_name || 'Google User')}</strong>
              <span class="muted">${stars ? escapeHtml(stars.trim()) + ' · ' : ''}Google</span>
            </div>`;
          grid.appendChild(c);
        });
        if(stateEl) stateEl.textContent = 'Reviews sourced live from Google' + (g.attribution ? ' · ' + escapeHtml(g.attribution) : '') + '.';
      })
      .catch(err => {
        if(countEl) countEl.textContent = 'unavailable';
        if(stateEl) stateEl.textContent = 'Live Google reviews are temporarily unavailable (the server proxy may not be deployed or the Place ID may be incorrect). Your manual testimonials above remain visible. (' + (err && err.message ? err.message : 'network error') + ')';
      });
  }

  function buildGoogleReviewsBannerEl(){
    const g = state.googleReviews || {};
    const banner = document.createElement('div');
    banner.className = 'google-reviews-banner';
    const placeId = g.placeId || '';
    const reviewUrl = g.reviewUrl || (placeId ? `https://search.google.com/local/writereview?placeid=${placeId}` : 'https://www.google.com/maps/search/The+Wanderer+Outdoors');

    const scoreHtml = g.rating
      ? `<div style="display:flex;align-items:center;gap:10px;">
            <span class="google-score">${escapeHtml(g.rating)}</span>
            <span class="google-stars">★★★★★</span>
          </div>`
      : `<div class="google-stars" style="font-size:22px;">★★★★★</div>`;

    banner.innerHTML = `
      <div class="google-reviews-badge">
        <svg viewBox="0 0 24 24" width="36" height="36" style="flex:none;"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/><path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"/></svg>
        <div>
          ${scoreHtml}
          <div class="google-caption">${g.rating ? 'Google Business Rating' : 'Reviews on Google'}</div>
        </div>
      </div>
      <div>
        <a href="${escapeHtml(reviewUrl)}" target="_blank" rel="noopener" class="btn-ghost" style="font-weight:700;">⭐ Review Us on Google</a>
      </div>
    `;
    return banner;
  }

  function buildReviewsTeaserEl(){
    const sec = document.createElement('section');
    sec.className = 'reviews';
    sec.style.cssText = 'padding:60px 0;background:var(--bg-soft);';
    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    wrap.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:flex-end;margin-bottom:24px;flex-wrap:wrap;gap:12px;">
        <div>
          <span class="kicker">Testimonials</span>
          <h2 style="margin:0;font-size:clamp(26px,3.5vw,36px);">Real stories from the trails.</h2>
        </div>
        <a href="#/reviews" class="btn-ghost" id="viewAllReviewsBtn">See all reviews ▸</a>
      </div>
    `;
    const btn = wrap.querySelector('#viewAllReviewsBtn');
    if(btn) btn.addEventListener('click', (e) => { e.preventDefault(); navigate('reviews'); });

    const grid = document.createElement('div');
    grid.className = 'review-grid';
    (state.reviews || []).slice(0, 3).forEach(rv => {
      const c = document.createElement('div');
      c.className = 'review-card';
      c.innerHTML = `
        <p class="review-text">“${escapeHtml(rv.text || '')}”</p>
        <div class="review-by">
          <strong>${escapeHtml(rv.name || 'Explorer')}</strong>
          <span class="muted">${escapeHtml(rv.role ? '· ' + rv.role : '')}</span>
        </div>
      `;
      grid.appendChild(c);
    });
    wrap.appendChild(grid);
    sec.appendChild(wrap);
    return sec;
  }

  // --------------------------------------------------------------
  // 7. Blog System
  // --------------------------------------------------------------
  function buildBlogListView(){
    const view = document.createElement('div');
    view.className = 'view-blog wrap';
    view.appendChild(buildBreadcrumbsEl([
      { title: 'Home', path: '' },
      { title: 'Blog & Trail Guides' }
    ]));

    const secColors = {};
    const head = document.createElement('div');
    head.className = 'category-header';
    head.innerHTML = `
      <span class="kicker">Mountain Journal</span>
      <h1>Trail Guides &amp; Outdoor Stories</h1>
      <p>Practical trekking tips, gear packing lists, monsoon safety and Himalayan trail insights.</p>
    `;
    view.appendChild(head);

    const grid = document.createElement('div');
    grid.className = 'blog-grid';
    (state.blogs || []).filter(b => b.published !== false).forEach(b => {
      const card = document.createElement('div');
      card.className = 'blog-card';
      card.innerHTML = `
        <div class="blog-card-media" style="background-image:url('${escapeHtml((b.coverImage && b.coverImage.url ? b.coverImage.url : b.coverImage) || PH.trek)}');"></div>
        <div class="blog-card-body">
          <span class="blog-tag">${escapeHtml(b.category || 'Trail Guide')}</span>
          <h3>${escapeHtml(b.title)}</h3>
          <p>${escapeHtml(b.excerpt || '')}</p>
          <div class="blog-meta">
            <span>⏱ ${escapeHtml(b.readingTime || '4 min read')}</span>
            <span>📅 ${escapeHtml(b.date || '')}</span>
          </div>
        </div>
      `;
      card.style.cursor = 'pointer';
      card.addEventListener('click', () => navigate('blog/' + (b.slug || b.id)));
      grid.appendChild(card);
    });
    view.appendChild(grid);
    return view;
  }

  function buildBlogArticleView(article){
    const view = document.createElement('div');
    view.className = 'view-blog-article wrap';

    if(!article){
      view.innerHTML = `<p class="muted" style="padding:60px;text-align:center;">Article not found.</p>`;
      return view;
    }

    view.appendChild(buildBreadcrumbsEl([
      { title: 'Home', path: '' },
      { title: 'Blog', path: 'blog' },
      { title: article.title }
    ]));

    const art = document.createElement('article');
    art.className = 'blog-article';
    art.innerHTML = `
      <div style="margin-bottom:20px;">
        <span class="blog-tag">${escapeHtml(article.category || 'Adventure Guide')}</span>
        <h1 style="font-size:clamp(28px,4.5vw,44px);margin:10px 0 14px;letter-spacing:-.5px;line-height:1.2;">${escapeHtml(article.title)}</h1>
        <div style="font-size:13.5px;color:var(--muted);display:flex;gap:14px;flex-wrap:wrap;">
          <span>By <strong>${escapeHtml(article.author || 'The Wanderer Outdoors')}</strong></span>
          <span>📅 ${escapeHtml(article.date || '')}</span>
          <span>⏱ ${escapeHtml(article.readingTime || '5 min read')}</span>
        </div>
      </div>
      ${article.excerpt ? `<p class="blog-article-excerpt" style="font-size:17px;line-height:1.7;color:var(--muted);margin:0 0 22px;">${escapeHtml(article.excerpt)}</p>` : ''}
      ${article.coverImage ? `<div class="blog-article-hero" style="background-image:url('${escapeHtml(article.coverImage && article.coverImage.url ? article.coverImage.url : article.coverImage)}');"></div>` : ''}
      <div class="blog-article-body">
        ${formatSimpleMarkdown(article.content || '')}
      </div>
      <div style="margin-top:40px;padding-top:24px;border-top:1px solid var(--line);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;">
        <button class="btn-ghost" id="blogBackBtn">${escapeHtml((state.buttonLinks && state.buttonLinks.blogBackLabel) || '← Back to Articles')}</button>
        <button class="btn-primary" id="blogCtaBtn">${escapeHtml((state.buttonLinks && state.buttonLinks.blogCtaLabel) || 'Plan a Trip with Us')}</button>
      </div>
    `;
    art.querySelector('#blogBackBtn').addEventListener('click', () => window.history.back());
    art.querySelector('#blogCtaBtn').addEventListener('click', (e) => {
      e.preventDefault();
      openConfiguredDestination((state.buttonLinks && state.buttonLinks.blogCtaHref) || '#/contact');
    });
    view.appendChild(art);
    return view;
  }

  function formatSimpleMarkdown(md){
    if(!md) return '';
    // Escape first; support the simple Markdown commonly entered in Control Room.
    const lines = escapeHtml(String(md)).replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let paragraph = [];
    let list = [];
    const flushParagraph = () => {
      if(paragraph.length){
        out.push('<p>' + paragraph.join('<br>') + '</p>');
        paragraph = [];
      }
    };
    const flushList = () => {
      if(list.length){ out.push('<ul>' + list.map(item => '<li>' + item + '</li>').join('') + '</ul>'); list = []; }
    };
    lines.forEach(line => {
      const trimmed = line.trim();
      if(!trimmed){ flushParagraph(); flushList(); return; }
      const heading = trimmed.match(/^(#{1,3})\s+(.+)$/);
      const bullet = trimmed.match(/^[-*]\s+(.+)$/);
      if(heading){
        flushParagraph(); flushList();
        const level = Math.min(heading[1].length + 1, 4);
        out.push('<h' + level + '>' + heading[2] + '</h' + level + '>');
      } else if(bullet){
        flushParagraph(); list.push(bullet[1]);
      } else {
        flushList(); paragraph.push(trimmed);
      }
    });
    flushParagraph(); flushList();
    return out.join('\n').replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  }

  // --------------------------------------------------------------
  // 8. FAQ View
  // --------------------------------------------------------------
  function buildFaqView(){
    const view = document.createElement('div');
    view.className = 'view-faq wrap';
    view.appendChild(buildBreadcrumbsEl([
      { title: 'Home', path: '' },
      { title: 'Frequently Asked Questions' }
    ]));

    const secColors = {};
    const head = document.createElement('div');
    head.className = 'category-header';
    head.innerHTML = `
      <span class="kicker">Help &amp; Guidelines</span>
      <h1>Frequently Asked Questions</h1>
      <p>Everything you need to know about preparation, booking, safety, and payments.</p>
    `;
    view.appendChild(head);

    const faqWrap = document.createElement('div');
    faqWrap.style.cssText = 'max-width:820px;margin:0 auto 60px;';

    const faqs = state.faqs || DEFAULT_STATE.faqs;
    faqs.forEach(f => {
      const card = document.createElement('details');
      card.className = 'faq-card';
      card.innerHTML = `
        <summary>${escapeHtml(f.q)}</summary>
        <div class="faq-answer">${escapeHtml(f.a)}</div>
      `;
      faqWrap.appendChild(card);
    });
    view.appendChild(faqWrap);
    return view;
  }

  // --------------------------------------------------------------
  // 9. Contact View
  // --------------------------------------------------------------
  function buildContactView(){
    const view = document.createElement('div');
    view.className = 'view-contact wrap';
    view.appendChild(buildBreadcrumbsEl([
      { title: 'Home', path: '' },
      { title: 'Contact' }
    ]));

    const c = state.contact || DEFAULT_STATE.contact;
    const wa = (c.whatsapp || '917387778296').replace(/\D/g,'');

    const sec = document.createElement('section');
    sec.className = 'contact';
    sec.id = 'contact';
    sec.innerHTML = `
      <div class="wrap contact-grid">
        <div>
          <span class="kicker" data-edit="contact.kicker">${escapeHtml(c.kicker)}</span>
          <h2 data-edit="contact.title">${escapeHtml(c.title)}</h2>
          <p data-edit="contact.intro">${escapeHtml(c.intro)}</p>
        </div>
        <div class="contact-info">
          <p><strong>Phone / WhatsApp:</strong> <a class="wa-inline" href="https://wa.me/${wa}" target="_blank" rel="noopener"><span data-edit="contact.phone">${escapeHtml(c.phone)}</span></a></p>
          <p><strong>Email:</strong> <span data-edit="contact.email">${escapeHtml(c.email)}</span></p>
          <p><strong>Instagram:</strong> <a href="${escapeHtml(c.instagramUrl || 'https://www.instagram.com/the_wanderer_outdoors/')}" target="_blank" rel="noopener"><span data-edit="contact.instagram">${escapeHtml(c.instagram)}</span></a></p>
          <p><strong>Based in:</strong> <span data-edit="contact.city">${escapeHtml(c.city)}</span></p>
          <p style="margin-top:20px;">
            <a class="wa-btn wa-big" href="https://wa.me/${wa}" target="_blank" rel="noopener">
              <svg viewBox="0 0 32 32" aria-hidden="true"><path d="M16.04 4C9.96 4 5.02 8.94 5.02 15.02c0 2.2.6 4.26 1.64 6.02L5 28l7.1-1.62a11 11 0 0 0 3.94.72h.01C22.12 27.1 27 22.15 27 16.08 27 9.98 22.1 4 16.04 4zm0 2.2c3.83 0 6.94 3.12 6.94 6.95 0 3.83-3.11 6.94-6.94 6.94-1.2 0-2.36-.3-3.37-.87l-.48-.27-4.03 1.03 1.08-3.93-.31-.5a6.9 6.9 0 0 1-1.06-3.7c0-3.83 3.11-6.65 7.17-6.65zM12.9 10.3c-.2 0-.5.07-.76.36-.27.28-1.02 1-.99 2.43.03 1.44 1.05 2.83 1.2 3.03.14.19 2.02 3.3 5.02 4.5 2.48.99 2.99.79 3.53.74.54-.05 1.75-.72 2-1.41.25-.69.25-1.28.18-1.4-.07-.13-.26-.2-.54-.35-.28-.14-1.65-.81-1.9-.9-.26-.09-.44-.14-.63.14-.19.28-.72.9-.89 1.08-.16.19-.33.21-.61.07-.28-.14-1.18-.44-2.25-1.39-.83-.74-1.39-1.66-1.55-1.94-.16-.28-.02-.43.12-.57.13-.13.28-.33.42-.5.14-.16.19-.28.28-.47.1-.19.05-.35-.02-.5-.07-.14-.62-1.55-.87-2.1-.22-.55-.45-.46-.62-.47l-.56-.01z"/></svg>
              <span>Chat on WhatsApp — ${escapeHtml(wa.replace(/^91/,''))}</span>
            </a>
          </p>
          <form id="generalEnquiryForm" style="margin-top:24px;display:grid;gap:12px;max-width:560px;">
            <h3 style="margin:0;">Send us an enquiry</h3>
            <label>Your name<input name="name" autocomplete="name" required maxlength="120" style="display:block;width:100%;padding:12px;border:1px solid #cbd5cc;border-radius:8px;"></label>
            <label>Email<input name="email" type="email" autocomplete="email" maxlength="200" style="display:block;width:100%;padding:12px;border:1px solid #cbd5cc;border-radius:8px;"></label>
            <label>Phone / WhatsApp<input name="phone" type="tel" autocomplete="tel" maxlength="40" style="display:block;width:100%;padding:12px;border:1px solid #cbd5cc;border-radius:8px;"></label>
            <label>Subject<input name="subject" maxlength="160" style="display:block;width:100%;padding:12px;border:1px solid #cbd5cc;border-radius:8px;"></label>
            <label>How can we help?<textarea name="message" required maxlength="5000" rows="4" style="display:block;width:100%;padding:12px;border:1px solid #cbd5cc;border-radius:8px;"></textarea></label>
            <button type="submit" class="btn-primary" style="justify-self:start;">${escapeHtml((state.buttonLinks && state.buttonLinks.contactSubmitLabel) || 'Submit enquiry')}</button>
            <p id="generalEnquiryStatus" role="status" aria-live="polite" style="margin:0;"></p>
          </form>
        </div>
      </div>
    `;
    const enquiryForm = sec.querySelector('#generalEnquiryForm');
    enquiryForm.addEventListener('submit', async function (event) {
      event.preventDefault();
      const statusEl = sec.querySelector('#generalEnquiryStatus');
      const submitBtn = enquiryForm.querySelector('button[type="submit"]');
      const fd = new FormData(enquiryForm);
      const payload = Object.fromEntries(fd.entries());
      if (!payload.email && !payload.phone) {
        statusEl.textContent = 'Please add an email address or phone number.';
        return;
      }
      submitBtn.disabled = true;
      submitBtn.textContent = 'Sending…';
      statusEl.textContent = '';
      try {
        if (!window.Backend || !Backend.submitEnquiry) throw new Error('Enquiry service is not available.');
        const result = await Backend.submitEnquiry(payload);
        if (!result.ok) throw new Error(result.error || 'Could not save your enquiry.');
        enquiryForm.reset();
        const redir = (state.buttonLinks && state.buttonLinks.contactSubmitRedirect) || '';
        if(redir){
          statusEl.textContent = 'Thank you! Redirecting…';
          setTimeout(() => openConfiguredDestination(redir), 1000);
        } else {
          statusEl.textContent = 'Thank you! Your enquiry has been submitted.';
        }
      } catch (err) {
        statusEl.textContent = 'Could not submit: ' + (err.message || 'Please try WhatsApp instead.');
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = (state.buttonLinks && state.buttonLinks.contactSubmitLabel) || 'Submit enquiry';
      }
    });
    view.appendChild(sec);
    return view;
  }

  // --------------------------------------------------------------
  // 10. Dedicated Booking View
  // --------------------------------------------------------------
  function buildDedicatedBookingView(){
    const view = document.createElement('div');
    view.className = 'view-booking wrap';
    view.appendChild(buildBreadcrumbsEl([
      { title: 'Home', path: '' },
      { title: 'Book Your Adventure' }
    ]));

    const master = document.getElementById('bookingFormMaster');
    if(master){
      const sourceEl = master.content ? master.content.firstElementChild : master.firstElementChild;
      if(sourceEl){
        const clone = sourceEl.cloneNode(true);
        clone.id = 'booking_active';
        view.appendChild(clone);
        wireBookingForm(clone);
      }
    }
    return view;
  }

  // Breadcrumbs Generator
  function buildBreadcrumbsEl(crumbs){
    const nav = document.createElement('nav');
    nav.className = 'breadcrumbs';
    crumbs.forEach((c, idx) => {
      if(idx > 0){
        const sep = document.createElement('span');
        sep.className = 'sep';
        sep.textContent = '>';
        nav.appendChild(sep);
      }
      if(c.path !== undefined && idx < crumbs.length - 1){
        const a = document.createElement('a');
        a.href = '#' + (c.path ? '/' + c.path : '/');
        a.textContent = c.title;
        a.addEventListener('click', (e) => {
          e.preventDefault();
          navigate(c.path || '');
        });
        nav.appendChild(a);
      } else {
        const span = document.createElement('span');
        span.textContent = c.title;
        nav.appendChild(span);
      }
    });
    return nav;
  }

  // --------------------------------------------------------------
  // UNIVERSAL "BOOK NOW" HANDLER (Requirement 2: Fix Book Now everywhere)
  // --------------------------------------------------------------
  window.bookThis = function(secKey, itemId, itemData, preferredBatch){
    // Resolve section and item
    let targetSec = findSection(secKey);
    let targetItem = itemData || null;

    if(!targetItem && targetSec){
      targetItem = (targetSec.items || []).find(x => x.id === itemId);
    }

    if(!targetItem){
      // Global search across all sections
      for(const s of allSections()){
        const it = (s.items || []).find(x => x.id === itemId || x.slug === itemId);
        if(it){
          targetSec = s;
          targetItem = it;
          break;
        }
      }
    }

    const typeStr = targetSec ? bookTypeFor(targetSec) : 'Trek';
    const pkgId   = targetItem ? (targetItem.id || targetItem.name) : (itemId || '');
    const pkgName = targetItem ? targetItem.name : '';

    // Switch view to booking
    navigate('booking');

    // After DOM updates, populate dropdowns and select the item
    setTimeout(() => {
      // Use scoped selectors to avoid matching the hidden master booking form
      const _bkRoot = document.getElementById('booking_active') || document.querySelector('#appMain section.booking') || document;
      const typeSel = _bkRoot.querySelector('#bkType') || document.querySelector('#appMain #bkType');
      const pkgSel  = _bkRoot.querySelector('#bkPkg')  || document.querySelector('#appMain #bkPkg');

      if(typeSel){
        populateBookingTypes(typeSel);
        // Ensure type option exists
        if(!Array.prototype.some.call(typeSel.options, o => o.value === typeStr)){
          const opt = document.createElement('option');
          opt.value = typeStr; opt.textContent = typeStr;
          typeSel.appendChild(opt);
        }
        typeSel.value = typeStr;
      }

      if(pkgSel){
        populatePackages(typeSel, pkgSel);
        // Ensure item package option exists
        if(pkgId && !Array.prototype.some.call(pkgSel.options, o => o.value === pkgId)){
          const opt = document.createElement('option');
          opt.value = pkgId;
          opt.textContent = pkgName ? `${pkgName}${targetItem && targetItem.cost ? ' — ₹' + targetItem.cost : ''}` : pkgId;
          pkgSel.appendChild(opt);
        }
        if(pkgId) pkgSel.value = pkgId;
      }

      // Immediately refresh payment rules and batch options for selected adventure
      const activeBookingRoot = document.getElementById('booking_active') || document.querySelector('#appMain section.booking');
      const formEl = activeBookingRoot ? activeBookingRoot.querySelector('#bookingForm') : document.querySelector('#appMain #bookingForm');
      if(formEl){
        updatePaymentOptionsForSelectedPackage(formEl);
        updateBatchOptionsForSelectedPackage(formEl, preferredBatch);
      }

      // Smooth scroll & highlight
      const formCard = document.getElementById('booking_active') || document.getElementById('bookingCard') || document.querySelector('#appMain section.booking');
      if(formCard){
        formCard.scrollIntoView({ behavior:'smooth', block:'start' });
        [typeSel, pkgSel].forEach(el => {
          if(!el) return;
          el.style.transition = 'box-shadow .3s';
          el.style.boxShadow = '0 0 0 4px rgba(217,88,43,.45)';
          setTimeout(() => { el.style.boxShadow = ''; }, 1400);
        });
      }
    }, 120);
  };

  function populateBookingTypes(sel){
    if(!sel) sel = $('#bkType');
    if(!sel) return;
    const types = [];
    allSections().forEach(sec => {
      const t = bookTypeFor(sec);
      if(t && !types.includes(t)) types.push(t);
    });
    const prev = sel.value;
    sel.innerHTML = '<option value="">Select adventure type</option>';
    types.forEach(t => {
      const o = document.createElement('option');
      o.value = t; o.textContent = t;
      sel.appendChild(o);
    });
    if(prev && types.includes(prev)) sel.value = prev;
  }

  function populatePackages(typeSel, pkgSel){
    if(!typeSel) typeSel = $('#bkType');
    if(!pkgSel)  pkgSel  = $('#bkPkg');
    if(!typeSel || !pkgSel) return;
    const type = typeSel.value;
    const prev = pkgSel.value;
    pkgSel.innerHTML = '<option value="">' + (type ? 'Select specific package' : 'Choose adventure type first') + '</option>';
    if(!type) return;

    allSections().forEach(sec => {
      if(bookTypeFor(sec) !== type) return;
      (sec.items || []).filter(it => !it.visibility || it.visibility.booking !== false).forEach(it => {
        const o = document.createElement('option');
        o.value = it.id;
        let lbl = it.name || 'Untitled';
        if(it.cost)  lbl += ' — ₹' + it.cost;
        if(it.dates) lbl += ' · ' + it.dates;
        o.textContent = lbl;
        pkgSel.appendChild(o);
      });
    });
    if(prev && Array.prototype.some.call(pkgSel.options, o => o.value === prev)) pkgSel.value = prev;
  }

  function getSelectedItemData(pkgId){
    if(!pkgId) return null;
    for(const s of allSections()){
      for(const it of (s.items || [])){
        if(it.id === pkgId || it.name === pkgId) return it;
      }
    }
    return null;
  }

  function updatePaymentOptionsForSelectedPackage(form){
    if(!form) return;
    const pkgSel = form.querySelector('#bkPkg');
    const pkgId = pkgSel ? pkgSel.value : '';
    const item = getSelectedItemData(pkgId);

    const upiLabel = form.querySelector('#payChoiceUpiLabel');
    const cashLabel = form.querySelector('#payChoiceCashLabel');
    const upiRadio = form.querySelector('input[name="payMethod"][value="UPI"]');
    const cashRadio = form.querySelector('input[name="payMethod"][value="Cash"]');
    const upiBox = form.querySelector('#upiDetailBox');
    const cashBox = form.querySelector('#cashDetailBox');

    const upiQrImg = form.querySelector('#upiQrImg');
    const upiIdDisplay = form.querySelector('#upiIdDisplay');
    const upiPayLinkBtn = form.querySelector('#upiPayLinkBtn');
    const upiLinkWrap = form.querySelector('#upiLinkWrap');
    const upiInstructions = form.querySelector('#upiCustomInstructions');
    const upiAmountNote = form.querySelector('#upiAmountNote');

    if(!upiLabel || !cashLabel) return;

    // Default configuration if item does not specify (inheriting from global booking config if present)
    const globalBooking = state.booking || {};
    const pay = (item && item.payment) ? item.payment : {
      cashEnabled: globalBooking.cashEnabled !== undefined ? !!globalBooking.cashEnabled : true,
      upiEnabled: globalBooking.upiEnabled !== undefined ? !!globalBooking.upiEnabled : true,
      upiId: globalBooking.upiId || '7387778296@upi',
      qrImage: globalBooking.qrImage || '',
      paymentLink: globalBooking.paymentLink || '',
      instructions: globalBooking.instructions || '',
      amount: ''
    };

    const cashEnabled = pay.cashEnabled !== false;
    const upiEnabled = pay.upiEnabled !== false;

    // Show/hide radio labels
    upiLabel.style.display = upiEnabled ? 'inline-flex' : 'none';
    cashLabel.style.display = cashEnabled ? 'inline-flex' : 'none';

    // Disabled methods cannot be selected by keyboard or stale form state.
    if(upiRadio) upiRadio.disabled = !upiEnabled;
    if(cashRadio) cashRadio.disabled = !cashEnabled;
    if(upiRadio && !upiEnabled) upiRadio.checked = false;
    if(cashRadio && !cashEnabled) cashRadio.checked = false;
    if(!form.querySelector('input[name="payMethod"]:checked:not(:disabled)')){
      if(upiEnabled && upiRadio) upiRadio.checked = true;
      else if(cashEnabled && cashRadio) cashRadio.checked = true;
    }
    const notice = form.querySelector('#woPaymentNotice');
    if(notice) notice.textContent = (!cashEnabled && !upiEnabled) ? 'Online/manual payments are not available for this trip. Please enquire with the team.' : '';
    updateBookingSummary(form);

    // Populate UPI details
    const upiIdVal = pay.upiId || '7387778296@upi';
    if(upiIdDisplay) upiIdDisplay.textContent = upiIdVal;

    const amt = pay.amount || (item && item.cost ? item.cost : '');
    // Pricing basis has not been confirmed; do not force an ambiguous amount in the generated UPI link.
    if(upiAmountNote){
      upiAmountNote.textContent = amt ? `Published amount: ₹${amt} — confirm payable total before transferring.` : '';
      upiAmountNote.style.display = amt ? 'block' : 'none';
    }

    const effectiveQr = pay.qrImage || (state.booking && state.booking.qrImage) || '';
    if(upiQrImg){
      if(effectiveQr){
        upiQrImg.src = effectiveQr;
        upiQrImg.style.display = 'block';
      } else {
        upiQrImg.style.display = 'none';
      }
    }

    if(upiPayLinkBtn && upiLinkWrap){
      const link = pay.paymentLink || (pay.upiId ? `upi://pay?pa=${encodeURIComponent(upiIdVal)}&pn=${encodeURIComponent(state.brand.name||'The Wanderer Outdoors')}&cu=INR` : '');
      if(link){
        upiPayLinkBtn.href = link;
        upiLinkWrap.style.display = 'block';
      } else {
        upiLinkWrap.style.display = 'none';
      }
    }

    if(upiInstructions){
      upiInstructions.textContent = pay.instructions || 'Transfer via UPI / QR and enter your transaction/UTR reference below. Our coordinator will verify and issue the confirmed receipt.';
    }

    // Toggle box visibility
    const isUpi = upiRadio && upiRadio.checked;
    if(window.Backend && (Backend.previewOnly || (item?.payment?.pricingMode && item.payment.pricingMode!=='legacy'))){
      if(upiBox) upiBox.style.display='none';
      if(cashBox) cashBox.style.display='none';
      if(notice) notice.textContent=Backend.previewOnly?'Preview only: no real payment or booking will be made.':'Online checkout is not active for this payment plan. Contact the team before paying.';
      return;
    }
    if(upiBox) upiBox.style.display = (upiEnabled && isUpi) ? 'block' : 'none';
    if(cashBox) cashBox.style.display = (cashEnabled && !isUpi) ? 'block' : 'none';
  }

  // Returns the batches array for an item, falling back to item.dates string split
  function getEffectiveBatches(item){
    if(!item) return [];
    if(Array.isArray(item.batches) && item.batches.length > 0){
      return item.batches.filter(Boolean).filter(b=>{
        const m=String(b).match(/(?:^|\D)(\d{1,2})(?:st|nd|rd|th)?(?:\s*[-–—]\s*(\d{1,2}))?\s+([A-Za-z]{3,9})\s+(20\d{2})\s*$/i);
        if(!m)return true;
        const month=['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'].indexOf(m[3].slice(0,3).toLowerCase());if(month<0)return true;
        const end=new Date(Number(m[4]),month,Number(m[2]||m[1]));const today=new Date();today.setHours(0,0,0,0);return isNaN(end)||end>=today;
      });
    }
    // Fallback: if batches is a newline/comma-separated string
    if(typeof item.batches === 'string' && item.batches.trim()){
      return item.batches.split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
    }
    // Legacy: item.dates may contain batch info as multi-line text
    if(typeof item.dates === 'string' && item.dates.trim() && item.dates.includes('\n')){
      return item.dates.split('\n').map(s => s.trim()).filter(Boolean);
    }
    return [];
  }

  function updateBatchOptionsForSelectedPackage(form, preselectBatch){
    if(!form) return;
    const pkgSel = form.querySelector('#bkPkg');
    const pkgId = pkgSel ? pkgSel.value : '';
    const item = getSelectedItemData(pkgId);
    const batchSel = form.querySelector('#bkBatch');
    const dateInput = form.querySelector('#bkDate');
    const dateLabel = form.querySelector('#bkDateLabel');
    if(!batchSel || !dateInput) return;

    const batches = getEffectiveBatches(item);

    if(batches.length > 0){
      batchSel.style.display = 'block';
      if(dateLabel) dateLabel.innerHTML = 'Preferred Batch / Departure Date<span class="req">*</span>';
      
      const prevVal = preselectBatch || batchSel.value;
      batchSel.innerHTML = '<option value="">-- Choose your preferred batch --</option>';
      batches.forEach(b => {
        const o = document.createElement('option');
        o.value = b;
        o.textContent = b;
        batchSel.appendChild(o);
      });
      const customOpt = document.createElement('option');
      customOpt.value = '__custom__';
      customOpt.textContent = '📅 Choose a custom / other date…';
      batchSel.appendChild(customOpt);

      if(prevVal && Array.prototype.some.call(batchSel.options, o => o.value === prevVal)){
        batchSel.value = prevVal;
      }

      if(batchSel.value === '__custom__'){
        dateInput.style.display = 'block';
      } else {
        dateInput.style.display = 'none';
      }
    } else {
      batchSel.style.display = 'none';
      dateInput.style.display = 'block';
      if(dateLabel) dateLabel.innerHTML = 'Preferred date<span class="req">*</span>';
    }
  }

  // --------------------------------------------------------------
  // Booking Form Wiring & Submission Logic
  // --------------------------------------------------------------
  function wireBookingForm(root=document){
    const form = root.querySelector('#bookingForm');
    if(!form) return;
    const typeSel = root.querySelector('#bkType');
    const pkgSel  = root.querySelector('#bkPkg');

    // Ensure the payment block body is visible (CSS hides it by default for an
    // accordion effect that was never wired — we force-open it so the customer
    // can always see payment options).
    const payBlock = root.querySelector('#payBlock');
    if(payBlock) payBlock.classList.add('open');

    // Also add a click toggle on the heading for UX (optional accordion).
    const payHead = root.querySelector('.pay-head');
    if(payHead && payBlock){
      payHead.style.cursor = 'pointer';
      payHead.addEventListener('click', function(e){
        // Don't toggle if clicking inside the body.
        if(e.target.closest('.pay-body')) return;
        payBlock.classList.toggle('open');
      });
    }

    populateBookingTypes(typeSel);
    populatePackages(typeSel, pkgSel);

    const batchSel = root.querySelector('#bkBatch');
    const dateInput = root.querySelector('#bkDate');
    if(batchSel && dateInput){
      batchSel.addEventListener('change', () => {
        if(batchSel.value === '__custom__'){
          dateInput.style.display = 'block';
          dateInput.focus();
        } else {
          dateInput.style.display = 'none';
        }
      });
    }

    if(typeSel){
      typeSel.addEventListener('change', () => {
        populatePackages(typeSel, pkgSel);
        updatePaymentOptionsForSelectedPackage(form);
        updateBatchOptionsForSelectedPackage(form);
      });
    }

    if(pkgSel){
      pkgSel.addEventListener('change', () => {
        updatePaymentOptionsForSelectedPackage(form);
        updateBatchOptionsForSelectedPackage(form);
      });
    }

    // Pay method radio change
    const radios = form.querySelectorAll('input[name="payMethod"]');
    radios.forEach(r => {
      r.addEventListener('change', () => updatePaymentOptionsForSelectedPackage(form));
    });

    updatePaymentOptionsForSelectedPackage(form);
    updateBatchOptionsForSelectedPackage(form);
    form.querySelector('#bkPeople')?.addEventListener('input', () => updateBookingSummary(form));
    form.addEventListener('submit', handleBookingSubmit);
  }

  function updateBookingSummary(form){
    const box = form.querySelector('#woBookingSummary');
    if(!box) return;
    const item = getSelectedItemData(form.querySelector('#bkPkg')?.value);
    const count = Number(form.querySelector('#bkPeople')?.value);
    const pay=item?.payment||{},mode=pay.pricingMode||'legacy';
    let choice=form.querySelector('#woPriceChoice');
    if(!choice){
      const field=document.createElement('div');field.id='woPricePlan';field.className='field';field.dataset.field='pricePlan';
      field.innerHTML='<label for="woPriceChoice">Payment amount</label><select id="woPriceChoice" name="pricePlan"></select><p class="err"></p>';
      box.insertAdjacentElement('afterend',field);choice=field.querySelector('select');choice.addEventListener('change',()=>updateBookingSummary(form));
    }
    const plan=choice.parentElement;
    plan.hidden=mode==='legacy';
    if(mode!=='legacy'){
      const prev=choice.dataset.pkg===item?.id?choice.value:'';
      const modes=mode==='both'?['full','advance']:mode==='full'?['full']:mode==='advance'?['advance']:[];
      if(choice.dataset.pkg!==item?.id||choice.dataset.mode!==mode||!choice.options.length){
        choice.replaceChildren();modes.forEach(m=>{const o=document.createElement('option');o.value=m;o.textContent=m==='full'?'Pay full amount':'Pay advance';choice.appendChild(o);});
        if(modes.includes(prev))choice.value=prev;
        choice.dataset.pkg=item?.id||'';choice.dataset.mode=mode;
      }
      const quote=window.WO_quotePayment(pay,count,choice.value);
      const money=n=>'₹'+(n/100).toLocaleString('en-IN',{minimumFractionDigits:0,maximumFractionDigits:2});
      box.querySelector('strong').textContent=item?.name||'Select your adventure';
      box.querySelector('p').textContent=quote.ok?count+' participant(s) · Total '+money(quote.total)+' · Pay now '+money(quote.due)+' · Remaining '+money(quote.balance):quote.error;
      return;
    }
    const published = item && (item.payment?.amount || item.cost);
    box.querySelector('strong').textContent = item ? item.name : 'Select your adventure';
    box.querySelector('p').textContent = (Number.isInteger(count) && count > 0 ? count+' participant(s) · ' : '') + (published ? 'Published price / payment amount: '+ (/[0-9]/.test(String(published)) ? '₹' : '')+published+' · Confirm total with our team before paying.' : 'Select a package to review its details.');
  }
  function validateBooking(form){
    const errs = {};
    const v = name => {
      const el = form.querySelector(`[name="${name}"]`);
      return el ? String(el.value).trim() : '';
    };

    const name = v('fullName');
    if(!name) errs.fullName = 'Please enter your full name.';
    else if(name.length < 2) errs.fullName = 'Name looks too short.';

    const age = v('age');
    if(!age) errs.age = 'Please enter your age.';
    else {
      const n = Number(age);
      if(!Number.isInteger(n) || n < 1 || n > 120) errs.age = 'Enter a valid age (1–120).';
    }

    const email = v('email');
    if(!email) errs.email = 'Please enter your email.';
    else if(!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) errs.email = 'Enter a valid email address.';

    const phone = v('phone');
    const digits = phone.replace(/\D/g, '');
    if(!phone) errs.phone = 'Please enter your mobile phone number.';
    else if(digits.length < 10 || digits.length > 15) errs.phone = 'Enter a valid 10-digit mobile number.';

    const batchSel = form.querySelector('#bkBatch');
    const isBatchActive = batchSel && batchSel.style.display !== 'none';
    const batchVal = isBatchActive ? batchSel.value : '';

    if(isBatchActive && batchVal !== '__custom__'){
      if(!batchVal) errs.date = 'Please choose your preferred batch.';
    } else {
      const date = v('date');
      if(!date) errs.date = 'Choose your preferred date.';
      else {
        const d = new Date(date + 'T00:00:00');
        const today = new Date(); today.setHours(0,0,0,0);
        if(isNaN(d.getTime())) errs.date = 'Date looks invalid.';
        else if(d < today) errs.date = 'Please pick today or a future date.';
      }
    }

    const people = v('people');
    if(!people) errs.people = 'Enter participant count.';
    else {
      const n = Number(people);
      if(!Number.isInteger(n) || n < 1 || n > 100) errs.people = 'Enter between 1 and 100 people.';
    }

    if(!v('type')) errs.type = 'Select an adventure category.';
    const selected = getSelectedItemData(v('pkg'));
    if(!selected || !allSections().some(sec => bookTypeFor(sec) === v('type') && (sec.items || []).some(it => it.id === selected.id && (!it.visibility || it.visibility.booking !== false)))) errs.pkg = 'Select an available package.';
    if(selected?.payment?.pricingMode && selected.payment.pricingMode!=='legacy'){
      const q=window.WO_quotePayment(selected.payment,people,form.querySelector('#woPriceChoice')?.value);
      if(!q.ok)errs.pricePlan=q.error;
      if(!Backend.previewOnly)errs.payment='This trip uses the new pricing system. Online checkout is not activated yet; please contact the team.';
    }
    if(!form.querySelector('input[name="payMethod"]:checked:not(:disabled)')) errs.payment = 'Choose an available payment method or contact the team.';

    return errs;
  }

  function showFormErrors(form, errs){
    $$('.field', form).forEach(f => {
      f.classList.remove('invalid');
      const e = f.querySelector('.err'); if(e) e.textContent = '';
    });
    const paymentNotice = form.querySelector('#woPaymentNotice');
    if(paymentNotice && errs.payment) paymentNotice.textContent = errs.payment;
    Object.keys(errs).forEach(k => {
      const f = form.querySelector(`.field[data-field="${k}"]`);
      if(!f) return;
      f.classList.add('invalid');
      const e = f.querySelector('.err'); if(e) e.textContent = errs[k];
    });
  }

  async function handleBookingSubmit(e){
    e.preventDefault();
    const form = e.target;
    if(window.Backend && Backend.previewOnly){const errs=validateBooking(form);showFormErrors(form,errs);if(!Object.keys(errs).length)toast('Preview only — no real booking was created.');return;}

    // Prevent duplicate submissions (double-click, Enter key spam).
    if(form._submitting) return;
    form._submitting = true;
    const submitBtn = form.querySelector('#confirmBookingBtn');
    if(submitBtn){ submitBtn.disabled = true; submitBtn.textContent = 'Submitting…'; }

    const errs = validateBooking(form);
    if(Object.keys(errs).length){
      showFormErrors(form, errs);
      const first = form.querySelector('.field.invalid');
      if(first) first.scrollIntoView({ behavior:'smooth', block:'center' });
      form._submitting = false;
      if(submitBtn){ submitBtn.disabled = false; submitBtn.textContent = 'Submit Booking Request'; }
      return;
    }

    // Collect booking data
    const v = name => { const el = form.querySelector(`[name="${name}"]`); return el ? String(el.value).trim() : ''; };
    const typeSel = form.querySelector('#bkType');
    const pkgSel  = form.querySelector('#bkPkg');
    const typeText = (typeSel && typeSel.selectedOptions[0]) ? typeSel.selectedOptions[0].textContent : '';
    const chosenItem = getSelectedItemData(pkgSel ? pkgSel.value : '');
    const pkgText = chosenItem ? String(chosenItem.name || '') : '';

    const batchSel = form.querySelector('#bkBatch');
    const isBatchActive = batchSel && batchSel.style.display !== 'none';
    const batchVal = isBatchActive ? batchSel.value : '';

    let dateFormatted = '';
    let rawTravelDate = '';
    if(isBatchActive && batchVal && batchVal !== '__custom__'){
      dateFormatted = batchVal;
      rawTravelDate = ''; // Preserve the batch label separately; never pass a range as an SQL date.
    } else {
      const dateVal = v('date');
      rawTravelDate = dateVal;
      dateFormatted = dateVal;
      if(dateVal){
        const d = new Date(dateVal + 'T00:00:00');
        if(!isNaN(d.getTime())) dateFormatted = d.toLocaleDateString('en-IN', { day:'numeric', month:'short', year:'numeric' });
      }
    }

    // Payment Method & Status Determination (Requirements 1, 2, 3)
    const payMethodEl = form.querySelector('input[name="payMethod"]:checked');
    const isUpi = payMethodEl && payMethodEl.value === 'UPI';
    const txnRefInput = form.querySelector('#bkTxnRef');
    const txnRef = isUpi && txnRefInput ? txnRefInput.value.trim() : '';

    let payText = '';
    let payStatus = '';
    if(isUpi){
      payText = 'UPI / Online Transfer' + (txnRef ? ' (UTR: ' + txnRef + ')' : '');
      payStatus = 'Verification Required';
    } else {
      payText = 'Cash (payable on trip day)';
      payStatus = 'Pending';
    }

    // Unique Booking Reference — cryptographically secure (no Math.random).
    // 96 bits of entropy; collisions are computationally infeasible.
    const bookingRef = generateBookingRef();
    // Unguessable token that powers the secure public "view receipt online" link.
    const receiptToken = generateReceiptToken();

    // Determine the amount due for this specific package (per-trip setting).
    const selItem = getSelectedItemData(pkgSel ? pkgSel.value : '');
    const amountDue = (selItem && selItem.payment && selItem.payment.amount)
      ? selItem.payment.amount
      : (selItem && selItem.cost ? selItem.cost : '');

    const bookingData = {
      ref: bookingRef,
      booking_id: bookingRef,
      receipt_token: receiptToken,
      name: v('fullName'),
      age: v('age'),
      email: v('email'),
      phone: v('phone'),
      date: dateFormatted,
      travel_date: rawTravelDate,
      batch: (isBatchActive && batchVal !== '__custom__') ? batchVal : '',
      people: v('people'),
      type: typeText,
      trip_kind: typeText,
      package: pkgText,
      trip_title: pkgText,
      package_id: chosenItem ? chosenItem.id : "",
      notes: v('notes'),
      payment: payText,
      payment_status: payStatus,
      status: 'new',
      txn_ref: txnRef,
      amount: amountDue,
      source: 'web'
    };

    lastBookingRecord = bookingData;

    // WhatsApp Message with full details and reference
    const lines = [
      '*New Booking — The Wanderer Outdoors*',
      'Booking Reference: ' + bookingRef,
      '',
      '*' + (bookingData.package || 'Adventure Booking') + '*',
      bookingData.type ? 'Category: ' + bookingData.type : '',
      '',
      'Traveller Name: ' + bookingData.name,
      'Age: ' + bookingData.age,
      'Email: ' + bookingData.email,
      'Phone: ' + bookingData.phone,
      'Travel Date: ' + bookingData.date,
      'Participants: ' + bookingData.people,
      'Payment Choice: ' + (isUpi ? 'UPI Transfer (Verification Pending)' : 'Cash (Due on trip day)'),
      txnRef ? 'Transaction Reference / UTR: ' + txnRef : '',
      'Status: ' + (isUpi ? 'PAYMENT VERIFICATION PENDING' : 'PAYMENT PENDING — CASH PAYMENT DUE'),
      '',
      'Sent from wandereroutdoors.in'
    ].filter(Boolean);

    if(bookingData.notes) lines.push('', 'Notes: ' + bookingData.notes);

    const waNum = (state.contact.whatsapp || '917387778296').replace(/\D/g, '');
    const waUrl = 'https://wa.me/' + waNum + '?text=' + encodeURIComponent(lines.join('\n'));

    // Do not launch WhatsApp automatically. First show the confirmation and
    // receipt options; the customer can explicitly choose WhatsApp afterward.
    const waWin = null;

    // Save to Supabase
    let saveOk = false;
    let saveErr = '';
    if(window.Backend && Backend.configured()){
      try{
        const r = await Backend.submitBooking(bookingData);
        saveOk = !!(r && r.ok);
        if(!saveOk) saveErr = (r && r.error) || 'Submission error';
      }catch(err){
        saveOk = false;
        saveErr = err.message;
      }
    }

    // Show Success Card
    showBookingSuccess(form, bookingData, waUrl, !!waWin, saveOk, saveErr);

    // Reset submit lock so future submissions work.
    form._submitting = false;
    if(submitBtn){ submitBtn.disabled = false; submitBtn.textContent = 'Submit Booking Request'; }
  }

  function showBookingSuccess(form, b, waUrl, waOpened, saveOk, saveErr){
    const card = form.closest('.booking-card');
    if(!card) return;
    form.style.display = 'none';

    const old = card.querySelector('#bookingSuccess');
    if(old) old.remove();

    const box = document.createElement('div');
    box.className = 'success-card';
    box.id = 'bookingSuccess';
    box.innerHTML = `
      <div class="tick">${saveOk ? '&#10003;' : '!'}</div>
      <h3>${saveOk ? 'Booking request received' : 'Booking not saved yet'}</h3>
      <p>${saveOk ? 'Your request is recorded. Your seat is not confirmed until the team verifies your payment and availability.' : 'We could not save your request. Please retry or contact our team on WhatsApp. Do not make another payment.'}</p>
      <div class="success-summary">
        <div><span>Booking Reference</span><span style="color:var(--ember);font-weight:700;">${escapeHtml(b.ref)}</span></div>
        <div><span>Name</span><span>${escapeHtml(b.name)}</span></div>
        <div><span>Adventure</span><span>${escapeHtml(b.package)}</span></div>
        <div><span>Travel Date</span><span>${escapeHtml(b.date)}</span></div>
        <div><span>Participants</span><span>${escapeHtml(b.people)} person(s)</span></div>
        <div><span>Payment</span><span>${escapeHtml(b.payment)}</span></div>
      </div>
      <div class="success-actions">
        ${saveOk ? `<button class="btn-primary" id="showReceiptBtn" style="background:var(--forest);font-size:15px;padding:14px 22px;display:inline-flex;align-items:center;justify-content:center;gap:8px;cursor:pointer;">
          <span>📄 View / Download Acknowledgement</span>
        </button>` : ''}
        <a class="wa-btn" href="${escapeHtml(waUrl)}" target="_blank" rel="noopener" style="font-size:14px;padding:12px 20px;">
          <svg viewBox="0 0 32 32" aria-hidden="true"><path d="M16.04 4C9.96 4 5.02 8.94 5.02 15.02c0 2.2.6 4.26 1.64 6.02L5 28l7.1-1.62a11 11 0 0 0 3.94.72h.01C22.12 27.1 27 22.15 27 16.08 27 9.98 22.1 4 16.04 4zm0 2.2c3.83 0 6.94 3.12 6.94 6.95 0 3.83-3.11 6.94-6.94 6.94-1.2 0-2.36-.3-3.37-.87l-.48-.27-4.03 1.03 1.08-3.93-.31-.5a6.9 6.9 0 0 1-1.06-3.7c0-3.83 3.11-6.65 7.17-6.65zM12.9 10.3c-.2 0-.5.07-.76.36-.27.28-1.02 1-.99 2.43.03 1.44 1.05 2.83 1.2 3.03.14.19 2.02 3.3 5.02 4.5 2.48.99 2.99.79 3.53.74.54-.05 1.75-.72 2-1.41.25-.69.25-1.28.18-1.4-.07-.13-.26-.2-.54-.35-.28-.14-1.65-.81-1.9-.9-.26-.09-.44-.14-.63.14-.19.28-.72.9-.89 1.08-.16.19-.33.21-.61.07-.28-.14-1.18-.44-2.25-1.39-.83-.74-1.39-1.66-1.55-1.94-.16-.28-.02-.43.12-.57.13-.13.28-.33.42-.5.14-.16.19-.28.28-.47.1-.19.05-.35-.02-.5-.07-.14-.62-1.55-.87-2.1-.22-.55-.45-.46-.62-.47l-.56-.01z"/></svg>
          <span>Share directly on WhatsApp</span>
        </a>
        ${!saveOk && window.Backend && Backend.configured() ? '<button class="btn-primary" id="retrySaveBtn">↻ Retry Save to Database</button>' : ''}
        <button class="btn-ghost" id="bookAnotherTripBtn">Book another trip</button>
      </div>
      <p class="saved-note" role="status">${saveOk ? 'Saved successfully · payment pending' : 'Not saved · please retry or contact the team'}</p>
    `;
    card.appendChild(box);
    box.scrollIntoView({ behavior:'smooth', block:'center' });
    // Open the acknowledgement only when requested
    box.querySelector('#showReceiptBtn')?.addEventListener('click', () => openReceiptModal(b));
    var retryBtn = box.querySelector('#retrySaveBtn');
    if(retryBtn){
      retryBtn.addEventListener('click', async () => {
        retryBtn.disabled = true; retryBtn.textContent = 'Retrying…';
        try {
          const r = await Backend.submitBooking(b);
          if(r && r.ok){
            toast('Booking saved to database ✓');
            box.remove();
            showBookingSuccess(form, Object.assign({}, b, {receipt_token: r.token || b.receipt_token}), waUrl, false, true, '');
          } else {
            retryBtn.disabled = false; retryBtn.textContent = '↻ Retry Save to Database';
            toast('Unable to save. Please retry or contact our team.', false);
          }
        } catch(err){
          retryBtn.disabled = false; retryBtn.textContent = '↻ Retry Save to Database';
          toast('Unable to save. Please retry or contact our team.', false);
        }
      });
    }
    box.querySelector('#bookAnotherTripBtn').addEventListener('click', () => {
      box.remove();
      form.style.display = '';
      form.reset();
      populateBookingTypes(form.querySelector('#bkType'));
      populatePackages(form.querySelector('#bkType'), form.querySelector('#bkPkg'));
      updatePaymentOptionsForSelectedPackage(form);
      updateBatchOptionsForSelectedPackage(form);
    });
  }

  // --------------------------------------------------------------
  // Receipt helpers, real PDF generation & secure public receipt
  // --------------------------------------------------------------
  let currentReceiptBooking = null;

  // Decide the exact status badge + note text per the booking's payment state.
  function receiptStatusInfo(b){
    const pStat = (b.payment_status || '').toLowerCase();
    const payDesc = (b.payment || '').toLowerCase();
    if(pStat === 'paid'){
      return {
        text: 'PAID',
        cls: 'receipt-status-tag status-paid',
        note: String(b.status || '').toLowerCase() === 'confirmed' ? 'Payment verified and seat confirmed by The Wanderer Outdoors.' : 'Payment verified. The team will confirm seat availability.'
      };
    }
    if(pStat === 'refunded' || pStat === 'failed'){
      return {text:pStat === 'refunded' ? 'PAYMENT REFUNDED' : 'PAYMENT FAILED',cls:'receipt-status-tag status-verif',note:'No confirmed payment is recorded. Contact our team for assistance.'};
    }
    if(payDesc.includes('cash')){
      return {
        text: 'PAYMENT PENDING — CASH PAYMENT DUE',
        cls: 'receipt-status-tag status-pending',
        note: 'Your request has been received. Cash payment and seat availability must be confirmed by the team.'
      };
    }
    return {
      text: 'PAYMENT VERIFICATION PENDING — NOT YET CONFIRMED AS PAID',
      cls: 'receipt-status-tag status-verif',
      note: 'This acknowledgement confirms that your UPI/online transfer details were submitted. Payment is awaiting verification by our coordinator before final seat confirmation.'
    };
  }

  // Plain-text WhatsApp message for a receipt (real values, no placeholders).
  function receiptWhatsAppText(b){
    const s = receiptStatusInfo(b);
    const lines = [
      '*The Wanderer Outdoors — Booking Receipt*',
      'Reference: ' + (b.ref || ''),
      'Traveller: ' + (b.name || ''),
      'Adventure: ' + (b.package || ''),
      'Category: ' + (b.type || ''),
      'Travel Date: ' + (b.date || ''),
      'Participants: ' + (b.people || '') + ' person(s)',
      'Published amount: ' + (b.amount ? '₹' + b.amount : 'As quoted'),
      'Payment: ' + (b.payment || ''),
      'Payment Status: ' + s.text
    ];
    const token = b.receipt_token || '';
    const originUrl = (location.hostname === 'localhost' || location.hostname === '127.0.0.1')
      ? ((state && state.seo && state.seo.canonicalUrl) ? state.seo.canonicalUrl.replace(/\/$/, '') : 'https://www.wandereroutdoors.in')
      : location.origin;
    if(token) lines.push('View receipt online: ' + originUrl + '/#/receipt/' + token);
    return lines.join('\n');
  }

  function downloadBlob(file){
    try {
      const url = URL.createObjectURL(file);
      const a = document.createElement('a');
      a.href = url;
      a.download = file.name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      return true;
    } catch(e){ return false; }
  }

  // Generate a branded, real PDF receipt via jsPDF. Returns the jsPDF doc or null.
  function buildReceiptPDF(b){
    if(!window.jspdf || !window.jspdf.jsPDF) return null;
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ unit: 'pt', format: 'a4' });
    const W = doc.internal.pageSize.getWidth();
    const M = 48;
    let y = 56;

    // Header band
    doc.setFillColor(31, 77, 54); doc.rect(0, 0, W, 96, 'F');
    doc.setTextColor(255, 255, 255);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(20);
    doc.text('The Wanderer Outdoors', M, 46);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
    doc.text('Live · Travel · Explore · wandereroutdoors.in', M, 64);
    doc.text('+91 7387778296 · hello@wandereroutdoors.in', M, 80);
    doc.setTextColor(20, 31, 27);

    y = 132;
    doc.setFont('helvetica', 'bold'); doc.setFontSize(16);
    doc.text('BOOKING RECEIPT', M, y);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
    doc.text('Issued: ' + new Date().toLocaleDateString('en-IN', { day:'numeric', month:'short', year:'numeric' }), W - M, y, { align: 'right' });
    y += 14;
    doc.setDrawColor(220); doc.line(M, y, W - M, y);
    y += 24;

    const s = receiptStatusInfo(b);
    const rows = [
      ['Booking Reference', b.ref || ''],
      ['Traveller Name', b.name || 'Explorer'],
      ['Phone & Email', (b.phone || '') + (b.email ? ' · ' + b.email : '')],
      ['Adventure / Package', b.package || 'Outdoor Adventure'],
      ['Category', b.type || 'Trek'],
      ['Travel Date', b.date || 'TBD'],
      ['Participants', (b.people || '1') + ' person(s)'],
      ['Published amount', b.amount ? '₹' + b.amount : 'As quoted'],
      ['Payment Method', b.payment || 'Pending'],
      ['Transaction Ref', b.txn_ref || '—'],
      ['Booking Date', b.received_at ? new Date(b.received_at).toLocaleDateString('en-IN', { day:'numeric', month:'short', year:'numeric' }) : '—']
    ];
    doc.setFontSize(10);
    rows.forEach(r => {
      doc.setFont('helvetica', 'bold'); doc.setTextColor(90, 90, 90);
      doc.text(r[0], M, y);
      doc.setFont('helvetica', 'normal'); doc.setTextColor(20, 31, 27);
      doc.text(String(r[1]), M + 170, y);
      y += 22;
    });

    // Status badge
    y += 6;
    doc.setFont('helvetica', 'bold'); doc.setFontSize(12);
    let badgeColor = [192, 78, 31]; // pending / cash default
    if(s.cls.includes('status-paid')) badgeColor = [31, 120, 70];
    else if(s.cls.includes('status-verif')) badgeColor = [180, 120, 20];
    doc.setTextColor(badgeColor[0], badgeColor[1], badgeColor[2]);
    doc.text('Payment Status: ' + s.text, M, y);
    doc.setTextColor(20, 31, 27);
    y += 22;
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9);
    const noteLines = doc.splitTextToSize(s.note, W - 2 * M);
    doc.text(noteLines, M, y);
    y += noteLines.length * 12 + 18;

    // Footer
    doc.setDrawColor(220); doc.line(M, y, W - M, y);
    y += 16;
    doc.setFontSize(8); doc.setTextColor(120, 120, 120);
    doc.text('This is a computer-generated acknowledgement. Seats are confirmed only after payment verification by The Wanderer Outdoors.', M, y, { maxWidth: W - 2 * M });
    return doc;
  }

  function receiptPDFFile(b){
    const doc = buildReceiptPDF(b);
    if(!doc) return null;
    const blob = doc.output('blob');
    return new File([blob], 'WO-Receipt-' + (b.ref || 'BOOKING') + '.pdf', { type: 'application/pdf' });
  }

  // WhatsApp share — ATTEMPT FILE ATTACHMENT FIRST (real PDF), then fallback
  // to downloading the PDF + opening a prefilled WhatsApp message. We never claim
  // the message was sent if the user cancels or the share is unsupported.
  async function shareReceiptPDF(b){
    const file = receiptPDFFile(b);
    const num = (state.contact.whatsapp || '917387778296').replace(/\D/g, '');
    const text = receiptWhatsAppText(b);
    if(file && navigator.canShare && typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })){
      try {
        await navigator.share({ files: [file], text: text });
        return { shared: true };
      } catch(err){
        if(err && err.name === 'AbortError') return { cancelled: true };
        // otherwise fall through to the download + wa.me fallback
      }
    }
    if(file) downloadBlob(file);
    const waUrl = 'https://wa.me/' + num + '?text=' + encodeURIComponent(text);
    try { window.open(waUrl, '_blank'); } catch(e){ location.href = waUrl; }
    return { fallback: true };
  }

  function receiptUnavailableEl(msg){
    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    wrap.style.cssText = 'padding:90px 0;text-align:center;';
    wrap.innerHTML = `<div class="receipt-unavailable" style="max-width:560px;margin:0 auto;background:var(--bg-soft);border:1px solid var(--line);border-radius:14px;padding:36px;">
      <div style="font-size:40px;">🧾</div>
      <h2 style="margin:10px 0 8px;">Receipt not available</h2>
      <p class="muted" style="line-height:1.6;">${escapeHtml(msg || '')}</p>
      <a class="btn-primary" href="https://wa.me/${(state.contact.whatsapp||'917387778296').replace(/\D/g,'')}" target="_blank" rel="noopener" style="display:inline-block;margin-top:14px;text-decoration:none;">Chat on WhatsApp</a>
    </div>`;
    return wrap;
  }

  // Convert the actual Supabase bookings row into the receipt view's display shape.
  // The live schema stores payment/amount/token metadata in special_req rather than
  // dedicated columns, so the public receipt must decode that field after lookup.
  function normalizeReceiptRecord(row){
    if(!row) return null;
    const meta = String(row.special_req || '');
    const metaValue = label => {
      const re = new RegExp('(?:^|\\|\\s*)' + label + ':\\s*([^|]+)', 'i');
      const m = meta.match(re);
      return m ? m[1].trim() : '';
    };
    return Object.assign({}, row, {
      ref: row.ref || row.booking_ref || '',
      receipt_token: row.receipt_token || metaValue('ReceiptToken'),
      package: row.package || row.trip_title || 'Outdoor Adventure',
      type: row.type || row.trip_kind || 'Adventure',
      date: metaValue('Batch') || row.date || row.travel_date || 'TBD',
      amount: row.amount || metaValue('Amount'),
      payment: row.payment || metaValue('Payment') || 'Pending',
      txn_ref: row.txn_ref || metaValue('Transaction reference'),
      received_at: row.received_at || row.created_at || '',
      payment_status: row.payment_status || 'pending'
    });
  }

  // Public, shareable receipt page resolved by unguessable token (SECURE).
  function renderPublicReceipt(token){
    const main = $('#appMain');
    if(!main) return;
    if(!window.Backend || !Backend.configured()){
      main.innerHTML = '';
      main.appendChild(receiptUnavailableEl('Receipt lookup is currently unavailable because the site database is not connected. Please contact us with your booking reference and we will resend your receipt.'));
      return;
    }
    main.innerHTML = '<div class="wrap" style="padding:80px 0;text-align:center;color:var(--muted);">Loading your booking receipt…</div>';
    Backend.getBookingByToken(token).then(b => {
      main.innerHTML = '';
      b = normalizeReceiptRecord(b);
      if(b && b.ref){
        main.appendChild(buildReceiptView(b, { public: true }));
      } else {
        main.appendChild(receiptUnavailableEl('We could not find a receipt for this link. The link may be incorrect or expired. Please contact us with your booking reference — ' + (state.contact.whatsapp || '7387778296') + '.'));
      }
    }).catch(() => {
      main.innerHTML = '';
      main.appendChild(receiptUnavailableEl('Something went wrong while loading your receipt. Please try again or contact us on WhatsApp.'));
    });
  }

  // Full-page branded receipt (used for shared links). Reuses the same status
  // logic and PDF / share helpers as the in-session modal.
  function buildReceiptView(b, opts){
    const s = receiptStatusInfo(b);
    const sec = document.createElement('section');
    sec.className = 'view-receipt wrap';
    sec.style.cssText = 'padding:60px 0;';
    const token = b.receipt_token || '';
    const onlineUrl = token ? (location.origin + '/#/receipt/' + token) : '';
    sec.innerHTML = `
      <div class="receipt-sheet" id="publicReceiptSheet" style="max-width:680px;margin:0 auto;">
        <div class="receipt-header">
          <div class="receipt-brand">
            <strong>The Wanderer Outdoors</strong>
            <small>Live · Travel · Explore · wandereroutdoors.in</small>
            <div style="font-size:12px;color:var(--muted);margin-top:4px;">+91 7387778296 · hello@wandereroutdoors.in</div>
          </div>
          <div class="receipt-meta">
            <span style="font-size:11px;text-transform:uppercase;letter-spacing:1px;font-weight:700;color:var(--muted);">Booking Receipt</span>
            <strong>${escapeHtml(b.ref || '')}</strong>
            <div style="font-size:12px;margin-top:2px;">Issued: ${new Date().toLocaleDateString('en-IN', { day:'numeric', month:'short', year:'numeric' })}</div>
          </div>
        </div>
        <table class="receipt-table"><tbody>
          <tr><th>Traveller Name</th><td>${escapeHtml(b.name || 'Explorer')}</td></tr>
          <tr><th>Phone &amp; Email</th><td>${escapeHtml((b.phone || '') + (b.email ? ' · ' + b.email : ''))}</td></tr>
          <tr><th>Adventure / Package</th><td style="font-weight:700;color:var(--forest);">${escapeHtml(b.package || 'Outdoor Adventure')}</td></tr>
          <tr><th>Category</th><td>${escapeHtml(b.type || 'Trek')}</td></tr>
          <tr><th>Travel Date</th><td>${escapeHtml(b.date || 'TBD')}</td></tr>
          <tr><th>Participants</th><td>${escapeHtml((b.people || '1') + ' person(s)')}</td></tr>
          <tr><th>Published amount</th><td>${b.amount ? '₹' + escapeHtml(b.amount) : 'As quoted'}</td></tr>
          <tr><th>Payment Method</th><td>${escapeHtml(b.payment || 'Pending')}</td></tr>
          ${b.txn_ref ? `<tr><th>Transaction Ref</th><td>${escapeHtml(b.txn_ref)}</td></tr>` : ''}
          <tr><th>Booking Date</th><td>${b.received_at ? escapeHtml(new Date(b.received_at).toLocaleDateString('en-IN', { day:'numeric', month:'short', year:'numeric' })) : '—'}</td></tr>
          <tr><th>Payment Status</th><td><span class="receipt-status-tag ${s.cls.replace('receipt-status-tag ','')}">${escapeHtml(s.text)}</span></td></tr>
        </tbody></table>
        <div class="receipt-note">
          <strong>Important Booking Acknowledgement:</strong>
          <span>${escapeHtml(s.note)}</span>
        </div>
        <div class="receipt-actions">
          <button class="btn-ghost" id="pubReceiptDownloadPdf">⬇ Download PDF</button>
          <button class="btn-ghost" id="pubReceiptSharePdf">💬 Share PDF on WhatsApp</button>
          <button class="btn-ghost" id="pubReceiptPrint">🖨 Print</button>
        </div>
        ${onlineUrl ? `<p class="muted" style="font-size:12px;margin-top:14px;">Saved this link to view your receipt anytime: <code style="word-break:break-all;">${escapeHtml(onlineUrl)}</code></p>` : ''}
      </div>`;

    currentReceiptBooking = b;
    const dl = sec.querySelector('#pubReceiptDownloadPdf');
    const sh = sec.querySelector('#pubReceiptSharePdf');
    const pr = sec.querySelector('#pubReceiptPrint');
    if(dl) dl.addEventListener('click', () => {
      const f = receiptPDFFile(b);
      if(f) downloadBlob(f); else window.print();
    });
    if(sh) sh.addEventListener('click', () => { shareReceiptPDF(b); });
    if(pr) pr.addEventListener('click', () => window.print());
    return sec;
  }

  // --------------------------------------------------------------
  // Receipt Modal System (Requirement 3)
  // --------------------------------------------------------------
  function openReceiptModal(b){
    if(!b) b = lastBookingRecord;
    if(!b) return;
    const modal = $('#receiptModal');
    if(!modal) return;

    currentReceiptBooking = b;

    $('#rcptRef').textContent     = b.ref || 'WO-REF';
    $('#rcptDate').textContent    = 'Issued: ' + new Date().toLocaleDateString('en-IN', { day:'numeric', month:'short', year:'numeric' });
    $('#rcptName').textContent    = b.name || 'Explorer';
    $('#rcptContact').textContent = (b.phone || '') + (b.email ? ' · ' + b.email : '');
    $('#rcptPackage').textContent = b.package || 'Outdoor Adventure';
    $('#rcptType').textContent    = b.type || 'Trek';
    $('#rcptTripDate').textContent= b.date || 'TBD';
    $('#rcptPeople').textContent  = (b.people || '1') + ' person(s)';
    $('#rcptPay').textContent     = b.payment || 'Pending';

    // Transaction Ref Row
    const txnRow = $('#rcptTxnRow');
    const txnEl = $('#rcptTxn');
    if(txnRow && txnEl){
      if(b.txn_ref){
        txnRow.style.display = '';
        txnEl.textContent = b.txn_ref;
      } else {
        txnRow.style.display = 'none';
      }
    }

    // Exact badge + note per specification (Requirement 3)
    const statusEl = $('#rcptStatus');
    const noteTextEl = $('#rcptNoteText');
    const s = receiptStatusInfo(b);
    if(statusEl){ statusEl.className = s.cls; statusEl.textContent = s.text; }
    if(noteTextEl) noteTextEl.textContent = s.note;

    // WhatsApp Share Button — uses the secure token link when available.
    const waShareBtn = $('#receiptWaBtn');
    if(waShareBtn){
      const waMsg = receiptWhatsAppText(b);
      const waNum = (state.contact.whatsapp || '917387778296').replace(/\D/g, '');
      waShareBtn.href = `https://wa.me/${waNum}?text=${encodeURIComponent(waMsg)}`;
    }

    modal.classList.add('open');
    modal.setAttribute('aria-hidden', 'false');
  }

  function closeReceiptModal(){
    const modal = $('#receiptModal');
    if(modal){
      modal.classList.remove('open');
      modal.setAttribute('aria-hidden', 'true');
    }
  }

  function wireReceiptModal(){
    const modal = $('#receiptModal');
    if(!modal) return;
    const closeBtn = $('#receiptCloseBtn');
    const doneBtn  = $('#receiptDoneBtn');
    const printBtn = $('#receiptPrintBtn');
    const dlBtn    = $('#receiptDownloadPdfBtn');
    const shareBtn = $('#receiptSharePdfBtn');

    if(closeBtn) closeBtn.addEventListener('click', closeReceiptModal);
    if(doneBtn)  doneBtn.addEventListener('click', closeReceiptModal);
    if(printBtn) printBtn.addEventListener('click', () => window.print());
    if(dlBtn) dlBtn.addEventListener('click', () => {
      const f = receiptPDFFile(currentReceiptBooking);
      if(f) downloadBlob(f); else window.print();
    });
    if(shareBtn) shareBtn.addEventListener('click', () => { shareReceiptPDF(currentReceiptBooking); });
    modal.addEventListener('click', (e) => {
      if(e.target === modal) closeReceiptModal();
    });
  }

  // --------------------------------------------------------------
  // VISITOR MODE BY DEFAULT & BOTTOM EDIT AUTHENTICATION
  // (Requirement 1: Visitor mode by default)
  // --------------------------------------------------------------
  function setAdminMode(active){
    document.body.classList.toggle('admin-mode', !!active);
    const bar = $('#adminBar');
    if(bar) bar.style.display = active ? 'block' : 'none';

    // Toggle editable attributes on text
    $$('[data-edit]').forEach(el => {
      if(active){
        el.setAttribute('contenteditable', 'plaintext-only');
      }else{
        el.removeAttribute('contenteditable');
      }
    });

    if(active){
      setSyncStatus('saved');
    }
  }

  async function enterAdminFromClick(){
    // No public-page editor or offline bypass. The private Control Room is /admin/.
    window.location.href = '/admin/';
  }

  function promptPasscode(onSuccess){
    openModal({
      title: 'Editor Sign-in',
      fields: [
        { key:'email',    label:'Editor email',    type:'email' },
        { key:'password', label:'Password',        type:'password' }
      ],
      onSave: async (vals) => {
        const email = (vals.email || '').trim();
        const pass  = vals.password || '';
        if(!email || !pass){ alert('Please enter your email and password.'); return; }
        try{
          let r = await Backend.signIn(email, pass);
          if(r && r.ok){
            adminKey = email;
            onSuccess();
            return;
          }
          alert('Sign-in failed. Please verify your email and password in Supabase.');
          promptPasscode(onSuccess);
        }catch(err){
          alert('Could not authenticate: ' + err.message);
        }
      }
    });
  }

  function wireAdminMode(){
    // Deliberately no public footer Edit button. Editors use the authenticated /admin/ Control Room.

    // Exit admin button
    const exitBtn = $('#exitAdminBtn');
    if(exitBtn){
      exitBtn.addEventListener('click', () => {
        setAdminMode(false);
      });
    }

    // Theme panel button
    const themeBtn = $('#themeBtn');
    if(themeBtn) themeBtn.addEventListener('click', openThemePanel);

    // Bookings button
    const bkBtn = $('#bookingsBtn');
    if(bkBtn) bkBtn.addEventListener('click', openBookingsPanel);

    // Sync button
    const syncBtn = $('#syncBtn');
    if(syncBtn) syncBtn.addEventListener('click', () => {
      saveState();
      alert('Site saved & synced successfully!');
    });

    // Site lock
    const lockBtn = $('#lockBtn');
    if(lockBtn) lockBtn.addEventListener('click', toggleSiteLock);

    // Invite editor
    const inviteBtn = $('#inviteBtn');
    if(inviteBtn) inviteBtn.addEventListener('click', createInvite);

    // Change passcode
    const passBtn = $('#passcodeBtn');
    if(passBtn) passBtn.addEventListener('click', changePasscode);

    // Export & import JSON
    const expBtn = $('#exportJsonBtn');
    if(expBtn) expBtn.addEventListener('click', exportJson);
    const impBtn = $('#importJsonBtn');
    if(impBtn) impBtn.addEventListener('click', importJson);
  }

  // --------------------------------------------------------------
  // In-Place Text Editing (Admin Mode)
  // --------------------------------------------------------------
  function makeEditable(el){
    if(el.dataset.wired) return;
    el.dataset.wired = '1';
    el.addEventListener('blur', () => {
      const path = el.getAttribute('data-edit');
      const val = el.innerText.trim();
      setByPath(path, val);
      saveState();
    });
    el.addEventListener('keydown', (e) => {
      if(e.key === 'Enter' && el.getAttribute('contenteditable')){
        e.preventDefault();
        el.blur();
      }
    });
  }

  function setByPath(path, value){
    if(!path) return;
    const parts = path.split('.');
    let obj = state;
    for(let i=0; i<parts.length-1; i++){
      const k = parts[i];
      if(obj[k] == null) obj[k] = {};
      obj = obj[k];
    }
    obj[parts[parts.length-1]] = value;
  }

  // --------------------------------------------------------------
  // Hero Background & Theme Application (Requirement 5)
  // --------------------------------------------------------------
  function applyHeroBg(heroEl){
    const bgUrl = window.WO_heroPhoto(state.hero);
    document.documentElement.style.setProperty('--hero-fit', state.hero.imageFit==='contain'?'contain':state.hero.imageFit==='fill'?'100% 100%':'cover');
    document.documentElement.style.setProperty('--hero-position',state.hero.imagePosition||'center');
    document.documentElement.style.setProperty('--hero-bg-image', `url("${bgUrl}")`);
    if(!heroEl) heroEl = $('.hero');
    if(heroEl){
      heroEl.style.setProperty('--hero-bg-image', `url("${bgUrl}")`);
    }
  }

  function applyTheme(){
    const t = state.theme || {};
    const root = document.documentElement;
    if(t.pageBg) root.style.setProperty('--bg', t.pageBg);
    if(t.pageText) root.style.setProperty('--text', t.pageText);
    if(t.accent) root.style.setProperty('--ember', t.accent);
    if(t.accent2) root.style.setProperty('--forest', t.accent2);
    if(t.sectionBg) root.style.setProperty('--bg-soft', t.sectionBg);
    if(t.footerBg) root.style.setProperty('--footer-bg', t.footerBg);
    if(t.footerText) root.style.setProperty('--footer-text', t.footerText);
    if(t.heading && t.heading.font){
      root.style.setProperty('--font-heading', window.WO_fontStack ? window.WO_fontStack(t.heading.font) : 'sans-serif');
    }

    // Page background image support
    if(t.pageBgImage){
      document.body.style.backgroundImage = `url("${t.pageBgImage}")`;
      document.body.style.backgroundAttachment = 'fixed';
      document.body.style.backgroundSize = 'contain';
      document.body.style.backgroundPosition='center';document.body.style.backgroundRepeat='no-repeat';
    } else {
      document.body.style.backgroundImage = '';
    }

    // Always re-apply hero bg to sync with state
    applyHeroBg();

    // Re-apply dynamic SEO meta tags from state
    applySEO();
  }

  function applySEO(){
    const s = state.seo || {};
    if(s.title){
      document.title = s.title;
      const tEl = document.querySelector('title[data-edit="site.title"]');
      if(tEl) tEl.textContent = s.title;
    }
    if(s.metaDescription){
      let m = document.querySelector('meta[name="description"]');
      if(m) m.setAttribute('content', s.metaDescription);
    }
    if(s.canonicalUrl){
      let c = document.getElementById('canonical');
      if(c) c.setAttribute('href', s.canonicalUrl);
    }
    if(s.ogTitle){
      let og = document.querySelector('meta[property="og:title"]');
      if(og) og.setAttribute('content', s.ogTitle);
      let tw = document.querySelector('meta[name="twitter:title"]');
      if(tw) tw.setAttribute('content', s.ogTitle);
    }
    if(s.ogDescription){
      let og = document.querySelector('meta[property="og:description"]');
      if(og) og.setAttribute('content', s.ogDescription);
      let tw = document.querySelector('meta[name="twitter:description"]');
      if(tw) tw.setAttribute('content', s.ogDescription);
    }
    if(s.ogImage){
      let og = document.querySelector('meta[property="og:image"]');
      if(og) og.setAttribute('content', s.ogImage);
      let tw = document.querySelector('meta[name="twitter:image"]');
      if(tw) tw.setAttribute('content', s.ogImage);
    }
    if(s.robots){
      let rob = document.querySelector('meta[name="robots"]');
      if(rob) rob.setAttribute('content', s.robots);
    }
    if(s.keywords){
      let kw = document.querySelector('meta[name="keywords"]');
      if(!kw){
        kw = document.createElement('meta');
        kw.name = 'keywords';
        document.head.appendChild(kw);
      }
      kw.setAttribute('content', s.keywords);
    }
  }

  // --------------------------------------------------------------
  // Lightbox Viewer
  // --------------------------------------------------------------
  let lbList = [];
  let lbIdx = 0;

  function openLightbox(target, list){
    if(list && Array.isArray(list)){
      lbList = list.slice();
    } else {
      lbList = (state.highlights.items || []).map(h => h.src || h).filter(Boolean);
    }
    lbIdx = lbList.indexOf(target);
    if(lbIdx === -1) lbIdx = 0;
    showLightbox();
  }

  function showLightbox(){
    const lb = $('#lightbox');
    if(!lb || !lbList.length) return;
    const item = lbList[lbIdx];
    const content = lb.querySelector('.lb-content');
    content.innerHTML = '';

    const src = typeof item === 'string' ? item : (item.src || '');
    if(src){
      const img = document.createElement('img');
      img.src = src;
      img.alt = '';
      content.appendChild(img);
    }

    lb.classList.add('open');
    lb.setAttribute('aria-hidden', 'false');
  }

  function closeLightbox(){
    const lb = $('#lightbox');
    if(!lb) return;
    lb.classList.remove('open');
    lb.setAttribute('aria-hidden', 'true');
  }

  function lbNav(dir){
    if(!lbList.length) return;
    lbIdx = (lbIdx + dir + lbList.length) % lbList.length;
    showLightbox();
  }

  function wireLightbox(){
    const lb = $('#lightbox');
    if(!lb) return;
    lb.querySelector('.lb-close').addEventListener('click', closeLightbox);
    lb.querySelector('.lb-prev').addEventListener('click', () => lbNav(-1));
    lb.querySelector('.lb-next').addEventListener('click', () => lbNav(1));
    lb.addEventListener('click', (e) => { if(e.target === lb) closeLightbox(); });
    document.addEventListener('keydown', (e) => {
      if(!lb.classList.contains('open')) return;
      if(e.key === 'Escape') closeLightbox();
      if(e.key === 'ArrowLeft') lbNav(-1);
      if(e.key === 'ArrowRight') lbNav(1);
    });
  }

  // --------------------------------------------------------------
  // Modal Helpers
  // --------------------------------------------------------------
  let modalSaveCb = null;
  function openModal(opts){
    const m = $('#modal');
    if(!m) return;
    $('#modalTitle').textContent = opts.title || 'Edit';
    const body = $('#modalBody');
    body.innerHTML = '';

    (opts.fields || []).forEach(f => {
      const row = document.createElement('div');
      row.className = 'field';
      row.style.marginBottom = '12px';
      const label = document.createElement('label');
      label.textContent = f.label || f.key;
      row.appendChild(label);

      let inp;
      if(f.textarea){
        inp = document.createElement('textarea');
        inp.rows = 3;
      } else {
        inp = document.createElement('input');
        inp.type = f.type || 'text';
      }
      inp.name = f.key;
      inp.value = f.value || '';
      inp.placeholder = f.placeholder || '';
      row.appendChild(inp);
      body.appendChild(row);
    });

    modalSaveCb = opts.onSave;
    m.classList.add('open');
    m.setAttribute('aria-hidden', 'false');
  }

  function closeModal(){
    const m = $('#modal');
    if(m){
      m.classList.remove('open');
      m.setAttribute('aria-hidden', 'true');
    }
  }

  function saveModal(){
    const body = $('#modalBody');
    if(!body) return;
    const vals = {};
    $$('input, textarea, select', body).forEach(el => {
      if(el.name) vals[el.name] = el.value;
    });
    closeModal();
    if(typeof modalSaveCb === 'function') modalSaveCb(vals);
  }

  function wireModal(){
    const m = $('#modal');
    if(!m) return;
    $('#modalCancel').addEventListener('click', closeModal);
    $('#modalOk').addEventListener('click', saveModal);
    m.addEventListener('click', (e) => { if(e.target === m) closeModal(); });
  }

  // --------------------------------------------------------------
  // Theme & Bookings Panels
  // --------------------------------------------------------------
  function openThemePanel(){
    const p = $('#themePanel'), s = $('#tpScrim');
    if(p) p.classList.add('open');
    if(s) s.classList.add('open');
  }
  function closeThemePanel(){
    const p = $('#themePanel'), s = $('#tpScrim');
    if(p) p.classList.remove('open');
    if(s) s.classList.remove('open');
  }
  function openBookingsPanel(){
    const p = $('#bkPanel'), s = $('#bkpScrim');
    if(p) p.classList.add('open');
    if(s) s.classList.add('open');
    loadBookingsList();
  }
  function closeBookingsPanel(){
    const p = $('#bkPanel'), s = $('#bkpScrim');
    if(p) p.classList.remove('open');
    if(s) s.classList.remove('open');
  }

  async function loadBookingsList(){
    const body = $('#bkpBody');
    if(!body) return;
    body.innerHTML = '<p class="muted">Loading enquiries…</p>';
    if(!window.Backend || !Backend.configured()){
      body.innerHTML = '<p class="muted">Connect Supabase to inspect database bookings.</p>';
      return;
    }
    let rows;
    try { rows = await Backend.loadBookings(); } catch(e) { body.textContent = "Unable to load bookings. Please retry."; return; }
    if(!rows.length){
      body.innerHTML = '<p class="muted">No booking enquiries recorded yet.</p>';
      return;
    }
    body.innerHTML = '';
    rows.forEach(r => {
      const it = document.createElement('div');
      it.className = 'bk-item';
      it.innerHTML = `
        <div class="bk-top">
          <strong>${escapeHtml(r.name || 'Anonymous')}</strong>
          <span class="bk-ref">${escapeHtml(r.ref || '')}</span>
        </div>
        <div class="bk-when">📅 ${escapeHtml(r.date || '')} · ⏱ ${escapeHtml(r.package || '')}</div>
        <div class="bk-rows">
          <div><span>Phone</span><span>${escapeHtml(r.phone || '')}</span></div>
          <div><span>Email</span><span>${escapeHtml(r.email || '')}</span></div>
          <div><span>Participants</span><span>${escapeHtml(r.people || '1')}</span></div>
          <div><span>Payment</span><span>${escapeHtml(r.payment || '')}</span></div>
        </div>
      `;
      body.appendChild(it);
    });
  }

  // --------------------------------------------------------------
  // Admin Features (Lock, Invite, JSON)
  // --------------------------------------------------------------
  async function toggleSiteLock(){
    if(!window.Backend || !Backend.configured()) return;
    const cur = await Backend.getViewLock();
    let newCode;
    if(cur){
      if(!confirm('Unlock site for public visitors?')) return;
      newCode = '';
    }else{
      const c = prompt('Set viewing passcode for visitors:', 'preview2026');
      if(c === null) return;
      newCode = c.trim();
    }
    await Backend.setViewLock(newCode);
    alert(newCode ? 'Site locked. Passcode: ' + newCode : 'Site is now unlocked.');
  }

  async function createInvite(){
    const email = prompt('Invite editor email address:');
    if(!email) return;
    const r = await Backend.inviteEditor(email.trim());
    if(r && r.ok) alert('Invited ' + r.email);
    else alert('Could not invite: ' + ((r && r.error) || 'unknown error'));
  }

  function changePasscode(){
    const pass = prompt('Enter new account password (at least 6 characters):');
    if(!pass || pass.length < 6) return;
    Backend.changePassword(pass).then(r => {
      if(r && r.ok) alert('Password updated successfully.');
      else alert('Could not update password.');
    });
  }

  function exportJson(){
    const blob = new Blob([JSON.stringify(state, null, 2)], { type:'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'wanderer-outdoors-content.json';
    a.click();
    URL.revokeObjectURL(a.href);
  }

  function importJson(){
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = 'application/json';
    inp.addEventListener('change', () => {
      const f = inp.files && inp.files[0]; if(!f) return;
      const r = new FileReader();
      r.onload = () => {
        try{
          state = mergeWithDefaults(JSON.parse(r.result));
          saveState();
          renderNav();
          renderActiveView();
          alert('Content imported successfully.');
        }catch(e){ alert('Import error: ' + e.message); }
      };
      r.readAsText(f);
    });
    inp.click();
  }

  // --------------------------------------------------------------
  // Application Boot (DOMContentLoaded)
  // --------------------------------------------------------------
  document.addEventListener('DOMContentLoaded', async () => {
    showBrandIntro();
    if(window.Backend && Backend.previewOnly){
      const banner=document.createElement('div');
      banner.textContent='WEBSITE PREVIEW · Testing only — do not make real bookings or payments';
      banner.style.cssText='position:relative;z-index:10;padding:9px 14px;text-align:center;background:#f3d28b;color:#292616;font-size:12px;font-weight:700';
      document.body.prepend(banner);
    }
    // 1. Check Supabase connection
    if(window.Backend && Backend.configured()){
      serverMode = true;
      try{
        const sess = await Backend.getSession();
        if(sess && await Backend.isEditor()){
          adminKey = sess.user.email;
        }
      }catch(e){}
    }

    // 2. Fetch remote content
    const remote = await fetchContent();
    if(remote !== null && Object.keys(remote).length > 0){
      state = mergeWithDefaults(remote);
      setSyncStatus('saved');
    }else{
      state = loadState();
      setSyncStatus();
    }

    // 3. Apply global theme & branding
    document.title = state.site.title || 'The Wanderer Outdoors';
    $('[data-edit="site.title"]') && ($('[data-edit="site.title"]').textContent = state.site.title);
    $('#brandLogo') && ($('#brandLogo').src = state.brand.logo || 'assets/logo.png');
    $('[data-edit="brand.name"]') && ($('[data-edit="brand.name"]').textContent = state.brand.name);
    $('[data-edit="brand.tagline"]') && ($('[data-edit="brand.tagline"]').textContent = state.brand.tagline);
    $('#year') && ($('#year').textContent = state.footer.copyYear || new Date().getFullYear());
    const footerWa = document.querySelector('.footer a[href^="https://wa.me/"]');
    if(footerWa) footerWa.href = (state.buttonLinks && state.buttonLinks.footerWhatsApp) || 'https://wa.me/917387778296';
    const footerMail = document.querySelector('.footer a[href^="mailto:"]');
    if(footerMail) footerMail.href = (state.buttonLinks && state.buttonLinks.footerEmail) || 'mailto:hello@wandereroutdoors.in';
    applyTheme();

    // Floating WhatsApp
    const floatWa = document.querySelector('.wa-float');
    if(floatWa) floatWa.href = (state.buttonLinks && state.buttonLinks.floatingWhatsApp) || ('https://wa.me/' + (state.contact.whatsapp||'917387778296').replace(/\D/g,''));

    // 4. Render Dynamic Primary Navigation
    renderNav();

    // 5. Wire App Shell events
    $('#navToggle') && $('#navToggle').addEventListener('click', () => {
      $('.primary-nav').classList.toggle('open');
    });

    wireAdminMode();
    wireLightbox();
    wireModal();
    wireReceiptModal();

    $('#tpClose') && $('#tpClose').addEventListener('click', closeThemePanel);
    $('#tpDone')  && $('#tpDone').addEventListener('click', closeThemePanel);
    $('#bkpClose')&& $('#bkpClose').addEventListener('click', closeBookingsPanel);
    $('#bkpDone') && $('#bkpDone').addEventListener('click', closeBookingsPanel);

    // 6. Router initialization
    window.addEventListener('popstate', handleRoute);
    window.addEventListener('hashchange', handleRoute);
    handleRoute();

    // Public pages are always visitor-only. Editing happens exclusively in /admin/.
    setAdminMode(false);
  });

})();
