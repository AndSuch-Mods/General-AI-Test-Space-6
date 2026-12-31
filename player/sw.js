'use strict';

const SHELL = 'taliesin-shell-portrait1';
const ROOT = new URL('./',self.location.href);
const url = path => new URL(path,ROOT).href;
const index = url('index.html');
const data = ['catalog.json','vault.json','vault-v5.json','vault-v6.json','vault-archive.json'].map(url);
const shell = [
  'index.html','styles.css?v=portrait1','player.js?v=portrait1','access.js?v=portrait1',
  'manifest.webmanifest','icon.svg','icon-192.png','icon-512.png','cover.webp'
].map(url);

// Install a complete edition before replacing the previous offline UI. Chapter
// caches belong to the player and survive both app and catalog updates.
self.addEventListener('install',event=>event.waitUntil((async()=>{
  const cache = await caches.open(SHELL);
  await cache.addAll([...shell,...data].map(href=>new Request(href,{cache:'reload'})));
  await self.skipWaiting();
})()));
self.addEventListener('activate',event=>event.waitUntil((async()=>{
  for(const name of await caches.keys()) {
    if(name.startsWith('taliesin-shell-') && name!==SHELL)await caches.delete(name);
  }
  await self.clients.claim();
})()));

async function refresh(request,key) {
  const cache = await caches.open(SHELL);
  try {
    const response = await fetch(request);
    if(response.ok) {
      if(data.includes(key)) {
        const payload = await response.clone().json();
        if(key===data[0] ? payload.version!==2 || !payload.tracks?.length : !payload.proof)throw Error('Incomplete catalog');
        await cache.put(key,response.clone()).catch(()=>{});
      }
      return response;
    }
    return (await cache.match(key)) || response;
  } catch(e) {
    const cached = await cache.match(key);
    if(cached)return cached;
    throw e;
  }
}

self.addEventListener('fetch',event=>{
  const request = event.request;
  if(request.method!=='GET' || !request.url.startsWith(ROOT.href))return;
  if(request.mode==='navigate') {
    event.respondWith(refresh(request,index));
  } else if(data.includes(request.url)) {
    event.respondWith(refresh(request,request.url));
  } else if(shell.includes(request.url)) {
    event.respondWith(caches.open(SHELL).then(async cache=>(await cache.match(request)) || fetch(request)));
  }
});
