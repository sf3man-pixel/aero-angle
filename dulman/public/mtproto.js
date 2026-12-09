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

// ───────────────────────── AES-256 ─────────────────────────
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
const MUL = {};
for (const k of [2, 3, 9, 11, 13, 14]) {
  MUL[k] = new Uint8Array(256);
  for (let i = 0; i < 256; i++) MUL[k][i] = gmul(i, k);
}

function expandKey(key) {
  if (key.length !== 32) throw new Error('AES-256 키는 32바이트여야 합니다');
  const w = new Uint8Array(240);
  w.set(key);
  let rcon = 1;
  const t = new Uint8Array(4);
  for (let i = 32; i < 240; i += 4) {
    t.set(w.subarray(i - 4, i));
    if (i % 32 === 0) {
      const t0 = t[0];
      t[0] = SBOX[t[1]] ^ rcon; t[1] = SBOX[t[2]]; t[2] = SBOX[t[3]]; t[3] = SBOX[t0];
      rcon = xtime(rcon);
    } else if (i % 32 === 16) {
      for (let j = 0; j < 4; j++) t[j] = SBOX[t[j]];
    }
    for (let j = 0; j < 4; j++) w[i + j] = w[i - 32 + j] ^ t[j];
  }
  return w;
}

function encryptBlock(input, w) {
  const s = Uint8Array.from(input);
  const tmp = new Uint8Array(16);
  for (let i = 0; i < 16; i++) s[i] ^= w[i];
  for (let r = 1; r <= 14; r++) {
    // SubBytes + ShiftRows
    for (let c = 0; c < 4; c++) for (let row = 0; row < 4; row++) tmp[row + 4 * c] = SBOX[s[row + 4 * ((c + row) & 3)]];
    if (r < 14) {
      // MixColumns
      for (let c = 0; c < 16; c += 4) {
        const a0 = tmp[c], a1 = tmp[c + 1], a2 = tmp[c + 2], a3 = tmp[c + 3];
        s[c] = MUL[2][a0] ^ MUL[3][a1] ^ a2 ^ a3;
        s[c + 1] = a0 ^ MUL[2][a1] ^ MUL[3][a2] ^ a3;
        s[c + 2] = a0 ^ a1 ^ MUL[2][a2] ^ MUL[3][a3];
        s[c + 3] = MUL[3][a0] ^ a1 ^ a2 ^ MUL[2][a3];
      }
    } else s.set(tmp);
    for (let i = 0; i < 16; i++) s[i] ^= w[r * 16 + i];
  }
  return s;
}

function decryptBlock(input, w) {
  const s = Uint8Array.from(input);
  const tmp = new Uint8Array(16);
  for (let i = 0; i < 16; i++) s[i] ^= w[224 + i];
  for (let r = 13; r >= 0; r--) {
    // InvShiftRows + InvSubBytes
    for (let c = 0; c < 4; c++) for (let row = 0; row < 4; row++) tmp[row + 4 * ((c + row) & 3)] = INV_SBOX[s[row + 4 * c]];
    for (let i = 0; i < 16; i++) tmp[i] ^= w[r * 16 + i];
    if (r > 0) {
      // InvMixColumns
      for (let c = 0; c < 16; c += 4) {
        const a0 = tmp[c], a1 = tmp[c + 1], a2 = tmp[c + 2], a3 = tmp[c + 3];
        s[c] = MUL[14][a0] ^ MUL[11][a1] ^ MUL[13][a2] ^ MUL[9][a3];
        s[c + 1] = MUL[9][a0] ^ MUL[14][a1] ^ MUL[11][a2] ^ MUL[13][a3];
        s[c + 2] = MUL[13][a0] ^ MUL[9][a1] ^ MUL[14][a2] ^ MUL[11][a3];
        s[c + 3] = MUL[11][a0] ^ MUL[13][a1] ^ MUL[9][a2] ^ MUL[14][a3];
      }
    } else s.set(tmp);
  }
  return s;
}

// 테스트용으로 블록 함수 노출
export const _aes = { expandKey, encryptBlock, decryptBlock };

// ───────────────────────── AES-256-IGE ─────────────────────────
// iv(32바이트) = c₀(16) ‖ p₀(16)
//   암호화: cᵢ = E(pᵢ ⊕ cᵢ₋₁) ⊕ pᵢ₋₁
//   복호화: pᵢ = D(cᵢ ⊕ pᵢ₋₁) ⊕ cᵢ₋₁
export function igeEncrypt(data, key, iv) {
  if (data.length % 16) throw new Error('IGE 입력은 16바이트 배수여야 합니다');
  const w = expandKey(key);
  const out = new Uint8Array(data.length);
  let cPrev = iv.slice(0, 16), pPrev = iv.slice(16, 32);
  const blk = new Uint8Array(16);
  for (let off = 0; off < data.length; off += 16) {
    const p = data.subarray(off, off + 16);
    for (let i = 0; i < 16; i++) blk[i] = p[i] ^ cPrev[i];
    const c = encryptBlock(blk, w);
    for (let i = 0; i < 16; i++) c[i] ^= pPrev[i];
    out.set(c, off);
    cPrev = c; pPrev = p;
  }
  return out;
}

export function igeDecrypt(data, key, iv) {
  if (data.length % 16) throw new Error('IGE 입력은 16바이트 배수여야 합니다');
  const w = expandKey(key);
  const out = new Uint8Array(data.length);
  let cPrev = iv.slice(0, 16), pPrev = iv.slice(16, 32);
  const blk = new Uint8Array(16);
  for (let off = 0; off < data.length; off += 16) {
    const c = data.subarray(off, off + 16);
    for (let i = 0; i < 16; i++) blk[i] = c[i] ^ pPrev[i];
    const p = decryptBlock(blk, w);
    for (let i = 0; i < 16; i++) p[i] ^= cPrev[i];
    out.set(p, off);
    cPrev = c; pPrev = p;
  }
  return out;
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
