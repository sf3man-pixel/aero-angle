import * as mt from './mtproto.js';

const $ = (s) => document.querySelector(s);
const te = new TextEncoder();
const td = new TextDecoder();
const STORE = 'dulman.session.v1';

// 세션(이 기기에만 저장): { roomId, token, memberId, isCreator, myName, a?, gA, gB?, authKey? }
let S = loadSession();
let room = null;        // 서버가 준 방 상태
let authKey = null;     // Uint8Array(256)
let es = null;          // EventSource
let lastId = 0;         // 화면에 반영한 마지막 메시지 id
let lastRender = null;  // 묶음 표시용
let peerLastId = 0;     // 상대가 보낸 마지막 메시지 id
let readSent = 0;
let hiddenUnread = 0;
let syncing = null;

function loadSession() { try { return JSON.parse(localStorage.getItem(STORE)); } catch { return null; } }
function saveSession() { localStorage.setItem(STORE, JSON.stringify(S)); }
function clearSession() { localStorage.removeItem(STORE); S = null; room = null; authKey = null; es?.close(); es = null; }

// ───────────── 공통 ─────────────
async function api(method, url, body) {
  const headers = { 'content-type': 'application/json' };
  if (S?.token) headers.authorization = 'Bearer ' + S.token;
  const r = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || `HTTP ${r.status}`); e.status = r.status; throw e; }
  return j;
}

function show(id) { document.querySelectorAll('.screen').forEach((s) => { s.hidden = s.id !== id; }); }

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}

const nextFrame = () => new Promise((r) => setTimeout(r, 30)); // 무거운 계산 전에 화면 갱신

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

function avatarColor(name) {
  let h = 0; for (const ch of name || '') h = (h * 31 + ch.codePointAt(0)) >>> 0;
  const colors = ['#F3A6A6', '#9CC5E8', '#A8D8A0', '#F5C57A', '#C7A8E0', '#8FD3C9', '#F2A7C9', '#A9B8F0'];
  return colors[h % colors.length];
}

// ───────────── 시작 ─────────────
async function boot() {
  const invite = new URLSearchParams(location.search).get('invite');
  if (!S) {
    show('screen-welcome');
    if (invite) { switchTab('join'); $('#form-join').code.value = invite.toUpperCase(); $('#form-join').name.focus(); }
    return;
  }
  if (invite) history.replaceState(null, '', location.pathname);
  try {
    room = await api('GET', `/api/rooms/${S.roomId}`);
  } catch (e) {
    if (e.status === 404 || e.status === 401) { clearSession(); toast('대화방이 사라졌어요'); show('screen-welcome'); return; }
    toast('서버에 연결할 수 없어요. 잠시 후 다시 시도해요.');
    setTimeout(boot, 4000);
    return;
  }
  if (!(await ensureKey())) return;
  connectEvents();
  if (authKey) openChat(); else showWait();
}

/** originator: 상대의 g_b 가 도착했으면 auth_key 계산 */
async function ensureKey() {
  if (S.authKey) { authKey = mt.fromHex(S.authKey); return true; }
  if (!room.gB) return true;
  try {
    const gB = mt.fromHex(room.gB);
    const key = mt.computeAuthKey(mt.fromHex(S.a), gB);
    if (mt.toHex(mt.keyFingerprint(key)) !== room.fp) throw new Error('키 지문 불일치');
    S.authKey = mt.toHex(key); S.gB = room.gB; delete S.a; // 개인키는 즉시 폐기
    saveSession();
    authKey = key;
    return true;
  } catch (e) {
    alert('⚠️ 키 교환 검증에 실패했어요. 누군가 중간에서 가로채려 했을 수 있어요.\n(' + e.message + ')');
    return false;
  }
}

// ───────────── 시작 화면 ─────────────
function switchTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $('#form-create').hidden = name !== 'create';
  $('#form-join').hidden = name !== 'join';
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));

async function busy(btn, label, fn) {
  const old = btn.textContent; btn.disabled = true; btn.textContent = label;
  try { await nextFrame(); await fn(); } catch (e) { toast(e.message); } finally { btn.disabled = false; btn.textContent = old; }
}

$('#form-create').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const f = ev.target; const name = f.name.value.trim();
  busy(f.querySelector('button'), '🔑 키 만드는 중…', async () => {
    const { priv, pub } = mt.generateKeyPair();
    const r = await api('POST', '/api/rooms', { name, gA: mt.toHex(pub) });
    S = { roomId: r.roomId, token: r.token, memberId: r.me.id, isCreator: true, myName: name, a: mt.toHex(priv), gA: mt.toHex(pub) };
    saveSession(); room = r;
    connectEvents(); showWait();
  });
});

$('#form-join').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const f = ev.target; const name = f.name.value.trim(); const code = f.code.value.trim().toUpperCase();
  busy(f.querySelector('button'), '🔑 키 교환 중…', async () => {
    const info = await api('GET', `/api/invite/${encodeURIComponent(code)}`);
    const gA = mt.fromHex(info.gA);
    mt.checkDHValue(gA);
    const { priv, pub } = mt.generateKeyPair();
    const key = mt.computeAuthKey(priv, gA); // 개인키 b 는 이 함수 밖으로 저장되지 않음
    const r = await api('POST', '/api/join', { code, name, gB: mt.toHex(pub), fp: mt.toHex(mt.keyFingerprint(key)) });
    S = { roomId: r.roomId, token: r.token, memberId: r.me.id, isCreator: false, myName: name, gA: info.gA, gB: mt.toHex(pub), authKey: mt.toHex(key) };
    saveSession(); room = r; authKey = key;
    history.replaceState(null, '', location.pathname);
    connectEvents(); openChat();
    setTimeout(openVerify, 600);
  });
});

// ───────────── 대기 화면 ─────────────
function inviteLink() { return `${location.origin}${location.pathname}?invite=${room.inviteCode}`; }
function showWait() {
  show('screen-wait');
  $('#invite-code').textContent = room.inviteCode?.replace(/(.{4})/, '$1 ') || '';
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('복사했어요'); }
  catch { prompt('복사해서 보내 주세요', text); }
}
$('#copy-code').addEventListener('click', () => copy(room.inviteCode));
$('#share-link').addEventListener('click', async () => {
  const text = `둘만 메신저 초대코드: ${room.inviteCode}`;
  if (navigator.share) { try { await navigator.share({ title: '둘만', text, url: inviteLink() }); return; } catch { /* 취소 */ } }
  copy(inviteLink());
});
$('#cancel-room').addEventListener('click', async () => {
  if (!confirm('대화방을 취소할까요?')) return;
  try { await api('DELETE', `/api/rooms/${S.roomId}`); } catch { /* 무시 */ }
  clearSession(); show('screen-welcome');
});

// ───────────── 실시간 이벤트 ─────────────
function connectEvents() {
  es?.close();
  es = new EventSource(`/api/rooms/${S.roomId}/events?token=${encodeURIComponent(S.token)}`);
  es.addEventListener('open', () => { if (authKey) sync(); });
  es.addEventListener('peer', async (e) => {
    room = JSON.parse(e.data);
    if (await ensureKey()) { openChat(); toast(`${room.peer.name}님이 들어왔어요 🎉`); setTimeout(openVerify, 600); }
  });
  es.addEventListener('message', (e) => { if (authKey) handleMessage(JSON.parse(e.data)); });
  es.addEventListener('read', (e) => {
    const d = JSON.parse(e.data);
    if (room?.peer && d.memberId === room.peer.id) { room.peer.readUpTo = d.upTo; refreshUnread(); }
  });
  es.addEventListener('presence', (e) => {
    const d = JSON.parse(e.data);
    if (room?.peer && d.memberId === room.peer.id) { room.peer.online = d.online; renderHeader(); }
  });
  es.addEventListener('deleted', (e) => {
    const byMe = JSON.parse(e.data).by === S?.memberId;
    clearSession();
    if (!byMe) alert('상대방이 대화방을 폭파했어요. 서버의 모든 기록이 지워졌어요.');
    location.reload();
  });
}

// ───────────── 채팅 ─────────────
function renderHeader() {
  if (!room?.peer) return;
  $('#peer-name').textContent = room.peer.name;
  $('#peer-status').textContent = room.peer.online ? '● 접속 중' : '';
  $('#peer-status').classList.toggle('on', !!room.peer.online);
  $('#menu-title').textContent = `${room.me.name} ↔ ${room.peer.name}`;
}

let chatOpened = false;
function openChat() {
  show('screen-chat');
  renderHeader();
  if (!chatOpened) { chatOpened = true; sync(); }
}

/** 서버에서 lastId 이후 메시지를 순서대로 가져와 복호화 */
function sync() {
  if (syncing) return syncing;
  syncing = (async () => {
    try {
      for (;;) {
        const r = await api('GET', `/api/rooms/${S.roomId}/messages?after=${lastId}`);
        for (const m of r.messages) handleMessage(m, true);
        if (!r.more) break;
      }
    } catch (e) {
      if (e.status === 404 || e.status === 401) { clearSession(); location.reload(); }
    } finally { syncing = null; }
    markRead();
  })();
  return syncing;
}

function handleMessage(m, fromSync = false) {
  if (m.id <= lastId) return;                       // 중복
  if (m.id !== lastId + 1 && !fromSync) { sync(); return; } // 빠진 메시지가 있으면 동기화
  lastId = m.id;

  const fromOriginator = m.from === room.creatorId;
  let obj;
  try {
    obj = JSON.parse(td.decode(mt.decrypt(authKey, fromOriginator, b64decode(m.payload))));
  } catch (e) {
    obj = { t: 'error', text: '⚠️ 복호화할 수 없는 메시지 (' + e.message + ')' };
  }
  const mine = m.from === S.memberId;
  if (!mine) peerLastId = m.id;

  const list = $('#messages');
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 120;
  renderMessage(m, obj, mine);
  if (mine || nearBottom || fromSync) list.scrollTop = list.scrollHeight;

  if (!mine && !fromSync) {
    if (document.visibilityState === 'visible') markRead();
    else { hiddenUnread++; document.title = `(${hiddenUnread}) 둘만`; notify(obj); }
  }
}

const DAYS = ['일', '월', '화', '수', '목', '금', '토'];
function fmtTime(d) {
  const h = d.getHours(), mi = String(d.getMinutes()).padStart(2, '0');
  return `${h < 12 ? '오전' : '오후'} ${h % 12 || 12}:${mi}`;
}

function renderMessage(m, obj, mine) {
  const list = $('#messages');
  const d = new Date(m.ts);
  const day = d.toDateString();
  const minute = Math.floor(m.ts / 60000);

  if (!lastRender || lastRender.day !== day) {
    const div = el('div', 'date-divider');
    div.append(el('span', null, `${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일 ${DAYS[d.getDay()]}요일`));
    list.append(div);
    lastRender = null;
  }

  const cont = lastRender && lastRender.from === m.from && lastRender.minute === minute;
  if (cont) lastRender.el.querySelector('.time').hidden = true; // 같은 분의 묶음은 마지막에만 시간 표시

  const row = el('div', `row ${mine ? 'mine' : 'theirs'} ${cont ? 'cont' : 'first'}`);
  row.dataset.id = m.id;

  if (!mine) {
    const av = el('div', 'avatar', [...(room.peer?.name || '?')][0]);
    av.style.background = avatarColor(room.peer?.name);
    row.append(av);
  }
  const body = el('div', 'body');
  if (!mine && !cont) body.append(el('div', 'name', room.peer?.name || ''));

  const line = el('div', 'line');
  let bubble;
  if (obj.t === 'photo' && typeof obj.img === 'string' && obj.img.startsWith('data:image/')) {
    bubble = el('div', 'bubble photo');
    const img = new Image();
    img.src = obj.img; img.alt = '사진'; img.loading = 'lazy';
    img.addEventListener('load', () => { if (list.scrollHeight - list.scrollTop - list.clientHeight < 400) list.scrollTop = list.scrollHeight; });
    img.addEventListener('click', () => openViewer(obj.img));
    bubble.append(img);
  } else {
    bubble = el('div', obj.t === 'error' ? 'bubble error' : 'bubble', String(obj.text ?? ''));
  }
  const meta = el('div', 'meta');
  const unread = el('span', 'unread', '1');
  unread.hidden = !mine || m.id <= (room.peer?.readUpTo || 0);
  meta.append(unread, el('span', 'time', fmtTime(d)));
  line.append(bubble, meta);
  body.append(line);
  row.append(body);
  list.append(row);

  lastRender = { from: m.from, minute, day, el: row };
}

function refreshUnread() {
  const upTo = room.peer?.readUpTo || 0;
  document.querySelectorAll('.row.mine .unread:not([hidden])').forEach((u) => {
    if (Number(u.closest('.row').dataset.id) <= upTo) u.hidden = true;
  });
}

function markRead() {
  if (document.visibilityState !== 'visible' || !authKey || peerLastId <= readSent) return;
  readSent = peerLastId;
  api('POST', `/api/rooms/${S.roomId}/read`, { upTo: peerLastId }).catch(() => { readSent = 0; });
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { hiddenUnread = 0; document.title = '둘만'; markRead(); }
});

function notify(obj) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try { new Notification(room.peer?.name || '둘만', { body: obj.t === 'photo' ? '사진을 보냈어요' : String(obj.text).slice(0, 80), tag: 'dulman' }); } catch { /* 모바일 일부 미지원 */ }
}

// ───────────── 보내기 ─────────────
async function sendObject(obj) {
  const data = te.encode(JSON.stringify({ ...obj, ts: Date.now(), rid: mt.toHex(mt.randomBytes(8)) }));
  const payload = b64encode(mt.encrypt(authKey, S.isCreator, data));
  const m = await api('POST', `/api/rooms/${S.roomId}/messages`, { payload });
  handleMessage(m);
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
sendBtn.addEventListener('click', () => { sendText(); input.focus(); });

async function sendText() {
  const text = input.value.replace(/\s+$/, '');
  if (!text.trim()) return;
  input.value = ''; autoGrow();
  try { await sendObject({ t: 'text', text }); }
  catch (e) { input.value = text; autoGrow(); toast('전송 실패: ' + e.message); }
}

$('#photo-btn').addEventListener('click', () => $('#photo-input').click());
$('#photo-input').addEventListener('change', async (e) => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  try {
    toast('🔒 사진 암호화 중…');
    const img = await loadImage(file);
    const max = 1280, scale = Math.min(1, max / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    await sendObject({ t: 'photo', img: c.toDataURL('image/jpeg', 0.82) });
  } catch (err) { toast('사진 전송 실패: ' + err.message); }
});
function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file); const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('이미지를 읽을 수 없어요')); };
    img.src = url;
  });
}

function openViewer(src) { const v = $('#viewer'); v.querySelector('img').src = src; v.hidden = false; }
$('#viewer').addEventListener('click', () => { $('#viewer').hidden = true; });

// ───────────── 키 확인 / 메뉴 ─────────────
function openVerify() {
  if (!authKey) return;
  const v = mt.keyVisualization(authKey, mt.fromHex(S.gA));
  const cv = $('#key-canvas'); const ctx = cv.getContext('2d');
  const colors = ['#ffffff', '#d5e6f3', '#2d5775', '#2f99c9'];
  const cell = cv.width / 12;
  v.grid.forEach((c, i) => { ctx.fillStyle = colors[c]; ctx.fillRect((i % 12) * cell, Math.floor(i / 12) * cell, cell, cell); });
  $('#key-emoji').textContent = v.emoji.join(' ');
  $('#key-hex').textContent = v.hex.slice(0, 64).match(/.{8}/g).join(' ');
  $('#verify-dialog').showModal();
}
$('#lock-btn').addEventListener('click', openVerify);
$('#menu-btn').addEventListener('click', () => $('#menu-dialog').showModal());

document.querySelectorAll('.menu-item').forEach((b) => b.addEventListener('click', async () => {
  $('#menu-dialog').close();
  switch (b.dataset.act) {
    case 'verify': openVerify(); break;
    case 'notify':
      if (!('Notification' in window)) return toast('이 브라우저는 알림을 지원하지 않아요');
      toast((await Notification.requestPermission()) === 'granted' ? '알림을 켰어요' : '알림이 차단돼 있어요');
      break;
    case 'logout':
      if (confirm('이 기기에서 나갈까요?\n암호화 키가 이 기기에서 지워져서 다시 들어올 수 없어요. (대화방은 그대로 남아요)')) { clearSession(); location.reload(); }
      break;
    case 'delete':
      if (confirm('대화방을 폭파할까요?\n서버에 저장된 모든 암호문이 삭제되고 두 사람 모두 대화방에서 나가게 돼요.')) {
        try { await api('DELETE', `/api/rooms/${S.roomId}`); } catch { /* 이미 삭제됨 */ }
        clearSession(); location.reload();
      }
      break;
  }
}));

boot();
