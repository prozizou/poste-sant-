// ════════════════════════════════════════════════════════════════════════
//  Supervision des performances et des erreurs (toutes les pages)
//  ----------------------------------------------------------------------
//  Mesure sur l'appareil réel de chaque agent : temps de chargement
//  (TTFB, FCP, LCP), réactivité (INP), stabilité (CLS), tâches longues,
//  erreurs JavaScript, requêtes lentes ou en échec, ressources lourdes,
//  latence Firebase et coupures réseau. Les mesures sont envoyées par lots
//  à /api/monitoring (jeton Firebase fourni par village-client.js) et
//  consultées par l'administrateur dans accueil/supervision.html.
//  Aucune donnée métier n'est collectée : les adresses sont tronquées à
//  leur chemin et les messages limités en longueur.
// ════════════════════════════════════════════════════════════════════════
(function () {
  'use strict';
  if (typeof window === 'undefined' || window.__psMon) return;

  const ENDPOINT = '/api/monitoring';
  const QKEY = 'psMonQ';
  const MAX_Q = 80;
  const SLOW_REQ = 1500;      // ms : au-delà, une requête est notée comme lente
  const HEAVY_KB = 150;       // Ko : au-delà, une ressource est notée comme lourde
  const perf = window.performance;
  const now = () => (perf && perf.now ? perf.now() : Date.now());
  const r0 = n => Math.round(Number(n) || 0);
  const cut = (s, n) => String(s == null ? '' : s).slice(0, n);

  let token = '';
  let owner = '';             // compte connecté : chaque mesure lui est rattachée
  let seq = 0;
  let queue = [];
  let sending = false;
  let flushTimer = null;
  const page = location.pathname.replace(/\/index\.html$/, '/') || '/';

  // Identifiant anonyme de l'appareil (compter les appareils, pas les personnes).
  let device = '';
  try {
    device = localStorage.getItem('psMonDev') || '';
    if (!/^[a-z0-9]{10}$/.test(device)) { device = Math.random().toString(36).slice(2, 12).padEnd(10, '0'); localStorage.setItem('psMonDev', device); }
    const saved = JSON.parse(localStorage.getItem(QKEY) || '[]');
    if (Array.isArray(saved)) queue = saved.slice(-MAX_Q);
    localStorage.removeItem(QKEY);
  } catch (e) { /* stockage bloqué : mesures conservées en mémoire */ }

  // Adresse sans données : origine courte + chemin + noms des paramètres.
  // Un segment long n'est masqué que s'il contient un chiffre (identifiant) :
  // « /api/pharmacie-operations » reste lisible.
  function cleanUrl(u) {
    try {
      const x = new URL(u, location.href);
      const host = x.origin === location.origin ? '' : x.hostname;
      const keys = [...x.searchParams.keys()].filter(k => k === 'scope' || k === 'action').map(k => k + '=' + cut(x.searchParams.get(k), 30));
      return cut(host + x.pathname.replace(/\/[-_A-Za-z0-9]{20,}/g, seg => /\d/.test(seg) ? '/:id' : seg), 140) + (keys.length ? '?' + keys.join('&') : '');
    } catch (e) { return cut(u, 140); }
  }

  // Adresses de télémétrie Google (Analytics) : bruit, jamais mesurées.
  const IGNORE = /google-analytics\.com|googletagmanager\.com|\/gen_204/;

  function push(ev) {
    ev.p = ev.p || page;
    ev.c = Date.now();
    // Identifiant unique : un renvoi (coupure, page quittée) ne crée pas de doublon côté serveur.
    ev.i = (device || 'x') + Date.now().toString(36) + (seq++).toString(36) + Math.random().toString(36).slice(2, 6);
    // Propriétaire : une mesure prise sous un compte n'est jamais envoyée avec le jeton d'un autre.
    ev.o = owner;
    queue.push(ev);
    if (queue.length > MAX_Q) queue.splice(0, queue.length - MAX_Q);
    // Les erreurs remontent vite ; le reste part avec la mesure de la page.
    if (ev.k === 'err' && !flushTimer) flushTimer = setTimeout(() => { flushTimer = null; flush(); }, 5000);
  }

  // ── Erreurs ──────────────────────────────────────────────────────────
  const seenErr = new Set();
  function erreur(kind, message, source, line, stack) {
    const m = cut(message || 'Erreur inconnue', 300);
    const sig = kind + '|' + m + '|' + source + '|' + line;
    if (seenErr.has(sig) || seenErr.size > 30) return;
    seenErr.add(sig);
    push({ k: 'err', t: kind, m, s: cleanUrl(source || ''), l: r0(line), st: cut(String(stack || '').split('\n').slice(0, 4).join('\n'), 600) });
  }
  window.addEventListener('error', e => {
    const t = e.target;
    if (t && t !== window && (t.src || t.href)) { erreur('ressource', 'Échec de chargement : ' + (t.tagName || '').toLowerCase(), t.src || t.href, 0, ''); return; }
    if (e.error && e.error.psRedirection) return; // départ voulu vers la page de connexion
    erreur('js', e.message, e.filename, e.lineno, e.error && e.error.stack);
  }, true);
  window.addEventListener('unhandledrejection', e => {
    const r = e.reason;
    if (r && r.psRedirection) return;
    erreur('promesse', r && r.message ? r.message : String(r), '', 0, r && r.stack);
  });
  const origError = console.error;
  console.error = function () {
    try {
      const parts = [...arguments].map(a => a instanceof Error ? a.message : typeof a === 'object' ? (() => { try { return JSON.stringify(a); } catch (x) { return String(a); } })() : String(a));
      const err = [...arguments].find(a => a instanceof Error);
      erreur('console', parts.join(' '), '', 0, err && err.stack);
    } catch (x) { /* ne jamais casser console.error */ }
    return origError.apply(this, arguments);
  };

  // ── Requêtes (API du site, Cloudinary, etc.) ─────────────────────────
  const reqStats = {};        // résumé par adresse pour la mesure de page
  function noteReq(url, method, ms, status) {
    const u = cleanUrl(url);
    const s = reqStats[u] || (reqStats[u] = [0, 0, 0, 0]);
    s[0]++; s[1] += ms; s[2] = Math.max(s[2], ms); if (!status || status >= 400) s[3]++;
    const own = u.startsWith('/api/');
    if (own || ms >= SLOW_REQ || !status || status >= 400) push({ k: 'req', u, m: cut(method, 8), ms: r0(ms), st: status || 0 });
  }
  if (window.fetch) {
    const origFetch = window.fetch;
    window.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (url.indexOf(ENDPOINT) !== -1 || IGNORE.test(url)) return origFetch.apply(this, arguments);
      const method = (init && init.method) || (input && input.method) || 'GET';
      const t = now();
      return origFetch.apply(this, arguments).then(res => { noteReq(url, method, now() - t, res.status); return res; },
        err => { noteReq(url, method, now() - t, 0); throw err; });
    };
  }

  // ── Indicateurs Web (Core Web Vitals) ────────────────────────────────
  const v = { fcp: 0, lcp: 0, cls: 0, inp: 0, lt: 0, ltms: 0, ltmax: 0, off: 0 };
  function observe(type, cb, opts) {
    try { const o = new PerformanceObserver(l => l.getEntries().forEach(cb)); o.observe(Object.assign({ type, buffered: true }, opts || {})); } catch (e) { /* non pris en charge */ }
  }
  observe('paint', e => { if (e.name === 'first-contentful-paint') v.fcp = e.startTime; });
  observe('largest-contentful-paint', e => { v.lcp = e.startTime; });
  // Élément en cause (balise, id ou classes ; jamais le texte affiché), pour savoir
  // quel bouton répond lentement et quel bloc fait « sauter » la page.
  function cible(n) {
    if (!n || n.nodeType !== 1) return '';
    let s = n.tagName.toLowerCase();
    if (n.id) s += '#' + n.id;
    else {
      if (typeof n.className === 'string' && n.className.trim()) s += '.' + n.className.trim().split(/\s+/).slice(0, 2).join('.');
      const p = n.parentElement && n.parentElement.closest && n.parentElement.closest('[id]');
      if (p) s = '#' + p.id + ' ' + s;
    }
    return cut(s.replace(/[-_A-Za-z0-9]{16,}/g, x => /\d/.test(x) ? ':id' : x), 80);
  }
  let clsMax = 0;
  observe('layout-shift', e => {
    if (e.hadRecentInput) return;
    v.cls += e.value;
    if (e.value > clsMax) { clsMax = e.value; const src = (e.sources || []).find(x => x.node && x.node.nodeType === 1); v.clsc = src ? cible(src.node) : ''; }
  });
  observe('event', e => {
    if (!e.interactionId || e.duration <= v.inp) return;
    v.inp = e.duration; v.inpc = cut(e.name + ' ' + cible(e.target), 80);
  }, { durationThreshold: 40 });
  observe('longtask', e => { v.lt++; v.ltms += e.duration; v.ltmax = Math.max(v.ltmax, e.duration); });
  window.addEventListener('offline', () => { v.off++; });

  // Mesures fournies par l'application (latence Firebase…).
  const extra = {};

  // Version du Service Worker installée sur cet appareil.
  let swVersion = '';
  try {
    if (window.caches) caches.keys().then(k => { const m = k.map(n => /^ps-diandioly-static-(.+)$/.exec(n)).find(Boolean); if (m) swVersion = cut(m[1], 40); }).catch(() => {});
  } catch (e) { /* ignoré */ }

  function navigateur() {
    const ua = navigator.userAgent || '';
    const b = /Edg\//.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? 'Samsung' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Autre';
    const o = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : 'Autre';
    const ver = (/(?:Chrome|Firefox|Version|Edg|SamsungBrowser)\/(\d+)/.exec(ua) || [])[1] || '';
    return b + (ver ? ' ' + ver : '') + ' · ' + o + (/wv\)|; wv/.test(ua) ? ' (appli)' : '');
  }

  // ── Mesure de la page, envoyée quand la page est quittée ou masquée ──
  let pageSent = false;
  function mesurePage() {
    if (pageSent || !perf || !perf.getEntriesByType) return;
    pageSent = true;
    const nav = perf.getEntriesByType('navigation')[0] || {};
    const res = perf.getEntriesByType('resource');
    let kb = (nav.transferSize || 0) / 1024, cached = 0;
    const hosts = new Set();
    const heavy = [];
    res.forEach(r => {
      const tKb = (r.transferSize || 0) / 1024, dKb = (r.decodedBodySize || 0) / 1024, eKb = (r.encodedBodySize || 0) / 1024;
      kb += tKb;
      if (r.transferSize === 0 && r.decodedBodySize > 0) cached++;
      let host = ''; try { host = new URL(r.name).hostname; } catch (e) { /* ignoré */ }
      if (host && host !== location.hostname && !IGNORE.test(r.name)) hosts.add(host);
      // Compression vérifiable seulement pour un fichier texte reçu du réseau,
      // sans passer par le Service Worker (qui masque les tailles réelles).
      const text = /\.(js|mjs|css|html|json|svg)(\?|$)/i.test(r.name) && !/\.woff2?(\?|$)/i.test(r.name);
      const uncompressed = text && eKb > 20 && r.transferSize > 0 && !r.workerStart && r.encodedBodySize === r.decodedBodySize;
      if (dKb >= HEAVY_KB || r.duration >= 2500 || uncompressed) {
        heavy.push({ u: cleanUrl(r.name), t: cut(r.initiatorType, 16), kb: r0(Math.max(tKb, eKb, dKb)), ms: r0(r.duration), z: uncompressed ? 0 : 1, ca: r.transferSize === 0 ? 1 : 0 });
      }
    });
    heavy.sort((a, b) => b.kb - a.kb).slice(0, 8).forEach(h => push(Object.assign({ k: 'res' }, h)));
    const c = navigator.connection || {};
    const reqs = Object.keys(reqStats).slice(0, 15).map(u => [u].concat(reqStats[u].map(r0)));
    push(Object.assign({
      k: 'page',
      nav: cut(nav.type || 'navigate', 12),
      ttfb: r0(nav.responseStart), fcp: r0(v.fcp), lcp: r0(v.lcp), cls: Math.round(v.cls * 1000) / 1000, inp: r0(v.inp),
      inpc: v.inpc || '', clsc: v.clsc || '',
      dcl: r0(nav.domContentLoadedEventEnd), load: r0(nav.loadEventEnd),
      sw: nav.workerStart > 0 ? 1 : 0, nc: nav.transferSize === 0 && nav.decodedBodySize > 0 ? 1 : 0,
      kb: r0(kb), nres: res.length, cres: cached, third: hosts.size,
      lt: v.lt, ltms: r0(v.ltms), ltmax: r0(v.ltmax), off: v.off,
      dur: r0(now() / 1000),
      net: cut(c.effectiveType || '', 8), rtt: r0(c.rtt), dl: Math.round((c.downlink || 0) * 10) / 10, sd: c.saveData ? 1 : 0,
      mem: Number(navigator.deviceMemory) || 0, cpu: Number(navigator.hardwareConcurrency) || 0,
      w: r0(window.innerWidth), ua: navigateur(), ver: swVersion,
      rq: reqs,
    }, extra));
  }

  // ── Envoi ────────────────────────────────────────────────────────────
  function persist() {
    try { if (queue.length) localStorage.setItem(QKEY, JSON.stringify(queue.slice(-MAX_Q))); } catch (e) { /* ignoré */ }
  }
  function flush() {
    if (!queue.length) return;
    if (!token || sending) { persist(); return; }
    // Mesures d'un autre compte (appareil partagé) : abandonnées, jamais réattribuées.
    queue = queue.filter(e => !e.o || e.o === owner);
    if (!queue.length) return;
    let batch = queue.splice(0, 50);
    // Le propriétaire (uid) reste sur l'appareil : le serveur le déduit du jeton.
    const corps = () => JSON.stringify({ d: device, ev: batch.map(e => { const c = Object.assign({}, e); delete c.o; return c; }) });
    let body = corps();
    while (body.length > 60000 && batch.length > 1) { queue.unshift(batch.pop()); body = corps(); }
    sending = true;
    try {
      fetch(ENDPOINT, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body })
        .then(r => { if (r.status === 401 || r.status >= 500) queue = batch.concat(queue).slice(-MAX_Q); })
        .catch(() => { queue = batch.concat(queue).slice(-MAX_Q); persist(); })
        .finally(() => { sending = false; });
    } catch (e) { sending = false; queue = batch.concat(queue); }
    persist();
  }
  function fin() { mesurePage(); flush(); persist(); }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') fin(); });
  window.addEventListener('pagehide', fin);
  // Pages laissées ouvertes longtemps (caisse) : un envoi intermédiaire.
  setInterval(() => { if (queue.length && document.visibilityState === 'visible') flush(); }, 120000);

  window.__psMon = {
    // Jeton Firebase de l'utilisateur connecté (fourni par village-client.js).
    token(t, uid) {
      token = typeof t === 'string' ? t : '';
      const nouveau = token && typeof uid === 'string' ? uid : '';
      // Mesures prises avant la connexion (page de connexion) : rattachées au compte qui se connecte.
      if (nouveau) queue.forEach(e => { if (!e.o) e.o = nouveau; });
      owner = nouveau;
      if (token && queue.length) setTimeout(flush, 3000);
    },
    // Mesure applicative : fb = 1re lecture Firebase, fbc = connexion temps réel, fbd = coupures.
    metric(name, value) { if (/^[a-z]{2,6}$/.test(name)) extra[name] = r0(value); },
    increment(name) { if (/^[a-z]{2,6}$/.test(name)) extra[name] = (extra[name] || 0) + 1; },
    erreur(message, detail) { erreur('appli', message, '', 0, detail || ''); },
    noteReq,
  };
})();
