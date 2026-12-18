'use strict';
// Administrative management is exclusively server-side. Client never writes db_users.
const crypto=require('node:crypto');
const {readJsonBody,privateResponse}=require('./_http.js');
const { identity, mayManage, STAFF, SLUG, EMAIL, forbidden } = require('./_access.js');
const DB_URL=process.env.FIREBASE_DATABASE_URL || 'https://poste-sante-280b2-default-rtdb.firebaseio.com';
const fail=(status,msg)=>Object.assign(new Error(msg),{status});
function firebase(){
 const {initializeApp,cert,getApps,getApp}=require('firebase-admin/app');
 const {getAuth}=require('firebase-admin/auth');
 const {getDatabase}=require('firebase-admin/database');
 if(!getApps().length){
  if(!process.env.FIREBASE_SERVICE_ACCOUNT) throw fail(503,'Configurer FIREBASE_SERVICE_ACCOUNT sur le serveur.');
  const creds=JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  if(creds.project_id!=='poste-sante-280b2') throw fail(503,'Projet Firebase incorrect.');
  initializeApp({credential:cert(creds),databaseURL:DB_URL});
 }
 return {db:getDatabase(getApp()),auth:getAuth(getApp())};
}
const val=(s,max)=>String(s||'').trim().slice(0,max);
// Durées d'accès proposées au super administrateur, en mois.
const DUREES=Object.freeze({'1m':1,'3m':3,'6m':6,'1a':12});
// Ajout de mois en gardant une date valide (fin de mois ramenée au dernier jour réel).
function ajouterMois(ts,mois){
 const d=new Date(ts),jour=d.getDate();
 d.setDate(1); d.setMonth(d.getMonth()+mois);
 const dernier=new Date(d.getFullYear(),d.getMonth()+1,0).getDate();
 d.setDate(Math.min(jour,dernier));
 return d.getTime();
}
// ── Abonnement mensuel de l'application (paiement Wave) ──────────────────
// Le statut n'est « payé » que lorsque le super administrateur le valide (paye:true).
// Coupure AUTOMATIQUE : l'échéance d'accès (expires_ts, déjà appliquée par les règles RTDB,
// l'API et le client) est fixée au 19 à 0 h. Un mois M validé payé ouvre l'accès jusqu'au
// 18 du mois M+1 inclus ; sans paiement, l'accès tombe tout seul après le 18.
// « Non payé » cliqué par le super administrateur coupe l'accès tout de suite.
// Heure du Sénégal = UTC : les dates sont calculées en UTC.
const ABONNEMENT=Object.freeze({
 montant:22220,
 jour_debut:10,
 jour_limite:18,
 wave_url:'https://pay.wave.com/m/M_sn_6W-tuxFYYkZa/c/sn/?amount=22220'
});
const MOIS=/^\d{4}-(0[1-9]|1[0-2])$/;
const moisCourant=(ts=Date.now())=>new Date(ts).toISOString().slice(0,7);
const apresLimite=(ts=Date.now())=>new Date(ts).getUTCDate()>ABONNEMENT.jour_limite;
// La carte d'abonnement n'est affichée à l'administrateur qu'entre le 10 et le 18 du mois.
const carteVisible=(ts=Date.now())=>{const j=new Date(ts).getUTCDate();return j>=ABONNEMENT.jour_debut&&j<=ABONNEMENT.jour_limite;};
const nomMois=m=>new Date(m+'-01T12:00:00Z').toLocaleDateString('fr-FR',{month:'long',year:'numeric',timeZone:'UTC'});
function etatAbonnement(meta,mois=moisCourant()){
 const a=meta?.abonnements?.[mois]||{};
 return {mois,paye:a.paye===true?true:(a.paye===false?false:null),
  valide_ts:Number(a.valide_ts)||null};
}
// 19 du mois (mois + decalage) à 0 h UTC : fin de l'accès le 18 inclus.
function echeance(mois,decalage){
 const [y,m]=mois.split('-').map(Number);
 return Date.UTC(y,m-1+decalage,ABONNEMENT.jour_limite+1);
}
// Échéance d'un village sans paiement validé : le 19 du mois en cours, ou du mois suivant
// s'il est déjà passé (nouveau village créé après le 18).
const echeanceInitiale=(ts=Date.now())=>echeance(moisCourant(ts),apresLimite(ts)?1:0);
async function revoquerVillage(db,auth,villageId){
 const users=(await db.ref('db_users').once('value')).val()||{};
 await Promise.allSettled(Object.entries(users).filter(([,u])=>u?.village_id===villageId).map(([uid])=>auth.revokeRefreshTokens(uid)));
}
async function validerAbonnement(db,auth,actor,b){
 if(!actor.global||!SLUG.test(b.villageId||'')) throw forbidden();
 const mois=val(b.mois,7)||moisCourant();
 if(!MOIS.test(mois)) throw fail(422,'Mois invalide (AAAA-MM).');
 if(typeof b.paye!=='boolean') throw fail(422,'Indiquer paye : true (payé) ou false (non payé).');
 const courant=mois===moisCourant();
 let reactive=false,coupe=false,expires_ts=null;
 const result=await transactionExistant(db.ref('villages_registry/'+b.villageId),cur=>{
  reactive=false;coupe=false;
  const prev=cur.abonnements?.[mois]||{};
  const avant=Number(cur.expires_ts)||0;
  let next={...cur,abonnements:{...(cur.abonnements||{}),[mois]:{...prev,paye:b.paye,valide_by:actor.uid,valide_ts:Date.now()}},
   updated_by:actor.uid,updated_ts:Date.now()};
  if(b.paye){
   // Payé : accès jusqu'au 18 du mois suivant (sans jamais raccourcir une échéance plus lointaine).
   next.expires_ts=Math.max(avant,echeance(mois,1));
   reactive=avant>0&&avant<=Date.now();
   // Ancienne suspension manuelle pour impayé : levée avec le paiement.
   if(cur.active!==true&&cur.suspension?.type==='abonnement'){next.active=true;delete next.suspension;reactive=true;}
  } else if(courant){
   // Non payé confirmé par le super administrateur : accès coupé IMMÉDIATEMENT,
   // quelle que soit la date (« Oui, payé » le rétablit).
   const maintenant=Date.now();
   const dejaCoupe=avant>0&&avant<=maintenant;
   next.expires_ts=dejaCoupe?avant:maintenant-1;
   coupe=!dejaCoupe;
  }
  expires_ts=next.expires_ts??null;
  return next;
 });
 if(!result.committed) throw fail(404,'Village introuvable.');
 if(coupe) await revoquerVillage(db,auth,b.villageId);
 return {villageId:b.villageId,mois,paye:b.paye,expires_ts,reactive,suspendu:coupe};
}
// Transaction sur un nœud qui doit exister. Le SDK appelle d'abord la fonction avec
// la valeur en cache local, souvent null sur un serveur sans état : abandonner à ce
// moment-là donnait « Village introuvable » à tort. On garde un écouteur actif pour
// remplir le cache, et un null renvoie null (aucune écriture) afin que Firebase
// relance la fonction avec la vraie valeur du serveur.
async function transactionExistant(ref,fn){
 const garder=()=>{};
 if(typeof ref.on==='function') ref.on('value',garder);
 try{
  if(typeof ref.once==='function') await ref.once('value');
  let trouve=false;
  const r=await ref.transaction(cur=>{
   if(cur===null||cur===undefined){trouve=false;return null;}
   trouve=true;return fn(cur);
  },undefined,false);
  return {committed:r.committed&&trouve};
 }finally{ if(typeof ref.off==='function') ref.off('value',garder); }
}
async function authActor(req,db,auth){
 const token=(req.headers.authorization||'').match(/^Bearer (\S+)$/i)?.[1];
 if(!token) throw fail(401,'Jeton de connexion obligatoire.');
 const user=await auth.verifyIdToken(token,true);
 if(user.firebase?.sign_in_provider==='anonymous') throw forbidden();
 return identity(db,user);
}
async function userDTO(auth,uid,profile){
 let email=profile?.email || '';
 if(!email){try {email=(await auth.getUser(uid)).email||'';} catch{}}
 return {uid,email,role:profile.role,active:profile.active!==false};
}
async function listing(db,auth,actor,scope){
 if(actor.global){
  if(scope!=='overview') throw forbidden();
  const registry=(await db.ref('villages_registry').once('value')).val()||{};
  const users=(await db.ref('db_users').once('value')).val()||{};
  const villages=await Promise.all(Object.entries(registry).map(async([id,meta])=>({
   id,nom:String(meta?.nom||id),active:meta?.active===true,motif:meta?.active===true?'':String(meta?.suspension?.motif||''),
   expires_ts:Number(meta?.expires_ts)||null,duree:String(meta?.duree||''),
   suspension_type:meta?.active===true?'':String(meta?.suspension?.type||''),abonnement:etatAbonnement(meta),
   admins:await Promise.all(Object.entries(users).filter(([,u])=>u?.village_id===id && u.role==='admin').map(([uid,u])=>userDTO(auth,uid,u)))
  })));
  const demandes=(await db.ref('admin_requests').once('value')).val()||{};
  const requests=Object.entries(demandes).map(([id,r])=>({
   id,prenom:String(r?.prenom||''),nom:String(r?.nom||''),village:String(r?.village||''),
   whatsapp:String(r?.whatsapp||''),ts:Number(r?.ts)||0,status:String(r?.status||'nouveau')
  })).sort((a,b)=>b.ts-a.ts);
  return {villages: villages.sort((a,b)=>a.nom.localeCompare(b.nom)),requests,scope:'overview',
   abonnement:{...ABONNEMENT,mois:moisCourant(),apres_limite:apresLimite()}};
 }
 if(actor.role==='admin'&&scope==='abonnement'){
  const meta=(await db.ref('villages_registry/'+actor.villageId).once('value')).val();
  return {scope,...ABONNEMENT,apres_limite:apresLimite(),visible:carteVisible(),abonnement:etatAbonnement(meta)};
 }
 if(actor.role!=='admin'||scope!=='team') throw forbidden();
 const users=(await db.ref('db_users').once('value')).val()||{};
 const members=await Promise.all(Object.entries(users).filter(([,u])=>u?.village_id===actor.villageId && STAFF.includes(u.role)).map(([uid,u])=>userDTO(auth,uid,u)));
 return {scope:'team',villageId:actor.villageId,members:members.sort((a,b)=>a.email.localeCompare(b.email))};
}
async function assignAccount(db,auth,actor,{email,role,villageId}){
 if(!EMAIL.test(email)||email.length>254) throw fail(422,'Adresse e-mail invalide.');
 mayManage(actor,role,villageId);
 const village=(await db.ref('villages_registry/'+villageId).once('value')).val();
 if(village?.active!==true) throw fail(409,'Village absent ou désactivé.');
 let account,created=false;
 try {account=await auth.getUserByEmail(email);}catch(e){
  if(e.code!=='auth/user-not-found') throw e;
  // No default password; user must set their own via password-reset mail.
  account=await auth.createUser({email,password:crypto.randomBytes(48).toString('base64url'),emailVerified:false,disabled:false});created=true;
 }
 if(account.email?.toLowerCase()!==email) throw fail(409,'Compte e-mail incohérent.');
 if(account.uid===actor.uid) throw forbidden('Impossible de modifier ses propres droits.');
 const owner=(await db.ref('superadmins/'+account.uid).once('value')).val();
 if(owner?.active || email==='prozizou298@gmail.com') throw forbidden('Le super administrateur ne peut être réaffecté.');
 const accountRef=db.ref('db_users/'+account.uid);
 let conflicts='';
 const result=await accountRef.transaction(current=>{
  if(current?.role==='superadmin'||(current?.village_id && current.village_id!==villageId)){
   conflicts='Ce compte appartient à un autre village ou possède des droits globaux.';return;
  }
  if(!actor.global && current?.role==='admin'){
   conflicts='L’administrateur local ne peut pas modifier un administrateur.';return;
  }
  return { ...(current||{}),email,village_id:villageId,role,active:true,assigned_by:actor.uid,updated_ts:Date.now() };
 },undefined,false);
 if(!result.committed) throw fail(409,conflicts||'Conflit de mise à jour : vérifier les droits.');
 if(account.disabled) await auth.updateUser(account.uid,{disabled:false});
 return {uid:account.uid,email,role,villageId,created,needsPasswordSetup:created};
}
async function changeStaff(db,actor,{uid,role,mode}){
 if(actor.global||actor.role!=='admin') throw forbidden();
 if(typeof uid!=='string'||uid.length<1||uid.length>128||/[.#$\[\]\/\u0000-\u001f\u007f]/.test(uid)||actor.uid===uid) throw forbidden();
 if(!['role','revoke','reactivate'].includes(mode)) throw fail(422,'Action invalide.');
 if(mode==='role'&&!STAFF.includes(role)) throw forbidden('Rôle interdit.');
 const accountRef=db.ref('db_users/'+uid);
 const result=await transactionExistant(accountRef,cur=>{
  // Recheck authorization on EVERY transaction retry: another administrator
  // may have promoted or reassigned the account since the first read.
  if(cur.village_id!==actor.villageId || !STAFF.includes(cur.role)) return;
  return {...cur,...(mode==='role'?{role}:{active:mode==='reactivate'}),updated_ts:Date.now(),updated_by:actor.uid};
 });
 if(!result.committed) throw fail(403,'Utilisateur extérieur à votre équipe ou rôle protégé.');
 return {uid,role:mode==='role'?role:undefined,active:mode==='role'?undefined:mode==='reactivate'};
}
async function changeVillage(db,auth,actor,{villageId,action,motif}){
 if(!actor.global || !SLUG.test(villageId||'')) throw forbidden();
 const v=db.ref('villages_registry/'+villageId);
 if(action==='createVillage') throw fail(422,'Utiliser une création avec nom.');
 if(!['activateVillage','deactivateVillage'].includes(action)) throw fail(422,'Action invalide.');
 const raison=val(motif,300);
 if(action==='deactivateVillage' && raison.length<3) throw fail(422,'Indiquer le motif de la suspension (3 caractères minimum).');
 const activer=action==='activateVillage';
 const result=await transactionExistant(v,current=>{
  const next={...current,active:activer,updated_by:actor.uid,updated_ts:Date.now()};
  if(activer) delete next.suspension; else next.suspension={motif:raison,ts:Date.now(),by:actor.uid};
  return next;
 });
 if(!result.committed) throw fail(404,'Village introuvable.');
 if(!activer){
  // Toute l'équipe est déconnectée : les jetons existants sont révoqués, et les règles
  // RTDB + les API refusent déjà tout accès tant que le village est suspendu.
  const users=(await db.ref('db_users').once('value')).val()||{};
  await Promise.allSettled(Object.entries(users).filter(([,u])=>u?.village_id===villageId).map(([uid])=>auth.revokeRefreshTokens(uid)));
 }
 return {villageId,active:activer};
}
async function perform(db,auth,actor,b){
 const action=String(b.action||'');
 if(action==='createVillage'){
  if(!actor.global) throw forbidden();
  const id=val(b.villageId,42),nom=val(b.nom,100),duree='abonnement';
  if(!SLUG.test(id)||nom.length<2) throw fail(422,'Nom ou identifiant de village invalide.');
  if((await db.ref('villages/'+id).once('value')).exists()) throw fail(409,'Village possédant déjà des données : création refusée.');
  const now=Date.now(),expires_ts=echeanceInitiale(now);
  const result=await db.ref('villages_registry/'+id).transaction(cur=>cur===null?{nom,active:true,created_by:actor.uid,created_ts:now,duree,expires_ts}:undefined,undefined,false);
  if(!result.committed) throw fail(409,'Village existant.');
  return {villageId:id,nom,expires_ts};
 }
 if(action==='renewVillage'){
  if(!actor.global||!SLUG.test(b.villageId||'')) throw forbidden();
  const v=db.ref('villages_registry/'+b.villageId);
  let expires_ts,duree;
  if(b.date){
   // Date précise choisie par le super administrateur (fin de la journée indiquée).
   const date=String(b.date);
   const t=Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(date)?date+'T23:59:59.999Z':'');
   if(!Number.isFinite(t)||new Date(t).toISOString().slice(0,10)!==date) throw fail(422,'Date d’expiration invalide.');
   if(t<=Date.now()) throw fail(422,'La date d’expiration doit être dans le futur.');
   if(t>Date.now()+10*365*86400000) throw fail(422,'Date d’expiration trop lointaine (10 ans maximum).');
   expires_ts=t;duree='perso';
  } else {
   const d=val(b.duree,4);
   if(!DUREES[d]) throw fail(422,'Durée d’accès invalide.');
   duree=d;
  }
  const result=await transactionExistant(v,current=>{
   // Recompute from the latest expiry on retries, preserving a concurrent
   // suspension and accumulating simultaneous extensions.
   if(duree!=='perso') expires_ts=ajouterMois(Math.max(Date.now(),Number(current.expires_ts)||0),DUREES[duree]);
   return {...current,duree,expires_ts,updated_by:actor.uid,updated_ts:Date.now()};
  });
  if(!result.committed) throw fail(404,'Village introuvable.');
  return {villageId:b.villageId,expires_ts};
 }
 if(action==='resolveAdminRequest'){
  if(!actor.global) throw forbidden();
  const id=val(b.id,64);
  if(!/^[\w-]{1,64}$/.test(id)) throw fail(422,'Demande invalide.');
  await db.ref('admin_requests/'+id).remove();
  return {id,resolved:true};
 }
 if(action==='markAdminRequest'){
  if(!actor.global) throw forbidden();
  const id=val(b.id,64),statut=val(b.status,12);
  if(!/^[\w-]{1,64}$/.test(id)) throw fail(422,'Demande invalide.');
  if(!['nouveau','traite'].includes(statut)) throw fail(422,'Statut invalide.');
  const r=db.ref('admin_requests/'+id);
  if(!(await r.once('value')).exists()) throw fail(404,'Demande introuvable.');
  await r.update({status:statut,updated_by:actor.uid,updated_ts:Date.now()});
  return {id,status:statut};
 }
 if(action==='setSubscription') return validerAbonnement(db,auth,actor,b);
 if(action==='activateVillage'||action==='deactivateVillage') return changeVillage(db,auth,actor,{villageId:b.villageId,action,motif:b.motif});
 if(action==='assignAdmin'||action==='createStaff'){
  if((action==='assignAdmin')!==actor.global) throw forbidden();
  const role=action==='assignAdmin'?'admin':val(b.role,30);
  const villageId=actor.global?val(b.villageId,42):actor.villageId;
  return assignAccount(db,auth,actor,{email:val(b.email,255).toLowerCase(),role,villageId});
 }
 if(['changeStaffRole','revokeStaff','reactivateStaff'].includes(action)){
  return changeStaff(db,actor,{uid:b.uid,role:b.role,mode:action==='changeStaffRole'?'role':(action==='revokeStaff'?'revoke':'reactivate')});
 }
 throw fail(422,'Action non reconnue.');
}
// Explique à un compte authentifié pourquoi son accès est refusé (village ou compte suspendu).
// Ne vérifie pas la révocation : un jeton révoqué doit pouvoir lire son propre motif.
async function statut(req,db,auth){
 const token=(req.headers.authorization||'').match(/^Bearer (\S+)$/i)?.[1];
 if(!token) throw fail(401,'Jeton de connexion obligatoire.');
 const user=await auth.verifyIdToken(token,false);
 const fiche=(await db.ref('db_users/'+user.uid).once('value')).val();
 if(!fiche) return {statut:'non_configure'};
 if(fiche.role==='superadmin') return {statut:'actif'};
 if(fiche.active===false) return {statut:'compte_suspendu'};
 if(!SLUG.test(fiche.village_id||'')) return {statut:'non_configure'};
 const village=(await db.ref('villages_registry/'+fiche.village_id).once('value')).val();
 // Coupure pour abonnement impayé : seul l'administrateur du poste reçoit le motif
 // et les informations de paiement ; le reste de l'équipe ne voit qu'un accès
 // momentanément indisponible.
 const admin=fiche.role==='admin';
 const paiement={abonnement:true,wave_url:ABONNEMENT.wave_url,montant:ABONNEMENT.montant,mois:moisCourant()};
 const nom=String(village?.nom||fiche.village_id);
 if(village?.active!==true){
  const impaye=village?.suspension?.type==='abonnement';
  if(impaye&&!admin) return {statut:'indisponible'};
  return {statut:'village_suspendu',village:nom,motif:String(village?.suspension?.motif||''),...(impaye?paiement:{})};
 }
 if(Number(village.expires_ts)>0 && Number(village.expires_ts)<Date.now()){
  if(!admin) return {statut:'indisponible'};
  return {statut:'village_expire',village:nom,expires_ts:Number(village.expires_ts),...paiement};
 }
 return {statut:'actif'};
}
async function handler(req,res){
 privateResponse(res);
 res.setHeader('Content-Type','application/json; charset=utf-8');
 try {
  if(!['GET','POST'].includes(req.method)) throw fail(405,'Méthode non autorisée.');
  const {db,auth}=firebase();
  if(req.method==='GET' && req.query?.scope==='statut') return res.status(200).json({ok:true,...await statut(req,db,auth)});
  const actor=await authActor(req,db,auth);
  const data=req.method==='GET'?await listing(db,auth,actor,req.query?.scope):await perform(db,auth,actor,readJsonBody(req,16384));
  res.status(200).json({ok:true,...data});
 }catch(e){
  const status=e.status||(String(e.code||'').startsWith('auth/id-token')||e.code==='auth/user-disabled'?401:500);
  if(status>=500) console.error('access-management',e);
  res.status(status).json({ok:false,error:status>=500?'Service temporairement indisponible.':e.message});
 }
}
module.exports=handler;
module.exports.__test={statut,assignAccount,changeStaff,perform,listing,ABONNEMENT,moisCourant,apresLimite,carteVisible,echeance,echeanceInitiale};
