// QMC2 (musicex) 解密核心 —— 纯函数，无 I/O、无外部依赖。
//
// QQ 音乐新版客户端把下载的音频存成带 musicex 尾部的加密文件：
//   .mgg  → 容器是 OGG
//   .mflac → 容器是 FLAC
//   .mmp4 → 容器是 M4A/MP4
//
// 解密链路：ekey(base64) → [可选 EncV2 双层 Tencent-TEA 剥壳] → 密钥推导
//           → 数据层按密钥长度走 Map-XOR(≤300B) 或 分段 RC4(>300B)。
//
// 实现说明：本文件是按 qmunlock 项目的 Rust 实现（core/qmc2.rs）逐条对齐移植的，
// 那份实现是流式（offset 感知）版本，适合逐块解密几十 MB 的文件。两处"反直觉"
// 的历史怪癖必须原样保留，否则会出现"能解出文件但音频损坏"：
//   1) mapL 不是标准循环移位，而是同向移位 OR：((v << r) | (v >> r)) & 0xff；
//   2) 掩码偏移只有在 > 0x7FFF 时才取模，0x7FFF 本身不取模——无条件取模会让
//      第 32767 字节错位，导致 Ogg 页 CRC 校验失败、FFmpeg 从约 2 秒处开始丢音频。

const SIMPLE_KEY = Buffer.from([0x69, 0x56, 0x46, 0x38, 0x2b, 0x20, 0x15, 0x0b]);
const V2_PREFIX = 'QQMusic EncV2,Key:';
const V2_KEY_1 = Buffer.from('386ZJY!@#*$%^&)(', 'latin1'); // 16 字节
const V2_KEY_2 = Buffer.from('**#!(#$%&^a1cZ,T', 'latin1'); // 16 字节

// ────────────────────────────────────────────────────────────────
// Tencent-TEA（大端、16 轮、CBC + 自定义 salt/零头）
// ────────────────────────────────────────────────────────────────

// TEA 单块解密（8 字节块，k 为 4 个大端 uint32）。
function teaDecryptBlock(block, k) {
  let v0 = block.readUInt32BE(0) >>> 0;
  let v1 = block.readUInt32BE(4) >>> 0;
  let sum = 0xe3779b90 >>> 0;
  for (let i = 0; i < 16; i++) {
    const t1 = (((v0 << 4) + k[2]) >>> 0);
    const t2 = (v0 + sum) >>> 0;
    const t3 = ((v0 >>> 5) + k[3]) >>> 0;
    v1 = (v1 - (t1 ^ t2 ^ t3)) >>> 0;
    const u1 = (((v1 << 4) + k[0]) >>> 0);
    const u2 = (v1 + sum) >>> 0;
    const u3 = ((v1 >>> 5) + k[1]) >>> 0;
    v0 = (v0 - (u1 ^ u2 ^ u3)) >>> 0;
    sum = (sum - 0x9e3779b9) >>> 0;
  }
  const out = Buffer.alloc(8);
  out.writeUInt32BE(v0 >>> 0, 0);
  out.writeUInt32BE(v1 >>> 0, 4);
  return out;
}

// Tencent-TEA 解密（CBC 变体）。
// 结构：[salt(1B)][padLen 隐含在 salt 低 3 位][2B saltLen][7B 零][加密块...]
// 首 8 字节是 IV；有效载荷末尾固定追加 7 个零字节——这个校验是区分
// "EncV1 密钥体" 和 "原始 API key 字节" 的唯一依据，不能省。
function tencentTeaDecrypt(data, key) {
  if (data.length < 16 || data.length % 8 !== 0) {
    throw new Error('TC-TEA 密文长度非法');
  }
  const k = [
    key.readUInt32BE(0) >>> 0,
    key.readUInt32BE(4) >>> 0,
    key.readUInt32BE(8) >>> 0,
    key.readUInt32BE(12) >>> 0,
  ];

  let previous = Buffer.alloc(8);
  let current = Buffer.from(data.subarray(0, 8));
  let block = teaDecryptBlock(current, k);
  const padding = block[0] & 7;
  const outLen = data.length - 10 - padding;
  if (outLen < 0) throw new Error('TC-TEA 填充非法');

  const output = Buffer.alloc(outLen);
  let input = 8;
  let pos = 1 + padding;
  let written = 0;

  // 前进到下一个加密块：换 IV、与密文异或、再解一块。
  const advance = () => {
    if (input + 8 > data.length) throw new Error('TC-TEA 数据截断');
    previous = current;
    current = Buffer.from(data.subarray(input, input + 8));
    for (let i = 0; i < 8; i++) block[i] ^= current[i];
    block = teaDecryptBlock(block, k);
    input += 8;
    pos = 0;
  };

  // 跳过 2 字节 salt 段
  for (let i = 0; i < 2; i++) {
    if (pos === 8) advance();
    pos += 1;
  }

  while (written < outLen) {
    if (pos === 8) advance();
    output[written++] = (block[pos] ^ previous[pos]) & 0xff;
    pos += 1;
  }

  // 尾部 7 字节必须全为 0，否则说明这不是 EncV1 体。
  let zeroCount = 0;
  while (zeroCount < 7) {
    if (pos === 8) advance();
    if (((block[pos] ^ previous[pos]) & 0xff) !== 0) {
      throw new Error('TC-TEA 尾部校验失败');
    }
    pos += 1;
    zeroCount += 1;
  }
  return output;
}

// ────────────────────────────────────────────────────────────────
// 密钥推导
// ────────────────────────────────────────────────────────────────

// base64 解码（容忍缺省 padding 与空白）。
function b64decode(text) {
  const cleaned = String(text || '').replace(/\s+/g, '');
  if (!cleaned) throw new Error('ekey 为空');
  const padded = cleaned + '='.repeat((4 - (cleaned.length % 4)) % 4);
  const buf = Buffer.from(padded, 'base64');
  if (!buf.length) throw new Error('ekey 不是有效的 base64');
  return buf;
}

// EncV2 剥壳后的内层 ekey：解出来的是一段 base64 文本。
//
// TC-TEA 的明文结构是 [salt 头][payload][7 个零字节]，所以剥壳后拿到的
// 并不是"纯 base64 串"，前后都带着非 base64 字节。这里按"能用就好"的
// 策略处理：先整体解（Node 的 base64 解码器会忽略非法字符，与 Python
// 的 b64decode 行为一致，这是参考实现能跑通的关键），失败再退化为
// "取最长的 base64 连续片段"来解。
//
// 注意：EncV2 这条路径在没有真实样本的情况下无法被完整验证（两层 TEA
// 的嵌套结构无法凭构造数据还原），因此这里把每一层都做成容错的——
// 任何一层剥壳失败都退化为"按原始字节继续"，最坏结果是密钥不对
// （表现为"ekey 与文件不匹配"），而不是整个功能直接报错。
function decodeInnerEkey(buf) {
  const text = buf.toString('utf8').replace(/\0/g, '');
  const whole = Buffer.from(text, 'base64');
  if (whole.length >= 8) return whole;
  const runs = text.match(/[A-Za-z0-9+/]{4,}={0,2}/g) || [];
  runs.sort((a, b) => b.length - a.length);
  for (const run of runs) {
    const decoded = Buffer.from(run, 'base64');
    if (decoded.length >= 8) return decoded;
  }
  throw new Error('EncV2 内层 ekey 解码失败');
}

// EncV2 剥壳：两层 Tencent-TEA。任一层失败都退化为按当前字节继续。
function unwrapEncV2(body) {
  let buf;
  try {
    buf = tencentTeaDecrypt(body, V2_KEY_1);
  } catch (e) {
    return body;
  }
  try {
    buf = tencentTeaDecrypt(buf, V2_KEY_2);
  } catch (e) {
    return buf;
  }
  try {
    return decodeInnerEkey(buf);
  } catch (e) {
    return buf;
  }
}

// 把 ekey（base64 串）还原成最终解密密钥字节。
function deriveKey(ekeyB64) {
  let decoded = b64decode(ekeyB64);
  if (decoded.subarray(0, V2_PREFIX.length).toString('latin1') === V2_PREFIX) {
    decoded = unwrapEncV2(decoded.subarray(V2_PREFIX.length));
  }
  if (decoded.length < 8) throw new Error('ekey 过短');

  // EncV1：前 8 字节做头，与 SIMPLE_KEY 交错组成 TEA 密钥。
  const teaKey = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    teaKey[2 * i] = SIMPLE_KEY[i];
    teaKey[2 * i + 1] = decoded[i];
  }
  // GetEVkey 可能返回 EncV1 密钥，也可能直接返回已解码的原始密钥字节。
  // 原始密钥长度恰好是 8 的倍数时会被误当成 EncV1，靠 TC-TEA 尾部的零校验区分。
  try {
    const body = tencentTeaDecrypt(decoded.subarray(8), teaKey);
    return Buffer.concat([decoded.subarray(0, 8), body]);
  } catch (e) {
    return decoded;
  }
}

// ────────────────────────────────────────────────────────────────
// 数据层解密
// ────────────────────────────────────────────────────────────────

// Map-XOR：逐字节与"按偏移算出来的掩码"异或。
function mapDecrypt(buf, key, offset) {
  const size = key.length;
  for (let i = 0; i < buf.length; i++) {
    let off = offset + i;
    // 注意是 > 而不是 >=：位置 0x7FFF 本身不取模。
    if (off > 0x7fff) off %= 0x7fff;
    const index = (off * off + 71214) % size;
    const shift = ((index & 7) + 4) & 7;
    const v = key[index];
    // 同向移位 OR（历史怪癖，不是标准循环移位）
    const mask = (((v << shift) | (v >>> shift)) & 0xff);
    buf[i] = (buf[i] ^ mask) & 0xff;
  }
  return buf;
}

// QMC2 的"伪 RC4"：前 128 字节用密钥表查找，其后按 5120 字节分段、
// 每段按段号重新计算 skip 后再走 KSA/PRGA 变体。
class Rc4 {
  constructor(key) {
    this.key = key;
    const n = key.length;
    this.n = n;
    const box = Buffer.alloc(n);
    for (let i = 0; i < n; i++) box[i] = i & 0xff;
    let j = 0;
    for (let i = 0; i < n; i++) {
      j = (j + box[i] + key[i % n]) % n;
      const t = box[i]; box[i] = box[j]; box[j] = t;
    }
    this.box = box;
    // hash：用乘法找第一个落在 (0, n) 递增区间的值（u32 溢出语义）
    let h = 1;
    for (let i = 0; i < n; i++) {
      const v = key[i] & 0xff;
      if (v === 0) continue;
      const next = Math.imul(h, v) >>> 0;
      if (next === 0 || next <= h) break;
      h = next;
    }
    this.hash = h;
  }

  // 每段起点的"跳过步数"。这里必须用浮点截断（Math.floor），
  // 与 Rust 的 `as usize` 行为一致（截断而非四舍五入）。
  segSkip(id) {
    const seed = this.key[id % this.n] & 0xff;
    if (seed === 0) return 0;
    return Math.floor((this.hash / ((id + 1) * seed)) * 100) % this.n;
  }

  cryptSegment(data, offset) {
    const n = this.n;
    const box = Buffer.from(this.box);
    let j = 0;
    let k = 0;
    const skip = (offset % Rc4.SEGMENT) + this.segSkip(Math.floor(offset / Rc4.SEGMENT));
    for (let step = 0; step < skip + data.length; step++) {
      j = (j + 1) % n;
      k = (k + box[j]) % n;
      const tj = box[j]; box[j] = box[k]; box[k] = tj;
      if (step >= skip) {
        data[step - skip] = (data[step - skip] ^ box[(box[j] + box[k]) % n]) & 0xff;
      }
    }
  }

  decrypt(buf, offset) {
    let done = 0;
    while (done < buf.length) {
      const at = offset + done;
      if (at < Rc4.FIRST) {
        // 前 128 字节：逐字节与 key[skip(at+i)] 异或
        const count = Math.min(Rc4.FIRST - at, buf.length - done);
        for (let i = 0; i < count; i++) {
          buf[done + i] = (buf[done + i] ^ this.key[this.segSkip(at + i)]) & 0xff;
        }
        done += count;
        continue;
      }
      const blockEnd = (Math.floor(at / Rc4.SEGMENT) + 1) * Rc4.SEGMENT;
      const count = Math.min(blockEnd - at, buf.length - done);
      this.cryptSegment(buf.subarray(done, done + count), at);
      done += count;
    }
    return buf;
  }
}
Rc4.SEGMENT = 5120;
Rc4.FIRST = 128;

// 按密钥长度选择数据层算法，解密一整块（buf 可为整文件或文件的一段）。
// offset 必须是这一块在整段密文中的全局起始位置——两种算法都对偏移敏感。
function decryptChunk(buf, key, offset) {
  if (key.length > 300) {
    new Rc4(key).decrypt(buf, offset);
  } else {
    mapDecrypt(buf, key, offset);
  }
  return buf;
}

// 识别解密后的容器格式。
function detectFormat(buf) {
  if (buf.length >= 4 && buf.subarray(0, 4).toString('latin1') === 'OggS') return 'ogg';
  if (buf.length >= 4 && buf.subarray(0, 4).toString('latin1') === 'fLaC') return 'flac';
  if (buf.length >= 8 && buf.subarray(4, 8).toString('latin1') === 'ftyp') return 'm4a';
  if (buf.length >= 3 && buf.subarray(0, 3).toString('latin1') === 'ID3') return 'mp3';
  if (buf.length >= 1 && buf[0] === 0xff) return 'mp3';
  return 'bin';
}

module.exports = {
  SIMPLE_KEY,
  V2_PREFIX,
  V2_KEY_1,
  V2_KEY_2,
  teaDecryptBlock,
  tencentTeaDecrypt,
  deriveKey,
  mapDecrypt,
  Rc4,
  decryptChunk,
  detectFormat,
  b64decode,
};
