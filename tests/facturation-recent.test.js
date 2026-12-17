const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const lire = f => fs.readFileSync(path.join(root, f), 'utf8');

test('La caisse ne charge que les tickets et ventes récents, l’historique complet à la demande', () => {
  const s = lire('facturation/script.js');
  assert.match(s, /query\(refBase, orderByChild\('date_heure_ts'\), startAt\(DEBUT_RECENT\)\)/);
  assert.doesNotMatch(s, /onValue\(ticketRef,|onValue\(medVenteRef,/);
  assert.match(s, /besoinHistoriqueComplet\(filter\)\) \{ chargerHistoriqueComplet\(\)/);
  const html = lire('facturation/facturation.html');
  assert.equal((html.match(/<option value="month" selected>/g) || []).length, 2);
  assert.doesNotMatch(html, /<option value="all" selected>/);
  const villages = JSON.parse(lire('database.rules.json')).rules.villages.$villageId;
  assert.equal(villages.ticket_dbase['.indexOn'], 'date_heure_ts');
  assert.equal(villages.vente_medicaments['.indexOn'], 'date_heure_ts');
});

test('Google Analytics n’est plus chargé', () => {
  const c = lire('firebase-config.js');
  assert.doesNotMatch(c, /firebase-analytics|getAnalytics\(|measurementId:/);
});
