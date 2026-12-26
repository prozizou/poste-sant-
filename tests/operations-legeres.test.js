'use strict';
// Le moteur léger (verrou court + lectures ciblées) doit produire exactement les
// mêmes données que l'ancien moteur (transaction sur tout le village).
const test = require('node:test');
const assert = require('node:assert/strict');
const memory = require('./helpers/memory-db.cjs');
const ancien = require('./helpers/ancien-atomic.cjs');
const { executeBusiness, planBusiness, TARIFS } = require('../api/_business.js');
const { execute, planPharmacy } = require('../api/pharmacie-operations.js')._testing;
const { VERROU } = require('../api/_atomic.js');

const admin = { uid: 'admin-001', email: 'admin@example.test' };
const caisse = { uid: 'caisse-001', email: 'caisse@example.test' };
const tresor = { uid: 'tresor-001', email: 'tresor@example.test' };
const NOW = Date.parse('2026-12-20T10:00:00.000Z');
let n = 0;
const op = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;

function village() {
  const hier = NOW - 86400000;
  return {
    ticket_dbase: {
      ticketAncien01: { prenom: 'A', nom: 'B', choix: Object.keys(TARIFS)[0], prix: 500, argent_remis: 500, date_heure_ts: hier, num_attente: 'N° 004' },
      ticketDuJour01: { prenom: 'C', nom: 'D', choix: Object.keys(TARIFS)[0], prix: 500, argent_remis: 1000, date_heure_ts: NOW - 3600000, num_attente: 'N° 007' },
    },
    vente_medicaments: {},
    db_depenses: { depenseAncienne: { montant: 1000, categorie: 'Divers', libelle: 'x', date_ts: hier } },
    db_pharmacie_stock: {
      'med-001': { nom: 'Paracétamol', prix_unitaire: 100, quantite: 50, date_peremption: '2099-01-01', image_url: 'https://res.cloudinary.com/x/p.png', image_hd: 'https://res.cloudinary.com/x/p-hd.png',
        lots: { lotA0001: { numero: 'A', date_peremption: '2099-01-01', qte_recue: 50 } } },
      'med-002': { nom: 'Amoxicilline', prix_unitaire: 1500, quantite: 10, date_peremption: '2099-06-01' },
      'med-003': { nom: 'Vide', prix_unitaire: 300, quantite: 0, date_peremption: '2099-06-01' },
    },
    corbeille: { vieux: { type: 'x' } },
    business_audit: { vieux: { action: 'x' } },
  };
}

// Même suite d'opérations, mêmes identifiants : seules les écritures diffèrent.
function scenario() {
  n = 0;
  const s = [];
  const add = (kind, action, user, role, body) => s.push({ kind, action, user, role, body: { operationId: op(), ...body } });
  add('b', 'ticket_creer', caisse, 'caissier', { prenom: 'Awa', nom: 'Diop', age: 30, choix: Object.keys(TARIFS)[0], argent_remis: 1000, date_heure_ts: NOW });
  add('b', 'ticket_creer', caisse, 'caissier', { prenom: 'Moussa', nom: 'Sarr', age: 8, choix: Object.keys(TARIFS)[1], argent_remis: 300, date_heure_ts: NOW });
  add('b', 'ticket_modifier', admin, 'admin', { key: 'ticketDuJour01', prenom: 'C', nom: 'D', age: 40, choix: Object.keys(TARIFS)[0], prix: 400, date_heure_ts: NOW - 3600000, motif: 'Remise' });
  add('p', 'encaisser', caisse, 'caissier', { patient_nom: 'Awa Diop', medicaments: [{ stock_key: 'med-001', qte: 3, prix: 100 }, { stock_key: 'med-002', qte: 1, prix: 1500 }], argent_remis: 2000, date_heure_ts: NOW });
  add('p', 'encaisser', caisse, 'caissier', { patient_nom: 'Fatou', medicaments: [{ stock_key: 'med-002', qte: 2, prix: 1500 }], argent_remis: 3000, date_heure_ts: NOW });
  add('p', 'encaisser', caisse, 'caissier', { patient_nom: 'Trop', medicaments: [{ stock_key: 'med-003', qte: 1, prix: 300 }], argent_remis: 300, date_heure_ts: NOW }); // rupture : refusée
  add('b', 'depense_creer', tresor, 'tresorier', { categorie: 'Matériel', libelle: 'Gants', montant: 2000, date_iso: '2026-12-20' });
  add('b', 'depense_creer', tresor, 'tresorier', { categorie: 'Matériel', libelle: 'Trop cher', montant: 999999, date_iso: '2026-12-20' }); // solde insuffisant
  add('b', 'stock_modifier', admin, 'admin', { key: 'med-001', champs: { prix_unitaire: 120, observations: 'Nouveau prix' } });
  add('p', 'reappro', admin, 'admin', { key: 'med-002', qte: 20, date_peremption: '2099-09-01', numero: 'B7', fournisseur: 'PNA', prix_achat: 900 });
  add('b', 'stock_creer', admin, 'admin', { produit: { nom: 'Ibuprofène', prix_unitaire: 250, quantite: 30, date_peremption: '2099-03-01', lot: 'I1', source: 'PNA' } });
  add('b', 'stock_ajuster', admin, 'admin', { key: 'med-001', expectedQuantity: 47, quantite: 45, motif: 'Inventaire' });
  add('b', 'stock_modifier_lot', admin, 'admin', { key: 'med-001', lotId: 'lotA0001', numero: 'A-bis', date_peremption: '2099-02-01', fournisseur: 'PNA' });
  add('b', 'stock_archiver', admin, 'admin', { key: 'med-003' });
  add('b', 'depense_modifier', admin, 'admin', { key: 'depenseAncienne', categorie: 'Divers', libelle: 'corrigé', montant: 800, date_iso: '2026-12-19' });
  add('b', 'ticket_annuler', caisse, 'caissier', { key: 'ticketAncien01', motif: 'Erreur' });
  add('b', 'ticket_restaurer', admin, 'admin', { key: 'ticketAncien01', motif: 'Retrouvé' });
  add('p', 'supprimer_ticket', admin, 'admin', { key: 'ticketAncien01', motif: 'Doublon' });
  return s;
}
// Opérations qui dépendent des ventes créées (clés calculées depuis l'opération).
function suite(venteKey) {
  const s = [];
  const add = (action, user, role, body) => s.push({ kind: 'p', action, user, role, body: { operationId: op(), ...body } });
  add('modifier', caisse, 'caissier', { key: venteKey, medicaments: [{ stock_key: 'med-001', qte: 3, prix: 100 }, { stock_key: 'med-002', qte: 2, prix: 1500 }], complement: 1500, motif: 'Oubli' });
  add('annuler', caisse, 'caissier', { key: venteKey, motif: 'Erreur' });
  add('restaurer', admin, 'admin', { key: venteKey, motif: 'Retrouvée' });
  add('supprimer', admin, 'admin', { key: venteKey, motif: 'Doublon test' });
  return s;
}

async function rejouer(moteur) {
  const realNow = Date.now; Date.now = () => NOW;
  try {
    const m = memory(village());
    const run = o => moteur(m.db, o);
    const issues = [];
    let venteKey;
    for (const o of scenario()) {
      try { const r = await run(o); issues.push(['ok', o.action]); if (o.action === 'encaisser' && !venteKey) venteKey = r.key; }
      catch (e) { issues.push([e.status, o.action, e.message]); }
    }
    for (const o of suite(venteKey)) {
      try { await run(o); issues.push(['ok', o.action]); } catch (e) { issues.push([e.status, o.action, e.message]); }
    }
    return { state: m.state(), issues, stats: m.stats };
  } finally { Date.now = realNow; }
}
const nouveauMoteur = (db, o) => o.kind === 'b' ? executeBusiness(db, o.action, o.body, o.user, o.role) : execute(db, o.action, o.body, o.user, o.role);
const ancienMoteur = (db, o) => ancien.atomicOperation(db, o.action, o.body, o.user, o.role, o.kind === 'b' ? planBusiness : planPharmacy);

test('Le moteur léger donne exactement les mêmes données que l’ancien moteur', async () => {
  const avant = await rejouer(ancienMoteur), apres = await rejouer(nouveauMoteur);
  assert.deepEqual(apres.issues, avant.issues);
  assert.equal(apres.issues.filter(i => i[0] === 'ok').length, 19);
  assert.deepEqual(apres.issues.filter(i => i[0] !== 'ok').map(i => i[1]), ['encaisser', 'depense_creer', 'restaurer']);
  assert.deepEqual(apres.state, avant.state);
  assert.equal(apres.state[VERROU], undefined);
});

test('Une vente ne lit que ses produits et n’envoie que ce qui change', async () => {
  const m = memory(village());
  await execute(m.db, 'encaisser', { operationId: op(), patient_nom: 'Awa', medicaments: [{ stock_key: 'med-001', qte: 2, prix: 100 }], argent_remis: 200, date_heure_ts: Date.now() }, caisse, 'caissier');
  assert.deepEqual(m.stats.reads.filter(p => !/^(business|pharmacie)_operations\//.test(p)), ['db_pharmacie_stock/med-001']);
  const ecrit = Object.keys(m.stats.updates[0]);
  assert.ok(ecrit.includes('db_pharmacie_stock/med-001/quantite'));
  assert.ok(!ecrit.some(p => /image|ticket_dbase|db_depenses|corbeille/.test(p)), ecrit.join());
  assert.ok(ecrit.includes(VERROU));
});

test('Une modification de fiche n’écrase pas une photo enregistrée en même temps', async () => {
  const m = memory(village());
  // Simule l'écriture concurrente de la photo juste avant la mise à jour.
  const db = { ref: p => {
    const r = m.db.ref(p);
    if (p !== '/') return r;
    return { ...r, update: async v => { await m.db.ref('db_pharmacie_stock/med-001').update({ image_url: 'https://res.cloudinary.com/x/nouvelle.png' }); return r.update(v); } };
  } };
  await executeBusiness(db, 'stock_modifier', { operationId: op(), key: 'med-001', champs: { observations: 'ok' } }, admin, 'admin');
  const fiche = m.state().db_pharmacie_stock['med-001'];
  assert.equal(fiche.image_url, 'https://res.cloudinary.com/x/nouvelle.png');
  assert.equal(fiche.observations, 'ok');
});

test('Un verrou abandonné expire et une opération en cours fait attendre la suivante', async () => {
  const m = memory({ ...village(), [VERROU]: { jeton: 'perdu', expire: Date.now() - 1, ts: Date.now() - 30000 } });
  await execute(m.db, 'encaisser', { operationId: op(), patient_nom: 'A', medicaments: [{ stock_key: 'med-002', qte: 1, prix: 1500 }], argent_remis: 1500, date_heure_ts: Date.now() }, caisse, 'caissier');
  assert.equal(m.state().db_pharmacie_stock['med-002'].quantite, 9);
  assert.equal(m.state()[VERROU], undefined);

  await m.db.ref(VERROU).transaction(() => ({ jeton: 'autre', expire: Date.now() + 20000, ts: Date.now() }));
  setTimeout(() => m.db.ref('/').update({ [VERROU]: null }), 150);
  const debut = Date.now();
  await execute(m.db, 'encaisser', { operationId: op(), patient_nom: 'B', medicaments: [{ stock_key: 'med-002', qte: 1, prix: 1500 }], argent_remis: 1500, date_heure_ts: Date.now() }, caisse, 'caissier');
  assert.ok(Date.now() - debut >= 140);
  assert.equal(m.state().db_pharmacie_stock['med-002'].quantite, 8);
});

test('Dix ventes simultanées restent justes et le verrou est toujours rendu', async () => {
  const m = memory(village(), { evictAfterOnce: true });
  const ventes = Array.from({ length: 12 }, () => execute(m.db, 'encaisser', { operationId: op(), patient_nom: 'P', medicaments: [{ stock_key: 'med-002', qte: 1, prix: 1500 }], argent_remis: 1500, date_heure_ts: Date.now() }, caisse, 'caissier'));
  const r = await Promise.allSettled(ventes);
  assert.equal(r.filter(x => x.status === 'fulfilled').length, 10);
  assert.ok(r.filter(x => x.status === 'rejected').every(x => x.reason.status === 409 && x.reason.notCommitted));
  assert.equal(m.state().db_pharmacie_stock['med-002'].quantite, 0);
  assert.equal(Object.keys(m.state().vente_medicaments).length, 10);
  assert.equal(m.state()[VERROU], undefined);
});

test('Une recette n’exige pas de relire toute la caisse ; une dépense la relit', async () => {
  const m = memory(village());
  await executeBusiness(m.db, 'ticket_creer', { operationId: op(), prenom: 'A', nom: 'B', age: 3, choix: Object.keys(TARIFS)[1], argent_remis: 300, date_heure_ts: Date.now() }, caisse, 'caissier');
  assert.ok(!m.stats.reads.some(p => ['ticket_dbase', 'vente_medicaments', 'db_depenses'].includes(p)), m.stats.reads.join());
  m.stats.reads.length = 0;
  await executeBusiness(m.db, 'depense_creer', { operationId: op(), categorie: 'Divers', libelle: 'Savon', montant: 100, date_iso: new Date().toISOString().slice(0, 10) }, tresor, 'tresorier');
  assert.ok(['ticket_dbase', 'vente_medicaments', 'db_depenses'].every(c => m.stats.reads.includes(c)));
});

test('Le numéro d’attente suit les tickets déjà saisis le même jour', async () => {
  const realNow = Date.now; Date.now = () => NOW;
  try {
    const m = memory(village());
    const r = await executeBusiness(m.db, 'ticket_creer', { operationId: op(), prenom: 'A', nom: 'B', age: 3, choix: Object.keys(TARIFS)[1], argent_remis: 300, date_heure_ts: NOW }, caisse, 'caissier');
    assert.equal(r.ticket.num_attente, 'N° 008'); // N° 007 aujourd'hui ; le N° 004 d'hier ne compte pas
  } finally { Date.now = realNow; }
});

test('Une référence invalide n’est jamais lue et la commande est refusée', async () => {
  const m = memory(village());
  await assert.rejects(execute(m.db, 'encaisser', { operationId: op(), patient_nom: 'A', medicaments: [{ stock_key: '../../db_users', qte: 1, prix: 1 }], argent_remis: 1, date_heure_ts: Date.now() }, caisse, 'caissier'), e => e.status === 422);
  await assert.rejects(executeBusiness(m.db, 'ticket_modifier', { operationId: op(), key: 'a/../b' }, admin, 'admin'), e => e.status === 422);
  assert.ok(m.stats.reads.every(p => /^(business_operations|pharmacie_operations)\//.test(p)), m.stats.reads.join());
  assert.equal(m.state()[VERROU], undefined);
  assert.equal(m.stats.updates.length, 0);
});
