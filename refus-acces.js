// Message affiché à un compte dont l'accès est refusé, d'après
// /api/access-management?scope=statut. Le serveur ne transmet les
// informations de paiement qu'à l'administrateur du poste ; les autres
// membres de l'équipe reçoivent « indisponible ».
const MOIS = m => { try { return new Date(m + '-01T12:00:00Z').toLocaleDateString('fr-FR', { month: 'long', year: 'numeric', timeZone: 'UTC' }); } catch (e) { return ''; } };
const WAVE = /^https:\/\/pay\.wave\.com\//;

export function messageRefus(d) {
  if (!d || typeof d !== 'object') return null;
  const village = String(d.village || '');
  if (d.statut === 'indisponible') return {
    msg: 'Accès momentanément indisponible.',
    sub: "Une erreur technique empêche l'accès au poste. Réessayez plus tard ou contactez l'administrateur de votre poste."
  };
  if ((d.statut === 'village_suspendu' || d.statut === 'village_expire') && d.abonnement) return {
    msg: 'Accès coupé : abonnement du poste « ' + village + ' » non payé.',
    sub: "L'équipe ne peut plus se connecter tant que le paiement n'est pas confirmé.",
    paiement: {
      village,
      montant: Number(d.montant) || 0,
      mois: MOIS(String(d.mois || '')),
      wave_url: WAVE.test(String(d.wave_url || '')) ? String(d.wave_url) : ''
    }
  };
  if (d.statut === 'village_suspendu') return { msg: 'Accès suspendu : le village « ' + village + ' » est bloqué.', sub: d.motif ? 'Motif : ' + d.motif : 'Contactez le super administrateur.' };
  if (d.statut === 'village_expire') return { msg: 'Accès expiré : la période d’accès du village « ' + village + ' » est terminée.', sub: 'Contactez le super administrateur.' };
  if (d.statut === 'compte_suspendu') return { msg: 'Votre compte est suspendu.', sub: "Contactez l'administrateur de votre poste." };
  return null;
}
