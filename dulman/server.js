// 둘만 — 1:1 메신저 중계 서버 (외부 의존성 없음)
//
// 서버는 암호문만 저장·전달합니다. 메시지 내용과 auth_key 는 서버에 절대 오지 않습니다.
// 서버가 아는 것: 방 ID, 두 사람의 닉네임, DH 공개값(g_a, g_b), 키 지문, 암호문, 시각.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY = 12 * 1024 * 1024;
const PAGE = 100;

// ───────────── 저장소 (JSON 파일) ─────────────
fs.mkdirSync(DATA_DIR, { recursive: true });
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

// ───────────── 헬퍼 ─────────────
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest();
const newId = () => crypto.randomBytes(12).toString('base64url');
const isHex = (s, n) => typeof s === 'string' && s.length === n && /^[0-9a-f]+$/.test(s);
const cleanName = (n) => (typeof n === 'string' ? n.replace(/\s+/g, ' ').trim().slice(0, 20) : '');

const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32자(헷갈리는 0/O/1/I 제외)
const findByInvite = (code) => Object.values(db.rooms).find((r) => r.inviteCode && r.inviteCode === code);
function newInviteCode() {
  let s;
  do s = [...crypto.randomBytes(8)].map((b) => INVITE_ALPHABET[b & 31]).join('');
  while (findByInvite(s));
  return s;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new HttpError(413, '너무 커요')); req.destroy(); return; }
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
function emit(roomId, event, data) {
  const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const s of streams.get(roomId) || []) s.res.write(line);
}
setInterval(() => { for (const set of streams.values()) for (const s of set) s.res.write(': ping\n\n'); }, 25000).unref();

function roomView(room, me) {
  const peer = room.members.find((m) => m.id !== me.id);
  return {
    roomId: room.id,
    creatorId: room.creatorId,
    inviteCode: peer ? null : room.inviteCode,
    gA: room.gA, gB: room.gB || null, fp: room.fp || null,
    me: { id: me.id, name: me.name, readUpTo: me.readUpTo },
    peer: peer ? { id: peer.id, name: peer.name, readUpTo: peer.readUpTo, online: isOnline(room.id, peer.id) } : null,
    lastId: room.nextId - 1,
  };
}

function addMember(room, name) {
  const token = crypto.randomBytes(32).toString('base64url');
  const m = { id: newId(), name, tokenHash: hashToken(token).toString('hex'), readUpTo: 0, joinedAt: Date.now() };
  room.members.push(m);
  return { member: m, token };
}

// ───────────── API ─────────────
async function api(req, res, url) {
  const p = url.pathname;
  const M = req.method;

  // 방 만들기 (originator): g_a 를 올림
  if (M === 'POST' && p === '/api/rooms') {
    const body = await readJson(req);
    const name = cleanName(body.name);
    if (!name) throw new HttpError(400, '이름을 입력해 주세요');
    if (!isHex(body.gA, 512)) throw new HttpError(400, 'g_a 형식 오류');
    const room = { id: newId(), inviteCode: newInviteCode(), createdAt: Date.now(), gA: body.gA, members: [], messages: [], nextId: 1 };
    const { member, token } = addMember(room, name);
    room.creatorId = member.id;
    db.rooms[room.id] = room; save();
    return json(res, 201, { token, ...roomView(room, member) });
  }

  // 초대코드 조회 → g_a 받기
  let m = p.match(/^\/api\/invite\/([A-Z0-9]{8})$/);
  if (M === 'GET' && m) {
    const room = findByInvite(m[1]);
    if (!room || room.members.length >= 2) throw new HttpError(404, '초대코드가 없거나 이미 사용됐어요');
    return json(res, 200, { roomId: room.id, creatorName: room.members[0].name, gA: room.gA });
  }

  // 초대 수락 (responder): g_b 와 키 지문을 올림 → 방은 2명으로 잠김
  if (M === 'POST' && p === '/api/join') {
    const body = await readJson(req);
    const room = findByInvite(String(body.code || ''));
    if (!room || room.members.length >= 2) throw new HttpError(404, '초대코드가 없거나 이미 사용됐어요');
    const name = cleanName(body.name);
    if (!name) throw new HttpError(400, '이름을 입력해 주세요');
    if (!isHex(body.gB, 512) || !isHex(body.fp, 16)) throw new HttpError(400, 'g_b/지문 형식 오류');
    const { member, token } = addMember(room, name);
    room.gB = body.gB; room.fp = body.fp; room.inviteCode = null;
    save();
    const creator = room.members[0];
    emit(room.id, 'peer', roomView(room, creator));
    return json(res, 201, { token, ...roomView(room, member) });
  }

  m = p.match(/^\/api\/rooms\/([\w-]+)(\/[a-z]+)?$/);
  if (!m) throw new HttpError(404, '없는 API');
  const room = getRoom(m[1]);
  const me = authMember(room, req, url);
  const sub = m[2] || '';

  if (M === 'GET' && sub === '') return json(res, 200, roomView(room, me));

  if (M === 'DELETE' && sub === '') {
    emit(room.id, 'deleted', { by: me.id });
    for (const s of streams.get(room.id) || []) s.res.end();
    streams.delete(room.id);
    delete db.rooms[room.id]; save();
    return json(res, 200, { ok: true });
  }

  if (M === 'GET' && sub === '/messages') {
    const after = Number(url.searchParams.get('after')) || 0;
    const list = room.messages.filter((x) => x.id > after);
    return json(res, 200, { messages: list.slice(0, PAGE), more: list.length > PAGE });
  }

  if (M === 'POST' && sub === '/messages') {
    if (room.members.length < 2) throw new HttpError(409, '아직 상대방이 들어오지 않았어요');
    const body = await readJson(req);
    if (typeof body.payload !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(body.payload) || body.payload.length < 54) {
      throw new HttpError(400, '암호문 형식 오류');
    }
    const msg = { id: room.nextId++, from: me.id, ts: Date.now(), payload: body.payload };
    room.messages.push(msg); save();
    emit(room.id, 'message', msg);
    return json(res, 201, msg);
  }

  if (M === 'POST' && sub === '/read') {
    const body = await readJson(req);
    const upTo = Math.min(Number(body.upTo) || 0, room.nextId - 1);
    if (upTo > me.readUpTo) { me.readUpTo = upTo; save(); emit(room.id, 'read', { memberId: me.id, upTo }); }
    return json(res, 200, { ok: true });
  }

  if (M === 'GET' && sub === '/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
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
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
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
  }
});

server.listen(PORT, HOST, () => console.log(`둘만 메신저 실행 중 → http://localhost:${PORT}`));
