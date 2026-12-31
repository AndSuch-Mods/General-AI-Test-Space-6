'use strict';

// The existing non-exportable audio keys stay in their original IndexedDB slots.
// A saved recording needs no further sign-in, including offline launches.
const device = (() => {
  const NS = 'taliesin-v3';
  const encode = value => new TextEncoder().encode(value);
  const vaults = {
    'private-archive-v1': 'vault-archive.json',
    'sequential-v6': 'vault-v6.json',
    'sequential-v5': 'vault-v5.json',
    legacy: 'vault.json'
  };
  const decode = s => Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')), c => c.charCodeAt(0));
  let opening;
  function database() {
    if (!opening) opening = new Promise((resolve,reject) => {
      const r = indexedDB.open(NS+'-device',1);
      r.onupgradeneeded = () => r.result.createObjectStore('settings');
      r.onsuccess = () => {
        r.result.onversionchange = () => { r.result.close(); opening = null; };
        resolve(r.result);
      };
      r.onerror = () => reject(r.error);
    }).catch(e => { opening=null; throw e; });
    return opening;
  }

  async function settings(names, changes) {
    const db = await database();
    return new Promise((resolve,reject) => {
      const tx = db.transaction('settings', changes ? 'readwrite' : 'readonly');
      const store = tx.objectStore('settings');
      const values = {};
      for (const name of names) {
        const request = store.get(name);
        request.onsuccess = () => { values[name] = request.result; };
      }
      for (const [name,value] of Object.entries(changes || {})) {
        if (value == null) store.delete(name);
        else store.put(value,name);
      }
      tx.oncomplete = () => resolve(values);
      tx.onabort = () => reject(tx.error);
    });
  }
  const write = changes => settings([],changes);
  async function keys() {
    const saved = await settings(['keys-v5','key']);
    const result = saved['keys-v5'] || {};
    if (saved.key) result.legacy = saved.key;
    return result;
  }

  // Accept a complete link, a group of pasted links, or a legacy link fragment.
  // Verification happens in memory. Only non-exportable CryptoKeys are persisted.
  function parseLinks(value) {
    const entries = new Map();
    for (const part of value.trim().split(/\s+/)) {
      const fragment = part.includes('#') ? part.slice(part.indexOf('#')+1) : '';
      const params = new URLSearchParams(fragment);
      const codes = fragment ? params.getAll('k') : [part];
      for (const code of codes) {
        if (/^[A-Za-z0-9_-]{43}$/.test(code)) entries.set(code,params.get('t'));
      }
    }
    if (!entries.size) throw Error('Copy the full listening link, then paste it here.');
    if (entries.size > 8) throw Error('Paste up to eight listening links together.');
    return entries;
  }

  async function verifyLink(code) {
    const key = await crypto.subtle.importKey('raw',decode(code),'AES-GCM',false,['decrypt']);
    let missing = false;
    for (const [matched,file] of Object.entries(vaults)) {
      let proof;
      try {
        const response = await fetch(file,{cache:'no-cache'});
        if (!response.ok) throw Error();
        proof = decode((await response.json()).proof);
      } catch { missing = true; continue; }
      try {
        const text = await crypto.subtle.decrypt({
          name:'AES-GCM',iv:proof.slice(0,12),additionalData:encode('Taliesin:v2:unlock')
        },key,proof.slice(12));
        if (new TextDecoder().decode(text)==='Taliesin private player') return {matched,key};
      } catch { /* Each edition has its own proof. */ }
    }
    throw Error(missing ? 'Some links could not be checked. Reconnect and try again.' : 'This link doesn’t match the recordings.');
  }

  // Forget only the retired UI setting. The audio slots and downloads are independent.
  async function cleanUp() {
    try {
      sessionStorage.removeItem(NS+'-session');
      localStorage.removeItem(NS+'-offered');
    } catch {}
    const old = await settings(['listening-pin']);
    if (old['listening-pin']) await write({'listening-pin':null});
  }
  return {
    keys, parseLinks, verifyLink, cleanUp,
    save: keys => write({'keys-v5':keys,...(keys.legacy ? {key:keys.legacy} : {})}),
    forget: () => write({'listening-pin':null,'key':null,'keys-v5':null}),
  };
})();

// Keep a single upright layout when a phone ignores the manifest lock.
// Use the hardware angle, since opening the keyboard can also shorten a page.
(() => {
  const root = document.documentElement;
  const orientation = screen.orientation;
  const phone = matchMedia('(pointer: coarse) and (max-device-width: 960px)');
  function align() {
    const angle = window.orientation || orientation?.angle || window.orientation;
    const sideways = phone.matches && innerWidth>innerHeight;
    const rotate = sideways && Math.abs(angle % 180) === 90;
    root.toggleAttribute('data-side', rotate);
    root.toggleAttribute('data-turn', sideways && !rotate && !document.activeElement?.matches('input'));
    if (rotate) root.style.setProperty('--rotation',(-angle)+'deg');
  }
  function lock() {
    if (phone.matches && orientation?.lock) {
      orientation.lock('portrait-primary').catch(align);
    }
    align();
  }
  addEventListener('resize',align);
  addEventListener('orientationchange',align);
  orientation?.addEventListener('change',align);
  addEventListener('pageshow',lock);
  document.addEventListener('pointerdown',lock,{once:true});
  document.addEventListener('visibilitychange',()=>{ if (!document.hidden) lock(); });
  lock();
})();
