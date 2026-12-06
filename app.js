/* Ma Musique — lecteur de musique personnel, sans pub.
   Les fichiers restent sur l'appareil (IndexedDB du navigateur) : rien n'est envoyé en ligne. */
'use strict';

/* ================= Base de données locale ================= */
const DB_NAME = 'ma-musique';
let db;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      d.createObjectStore('tracks', { keyPath: 'id', autoIncrement: true });
      d.createObjectStore('files');
      d.createObjectStore('playlists', { keyPath: 'id', autoIncrement: true });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function run(stores, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let result;
    const ret = fn(t, v => { result = v; });
    if (ret && 'onsuccess' in ret) ret.onsuccess = () => { result = ret.result; };
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transaction annulée'));
  });
}
const getAll = store => run(store, 'readonly', t => t.objectStore(store).getAll());
const getFile = id => run('files', 'readonly', t => t.objectStore('files').get(id));
const putRow = (store, row) => run(store, 'readwrite', t => t.objectStore(store).put(row));

function addTrack(meta, file) {
  return run(['tracks', 'files'], 'readwrite', (t, set) => {
    const r = t.objectStore('tracks').add(meta);
    r.onsuccess = () => { set(r.result); t.objectStore('files').put(file, r.result); };
  });
}
function deleteTrackDB(id) {
  return run(['tracks', 'files'], 'readwrite', t => {
    t.objectStore('tracks').delete(id);
    t.objectStore('files').delete(id);
  });
}

/* ================= Lecture des tags (ID3) ================= */
function syncsafe(b, i) { return ((b[i] & 0x7f) << 21) | ((b[i + 1] & 0x7f) << 14) | ((b[i + 2] & 0x7f) << 7) | (b[i + 3] & 0x7f); }
function u32(b, i) { return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0; }
function unsync(b) {
  const out = new Uint8Array(b.length); let j = 0;
  for (let i = 0; i < b.length; i++) { out[j++] = b[i]; if (b[i] === 0xff && b[i + 1] === 0) i++; }
  return out.subarray(0, j);
}
function decode(bytes, enc) {
  try {
    let label = 'iso-8859-1';
    if (enc === 3) label = 'utf-8';
    else if (enc === 2) label = 'utf-16be';
    else if (enc === 1) {
      if (bytes[0] === 0xfe && bytes[1] === 0xff) { label = 'utf-16be'; bytes = bytes.subarray(2); }
      else if (bytes[0] === 0xff && bytes[1] === 0xfe) { label = 'utf-16le'; bytes = bytes.subarray(2); }
      else label = 'utf-16le';
    }
    return new TextDecoder(label).decode(bytes);
  } catch { return ''; }
}
function textFrame(data) {
  const s = decode(data.subarray(1), data[0]);
  return (s.split('\u0000').find(x => x.trim()) || '').trim();
}
function picFrame(data, ver) {
  const enc = data[0]; let i = 1; let mime = '';
  if (ver === 2) { mime = String.fromCharCode(data[1], data[2], data[3]).toLowerCase() === 'png' ? 'image/png' : 'image/jpeg'; i = 4; }
  else { while (i < data.length && data[i] !== 0) mime += String.fromCharCode(data[i++]); i++; }
  i++; // type d'image
  if (enc === 1 || enc === 2) { while (i + 1 < data.length && !(data[i] === 0 && data[i + 1] === 0)) i += 2; i += 2; }
  else { while (i < data.length && data[i] !== 0) i++; i++; }
  const img = data.slice(i);
  if (img.length < 32) return null;
  if (!mime.includes('/')) mime = img[0] === 0x89 ? 'image/png' : 'image/jpeg';
  return new Blob([img], { type: mime });
}
async function readTags(file) {
  const tags = {};
  try {
    const h = new Uint8Array(await file.slice(0, 10).arrayBuffer());
    if (h[0] !== 0x49 || h[1] !== 0x44 || h[2] !== 0x33) return tags; // pas de tag "ID3"
    const ver = h[3], flags = h[5], size = syncsafe(h, 6);
    let b = new Uint8Array(await file.slice(10, 10 + Math.min(size, 12e6)).arrayBuffer());
    if ((flags & 0x80) && ver < 4) b = unsync(b);
    let p = 0;
    if (flags & 0x40) p = ver === 4 ? syncsafe(b, 0) : u32(b, 0) + 4;
    const idLen = ver === 2 ? 3 : 4, hdr = ver === 2 ? 6 : 10;
    while (p + hdr < b.length) {
      const id = String.fromCharCode(...b.subarray(p, p + idLen));
      if (!/^[A-Z0-9]{3,4}$/.test(id)) break;
      const fsize = ver === 2 ? (b[p + 3] << 16) | (b[p + 4] << 8) | b[p + 5] : ver === 4 ? syncsafe(b, p + 4) : u32(b, p + 4);
      if (fsize <= 0) break;
      const start = p + hdr;
      let data = b.subarray(start, start + fsize);
      p = start + fsize;
      if (ver === 4) { const f = b[start - 1]; if (f & 0x02) data = unsync(data); if (f & 0x01) data = data.subarray(4); }
      switch (id) {
        case 'TIT2': case 'TT2': tags.title = textFrame(data); break;
        case 'TPE1': case 'TP1': tags.artist = textFrame(data); break;
        case 'TPE2': case 'TP2': tags.albumArtist = textFrame(data); break;
        case 'TALB': case 'TAL': tags.album = textFrame(data); break;
        case 'TRCK': case 'TRK': tags.track = parseInt(textFrame(data), 10) || 0; break;
        case 'TYER': case 'TDRC': case 'TYE': tags.year = textFrame(data).slice(0, 4); break;
        case 'APIC': case 'PIC': if (!tags.cover) tags.cover = picFrame(data, ver); break;
      }
    }
  } catch (e) { console.warn('Tags illisibles', file.name, e); }
  return tags;
}
function fromFilename(name) {
  let base = name.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
  base = base.replace(/^\d{1,3}\s*[-.]?\s+/, '');
  const parts = base.split(/\s+-\s+/);
  return parts.length >= 2 ? { artist: parts[0].trim(), title: parts.slice(1).join(' - ').trim() } : { title: base };
}
function getDuration(file) {
  return new Promise(resolve => {
    const a = new Audio(); const url = URL.createObjectURL(file);
    const done = d => { URL.revokeObjectURL(url); a.src = ''; resolve(isFinite(d) ? d : 0); };
    const timer = setTimeout(() => done(0), 8000);
    a.preload = 'metadata';
    a.onloadedmetadata = () => { clearTimeout(timer); done(a.duration); };
    a.onerror = () => { clearTimeout(timer); done(0); };
    a.src = url;
  });
}

/* ================= État ================= */
const $ = s => document.querySelector(s);
const audio = $('#audio');
const state = {
  tracks: [], byId: new Map(), playlists: [],
  view: 'songs', detail: null, query: '',
  queue: [], qi: -1, shuffle: false, repeat: 'off', current: null, audioURL: null
};
const coverCache = new Map();
const DEFAULT_COVER = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2d2547"/><stop offset="1" stop-color="#4a2240"/></linearGradient></defs><rect width="100" height="100" fill="url(#g)"/><path d="M42 30v30.5A9 9 0 1 0 48 69V42h16v-12z" fill="#ffffff" fill-opacity=".55"/></svg>');

function coverURL(t) {
  if (!t || !t.cover) return DEFAULT_COVER;
  if (!coverCache.has(t.id)) coverCache.set(t.id, URL.createObjectURL(t.cover));
  return coverCache.get(t.id);
}
const norm = s => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const fmt = s => { if (!isFinite(s) || s <= 0) return '0:00'; s = Math.round(s); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const collator = new Intl.Collator('fr', { sensitivity: 'base', numeric: true });
const UNKNOWN_ARTIST = 'Artiste inconnu', UNKNOWN_ALBUM = 'Album inconnu';
const artistOf = t => t.artist || UNKNOWN_ARTIST;
const albumOf = t => t.album || UNKNOWN_ALBUM;
const albumKey = t => (t.albumArtist || artistOf(t)) + '\u0001' + albumOf(t);

function toast(msg, ms = 2200) {
  const el = $('#toast'); el.textContent = msg; el.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove('show'), ms);
}

/* ================= Icônes ================= */
const I = {
  play: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>',
  prev: '<svg viewBox="0 0 24 24"><path d="M6 6h2v12H6zm3.5 6L18 18V6z"/></svg>',
  next: '<svg viewBox="0 0 24 24"><path d="M16 6h2v12h-2zM6 18l8.5-6L6 6z"/></svg>',
  shuffle: '<svg viewBox="0 0 24 24"><path d="M14 4h6v6l-2.3-2.3-3.8 3.8-1.4-1.4 3.8-3.8zM4 18.6 16.6 6l1.4 1.4L5.4 20zM13.4 14.8l1.4-1.4 2.9 2.9L20 14v6h-6l2.3-2.3z"/></svg>',
  repeat: '<svg viewBox="0 0 24 24"><path d="M7 7h10v3l4-4-4-4v3H5v6h2zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2z"/></svg>',
  more: '<svg viewBox="0 0 24 24"><path d="M12 7a2 2 0 1 1 0-4 2 2 0 0 1 0 4zm0 7a2 2 0 1 1 0-4 2 2 0 0 1 0 4zm0 7a2 2 0 1 1 0-4 2 2 0 0 1 0 4z"/></svg>',
  back: '<svg viewBox="0 0 24 24"><path d="M15.4 7.4 14 6l-6 6 6 6 1.4-1.4L10.8 12z"/></svg>'
};
$('#prevBtn').innerHTML = I.prev;
$('#nextBtn').innerHTML = I.next;
$('#shuffleBtn').innerHTML = I.shuffle;

/* ================= Rendu ================= */
const main = $('#main');

function filterTracks(list) {
  const q = norm(state.query).trim();
  if (!q) return list;
  const words = q.split(/\s+/);
  return list.filter(t => {
    const hay = norm(`${t.title} ${t.artist} ${t.album} ${t.albumArtist || ''}`);
    return words.every(w => hay.includes(w));
  });
}
const sortByTitle = list => [...list].sort((a, b) => collator.compare(a.title, b.title));

function render() {
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.view === state.view && !state.detail));
  main.innerHTML = '';
  if (!state.tracks.length && state.view !== 'playlists') return renderEmpty();
  if (state.detail) return renderDetail();
  ({ songs: renderSongs, artists: renderArtists, albums: renderAlbums, playlists: renderPlaylists })[state.view]();
  renderFooter();
}

function renderEmpty() {
  main.innerHTML = `
    <div class="empty">
      <div class="big">🎧</div>
      <h2>Ta bibliothèque est vide</h2>
      <p>Ajoute tes fichiers audio (MP3, M4A, FLAC…). Ils restent stockés uniquement sur cet appareil : rien n'est mis en ligne.</p>
      <button class="btn primary" type="button" id="emptyImport">Ajouter de la musique</button>
      <ul>
        <li><b>iPhone / iPad :</b> choisis tes fichiers depuis l'app <i>Fichiers</i> (iCloud Drive, etc.).</li>
        <li><b>Android :</b> choisis-les depuis le dossier <i>Musique</i> ou <i>Téléchargements</i>.</li>
        <li><b>PC / Mac :</b> tu peux aussi glisser-déposer des fichiers ou un dossier entier sur la page.</li>
      </ul>
    </div>`;
  $('#emptyImport').onclick = () => $('#fileInput').click();
}

function secHead(title, count, list) {
  const h = document.createElement('div');
  h.className = 'sec-head';
  h.innerHTML = `<h2>${esc(title)}<span class="count">${count}</span></h2>`;
  if (list && list.length) {
    const play = button('btn primary', I.play + '<span>Tout lire</span>', () => playList(list, 0));
    const shuf = button('btn ghost', I.shuffle + '<span>Aléatoire</span>', () => playList(list, 0, true));
    h.append(play, shuf);
  }
  return h;
}
function button(cls, html, onclick) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = cls; b.innerHTML = html; b.onclick = onclick;
  return b;
}

function trackList(list, ctx = {}) {
  const ul = document.createElement('ul');
  ul.className = 'tracks';
  const frag = document.createDocumentFragment();
  list.forEach((t, i) => {
    const li = document.createElement('li');
    li.className = 'track' + (state.current && state.current.id === t.id ? ' playing' : '');
    li.dataset.id = t.id;
    li.innerHTML = `
      <img loading="lazy" src="${coverURL(t)}" alt="">
      <div class="t-main"><div class="t-title">${esc(t.title)}</div><div class="t-sub">${esc(artistOf(t))} · ${esc(albumOf(t))}</div></div>
      <div class="t-dur">${fmt(t.duration)}</div>`;
    const more = button('more', I.more, e => { e.stopPropagation(); trackMenu(t, ctx); });
    more.title = 'Options';
    li.append(more);
    li.onclick = () => playList(list, i);
    frag.append(li);
  });
  ul.append(frag);
  return ul;
}

function renderSongs() {
  const list = filterTracks(sortByTitle(state.tracks));
  main.append(secHead(state.query ? 'Résultats' : 'Titres', list.length, list));
  if (!list.length) return main.insertAdjacentHTML('beforeend', `<div class="empty"><p>Aucun résultat pour « ${esc(state.query)} ».</p></div>`);
  main.append(trackList(list));
}

function groupBy(keyFn) {
  const m = new Map();
  for (const t of state.tracks) {
    const k = keyFn(t);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(t);
  }
  return m;
}
function card(img, title, sub, onclick, round) {
  const c = document.createElement('button');
  c.type = 'button'; c.className = 'card' + (round ? ' round' : '');
  c.innerHTML = `${img ? `<img loading="lazy" src="${img}" alt="">` : '<div class="ph">♪</div>'}<div class="c-title">${esc(title)}</div><div class="c-sub">${esc(sub)}</div>`;
  c.onclick = onclick;
  return c;
}

function renderArtists() {
  const q = norm(state.query);
  const groups = [...groupBy(artistOf)].filter(([name]) => norm(name).includes(q)).sort((a, b) => collator.compare(a[0], b[0]));
  main.append(secHead('Artistes', groups.length));
  const g = document.createElement('div'); g.className = 'grid';
  for (const [name, list] of groups) {
    const withCover = list.find(t => t.cover);
    g.append(card(coverURL(withCover), name, `${list.length} titre${list.length > 1 ? 's' : ''}`, () => openDetail('artist', name), true));
  }
  main.append(g);
}

function renderAlbums() {
  const q = norm(state.query);
  const groups = [...groupBy(albumKey)].filter(([k]) => norm(k.replace('\u0001', ' ')).includes(q))
    .sort((a, b) => collator.compare(a[0].split('\u0001')[1], b[0].split('\u0001')[1]));
  main.append(secHead('Albums', groups.length));
  const g = document.createElement('div'); g.className = 'grid';
  for (const [key, list] of groups) {
    const [artist, album] = key.split('\u0001');
    g.append(card(coverURL(list.find(t => t.cover)), album, artist, () => openDetail('album', key)));
  }
  main.append(g);
}

function renderPlaylists() {
  const q = norm(state.query);
  const pls = state.playlists.filter(p => norm(p.name).includes(q)).sort((a, b) => collator.compare(a.name, b.name));
  const h = secHead('Playlists', pls.length);
  h.append(button('btn primary', '<span>+ Nouvelle playlist</span>', () => newPlaylist()));
  main.append(h);
  if (!pls.length) return main.insertAdjacentHTML('beforeend', '<div class="empty"><p>Aucune playlist pour l\'instant. Crée-en une, puis ajoute des titres avec le bouton ⋮ à côté de chaque morceau.</p></div>');
  const g = document.createElement('div'); g.className = 'grid';
  for (const p of pls) {
    const first = p.trackIds.map(id => state.byId.get(id)).find(t => t && t.cover);
    g.append(card(first ? coverURL(first) : null, p.name, `${p.trackIds.length} titre${p.trackIds.length > 1 ? 's' : ''}`, () => openDetail('playlist', p.id)));
  }
  main.append(g);
}

function openDetail(type, key) { state.detail = { type, key }; render(); window.scrollTo(0, 0); }

function renderDetail() {
  const { type, key } = state.detail;
  let list = [], title = '', sub = '', kind = '', pl = null;
  if (type === 'artist') {
    list = state.tracks.filter(t => artistOf(t) === key)
      .sort((a, b) => collator.compare(albumOf(a), albumOf(b)) || (a.track || 0) - (b.track || 0) || collator.compare(a.title, b.title));
    title = key; kind = 'Artiste';
  } else if (type === 'album') {
    list = state.tracks.filter(t => albumKey(t) === key).sort((a, b) => (a.track || 0) - (b.track || 0) || collator.compare(a.title, b.title));
    const [artist, album] = key.split('\u0001'); title = album; kind = 'Album';
    const year = list.find(t => t.year)?.year;
    sub = artist + (year ? ' · ' + year : '') + ' · ';
  } else {
    pl = state.playlists.find(p => p.id === key);
    if (!pl) { state.detail = null; return render(); }
    list = pl.trackIds.map(id => state.byId.get(id)).filter(Boolean);
    title = pl.name; kind = 'Playlist';
  }
  const total = list.reduce((s, t) => s + (t.duration || 0), 0);
  sub += `${list.length} titre${list.length > 1 ? 's' : ''}` + (total ? ` · ${Math.round(total / 60)} min` : '');

  main.append(button('back', I.back + 'Retour', () => { state.detail = null; render(); }));
  const head = document.createElement('div');
  head.className = 'detail-head' + (type === 'artist' ? ' round' : '');
  head.innerHTML = `<img src="${coverURL(list.find(t => t.cover))}" alt=""><div class="meta"><div class="kind">${kind}</div><h2>${esc(title)}</h2><div class="sub">${esc(sub)}</div><div class="actions"></div></div>`;
  const actions = head.querySelector('.actions');
  if (list.length) {
    actions.append(button('btn primary', I.play + '<span>Lecture</span>', () => playList(list, 0)));
    actions.append(button('btn ghost', I.shuffle + '<span>Aléatoire</span>', () => playList(list, 0, true)));
  }
  if (pl) {
    actions.append(button('btn ghost', '<span>Renommer</span>', () => renamePlaylist(pl)));
    actions.append(button('btn ghost', '<span>Supprimer</span>', () => deletePlaylist(pl)));
  }
  main.append(head);
  main.append(trackList(filterTracks(list), pl ? { playlist: pl } : {}));
}

function renderFooter() {
  if (state.detail) return;
  const div = document.createElement('div');
  div.className = 'foot-info';
  const n = state.tracks.length;
  const label = document.createElement('span');
  label.textContent = `${n} titre${n > 1 ? 's' : ''}`;
  div.append(label);
  navigator.storage?.estimate?.().then(est => {
    if (est?.usage) label.textContent += ` · ${(est.usage / 1048576).toFixed(0)} Mo utilisés sur cet appareil`;
  }).catch(() => {});
  if (n) div.append(' · ', button('', 'Tout effacer', clearAll));
  main.append(div);
}

/* ================= Menus (feuilles d'action) ================= */
const sheet = $('#sheet');
sheet.addEventListener('click', e => { if (e.target === sheet) sheet.close(); });

function openSheet(title, sub, items) {
  sheet.innerHTML = `<div class="sheet-head">${esc(title)}</div>${sub ? `<div class="sheet-sub">${esc(sub)}</div>` : ''}<div class="sheet-list"></div>`;
  const listEl = sheet.querySelector('.sheet-list');
  for (const it of items) {
    listEl.append(button('sheet-item' + (it.danger ? ' danger' : ''), esc(it.label), () => { sheet.close(); it.action(); }));
  }
  sheet.showModal();
}
function openForm(title, fields, onSave, saveLabel = 'Enregistrer') {
  sheet.innerHTML = `<div class="sheet-head">${esc(title)}</div><form class="sheet-form" method="dialog"></form>`;
  const form = sheet.querySelector('form');
  for (const f of fields) {
    form.insertAdjacentHTML('beforeend', `<label>${esc(f.label)}<input name="${f.name}" value="${esc(f.value || '')}" ${f.type ? `type="${f.type}"` : ''}></label>`);
  }
  form.insertAdjacentHTML('beforeend', `<div class="row"><button type="button" class="btn ghost" data-cancel>Annuler</button><button class="btn primary" type="submit">${esc(saveLabel)}</button></div>`);
  form.querySelector('[data-cancel]').onclick = () => sheet.close();
  form.onsubmit = e => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    sheet.close(); onSave(data);
  };
  sheet.showModal();
  setTimeout(() => form.querySelector('input')?.focus(), 50);
}
function confirmSheet(title, sub, label, action) {
  openSheet(title, sub, [{ label, danger: true, action }, { label: 'Annuler', action: () => {} }]);
}

function trackMenu(t, ctx) {
  const items = [
    { label: '▶  Lire maintenant', action: () => playList([t], 0) },
    { label: '⤵  Lire ensuite', action: () => { insertInQueue(t, true); } },
    { label: '＋  Ajouter à la file d\'attente', action: () => { insertInQueue(t, false); } },
    { label: '♫  Ajouter à une playlist', action: () => choosePlaylist(t) },
    { label: '👤  Voir l\'artiste', action: () => { state.view = 'artists'; openDetail('artist', artistOf(t)); } },
    { label: '💿  Voir l\'album', action: () => { state.view = 'albums'; openDetail('album', albumKey(t)); } },
    { label: '✎  Modifier les infos', action: () => editTrack(t) }
  ];
  if (ctx.playlist) items.push({ label: '−  Retirer de cette playlist', action: () => removeFromPlaylist(ctx.playlist, t) });
  items.push({ label: '🗑  Supprimer de la bibliothèque', danger: true, action: () => confirmSheet('Supprimer ce titre ?', t.title, 'Supprimer', () => deleteTrack(t)) });
  openSheet(t.title, `${artistOf(t)} · ${albumOf(t)}`, items);
}

function editTrack(t) {
  openForm('Modifier les infos', [
    { name: 'title', label: 'Titre', value: t.title },
    { name: 'artist', label: 'Artiste', value: t.artist },
    { name: 'album', label: 'Album', value: t.album },
    { name: 'track', label: 'N° de piste', value: t.track || '', type: 'number' }
  ], async d => {
    t.title = d.title.trim() || t.title;
    t.artist = d.artist.trim();
    t.album = d.album.trim();
    t.track = parseInt(d.track, 10) || 0;
    await putRow('tracks', t);
    if (state.current?.id === t.id) updateNowPlaying();
    render(); toast('Infos mises à jour');
  });
}

/* ================= Playlists ================= */
function newPlaylist(thenAdd) {
  openForm('Nouvelle playlist', [{ name: 'name', label: 'Nom', value: '' }], async d => {
    const name = d.name.trim(); if (!name) return;
    const p = { name, trackIds: thenAdd ? [thenAdd.id] : [], created: Date.now() };
    p.id = await putRow('playlists', p);
    state.playlists.push(p);
    toast(thenAdd ? `Ajouté à « ${name} »` : `Playlist « ${name} » créée`);
    render();
  }, 'Créer');
}
function choosePlaylist(t) {
  const items = state.playlists.slice().sort((a, b) => collator.compare(a.name, b.name)).map(p => ({
    label: p.name + (p.trackIds.includes(t.id) ? '  ✓' : ''),
    action: async () => {
      if (p.trackIds.includes(t.id)) return toast('Déjà dans cette playlist');
      p.trackIds.push(t.id); await putRow('playlists', p);
      toast(`Ajouté à « ${p.name} »`); render();
    }
  }));
  items.unshift({ label: '＋  Nouvelle playlist…', action: () => newPlaylist(t) });
  openSheet('Ajouter à une playlist', t.title, items);
}
async function removeFromPlaylist(p, t) {
  p.trackIds = p.trackIds.filter(id => id !== t.id);
  await putRow('playlists', p); render(); toast('Retiré de la playlist');
}
function renamePlaylist(p) {
  openForm('Renommer la playlist', [{ name: 'name', label: 'Nom', value: p.name }], async d => {
    if (!d.name.trim()) return;
    p.name = d.name.trim(); await putRow('playlists', p); render();
  });
}
function deletePlaylist(p) {
  confirmSheet('Supprimer cette playlist ?', 'Les titres restent dans ta bibliothèque.', 'Supprimer', async () => {
    await run('playlists', 'readwrite', t => t.objectStore('playlists').delete(p.id));
    state.playlists = state.playlists.filter(x => x !== p);
    state.detail = null; render(); toast('Playlist supprimée');
  });
}

/* ================= Import ================= */
const AUDIO_EXT = /\.(mp3|m4a|aac|flac|ogg|oga|opus|wav|webm|mp4)$/i;

async function importFiles(files) {
  files = [...files].filter(f => f.type.startsWith('audio/') || AUDIO_EXT.test(f.name));
  if (!files.length) return toast('Aucun fichier audio trouvé');
  try { await navigator.storage?.persist?.(); } catch {}
  const seen = new Set(state.tracks.map(t => t.fileName + '|' + t.size));
  let added = 0, skipped = 0, failed = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    toast(`Import ${i + 1}/${files.length}…`, 60000);
    if (seen.has(f.name + '|' + f.size)) { skipped++; continue; }
    try {
      const tags = await readTags(f);
      const guess = fromFilename(f.name);
      const meta = {
        title: tags.title || guess.title || f.name,
        artist: tags.artist || guess.artist || '',
        albumArtist: tags.albumArtist || '',
        album: tags.album || '',
        track: tags.track || 0,
        year: tags.year || '',
        cover: tags.cover || null,
        duration: await getDuration(f),
        fileName: f.name, size: f.size, type: f.type || 'audio/mpeg',
        added: Date.now()
      };
      const blob = new Blob([f], { type: meta.type });
      meta.id = await addTrack(meta, blob);
      state.tracks.push(meta); state.byId.set(meta.id, meta); seen.add(f.name + '|' + f.size);
      added++;
    } catch (e) {
      console.error(e); failed++;
      if (e && e.name === 'QuotaExceededError') { toast('Plus assez d\'espace sur l\'appareil', 4000); break; }
    }
  }
  let msg = `${added} titre${added > 1 ? 's' : ''} ajouté${added > 1 ? 's' : ''}`;
  if (skipped) msg += ` · ${skipped} déjà présent${skipped > 1 ? 's' : ''}`;
  if (failed) msg += ` · ${failed} erreur${failed > 1 ? 's' : ''}`;
  toast(msg, 3500);
  render();
}

$('#importBtn').onclick = () => $('#fileInput').click();
$('#fileInput').onchange = e => { importFiles(e.target.files); e.target.value = ''; };

// Glisser-déposer (PC / Mac), y compris des dossiers
const drop = $('#drop'); let dragDepth = 0;
window.addEventListener('dragenter', e => { if (e.dataTransfer?.types?.includes('Files')) { dragDepth++; drop.classList.add('show'); } });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; drop.classList.remove('show'); } });
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', async e => {
  e.preventDefault(); dragDepth = 0; drop.classList.remove('show');
  const items = [...(e.dataTransfer.items || [])];
  const entries = items.map(i => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  if (!entries.length) return importFiles(e.dataTransfer.files);
  const files = [];
  const walk = entry => new Promise(res => {
    if (entry.isFile) entry.file(f => { files.push(f); res(); }, () => res());
    else if (entry.isDirectory) {
      const reader = entry.createReader(); const all = [];
      const readBatch = () => reader.readEntries(async batch => {
        if (!batch.length) { for (const en of all) await walk(en); return res(); }
        all.push(...batch); readBatch();
      }, () => res());
      readBatch();
    } else res();
  });
  for (const en of entries) await walk(en);
  importFiles(files);
});

/* ================= Suppression ================= */
async function deleteTrack(t) {
  await deleteTrackDB(t.id);
  state.tracks = state.tracks.filter(x => x.id !== t.id);
  state.byId.delete(t.id);
  if (coverCache.has(t.id)) { URL.revokeObjectURL(coverCache.get(t.id)); coverCache.delete(t.id); }
  for (const p of state.playlists) if (p.trackIds.includes(t.id)) { p.trackIds = p.trackIds.filter(id => id !== t.id); await putRow('playlists', p); }
  const qpos = state.queue.indexOf(t.id);
  if (qpos !== -1) {
    state.queue.splice(qpos, 1);
    if (qpos < state.qi) state.qi--;
    else if (qpos === state.qi) { state.qi--; if (state.queue.length) next(); else stop(); }
  }
  render(); toast('Titre supprimé');
}
function clearAll() {
  confirmSheet('Tout effacer ?', 'Tous les titres et playlists stockés sur cet appareil seront supprimés.', 'Tout effacer', async () => {
    stop();
    await run(['tracks', 'files', 'playlists'], 'readwrite', t => { ['tracks', 'files', 'playlists'].forEach(s => t.objectStore(s).clear()); });
    coverCache.forEach(u => URL.revokeObjectURL(u)); coverCache.clear();
    state.tracks = []; state.byId.clear(); state.playlists = []; state.detail = null;
    render(); toast('Bibliothèque effacée');
  });
}

/* ================= Lecteur ================= */
const playBtn = $('#playBtn'), seek = $('#seek'), vol = $('#vol');

function shuffled(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
function playList(list, index, forceShuffle) {
  if (!list.length) return;
  if (forceShuffle) { state.shuffle = true; savePrefs(); updateModeButtons(); }
  let ids = list.map(t => t.id);
  if (state.shuffle) {
    const first = forceShuffle ? ids[Math.floor(Math.random() * ids.length)] : ids[index];
    ids = [first, ...shuffled(ids.filter(id => id !== first))];
    index = 0;
  }
  state.queue = ids; state.qi = index;
  loadAndPlay();
}
function insertInQueue(t, asNext) {
  if (!state.queue.length) return playList([t], 0);
  if (asNext) state.queue.splice(state.qi + 1, 0, t.id); else state.queue.push(t.id);
  toast(asNext ? 'Sera lu ensuite' : 'Ajouté à la file d\'attente');
}

async function loadAndPlay() {
  const id = state.queue[state.qi];
  const t = state.byId.get(id);
  if (!t) return next();
  const blob = await getFile(id);
  if (!blob) { toast('Fichier introuvable'); return; }
  if (state.audioURL) URL.revokeObjectURL(state.audioURL);
  state.audioURL = URL.createObjectURL(blob);
  state.current = t;
  audio.src = state.audioURL;
  try { await audio.play(); } catch (e) { console.warn(e); }
  updateNowPlaying(); publishNow();
  document.querySelectorAll('.track').forEach(li => li.classList.toggle('playing', +li.dataset.id === t.id));
}

function updateNowPlaying() {
  const t = state.current; if (!t) return;
  $('#player').classList.remove('hidden');
  $('#pCover').src = coverURL(t);
  $('#pTitle').textContent = t.title;
  $('#pArtist').textContent = artistOf(t);
  document.title = `${t.title} · ${artistOf(t)}`;
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.title, artist: artistOf(t), album: albumOf(t),
      artwork: [{ src: coverURL(t), sizes: '512x512', type: t.cover?.type || 'image/svg+xml' }]
    });
  }
}
function stop() {
  audio.pause(); audio.removeAttribute('src'); audio.load();
  if (state.audioURL) URL.revokeObjectURL(state.audioURL);
  state.audioURL = null; state.current = null; state.queue = []; state.qi = -1;
  $('#player').classList.add('hidden'); document.title = 'Ma Musique';
}
function next(fromEnded) {
  if (!state.queue.length) return;
  if (state.qi + 1 < state.queue.length) state.qi++;
  else if (state.repeat === 'all') state.qi = 0;
  else { if (fromEnded) { audio.currentTime = 0; audio.pause(); } return; }
  loadAndPlay();
}
function prev() {
  if (audio.currentTime > 3 || state.qi <= 0) { audio.currentTime = 0; return; }
  state.qi--; loadAndPlay();
}
function togglePlay() {
  if (!state.current) { if (state.tracks.length) playList(sortByTitle(state.tracks), 0); return; }
  audio.paused ? audio.play() : audio.pause();
}

playBtn.onclick = togglePlay;
$('#nextBtn').onclick = () => next();
$('#prevBtn').onclick = prev;
$('#shuffleBtn').onclick = () => {
  state.shuffle = !state.shuffle;
  if (state.queue.length) { // remélange la suite de la file
    const rest = state.queue.slice(state.qi + 1);
    state.queue = [...state.queue.slice(0, state.qi + 1), ...(state.shuffle ? shuffled(rest) : rest)];
  }
  savePrefs(); updateModeButtons(); toast(state.shuffle ? 'Aléatoire activé' : 'Aléatoire désactivé');
};
$('#repeatBtn').onclick = () => {
  state.repeat = { off: 'all', all: 'one', one: 'off' }[state.repeat];
  savePrefs(); updateModeButtons();
  toast({ off: 'Répétition désactivée', all: 'Répéter la liste', one: 'Répéter ce titre' }[state.repeat]);
};
function updateModeButtons() {
  $('#shuffleBtn').classList.toggle('on', state.shuffle);
  const r = $('#repeatBtn');
  r.innerHTML = I.repeat + (state.repeat === 'one' ? '<span class="badge">1</span>' : '');
  r.classList.toggle('on', state.repeat !== 'off');
}

audio.addEventListener('play', () => { playBtn.innerHTML = I.pause; playBtn.title = 'Pause'; });
audio.addEventListener('pause', () => { playBtn.innerHTML = I.play; playBtn.title = 'Lecture'; });
audio.addEventListener('ended', () => {
  if (state.repeat === 'one') { audio.currentTime = 0; audio.play(); } else next(true);
});
let seeking = false;
function setFill(el) { el.style.setProperty('--p', (el.value - el.min) / (el.max - el.min) * 100 + '%'); }
audio.addEventListener('timeupdate', () => {
  if (seeking || !audio.duration) return;
  seek.value = audio.currentTime / audio.duration * 1000; setFill(seek);
  $('#tCur').textContent = fmt(audio.currentTime);
  $('#tDur').textContent = fmt(audio.duration);
  if ('mediaSession' in navigator && navigator.mediaSession.setPositionState) {
    try { navigator.mediaSession.setPositionState({ duration: audio.duration, position: audio.currentTime, playbackRate: 1 }); } catch {}
  }
});
audio.addEventListener('loadedmetadata', () => {
  $('#tDur').textContent = fmt(audio.duration);
  const t = state.current;
  if (t && !t.duration && audio.duration) { t.duration = audio.duration; putRow('tracks', t); }
});
seek.addEventListener('input', () => { seeking = true; setFill(seek); if (audio.duration) $('#tCur').textContent = fmt(seek.value / 1000 * audio.duration); });
seek.addEventListener('change', () => { if (audio.duration) audio.currentTime = seek.value / 1000 * audio.duration; seeking = false; });
vol.addEventListener('input', () => { audio.volume = +vol.value; setFill(vol); savePrefs(); });

if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  const h = (a, f) => { try { ms.setActionHandler(a, f); } catch {} };
  h('play', () => audio.play());
  h('pause', () => audio.pause());
  h('previoustrack', prev);
  h('nexttrack', () => next());
  h('seekto', d => { if (d.seekTime != null) audio.currentTime = d.seekTime; });
  h('seekbackward', d => { audio.currentTime = Math.max(0, audio.currentTime - (d.seekOffset || 10)); });
  h('seekforward', d => { audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + (d.seekOffset || 10)); });
}

document.addEventListener('keydown', e => {
  if (e.target.matches('input, textarea') || sheet.open) return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.code === 'ArrowRight' && e.shiftKey) next();
  else if (e.code === 'ArrowLeft' && e.shiftKey) prev();
  else if (e.key === '/') { e.preventDefault(); $('#search').focus(); }
});

function savePrefs() {
  localStorage.setItem('ma-musique-prefs', JSON.stringify({ shuffle: state.shuffle, repeat: state.repeat, volume: audio.volume }));
}
function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem('ma-musique-prefs') || '{}');
    state.shuffle = !!p.shuffle; state.repeat = p.repeat || 'off';
    if (p.volume != null) { audio.volume = p.volume; vol.value = p.volume; }
  } catch {}
  setFill(vol); setFill(seek); updateModeButtons();
  playBtn.innerHTML = I.play;
}

/* ================= Navigation & recherche ================= */
document.querySelectorAll('.tab').forEach(b => b.onclick = () => { state.view = b.dataset.view; state.detail = null; render(); window.scrollTo(0, 0); });
let searchTimer;
$('#search').addEventListener('input', e => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.query = e.target.value;
    // Une recherche depuis une fiche détail revient à la liste des titres
    if (state.query && state.detail) { state.detail = null; state.view = 'songs'; }
    render();
  }, 120);
});


/* ================= Pont avec Jarvis (même site) =================
   Jarvis (dossier jarvis/) peut demander ce qui joue et piloter la lecture.
   Tout passe par le navigateur (BroadcastChannel) : rien ne sort de l'appareil. */
const mmNorm = s => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const bridge = 'BroadcastChannel' in self ? new BroadcastChannel('ma-musique') : null;
let duckVol = null;
function nowInfo() {
  const t = state.current;
  return t ? { title: t.title, artist: artistOf(t), album: albumOf(t), playing: !audio.paused, vol: duckVol ?? audio.volume, count: state.tracks.length, at: Date.now() }
    : { playing: false, count: state.tracks.length, at: Date.now() };
}
function publishNow() {
  const info = nowInfo();
  try { localStorage.setItem('mm-now', JSON.stringify(info)); } catch {}
  bridge?.postMessage({ type: 'now', info });
}
// Cherche un titre / artiste / album ; renvoie la liste à jouer
function findMusic(q) {
  const nq = mmNorm(q); if (!nq) return null;
  const words = nq.split(' ');
  const T = state.tracks.map(t => ({ t, ti: mmNorm(t.title), ar: mmNorm(artistOf(t)), al: mmNorm(albumOf(t)) }));
  const byArtist = T.filter(x => x.ar && (x.ar === nq || x.ar.includes(nq) || (nq.includes(x.ar) && x.ar.length > 2)));
  const exact = T.find(x => x.ti === nq) || T.find(x => x.ti.includes(nq) && nq.length > 2);
  if (exact && !(byArtist.length && byArtist[0].ar === nq)) {
    const same = T.filter(x => x !== exact && x.ar === exact.ar).map(x => x.t);
    return { list: [exact.t, ...shuffled(same)], label: `${exact.t.title} de ${artistOf(exact.t)}` };
  }
  if (byArtist.length) return { list: shuffled(byArtist.map(x => x.t)), label: artistOf(byArtist[0].t), shuffle: true };
  const byAlbum = T.filter(x => x.al && (x.al.includes(nq) || nq.includes(x.al) && x.al.length > 3));
  if (byAlbum.length) return { list: byAlbum.map(x => x.t), label: 'l\'album ' + albumOf(byAlbum[0].t) };
  const loose = T.filter(x => words.every(w => (x.ti + ' ' + x.ar + ' ' + x.al).includes(w)));
  if (loose.length) return { list: loose.map(x => x.t), label: `${loose[0].t.title} de ${artistOf(loose[0].t)}` };
  return null;
}
bridge && (bridge.onmessage = async e => {
  const m = e.data || {}, reply = (ok, extra) => bridge.postMessage({ type: 'result', id: m.id, ok, ...extra, info: nowInfo() });
  switch (m.type) {
    case 'ping': return publishNow();
    case 'pause': audio.pause(); return reply(true);
    case 'resume':
      if (!state.current) { if (!state.tracks.length) return reply(false, { why: 'empty' }); playList(state.tracks, 0, true); }
      else await audio.play().catch(() => {});
      return reply(!audio.paused || !!state.current);
    case 'next': next(); return reply(true);
    case 'prev': prev(); return reply(true);
    case 'shuffleAll':
      if (!state.tracks.length) return reply(false, { why: 'empty' });
      playList(state.tracks, 0, true); return reply(true);
    case 'play': {
      const r = findMusic(m.q); if (!r) return reply(false, { why: 'notfound' });
      state.queue = r.list.map(t => t.id); state.qi = 0; await loadAndPlay();
      return reply(true, { label: r.label });
    }
    case 'volume': audio.volume = Math.min(1, Math.max(0, m.v)); vol.value = audio.volume; setFill(vol); savePrefs(); return reply(true, { v: audio.volume });
    case 'duck':
      if (m.on && duckVol == null && !audio.paused) { duckVol = audio.volume; audio.volume = Math.min(duckVol, 0.2); }
      else if (!m.on && duckVol != null) { audio.volume = duckVol; duckVol = null; }
      return;
  }
});
['play', 'pause', 'ended'].forEach(ev => audio.addEventListener(ev, publishNow));
window.addEventListener('pagehide', () => { try { localStorage.setItem('mm-now', JSON.stringify({ playing: false, at: Date.now() })); } catch {} });

/* ================= Démarrage ================= */
(async function init() {
  loadPrefs();
  try {
    db = await openDB();
    state.tracks = await getAll('tracks');
    state.tracks.forEach(t => state.byId.set(t.id, t));
    state.playlists = await getAll('playlists');
  } catch (e) {
    console.error(e);
    main.innerHTML = '<div class="empty"><h2>Stockage indisponible</h2><p>Ce navigateur bloque le stockage local (navigation privée ?). Ouvre le site dans une fenêtre normale.</p></div>';
    return;
  }
  render(); publishNow();
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(r => r.update()).catch(() => {});
  }
})();
