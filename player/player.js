'use strict';
(() => {
  const $ = id => document.getElementById(id),
    audio = $('audio');
  const NS = 'taliesin-v3',
    CACHE = NS + '-encrypted-audio',
    AAD = 'Taliesin:v2:';
  const state = {
    catalog: null,
    tracks: [],
    index: 0,
    keys: {},
    key: null,
    profile: null,
    loading: false,
    token: 0,
    current: null,
    next: null,
    pending: null,
    failed: null,
    positions: {},
    saved: new Set(),
    saving: false,
    cancel: null,
    saveTimer: 0,
    filter: 'all',
    rate: 1,
    marks: [],
    sleep: null
  };
  const track = () => state.tracks[state.index];
  // Independent chapter keys v5. Keep the existing device slots and link format.
  const keyFor = t => t && state.keys[t.key_id || 'legacy'];
  const encode = s => new TextEncoder().encode(s);
  const hex = b => Array.from(new Uint8Array(b), v => v.toString(16).padStart(2, '0')).join('');
  const fmt = n => {
    n = Math.max(0, Math.floor(Number(n) || 0));
    const pad = i => String(i).padStart(2, '0');
    return (n >= 3600 ? Math.floor(n / 3600) + ':' + pad(Math.floor(n / 60) % 60) : Math.floor(n / 60)) + ':' + pad(n % 60);
  };
  const hours = n => Math.floor(n / 3600) + 'h ' + Math.floor(n % 3600 / 60) + 'm';
  const bytes = n => Math.ceil(n / 1e6) + ' MB';
  const label = t => t.book ? `Part ${t.book} · ${t.title}` : t.title;
  const read = (name, fallback) => {
    try {
      return JSON.parse(localStorage.getItem(NS + '-' + name)) ?? fallback;
    } catch {
      return fallback;
    }
  };

  function save(name, value) {
    try {
      localStorage.setItem(NS + '-' + name, JSON.stringify(value));
      return true;
    } catch {
      toast('Device storage unavailable. Changes will only last for this session.');
      return false;
    }
  }
  let toastTimer, seekTimer, seekDelay, holding = false,
    holdButton = null;

  function toast(text, undo) {
    clearTimeout(toastTimer);
    $('toast').querySelector('span').textContent = text;
    $('undo').hidden = !undo;
    $('undo').onclick = () => {
      $('toast').hidden = true;
      undo?.();
    };
    $('toast').hidden = false;
    toastTimer = setTimeout(() => $('toast').hidden = true, undo ? 9000 : 3500);
  }

  function status(text = '', error = false) {
    $('status').textContent = text;
    $('status').classList.toggle('error', error);
  }

  function screenFor(panel) {
    for (const id of ['startup', 'player', 'unlockPanel', 'pinPanel']) $(id).hidden = id !== panel;
    document.querySelector('main').classList.toggle('gated', panel !== 'player');
    $('heading').textContent = panel === 'player' ? 'Now playing' : 'Private listening';
    document.querySelector('.viewport').scrollTop = 0;
    if (panel !== 'player') $('toast').hidden = true;
  }

  function controlState() {
    const ok = !!(state.key && state.current && state.current.id === track()?.id && !state.loading);
    for (const id of ['seek', 'rewind', 'forward', 'restartChapter', 'downloadCurrent']) $(id).disabled = !ok;
    $('play').disabled = !ok && !state.failed;
    $('previous').disabled = !state.key || state.index === 0;
    $('next').disabled = !state.key || state.index >= state.tracks.length - 1;
    $('saveCurrent').disabled = !state.key || !track() || state.saving;
    $('saveAll').disabled = !state.key || state.saving || state.saved.size === state.tracks.length;
    $('clearOffline').disabled = state.saving;
    $('marksButton').disabled = !ok && !state.marks.length;
    $('lockPlayer').disabled = !state.profile;
    $('setupPin').textContent = state.profile ? 'Change listening PIN' : 'Set listening PIN';
    $('coverage').textContent = state.tracks.filter(keyFor).length + ' of ' + state.tracks.length + ' tracks unlocked';
    updatePlay();
  }

  function updateSaved() {
    const saved = state.saved.has(track()?.id);
    $('saveSymbol').setAttribute('href', saved ? '#i-check' : '#i-save');
    $('saveLabel').textContent = saved ? 'Saved' : state.saving ? 'Saving…' : 'Save offline';
    $('saveCurrent').classList.toggle('active', saved);
    const needed = state.tracks.filter(t => !state.saved.has(t.id)).reduce((n, t) => n + t.bytes, 0);
    $('offlineSummary').textContent = state.saved.size + ' of ' + state.tracks.length + ' saved · ' + bytes(needed) + ' left';
    if ($('chapterDialog').open) renderList();
  }

  function savePosition(force = false) {
    if (!state.current || state.current.id !== track()?.id || state.loading || state.failed) return;
    if (!force && Date.now() - state.saveTimer < 2500) return;
    state.saveTimer = Date.now();
    state.positions[track().id] = Math.min(audio.currentTime || 0, track().duration);
    save('progress', {
      last: track().id,
      positions: state.positions
    });
  }

  function updateTime() {
    if (!track()) return;
    const duration = state.current && Number.isFinite(audio.duration) ? audio.duration : track().duration;
    const now = state.current ? audio.currentTime || 0 : 0;
    const seek = $('seek');
    seek.max = String(duration);
    seek.value = String(now);
    seek.style.setProperty('--fill', Math.min(100, now / duration * 100) + '%');
    seek.setAttribute('aria-valuetext', fmt(now) + ' of ' + fmt(duration));
    $('elapsed').textContent = fmt(now);
    $('remaining').textContent = '−' + fmt(duration - now);
    const time = state.tracks.slice(0, state.index).reduce((n, t) => n + t.duration, now);
    const total = state.total;
    const left = Math.max(0, total - time) / state.rate;
    $('wholeProgress').textContent = `${Math.min(100,Math.floor(time/total*100))}% of ${state.catalog.complete===false?'available audio':'book'} · ${left>=3600?hours(left):Math.ceil(left/60)+' min'} left`;
    if (navigator.mediaSession && state.current && duration > 0) {
      try {
        navigator.mediaSession.setPositionState({
          duration,
          playbackRate: state.rate,
          position: Math.max(0, Math.min(now, duration))
        });
      } catch {}
    }
  }

  function updatePlay() {
    const playing = !audio.paused && !audio.ended;
    $('playSymbol').setAttribute('href', state.failed ? '#i-restart' : playing ? '#i-pause' : '#i-play');
    $('play').setAttribute('aria-label', state.failed ? 'Retry loading chapter' : playing ? 'Pause' : 'Play');
    if (navigator.mediaSession) navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
  }

  function metadata() {
    const t = track();
    $('partName').textContent = t.book ? `Part ${t.book} · ${t.part}` : 'The Pendragon Cycle · Book one';
    $('chapterTitle').textContent = t.title;
    $('chapterTitle').classList.toggle('long', t.title.length > 16);
    updateSaved();
    updateTime();
    if (navigator.mediaSession && window.MediaMetadata) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t.title,
        artist: 'Stephen Lawhead',
        album: 'Taliesin · ' + t.part,
        artwork: [{
          src: new URL('cover.webp', location.href).href,
          sizes: '960x960',
          type: 'image/webp'
        }]
      });
    }
  }

  function urlFor(t) {
    const u = new URL(t.src, location.href);
    if (u.origin !== location.origin || !u.pathname.startsWith(new URL('./', location.href).pathname + 'audio-v2/')) throw new Error('Unsafe audio path in catalog.');
    return u.href;
  }
  async function encrypted(t, progress, signal) {
    const url = urlFor(t);
    let cache;
    try {
      cache = await caches.open(CACHE);
      const hit = await cache.match(url);
      if (hit) return new Uint8Array(await hit.arrayBuffer());
    } catch {}
    // Verified transport chunks v3
    if (Array.isArray(t.chunks)) {
      if (!Number.isSafeInteger(t.bytes) || t.bytes < 28 || t.bytes > 100000000 || !t.chunks.length || t.chunks.length > 100) throw new Error('Invalid chapter chunk manifest.');
      if (t.chunks.reduce((n, p) => n + p.bytes, 0) !== t.bytes) throw new Error('Chapter chunk sizes do not add up.');
      const joined = new Uint8Array(t.bytes);
      let offset = 0,
        pieceCache;
      try {
        pieceCache = await caches.open(CACHE + '-pieces');
      } catch {}
      for (const part of t.chunks) {
        if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
        if (!Number.isSafeInteger(part.bytes) || part.bytes < 1 || part.bytes > 4000000 || !/^[a-f0-9]{64}$/.test(part.sha256)) throw new Error('Invalid audio piece.');
        const pieceURL = urlFor(part);
        let raw;
        if (pieceCache) {
          const hit = await pieceCache.match(pieceURL);
          if (hit) {
            raw = new Uint8Array(await hit.arrayBuffer());
            if (raw.length !== part.bytes || hex(await crypto.subtle.digest('SHA-256', raw)) !== part.sha256) {
              await pieceCache.delete(pieceURL);
              raw = null;
            }
          }
        }
        if (!raw) {
          const response = await fetch(pieceURL, {
            signal
          });
          if (!response.ok) throw new Error(`Audio piece could not be loaded (${response.status}). Retry to resume.`);
          // HTTP compression can make Content-Length exceed the decoded piece size. The bounded reader and SHA-256 below validate the actual bytes.
          if (response.body?.getReader) {
            const reader = response.body.getReader();
            raw = new Uint8Array(part.bytes);
            let used = 0;
            try {
              for (;;) {
                const {
                  done,
                  value
                } = await reader.read();
                if (done) break;
                if (used + value.length > part.bytes) {
                  await reader.cancel();
                  throw new Error('Audio piece is larger than expected.');
                }
                raw.set(value, used);
                used += value.length;
                if (progress) progress(offset + used, t.bytes);
              }
              if (used !== part.bytes) throw new Error('Incomplete audio piece. Retry to resume.');
            } finally {
              reader.releaseLock();
            }
          } else raw = new Uint8Array(await response.arrayBuffer());
          if (raw.length !== part.bytes || hex(await crypto.subtle.digest('SHA-256', raw)) !== part.sha256) throw new Error('Audio piece failed its integrity check. Retry to resume.');
          try {
            if (pieceCache) await pieceCache.put(pieceURL, new Response(raw, {
              headers: {
                'Content-Type': 'application/octet-stream'
              }
            }));
          } catch {}
        }
        joined.set(raw, offset);
        offset += raw.length;
        if (progress) progress(offset, t.bytes);
      }
      if (hex(await crypto.subtle.digest('SHA-256', joined)) !== t.sha256) throw new Error('Reassembled chapter failed its integrity check.');
      return joined;
    }
    const res = await fetch(url, {
      signal
    });
    if (!res.ok) throw new Error(res.status === 404 ? 'This chapter has not reached the server yet. Try again.' : `Audio request failed (${res.status}).`);
    const expected = t.bytes;
    let raw;
    if (res.body && res.body.getReader) {
      const reader = res.body.getReader(),
        chunks = [];
      let size = 0;
      try {
        for (;;) {
          const {
            done,
            value
          } = await reader.read();
          if (done) break;
          chunks.push(value);
          size += value.length;
          if (size > expected + 1024) throw new Error('Chapter file is larger than expected.');
          if (progress) progress(size, expected);
        }
      } finally {
        reader.releaseLock();
      }
      raw = new Uint8Array(size);
      let p = 0;
      for (const chunk of chunks) {
        raw.set(chunk, p);
        p += chunk.length;
      }
    } else raw = new Uint8Array(await res.arrayBuffer());
    return raw;
  }
  async function verify(t, raw) {
    if (raw.byteLength !== t.bytes || hex(await crypto.subtle.digest('SHA-256', raw)) !== t.sha256) {
      try {
        const c = await caches.open(CACHE);
        await c.delete(urlFor(t));
      } catch {}
      state.saved.delete(t.id);
      throw new Error('Chapter integrity check failed. Retry to fetch a clean copy.');
    }
  }
  async function openTrack(t, progress, signal) {
    const raw = await encrypted(t, progress, signal);
    await verify(t, raw);
    const chapterKey = keyFor(t);
    if (!chapterKey) {
      throw new Error('This chapter needs its private listening link. Earlier recordings keep their earlier unlock code.');
    }
    let plain;
    try {
      plain = await crypto.subtle.decrypt({
        name: 'AES-GCM',
        iv: raw.slice(0, 12),
        additionalData: encode(AAD + t.id)
      }, chapterKey, raw.slice(12));
    } catch {
      throw new Error('This code does not unlock the chapter. Use the latest private listening link.');
    }
    const blob = new Blob([plain], {
      type: 'audio/mpeg'
    });
    return {
      id: t.id,
      blob,
      url: URL.createObjectURL(blob)
    };
  }

  function release(item) {
    if (item) URL.revokeObjectURL(item.url);
  }

  // A request for the next chapter can become the foreground request. Cancel
  // only when changing direction or leaving the player.
  let preload = null,
    active = null;

  function stopPrefetch() {
    preload?.controller.abort();
    preload = null;
    release(state.next);
    state.next = null;
  }

  function prefetch() {
    const t = state.tracks[state.index + 1];
    if (!keyFor(t) || state.next || preload || navigator.connection?.saveData) return;
    const job = {
      controller: new AbortController(),
      id: t.id
    };
    preload = job;
    job.promise = openTrack(t, null, job.controller.signal).then(item => {
      if (job.taken) return item;
      if (preload === job) state.next = item;
      else release(item);
    }).catch(e => {
      if (job.taken) throw e;
    }).finally(() => {
      if (preload === job) preload = null;
    });
  }

  function attach(item, wanted, signal) {
    return new Promise((resolve, reject) => {
      const done = err => {
        clearTimeout(timeout);
        audio.removeEventListener('loadedmetadata', ready);
        audio.removeEventListener('error', fail);
        signal.removeEventListener('abort', abort);
        err ? reject(err) : resolve();
      };
      const timeout = setTimeout(() => done(Error('Audio timed out.')), 25000);
      const abort = () => done(new DOMException('Cancelled', 'AbortError'));
      const fail = () => done(Error('This audio could not be opened.'));
      const ready = () => {
        try {
          audio.currentTime = Math.max(0, Math.min(wanted, audio.duration - .1));
          audio.playbackRate = state.rate;
          done();
        } catch (e) {
          done(e);
        }
      };
      signal.addEventListener('abort', abort);
      audio.addEventListener('loadedmetadata', ready);
      audio.addEventListener('error', fail);
      audio.src = item.url;
      audio.defaultPlaybackRate = state.rate;
      audio.load();
    });
  }

  function detach() {
    audio.removeAttribute('src');
    audio.load();
    release(state.current);
    state.current = null;
  }
  async function load(index, autoplay = false, position) {
    const t = state.tracks[index];
    if (!t || !state.key) return;
    if (!keyFor(t)) {
      state.pending = {
        index,
        autoplay,
        position
      };
      requestLink(t);
      return;
    }
    state.pending = null;
    if (state.current?.id === t.id && !state.loading && !state.failed) {
      if (position !== undefined) jump(position);
      if (autoplay) play();
      return;
    }
    savePosition(true);
    endHold();
    active?.abort();
    const controller = active = new AbortController();
    const token = ++state.token;
    state.loading = true;
    state.failed = null;
    audio.pause();
    detach();
    state.index = index;
    status('Loading chapter…');
    metadata();
    controlState();
    const cached = state.positions[t.id] || 0;
    const wanted = position ?? (cached >= t.duration - 1 ? 0 : cached);
    let prepared;
    if (state.next?.id === t.id) {
      prepared = state.next;
      state.next = null;
    } else if (preload?.id === t.id) {
      const job = preload;
      job.taken = true;
      prepared = job.promise;
      preload = null;
      controller.signal.addEventListener('abort', () => job.controller.abort(), {
        once: true
      });
    }
    stopPrefetch();
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const item = await (prepared || openTrack(t, (got, total) => {
          if (token === state.token) status('Loading chapter · ' + Math.round(got / total * 100) + '%');
        }, controller.signal));
        if (token !== state.token) {
          release(item);
          return;
        }
        state.current = item;
        await attach(item, wanted, controller.signal);
        if (token !== state.token) return;
        state.loading = false;
        status();
        controlState();
        updateTime();
        savePosition(true);
        if (autoplay) await play();
        return;
      } catch (e) {
        if (token !== state.token) return;
        prepared = null;
        detach();
        updateSaved();
        if (attempt < 2 && navigator.onLine) {
          status('Retrying chapter · ' + (attempt + 1) + ' of 2');
          await new Promise(resolve => setTimeout(resolve, 800 * (attempt + 1)));
          if (token !== state.token) return;
          continue;
        }
        state.loading = false;
        state.failed = {
          index,
          autoplay,
          position: wanted
        };
        status(navigator.onLine ? (e.message || 'Chapter unavailable.') + ' Tap retry.' : 'Offline · reconnect to load this chapter.', true);
        controlState();
        return;
      }
    }
  }

  function retry() {
    const job = state.failed;
    if (job) load(job.index, job.autoplay, job.position);
  }
  async function play() {
    if (state.failed) {
      retry();
      return;
    }
    if (!state.key || !state.current || state.loading || $('player').hidden) return;
    const token = state.token;
    try {
      audio.playbackRate = state.rate;
      await audio.play();
      if (token !== state.token) return;
      status();
      prefetch();
    } catch (e) {
      if (token === state.token && e.name !== 'AbortError') status(e.name === 'NotAllowedError' ? 'Tap Play to start.' : 'Playback interrupted. Tap Play to resume.', true);
    }
    updatePlay();
  }

  function jump(seconds) {
    if (!state.current || state.loading || state.failed) return;
    audio.currentTime = Math.max(0, Math.min(audio.duration - .05, seconds));
    updateTime();
    savePosition(true);
  }

  function seek(delta) {
    jump(audio.currentTime + delta);
  }

  function restart(book) {
    const old = state.current && {
      index: state.index,
      position: audio.currentTime
    };
    const playing = !audio.paused;
    const index = book ? 0 : state.index;
    load(index, playing, 0);
    if (old && keyFor(track()) && !state.pending && (old.index !== index || old.position > 0))
      toast(book ? 'Back to the opening' : 'Chapter restarted', () => load(old.index, !audio.paused, old.position));
  }

  function endHold() {
    clearTimeout(seekDelay);
    clearInterval(seekTimer);
    if (holdButton) holdButton.classList.remove('holding');
    holdButton = null;
    holding = false;
  }

  function hold(id, direction) {
    const b = $(id);
    b.addEventListener('contextmenu', e => e.preventDefault());
    b.addEventListener('pointerdown', e => {
      if (b.disabled || e.button > 0) return;
      e.preventDefault();
      endHold();
      holding = true;
      holdButton = b;
      b.setPointerCapture(e.pointerId);
      seek(direction * 10);
      seekDelay = setTimeout(() => {
        if (!holding) return;
        b.classList.add('holding');
        seekTimer = setInterval(() => seek(direction * 3), 100);
      }, 400);
    });
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(type => b.addEventListener(type, endHold));
    b.addEventListener('click', e => {
      if (e.detail === 0) seek(direction * 10);
    });
  }
  async function scanCache() {
    state.saved.clear();
    try {
      const cache = await caches.open(CACHE);
      const urls = new Set((await cache.keys()).map(r => r.url));
      state.tracks.forEach(t => {
        if (urls.has(urlFor(t))) state.saved.add(t.id);
      });
    } catch {}
    updateSaved();
  }
  async function saveTrack(t, signal) {
    if (state.saved.has(t.id)) return;
    const raw = await encrypted(t, (got, total) => {
      $('downloadStatus').textContent = `${t.part} · ${t.title}: ${Math.min(100,Math.round(got/total*100))}%`;
    }, signal);
    await verify(t, raw);
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    const cache = await caches.open(CACHE);
    await cache.put(urlFor(t), new Response(raw, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(raw.length)
      }
    }));
    state.saved.add(t.id);
    updateSaved();
  }
  async function saveOffline(all) {
    if (!state.key || state.saving || !track()) return;
    const selectedTrack = track();
    state.saving = true;
    updateSaved();
    state.cancel = new AbortController();
    controlState();
    $('cancelSave').hidden = false;
    try {
      if (navigator.storage?.persist) await navigator.storage.persist().catch(() => {});
      const selected = all ? state.tracks : [selectedTrack];
      const need = selected.filter(t => !state.saved.has(t.id)).reduce((n, t) => n + t.bytes, 0);
      if (navigator.storage?.estimate) {
        const estimate = await navigator.storage.estimate();
        if (estimate.quota && estimate.quota - (estimate.usage || 0) < need + 15e6) throw new Error('Not enough browser storage. Free space, then try again.');
      }
      for (const t of selected) {
        if (state.cancel.signal.aborted) break;
        await saveTrack(t, state.cancel.signal);
        $('downloadStatus').textContent = `${state.saved.size} of ${state.tracks.length} chapters saved.`;
      }
      if (state.cancel.signal.aborted) throw new DOMException("Cancelled", "AbortError");
      else {
        $('downloadStatus').textContent = all ? 'All available chapters are saved on this device.' : 'This chapter is saved on this device.';
        toast(all ? 'Available chapters saved for offline listening.' : 'Chapter saved offline.');
      }
    } catch (e) {
      const msg = e.name === 'AbortError' ? 'Offline saving cancelled. Completed chapters are kept.' : e.name === 'QuotaExceededError' ? 'Device storage is full. Completed chapters are kept.' : e.message;
      $('downloadStatus').textContent = msg;
      toast(msg);
    } finally {
      state.saving = false;
      state.cancel = null;
      updateSaved();
      $('cancelSave').hidden = true;
      controlState();
    }
  }

  function element(tag, cls, text) {
    const el = document.createElement(tag);
    el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  function show(id) {
    const dialog = $(id);
    dialog.showModal();
    const scroll = dialog.querySelector('.scroll');
    if (scroll) scroll.scrollTop = 0;
  }

  function renderList() {
    const list = $('chapterList');
    list.replaceChildren();
    state.tracks.forEach((t, i) => {
      if (state.filter !== 'all' && String(t.book) !== state.filter) return;
      const row = element('button', 'chapter-row');
      row.setAttribute('aria-current', String(i === state.index));
      const detail = element('span', 'chapter-detail');
      detail.append(element('strong', '', t.title), element('small', '', t.book ? `Part ${t.book} · ${t.part}` : 'Opening'));
      const meta = element('span', 'chapter-meta', fmt(t.duration));
      const pos = state.positions[t.id];
      const info = [];
      if (!keyFor(t)) info.push('Locked');
      else if (pos > 0) info.push(pos >= t.duration - 1 ? 'Finished' : fmt(pos) + ' in');
      if (state.saved.has(t.id)) info.push('Saved');
      if (info.length) meta.append(element('small', '', info.join(' · ')));
      row.append(detail, meta);
      row.onclick = () => {
        $('chapterDialog').close();
        load(i, true);
      };
      list.append(row);
    });
  }

  function chapters(filter) {
    state.filter = filter;
    document.querySelectorAll('[data-part]').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.part === filter)));
    renderList();
    if (!$('chapterDialog').open) show('chapterDialog');
    const list = $('chapterList');
    const current = list.querySelector('[aria-current=true]');
    list.scrollTop = 0;
    if (current) list.scrollTop = current.getBoundingClientRect().top - list.getBoundingClientRect().top - (list.clientHeight - current.offsetHeight) / 2;
  }

  function choice(text, run, pressed) {
    const b = element('button', '', text);
    if (pressed !== undefined) b.setAttribute('aria-pressed', String(pressed));
    b.onclick = () => {
      $('toolDialog').close();
      run();
    };
    $('choices').append(b);
    return b;
  }

  function tools(title) {
    $('toolTitle').textContent = title;
    $('choices').replaceChildren();
    show('toolDialog');
  }

  function marks() {
    tools('Bookmarks');
    const add = choice('Bookmark this moment', () => {
      const mark = {
        id: track().id,
        time: Math.floor(audio.currentTime)
      };
      if (!state.marks.some(m => m.id === mark.id && m.time === mark.time)) state.marks.unshift(mark);
      if (save('marks', state.marks)) toast('Bookmark saved at ' + fmt(mark.time));
    });
    add.className = 'active';
    add.disabled = state.loading || !state.current;
    for (const mark of state.marks) {
      const i = state.tracks.findIndex(t => t.id === mark.id);
      if (i < 0) continue;
      const row = element('div', 'mark');
      const text = label(state.tracks[i]) + ' · ' + fmt(mark.time);
      const open = element('button', '', text);
      open.onclick = () => {
        $('toolDialog').close();
        load(i, true, mark.time);
      };
      const remove = element('button', '', '×');
      remove.setAttribute('aria-label', 'Delete bookmark at ' + text);
      remove.onclick = () => {
        state.marks = state.marks.filter(m => m !== mark);
        save('marks', state.marks);
        row.remove();
      };
      row.append(open, remove);
      $('choices').append(row);
    }
  }
  const rates = [.75, 1, 1.1, 1.25, 1.5, 1.75, 2];

  function speed(rate) {
    state.rate = rate;
    audio.defaultPlaybackRate = audio.playbackRate = rate;
    $('rate').textContent = rate + '×';
    $('speedButton').classList.toggle('active', rate !== 1);
    updateTime();
  }

  function tick() {
    if (typeof state.sleep !== 'number') return;
    const left = state.sleep - Date.now();
    if (left <= 0) {
      audio.pause();
      timer(null);
      toast('Sleep timer ended');
    } else $('timer').textContent = Math.ceil(left / 60000) + ' min';
  }
  let clock;

  function timer(value) {
    clearInterval(clock);
    state.sleep = value;
    $('timer').textContent = value === 'end' ? 'Ch. end' : 'Sleep';
    $('sleepButton').classList.toggle('active', !!value);
    if (typeof value === 'number') {
      clock = setInterval(tick, 1000);
      tick();
    }
  }

  let incoming = location.hash;

  function clearLink() {
    incoming = '';
    history.replaceState(null, '', location.pathname + location.search);
  }
  if (incoming) history.replaceState(null, '', location.pathname + location.search);

  function requestLink(t) {
    audio.pause();
    $('unlockCode').value = '';
    $('unlockError').textContent = '';
    $('linkTitle').textContent = t ? label(t) : state.key ? 'Add a private link' : 'Unlock Taliesin';
    $('linkHelp').textContent = t ? 'This chapter uses a different recording key. Paste its private link to continue.' : state.key ?
      'Your existing recordings will stay unlocked.' : 'Use your private link once on this device. Then you can use a four-digit PIN.';
    $('backToPlayer').hidden = !state.key;
    screenFor('unlockPanel');
  }

  function returnToPlayer() {
    state.pending = null;
    $('unlockCode').value = '';
    screenFor('player');
    controlState();
    if (!state.current && !state.loading && !state.failed) load(state.index, false);
  }
  async function unlock(value) {
    const restored = !!state.key && !state.pending && !$('startup').hidden;
    const {
      matched,
      key,
      preferred
    } = await device.verifyLink(value.trim());
    // Keep this assignment recognizable to the v5 release check.
    state.keys[matched]=key;state.key=key;history.replaceState(null,'',location.pathname+location.search);
    incoming = '';
    let persisted = true;
    try {
      await device.save(state.keys);
    } catch {
      persisted = false;
    }
    $('unlockCode').value = '';
    const pending = state.pending;
    const target = state.tracks.findIndex(t => t.id === preferred && keyFor(t));
    if (pending && !keyFor(state.tracks[pending.index])) {
      $('unlockError').textContent = 'Link added for other chapters. This one still needs its own link.';
      return;
    }
    const first = state.tracks.findIndex(keyFor);
    if (first === -1) {
      requestLink();
      $('backToPlayer').hidden = true;
      $('unlockError').textContent = 'This link belongs to an earlier edition. Add a link for the current recording.';
      return;
    }
    const index = pending?.index ?? (target >= 0 ? target : keyFor(track()) ? state.index : first);
    if (persisted && !state.profile && !read('offered', false)) {
      if (restored) {
        state.index = index;
        pinPanel('offer');
        return;
      }
      // Fresh link users get the setup tip below. Don't interrupt their next offline launch.
      save('offered', true);
    }
    screenFor('player');
    controlState();
    load(index, pending?.autoplay || false, pending?.position);
    if (!persisted) toast('Unlocked for this session. Keep your private link.');
    else if (!state.profile) toast('Set a PIN under More options to lock this player.');
    else if (!pending) toast('Private link added');
  }
  let pinMode, confirmPin = '';

  function pinPanel(mode) {
    pinMode = mode;
    confirmPin = '';
    const enter = mode === 'enter';
    $('pinTitle').textContent = enter ? 'Welcome back' : state.profile ? 'Change listening PIN' : 'Set a listening PIN';
    $('pinHelp').textContent = enter ? (state.profile.hint ? 'PIN hint · Same as PC' : 'Enter your four-digit PIN.') :
      'Choose four digits to open the player on this device. Your place and private links stay saved.';
    $('pinAction').textContent = enter ? 'Unlock' : 'Continue';
    $('hintChoice').hidden = enter;
    $('useHint').checked = state.profile?.hint ?? true;
    $('skipPin').textContent = mode === 'offer' ? 'Maybe later' : 'Cancel';
    $('skipPin').hidden = enter;
    $('pinError').textContent = '';
    $('pin').value = '';
    screenFor('pinPanel');
  }
  $('pinForm').onsubmit = async e => {
    e.preventDefault();
    if ($('pinAction').disabled) return;
    const pin = $('pin').value;
    $('pin').value = '';
    if (!/^\d{4}$/.test(pin)) return;
    $('pinError').textContent = '';
    if (pinMode !== 'enter' && !confirmPin) {
      confirmPin = pin;
      $('pinTitle').textContent = 'Confirm your PIN';
      $('pinHelp').textContent = 'Enter the same four digits again.';
      $('hintChoice').hidden = true;
      $('pinAction').textContent = 'Save PIN';
      $('pin').focus();
      return;
    }
    if (pinMode !== 'enter' && confirmPin !== pin) {
      pinPanel(pinMode);
      $('pinError').textContent = 'Those PINs didn’t match. Try again.';
      $('pin').focus();
      return;
    }
    $('pin').blur();
    $('pinAction').disabled = $('skipPin').disabled = true;
    try {
      if (pinMode === 'enter') {
        await device.checkPin(pin);
        await restore();
      } else {
        if (!Object.keys(await device.keys()).length) throw Error('Save a private link on this device first.');
        state.profile = await device.setPin(pin, $('useHint').checked);
        confirmPin = '';
        returnToPlayer();
        toast('PIN saved on this device');
      }
    } catch (err) {
      $('pinError').textContent = err.message || 'Could not access device storage.';
    } finally {
      $('pinAction').disabled = $('skipPin').disabled = false;
    }
  };
  $('skipPin').onclick = () => {
    confirmPin = $('pin').value = '';
    save('offered', true);
    returnToPlayer();
  };
  async function leave(forget) {
    if (forget && !confirm('Remove the saved links and PIN from this device? You’ll need your private links again.')) return;
    try {
      if (forget) await device.forget();
      else await device.lock();
    } catch (e) {
      $('downloadStatus').textContent = 'Could not update device access. ' + e.message;
      return;
    }
    savePosition(true);
    ++state.token;
    state.cancel?.abort();
    active?.abort();
    stopPrefetch();
    timer(null);
    endHold();
    audio.pause();
    detach();
    state.key = null;
    state.keys = {};
    state.loading = false;
    state.failed = state.pending = null;
    if (navigator.mediaSession) navigator.mediaSession.metadata = null;
    clearLink();
    $('menuDialog').close();
    if (forget) {
      state.profile = null;
      save('offered', false);
      requestLink();
    } else pinPanel('enter');
    controlState();
  }
  async function restore() {
    state.keys = await device.keys();
    state.key = Object.values(state.keys)[0] || null;
    const first = state.tracks.findIndex(keyFor);
    if (first >= 0 && !keyFor(track())) state.index = first;
    if (new URLSearchParams(incoming.slice(1)).has('k')) {
      try {
        await unlock(incoming);
      } catch (e) {
        requestLink();
        $('unlockError').textContent = e.message;
      }
      return;
    }
    if (first < 0) {
      state.key = null;
      requestLink();
      return;
    }
    if (!state.profile && (!read('offered', false) || incoming === '#setup')) pinPanel('offer');
    else returnToPlayer();
    clearLink();
  }
  async function init() {
    screenFor('startup');
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', {
      scope: './',
      updateViaCache: 'none'
    }).catch(() => {
      $('downloadStatus').textContent = 'The offline player could not install. Reopen while connected.';
    });
    try {
      if (!window.crypto?.subtle) throw Error('Open the secure player link in Safari.');
      const r = await fetch('catalog.json', {
        cache: 'no-cache'
      });
      if (!r.ok) throw Error('Library unavailable. Check your connection.');
      const catalog = await r.json();
      if (catalog.version !== 2 || !catalog.ready || !catalog.tracks?.length) throw Error('The recording is unavailable.');
      for (const t of catalog.tracks) {
        if (!Number.isFinite(t.duration) || t.duration <= 0 || !Number.isSafeInteger(t.bytes) || t.bytes < 28 || !(/^[a-f0-9]{64}$/).test(t.sha256)) throw Error('Invalid audio catalog.');
        urlFor(t);
      }
      state.catalog = catalog;
      state.tracks = catalog.tracks;
      state.total = state.tracks.reduce((sum, t) => sum + t.duration, 0);
      const saved = read('progress', {});
      state.positions = saved.positions || {};
      state.index = Math.max(0, state.tracks.findIndex(t => t.id === saved.last));
      state.marks = read('marks', []);
      const rate = read('rate', 1);
      speed(rates.includes(rate) ? rate : 1);
      $('librarySummary').textContent = state.tracks.length + ' tracks · ' + hours(state.total) + ' · ' + bytes(catalog.total_bytes);
      $('encodingNote').textContent = catalog.encoding_note || 'Stereo MP3';
      await scanCache();
      state.profile = await device.profile();
      if (device.locked(state.profile)) pinPanel('enter');
      else await restore();
    } catch (e) {
      $('startMessage').textContent = e.message || 'Could not open the player. Check the connection and device storage.';
      $('reload').hidden = false;
      screenFor('startup');
    }
  }
  $('reload').onclick = () => location.reload();
  $('play').onclick = () => audio.paused ? play() : audio.pause();
  $('previous').onclick = () => load(state.index - 1, true, 0);
  $('next').onclick = () => load(state.index + 1, true, 0);
  $('restartChapter').onclick = () => restart(false);
  $('startBook').onclick = () => restart(true);
  hold('rewind', -1);
  hold('forward', 1);
  window.addEventListener('blur', endHold);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      endHold();
      savePosition(true);
    } else tick();
  });
  window.addEventListener('pagehide', () => savePosition(true));
  $('seek').oninput = () => jump(Number($('seek').value));
  audio.ontimeupdate = () => {
    if (!state.loading && state.current) {
      tick();
      updateTime();
      savePosition();
    }
  };
  audio.onplay = updatePlay;
  audio.onpause = () => {
    updatePlay();
    savePosition(true);
  };
  audio.onended = () => {
    if (!state.current || state.loading) return;
    savePosition(true);
    if (state.sleep === 'end') {
      timer(null);
      status('Sleep timer · chapter finished');
    } else if (state.index < state.tracks.length - 1) load(state.index + 1, true, 0);
    else {
      updatePlay();
      status(state.catalog.complete === false ? 'End of available audio' : 'Book finished');
    }
  };
  audio.onerror = () => {
    if (!state.loading && state.current) {
      state.failed = {
        index: state.index,
        position: audio.currentTime,
        autoplay: true
      };
      status('Playback stopped. Tap retry.', true);
      controlState();
    }
  };
  $('chaptersButton').onclick = () => chapters('all');
  $('marksButton').onclick = marks;
  $('speedButton').onclick = () => {
    tools('Playback speed');
    rates.forEach(rate => choice(rate === 1 ? '1× · Normal' : rate + '×', () => {
      speed(rate);
      save('rate', rate);
    }, state.rate === rate));
  };
  $('sleepButton').onclick = () => {
    tools('Sleep timer');
    choice('Off', () => timer(null), !state.sleep);
    choice('End of chapter', () => timer('end'), state.sleep === 'end');
    for (const min of [10, 15, 30, 45, 60]) choice(min + ' minutes', () => timer(Date.now() + min * 60000));
  };
  $('menuButton').onclick = () => show('menuDialog');
  document.querySelectorAll('dialog .close').forEach(b => b.onclick = () => b.closest('dialog').close());
  document.querySelectorAll('dialog').forEach(d => d.onclick = e => {
    if (e.target === d) d.close();
  });
  document.querySelectorAll('[data-part]').forEach(b => b.onclick = () => chapters(b.dataset.part));
  $('unlockForm').onsubmit = async e => {
    e.preventDefault();
    const button = e.submitter || $('unlockForm').querySelector('button');
    if (button.disabled) return;
    button.disabled = $('backToPlayer').disabled = true;
    $('unlockError').textContent = '';
    try {
      await unlock($('unlockCode').value);
    } catch (error) {
      $('unlockError').textContent = error.message;
    } finally {
      button.disabled = $('backToPlayer').disabled = false;
    }
  };
  $('addLink').onclick = () => {
    $('menuDialog').close();
    requestLink();
  };
  $('backToPlayer').onclick = returnToPlayer;
  $('setupPin').onclick = () => {
    audio.pause();
    $('menuDialog').close();
    pinPanel('set');
  };
  $('lockPlayer').onclick = () => leave(false);
  $('forget').onclick = () => leave(true);
  $('saveCurrent').onclick = () => state.saved.has(track().id) ? show('menuDialog') : saveOffline(false);
  $('saveAll').onclick = () => saveOffline(true);
  $('cancelSave').onclick = () => state.cancel?.abort();
  $('downloadCurrent').onclick = () => {
    if (!state.current) return;
    const t = track(),
      a = document.createElement('a');
    a.href = state.current.url;
    a.download = `Taliesin_part_${t.book}_chapter_${String(t.chapter).padStart(2,'0')}.mp3`;
    document.body.append(a);
    a.click();
    a.remove();
  };
  $('clearOffline').onclick = async () => {
    if (!confirm('Remove offline audio from this device? Your listening position will stay saved.')) return;
    stopPrefetch();
    try {
      await caches.delete(CACHE);
      await caches.delete(CACHE + '-pieces');
      await scanCache();
      controlState();
      $('downloadStatus').textContent = 'Saved audio removed.';
    } catch {
      $('downloadStatus').textContent = 'Could not remove saved audio.';
    }
  };
  if (navigator.mediaSession) {
    const handlers = {
      play,
      pause: () => audio.pause(),
      seekbackward: () => seek(-10),
      seekforward: () => seek(10),
      previoustrack: () => load(state.index - 1, true, 0),
      nexttrack: () => load(state.index + 1, true, 0),
      seekto: e => jump(e.seekTime)
    };
    for (const [name, fn] of Object.entries(handlers)) {
      try {
        navigator.mediaSession.setActionHandler(name, e => {
          if (!$('player').hidden) fn(e);
        });
      } catch {}
    }
  }
  window.addEventListener('online', () => {
    if (!$('player').hidden) retry();
    else if (!$('reload').hidden) location.reload();
  });
  init();
})();
