'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { nettoyer, enregistrer, purger, lire, lireVillages, listeVillages, jour, supprimerTout, superAdmin } = require('../api/monitoring.js').__test;
const root = path.join(__dirname, '..');

// Base RTDB minimale : update multi-chemins et requêtes orderByKey.
function fakeDb(state = {}) {
  const parts = p => p.split('/').filter(Boolean);
  const at = p => parts(p).reduce((o, k) => (o ? o[k] : undefined), state);
  const put = (p, v) => {
    const s = parts(p); let cur = state;
    while (s.length > 1) { const k = s.shift(); cur = cur[k] ??= {}; }
    if (v === null) delete cur[s[0]]; else cur[s[0]] = v;
  };
  const query = (p, opts = {}) => ({
    orderByKey: () => query(p, opts),
    startAt: k => query(p, { ...opts, start: k }),
    endAt: k => query(p, { ...opts, end: k }),
    limitToFirst: n => query(p, { ...opts, limit: n }),
    once: async () => {
      let keys = Object.keys(at(p) || {}).sort();
      if (opts.start) keys = keys.filter(k => k >= opts.start);
      if (opts.end) keys = keys.filter(k => k <= opts.end);
      if (opts.limit) keys = keys.slice(0, opts.limit);
      return { val: () => keys.length ? Object.fromEntries(keys.map(k => [k, at(p)[k]])) : null };
    },
    update: async obj => { for (const [k, v] of Object.entries(obj)) put(p + '/' + k, v); },
    set: async v => put(p, v),
  });
  return { state, ref: p => query(p) };
}

test('Supervision : seuls les champs connus et bornés sont conservés', () => {
  const page = nettoyer({ k: 'page', p: '/facturation/facturation.html', lcp: 1234.6, cls: 0.12345, ttfb: -5, secret: 'patient', ua: 'x'.repeat(200), rq: [['/api/x', 2, 300, 200, 0]] }, 1);
  assert.equal(page.lcp, 1235);
  assert.equal(page.cls, 0.123);
  assert.equal(page.ttfb, 0);
  assert.equal(page.secret, undefined);
  assert.equal(page.ua.length, 60);
  assert.deepEqual(page.rq, [['/api/x', 2, 300, 200, 0]]);
  const err = nettoyer({ k: 'err', t: 'js', m: 'a\u0000b'.padEnd(400, 'z'), st: 'l1\nl2' }, 1);
  assert.equal(err.m.length, 300);
  assert.ok(!err.m.includes('\u0000'));
  assert.equal(err.st, 'l1\nl2');
  assert.equal(nettoyer({ k: 'inconnu' }, 1), null);
  assert.equal(nettoyer('texte', 1), null);
  assert.equal(nettoyer({ k: 'req', u: '/api/a', m: 'post', ms: 1e12, st: 5000 }, 1).ms, 600000);
});

test('Supervision : mesures rangées par village et par jour, rôle fixé par le serveur', async () => {
  const db = fakeDb();
  let i = 0;
  const now = Date.parse('2026-12-16T10:00:00Z');
  const n = await enregistrer(db, 'diandioly', 'caissier', {
    d: 'abcdefghij',
    ev: [
      { k: 'page', lcp: 900, r: 'admin', c: now - 86400000 },      // veille : rangée la veille
      { k: 'err', m: 'boom', c: now - 30 * 86400000 },             // horodatage invraisemblable → maintenant
      { k: 'pirate', m: 'x' },
    ],
  }, now, () => 'k' + i++);
  assert.equal(n, 2);
  const v = db.state.monitoring.diandioly;
  assert.deepEqual(Object.keys(v).sort(), ['2026-12-15', '2026-12-16']);
  assert.equal(v['2026-12-15'].k0.r, 'caissier');
  assert.equal(v['2026-12-15'].k0.d, 'abcdefghij');
  assert.equal(v['2026-12-16'].k1.c, now);
});

test('Supervision : une mesure renvoyée deux fois n’est enregistrée qu’une fois', async () => {
  const db = fakeDb();
  const now = Date.parse('2026-12-16T10:00:00Z');
  const lot = { d: 'abcdefghij', ev: [{ k: 'page', i: 'abcdefghijmq1x2y0ab12', c: now }, { k: 'err', i: 'autreappareil0123', c: now }] };
  let i = 0;
  await enregistrer(db, 'diandioly', 'admin', lot, now, () => 'k' + i++);
  await enregistrer(db, 'diandioly', 'admin', lot, now, () => 'k' + i++);
  const cles = Object.keys(db.state.monitoring.diandioly['2026-12-16']).sort();
  // Même identifiant → même clé ; identifiant d'un autre appareil refusé → clé serveur.
  assert.deepEqual(cles, ['abcdefghijmq1x2y0ab12', 'k0', 'k1']);
});

test('Supervision : purge au-delà de 14 jours et lecture de la période demandée', async () => {
  const now = Date.parse('2026-12-16T10:00:00Z');
  const db = fakeDb({ monitoring: { diandioly: {
    '2026-11-20': { a: { k: 'page', c: 1 } },
    '2026-12-01': { b: { k: 'page', c: 2 } },
    '2026-12-10': { c: { k: 'page', c: 3 } },
    '2026-12-16': { d: { k: 'err', c: 4 } },
  }, autre: { '2026-12-16': { e: { k: 'page', c: 5 } } } } });
  assert.equal(await purger(db, 'diandioly', now), 2);
  assert.deepEqual(Object.keys(db.state.monitoring.diandioly), ['2026-12-10', '2026-12-16']);
  const sept = await lire(db, 'diandioly', 7, now);
  assert.deepEqual(sept.map(e => e.c), [4, 3]);
  assert.deepEqual((await lire(db, 'diandioly', 1, now)).map(e => e.c), [4]);
  assert.equal(jour(now), '2026-12-16');
});

test('Supervision : « Tout supprimer » efface un village ou tous, jamais les données du poste', async () => {
  const etat = () => ({ monitoring: { diandioly: { '2026-12-16': { a: { k: 'page' } } }, autre: { '2026-12-16': { b: { k: 'page' } } } }, villages: { diandioly: { db_pharmacie_stock: { x: 1 } } } });
  const db = fakeDb(etat());
  await supprimerTout(db, 'diandioly');
  assert.deepEqual(Object.keys(db.state.monitoring), ['autre']);
  const tous = fakeDb(etat());
  await supprimerTout(tous, '');
  assert.equal(tous.state.monitoring, undefined);
  assert.deepEqual(tous.state.villages.diandioly.db_pharmacie_stock, { x: 1 });
});

test('Supervision : lecture de tous les villages, chaque mesure porte son village', async () => {
  const now = Date.parse('2026-12-16T10:00:00Z');
  const db = fakeDb({
    villages_registry: { diandioly: { nom: 'Diandioly' }, 'keur-moussa': { nom: 'Keur Moussa' } },
    monitoring: { diandioly: { '2026-12-16': { a: { k: 'page', c: 1 } } }, 'keur-moussa': { '2026-12-15': { b: { k: 'err', c: 2 } } } },
  });
  const v = await listeVillages(db);
  assert.deepEqual(v, [{ id: 'diandioly', nom: 'Diandioly' }, { id: 'keur-moussa', nom: 'Keur Moussa' }, { id: '_superadmin', nom: 'Super administration' }]);
  const ev = await lireVillages(db, v.map(x => x.id), 7, now);
  assert.deepEqual(ev.map(e => [e.v, e.c]), [['keur-moussa', 2], ['diandioly', 1]]);
});

test('Supervision : lecture et suppression réservées au super administrateur', async () => {
  const { OWNER_EMAIL } = require('../api/_access.js');
  const db = fakeDb({
    db_users: { boss: { role: 'superadmin', active: true }, chef: { role: 'admin', active: true, village_id: 'diandioly' } },
    superadmins: { boss: { active: true, email: OWNER_EMAIL } },
    villages_registry: { diandioly: { active: true, nom: 'Diandioly' } },
  });
  assert.equal((await superAdmin(db, { uid: 'boss', email: OWNER_EMAIL })).global, true);
  await assert.rejects(superAdmin(db, { uid: 'chef', email: 'chef@example.test' }), /super administrateur/);
});

test('Supervision : le script de mesure est chargé sur chaque page et mis en cache', () => {
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(x => x.name === 'node_modules' || x.name === '.git' || x.name === 'tests' ? [] : x.isDirectory() ? walk(path.join(d, x.name)) : [path.join(d, x.name)]);
  const pages = walk(root).filter(f => f.endsWith('.html'));
  assert.ok(pages.length >= 13);
  for (const f of pages) assert.match(fs.readFileSync(f, 'utf8'), /<script src="\/perf-monitor\.js"><\/script>/, path.relative(root, f));
  const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
  assert.match(sw, /'\/perf-monitor\.js'/);
  assert.match(sw, /'\/accueil\/supervision\.html'/);
  // Le nœud de supervision n'est jamais ouvert aux navigateurs.
  assert.ok(!JSON.parse(fs.readFileSync(path.join(root, 'database.rules.json'), 'utf8')).rules.monitoring);
});

test('Les noms d’API longs ne sont pas masqués comme des identifiants', () => {
  const src = fs.readFileSync(path.join(root, 'perf-monitor.js'), 'utf8');
  const m = /x\.pathname\.replace\((\/.*?\/g), seg => \/\\d\/\.test\(seg\) \? '\/:id' : seg\)/.exec(src);
  assert.ok(m, 'masquage conditionnel absent');
  const re = eval(m[1]);
  const masquer = p => p.replace(re, seg => /\d/.test(seg) ? '/:id' : seg);
  assert.equal(masquer('/api/pharmacie-operations'), '/api/pharmacie-operations');
  assert.equal(masquer('/medicaments/diandioly/-Nx8Ab3kLm9QrStUvWxYz'), '/medicaments/diandioly/:id');
});

test('Le bandeau du village est réservé dès le premier rendu sur les pages des villages', () => {
  const pages = ['accueil/equipe.html','accueil/menu_admin.html','accueil/menu_caissier.html','accueil/menu_icp.html','accueil/menu_tresorier.html','annulation/annulation.html','approvisionnement/stock.html','facturation/facturation.html','planif_rapport/depenses.html','planif_rapport/rapports.html'];
  for (const p of pages) assert.match(fs.readFileSync(path.join(root, p), 'utf8'), /<script src="\/perf-monitor\.js"><\/script>\s*<script src="\/village-bandeau\.js"><\/script>/, p);
  for (const p of ['index.html','accueil/menu_superadmin.html','accueil/supervision.html']) assert.doesNotMatch(fs.readFileSync(path.join(root, p), 'utf8'), /village-bandeau/, p);
  assert.match(fs.readFileSync(path.join(root, 'sw.js'), 'utf8'), /'\/village-bandeau\.js'/);
  assert.match(fs.readFileSync(path.join(root, 'village-client.js'), 'utf8'), /localStorage\.removeItem\('psVillageNom'\)/);
});

test('La page Rapports réserve la place de ses chiffres pendant le chargement', () => {
  const html = fs.readFileSync(path.join(root, 'planif_rapport/rapports.html'), 'utf8');
  assert.match(html, /<script src="\/reserve-hauteur\.js"><\/script>/);
  assert.match(html, /psReserve\('rapports'/);
  assert.match(html, /place\.liberer\(\)/);
  assert.match(fs.readFileSync(path.join(root, 'sw.js'), 'utf8'), /'\/reserve-hauteur\.js'/);
  const vm = require('node:vm'), store = {}, els = [{ style: {}, getBoundingClientRect: () => ({ height: 129.875 }) }];
  const ctx = { window: { innerWidth: 392 }, localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = v; } }, document: { querySelectorAll: () => els } };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'reserve-hauteur.js'), 'utf8'), ctx);
  ctx.window.psReserve('t', '.x').liberer();
  els[0].style = {};
  ctx.window.psReserve('t', '.x');
  assert.equal(els[0].style.minHeight, '129.88px');
});

test('La Supervision réserve la place du rapport pendant le chargement', () => {
  const html = fs.readFileSync(path.join(root, 'accueil/supervision.html'), 'utf8');
  assert.match(html, /<script src="\/reserve-hauteur\.js"><\/script>/);
  assert.match(html, /psReserve\('supervision', '#content'\)/);
  assert.match(html, /if \(place && dernier\) place\.liberer\(\);/);
});

test('La supervision garde l’élément en cause d’une réaction lente ou d’un saut, sans texte affiché', () => {
  const mon = fs.readFileSync(path.join(root, 'perf-monitor.js'), 'utf8');
  assert.match(mon, /inpc: v\.inpc \|\| '', clsc: v\.clsc \|\| ''/);
  assert.doesNotMatch(mon.slice(mon.indexOf('function cible'), mon.indexOf('let clsMax')), /textContent|innerText|value/);
  assert.match(fs.readFileSync(path.join(root, 'api/monitoring.js'), 'utf8'), /inpc: str\(e\.inpc, 80\), clsc: str\(e\.clsc, 80\)/);
  assert.match(fs.readFileSync(path.join(root, 'accueil/supervision.html'), 'utf8'), /reaction_lente_sur/);
});

test('La caisse ne dessine l’historique que lorsqu’il est ouvert, par tranches', () => {
  const js = fs.readFileSync(path.join(root, 'facturation/script.js'), 'utf8');
  assert.match(js, /window\.renderHistTickets = \(\) => histDemander\('tickets'\)/);
  assert.match(js, /window\.renderHistMeds = \(\) => histDemander\('meds'\)/);
  assert.match(js, /if \(histVisible\(quoi\)\) \{ e\.sale = false; e\.dessiner\(\); \}/);
  assert.match(js, /const HIST_PAS = 30;/);
  // Une seule présentation est construite : le tableau OU les cartes.
  assert.match(js, /if \(cartes\) tbody\.innerHTML = '';/);
  assert.match(js, /if \(cards && !cartes\) cards\.innerHTML = '';/);
  assert.match(js, /histPlus: key => histPlus\(key\)/);
  const sw = js.slice(js.indexOf('window.switchSection'), js.indexOf('window.switchSection') + 500);
  assert.match(sw, /histRafraichirVisibles\(\)/);
});

test('La recherche de médicaments attend une pause de saisie et limite la liste', () => {
  const js = fs.readFileSync(path.join(root, 'facturation/script.js'), 'utf8');
  assert.match(js, /filtreMedsTimer = setTimeout\(\(\) => renderMedGrid\(document\.getElementById\('m-search'\)\.value\), 150\)/);
  assert.match(js, /const MAX_MEDS = 80;/);
});

test('Le panier suit le prix du stock pour éviter le refus « Le prix de la ligne a changé »', () => {
  const js = fs.readFileSync(path.join(root, 'facturation/script.js'), 'utf8');
  assert.match(js, /loadedS=true; synchroniserPanier\(\);/);
  const vm = require('node:vm');
  const debut = js.indexOf('function synchroniserPanier');
  const src = js.slice(debut, js.indexOf('\n}\n', debut) + 2);
  const ctx = { allStock: [{ _key: 'm1', prix_unitaire: '750', quantite: 4 }], panier: [{ nom: 'A', stock_key: 'm1', prix: 500, qte: 2 }], rendu: 0, msg: '' };
  ctx.renderPanier = () => { ctx.rendu++; };
  ctx.toast = m => { ctx.msg = m; };
  vm.runInNewContext(src + ';synchroniserPanier();', ctx);
  assert.equal(ctx.panier[0].prix, 750);
  assert.equal(ctx.panier[0].stock_max, 4);
  assert.equal(ctx.rendu, 1);
  assert.match(ctx.msg, /Prix mis à jour/);
});

test('La barre de chargement de la caisse ne décale pas la page', () => {
  const css = fs.readFileSync(path.join(root, 'facturation/style.css'), 'utf8');
  assert.match(css, /\.progress-container \{\s*position: fixed;/);
});

test('Le départ vers la connexion (session expirée) n’est pas compté comme erreur', () => {
  assert.match(fs.readFileSync(path.join(root, 'village-client.js'), 'utf8'), /e\.psRedirection = true;\s*throw e;/);
  const mon = fs.readFileSync(path.join(root, 'perf-monitor.js'), 'utf8');
  assert.match(mon, /if \(e\.error && e\.error\.psRedirection\) return;/);
  assert.match(mon, /if \(r && r\.psRedirection\) return;/);
});

test('Le menu super administrateur réserve la place du bandeau et des villages', () => {
  const html = fs.readFileSync(path.join(root, 'accueil/menu_superadmin.html'), 'utf8');
  assert.match(html, /<script src="\/reserve-hauteur\.js"><\/script>/);
  assert.match(html, /<div class="abo-banner" id="abo-banner">/);
  assert.match(html, /psReserve\('superadmin', '#abo-banner, #sec-req, #villages'\)/);
  assert.match(html, /place\.liberer\(\)/);
});
