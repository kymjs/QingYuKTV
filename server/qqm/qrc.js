// QQ 音乐 QRC 逐字歌词解密。
// 算法是公开逆向结果：魔改 DES 的 D-E-D，再 zlib 解压。只用于把用户曲库
// 对应的歌词落到本地，供离线跟唱。

const zlib = require('zlib');

const IP = [
  34, 42, 50, 58, 2, 10, 18, 26,
  36, 44, 52, 60, 4, 12, 20, 28,
  38, 46, 54, 62, 6, 14, 22, 30,
  40, 48, 56, 64, 8, 16, 24, 32,
  33, 41, 49, 57, 1, 9, 17, 25,
  35, 43, 51, 59, 3, 11, 19, 27,
  37, 45, 53, 61, 5, 13, 21, 29,
  39, 47, 55, 63, 7, 15, 23, 31,
];
const FP = [
  37, 5, 45, 13, 53, 21, 61, 29,
  38, 6, 46, 14, 54, 22, 62, 30,
  39, 7, 47, 15, 55, 23, 63, 31,
  40, 8, 48, 16, 56, 24, 64, 32,
  33, 1, 41, 9, 49, 17, 57, 25,
  34, 2, 42, 10, 50, 18, 58, 26,
  35, 3, 43, 11, 51, 19, 59, 27,
  36, 4, 44, 12, 52, 20, 60, 28,
];
const E = [
  32, 1, 2, 3, 4, 5,
  4, 5, 6, 7, 8, 9,
  8, 9, 10, 11, 12, 13,
  12, 13, 14, 15, 16, 17,
  16, 17, 18, 19, 20, 21,
  20, 21, 22, 23, 24, 25,
  24, 25, 26, 27, 28, 29,
  28, 29, 30, 31, 32, 1,
];
const SBOX = [
  [14,4,13,1,2,15,11,8,3,10,6,12,5,9,0,7, 0,15,7,4,14,2,13,1,10,6,12,11,9,5,3,8, 4,1,14,8,13,6,2,11,15,12,9,7,3,10,5,0, 15,12,8,2,4,9,1,7,5,11,3,14,10,0,6,13],
  [15,1,8,14,6,11,3,4,9,7,2,13,12,0,5,10, 3,13,4,7,15,2,8,15,12,0,1,10,6,9,11,5, 0,14,7,11,10,4,13,1,5,8,12,6,9,3,2,15, 13,8,10,1,3,15,4,2,11,6,7,12,0,5,14,9],
  [10,0,9,14,6,3,15,5,1,13,12,7,11,4,2,8, 13,7,0,9,3,4,6,10,2,8,5,14,12,11,15,1, 13,6,4,9,8,15,3,0,11,1,2,12,5,10,14,7, 1,10,13,0,6,9,8,7,4,15,14,3,11,5,2,12],
  [7,13,14,3,0,6,9,10,1,2,8,5,11,12,4,15, 13,8,11,5,6,15,0,3,4,7,2,12,1,10,14,9, 10,6,9,0,12,11,7,13,15,1,3,14,5,2,8,4, 3,15,0,6,10,10,13,8,9,4,5,11,12,7,2,14],
  [2,12,4,1,7,10,11,6,8,5,3,15,13,0,14,9, 14,11,2,12,4,7,13,1,5,0,15,10,3,9,8,6, 4,2,1,11,10,13,7,8,15,9,12,5,6,3,0,14, 11,8,12,7,1,14,2,13,6,15,0,9,10,4,5,3],
  [12,1,10,15,9,2,6,8,0,13,3,4,14,7,5,11, 10,15,4,2,7,12,9,5,6,1,13,14,0,11,3,8, 9,14,15,5,2,8,12,3,7,0,4,10,1,13,11,6, 4,3,2,12,9,5,15,10,11,14,1,7,6,0,8,13],
  [4,11,2,14,15,0,8,13,3,12,9,7,5,10,6,1, 13,0,11,7,4,9,1,10,14,3,5,12,2,15,8,6, 1,4,11,13,12,3,7,14,10,15,6,8,0,5,9,2, 6,11,13,8,1,4,10,7,9,5,0,15,14,2,3,12],
  [13,2,8,4,6,15,11,1,10,9,3,14,5,0,12,7, 1,15,13,8,10,3,7,4,12,5,6,11,0,14,9,2, 7,11,4,1,9,12,14,2,0,6,10,13,15,3,5,8, 2,1,14,7,4,10,8,13,15,12,9,0,3,5,6,11],
];
const OUTPUT_PERMS = [
  [0, 1, 2, 3], [2, 0, 3, 1], [3, 1, 0, 2], [3, 2, 1, 0],
  [3, 0, 1, 2], [0, 2, 3, 1], [3, 1, 2, 0], [0, 2, 3, 1],
];
const BLOCK_P_POS = [
  [8, 16, 22, 30], [1, 12, 17, 27], [5, 15, 23, 29], [0, 9, 19, 25],
  [2, 7, 13, 24], [3, 10, 18, 28], [6, 11, 21, 31], [4, 14, 20, 26],
];
const SUBKEYS_K1_DEC = Buffer.from('f03a0018caa23082024b5020d0808e1914194984a0408e98532401c28864042d8504106101691007508a1048496a001f13109032b0412502890462c9a90113dc008602c12330060664c140a1e2004054568b205000b640144c1120182600682c', 'hex');
const SUBKEYS_K2_ENC = Buffer.from('30a04440a0c9c03c5464a45944e6402b944a42d5220cd422e881430c4c6421c20bc8c8d021119281c6193408d19b160008595019123604694d1548a40365010028d5490da1a3a095d1a0892306831186821e00077018864640c4003e2044a8c2', 'hex');
const SUBKEYS_K3_DEC = Buffer.from('d02c0400ca8210a40443422050288c981011190c80000e88132089c2c0240d09890810410b41110544880641494a8016075110721040244251046209a01152c8008220d222320404e0824200e201c094268b00c040a620140415400c26102808', 'hex');

function bytesToBits(buf) {
  const bits = new Array(buf.length * 8);
  for (let i = 0; i < buf.length; i++) {
    for (let b = 0; b < 8; b++) bits[i * 8 + b] = (buf[i] >> (7 - b)) & 1;
  }
  return bits;
}

function bitsToBytes(bits) {
  const out = Buffer.alloc(bits.length / 8);
  for (let i = 0; i < out.length; i++) {
    let v = 0;
    for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b];
    out[i] = v;
  }
  return out;
}

function permute(bits, table) {
  return table.map(i => bits[i - 1]);
}

function feistel(rBits, kBits) {
  const x = new Array(48);
  for (let i = 0; i < 48; i++) x[i] = rBits[E[i] - 1] ^ kBits[i];
  const out = new Array(32).fill(0);
  for (let b = 0; b < 8; b++) {
    const c = x.slice(b * 6, b * 6 + 6);
    const row = (c[0] << 1) | c[5];
    const col = (c[1] << 3) | (c[2] << 2) | (c[3] << 1) | c[4];
    const v = SBOX[b][row * 16 + col];
    const op = OUTPUT_PERMS[b];
    const positions = BLOCK_P_POS[b];
    for (let k = 0; k < 4; k++) out[positions[k]] = (v >> (3 - op[k])) & 1;
  }
  return out;
}

function desBlock(block8, subkeys) {
  const bits = permute(bytesToBits(block8), IP);
  let L = bits.slice(0, 32);
  let R = bits.slice(32);
  for (let i = 0; i < 16; i++) {
    const kBits = bytesToBits(subkeys.subarray(i * 6, i * 6 + 6)).slice(0, 48);
    const nextL = R;
    const f = feistel(R, kBits);
    const nextR = L.map((v, idx) => v ^ f[idx]);
    L = nextL;
    R = nextR;
  }
  return bitsToBytes(permute(R.concat(L), FP));
}

function desRun(data, subkeys) {
  if (data.length % 8) throw new Error('QRC 密文长度不是 8 的倍数');
  const out = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i += 8) {
    desBlock(data.subarray(i, i + 8), subkeys).copy(out, i);
  }
  return out;
}

function looksLikeHex(text) {
  return typeof text === 'string' && /^[0-9a-fA-F]+$/.test(text.trim()) && text.trim().length % 2 === 0 && text.trim().length >= 16;
}

function qrcDecryptRaw(data) {
  let buf;
  if (Buffer.isBuffer(data)) buf = data;
  else if (typeof data === 'string') buf = Buffer.from(data.trim(), 'hex');
  else throw new Error('QRC 输入必须是 Buffer 或 hex 字符串');
  buf = desRun(buf, SUBKEYS_K1_DEC);
  buf = desRun(buf, SUBKEYS_K2_ENC);
  buf = desRun(buf, SUBKEYS_K3_DEC);
  let end = buf.length;
  while (end > 0 && buf[end - 1] === 0) end--;
  return buf.subarray(0, end);
}

function qrcDecrypt(data) {
  const raw = qrcDecryptRaw(data);
  return zlib.inflateSync(raw).toString('utf8');
}

function decodeMaybeQrc(value) {
  if (!value) return '';
  const text = String(value).trim();
  if (!text) return '';
  if (text.includes('[') || text.includes('<')) return text;
  if (!looksLikeHex(text)) {
    try {
      const decoded = Buffer.from(text, 'base64').toString('utf8');
      if (decoded.includes('[') || decoded.includes('<')) return decoded;
    } catch (e) { /* ignore */ }
    return text;
  }
  try {
    return qrcDecrypt(text);
  } catch (e) {
    try {
      const decoded = Buffer.from(text, 'base64').toString('utf8');
      if (decoded) return decoded;
    } catch (e2) { /* ignore */ }
    return '';
  }
}

module.exports = { qrcDecrypt, qrcDecryptRaw, decodeMaybeQrc, looksLikeHex };
