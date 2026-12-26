// Bandeau « Poste de santé — <village> » affiché dès le premier rendu de la page,
// sans attendre la connexion (évite que toute la page « saute » de 33 px quand
// village-client.js l'ajoutait après coup). Le nom vient du dernier village
// vérifié sur cet appareil ; village-client.js le confirme ou le corrige.
(function () {
  'use strict';
  var CLE = 'psVillageNom';
  var STYLE = 'body::before{content:var(--ps-village);display:block;position:relative;z-index:50;padding:7px 14px;'
    + 'background:#eef5fb;color:#15416c;border-bottom:1px solid #bdd5e9;font:600 12px/1.5 system-ui,sans-serif;text-align:center}';
  function appliquer(nom) {
    var racine = document.documentElement;
    if (!nom) { racine.style.removeProperty('--ps-village'); var st = document.getElementById('ps-village-style'); if (st) st.remove(); return; }
    racine.style.setProperty('--ps-village', JSON.stringify('Poste de santé — ' + String(nom).slice(0, 80)));
    if (!document.getElementById('ps-village-style')) {
      var s = document.createElement('style'); s.id = 'ps-village-style'; s.textContent = STYLE;
      (document.head || racine).appendChild(s);
    }
  }
  window.__psVillage = {
    afficher: function (nom) { try { localStorage.setItem(CLE, nom); } catch (e) {} appliquer(nom); },
    oublier: function () { try { localStorage.removeItem(CLE); } catch (e) {} appliquer(''); }
  };
  try { var nom = localStorage.getItem(CLE); if (nom) appliquer(nom); } catch (e) {}
})();
