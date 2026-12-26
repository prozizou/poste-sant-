'use strict';
const crypto = require('node:crypto');
const { sumAmounts, loadDomainValues } = require('./_domain-values.js');
const fail = (status, message) => Object.assign(new Error(message), { status });

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}
function fingerprint(action, body) {
  const { operationId, action: ignored, ...payload } = body;
  return crypto.createHash('sha256').update(canonical({ action, payload })).digest('hex');
}
function balance(state) {
  try {
    const result = sumAmounts(Object.values(state.ticket_dbase || {}), 'prix', true)
      + sumAmounts(Object.values(state.vente_medicaments || {}), 'total', true)
      - sumAmounts(Object.values(state.db_depenses || {}), 'montant');
    if (!Number.isSafeInteger(result)) throw Error('overflow');
    return result;
  } catch { throw fail(409, 'Données financières incohérentes : corriger les montants historiques avant cette opération.'); }
}
function applyUpdates(state, updates) {
  for (const [path, value] of Object.entries(updates)) {
    const parts = path.split('/');
    if (parts.some(p => !p || ['__proto__', 'prototype', 'constructor'].includes(p) || /[.#$\[\]]/.test(p))) throw Error('Chemin interne invalide');
    const key = parts.pop();
    let node = state;
    for (const part of parts) node = node[part] ??= {};
    if (value === null) delete node[key]; else node[key] = value;
  }
  return state;
}

const SEGMENT = /^[-_A-Za-z0-9]{1,90}$/;
const VERROU = 'verrou_operations';
const BAIL_MS = 20000;      // un verrou abandonné (fonction coupée) se libère seul
const LIMITE_MS = 10000;    // au-delà, on n'écrit pas : le verrou pourrait expirer
const ATTENTE_MAX_MS = 15000;
const pause = ms => new Promise(r => setTimeout(r, ms));
function egal(a, b) { return canonical(a ?? null) === canonical(b ?? null); }
function objet(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function lireChemin(state, path) { return path.split('/').reduce((n, k) => (n == null ? undefined : n[k]), state); }

// Verrou court du village : une opération à la fois lit puis écrit, sans
// télécharger ni renvoyer tout le village comme le faisait la transaction racine.
async function prendreVerrou(db, jeton) {
  const ref = db.ref(VERROU), debut = Date.now();
  let attente = 30;
  for (;;) {
    let r = null;
    try {
      r = await ref.transaction(cur => {
        const now = Date.now();
        if (cur && cur.jeton !== jeton && Number(cur.expire) > now) return;
        return { jeton, expire: now + BAIL_MS, ts: now };
      }, undefined, false);
    } catch {
      // Firebase annule une transaction en attente quand une autre opération du
      // même serveur écrit au même endroit (libération du verrou) : on redemande.
      r = null;
    }
    if (r?.committed && r.snapshot.val()?.jeton === jeton) return Date.now();
    if (Date.now() - debut > ATTENTE_MAX_MS) throw Object.assign(fail(503, 'Poste occupé par une autre opération : réessayer la même commande.'), { notCommitted: true });
    await pause(attente + Math.floor(Math.random() * attente));
    attente = Math.min(attente * 2, 400);
  }
}
async function rendreVerrou(db, jeton) {
  // Ne jamais abandonner la transaction : au premier essai Firebase peut passer une
  // valeur nulle (cache vide) ; il faut proposer une écriture pour qu'il compare
  // avec la vraie valeur. Le verrou d'une autre opération est réécrit tel quel.
  try { await db.ref(VERROU).transaction(cur => (cur == null || cur.jeton === jeton ? null : cur), undefined, false); } catch {}
}

// Écrit champ par champ les fiches existantes : moins de données envoyées, et une
// photo enregistrée en même temps sur la fiche n'est pas écrasée.
function affiner(updates, state) {
  const out = {};
  for (const [path, value] of Object.entries(updates)) {
    const avant = lireChemin(state, path);
    if (objet(value) && objet(avant)) {
      for (const k of new Set([...Object.keys(avant), ...Object.keys(value)]))
        if (!egal(avant[k], value[k])) out[path + '/' + k] = value[k] === undefined ? null : value[k];
    } else out[path] = value === undefined ? null : value;
  }
  return out;
}

// Chaque opération lit seulement ce qu'elle touche (planificateur + besoins),
// sous le verrou du village ; le solde complet n'est relu que si l'opération le
// fait baisser. Vente, stock, journal et empreinte sont écrits en une seule
// mise à jour multi-chemins (tout ou rien), qui libère aussi le verrou.
async function atomicOperation(db, action, body, user, role, planner, besoins) {
  await loadDomainValues();
  const id = body.operationId;
  if (typeof id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id)) throw fail(422, 'Identifiant unique de commande invalide.');
  const hash = fingerprint(action, body), now = Date.now();
  const jeton = crypto.randomUUID();
  const state = {};
  const poser = (path, v) => { if (v != null) applyUpdates(state, { [path]: v }); return v ?? null; };
  const lire = async path => {
    if (typeof path !== 'string' || !path.split('/').every(p => SEGMENT.test(p))) return null;
    const deja = lireChemin(state, path);
    if (deja !== undefined) return deja;
    return poser(path, (await db.ref(path).once('value')).val());
  };
  const lireJour = async (collection, debut, fin) => {
    const snap = await db.ref(collection).orderByChild('date_heure_ts').startAt(debut).endAt(fin).once('value');
    for (const [k, v] of Object.entries(snap.val() || {})) if (SEGMENT.test(k) && lireChemin(state, collection + '/' + k) === undefined) poser(collection + '/' + k, v);
  };
  const acquis = await prendreVerrou(db, jeton);
  let libere = false;
  try {
    const [prior, ancienne] = await Promise.all([lire('business_operations/' + id), lire('pharmacie_operations/' + id), besoins ? besoins(action, body, { lire, lireJour, now }) : null]);
    if (prior) {
      if (prior.uid !== user.uid || prior.action !== action || prior.fingerprint !== hash) throw fail(409, 'Cette commande correspond à une autre saisie. Vérifiez l’historique avant de recommencer.');
      return { ...prior.result, deja: true };
    }
    if (ancienne) throw fail(409, 'Ancienne commande sans empreinte : vérifier son résultat dans l’historique.');
    let index = 0;
    const context = { now, id, nextKey: () => crypto.createHash('sha256').update(id + ':' + index++).digest('hex').slice(0, 32) };
    let plan;
    try { plan = planner(structuredClone(state), action, body, user, role, context); }
    catch (e) { e.notCommitted = true; throw e; }
    if (plan.financial !== false) {
      let delta;
      try { delta = balance(applyUpdates(structuredClone(state), plan.updates)) - balance(state); }
      catch (e) { e.notCommitted = true; throw e; }
      if (delta < 0) {
        const [t, v, d] = await Promise.all(['ticket_dbase', 'vente_medicaments', 'db_depenses'].map(c => db.ref(c).once('value')));
        let avant;
        try { avant = balance({ ticket_dbase: t.val() || {}, vente_medicaments: v.val() || {}, db_depenses: d.val() || {} }); }
        catch (e) { e.notCommitted = true; throw e; }
        if (avant + delta < 0) throw Object.assign(fail(409, 'Solde insuffisant : opération refusée, aucune donnée modifiée.'), { notCommitted: true });
      }
    }
    const result = plan.result;
    const ecriture = affiner(plan.updates, state);
    applyUpdates({}, Object.fromEntries(Object.keys(ecriture).map(p => [p, 1]))); // refuse tout chemin dangereux
    ecriture['business_operations/' + id] = { uid: user.uid, action, fingerprint: hash, result, ts: now };
    ecriture[VERROU] = null;
    if (Date.now() - acquis > LIMITE_MS) throw Object.assign(fail(503, 'Opération trop lente, non enregistrée : réessayer la même commande.'), { notCommitted: true });
    await db.ref('/').update(ecriture);
    libere = true;
    return result;
  } finally {
    if (!libere) await rendreVerrou(db, jeton);
  }
}
module.exports = { atomicOperation, fingerprint, balance, applyUpdates, fail, VERROU };
