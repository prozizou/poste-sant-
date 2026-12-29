'use strict';
// Supervision des performances et des erreurs du site.
//   POST : chaque appareil connecté envoie ses mesures (perf-monitor.js).
//   GET    : le super administrateur lit les mesures des derniers jours,
//            d'un village ou de tous (accueil/supervision.html).
//   DELETE : le super administrateur efface les mesures d'un village ou de tous.
// Les mesures sont rangées hors des données métier, sous
// monitoring/{villageId}/{AAAA-MM-JJ}/{clé}, et conservées 14 jours.
// Les règles RTDB n'ouvrent pas ce nœud aux navigateurs : seul le serveur
// (SDK Admin) y écrit et le lit, après vérification du compte.
const { readJsonBody, privateResponse } = require('./_http.js');
const { identifierVillage } = require('./_village.js');
const { identity, SLUG, forbidden } = require('./_access.js');

const RETENTION_JOURS = 14;
// Visites du super administrateur : rangées à part (« _ » n'est jamais un identifiant de village).
const SUPER = '_superadmin';
const ID_MESURE = /^[a-z0-9]{12,40}$/;
const MAX_EVENTS = 60;
const MAX_LECTURE = 6000;
const fail = (status, msg) => Object.assign(new Error(msg), { status });

function firebase() {
  const { initializeApp, cert, getApps } = require('firebase-admin/app');
  const { getAuth } = require('firebase-admin/auth');
  const { getDatabase } = require('firebase-admin/database');
  if (!getApps().length) {
    if (!process.env.FIREBASE_SERVICE_ACCOUNT) throw fail(503, 'Service temporairement indisponible.');
    const creds = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (creds.project_id !== 'poste-sante-280b2') throw Error('Projet Firebase incorrect');
    initializeApp({ credential: cert(creds), databaseURL: process.env.FIREBASE_DATABASE_URL || 'https://poste-sante-280b2-default-rtdb.firebaseio.com' });
  }
  return { auth: getAuth(), db: getDatabase() };
}

// ── Nettoyage strict : seuls les champs connus, bornés, sont conservés ──
const str = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').slice(0, n);
const strML = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u0009\u000b-\u001f]/g, ' ').slice(0, n);
const int = (v, max) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(Math.max(n, 0), max) : 0; };
const dec = (v, max) => { const n = Number(v); return Number.isFinite(n) ? Math.min(Math.max(Math.round(n * 1000) / 1000, 0), max) : 0; };
const MS = 600000;

function nettoyer(e, clientTs) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
  const base = { k: '', p: str(e.p, 80), c: int(e.c, 9e15) || clientTs };
  switch (e.k) {
    case 'page': {
      const rq = Array.isArray(e.rq) ? e.rq.slice(0, 15).filter(Array.isArray).map(r => [str(r[0], 140), int(r[1], 1e5), int(r[2], 1e9), int(r[3], MS), int(r[4], 1e5)]) : [];
      return { ...base, k: 'page', nav: str(e.nav, 12),
        ttfb: int(e.ttfb, MS), fcp: int(e.fcp, MS), lcp: int(e.lcp, MS), cls: dec(e.cls, 50), inp: int(e.inp, MS),
        dcl: int(e.dcl, MS), load: int(e.load, MS), sw: int(e.sw, 1), nc: int(e.nc, 1),
        kb: int(e.kb, 1e6), nres: int(e.nres, 1e4), cres: int(e.cres, 1e4), third: int(e.third, 1e4),
        lt: int(e.lt, 1e5), ltms: int(e.ltms, 1e8), ltmax: int(e.ltmax, MS), off: int(e.off, 1e4),
        dur: int(e.dur, 1e7), net: str(e.net, 8), rtt: int(e.rtt, 1e5), dl: dec(e.dl, 1e4), sd: int(e.sd, 1),
        mem: dec(e.mem, 1024), cpu: int(e.cpu, 1024), w: int(e.w, 1e5), ua: str(e.ua, 60), ver: str(e.ver, 40), inpc: str(e.inpc, 80), clsc: str(e.clsc, 80),
        fb: int(e.fb, MS), fbc: int(e.fbc, MS), fbd: int(e.fbd, 1e4), rq };
    }
    case 'err':
      return { ...base, k: 'err', t: str(e.t, 12), m: str(e.m, 300), s: str(e.s, 140), l: int(e.l, 1e7), st: strML(e.st, 600) };
    case 'req':
      return { ...base, k: 'req', u: str(e.u, 140), m: str(e.m, 8).toUpperCase(), ms: int(e.ms, MS), st: int(e.st, 999) };
    case 'res':
      return { ...base, k: 'res', u: str(e.u, 140), t: str(e.t, 16), kb: int(e.kb, 1e6), ms: int(e.ms, MS), z: int(e.z, 1), ca: int(e.ca, 1) };
    default:
      return null;
  }
}

const jour = ts => new Date(ts).toISOString().slice(0, 10);

// Garde anti-abus par instance : 40 envois par minute et par compte.
const envois = new Map();
function limiter(uid, ts) {
  const fen = envois.get(uid)?.filter(t => ts - t < 60000) || [];
  if (fen.length >= 40) throw fail(429, 'Trop de mesures envoyées.');
  fen.push(ts); envois.set(uid, fen);
  if (envois.size > 2000) envois.clear();
}

async function enregistrer(db, villageId, role, body, now = Date.now(), newKey) {
  const ev = Array.isArray(body.ev) ? body.ev.slice(0, MAX_EVENTS) : [];
  const device = /^[a-z0-9]{10}$/.test(body.d || '') ? body.d : '';
  const updates = {};
  let n = 0;
  for (const raw of ev) {
    const e = nettoyer(raw, now);
    if (!e) continue;
    // Horodatage client accepté seulement s'il est plausible (file d'attente hors ligne ≤ 3 jours).
    const ts = e.c > now - 3 * 86400000 && e.c <= now + 60000 ? e.c : now;
    // Clé = identifiant de la mesure : un renvoi écrase au lieu de dupliquer.
    const id = typeof raw.i === 'string' && ID_MESURE.test(raw.i) && device && raw.i.startsWith(device) ? raw.i : newKey();
    updates[`${jour(ts)}/${id}`] = { ...e, c: ts, r: role, d: device };
    n++;
  }
  if (n) await db.ref(`monitoring/${villageId}`).update(updates);
  return n;
}

async function purger(db, villageId, now = Date.now()) {
  const limite = jour(now - RETENTION_JOURS * 86400000);
  const snap = await db.ref(`monitoring/${villageId}`).orderByKey().endAt(limite).limitToFirst(3).once('value');
  const anciens = Object.keys(snap.val() || {});
  if (anciens.length) await db.ref(`monitoring/${villageId}`).update(Object.fromEntries(anciens.map(k => [k, null])));
  return anciens.length;
}

// villageId vide : toutes les mesures de tous les villages.
async function supprimerTout(db, villageId) {
  if (villageId) await db.ref('monitoring').update({ [villageId]: null });
  else await db.ref('monitoring').set(null);
}

async function listeVillages(db) {
  const reg = (await db.ref('villages_registry').once('value')).val() || {};
  return Object.entries(reg).filter(([id]) => SLUG.test(id))
    .map(([id, v]) => ({ id, nom: String(v?.nom || id).slice(0, 100) }))
    .sort((a, b) => a.nom.localeCompare(b.nom, 'fr'))
    .concat([{ id: SUPER, nom: 'Super administration' }]);
}

// Lecture d'un village, ou de tous (chaque mesure porte alors son village).
async function lireVillages(db, ids, jours, now = Date.now()) {
  const lots = await Promise.all(ids.map(async id => (await lire(db, id, jours, now)).map(e => ({ ...e, v: id }))));
  return lots.flat().sort((a, b) => (b.c || 0) - (a.c || 0)).slice(0, MAX_LECTURE);
}

// Lecture et suppression réservées au super administrateur.
async function superAdmin(db, user) {
  const actor = await identity(db, user);
  if (!actor.global) throw forbidden('Réservé au super administrateur.');
  return actor;
}

async function lire(db, villageId, jours, now = Date.now()) {
  const depuis = jour(now - (jours - 1) * 86400000);
  const snap = await db.ref(`monitoring/${villageId}`).orderByKey().startAt(depuis).once('value');
  const out = [];
  Object.values(snap.val() || {}).forEach(j => Object.values(j || {}).forEach(e => out.push(e)));
  out.sort((a, b) => (b.c || 0) - (a.c || 0));
  return out.slice(0, MAX_LECTURE);
}

module.exports = async (req, res) => {
  privateResponse(res);
  try {
    if (!['POST', 'GET', 'DELETE'].includes(req.method)) throw fail(405, 'Méthode non autorisée.');
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
    if (!token) throw fail(401, 'Authentification requise.');
    const { auth, db } = firebase();
    let user;
    try { user = await auth.verifyIdToken(token[1]); } catch { throw fail(401, 'Session invalide.'); }

    if (req.method === 'GET' || req.method === 'DELETE') {
      const t0 = Date.now();
      await superAdmin(db, user);
      const q = req.query || Object.fromEntries(new URL(req.url, 'http://x').searchParams);
      const village = String(q.village || '');
      if (village && village !== SUPER && !SLUG.test(village)) throw fail(422, 'Village invalide.');
      if (req.method === 'DELETE') {
        await supprimerTout(db, village);
        return res.status(200).json({ ok: true });
      }
      // Mesure du temps de réponse de l'API (diagnostic de l'appareil).
      if (q.ping) return res.status(200).json({ ok: true, serveur_ms: Date.now() - t0, region: process.env.VERCEL_REGION || '' });
      const jours = Math.min(Math.max(parseInt(q.jours, 10) || 7, 1), RETENTION_JOURS);
      const villages = await listeVillages(db);
      const ids = village ? [village] : villages.map(v => v.id);
      const events = await lireVillages(db, ids, jours);
      return res.status(200).json({ jours, village, villages, events, genere: Date.now(), region: process.env.VERCEL_REGION || '' });
    }

    let villageId, role;
    try { ({ villageId, role } = await identifierVillage(db, user)); }
    catch (e) {
      if (e.status !== 403) throw e;
      const actor = await identity(db, user).catch(() => null);
      if (!actor?.global) throw e;
      villageId = SUPER; role = 'superadmin';
    }
    const now = Date.now();
    limiter(user.uid, now);
    const body = readJsonBody(req, 65536);
    const n = await enregistrer(db, villageId, role, body, now, () => db.ref().push().key);
    if (Math.random() < 0.05) await purger(db, villageId, now).catch(e => console.error('[monitoring] purge', e));
    return res.status(200).json({ ok: true, n });
  } catch (e) {
    if (!e.status) console.error('[monitoring]', e);
    return res.status(e.status || 500).json({ error: e.status ? e.message : 'Service temporairement indisponible.' });
  }
};
module.exports.__test = { SUPER, nettoyer, enregistrer, purger, lire, lireVillages, listeVillages, jour, supprimerTout, superAdmin };
