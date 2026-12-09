import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as mt from '../public/mtproto.js';

const buf = (u8) => Buffer.from(u8.buffer, u8.byteOffset, u8.length);

test('SHA-1 / SHA-256 이 Node 구현과 일치', () => {
  for (let len = 0; len < 300; len += 7) {
    const data = crypto.randomBytes(len);
    const u8 = new Uint8Array(data);
    assert.equal(mt.toHex(mt.sha256(u8)), crypto.createHash('sha256').update(data).digest('hex'));
    assert.equal(mt.toHex(mt.sha1(u8)), crypto.createHash('sha1').update(data).digest('hex'));
  }
});

test('AES-256 블록 암복호화가 Node(aes-256-ecb)와 일치', () => {
  for (let i = 0; i < 50; i++) {
    const key = crypto.randomBytes(32), block = crypto.randomBytes(16);
    const c = crypto.createCipheriv('aes-256-ecb', key, null).setAutoPadding(false);
    const expected = Buffer.concat([c.update(block), c.final()]);
    const got = mt._aes.encryptBlock(new Uint8Array(block), new Uint8Array(key));
    assert.deepEqual(buf(got), expected);
    assert.deepEqual(buf(mt._aes.decryptBlock(got, new Uint8Array(key))), block);
  }
});

test('AES-256-IGE 가 ECB 기반 참조 구현과 일치', () => {
  const key = crypto.randomBytes(32), iv = crypto.randomBytes(32), data = crypto.randomBytes(16 * 20);
  const ecb = (b) => { const c = crypto.createCipheriv('aes-256-ecb', key, null).setAutoPadding(false); return Buffer.concat([c.update(b), c.final()]); };
  let cPrev = iv.subarray(0, 16), pPrev = iv.subarray(16), ref = [];
  for (let o = 0; o < data.length; o += 16) {
    const p = data.subarray(o, o + 16);
    const x = Buffer.alloc(16); for (let i = 0; i < 16; i++) x[i] = p[i] ^ cPrev[i];
    const c = ecb(x); for (let i = 0; i < 16; i++) c[i] ^= pPrev[i];
    ref.push(c); cPrev = c; pPrev = p;
  }
  const enc = mt.igeEncrypt(new Uint8Array(data), new Uint8Array(key), new Uint8Array(iv));
  assert.deepEqual(buf(enc), Buffer.concat(ref));
  assert.deepEqual(buf(mt.igeDecrypt(enc, new Uint8Array(key), new Uint8Array(iv))), data);
});

test('DH 키 교환 — 양쪽이 같은 auth_key', () => {
  const A = mt.generateKeyPair(), B = mt.generateKeyPair();
  const kA = mt.computeAuthKey(A.priv, B.pub), kB = mt.computeAuthKey(B.priv, A.pub);
  assert.equal(kA.length, 256);
  assert.deepEqual(kA, kB);
  assert.throws(() => mt.checkDHValue(new Uint8Array(256).fill(0).fill(1, 255)));
  const pm1 = mt.fromHex((mt.DH_PRIME - 1n).toString(16));
  assert.throws(() => mt.checkDHValue(pm1));
  // Node 의 DH 구현과 교차 검증
  const node = crypto.createDiffieHellman(crypto.getDiffieHellman('modp14').getPrime(), Buffer.from([2]));
  node.generateKeys();
  const kNode = node.computeSecret(buf(A.pub));
  const kMine = mt.computeAuthKey(A.priv, new Uint8Array(node.getPublicKey()));
  assert.equal(mt.toHex(kMine).replace(/^0+/, ''), kNode.toString('hex').replace(/^0+/, ''));
});

test('MTProto 2.0 암호화 왕복 및 위조 탐지', () => {
  const A = mt.generateKeyPair(), B = mt.generateKeyPair();
  const key = mt.computeAuthKey(A.priv, B.pub);
  const other = mt.computeAuthKey(A.priv, mt.generateKeyPair().pub);
  for (const len of [0, 1, 15, 16, 17, 1000, 200000]) {
    const msg = new Uint8Array(crypto.randomBytes(len));
    for (const orig of [true, false]) {
      const enc = mt.encrypt(key, orig, msg);
      assert.equal((enc.length - 24) % 16, 0);
      const pad = enc.length - 24 - 4 - len;
      assert.ok(pad >= 12 && pad <= 1024, `pad ${pad}`);
      assert.deepEqual(mt.decrypt(key, orig, enc), msg);
      assert.throws(() => mt.decrypt(key, !orig, enc), /msg_key/); // 방향(x)이 다르면 실패
      assert.throws(() => mt.decrypt(other, orig, enc), /지문/);
      const bad = enc.slice(); bad[bad.length - 1] ^= 1;
      assert.throws(() => mt.decrypt(key, orig, bad), /msg_key/);
    }
  }
  // 같은 평문도 매번 다른 암호문
  const m = new TextEncoder().encode('사랑해');
  assert.notDeepEqual(mt.encrypt(key, true, m), mt.encrypt(key, true, m));
});

test('키 시각화가 양쪽에서 동일', () => {
  const A = mt.generateKeyPair(), B = mt.generateKeyPair();
  const vA = mt.keyVisualization(mt.computeAuthKey(A.priv, B.pub), A.pub);
  const vB = mt.keyVisualization(mt.computeAuthKey(B.priv, A.pub), A.pub);
  assert.deepEqual(vA, vB);
  assert.equal(vA.grid.length, 144);
  assert.equal(vA.emoji.length, 4);
});

test('파일 암호화 왕복 및 바꿔치기 탐지', () => {
  for (const len of [0, 1, 16, 12345]) {
    const f = new Uint8Array(crypto.randomBytes(len));
    const e = mt.encryptFile(f);
    assert.equal(e.data.length % 16, 0);
    assert.deepEqual(mt.decryptFile(e.data, e), f);
    const bad = e.data.slice(); bad[0] ^= 1;
    assert.throws(() => mt.decryptFile(bad, e), /무결성/);
  }
});
