// mtproto.js — 텔레그램 "비밀 대화(Secret Chat)" 종단간 암호화 방식 구현
//
//   · 키 교환 : 2048비트 Diffie–Hellman (안전소수 p, g = 2)
//   · 암호화  : MTProto 2.0 — AES-256-IGE, msg_key = SHA-256 기반
//   · 키 지문 : key_fingerprint = SHA-1(auth_key) 하위 64비트
//   · 키 시각화: SHA-1(key)[0..16] + SHA-256(key + g_a)[0..20]  (12×12 격자 + 이모지)
//
// 브라우저(비보안 http 포함)와 Node 양쪽에서 동작하도록 SHA-1/SHA-256/AES를
// 순수 JS로 구현했습니다. 난수는 crypto.getRandomValues 를 사용합니다.

// ───────────────────────── 공통 유틸 ─────────────────────────
export function toHex(bytes) {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

export function fromHex(hex) {
  if (typeof hex !== 'string' || hex.length % 2 || /[^0-9a-f]/i.test(hex)) throw new Error('잘못된 hex 문자열');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

export function concat(...arrs) {
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let off = 0;
  for (const a of arrs) { out.set(a, off); off += a.length; }
  return out;
}

export function randomBytes(n) {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i += 65536) globalThis.crypto.getRandomValues(b.subarray(i, Math.min(n, i + 65536)));
  return b;
}

function randomInt(maxExclusive) {
  // 편향 없는 정수 난수
  const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
  const buf = new Uint32Array(1);
  do globalThis.crypto.getRandomValues(buf); while (buf[0] >= limit);
  return buf[0] % maxExclusive;
}

function ctEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

// ───────────────────────── SHA-1 / SHA-256 ─────────────────────────
function mdPad(msg) {
  const l = msg.length;
  const n = ((l + 9 + 63) >> 6) << 6;
  const m = new Uint8Array(n);
  m.set(msg);
  m[l] = 0x80;
  const dv = new DataView(m.buffer);
  dv.setUint32(n - 8, Math.floor(l / 0x20000000));
  dv.setUint32(n - 4, (l << 3) >>> 0);
  return dv;
}

const rotr = (x, n) => (x >>> n) | (x << (32 - n));
const rotl = (x, n) => (x << n) | (x >>> (32 - n));

const K256 = new Uint32Array(64);
const H256 = new Uint32Array(8);
(() => {
  const primes = [];
  for (let n = 2; primes.length < 64; n++) if (primes.every((p) => n % p)) primes.push(n);
  const frac = (x) => ((x - Math.floor(x)) * 0x100000000) >>> 0;
  primes.forEach((p, i) => {
    K256[i] = frac(Math.cbrt(p));
    if (i < 8) H256[i] = frac(Math.sqrt(p));
  });
})();

export function sha256(msg) {
  const dv = mdPad(msg);
  const H = Array.from(H256);
  const W = new Uint32Array(64);
  for (let off = 0; off < dv.byteLength; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = W[i - 15], y = W[i - 2];
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K256[i] + W[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    [a, b, c, d, e, f, g, h].forEach((v, i) => { H[i] = (H[i] + v) >>> 0; });
  }
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  H.forEach((v, i) => odv.setUint32(i * 4, v));
  return out;
}

export function sha1(msg) {
  const dv = mdPad(msg);
  const H = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
  const W = new Uint32Array(80);
  for (let off = 0; off < dv.byteLength; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 80; i++) W[i] = rotl(W[i - 3] ^ W[i - 8] ^ W[i - 14] ^ W[i - 16], 1);
    let [a, b, c, d, e] = H;
    for (let i = 0; i < 80; i++) {
      let f, k;
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const t = (rotl(a, 5) + f + e + k + W[i]) >>> 0;
      e = d; d = c; c = rotl(b, 30) >>> 0; b = a; a = t;
    }
    [a, b, c, d, e].forEach((v, i) => { H[i] = (H[i] + v) >>> 0; });
  }
  const out = new Uint8Array(20);
  const odv = new DataView(out.buffer);
  H.forEach((v, i) => odv.setUint32(i * 4, v));
  return out;
}

// ───────────────────────── AES-256 (32비트 T-테이블) ─────────────────────────
const SBOX = new Uint8Array(256);
const INV_SBOX = new Uint8Array(256);
(() => {
  const rotl8 = (x, s) => ((x << s) | (x >> (8 - s))) & 0xff;
  let p = 1, q = 1;
  do {
    p = (p ^ (p << 1) ^ (p & 0x80 ? 0x1b : 0)) & 0xff; // p × 3
    q ^= q << 1; q ^= q << 2; q ^= q << 4; q &= 0xff;   // q ÷ 3
    if (q & 0x80) q ^= 0x09;
    const x = q ^ rotl8(q, 1) ^ rotl8(q, 2) ^ rotl8(q, 3) ^ rotl8(q, 4) ^ 0x63;
    SBOX[p] = x;
    INV_SBOX[x] = p;
  } while (p !== 1);
  SBOX[0] = 0x63;
  INV_SBOX[0x63] = 0;
})();

const xtime = (a) => ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 0xff;
function gmul(a, b) {
  let r = 0;
  while (b) { if (b & 1) r ^= a; a = xtime(a); b >>= 1; }
  return r;
}
const Te0 = new Uint32Array(256), Te1 = new Uint32Array(256), Te2 = new Uint32Array(256), Te3 = new Uint32Array(256);
const Td0 = new Uint32Array(256), Td1 = new Uint32Array(256), Td2 = new Uint32Array(256), Td3 = new Uint32Array(256);
for (let x = 0; x < 256; x++) {
  const s = SBOX[x], s2 = xtime(s), s3 = s2 ^ s;
  Te0[x] = ((s2 << 24) | (s << 16) | (s << 8) | s3) >>> 0;
  Te1[x] = rotr(Te0[x], 8) >>> 0; Te2[x] = rotr(Te0[x], 16) >>> 0; Te3[x] = rotr(Te0[x], 24) >>> 0;
  const i = INV_SBOX[x];
  Td0[x] = ((gmul(i, 14) << 24) | (gmul(i, 9) << 16) | (gmul(i, 13) << 8) | gmul(i, 11)) >>> 0;
  Td1[x] = rotr(Td0[x], 8) >>> 0; Td2[x] = rotr(Td0[x], 16) >>> 0; Td3[x] = rotr(Td0[x], 24) >>> 0;
}

const rd32 = (b, o) => (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
function wr32(b, o, v) { b[o] = v >>> 24; b[o + 1] = v >>> 16; b[o + 2] = v >>> 8; b[o + 3] = v; }
const subWord = (t) => (SBOX[t >>> 24] << 24) | (SBOX[(t >>> 16) & 255] << 16) | (SBOX[(t >>> 8) & 255] << 8) | SBOX[t & 255];

function encKey(key) {
  if (key.length !== 32) throw new Error('AES-256 키는 32바이트여야 합니다');
  const w = new Int32Array(60);
  for (let i = 0; i < 8; i++) w[i] = rd32(key, i * 4);
  let rcon = 1;
  for (let i = 8; i < 60; i++) {
    let t = w[i - 1];
    if (i % 8 === 0) { t = subWord((t << 8) | (t >>> 24)) ^ (rcon << 24); rcon = xtime(rcon); }
    else if (i % 8 === 4) t = subWord(t);
    w[i] = w[i - 8] ^ t;
  }
  return w;
}
function decKey(key) {
  const e = encKey(key), d = new Int32Array(60);
  for (let r = 0; r <= 14; r++) for (let c = 0; c < 4; c++) {
    let w = e[(14 - r) * 4 + c];
    if (r > 0 && r < 14) w = Td0[SBOX[w >>> 24]] ^ Td1[SBOX[(w >>> 16) & 255]] ^ Td2[SBOX[(w >>> 8) & 255]] ^ Td3[SBOX[w & 255]];
    d[r * 4 + c] = w;
  }
  return d;
}

const OUT = new Int32Array(4);
function encWords(s0, s1, s2, s3, k) {
  s0 ^= k[0]; s1 ^= k[1]; s2 ^= k[2]; s3 ^= k[3];
  for (let ki = 4; ki < 56; ki += 4) {
    const t0 = Te0[s0 >>> 24] ^ Te1[(s1 >>> 16) & 255] ^ Te2[(s2 >>> 8) & 255] ^ Te3[s3 & 255] ^ k[ki];
    const t1 = Te0[s1 >>> 24] ^ Te1[(s2 >>> 16) & 255] ^ Te2[(s3 >>> 8) & 255] ^ Te3[s0 & 255] ^ k[ki + 1];
    const t2 = Te0[s2 >>> 24] ^ Te1[(s3 >>> 16) & 255] ^ Te2[(s0 >>> 8) & 255] ^ Te3[s1 & 255] ^ k[ki + 2];
    const t3 = Te0[s3 >>> 24] ^ Te1[(s0 >>> 16) & 255] ^ Te2[(s1 >>> 8) & 255] ^ Te3[s2 & 255] ^ k[ki + 3];
    s0 = t0; s1 = t1; s2 = t2; s3 = t3;
  }
  const S = SBOX;
  OUT[0] = ((S[s0 >>> 24] << 24) | (S[(s1 >>> 16) & 255] << 16) | (S[(s2 >>> 8) & 255] << 8) | S[s3 & 255]) ^ k[56];
  OUT[1] = ((S[s1 >>> 24] << 24) | (S[(s2 >>> 16) & 255] << 16) | (S[(s3 >>> 8) & 255] << 8) | S[s0 & 255]) ^ k[57];
  OUT[2] = ((S[s2 >>> 24] << 24) | (S[(s3 >>> 16) & 255] << 16) | (S[(s0 >>> 8) & 255] << 8) | S[s1 & 255]) ^ k[58];
  OUT[3] = ((S[s3 >>> 24] << 24) | (S[(s0 >>> 16) & 255] << 16) | (S[(s1 >>> 8) & 255] << 8) | S[s2 & 255]) ^ k[59];
}
function decWords(s0, s1, s2, s3, k) {
  s0 ^= k[0]; s1 ^= k[1]; s2 ^= k[2]; s3 ^= k[3];
  for (let ki = 4; ki < 56; ki += 4) {
    const t0 = Td0[s0 >>> 24] ^ Td1[(s3 >>> 16) & 255] ^ Td2[(s2 >>> 8) & 255] ^ Td3[s1 & 255] ^ k[ki];
    const t1 = Td0[s1 >>> 24] ^ Td1[(s0 >>> 16) & 255] ^ Td2[(s3 >>> 8) & 255] ^ Td3[s2 & 255] ^ k[ki + 1];
    const t2 = Td0[s2 >>> 24] ^ Td1[(s1 >>> 16) & 255] ^ Td2[(s0 >>> 8) & 255] ^ Td3[s3 & 255] ^ k[ki + 2];
    const t3 = Td0[s3 >>> 24] ^ Td1[(s2 >>> 16) & 255] ^ Td2[(s1 >>> 8) & 255] ^ Td3[s0 & 255] ^ k[ki + 3];
    s0 = t0; s1 = t1; s2 = t2; s3 = t3;
  }
  const S = INV_SBOX;
  OUT[0] = ((S[s0 >>> 24] << 24) | (S[(s3 >>> 16) & 255] << 16) | (S[(s2 >>> 8) & 255] << 8) | S[s1 & 255]) ^ k[56];
  OUT[1] = ((S[s1 >>> 24] << 24) | (S[(s0 >>> 16) & 255] << 16) | (S[(s3 >>> 8) & 255] << 8) | S[s2 & 255]) ^ k[57];
  OUT[2] = ((S[s2 >>> 24] << 24) | (S[(s1 >>> 16) & 255] << 16) | (S[(s0 >>> 8) & 255] << 8) | S[s3 & 255]) ^ k[58];
  OUT[3] = ((S[s3 >>> 24] << 24) | (S[(s2 >>> 16) & 255] << 16) | (S[(s1 >>> 8) & 255] << 8) | S[s0 & 255]) ^ k[59];
}

function blockOp(block, k, fn) {
  fn(rd32(block, 0), rd32(block, 4), rd32(block, 8), rd32(block, 12), k);
  const o = new Uint8Array(16);
  for (let i = 0; i < 4; i++) wr32(o, i * 4, OUT[i]);
  return o;
}
// 테스트용
export const _aes = {
  encryptBlock: (block, key) => blockOp(block, encKey(key), encWords),
  decryptBlock: (block, key) => blockOp(block, decKey(key), decWords),
};

// ───────────────────────── AES-256-IGE ─────────────────────────
// iv(32바이트) = c₀(16) ‖ p₀(16)
//   암호화: cᵢ = E(pᵢ ⊕ cᵢ₋₁) ⊕ pᵢ₋₁
//   복호화: pᵢ = D(cᵢ ⊕ pᵢ₋₁) ⊕ cᵢ₋₁
function ige(data, key, iv, decrypt, onProgress) {
  if (data.length % 16) throw new Error('IGE 입력은 16바이트 배수여야 합니다');
  const k = decrypt ? decKey(key) : encKey(key);
  const fn = decrypt ? decWords : encWords;
  const out = new Uint8Array(data.length);
  let c0 = rd32(iv, 0), c1 = rd32(iv, 4), c2 = rd32(iv, 8), c3 = rd32(iv, 12);   // 이전 암호문 블록
  let p0 = rd32(iv, 16), p1 = rd32(iv, 20), p2 = rd32(iv, 24), p3 = rd32(iv, 28); // 이전 평문 블록
  const STEP = 1 << 20;
  for (let off = 0; off < data.length; off += 16) {
    const a0 = rd32(data, off), a1 = rd32(data, off + 4), a2 = rd32(data, off + 8), a3 = rd32(data, off + 12);
    if (!decrypt) {
      fn(a0 ^ c0, a1 ^ c1, a2 ^ c2, a3 ^ c3, k);
      c0 = OUT[0] ^ p0; c1 = OUT[1] ^ p1; c2 = OUT[2] ^ p2; c3 = OUT[3] ^ p3;
      p0 = a0; p1 = a1; p2 = a2; p3 = a3;
      wr32(out, off, c0); wr32(out, off + 4, c1); wr32(out, off + 8, c2); wr32(out, off + 12, c3);
    } else {
      fn(a0 ^ p0, a1 ^ p1, a2 ^ p2, a3 ^ p3, k);
      p0 = OUT[0] ^ c0; p1 = OUT[1] ^ c1; p2 = OUT[2] ^ c2; p3 = OUT[3] ^ c3;
      c0 = a0; c1 = a1; c2 = a2; c3 = a3;
      wr32(out, off, p0); wr32(out, off + 4, p1); wr32(out, off + 8, p2); wr32(out, off + 12, p3);
    }
    if (onProgress && (off & (STEP - 1)) === 0) onProgress(off / data.length);
  }
  return out;
}
export const igeEncrypt = (data, key, iv, onProgress) => ige(data, key, iv, false, onProgress);
export const igeDecrypt = (data, key, iv, onProgress) => ige(data, key, iv, true, onProgress);

// ───────────────────────── 파일 암호화 (텔레그램 비밀대화 파일 방식) ─────────────────────────
// 파일마다 새 난수 key(32)/iv(32)로 AES-256-IGE 암호화. key/iv 는 종단간 암호화된 메시지 안에만 담긴다.
// 추가로 암호문 SHA-256 을 메시지에 넣어 서버가 파일을 바꿔치기하면 탐지한다.
export function encryptFile(bytes, onProgress) {
  const key = randomBytes(32), iv = randomBytes(32);
  const padded = new Uint8Array(Math.ceil((bytes.length || 1) / 16) * 16);
  padded.set(bytes);
  padded.set(randomBytes(padded.length - bytes.length), bytes.length);
  const data = igeEncrypt(padded, key, iv, onProgress);
  return { data, key: toHex(key), iv: toHex(iv), sha: toHex(sha256(data)), size: bytes.length };
}
export function decryptFile(data, meta, onProgress) {
  if (toHex(sha256(data)) !== meta.sha) throw new Error('파일 무결성 검증 실패');
  return igeDecrypt(data, fromHex(meta.key), fromHex(meta.iv), onProgress).subarray(0, meta.size);
}

// ───────────────────────── Diffie–Hellman ─────────────────────────
// RFC 3526 2048비트 MODP 그룹(안전소수). p mod 8 = 7 이므로 텔레그램 규칙상 g = 2 사용 가능.
export const DH_PRIME = BigInt('0x' +
  'ffffffffffffffffc90fdaa22168c234c4c6628b80dc1cd129024e088a67cc74' +
  '020bbea63b139b22514a08798e3404ddef9519b3cd3a431b302b0a6df25f1437' +
  '4fe1356d6d51c245e485b576625e7ec6f44c42e9a637ed6b0bff5cb6f406b7ed' +
  'ee386bfb5a899fa5ae9f24117c4b1fe649286651ece45b3dc2007cb8a163bf05' +
  '98da48361c55d39a69163fa8fd24cf5f83655d23dca3ad961c62f356208552bb' +
  '9ed529077096966d670c354e4abc9804f1746c08ca18217c32905e462e36ce3b' +
  'e39e772c180e86039b2783a2ec07a28fb5c55df06f4c52c9de2bcbf695581718' +
  '3995497cea956ae515d2261898fa051015728e5a8aacaa68ffffffffffffffff');
export const DH_G = 2n;

const bytesToBig = (b) => BigInt('0x' + (toHex(b) || '0'));
function bigToBytes(n, len = 256) {
  const hex = n.toString(16).padStart(len * 2, '0');
  if (hex.length > len * 2) throw new Error('수가 너무 큽니다');
  return fromHex(hex);
}

function modPow(base, exp, mod) {
  let r = 1n;
  base %= mod;
  while (exp > 0n) {
    if (exp & 1n) r = (r * base) % mod;
    exp >>= 1n;
    base = (base * base) % mod;
  }
  return r;
}

/** 텔레그램 규칙: 1 < g_x < p-1 이고 2^(2048-64) ≤ g_x ≤ p - 2^(2048-64) */
export function checkDHValue(gx) {
  const v = bytesToBig(gx);
  const margin = 1n << (2048n - 64n);
  if (v <= 1n || v >= DH_PRIME - 1n || v < margin || v > DH_PRIME - margin) {
    throw new Error('상대방 공개키(g_a/g_b)가 안전 범위를 벗어났어요');
  }
}

/** 개인키 a(256바이트 난수)와 공개키 g^a mod p 생성 */
export function generateKeyPair() {
  for (;;) {
    const priv = randomBytes(256);
    const pub = bigToBytes(modPow(DH_G, bytesToBig(priv), DH_PRIME));
    try { checkDHValue(pub); return { priv, pub }; } catch { /* 극히 드묾 — 재시도 */ }
  }
}

/** auth_key = (g_b)^a mod p, 256바이트 */
export function computeAuthKey(priv, peerPub) {
  checkDHValue(peerPub);
  return bigToBytes(modPow(bytesToBig(peerPub), bytesToBig(priv), DH_PRIME));
}

/** key_fingerprint = SHA1(auth_key)의 하위 64비트(마지막 8바이트) */
export function keyFingerprint(authKey) {
  return sha1(authKey).slice(12, 20);
}

// ───────────────────────── MTProto 2.0 메시지 암호화 ─────────────────────────
// x = 0 : 비밀대화를 만든 사람(originator)이 보낸 메시지, x = 8 : 응답자(responder)
function deriveAesKeyIv(authKey, msgKey, x) {
  const a = sha256(concat(msgKey, authKey.subarray(x, x + 36)));
  const b = sha256(concat(authKey.subarray(40 + x, 76 + x), msgKey));
  const key = concat(a.subarray(0, 8), b.subarray(8, 24), a.subarray(24, 32));
  const iv = concat(b.subarray(0, 8), a.subarray(8, 24), b.subarray(24, 32));
  return { key, iv };
}

/**
 * 암호문 = key_fingerprint(8) ‖ msg_key(16) ‖ AES-256-IGE(len(4, LE) ‖ data ‖ 랜덤패딩 12~1024)
 */
export function encrypt(authKey, fromOriginator, data) {
  const x = fromOriginator ? 0 : 8;
  const len = data.length;
  const pad = 12 + ((16 - ((4 + len + 12) % 16)) % 16) + 16 * randomInt(63);
  const plain = new Uint8Array(4 + len + pad);
  new DataView(plain.buffer).setUint32(0, len, true);
  plain.set(data, 4);
  plain.set(randomBytes(pad), 4 + len);

  const msgKeyLarge = sha256(concat(authKey.subarray(88 + x, 120 + x), plain));
  const msgKey = msgKeyLarge.slice(8, 24);
  const { key, iv } = deriveAesKeyIv(authKey, msgKey, x);
  return concat(keyFingerprint(authKey), msgKey, igeEncrypt(plain, key, iv));
}

export function decrypt(authKey, fromOriginator, payload) {
  const x = fromOriginator ? 0 : 8;
  if (payload.length < 24 + 16 || (payload.length - 24) % 16) throw new Error('암호문 길이가 올바르지 않아요');
  if (!ctEqual(payload.subarray(0, 8), keyFingerprint(authKey))) throw new Error('키 지문이 일치하지 않아요');
  const msgKey = payload.subarray(8, 24);
  const { key, iv } = deriveAesKeyIv(authKey, msgKey, x);
  const plain = igeDecrypt(payload.subarray(24), key, iv);

  const check = sha256(concat(authKey.subarray(88 + x, 120 + x), plain)).subarray(8, 24);
  if (!ctEqual(check, msgKey)) throw new Error('msg_key 검증 실패 — 위조되었거나 손상된 메시지');
  const len = new DataView(plain.buffer).getUint32(0, true);
  const pad = plain.length - 4 - len;
  if (pad < 12 || pad > 1024) throw new Error('패딩 길이가 올바르지 않아요');
  return plain.slice(4, 4 + len);
}

// ───────────────────────── 키 시각화 ─────────────────────────
const EMOJI = [
  '🐶', '🐱', '🐭', '🐹', '🐰', '🦊', '🐻', '🐼', '🐨', '🐯', '🦁', '🐮', '🐷', '🐸', '🐵', '🐔',
  '🐧', '🐦', '🐤', '🦆', '🦉', '🐴', '🦄', '🐝', '🦋', '🐌', '🐞', '🐢', '🐙', '🦀', '🐬', '🐳',
  '🌵', '🌲', '🌴', '🍀', '🍁', '🌻', '🌹', '🌷', '🍎', '🍋', '🍉', '🍇', '🍓', '🍒', '🍑', '🍍',
  '🥝', '🥑', '🌽', '🥕', '🍄', '🍞', '🧀', '🍕', '🍩', '🍪', '🎂', '🍫', '🍭', '☕', '🎈', '⭐',
];

/** 양쪽 기기에서 같은 그림/이모지가 나와야 중간자(MITM)가 없다는 뜻입니다 */
export function keyVisualization(authKey, gA) {
  const h256 = sha256(concat(authKey, gA));
  const bits = concat(sha1(authKey).subarray(0, 16), h256.subarray(0, 20)); // 288비트 = 12×12 × 2비트
  const grid = [];
  for (let i = 0; i < 144; i++) grid.push((bits[i >> 2] >> ((i & 3) * 2)) & 3);
  const dv = new DataView(h256.buffer, h256.byteOffset, 32);
  const emoji = [0, 8, 16, 24].map((o) => EMOJI[Number(dv.getBigUint64(o) % BigInt(EMOJI.length))]);
  return { grid, emoji, hex: toHex(bits) };
}
