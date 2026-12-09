import * as mt from './mtproto.js';
import { stickerSVG, stickerAnim, stickerCaption, STICKER_TABS } from './stickers.js';

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const te = new TextEncoder();
const td = new TextDecoder();
const STORE = 'dulman.session.v2';
const MAX_FILE = 100 * 1024 * 1024;

// 세션 (이 기기에만 저장)
// { roomId, token, memberId, priv, pub, pins:{memberId:pub}, keys:{memberId:authKeyHex} }
let S = loadSession();
let room = null;          // 서버 방 상태
let es = null;
let lastId = 0;
let lastRender = null;
let readSent = 0;
let hiddenUnread = 0;
let syncing = null;
const queued = [];        // 동기화 중 도착한 실시간 메시지
const rows = new Map();   // id → { el, to, from }
const keyCache = new Map();

function loadSession() { try { return JSON.parse(localStorage.getItem(STORE)); } catch { return null; } }
function saveSession() { localStorage.setItem(STORE, JSON.stringify(S)); }
function clearSession() { localStorage.removeItem(STORE); S = null; room = null; es?.close(); es = null; }
/** 이 기기에 남은 모든 흔적(키, 복호화된 파일) 삭제 */
function wipeAll() {
  for (const p of fileUrls.values()) p.then((u) => URL.revokeObjectURL(u)).catch(() => {});
  fileUrls.clear(); keyCache.clear(); rows.clear();
  const list = document.querySelector('#messages');
  if (list) list.replaceChildren();
  clearSession();
}

// ───────────── 공통 ─────────────
async function api(method, url, body) {
  const headers = { 'content-type': 'application/json' };
  if (S?.token) headers.authorization = 'Bearer ' + S.token;
  const r = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || `HTTP ${r.status}`); e.status = r.status; throw e; }
  return j;
}
const roomUrl = (sub = '') => `/api/rooms/${S.roomId}${sub}`;

function show(id) { $$('.screen').forEach((s) => { s.hidden = s.id !== id; }); }

let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
const nextFrame = () => new Promise((r) => setTimeout(r, 30));

function b64encode(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
function b64decode(str) {
  const s = atob(str); const u8 = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i);
  return u8;
}
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function fmtSize(n) {
  if (n < 1024) return n + 'B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + 'KB';
  return (n / 1024 / 1024).toFixed(1) + 'MB';
}
function fmtDur(sec) { sec = Math.round(sec || 0); return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`; }
function avatarColor(name) {
  let h = 0; for (const ch of name || '') h = (h * 31 + ch.codePointAt(0)) >>> 0;
  const colors = ['#F3A6A6', '#9CC5E8', '#A8D8A0', '#F5C57A', '#C7A8E0', '#8FD3C9', '#F2A7C9', '#A9B8F0'];
  return colors[h % colors.length];
}

// ───────────── 보관 설정 ─────────────
function mountRetention(slot, current) {
  slot.replaceChildren($('#retention-tpl').content.cloneNode(true));
  const sel = $('select[name=retention]', slot), custom = $('.custom-ttl', slot);
  if (current) {
    const v = current.mode === 'ttl' ? `ttl:${current.ttl}` : current.mode;
    if ([...sel.options].some((o) => o.value === v)) sel.value = v;
    else {
      sel.value = 'custom';
      const units = [86400000, 3600000, 60000];
      const u = units.find((x) => current.ttl % x === 0) || 60000;
      $('[name=ttlUnit]', slot).value = String(u);
      $('[name=ttlNum]', slot).value = current.ttl / u;
    }
  }
  const sync = () => { custom.hidden = sel.value !== 'custom'; };
  sel.addEventListener('change', sync); sync();
}
function readRetention(slot) {
  const v = $('select[name=retention]', slot).value;
  if (v === 'read' || v === 'forever') return { mode: v };
  if (v === 'custom') {
    const n = Number($('[name=ttlNum]', slot).value), u = Number($('[name=ttlUnit]', slot).value);
    if (!(n > 0)) throw new Error('삭제 시간을 입력해 주세요');
    return { mode: 'ttl', ttl: Math.round(n * u) };
  }
  return { mode: 'ttl', ttl: Number(v.split(':')[1]) };
}
function retentionLabel(r) {
  if (!r || r.mode === 'forever') return '♾ 보관';
  if (r.mode === 'read') return '🔥 읽으면 삭제';
  const t = r.ttl;
  if (t % 86400000 === 0) return `⏱ ${t / 86400000}일 후 삭제`;
  if (t % 3600000 === 0) return `⏱ ${t / 3600000}시간 후 삭제`;
  return `⏱ ${Math.round(t / 60000)}분 후 삭제`;
}
$$('.retention-slot').forEach((s) => mountRetention(s));

// ───────────── 키 관리 (멤버 쌍마다 MTProto 비밀대화 키) ─────────────
const memberById = (id) => room?.members.find((m) => m.id === id);
const meM = () => memberById(S.memberId);

/** 서버가 멤버 공개키를 바꿔치기하면 탐지 (처음 본 키를 고정) */
function checkPins() {
  let changed = false;
  for (const m of room.members) {
    if (!S.pins[m.id]) { S.pins[m.id] = m.pub; changed = true; continue; }
    if (S.pins[m.id] !== m.pub) {
      alert(`⚠️ ${m.name}님의 암호화 키가 바뀌었어요!\n누군가 중간에서 가로채려는 것일 수 있어 연결을 중단해요.`);
      throw new Error('키 변경 감지');
    }
  }
  if (changed) saveSession();
}

function keyFor(memberId) {
  if (keyCache.has(memberId)) return keyCache.get(memberId);
  let hex = S.keys[memberId];
  if (!hex) {
    const pub = S.pins[memberId];
    if (!pub) throw new Error('알 수 없는 멤버');
    hex = mt.toHex(mt.computeAuthKey(mt.fromHex(S.priv), mt.fromHex(pub)));
    S.keys[memberId] = hex; saveSession();
  }
  const k = mt.fromHex(hex);
  keyCache.set(memberId, k);
  return k;
}
/** 쌍 (a,b) 에서 먼저 들어온 사람이 originator(x=0) */
function isOriginator(fromId, toId) {
  const a = memberById(fromId), b = memberById(toId);
  return (a?.idx ?? 0) <= (b?.idx ?? 0);
}

// ───────────── 시작 ─────────────
async function boot() {
  const invite = new URLSearchParams(location.search).get('invite');
  if (!S) {
    show('screen-welcome');
    if (invite) { switchTab('join'); $('#form-join').code.value = invite.toUpperCase(); lookupInvite(); $('#form-join').name.focus(); }
    return;
  }
  if (invite) history.replaceState(null, '', location.pathname);
  try {
    room = await api('GET', roomUrl());
    checkPins();
  } catch (e) {
    if (e.status === 404 || e.status === 401) { clearSession(); toast('대화방이 사라졌어요'); show('screen-welcome'); return; }
    if (e.message === '키 변경 감지') return;
    toast('서버에 연결할 수 없어요. 잠시 후 다시 시도해요.');
    setTimeout(boot, 4000);
    return;
  }
  connectEvents();
  route();
}

function route() {
  if (room.members.length < 2) showWait(); else openChat();
}

// ───────────── 시작 화면 ─────────────
function switchTab(name) {
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $('#form-create').hidden = name !== 'create';
  $('#form-join').hidden = name !== 'join';
}
$$('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));

async function busy(btn, label, fn) {
  const old = btn.textContent; btn.disabled = true; btn.textContent = label;
  try { await nextFrame(); await fn(); } catch (e) { toast(e.message); } finally { btn.disabled = false; btn.textContent = old; }
}

function newSession(r, priv, pub) {
  S = { roomId: r.roomId, token: r.token, memberId: r.me.id, priv: mt.toHex(priv), pub: mt.toHex(pub), pins: {}, keys: {} };
  room = r;
  checkPins();
  saveSession();
}

$('#form-create').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const f = ev.target;
  busy($('button[type=submit]', f), '🔑 키 만드는 중…', async () => {
    const retention = readRetention($('.retention-slot', f));
    const { priv, pub } = mt.generateKeyPair();
    const r = await api('POST', '/api/rooms', {
      name: f.name.value.trim(), title: f.title.value.trim(), capacity: Number(f.capacity.value), retention, pub: mt.toHex(pub),
    });
    newSession(r, priv, pub);
    connectEvents(); route();
  });
});

let lookupTimer;
async function lookupInvite() {
  const code = $('#form-join').code.value.trim().toUpperCase();
  const info = $('#invite-info');
  if (code.length !== 8) { info.hidden = true; return; }
  try {
    const r = await api('GET', `/api/invite/${encodeURIComponent(code)}`);
    info.textContent = `${r.title ? `「${r.title}」 · ` : ''}${r.ownerName}님의 대화방 · ${r.count}/${r.capacity}명`;
  } catch (e) { info.textContent = e.message; }
  info.hidden = false;
}
$('#form-join').code.addEventListener('input', () => { clearTimeout(lookupTimer); lookupTimer = setTimeout(lookupInvite, 300); });

$('#form-join').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const f = ev.target;
  busy($('button[type=submit]', f), '🔑 키 만드는 중…', async () => {
    const { priv, pub } = mt.generateKeyPair();
    const r = await api('POST', '/api/join', { code: f.code.value.trim().toUpperCase(), name: f.name.value.trim(), pub: mt.toHex(pub) });
    newSession(r, priv, pub);
    history.replaceState(null, '', location.pathname);
    connectEvents(); route();
    setTimeout(openVerify, 700);
  });
});

// ───────────── 초대 / 대기 ─────────────
function inviteLink() { return `${location.origin}${location.pathname}?invite=${room.inviteCode}`; }
const prettyCode = (c) => (c || '').replace(/(.{4})/, '$1 ');
function showWait() {
  show('screen-wait');
  $('#invite-code').textContent = prettyCode(room.inviteCode);
  $('#wait-count').textContent = `${room.members.length} / ${room.capacity}명 · 이 코드를 함께할 사람에게만 보내 주세요.`;
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('복사했어요'); }
  catch { prompt('복사해서 보내 주세요', text); }
}
async function shareInvite() {
  if (!room.inviteCode) return toast('초대가 마감됐어요');
  const text = `둘만 메신저 초대코드: ${room.inviteCode}`;
  if (navigator.share) { try { await navigator.share({ title: '둘만', text, url: inviteLink() }); return; } catch { /* 취소 */ } }
  copy(inviteLink());
}
$('#copy-code').addEventListener('click', () => copy(room.inviteCode));
$('#share-link').addEventListener('click', shareInvite);
$('#invite-banner-share').addEventListener('click', shareInvite);
$('#cancel-room').addEventListener('click', async () => {
  if (!confirm('대화방을 삭제할까요?')) return;
  try { await api('DELETE', roomUrl()); } catch { /* 무시 */ }
  wipeAll(); show('screen-welcome');
});

// ───────────── 실시간 이벤트 ─────────────
function connectEvents() {
  es?.close();
  es = new EventSource(roomUrl(`/events?token=${encodeURIComponent(S.token)}`));
  es.addEventListener('open', () => { if (chatOpened) sync(); });
  es.addEventListener('members', (e) => {
    room = JSON.parse(e.data);
    try { checkPins(); } catch { es.close(); return; }
    if (!chatOpened) route(); else renderHeader();
  });
  es.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (!chatOpened) return;
    if (syncing) queued.push(m); else handleMessage(m);
  });
  es.addEventListener('read', (e) => {
    const d = JSON.parse(e.data);
    const m = memberById(d.memberId);
    if (m) { m.readUpTo = d.upTo; refreshUnread(); }
  });
  es.addEventListener('presence', (e) => {
    const d = JSON.parse(e.data);
    const m = memberById(d.memberId);
    if (m) { m.online = d.online; renderHeader(); }
  });
  es.addEventListener('settings', (e) => { room.retention = JSON.parse(e.data).retention; renderHeader(); });
  es.addEventListener('expired', (e) => {
    const d = JSON.parse(e.data);
    for (const id of d.ids) expireRow(id, d.reason === 'deleted');
  });
  es.addEventListener('deleted', (e) => {
    const d = JSON.parse(e.data);
    const byMe = d.by === S?.memberId;
    wipeAll();
    if (!byMe) alert(`${d.name || '상대방'}님이 대화방을 삭제했어요.\n이 기기에서도 대화와 암호화 키가 모두 지워졌어요.`);
    location.reload();
  });
}

// ───────────── 채팅 ─────────────
function renderHeader() {
  if (!room) return;
  const others = room.members.filter((m) => m.id !== S.memberId);
  $('#room-title').textContent = room.title || others.map((m) => m.name).join(', ') || '대화방';
  $('#room-count').textContent = room.members.length > 2 || room.capacity > 2 ? String(room.members.length) : '';
  const online = others.filter((m) => m.online).length;
  $('#peer-status').textContent = online ? (others.length === 1 ? '● 접속 중' : `● ${online}명 접속 중`) : '';
  $('#room-retention').textContent = retentionLabel(room.retention);
  $('#secure-badge').hidden = !isNative;
  renderWatermark();
  $('#menu-title').textContent = room.title || '대화방 메뉴';
  $('#menu-members').textContent = `참여자 ${room.members.length}/${room.capacity}: ` + room.members.map((m) => m.name + (m.id === room.ownerId ? '(방장)' : '') + (m.id === S.memberId ? '(나)' : '')).join(', ');
  $$('.owner-only').forEach((b) => { b.hidden = room.ownerId !== S.memberId; });
  $('[data-act=invite]').hidden = !room.inviteCode;
  const banner = $('#invite-banner');
  banner.hidden = !room.inviteCode;
  if (room.inviteCode) $('#invite-banner-text').textContent = `초대코드 ${prettyCode(room.inviteCode)} · ${room.members.length}/${room.capacity}명`;
}

let chatOpened = false;
function openChat() {
  show('screen-chat');
  $('#watermark').hidden = false;
  renderHeader();
  if (!chatOpened) { chatOpened = true; sync(); }
}

function sync() {
  if (syncing) return syncing;
  syncing = (async () => {
    try {
      for (;;) {
        const r = await api('GET', roomUrl(`/messages?after=${lastId}`));
        for (const m of r.messages) handleMessage(m, true);
        lastId = Math.max(lastId, r.lastId);
        if (!r.more) break;
      }
    } catch (e) {
      if (e.status === 404 || e.status === 401) { clearSession(); location.reload(); }
    } finally {
      syncing = null;
      while (queued.length) handleMessage(queued.shift());
    }
    markRead();
  })();
  return syncing;
}

function handleMessage(m, fromSync = false) {
  if (m.id <= lastId || rows.has(m.id)) return;
  lastId = m.id;
  if (m.expiresAt && m.expiresAt <= Date.now()) return;

  const list = $('#messages');
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 150;
  const mine = m.from === S.memberId;

  if (m.sys) {
    renderSystem(m);
  } else {
    let obj;
    try {
      const plain = mt.decrypt(keyFor(m.from), isOriginator(m.from, S.memberId), b64decode(m.payload));
      obj = JSON.parse(td.decode(plain));
    } catch (e) {
      obj = { t: 'error', text: '⚠️ 복호화할 수 없는 메시지 (' + e.message + ')' };
    }
    renderMessage(m, obj, mine);
    if (!mine && !fromSync) {
      if (document.visibilityState === 'visible') markRead();
      else { hiddenUnread++; document.title = `(${hiddenUnread}) 둘만`; notify(m, obj); }
    }
  }
  if (mine || nearBottom || fromSync) list.scrollTop = list.scrollHeight;
}

const DAYS = ['일', '월', '화', '수', '목', '금', '토'];
function fmtTime(d) {
  const h = d.getHours(), mi = String(d.getMinutes()).padStart(2, '0');
  return `${h < 12 ? '오전' : '오후'} ${h % 12 || 12}:${mi}`;
}
function dayDivider(d) {
  const key = d.toDateString();
  if (lastRender?.day === key) return;
  const div = el('div', 'date-divider');
  div.append(el('span', null, `${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일 ${DAYS[d.getDay()]}요일`));
  $('#messages').append(div);
  lastRender = { day: key };
}

function renderSystem(m) {
  dayDivider(new Date(m.ts));
  const div = el('div', 'sys-msg');
  div.append(el('span', null, m.text));
  $('#messages').append(div);
  lastRender = { day: new Date(m.ts).toDateString() };
}

function renderMessage(m, obj, mine) {
  const list = $('#messages');
  const d = new Date(m.ts);
  dayDivider(d);
  const minute = Math.floor(m.ts / 60000);
  const sender = memberById(m.from);
  const senderName = sender?.name || '(나간 사람)';

  const cont = lastRender?.from === m.from && lastRender.minute === minute;
  if (cont) { const t = $('.time', lastRender.el); if (t) t.hidden = true; }

  const row = el('div', `row ${mine ? 'mine' : 'theirs'} ${cont ? 'cont' : 'first'}`);
  row.dataset.id = m.id;
  if (!mine) {
    const av = el('div', 'avatar', [...senderName][0]);
    av.style.background = avatarColor(senderName);
    row.append(av);
  }
  const body = el('div', 'body');
  if (!mine && !cont) body.append(el('div', 'name', senderName));
  const line = el('div', 'line');
  line.append(renderContent(obj, m));
  const meta = el('div', 'meta');
  const unread = el('span', 'unread');
  meta.append(unread);
  if (m.burn) meta.append(el('span', 'burn-ic', '🔥'));
  meta.append(el('span', 'time', fmtTime(d)));
  line.append(meta);
  body.append(line);
  row.append(body);
  list.append(row);

  rows.set(m.id, { el: row, to: m.to || [], from: m.from, burn: m.burn });
  attachActions(row, m.id, obj);
  updateUnread(m.id);
  lastRender = { from: m.from, minute, day: d.toDateString(), el: row };

  if (m.expiresAt) {
    const wait = m.expiresAt - Date.now();
    if (wait < 2 ** 31 - 1) setTimeout(() => expireRow(m.id, true), Math.max(0, wait));
  }
}

function renderContent(obj, m) {
  if (obj.t === 'sticker' && Number.isInteger(obj.id) && stickerSVG(obj.id)) {
    const img = el('img', `sticker anim-${stickerAnim(obj.id)} play`);
    img.src = stickerSVG(obj.id); img.alt = stickerCaption(obj.id);
    img.addEventListener('click', () => { img.classList.remove('play'); void img.offsetWidth; img.classList.add('play'); });
    return img;
  }
  if (obj.t === 'file' && typeof obj.fileId === 'string') return renderFile(obj, m);
  return el('div', obj.t === 'error' ? 'bubble error' : 'bubble', String(obj.text ?? ''));
}

// ───────────── 사진 · 동영상 · 파일 표시 ─────────────
const safeThumb = (t) => (typeof t === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(t) ? t : null);

function renderFile(f, m) {
  const thumb = safeThumb(f.thumb);
  if (f.kind === 'image') {
    const box = el('div', 'bubble media');
    const img = el('img');
    img.alt = '사진';
    if (thumb) { img.src = thumb; img.classList.add('blur'); }
    if (f.w && f.h) img.style.aspectRatio = `${f.w} / ${f.h}`;
    box.append(img);
    const load = () => getFileUrl(f, box).then((url) => { img.src = url; img.classList.remove('blur'); return url; });
    if (f.size < 10 * 1024 * 1024) load().catch(() => markGone(box));
    box.addEventListener('click', () => load().then((url) => openViewer('image', url, f)).catch((e) => toast(e.message)));
    return box;
  }
  if (f.kind === 'video') {
    const box = el('div', 'bubble media video');
    if (thumb) { const img = el('img'); img.src = thumb; img.alt = '동영상'; if (f.w && f.h) img.style.aspectRatio = `${f.w} / ${f.h}`; box.append(img); }
    else box.classList.add('no-thumb');
    box.append(el('div', 'play-btn', '▶'));
    box.append(el('div', 'media-info', `${f.dur ? fmtDur(f.dur) + ' · ' : ''}${fmtSize(f.size)}`));
    box.addEventListener('click', () => getFileUrl(f, box).then((url) => openViewer('video', url, f)).catch((e) => toast(e.message)));
    return box;
  }
  const card = el('div', 'bubble file-card');
  card.append(el('div', 'file-ic', '📄'));
  const info = el('div', 'file-info');
  info.append(el('div', 'file-name', String(f.name || '파일')), el('div', 'file-size', fmtSize(f.size) + ' · 탭해서 저장'));
  card.append(info);
  card.addEventListener('click', () => getFileUrl(f, card).then((url) => saveFile(url, f)).catch((e) => toast(e.message)));
  return card;
}

async function saveFile(url, f) {
  const name = String(f.name || 'file');
  if (!isNative) {
    const a = el('a'); a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
    return;
  }
  // 안드로이드 앱: 브라우저 다운로드 대신 네이티브로 저장 (1MB씩 전달)
  const buf = new Uint8Array(await (await fetch(url)).arrayBuffer());
  const id = window.DulmanNative.saveStart(name, String(f.mime || 'application/octet-stream'));
  if (id < 0) return toast('저장 실패');
  for (let i = 0; i < buf.length; i += 768 * 1024) window.DulmanNative.saveChunk(id, b64encode(buf.subarray(i, i + 768 * 1024)));
  toast(window.DulmanNative.saveEnd(id) ? '다운로드 폴더에 저장했어요' : '저장 실패');
}

function markGone(box) {
  box.classList.add('gone');
  box.replaceChildren(el('div', 'gone-text', '🗑 만료되어 삭제된 파일'));
}

const fileUrls = new Map();
function getFileUrl(f, box) {
  if (fileUrls.has(f.fileId)) return fileUrls.get(f.fileId);
  const p = (async () => {
    const bar = progressOn(box);
    try {
      const r = await fetch(roomUrl(`/files/${encodeURIComponent(f.fileId)}`), { headers: { authorization: 'Bearer ' + S.token } });
      if (r.status === 404) { markGone(box); throw new Error('만료되어 삭제된 파일이에요'); }
      if (!r.ok) throw new Error('다운로드 실패');
      const total = Number(r.headers.get('content-length')) || 0;
      const reader = r.body.getReader(); const chunks = []; let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value); got += value.length;
        if (total) bar(got / total * 0.7);
      }
      const data = new Uint8Array(got); let off = 0;
      for (const c of chunks) { data.set(c, off); off += c.length; }
      const plain = await worker('dec', data.buffer, { key: f.key, iv: f.iv, sha: f.sha, size: f.size }, (pr) => bar(0.7 + pr * 0.3));
      return URL.createObjectURL(new Blob([plain], { type: String(f.mime || 'application/octet-stream') }));
    } finally { bar(null); }
  })();
  fileUrls.set(f.fileId, p);
  p.catch(() => fileUrls.delete(f.fileId));
  return p;
}

function progressOn(box) {
  let ring = null;
  return (v) => {
    if (v == null) { ring?.remove(); return; }
    if (!ring) { ring = el('div', 'progress'); ring.append(el('div', 'progress-bar')); box.append(ring); }
    ring.firstChild.style.width = Math.round(v * 100) + '%';
  };
}

// ───────────── 암복호화 워커 ─────────────
let _worker = null, _wid = 0;
const pending = new Map();
function worker(op, data, meta, onProgress) {
  if (!_worker) {
    _worker = new Worker(new URL('./crypto-worker.js', import.meta.url), { type: 'module' });
    _worker.onmessage = (e) => {
      const { id, progress, result, error } = e.data;
      const p = pending.get(id);
      if (!p) return;
      if (progress != null) return p.onProgress?.(progress);
      pending.delete(id);
      error ? p.reject(new Error(error)) : p.resolve(result);
    };
  }
  return new Promise((resolve, reject) => {
    const id = ++_wid;
    pending.set(id, { resolve, reject, onProgress });
    _worker.postMessage({ id, op, data, meta }, [data]);
  });
}

// ───────────── 읽음 / 만료 ─────────────
function updateUnread(id) {
  const r = rows.get(id);
  if (!r) return;
  const n = r.to.filter((mid) => mid !== r.from && (memberById(mid)?.readUpTo ?? Infinity) < id).length;
  const u = $('.unread', r.el);
  u.textContent = n ? String(n) : '';
}
function refreshUnread() { for (const id of rows.keys()) updateUnread(id); }

/** ttl 만료 → 바로 사라짐. 보는즉시삭제 → 지금 화면에선 보이고, 화면을 떠나면 사라짐 */
function expireRow(id, force = false) {
  const r = rows.get(id);
  if (!r) return;
  if (r.burn && !force) { r.el.classList.add('burned'); return; }
  r.el.remove(); rows.delete(id);
  if (lastRender?.el === r.el) lastRender = { day: lastRender.day };
}
function sweepBurned() {
  for (const [id, r] of rows) if (r.el.classList.contains('burned')) expireRow(id, true);
}

function markRead() {
  if (document.visibilityState !== 'visible' || !chatOpened || lastId <= readSent) return;
  readSent = lastId;
  api('POST', roomUrl('/read'), { upTo: lastId }).catch(() => { readSent = 0; });
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { hiddenUnread = 0; document.title = '둘만'; markRead(); }
  else sweepBurned();
});

function notify(m, obj) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const body = obj.t === 'sticker' ? '이모티콘을 보냈어요'
    : obj.t === 'file' ? ({ image: '사진', video: '동영상' }[obj.kind] || '파일') + '을 보냈어요'
      : String(obj.text).slice(0, 80);
  try { new Notification(memberById(m.from)?.name || '둘만', { body, tag: 'dulman' }); } catch { /* 일부 모바일 미지원 */ }
}

// ───────────── 보내기 ─────────────
/** 방의 모든 멤버(나 포함)에게 각자의 쌍 키로 따로 암호화 */
async function sendObject(obj, files = []) {
  const data = te.encode(JSON.stringify({ ...obj, ts: Date.now(), rid: mt.toHex(mt.randomBytes(8)) }));
  const payloads = {};
  for (const m of room.members) payloads[m.id] = b64encode(mt.encrypt(keyFor(m.id), isOriginator(S.memberId, m.id), data));
  const msg = await api('POST', roomUrl('/messages'), { payloads, files });
  if (syncing) queued.push(msg); else handleMessage(msg);
}

const input = $('#input');
const sendBtn = $('#send-btn');
function autoGrow() {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 120) + 'px';
  sendBtn.disabled = !input.value.trim();
}
input.addEventListener('input', autoGrow);
input.addEventListener('keydown', (e) => {
  const touch = matchMedia('(pointer: coarse)').matches;
  if (e.key === 'Enter' && !e.shiftKey && !touch && !e.isComposing) { e.preventDefault(); sendText(); }
});
input.addEventListener('focus', () => { $('#sticker-panel').hidden = true; });
sendBtn.addEventListener('click', () => { sendText(); input.focus(); });

async function sendText() {
  const text = input.value.replace(/\s+$/, '');
  if (!text.trim()) return;
  input.value = ''; autoGrow();
  try { await sendObject({ t: 'text', text }); }
  catch (e) { input.value = text; autoGrow(); toast('전송 실패: ' + e.message); }
}

// ───────────── 이모티콘 ─────────────
let stickerTab = 0;
function buildStickers() {
  const tabs = $('#sticker-tabs');
  tabs.replaceChildren();
  STICKER_TABS.forEach((t, i) => {
    const b = el('button', 'stab' + (i === stickerTab ? ' active' : ''));
    const img = el('img'); img.src = stickerSVG(t.ids[0]); img.alt = t.name;
    b.append(img, el('span', null, t.name));
    b.addEventListener('click', () => { stickerTab = i; buildStickers(); });
    tabs.append(b);
  });
  const grid = $('#sticker-grid');
  grid.replaceChildren();
  for (const id of STICKER_TABS[stickerTab].ids) {
    const b = el('button', 'sitem');
    const img = el('img'); img.src = stickerSVG(id); img.alt = stickerCaption(id); img.loading = 'lazy';
    b.append(img);
    b.addEventListener('click', () => sendObject({ t: 'sticker', id }).catch((e) => toast('전송 실패: ' + e.message)));
    grid.append(b);
  }
}
$('#sticker-btn').addEventListener('click', () => {
  const p = $('#sticker-panel');
  if (p.hidden) { buildStickers(); p.hidden = false; input.blur(); const l = $('#messages'); l.scrollTop = l.scrollHeight; }
  else p.hidden = true;
});

// ───────────── 사진 · 동영상 · 파일 보내기 ─────────────
$('#attach-btn').addEventListener('click', () => $('#attach-dialog').showModal());
$$('[data-attach]').forEach((b) => b.addEventListener('click', () => {
  $('#attach-dialog').close();
  $(b.dataset.attach === 'media' ? '#media-input' : '#file-input').click();
}));
for (const id of ['#media-input', '#file-input']) {
  $(id).addEventListener('change', async (e) => {
    const files = [...e.target.files]; e.target.value = '';
    for (const f of files) await sendFile(f, id === '#media-input');
  });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('이미지를 읽을 수 없어요'));
    img.src = src;
  });
}
function drawTo(source, w, h, max, type = 'image/jpeg', q = 0.6) {
  const s = Math.min(1, max / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * s)); c.height = Math.max(1, Math.round(h * s));
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  return { canvas: c, url: c.toDataURL(type, q) };
}
function videoInfo(url) {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'metadata'; v.src = url;
    const done = (r) => { clearTimeout(t); resolve(r); };
    const t = setTimeout(() => done({}), 5000);
    v.onloadedmetadata = () => { v.currentTime = Math.min(0.5, (v.duration || 1) / 2); };
    v.onseeked = () => {
      try { done({ thumb: drawTo(v, v.videoWidth, v.videoHeight, 360).url, w: v.videoWidth, h: v.videoHeight, dur: v.duration }); }
      catch { done({ dur: v.duration }); }
    };
    v.onerror = () => done({});
  });
}

async function sendFile(file, asMedia) {
  if (file.size > MAX_FILE) return toast(`${file.name}: 100MB까지 보낼 수 있어요`);
  let kind = 'file';
  if (asMedia && file.type.startsWith('image/')) kind = 'image';
  else if (asMedia && file.type.startsWith('video/')) kind = 'video';

  const pendingRow = el('div', 'row mine first pending');
  const pbody = el('div', 'body'); const pbubble = el('div', 'bubble upload', `🔒 ${file.name}`);
  pbody.append(pbubble); pendingRow.append(pbody);
  $('#messages').append(pendingRow);
  $('#messages').scrollTop = $('#messages').scrollHeight;
  const bar = progressOn(pbubble);

  try {
    let blob = file, meta = { kind, name: file.name, mime: file.type || 'application/octet-stream' };
    const objUrl = URL.createObjectURL(file);
    try {
      if (kind === 'image') {
        const img = await loadImage(objUrl);
        meta.w = img.naturalWidth; meta.h = img.naturalHeight;
        meta.thumb = drawTo(img, meta.w, meta.h, 360).url;
        // 큰 사진은 2560px JPEG로 줄여 보냄 (GIF는 움직임 유지를 위해 원본)
        if (file.type !== 'image/gif' && (Math.max(meta.w, meta.h) > 2560 || file.size > 4 * 1024 * 1024)) {
          const { canvas } = drawTo(img, meta.w, meta.h, 2560);
          blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.88));
          meta.w = canvas.width; meta.h = canvas.height; meta.mime = 'image/jpeg';
        }
      } else if (kind === 'video') {
        Object.assign(meta, await videoInfo(objUrl));
      }
    } finally { URL.revokeObjectURL(objUrl); }

    const enc = await worker('enc', await blob.arrayBuffer(), null, (p) => bar(p * 0.3));
    const { fileId } = await upload(enc.data, (p) => bar(0.3 + p * 0.7));
    Object.assign(meta, { fileId, key: enc.key, iv: enc.iv, sha: enc.sha, size: enc.size });
    fileUrls.set(fileId, Promise.resolve(URL.createObjectURL(blob))); // 내가 보낸 건 다시 받지 않음
    await sendObject({ t: 'file', ...meta }, [fileId]);
  } catch (e) {
    toast('보내기 실패: ' + e.message);
  } finally {
    pendingRow.remove();
  }
}

function upload(data, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', roomUrl('/files'));
    x.setRequestHeader('authorization', 'Bearer ' + S.token);
    x.setRequestHeader('content-type', 'application/octet-stream');
    x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    x.onload = () => {
      let j = {}; try { j = JSON.parse(x.responseText); } catch { /* */ }
      x.status < 300 ? resolve(j) : reject(new Error(j.error || `업로드 실패 (${x.status})`));
    };
    x.onerror = () => reject(new Error('네트워크 오류'));
    x.send(new Blob([data]));
  });
}

// ───────────── 뷰어 ─────────────
function openViewer(type, url, f) {
  const v = $('#viewer'), img = $('img', v), vid = $('video', v), save = $('.viewer-save', v);
  img.hidden = type !== 'image'; vid.hidden = type !== 'video';
  if (type === 'image') img.src = url; else { vid.src = url; vid.play().catch(() => {}); }
  save.href = url; save.download = String(f.name || 'file'); save.hidden = false;
  save.onclick = (e) => { if (isNative) { e.preventDefault(); saveFile(url, f).catch((err) => toast(err.message)); } };
  v.hidden = false;
}
function closeViewer() { const v = $('#viewer'); $('video', v).pause(); v.hidden = true; }
$('#viewer').addEventListener('click', (e) => { if (e.target.id === 'viewer' || e.target.tagName === 'IMG' || e.target.classList.contains('viewer-close')) closeViewer(); });

// ───────────── 키 확인 / 메뉴 ─────────────
function openVerify() {
  const list = $('#verify-list');
  list.replaceChildren();
  const others = room.members.filter((m) => m.id !== S.memberId);
  if (!others.length) list.append(el('p', 'hint', '아직 다른 사람이 없어요.'));
  for (const m of others) {
    const key = keyFor(m.id);
    const origPub = mt.fromHex(isOriginator(S.memberId, m.id) ? S.pub : S.pins[m.id]);
    const v = mt.keyVisualization(key, origPub);
    const item = el('div', 'verify-item');
    const cv = el('canvas'); cv.width = 96; cv.height = 96;
    const ctx = cv.getContext('2d');
    const colors = ['#ffffff', '#d5e6f3', '#2d5775', '#2f99c9'];
    v.grid.forEach((c, i) => { ctx.fillStyle = colors[c]; ctx.fillRect((i % 12) * 8, Math.floor(i / 12) * 8, 8, 8); });
    const info = el('div', 'verify-info');
    info.append(el('div', 'verify-name', `나 ↔ ${m.name}`), el('div', 'key-emoji', v.emoji.join(' ')), el('code', 'key-hex', v.hex.slice(0, 32).match(/.{8}/g).join(' ')));
    item.append(cv, info);
    list.append(item);
  }
  $('#verify-dialog').showModal();
}
$('#lock-btn').addEventListener('click', openVerify);
$('#menu-btn').addEventListener('click', () => $('#menu-dialog').showModal());

$('#settings-cancel').addEventListener('click', () => $('#settings-dialog').close());
$('#settings-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    const slot = $('.retention-slot', ev.target);
    const retention = readRetention(slot);
    await api('POST', roomUrl('/settings'), { retention, label: retentionLabel(retention) });
    $('#settings-dialog').close();
    toast('보관 설정을 바꿨어요');
  } catch (e) { toast(e.message); }
});

$$('.menu-item[data-act]').forEach((b) => b.addEventListener('click', async () => {
  $('#menu-dialog').close();
  switch (b.dataset.act) {
    case 'verify': openVerify(); break;
    case 'invite': shareInvite(); break;
    case 'settings':
      mountRetention($('#settings-form .retention-slot'), room.retention);
      $('#settings-dialog').showModal();
      break;
    case 'notify':
      if (!('Notification' in window)) return toast('이 브라우저는 알림을 지원하지 않아요');
      toast((await Notification.requestPermission()) === 'granted' ? '알림을 켰어요' : '알림이 차단돼 있어요');
      break;
    case 'delete':
      if (confirm('대화방을 삭제할까요?\n나뿐 아니라 모든 사람의 기기와 서버에서 메시지·사진·파일·암호화 키가 지워지고, 되돌릴 수 없어요.')) {
        try { await api('DELETE', roomUrl()); } catch (e) { if (e.status !== 404) return toast(e.message); }
        wipeAll(); location.reload();
      }
      break;
  }
}));

// ───────────── 메시지 길게 눌러 삭제 ─────────────
let actionTarget = null;
function attachActions(row, id, obj) {
  const open = (e) => {
    e?.preventDefault();
    actionTarget = { id, obj };
    $('[data-msg=copy]').hidden = obj.t !== 'text';
    $('#msg-dialog').showModal();
  };
  row.addEventListener('contextmenu', open);
  let timer = null;
  row.addEventListener('pointerdown', (e) => { if (e.pointerType !== 'mouse') timer = setTimeout(() => open(), 550); });
  for (const ev of ['pointerup', 'pointercancel', 'pointermove']) row.addEventListener(ev, (e) => { if (ev !== 'pointermove' || Math.abs(e.movementY) > 3) clearTimeout(timer); });
}
$$('[data-msg]').forEach((b) => b.addEventListener('click', async () => {
  $('#msg-dialog').close();
  if (!actionTarget) return;
  const { id, obj } = actionTarget;
  if (b.dataset.msg === 'copy') { navigator.clipboard?.writeText(String(obj.text ?? '')).then(() => toast('복사했어요')).catch(() => {}); return; }
  if (!confirm('이 메시지를 모두에게서 삭제할까요?\n상대방 화면과 서버에서도 지워져요.')) return;
  try { await api('DELETE', roomUrl(`/messages/${id}`)); expireRow(id, true); }
  catch (e) { if (e.status === 404) expireRow(id, true); else toast(e.message); }
}));

// ───────────── 캡처 방지 ─────────────
// 웹 브라우저는 OS의 스크린샷을 막을 수 없어서, 할 수 있는 만큼 가리고·알리고·추적되게 함.
// 안드로이드 앱(android/)으로 실행하면 FLAG_SECURE 로 캡처·화면녹화가 실제로 차단됨.
const isNative = !!window.DulmanNative;
function shield(on) { document.documentElement.classList.toggle('shielded', on); }
window.addEventListener('blur', () => shield(true));
window.addEventListener('focus', () => shield(false));
document.addEventListener('visibilitychange', () => shield(document.visibilityState !== 'visible'));

let lastCapture = 0;
function captureAttempt() {
  shield(true);
  setTimeout(() => { if (document.hasFocus()) shield(false); }, 2000);
  navigator.clipboard?.writeText('캡처가 금지된 대화방이에요 🔒').catch(() => {});
  if (!S || !chatOpened || Date.now() - lastCapture < 3000) return;
  lastCapture = Date.now();
  api('POST', roomUrl('/alert'), { type: 'capture' }).catch(() => {});
  toast('📸 캡처 금지! 다른 사람들에게 알림이 갔어요', 3500);
}
window.onNativeCapture = captureAttempt; // 안드로이드 14+ 앱에서 캡처 시도 감지
document.addEventListener('keyup', (e) => { if (e.key === 'PrintScreen') captureAttempt(); });
document.addEventListener('keydown', (e) => {
  const macShot = e.metaKey && e.shiftKey && ['Digit3', 'Digit4', 'Digit5', 'Digit6'].includes(e.code);
  const winSnip = e.metaKey && e.shiftKey && e.code === 'KeyS';
  const print = (e.ctrlKey || e.metaKey) && e.code === 'KeyP';
  const save = (e.ctrlKey || e.metaKey) && e.code === 'KeyS' && !e.shiftKey;
  if (print || save) e.preventDefault();
  if (e.key === 'PrintScreen' || macShot || winSnip || print) captureAttempt();
});
document.addEventListener('contextmenu', (e) => { if (e.target.closest?.('#screen-chat, #viewer')) e.preventDefault(); });
document.addEventListener('dragstart', (e) => { if (e.target.closest?.('#screen-chat, #viewer')) e.preventDefault(); });
window.addEventListener('beforeprint', captureAttempt);

/** 누가 캡처해서 퍼뜨렸는지 알 수 있게 보는 사람 이름을 흐리게 새김 */
function renderWatermark() {
  const me = meM();
  if (!me) return;
  const d = new Date();
  const label = `${me.name} · ${d.getFullYear()}.${d.getMonth() + 1}.${d.getDate()}`.replace(/[<>&"]/g, '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="150"><text x="20" y="90" transform="rotate(-24 120 75)" font-size="15" font-family="sans-serif" fill="rgba(0,0,0,0.07)">${label}</text></svg>`;
  $('#watermark').style.backgroundImage = `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}")`;
}

boot();
