// Isolation multi-villages : le contexte vient UNIQUEMENT du compte Firebase.
// Aucune requête métier n'est autorisée tant que l'affectation n'a pas été vérifiée.
import { auth, db } from './firebase-config.js';
import { messageRefus } from './refus-acces.js';
import { ref, get, onValue } from 'https://www.gstatic.com/firebasejs/10.8.1/firebase-database.js';
import { onAuthStateChanged, signOut } from 'https://www.gstatic.com/firebasejs/10.8.1/firebase-auth.js';

const ROLES = new Set(['superadmin','admin', 'caissier', 'tresorier', 'icp']);
const ID_OK = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
let contexte = null;
let pending = null;

function userConnecte() {
  return new Promise(resolve => {
    const stop = onAuthStateChanged(auth, user => { stop(); resolve(user); }, () => { stop(); resolve(null); });
  });
}

export async function villagePourUtilisateur(user) {
  if (!user || auth.currentUser?.uid !== user.uid) return null;
  const t0 = performance.now();
  const snap = await get(ref(db, `db_users/${user.uid}`));
  // Supervision : latence de la 1re lecture Firebase sur cet appareil.
  window.__psMon?.metric('fb', performance.now() - t0);
  const fiche = snap.val();
  if (fiche?.active === false) return null;
  if (fiche?.role === 'superadmin') {
    if ((user.email||'').toLowerCase() !== 'prozizou298@gmail.com') return null;
    const ownerSnap = await get(ref(db, `superadmins/${user.uid}`));
    const owner = ownerSnap.val();
    if (owner?.active !== true || owner.email !== 'prozizou298@gmail.com' || auth.currentUser?.uid !== user.uid) return null;
    contexte = { id:null, nom:'Tous les villages', role:'superadmin', uid:user.uid };
    sessionStorage.setItem('userRole','superadmin');
    sessionStorage.removeItem('villageId');
    sessionStorage.removeItem('villageNom');
    return contexte;
  }
  const id = fiche?.village_id;
  if (!fiche || !ROLES.has(fiche.role) || typeof id !== 'string' || !ID_OK.test(id)) return null;
  const metaSnap = await get(ref(db, `villages_registry/${id}`));
  const meta = metaSnap.val();
  if (meta?.active !== true || typeof meta.nom !== 'string' || !meta.nom.trim()) return null;
  // Accès expiré : le village existe et reste actif, mais sa période d'accès est terminée.
  if (Number(meta.expires_ts) > 0 && Number(meta.expires_ts) < Date.now()) return null;
  // Une réponse périmée d'un autre compte ne doit pas installer son contexte.
  if (auth.currentUser?.uid !== user.uid) return null;
  contexte = { id, nom: meta.nom.trim().slice(0,100), role: fiche.role, uid: user.uid };
  sessionStorage.setItem('villageId', id);
  sessionStorage.setItem('villageNom', contexte.nom);
  sessionStorage.setItem('userRole', fiche.role);
  planifierExpiration(Number(meta.expires_ts) || 0);
  return contexte;
}

// Session déjà ouverte au moment où l'accès expire : on recoupe l'accès (dans la limite d'un délai sûr).
let timerExpiration = null;
function planifierExpiration(ts) {
  if (timerExpiration) { clearTimeout(timerExpiration); timerExpiration = null; }
  if (typeof window === 'undefined' || !(ts > 0)) return;
  const delai = ts - Date.now();
  if (delai <= 0 || delai > 86400000) return; // au-delà de 24 h : un rechargement rebloquera de toute façon
  timerExpiration = setTimeout(() => {
    contexte = null;
    if (location.pathname !== '/' && !location.pathname.endsWith('/index.html')) location.replace('/index.html');
  }, delai + 1000);
}

export function villageActuel() {
  if (contexte && auth.currentUser?.uid === contexte.uid) return contexte;
  return null;
}

export async function chargerVillage() {
  if (villageActuel()) { afficherVillage(); return contexte; }
  if (pending) return pending;
  pending = (async () => {
    const user = await userConnecte();
    const ctx = user && await villagePourUtilisateur(user);
    if (!ctx) {
      contexte = null;
      sessionStorage.removeItem('villageId');
      sessionStorage.removeItem('villageNom');
      if (!location.pathname.endsWith('/index.html') && location.pathname !== '/') {
        location.replace(new URL('/index.html', location.origin));
      }
      // Arrête le module de la page. Quand la page part vers la connexion
      // (session expirée, jeton refusé), ce n'est pas une panne : la
      // supervision ne la compte pas comme erreur (export du 01/01/2027).
      const e = new Error('Affectation à un village absente ou inaccessible : contacter l’administrateur.');
      e.psRedirection = true;
      throw e;
    }
    afficherVillage();
    return ctx;
  })();
  try { return await pending; } finally { pending = null; }
}

// Ne jamais prendre un village fourni par une URL, un formulaire ou le localStorage.
export function villageRef(database, chemin) {
  const ctx = villageActuel();
  if (!ctx?.id) throw new Error('Sélection de village interdite depuis ce module : accès réservé aux agents locaux.');
  const path = String(chemin || '').replace(/^\/+|\/+$/g, '');
  if (!path || path.startsWith('villages/') || path.includes('..') || path.includes('//')) {
    throw new Error('Chemin Firebase non autorisé.');
  }
  return ref(database, `villages/${ctx.id}/${path}`);
}

function afficherVillage() {
  if (typeof document === 'undefined' || !villageActuel()) return;
  const render = () => {
    // Bandeau sans décalage de la page : village-bandeau.js (chargé dans <head>)
    // l'affiche déjà au premier rendu ; ici on confirme ou on corrige le nom.
    if (window.__psVillage) { window.__psVillage.afficher(contexte.nom); }
    else if (!document.getElementById('village-identite')) {
      const node = document.createElement('div');
      node.id = 'village-identite';
      node.setAttribute('role', 'status');
      node.style.cssText = 'position:relative;z-index:50;padding:7px 14px;background:#eef5fb;color:#15416c;border-bottom:1px solid #bdd5e9;font:600 12px/1.5 system-ui;text-align:center';
      node.textContent = `Poste de santé — ${contexte.nom}`;
      document.body.prepend(node);
    }
    document.title = document.title.replace(/Poste de Santé de Diandioly/gi, `Poste de santé de ${contexte.nom}`);
  };
  if (document.body) render(); else document.addEventListener('DOMContentLoaded', render, { once:true });
}

// ── Supervision des performances (perf-monitor.js) ─────────────────────
// Jeton pour l'envoi des mesures, temps de connexion temps réel à Firebase
// et nombre de coupures pendant la visite de la page.
let jetonTimer = null;
let connexionSuivie = false;
function surveillerPerformances(u) {
  if (typeof window === 'undefined' || !window.__psMon) return;
  const donner = () => u.getIdToken().then(t => { if (auth.currentUser?.uid === u.uid) window.__psMon.token(t, u.uid); }).catch(() => {});
  donner();
  if (jetonTimer) clearInterval(jetonTimer);
  jetonTimer = setInterval(donner, 40 * 60 * 1000);
  if (connexionSuivie) return;
  connexionSuivie = true;
  let dejaConnecte = false;
  // Page de connexion : l'attente commence à la connexion du compte, pas à
  // l'ouverture de la page (sinon le temps de saisie du code est compté).
  const pageConnexion = location.pathname === '/' || location.pathname.endsWith('/index.html');
  const debut = pageConnexion ? performance.now() : 0;
  onValue(ref(db, '.info/connected'), s => {
    if (s.val() === true) { if (!dejaConnecte) window.__psMon.metric('fbc', Math.round(performance.now() - debut)); dejaConnecte = true; }
    else if (dejaConnecte) window.__psMon.increment('fbd');
  }, () => {});
}

// Déconnexion de secours : chaque page définit window.deconnexion à la fin de
// son module, après le chargement Firebase (plusieurs secondes en 3G). Un appui
// sur « Déconnexion » avant ce moment levait « deconnexion is not defined ».
if (typeof window !== 'undefined' && typeof window.deconnexion !== 'function') {
  window.deconnexion = () => {
    if (!confirm('Êtes-vous sûr(e) de vouloir vous déconnecter ?')) return;
    sessionStorage.clear();
    localStorage.removeItem('savedRole'); localStorage.removeItem('savedEmail');
    signOut(auth).finally(() => { location.href = '/index.html'; });
  };
}

let arreterSurveillance = null;
let arreterVillage = null;
let arreterMeta = null;
onAuthStateChanged(auth, u => {
  if (arreterSurveillance) { arreterSurveillance(); arreterSurveillance = null; }
  if (arreterVillage) { arreterVillage(); arreterVillage = null; }
  if (arreterMeta) { arreterMeta(); arreterMeta = null; }
  if (u) {
    surveillerPerformances(u);
    arreterSurveillance = onValue(ref(db, `db_users/${u.uid}`), snapshot => {
      const data = snapshot.val();
      if (data?.active === false) {
        contexte = null;
        sessionStorage.removeItem('userRole');
        signOut(auth).then(() => { if(location.pathname!=='/' && !location.pathname.endsWith('/index.html')) location.replace('/index.html'); });
      } else if (contexte && (contexte.role !== data?.role || (contexte.role !== 'superadmin' && contexte.id !== data?.village_id))) {
        contexte = null;
        if(location.pathname!=='/' && !location.pathname.endsWith('/index.html')) location.replace('/index.html');
      }
    }, () => { contexte = null; });
    // Village suspendu pendant la session : l'accès est coupé, l'équipe est déconnectée avec le motif.
    arreterVillage = onValue(ref(db, `db_users/${u.uid}/village_id`), async vs => {
      const id = vs.val();
      if (!id) return;
      if (arreterMeta) { arreterMeta(); arreterMeta = null; }
      let coupure = false;
      const couper = async () => {
        if (coupure) return; coupure = true;
        if (arreterMeta) { const f = arreterMeta; arreterMeta = null; f(); }
        contexte = null;
        try {
          const r = await fetch('/api/access-management?scope=statut', { headers: { Authorization: 'Bearer ' + await u.getIdToken() }, cache: 'no-store' });
          const refus = messageRefus(await r.json());
          if (refus) sessionStorage.setItem('refusAcces', JSON.stringify(refus));
        } catch (e) {}
        const msg = sessionStorage.getItem('refusAcces');
        localStorage.removeItem('savedRole'); sessionStorage.clear();
        if (msg) sessionStorage.setItem('refusAcces', msg);
        signOut(auth).finally(() => { if (location.pathname !== '/' && !location.pathname.endsWith('/index.html')) location.replace('/index.html'); });
      };
      // Village suspendu (active) OU échéance ramenée dans le passé (« Non payé »
      // cliqué par le super administrateur) : coupure immédiate de la session.
      const arretActif = onValue(ref(db, `villages_registry/${id}/active`), () => {}, couper);
      const arretEcheance = onValue(ref(db, `villages_registry/${id}/expires_ts`), es => {
        const ts = Number(es.val()) || 0;
        if (ts > 0 && ts < Date.now()) couper(); else planifierExpiration(ts);
      }, couper);
      arreterMeta = () => { arretActif(); arretEcheance(); };
    }, () => {});
  }

  if (!u) { if (jetonTimer) { clearInterval(jetonTimer); jetonTimer = null; } window.__psMon?.token(''); try { localStorage.removeItem('psVillageNom'); } catch (e) {} window.__psVillage?.oublier(); }
  if (!u || (contexte && contexte.uid !== u.uid)) {
    contexte = null;
    sessionStorage.removeItem('villageId');
    sessionStorage.removeItem('villageNom');
  }
});
