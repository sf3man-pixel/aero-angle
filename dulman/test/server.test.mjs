import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as mt from '../public/mtproto.js';

const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dulman-'));
let srv;

test.before(async () => {
  srv = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT, HOST: '127.0.0.1', DATA_DIR: dir }, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { await fetch(BASE); return; } catch { await new Promise((r) => setTimeout(r, 100)); } }
});
test.after(() => { srv.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

const call = async (method, url, body, token) => {
  const r = await fetch(BASE + url, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const pub = () => mt.toHex(mt.generateKeyPair().pub);

test('정원이 차면 초대 마감, 보는즉시삭제, 파일 삭제', async () => {
  const A = (await call('POST', '/api/rooms', { name: 'A', capacity: 3, retention: { mode: 'read' }, pub: pub() })).body;
  const code = A.inviteCode;
  const B = (await call('POST', '/api/join', { code, name: 'B', pub: pub() })).body;
  const C = (await call('POST', '/api/join', { code, name: 'C', pub: pub() })).body;
  assert.equal(C.inviteCode, null);
  assert.equal((await call('POST', '/api/join', { code, name: 'D', pub: pub() })).status, 404);

  // 파일 업로드
  const up = await fetch(`${BASE}/api/rooms/${A.roomId}/files`, { method: 'POST', headers: { authorization: 'Bearer ' + A.token }, body: new Uint8Array(4096) });
  const { fileId } = await up.json();
  const fake = Buffer.alloc(80, 1).toString('base64');
  const payloads = { [A.me.id]: fake, [B.me.id]: fake, [C.me.id]: fake };
  const msg = (await call('POST', `/api/rooms/${A.roomId}/messages`, { payloads, files: [fileId] }, A.token)).body;
  assert.equal(msg.burn, true);
  // B는 자기 몫 암호문만 받음
  const listB = (await call('GET', `/api/rooms/${A.roomId}/messages`, null, B.token)).body.messages.filter((m) => !m.sys);
  assert.equal(listB.length, 1);
  assert.equal(listB[0].payload, fake);

  await call('POST', `/api/rooms/${A.roomId}/read`, { upTo: msg.id }, B.token);
  assert.equal((await call('GET', `/api/rooms/${A.roomId}/messages`, null, A.token)).body.messages.filter((m) => !m.sys).length, 1);
  await call('POST', `/api/rooms/${A.roomId}/read`, { upTo: msg.id }, C.token);
  assert.equal((await call('GET', `/api/rooms/${A.roomId}/messages`, null, A.token)).body.messages.filter((m) => !m.sys).length, 0);

  // 메시지는 지워졌지만 첨부파일은 모두 받을 때까지 남음
  for (const t of [B.token, C.token]) {
    const r = await fetch(`${BASE}/api/rooms/${A.roomId}/files/${fileId}`, { headers: { authorization: 'Bearer ' + t } });
    assert.equal(r.status, 200); await r.arrayBuffer();
  }
  let goneStatus;
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const gone = await fetch(`${BASE}/api/rooms/${A.roomId}/files/${fileId}`, { headers: { authorization: 'Bearer ' + B.token } });
    goneStatus = gone.status; await gone.arrayBuffer().catch(() => {});
    if (goneStatus === 404) break;
  }
  assert.equal(goneStatus, 404);

  // 방장만 설정 변경
  assert.equal((await call('POST', `/api/rooms/${A.roomId}/settings`, { retention: { mode: 'ttl', ttl: 86400000 } }, B.token)).status, 403);
  assert.equal((await call('POST', `/api/rooms/${A.roomId}/settings`, { retention: { mode: 'ttl', ttl: 86400000 } }, A.token)).status, 200);
  const m2 = (await call('POST', `/api/rooms/${A.roomId}/messages`, { payloads }, A.token)).body;
  assert.ok(Math.abs(m2.expiresAt - (Date.now() + 86400000)) < 5000);
});

test('한쪽이 지우면 모두에게서 삭제 (메시지 하나 / 대화방 전체), 캡처 알림', async () => {
  const A = (await call('POST', '/api/rooms', { name: 'A', capacity: 2, retention: { mode: 'forever' }, pub: pub() })).body;
  const B = (await call('POST', '/api/join', { code: A.inviteCode, name: 'B', pub: pub() })).body;
  const fake = Buffer.alloc(80, 1).toString('base64');
  const msg = (await call('POST', `/api/rooms/${A.roomId}/messages`, { payloads: { [A.me.id]: fake, [B.me.id]: fake } }, A.token)).body;
  // B(받은 사람)가 지워도 A 쪽에서도 사라짐
  assert.equal((await call('DELETE', `/api/rooms/${A.roomId}/messages/${msg.id}`, null, B.token)).status, 200);
  const left = (await call('GET', `/api/rooms/${A.roomId}/messages`, null, A.token)).body.messages;
  assert.equal(left.filter((m) => !m.sys).length, 0);

  await call('POST', `/api/rooms/${A.roomId}/alert`, { type: 'capture' }, B.token);
  const sys = (await call('GET', `/api/rooms/${A.roomId}/messages`, null, A.token)).body.messages.filter((m) => m.sys);
  assert.ok(sys.some((m) => m.text.includes('캡처')));

  // 방장이 아닌 B가 방을 지워도 전체 삭제
  assert.equal((await call('DELETE', `/api/rooms/${A.roomId}`, null, B.token)).status, 200);
  assert.equal((await call('GET', `/api/rooms/${A.roomId}`, null, A.token)).status, 404);
});
