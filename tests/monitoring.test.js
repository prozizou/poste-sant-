'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { nettoyer, enregistrer, purger, lire, jour, supprimerTout } = require('../api/monitoring.js').__test;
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

test('Supervision : « Tout supprimer » n’efface que les mesures du village', async () => {
  const db = fakeDb({ monitoring: { diandioly: { '2026-12-16': { a: { k: 'page' } } }, autre: { '2026-12-16': { b: { k: 'page' } } } }, villages: { diandioly: { db_pharmacie_stock: { x: 1 } } } });
  await supprimerTout(db, 'diandioly');
  assert.deepEqual(Object.keys(db.state.monitoring), ['autre']);
  assert.deepEqual(db.state.villages.diandioly.db_pharmacie_stock, { x: 1 });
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
