import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createServer } from '../server.js';

const listen = async (server) => { server.listen(0); await once(server, 'listening'); return server.address().port; };

async function setup(t) {
  const requests = [];
  const openai = http.createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
    res.end(JSON.stringify({ value: 'ek_test' }));
  });
  const aiPort = await listen(openai);
  const server = createServer({ OPENAI_API_KEY: 'sk-secret', HOST_PASSWORD: 'pw', OPENAI_BASE_URL: `http://localhost:${aiPort}/v1` });
  const port = await listen(server);
  const sockets = [];
  t.after(() => { sockets.forEach((s) => s.terminate()); server.close(); openai.close(); });
  const create = (password) => fetch(`http://localhost:${port}/api/rooms`, { method: 'POST', body: JSON.stringify({ password }) });
  const join = async (room, lang, clientId) => {
    const ws = new WebSocket(`ws://localhost:${port}/ws`);
    sockets.push(ws);
    const inbox = []; let wake;
    ws.on('message', (d) => { inbox.push(JSON.parse(d)); wake?.(); });
    await once(ws, 'open');
    const next = async () => { while (!inbox.length) await new Promise((r) => { wake = r; }); return inbox.shift(); };
    const send = (m) => ws.send(JSON.stringify(m));
    send({ type: 'join', room, lang, clientId });
    return { ws, next, send };
  };
  return { port, requests, create, join };
}

test('only the password holder can create rooms, and guessing is limited', async (t) => {
  const { create } = await setup(t);
  assert.equal((await create('pw')).status, 200);
  for (let i = 0; i < 10; i++) assert.equal((await create('no')).status, 403);
  assert.equal((await create('pw')).status, 429);
});

test('two people are paired, each gets a token in their own language, a third is refused', async (t) => {
  const { create, join, requests } = await setup(t);
  const { room } = await (await create('pw')).json();
  const a = await join(room, 'ko', 'client-aaa');
  assert.equal((await a.next()).type, 'waiting');
  a.send({ type: 'token' });
  assert.equal((await a.next()).error, 'alone');
  const b = await join(room, 'en', 'client-bbb');
  const [ra, rb] = [await a.next(), await b.next()];
  assert.deepEqual([ra.initiator, ra.peerLang, rb.initiator, rb.peerLang], [true, 'en', false, 'ko']);
  const c = await join(room, 'fr', 'client-ccc');
  assert.equal((await c.next()).reason, 'full');
  a.send({ type: 'signal', data: { x: 1 } });
  assert.deepEqual(await b.next(), { type: 'signal', data: { x: 1 } });
  a.send({ type: 'token' });
  assert.deepEqual(await a.next(), { type: 'token', value: 'ek_test' });
  assert.equal(requests[0].url, '/v1/realtime/translations/client_secrets');
  assert.equal(requests[0].auth, 'Bearer sk-secret');
  assert.equal(requests[0].body.session.audio.output.language, 'ko');
  b.ws.close();
  assert.equal((await a.next()).type, 'peer-left');
  const b2 = await join(room, 'en', 'client-bbb');
  assert.equal((await b2.next()).type, 'ready');
});

test('forged room links and private files are refused', async (t) => {
  const { create, join, port } = await setup(t);
  const { room } = await (await create('pw')).json();
  const forged = (room[0] === 'A' ? 'B' : 'A') + room.slice(1);
  const x = await join(forged, 'ko', 'client-aaa');
  assert.equal((await x.next()).reason, 'expired');
  for (const path of ['/server.js', '/.env', '/package.json']) {
    assert.equal((await fetch(`http://localhost:${port}${path}`)).status, 404);
  }
});
