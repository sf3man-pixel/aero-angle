// 둘만 — 소규모 비밀 메신저 중계 서버 (외부 의존성 없음)
//
// 서버는 암호문만 저장·전달합니다. 메시지 내용, 파일 내용, auth_key 는 서버에 오지 않습니다.
// 서버가 아는 것: 방 이름, 닉네임, 각 멤버의 DH 공개값, 암호문, 암호화된 파일, 시각.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const FILE_DIR = path.join(DATA_DIR, 'files');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_JSON = 2 * 1024 * 1024;
const MAX_FILE = (Number(process.env.MAX_FILE_MB) || 100) * 1024 * 1024;
const MIN_MEMBERS = 2, MAX_MEMBERS = 10;
const MIN_TTL = 60 * 1000, MAX_TTL = 365 * 24 * 3600 * 1000;
const PAGE = 100;

// ───────────── 저장소 ─────────────
fs.mkdirSync(FILE_DIR, { recursive: true });
let db = { rooms: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }

let saveTimer = null;
function flush() {
  clearTimeout(saveTimer); saveTimer = null;
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DB_FILE);
}
const save = () => { if (!saveTimer) saveTimer = setTimeout(flush, 300); };
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { if (saveTimer) flush(); process.exit(0); });

const filePath = (roomId, fid) => path.join(FILE_DIR, roomId, fid);
const removeFile = (roomId, fid) => fs.rm(filePath(roomId, fid), { force: true }, () => {});

// ───────────── 헬퍼 ─────────────
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest();
const newId = () => crypto.randomBytes(12).toString('base64url');
const isHex = (s, n) => typeof s === 'string' && s.length === n && /^[0-9a-f]+$/.test(s);
const cleanText = (n, max) => (typeof n === 'string' ? n.replace(/\s+/g, ' ').trim().slice(0, max) : '');

const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const findByInvite = (code) => Object.values(db.rooms).find((r) => r.inviteCode && r.inviteCode === code);
function newInviteCode() {
  let s;
  do s = [...crypto.randomBytes(8)].map((b) => INVITE_ALPHABET[b & 31]).join('');
  while (findByInvite(s));
  return s;
}

/** 보관 정책: forever(영구) | read(모두 읽으면 삭제) | ttl(지정 시간 후 삭제) */
function parseRetention(r) {
  if (!r || r.mode === 'forever') return { mode: 'forever' };
  if (r.mode === 'read') return { mode: 'read' };
  if (r.mode === 'ttl') {
    const ttl = Math.round(Number(r.ttl));
    if (!(ttl >= MIN_TTL && ttl <= MAX_TTL)) throw new HttpError(400, '삭제 시간은 1분 ~ 365일 사이로 정해 주세요');
    return { mode: 'ttl', ttl };
  }
  throw new HttpError(400, '보관 설정 오류');
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_JSON) { reject(new HttpError(413, '너무 커요')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(new HttpError(400, '잘못된 JSON')); }
    });
    req.on('error', reject);
  });
}

function json(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function getRoom(id) {
  const room = db.rooms[id];
  if (!room) throw new HttpError(404, '대화방이 없어요');
  return room;
}

function authMember(room, req, url) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : url.searchParams.get('token');
  if (!token) throw new HttpError(401, '인증이 필요해요');
  const th = hashToken(token);
  const me = room.members.find((m) => crypto.timingSafeEqual(Buffer.from(m.tokenHash, 'hex'), th));
  if (!me) throw new HttpError(401, '인증 실패');
  return me;
}

// ───────────── 실시간 (Server-Sent Events) ─────────────
const streams = new Map(); // roomId → Set<{res, memberId}>
const isOnline = (roomId, memberId) => [...(streams.get(roomId) || [])].some((s) => s.memberId === memberId);
/** data 가 함수면 멤버별로 다른 내용을 보냄 (자기 몫의 암호문만) */
function emit(roomId, event, data) {
  for (const s of streams.get(roomId) || []) {
    const d = typeof data === 'function' ? data(s.memberId) : data;
    if (d !== undefined) s.res.write(`event: ${event}\ndata: ${JSON.stringify(d)}\n\n`);
  }
}
setInterval(() => { for (const set of streams.values()) for (const s of set) s.res.write(': ping\n\n'); }, 25000).unref();

function memberView(room, m) {
  return { id: m.id, name: m.name, pub: m.pub, idx: m.idx, readUpTo: m.readUpTo, online: isOnline(room.id, m.id) };
}
function roomView(room, me) {
  return {
    roomId: room.id, title: room.title, capacity: room.capacity, ownerId: room.ownerId,
    retention: room.retention, inviteCode: room.inviteCode,
    me: { id: me.id }, members: room.members.map((m) => memberView(room, m)),
    lastId: room.nextId - 1,
  };
}
/** 멤버 한 명에게 보여줄 메시지: 자기 몫 암호문만 */
function msgFor(msg, memberId) {
  if (msg.sys) return msg;
  const payload = msg.payloads[memberId];
  if (!payload) return undefined;
  return { id: msg.id, from: msg.from, ts: msg.ts, to: Object.keys(msg.payloads), expiresAt: msg.expiresAt, burn: msg.burn, payload };
}

function addMember(room, name, pub) {
  const token = crypto.randomBytes(32).toString('base64url');
  const m = { id: newId(), name, pub, idx: room.members.length, tokenHash: hashToken(token).toString('hex'), readUpTo: room.nextId - 1, joinedAt: Date.now() };
  room.members.push(m);
  return { member: m, token };
}

function addSystem(room, text) {
  const msg = { id: room.nextId++, sys: true, ts: Date.now(), text };
  room.messages.push(msg);
  emit(room.id, 'message', msg);
}

// ───────────── 메시지 삭제 ─────────────
function deleteMessages(room, ids, burn = false, reason = 'expired') {
  if (!ids.length) return;
  const set = new Set(ids);
  for (const m of room.messages) {
    if (!set.has(m.id)) continue;
    for (const fid of m.files || []) {
      const f = room.files[fid];
      if (!f) continue;
      // 보는즉시삭제: 첨부파일은 받는 사람이 모두 내려받은 뒤에 지움 (최대 7일)
      if (burn && !f.to.every((id) => f.dl.includes(id))) { f.burnPending = Date.now(); continue; }
      removeFile(room.id, fid); delete room.files[fid];
    }
  }
  room.messages = room.messages.filter((m) => !set.has(m.id));
  save();
  emit(room.id, 'expired', { ids, reason });
}

/** '보는 즉시 삭제': 받는 사람이 모두 읽은 메시지 삭제 */
function burnRead(room) {
  const read = new Map(room.members.map((m) => [m.id, m.readUpTo]));
  const ids = room.messages
    .filter((m) => m.burn && Object.keys(m.payloads).every((id) => id === m.from || (read.get(id) ?? Infinity) >= m.id))
    .map((m) => m.id);
  deleteMessages(room, ids, true);
}

// 시간 지난 메시지 / 첨부 안 된 파일 정리
setInterval(() => {
  const now = Date.now();
  for (const room of Object.values(db.rooms)) {
    deleteMessages(room, room.messages.filter((m) => m.expiresAt && m.expiresAt <= now).map((m) => m.id));
    for (const [fid, f] of Object.entries(room.files)) {
      const stale = (!f.attached && now - f.createdAt > 3600 * 1000) || (f.burnPending && now - f.burnPending > 7 * 86400 * 1000);
      if (stale) { removeFile(room.id, fid); delete room.files[fid]; save(); }
    }
  }
}, 15000).unref();

// ───────────── API ─────────────
async function api(req, res, url) {
  const p = url.pathname;
  const M = req.method;

  // 방 만들기: 방장이 인원·보관 정책을 정함
  if (M === 'POST' && p === '/api/rooms') {
    const body = await readJson(req);
    const name = cleanText(body.name, 20);
    if (!name) throw new HttpError(400, '이름을 입력해 주세요');
    if (!isHex(body.pub, 512)) throw new HttpError(400, '공개키 형식 오류');
    const capacity = Math.round(Number(body.capacity));
    if (!(capacity >= MIN_MEMBERS && capacity <= MAX_MEMBERS)) throw new HttpError(400, `인원은 ${MIN_MEMBERS}~${MAX_MEMBERS}명으로 정해 주세요`);
    const room = {
      id: newId(), title: cleanText(body.title, 30) || '', capacity, retention: parseRetention(body.retention),
      inviteCode: newInviteCode(), createdAt: Date.now(), members: [], messages: [], files: {}, nextId: 1,
    };
    const { member, token } = addMember(room, name, body.pub);
    room.ownerId = member.id;
    db.rooms[room.id] = room; save();
    return json(res, 201, { token, ...roomView(room, member) });
  }

  let m = p.match(/^\/api\/invite\/([A-Z0-9]{8})$/);
  if (M === 'GET' && m) {
    const room = findByInvite(m[1]);
    if (!room) throw new HttpError(404, '초대코드가 없거나 마감됐어요');
    return json(res, 200, { title: room.title, ownerName: room.members[0].name, count: room.members.length, capacity: room.capacity });
  }

  // 초대코드로 입장 — 정원이 차면 초대 마감
  if (M === 'POST' && p === '/api/join') {
    const body = await readJson(req);
    const room = findByInvite(String(body.code || ''));
    if (!room || room.members.length >= room.capacity) throw new HttpError(404, '초대코드가 없거나 마감됐어요');
    const name = cleanText(body.name, 20);
    if (!name) throw new HttpError(400, '이름을 입력해 주세요');
    if (!isHex(body.pub, 512)) throw new HttpError(400, '공개키 형식 오류');
    if (room.members.some((x) => x.pub === body.pub)) throw new HttpError(400, '공개키 중복');
    const { member, token } = addMember(room, name, body.pub);
    const full = room.members.length >= room.capacity;
    if (full) room.inviteCode = null;
    emit(room.id, 'members', (mid) => roomView(room, room.members.find((x) => x.id === mid)));
    addSystem(room, `${name}님이 들어왔어요`);
    if (full) addSystem(room, `${room.capacity}명이 모두 모였어요. 초대가 마감됐어요 🔒`);
    save();
    return json(res, 201, { token, ...roomView(room, member) });
  }

  m = p.match(/^\/api\/rooms\/([\w-]+)(?:\/([a-z]+))?(?:\/([\w-]+))?$/);
  if (!m) throw new HttpError(404, '없는 API');
  const room = getRoom(m[1]);
  const me = authMember(room, req, url);
  const sub = m[2] || '';
  const isOwner = me.id === room.ownerId;

  if (M === 'GET' && sub === '') return json(res, 200, roomView(room, me));

  // 대화방 삭제: 누구든 삭제하면 모두에게서 삭제 (서버 기록 + 각 기기의 키)
  if (M === 'DELETE' && sub === '') {
    emit(room.id, 'deleted', { by: me.id, name: me.name });
    for (const s of streams.get(room.id) || []) s.res.end();
    streams.delete(room.id);
    fs.rm(path.join(FILE_DIR, room.id), { recursive: true, force: true }, () => {});
    delete db.rooms[room.id]; save();
    return json(res, 200, { ok: true });
  }

  // 보관 정책 변경 (방장만, 이후 메시지부터 적용)
  if (M === 'POST' && sub === 'settings') {
    if (!isOwner) throw new HttpError(403, '방장만 바꿀 수 있어요');
    const body = await readJson(req);
    room.retention = parseRetention(body.retention);
    emit(room.id, 'settings', { retention: room.retention });
    addSystem(room, `방장이 메시지 보관 설정을 바꿨어요: ${body.label ? cleanText(body.label, 30) : room.retention.mode}`);
    save();
    return json(res, 200, { retention: room.retention });
  }

  // 메시지 하나를 모두에게서 삭제
  if (M === 'DELETE' && sub === 'messages' && m[3]) {
    const id = Number(m[3]);
    const msg = room.messages.find((x) => x.id === id && !x.sys);
    if (!msg || !msg.payloads[me.id]) throw new HttpError(404, '이미 삭제된 메시지예요');
    deleteMessages(room, [id], false, 'deleted');
    return json(res, 200, { ok: true });
  }

  // 화면 캡처 시도 알림
  if (M === 'POST' && sub === 'alert') {
    const now = Date.now();
    if (!me.lastAlert || now - me.lastAlert > 10000) {
      me.lastAlert = now;
      addSystem(room, `📸 ${me.name}님이 화면 캡처를 시도했어요`);
      save();
    }
    return json(res, 200, { ok: true });
  }

  if (M === 'GET' && sub === 'messages') {
    const after = Number(url.searchParams.get('after')) || 0;
    const list = [];
    let more = false;
    for (const x of room.messages) {
      if (x.id <= after) continue;
      const v = msgFor(x, me.id);
      if (!v) continue;
      if (list.length >= PAGE) { more = true; break; }
      list.push(v);
    }
    return json(res, 200, { messages: list, more, lastId: more ? list.at(-1).id : room.nextId - 1 });
  }

  // 메시지 보내기: 받는 사람마다 따로 암호화한 payload
  if (M === 'POST' && sub === 'messages') {
    if (room.members.length < 2) throw new HttpError(409, '아직 아무도 들어오지 않았어요');
    const body = await readJson(req);
    const payloads = body.payloads;
    if (!payloads || typeof payloads !== 'object') throw new HttpError(400, '암호문 형식 오류');
    const ids = Object.keys(payloads);
    if (!ids.includes(me.id) || ids.length < 2 || ids.some((id) => !room.members.some((x) => x.id === id))) throw new HttpError(400, '받는 사람 오류');
    for (const v of Object.values(payloads)) {
      if (typeof v !== 'string' || v.length < 54 || !/^[A-Za-z0-9+/]+={0,2}$/.test(v)) throw new HttpError(400, '암호문 형식 오류');
    }
    const files = Array.isArray(body.files) ? body.files.filter((f) => room.files[f] && !room.files[f].attached) : [];
    files.forEach((f) => Object.assign(room.files[f], { attached: true, to: ids.filter((id) => id !== me.id), dl: [] }));
    const r = room.retention;
    const msg = {
      id: room.nextId++, from: me.id, ts: Date.now(), payloads, files,
      expiresAt: r.mode === 'ttl' ? Date.now() + r.ttl : null, burn: r.mode === 'read' || undefined,
    };
    room.messages.push(msg); save();
    emit(room.id, 'message', (mid) => msgFor(msg, mid));
    return json(res, 201, msgFor(msg, me.id));
  }

  if (M === 'POST' && sub === 'read') {
    const body = await readJson(req);
    const upTo = Math.min(Number(body.upTo) || 0, room.nextId - 1);
    if (upTo > me.readUpTo) {
      me.readUpTo = upTo; save();
      emit(room.id, 'read', { memberId: me.id, upTo });
      burnRead(room);
    }
    return json(res, 200, { ok: true });
  }

  // 암호화된 파일 올리기 (원본은 브라우저에서 이미 암호화됨)
  if (M === 'POST' && sub === 'files') {
    const len = Number(req.headers['content-length']);
    if (!(len > 0)) throw new HttpError(411, '파일 크기가 필요해요');
    if (len > MAX_FILE + 64) throw new HttpError(413, `파일은 ${MAX_FILE / 1024 / 1024}MB까지 보낼 수 있어요`);
    const fid = newId();
    fs.mkdirSync(path.join(FILE_DIR, room.id), { recursive: true });
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > len) req.destroy(new Error('too big')); });
    try { await pipeline(req, fs.createWriteStream(filePath(room.id, fid))); }
    catch { removeFile(room.id, fid); throw new HttpError(400, '업로드 실패'); }
    room.files[fid] = { size, createdAt: Date.now(), attached: false, by: me.id };
    save();
    return json(res, 201, { fileId: fid });
  }

  if (M === 'GET' && sub === 'files' && m[3]) {
    const f = room.files[m[3]];
    if (!f || !f.attached) throw new HttpError(404, '파일이 삭제됐어요');
    const fid = m[3];
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': f.size, 'cache-control': 'no-store' });
    const rs = fs.createReadStream(filePath(room.id, fid));
    rs.pipe(res);
    res.on('finish', () => {
      if (!f.dl.includes(me.id)) { f.dl.push(me.id); save(); }
      if (f.burnPending && f.to.every((id) => f.dl.includes(id))) { removeFile(room.id, fid); delete room.files[fid]; save(); }
    });
    return;
  }

  if (M === 'GET' && sub === 'events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store',
      connection: 'keep-alive', 'x-accel-buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    if (!streams.has(room.id)) streams.set(room.id, new Set());
    const s = { res, memberId: me.id };
    streams.get(room.id).add(s);
    emit(room.id, 'presence', { memberId: me.id, online: true });
    req.on('close', () => {
      streams.get(room.id)?.delete(s);
      if (!isOnline(room.id, me.id)) emit(room.id, 'presence', { memberId: me.id, online: false });
    });
    return;
  }

  throw new HttpError(404, '없는 API');
}

// ───────────── 정적 파일 ─────────────
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
};
function serveStatic(req, res, url) {
  let p;
  try { p = decodeURIComponent(url.pathname); } catch { p = '/'; }
  if (p === '/') p = '/index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(p));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(404); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('content-security-policy',
    "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self'; script-src 'self'; worker-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) await api(req, res, url);
    else serveStatic(req, res, url);
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) json(res, status, { error: status === 500 ? '서버 오류' : e.message });
    else res.destroy();
  }
});
server.requestTimeout = 0; // 큰 파일 업로드 허용

server.listen(PORT, HOST, () => console.log(`둘만 메신저 실행 중 → http://localhost:${PORT}`));
