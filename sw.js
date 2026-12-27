// beaten: capas cache-first no aparelho (reabrir/aba nao rebaixa), HTML rede primeiro.
const C='beaten-capas-v1';
self.addEventListener('install',e=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==C).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{
  const u=new URL(e.request.url);
  const imagem=e.request.destination==='image'||/wsrv\\.nl|steamstatic\\.com|wikimedia\\.org/.test(u.hostname);
  if(imagem){
    e.respondWith(caches.open(C).then(async c=>{
      const hit=await c.match(e.request); if(hit)return hit;
      const r=await fetch(e.request);
      if(r.ok||r.type==='opaque'){const copia=r.clone();c.put(e.request,copia).catch(()=>{});}
      return r;
    }).catch(()=>fetch(e.request)));
  }
});
