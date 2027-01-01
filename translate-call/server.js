// Serves the page, introduces the two browsers to each other, and hands out
// short-lived OpenAI tokens. Call audio and video never pass through here.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';

const LANGS = new Set(['ko', 'en', 'ja', 'zh', 'es', 'pt', 'fr', 'de', 'it', 'ru', 'hi', 'id', 'vi']);
const ROOM_HOURS = 24;
const TOKENS_PER_ROOM_PER_HOUR = 30;
const FILES = {
  '/app.js': ['app.js', 'text/javascript'],
  '/i18n.js': ['i18n.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
};

export function createServer(env = process.env) {
  const apiKey = env.OPENAI_API_KEY || '';
  const apiBase = env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
  const password = env.HOST_PASSWORD || randomBytes(6).toString('hex');
  if (!env.HOST_PASSWORD) console.log(`HOST_PASSWORD가 없어 임시 비밀번호를 만들었어요: ${password}`);
  if (!apiKey) console.log('OPENAI_API_KEY가 없어요. 영상통화는 되지만 통역은 되지 않습니다.');

  const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  if (env.TURN_URL) {
    iceServers.push({ urls: env.TURN_URL.split(','), username: env.TURN_USERNAME, credential: env.TURN_CREDENTIAL });
  }

  // A room link signs its own expiry, so links survive a server restart.
  const linkKey = createHash('sha256').update(`room-link:${password}`).digest();
  const sign = (body) => createHmac('sha256', linkKey).update(body).digest().subarray(0, 16);
  const makeRoom = () => {
    const body = Buffer.alloc(16);
    randomBytes(12).copy(body);
    body.writeUInt32BE(Math.floor(Date.now() / 1000) + ROOM_HOURS * 3600, 12);
    return Buffer.concat([body, sign(body)]).toString('base64url');
  };
  const roomIsValid = (id) => {
    if (!/^[\w-]{43}$/.test(id || '')) return false;
    const raw = Buffer.from(id, 'base64url');
    const body = raw.subarray(0, 16);
    return timingSafeEqual(raw.subarray(16), sign(body)) && body.readUInt32BE(12) > Date.now() / 1000;
  };

  const digest = (s) => createHash('sha256').update(String(s)).digest();
  let wrongGuesses = [];

  const json = (res, status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  };

  async function createRoom(req, res) {
    let text = '';
    for await (const chunk of req) {
      text += chunk;
      if (text.length > 2000) return json(res, 413, { error: 'too_large' });
    }
    wrongGuesses = wrongGuesses.filter((t) => t > Date.now() - 60_000);
    if (wrongGuesses.length >= 10) return json(res, 429, { error: 'too_many' });
    let given;
    try { given = JSON.parse(text).password; } catch { return json(res, 400, { error: 'bad_request' }); }
    if (!timingSafeEqual(digest(given), digest(password))) {
      wrongGuesses.push(Date.now());
      return json(res, 403, { error: 'wrong_password' });
    }
    json(res, 200, { room: makeRoom(), translation: Boolean(apiKey) });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const { pathname } = new URL(req.url, 'http://x');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Security-Policy',
        "default-src 'self'; connect-src 'self' ws: wss: https://api.openai.com; media-src 'self' blob: mediastream:; frame-ancestors 'none'");
      if (req.method === 'POST' && pathname === '/api/rooms') return await createRoom(req, res);
      if (req.method !== 'GET') return json(res, 405, { error: 'method' });
      if (pathname === '/healthz') return json(res, 200, { ok: true });
      const [file, type] = FILES[pathname]
        || (pathname === '/' || pathname.startsWith('/c/') ? ['index.html', 'text/html'] : []);
      if (!file) return json(res, 404, { error: 'not_found' });
      const body = await readFile(new URL(`public/${file}`, import.meta.url));
      res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-cache' });
      res.end(body);
    } catch (err) {
      console.error(err.message);
      if (!res.headersSent) json(res, 500, { error: 'server' });
    }
  });

  const rooms = new Map(); // id -> { members: Map<clientId, socket>, issued: number[] }
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });
  const send = (ws, data) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(data));

  async function mintToken(language) {
    const res = await fetch(`${apiBase}/realtime/translations/client_secrets`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        expires_after: { anchor: 'created_at', seconds: 60 },
        session: {
          model: 'gpt-realtime-translate',
          audio: {
            input: { transcription: { model: 'gpt-realtime-whisper' }, noise_reduction: null },
            output: { language },
          },
        },
      }),
    });
    if (!res.ok) throw new Error(`OpenAI ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return (await res.json()).value;
  }

  function startPair(room) {
    const [first, second] = room.members.values();
    send(first, { type: 'ready', initiator: true, peerLang: second.lang, iceServers });
    send(second, { type: 'ready', initiator: false, peerLang: first.lang, iceServers });
  }

  wss.on('connection', (ws) => {
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => {});
    let room;
    let roomId;
    const peer = () => room && [...room.members.values()].find((m) => m !== ws);

    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'join' && !room) {
        const fail = (reason) => { send(ws, { type: 'refused', reason }); ws.close(); };
        if (!roomIsValid(msg.room)) return fail('expired');
        if (!LANGS.has(msg.lang) || !/^[\w-]{8,64}$/.test(msg.clientId || '')) return fail('bad');
        const target = rooms.get(msg.room) || { members: new Map(), issued: [] };
        const old = target.members.get(msg.clientId);
        if (!old && target.members.size >= 2) return fail('full');
        room = target;
        roomId = msg.room;
        ws.lang = msg.lang;
        ws.clientId = msg.clientId;
        rooms.set(roomId, room);
        room.members.set(ws.clientId, ws); // the same browser coming back replaces its old socket
        old?.close();
        if (room.members.size === 2) startPair(room);
        else send(ws, { type: 'waiting' });
        return;
      }
      if (!room || room.members.get(ws.clientId) !== ws) return;

      if (msg.type === 'signal' && peer()) return send(peer(), { type: 'signal', data: msg.data });

      // Tokens cost money, so only someone in a live two-person call gets one.
      if (msg.type === 'token') {
        if (!apiKey) return send(ws, { type: 'token', error: 'no_key' });
        if (!peer()) return send(ws, { type: 'token', error: 'alone' });
        room.issued = room.issued.filter((t) => t > Date.now() - 3600_000);
        if (room.issued.length >= TOKENS_PER_ROOM_PER_HOUR) return send(ws, { type: 'token', error: 'limit' });
        room.issued.push(Date.now());
        try {
          send(ws, { type: 'token', value: await mintToken(ws.lang) });
        } catch (err) {
          console.error('통역 연결 실패:', err.message);
          send(ws, { type: 'token', error: 'openai' });
        }
      }
    });

    ws.on('close', () => {
      if (!room || room.members.get(ws.clientId) !== ws) return;
      room.members.delete(ws.clientId);
      for (const other of room.members.values()) send(other, { type: 'peer-left' });
    });
  });

  const timer = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false;
      ws.ping();
    }
    // Keep empty rooms for an hour so leaving and rejoining cannot reset the token limit.
    for (const [id, r] of rooms) {
      if (!r.members.size && !r.issued.some((t) => t > Date.now() - 3600_000)) rooms.delete(id);
    }
  }, 20_000);
  server.on('close', () => clearInterval(timer));
  return server;
}

if (import.meta.main ?? process.argv[1] === new URL(import.meta.url).pathname) {
  const port = process.env.PORT || 3000;
  createServer().listen(port, () => console.log(`열렸어요: http://localhost:${port}`));
}
