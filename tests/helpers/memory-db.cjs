'use strict';
// Modèle en mémoire de Firebase RTDB pour les tests :
// - transaction optimiste (compare-and-swap) : une proposition calculée sur une
//   valeur périmée est refusée puis recalculée, comme le serveur le fait avec son
//   empreinte ; sans écoute active, le premier essai part d'une valeur nulle ;
// - lecture d'un chemin, requête par date (orderByChild/startAt/endAt) ;
// - mise à jour multi-chemins atomique (tout ou rien) ; comme le SDK, une
//   écriture annule les transactions en attente au même endroit (Error('set')).
module.exports = function memoryDatabase(initial = {}, {evictAfterOnce = false, onUpdate = null} = {}) {
  let state=structuredClone(initial),revision=0;
  const stats={commits:0,retries:0,paths:[],listeners:0,reads:[],updates:[]};
  const parts=p=>String(p).split('/').filter(Boolean);
  const same=(a,b)=>JSON.stringify(a??null)===JSON.stringify(b??null);
  function read(p){return parts(p).reduce((node,k)=>node?.[k],state) ?? null;}
  function write(p,value){
    const ss=parts(p);
    if(!ss.length){state=value==null?{}:JSON.parse(JSON.stringify(value));return;}
    let node=state;const key=ss.pop();
    for(const s of ss)node=node[s]??={};
    // Firebase stocke du JSON : aucune référence partagée entre deux chemins.
    if(value==null)delete node[key];else node[key]=JSON.parse(JSON.stringify(value));
  }
  function check(value){JSON.stringify(value,(_,v)=>{if(v===undefined)throw Error('undefined Firebase value');if(typeof v==='number'&&!Number.isFinite(v))throw Error('Non-finite Firebase value');return v;});}
  function snap(v){return {val:()=>structuredClone(v)};}
  const pending=new Set();
  const overlap=(a,b)=>{a=parts(a).join('/');b=parts(b).join('/');return a===b||a.startsWith(b+'/')||b.startsWith(a+'/')||!a||!b;};
  function makeRef(path){
    const listeners=new Set();
    const query=(filter)=>({
      orderByChild(field){return query({...filter,field});},
      startAt(v){return query({...filter,start:v});},
      endAt(v){return query({...filter,end:v});},
      async once(){
        await Promise.resolve();stats.reads.push(path+(filter.field?'?'+filter.field:''));
        if(!filter.field)return snap(read(path));
        const all=read(path)||{},out={};
        for(const [k,v] of Object.entries(all)){const x=v?.[filter.field];if(typeof x!=='number')continue;if(filter.start!=null&&x<filter.start)continue;if(filter.end!=null&&x>filter.end)continue;out[k]=v;}
        return snap(Object.keys(out).length?out:null);
      },
    });
    return {
      path,
      ...query({}),
      on(event,callback){listeners.add(callback);stats.listeners++;return callback;},
      off(event,callback){if(listeners.delete(callback))stats.listeners--;},
      async update(values){
        await Promise.resolve();
        const keys=Object.keys(values);
        for(const a of keys)for(const b of keys)if(a!==b&&b.startsWith(a+'/'))throw Error('Chemins qui se chevauchent : '+a+' / '+b);
        check(values);
        if(onUpdate)onUpdate(values);
        for(const [k,v] of Object.entries(values))write(parts(path).concat(parts(k)).join('/'),v);
        for(const t of pending)if(Object.keys(values).some(k=>overlap(t.path,parts(path).concat(parts(k)).join('/'))))t.aborted=true;
        revision++;stats.commits++;stats.updates.push(values);
      },
      async transaction(callback){
        stats.paths.push(path);
        let cached=!(evictAfterOnce&&!listeners.size);
        const t={path,aborted:false};pending.add(t);
        try{
        for(let i=0;i<200;i++){
          const rev=revision,seen=cached?read(path):null,proposal=callback(structuredClone(seen));
          if(proposal===undefined)return {committed:false,snapshot:snap(read(path))};
          // Aller-retour réseau : les requêtes concurrentes partent du même état
          // et une écriture peut arriver pendant l'attente.
          await new Promise(r=>setImmediate(r));
          if(t.aborted)throw Error('set');
          if(revision!==rev||!same(seen,read(path))){stats.retries++;cached=true;continue;}
          if(proposal!==null)check(proposal);
          write(path,proposal);revision++;stats.commits++;
          return {committed:true,snapshot:snap(read(path))};
        }
        throw Error('Transaction retry limit');
        }finally{pending.delete(t);}
      },
    };
  }
  const db={ref:makeRef};
  return {db,stats,state:()=>structuredClone(state)};
};
