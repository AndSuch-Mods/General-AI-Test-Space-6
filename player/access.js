'use strict';

// The existing non-exportable audio keys stay in their original IndexedDB slots.
// The PIN gates the player on this device. It never derives a chapter key.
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
  const random = () => crypto.getRandomValues(new Uint8Array(16));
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

  async function verifyLink(value) {
    const fragment = value.includes('#') ? value.slice(value.indexOf('#')+1) : '';
    const params = new URLSearchParams(fragment);
    const code = params.get('k') || value.trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(code)) throw Error('Enter the full private link or its 43-character code.');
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
        if (new TextDecoder().decode(text)==='Taliesin private player') return {matched,key,preferred:params.get('t')};
      } catch { /* Each edition has its own proof. */ }
    }
    throw Error(missing ? 'Some links could not be checked. Reconnect and try again.' : 'This link doesn’t match the recordings.');
  }

  async function verifier(pin,salt) {
    const input = await crypto.subtle.importKey('raw',encode(pin),'PBKDF2',false,['deriveBits']);
    const bits = await crypto.subtle.deriveBits({name:'PBKDF2',salt,hash:'SHA-256',iterations:600000}, input,256);
    return new Uint8Array(bits);
  }
  function session(id) {
    try {
      if (id) sessionStorage.setItem(NS+'-session',id);
      return sessionStorage.getItem(NS+'-session');
    } catch { return null; }
  }
  async function profile() { return (await settings(['listening-pin']))['listening-pin']; }
  async function setPin(pin,hint) {
    const salt = random();
    const record = {salt,hint,check:await verifier(pin,salt),session:String(random())};
    await write({'listening-pin':record});
    session(record.session);
    return record;
  }
  async function lock() {
    const record = await profile();
    if (!record) throw Error('Set your listening PIN first.');
    await write({'listening-pin':{...record,session:String(random())}});
  }
  async function checkPin(pin) {
    const record = await profile();
    if (!record) throw Error('This device has no saved PIN.');
    if (record.until > Date.now()) throw Error('Please wait a moment before trying again.');
    const result = await verifier(pin, record.salt);
    if (!result.every((byte,i) => byte===record.check[i])) {
      record.misses = (record.misses||0)+1;
      record.until = Date.now() + (record.misses>=5 ? 30000 : 0);
      await write({'listening-pin':record});
      throw Error(record.misses>=5 ? 'Try again in 30 seconds.' : 'Incorrect PIN. Try again.');
    }
    record.misses=record.until=0;
    await write({'listening-pin':record});
    session(record.session);
  }

  return {
    keys,verifyLink,profile,lock,setPin,checkPin,
    locked: record => record && session()!==record.session,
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
