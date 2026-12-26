// QQ 音乐解密功能的单元测试。
//
// 运行（仓库根目录）：
//   node --test tests/
//
// 这些用例不依赖网络、不依赖 QQ 音乐账号、不依赖真实的音乐文件：
// musicex 文件是按真实布局（192 字节 footer）合成的，加密用的是与解密
// 同一套算法，因此可以完整验证"footer 解析 → 密钥派生 → 数据层解密 →
// 落盘"的整条链路。
//
// 需要数据库的用例（decryptor/credentials）放到 tests/qqm-db.test.js，
// 那里会自己准备一个临时 SQLite 库。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SERVER = path.join(__dirname, '..', 'server');
const qmc2 = require(path.join(SERVER, 'qqm', 'qmc2'));
const footer = require(path.join(SERVER, 'qqm', 'footer'));
const ekeyApi = require(path.join(SERVER, 'qqm', 'ekey'));
const metadataApi = require(path.join(SERVER, 'qqm', 'metadata'));
const authstMod = require(path.join(SERVER, 'qqm', 'authst'));

// 解密产物默认写到 data/qqm，测试时改到临时目录。
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ktv-qqm-test-'));
process.env.DATA_DIR = TMP_ROOT;
const { decryptFileTo } = require(path.join(SERVER, 'qqm', 'files'));
const files = require(path.join(SERVER, 'qqm', 'files'));
const store = require(path.join(SERVER, 'qqm', 'store'));

// ────────────────────────────────────────────────────────────────
// 工具：合成一个 musicex 加密文件
// ────────────────────────────────────────────────────────────────

// 按真实布局造一个 192 字节 footer：
//   +0x00  uint32 LE  footer 长度（192）
//   +0x0C  UTF-16LE  song_mid
//   +0x48  UTF-16LE  资源文件名
//   末尾 8 字节      "musicex\0"
function buildFooter(songMid, resFilename) {
  const FOOTER_SIZE = 192;
  const buf = Buffer.alloc(FOOTER_SIZE);
  // footer 长度写在 footer 末尾 16 字节里的前 4 字节，也就是 footer 的 176..180
  buf.writeUInt32LE(FOOTER_SIZE, FOOTER_SIZE - 16);
  buf.write(songMid, 0x0c, 'utf16le');
  buf.write(resFilename, 0x48, 'utf16le');
  buf.write('musicex\0', FOOTER_SIZE - 8, 'latin1');
  return buf;
}

// 造一个"加密后的 musicex 文件"：明文音频 → 用密钥做一次对称加密 → 拼上 footer。
function makeEncryptedFile(target, plaintext, key, songMid, resFilename) {
  const encrypted = Buffer.from(plaintext);
  qmc2.decryptChunk(encrypted, key, 0); // 异或型算法，加解密同一套
  fs.writeFileSync(target, Buffer.concat([encrypted, buildFooter(songMid, resFilename)]));
  return target;
}

// 造一个看起来像 OGG 的明文（只需头部能被识别）。
function fakeOgg(size = 5000) {
  const buf = Buffer.alloc(size);
  buf.write('OggS', 0, 'latin1');
  buf.write('the-rest-of-audio-bytes', 4, 'latin1');
  for (let i = 32; i < size; i++) buf[i] = (i * 37 + 11) & 0xff;
  return buf;
}

// ────────────────────────────────────────────────────────────────
// qmc2：数据层算法
// ────────────────────────────────────────────────────────────────

test('mapDecrypt 对齐 QQ Music 的 mapL 行为', () => {
  // 历史怪癖：不是标准循环移位，而是同向移位 OR。
  const key = Buffer.from('ABCDEFGHIJKLMNOP', 'latin1');
  const value = Buffer.alloc(16);
  qmc2.mapDecrypt(value, key, 0);
  assert.deepStrictEqual([...value], [
    0x3F, 0x8A, 0xC1, 0x49, 0x3F, 0x49, 0xC1, 0x8A,
    0x3F, 0x8A, 0xC1, 0x49, 0x3F, 0x49, 0xC1, 0x8A,
  ]);
});

test('mapDecrypt 在 0x7FFF 处不取模', () => {
  // 无条件取模会让第 32767 字节错位 → Ogg 页 CRC 失败 → FFmpeg 丢音频。
  const key = Buffer.alloc(256);
  for (let i = 0; i < 256; i++) key[i] = (i * 37 + 11) & 0xff;
  const maskAt = (offset) => {
    const v = Buffer.alloc(1);
    qmc2.mapDecrypt(v, key, offset);
    return v[0];
  };
  const index = ((0x7fff * 0x7fff + 71214) % key.length);
  const shift = ((index & 7) + 4) & 7;
  const expected = ((key[index] << shift) | (key[index] >>> shift)) & 0xff;
  assert.strictEqual(maskAt(0x7fff), expected, '0x7FFF 处不应取模');
  assert.strictEqual(maskAt(0x8000), maskAt(1), '0x8000 处等价于偏移 1');
  assert.strictEqual(maskAt(0xfffe), maskAt(0));
});

test('mapDecrypt 是对称的', () => {
  const key = Buffer.from('valid test key', 'latin1');
  const original = Buffer.from('known bytes', 'latin1');
  const value = Buffer.from(original);
  qmc2.mapDecrypt(value, key, 0);
  qmc2.mapDecrypt(value, key, 0);
  assert.deepStrictEqual(value, original);
});

test('分段 RC4 跨多个 5120 字节分段仍是对称的', () => {
  const key = Buffer.alloc(512);
  for (let i = 0; i < 512; i++) key[i] = (i * 37 + 11) & 0xff;
  const original = Buffer.alloc(12000);
  for (let i = 0; i < original.length; i++) original[i] = i & 0xff;
  const value = Buffer.from(original);
  const rc4 = new qmc2.Rc4(key);
  rc4.decrypt(value, 0);
  rc4.decrypt(value, 0);
  assert.deepStrictEqual(value, original);
});

test('分段 RC4 在非零偏移下分段边界正确', () => {
  // 模拟"从文件中间开始解密"：偏移必须参与分段计算。
  const key = Buffer.alloc(512);
  for (let i = 0; i < 512; i++) key[i] = (i * 13 + 7) & 0xff;
  const plain = Buffer.alloc(9000);
  for (let i = 0; i < plain.length; i++) plain[i] = (i * 17 + 3) & 0xff;

  const cipher = Buffer.from(plain);
  new qmc2.Rc4(key).decrypt(cipher, 0);

  // 从偏移 1234 开始解密后半段，应该还原出对应的明文
  const offset = 1234;
  const tail = Buffer.from(cipher.subarray(offset));
  new qmc2.Rc4(key).decrypt(tail, offset);
  assert.deepStrictEqual(tail, plain.subarray(offset));
});

// ────────────────────────────────────────────────────────────────
// qmc2：密钥派生
// ────────────────────────────────────────────────────────────────

test('原始 API key（长度对齐 8 字节）不会被误判成 EncV1', () => {
  const raw = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) raw[i] = (i * 37 + 11) & 0xff;
  const encoded = raw.toString('base64');
  assert.deepStrictEqual(qmc2.deriveKey(encoded), raw);
});

test('原始 API key（长度不是 8 的倍数）原样返回', () => {
  const raw = Buffer.from('raw-api-key!', 'latin1');
  assert.deepStrictEqual(qmc2.deriveKey(raw.toString('base64')), raw);
});

// TEA 单块加密（测试用，与 qmc2 的解密互逆）。
function teaEncryptBlock(block, k) {
  let v0 = block.readUInt32BE(0) >>> 0;
  let v1 = block.readUInt32BE(4) >>> 0;
  let sum = 0;
  for (let i = 0; i < 16; i++) {
    sum = (sum + 0x9e3779b9) >>> 0;
    v0 = (v0 + ((((v1 << 4) + k[0]) >>> 0) ^ ((v1 + sum) >>> 0) ^ ((v1 >>> 5) + k[1]))) >>> 0;
    v1 = (v1 + ((((v0 << 4) + k[2]) >>> 0) ^ ((v0 + sum) >>> 0) ^ ((v0 >>> 5) + k[3]))) >>> 0;
  }
  const out = Buffer.alloc(8);
  out.writeUInt32BE(v0 >>> 0, 0);
  out.writeUInt32BE(v1 >>> 0, 4);
  return out;
}

// Tencent-TEA 加密（测试用）：与 qmc2.tencentTeaDecrypt 互逆。
// 关系式：S_i = 明文块_i XOR C_{i-1}；C_i = S_{i-1} XOR E(S_i)。
function tencentTeaEncrypt(stream, key) {
  const k = [
    key.readUInt32BE(0) >>> 0, key.readUInt32BE(4) >>> 0,
    key.readUInt32BE(8) >>> 0, key.readUInt32BE(12) >>> 0,
  ];
  const S = [];
  const C = [];
  for (let i = 0; i < stream.length / 8; i++) {
    const pi = stream.subarray(i * 8, i * 8 + 8);
    const prev = i === 0 ? null : C[i - 1];
    const s = Buffer.alloc(8);
    for (let p = 0; p < 8; p++) s[p] = prev ? ((pi[p] ^ prev[p]) & 0xff) : pi[p];
    S.push(s);
    const e = teaEncryptBlock(s, k);
    const c = Buffer.alloc(8);
    for (let p = 0; p < 8; p++) c[p] = i === 0 ? e[p] : ((S[i - 1][p] ^ e[p]) & 0xff);
    C.push(c);
  }
  return Buffer.concat(C);
}

// 造一个合法的 TC-TEA 明文流：[salt(1)][padLen 个填充][2 字节][载荷][7 个零字节]
function makeTcStream(payload, padLen = 2) {
  return Buffer.concat([
    Buffer.from([padLen & 0x07]),
    Buffer.alloc(padLen, 0x01),
    Buffer.from([0x01, 0x01]),
    Buffer.from(payload),
    Buffer.alloc(7, 0x00),
  ]);
}

test('TC-TEA 加解密互逆（CBC 嵌套结构校验）', () => {
  const key = Buffer.from('0123456789abcdef', 'latin1');
  const payload = Buffer.from('0123456789ab', 'utf8'); // 12 字节
  const stream = makeTcStream(payload, 2);
  assert.strictEqual(stream.length % 8, 0, '明文流长度必须是 8 的倍数');

  const cipher = tencentTeaEncrypt(stream, key);
  const plain = qmc2.tencentTeaDecrypt(cipher, key);
  // 解出来的应当正好是载荷部分（头部与尾部 7 个零字节是格式开销，不输出）
  assert.deepStrictEqual(plain, payload);
});

test('TC-TEA 尾部 7 个零字节校验能识别出非法的 EncV1 体', () => {
  const key = Buffer.from('0123456789abcdef', 'latin1');
  const payload = Buffer.from('0123456789ab', 'utf8');
  const cipher = tencentTeaEncrypt(makeTcStream(payload, 2), key);
  // 把最后一个字节改掉 → 尾部零校验必须失败
  cipher[cipher.length - 1] ^= 0xff;
  assert.throws(() => qmc2.tencentTeaDecrypt(cipher, key), /尾部校验失败/);
});

test('EncV2 前缀会走双层 TEA 剥壳（结构异常时优雅降级而不是崩掉）', () => {
  // EncV2 的两层嵌套结构无法凭构造数据完整还原（需要真实 QQ 音乐返回的
  // 样本才能验证），因此这里验证的是"识别到前缀 + 逐层容错"这条契约：
  // 无论剥壳结果如何，deriveKey 都不能抛出未捕获异常。
  const fake = Buffer.concat([Buffer.from('QQMusic EncV2,Key:', 'latin1'), Buffer.alloc(32)]);
  let derived = null;
  assert.doesNotThrow(() => { derived = qmc2.deriveKey(fake.toString('base64')); });
  assert.ok(Buffer.isBuffer(derived) && derived.length >= 8, '应回退成可用长度的密钥字节');
});

test('TEA 单块加解密可逆', () => {
  const key = [0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88];
  const k = [
    ((key[0] << 24) | (key[1] << 16) | (key[2] << 8) | key[3]) >>> 0,
    ((key[4] << 24) | (key[5] << 16) | (key[6] << 8) | key[7]) >>> 0,
    ((key[0] << 24) | (key[1] << 16) | (key[2] << 8) | key[3]) >>> 0,
    ((key[4] << 24) | (key[5] << 16) | (key[6] << 8) | key[7]) >>> 0,
  ];
  // TEA 加密（标准实现）
  const encrypt = (block) => {
    let v0 = block.readUInt32BE(0) >>> 0;
    let v1 = block.readUInt32BE(4) >>> 0;
    let sum = 0;
    const delta = 0x9e3779b9;
    for (let i = 0; i < 16; i++) {
      sum = (sum + delta) >>> 0;
      v0 = (v0 + ((((v1 << 4) + k[0]) >>> 0) ^ ((v1 + sum) >>> 0) ^ ((v1 >>> 5) + k[1]))) >>> 0;
      v1 = (v1 + ((((v0 << 4) + k[2]) >>> 0) ^ ((v0 + sum) >>> 0) ^ ((v0 >>> 5) + k[3]))) >>> 0;
    }
    const out = Buffer.alloc(8);
    out.writeUInt32BE(v0 >>> 0, 0);
    out.writeUInt32BE(v1 >>> 0, 4);
    return out;
  };
  const plain = Buffer.from('01234567', 'latin1');
  const cipher = encrypt(plain);
  const back = qmc2.teaDecryptBlock(cipher, k);
  assert.deepStrictEqual(back, plain);
});

// ────────────────────────────────────────────────────────────────
// qmc2：格式识别
// ────────────────────────────────────────────────────────────────

test('识别解密后的容器格式', () => {
  assert.strictEqual(qmc2.detectFormat(Buffer.from('OggS', 'latin1')), 'ogg');
  assert.strictEqual(qmc2.detectFormat(Buffer.from('fLaC', 'latin1')), 'flac');
  assert.strictEqual(qmc2.detectFormat(Buffer.from('\0\0\0\x18ftypmp42', 'latin1')), 'm4a');
  assert.strictEqual(qmc2.detectFormat(Buffer.from('ID3\x04', 'latin1')), 'mp3');
  assert.strictEqual(qmc2.detectFormat(Buffer.from([0xff, 0xfb, 0x90])), 'mp3');
  assert.strictEqual(qmc2.detectFormat(Buffer.from('nonsense-data-here')), 'bin');
});

// ────────────────────────────────────────────────────────────────
// footer 解析
// ────────────────────────────────────────────────────────────────

test('解析 musicex footer 的 MID、资源文件名与音频长度', () => {
  const file = path.join(TMP_ROOT, 'footer-test.mgg');
  const key = Buffer.alloc(16, 7);
  const plain = fakeOgg(1000);
  makeEncryptedFile(file, plain, key, '0039MnYb0qxYhV', 'O4M0001oKbZM0vSt49.mgg');

  const info = footer.parseFile(file);
  assert.strictEqual(info.songMid, '0039MnYb0qxYhV');
  assert.strictEqual(info.resFilename, 'O4M0001oKbZM0vSt49.mgg');
  assert.strictEqual(info.srcFormat, 'mgg');
  assert.strictEqual(info.audioLength, plain.length);
  assert.strictEqual(info.fileSize, plain.length + 192);
  assert.strictEqual(footer.isMusicEx(file), true);
});

test('非 musicex 文件被识别出来', () => {
  const file = path.join(TMP_ROOT, 'not-music.bin');
  fs.writeFileSync(file, Buffer.alloc(500, 3));
  assert.strictEqual(footer.isMusicEx(file), false);
  assert.throws(() => footer.parseFile(file), /musicex/);
});

test('footer 里资源文件名扩展名非法时报错', () => {
  const file = path.join(TMP_ROOT, 'bad-ext.mgg');
  const plain = fakeOgg(100);
  fs.writeFileSync(file, Buffer.concat([plain, buildFooter('0039MnYb0qxYhV', 'whatever.txt')]));
  assert.throws(() => footer.parseFile(file), /扩展名非法/);
});

// ────────────────────────────────────────────────────────────────
// 端到端：合成加密文件 → 解密 → 逐字节还原
// ────────────────────────────────────────────────────────────────

test('端到端：解析 footer 并解密出与原文一致的音频', () => {
  const file = path.join(TMP_ROOT, 'e2e.mgg');
  const key = Buffer.alloc(16, 0x33);
  const plain = fakeOgg(9000);
  makeEncryptedFile(file, plain, key, '004Fs2FP1EvZYc', 'O4M0002oKbZM0vSt50.mgg');

  const info = footer.parseFile(file);
  assert.strictEqual(info.songMid, '004Fs2FP1EvZYc');

  // 注意：真实场景 ekey 才是密钥来源，测试里直接用裸密钥做 base64，
  // deriveKey 对"解不开 EncV1 体"的 ekey 会原样返回，正好等价于裸密钥。
  const ekey = key.toString('base64');
  const { outPath, outFormat } = decryptFileTo(file, info.audioLength, ekey, store.outPathFor(info.songMid, 'ogg'));
  assert.strictEqual(outFormat, 'ogg');
  assert.deepStrictEqual(fs.readFileSync(outPath), plain);
});

test('端到端：密钥不匹配时报明确的错误而不是产出坏文件', () => {
  const file = path.join(TMP_ROOT, 'e2e-badkey.mgg');
  const key = Buffer.alloc(16, 0x33);
  const plain = fakeOgg(2000);
  makeEncryptedFile(file, plain, key, '0039MnYb0qxYhV', 'O4M0003oKbZM0vSt51.mgg');
  const info = footer.parseFile(file);

  const wrongKey = Buffer.alloc(16, 0x99).toString('base64');
  assert.throws(
    () => decryptFileTo(file, info.audioLength, wrongKey, store.outPathFor('0039MnYb0qxYhV', 'ogg')),
    /ekey 与该文件不匹配/
  );
});

test('端到端：大文件分块解密的偏移是连续的', () => {
  // 超过一个分块(256KB)的文件，验证"第二块起 offset 正确"，
  // 否则第二块解出来的字节会错位。
  const file = path.join(TMP_ROOT, 'e2e-big.mgg');
  const key = Buffer.alloc(16, 0x5a);
  const plain = fakeOgg(700000);
  makeEncryptedFile(file, plain, key, '0039MnYb0qxYhV', 'O4M0004oKbZM0vSt52.mgg');
  const info = footer.parseFile(file);

  const { outPath } = decryptFileTo(file, info.audioLength, key.toString('base64'), store.outPathFor('0039MnYb0qxYhV', 'ogg'));
  assert.deepStrictEqual(fs.readFileSync(outPath), plain);
});

// ────────────────────────────────────────────────────────────────
// 原地替换（解密产物写回源文件旁边，只换扩展名）
// ────────────────────────────────────────────────────────────────

test('目标路径与源文件同目录、同文件名，只换扩展名', () => {
  const src = path.join(TMP_ROOT, 'sub', 'Asher Monroe - Here With You.mflac');
  assert.strictEqual(
    store.targetPathFor(src, 'flac'),
    path.join(TMP_ROOT, 'sub', 'Asher Monroe - Here With You.flac')
  );
  assert.strictEqual(
    store.targetPathFor(path.join(TMP_ROOT, 'x.mgg'), 'ogg'),
    path.join(TMP_ROOT, 'x.ogg')
  );
  assert.strictEqual(
    store.targetPathFor(path.join(TMP_ROOT, 'x.mmp4'), 'm4a'),
    path.join(TMP_ROOT, 'x.m4a')
  );
});

test('原地替换：解密产物落在源文件旁边，源文件可被删除', () => {
  const dir = path.join(TMP_ROOT, 'inplace');
  fs.mkdirSync(dir, { recursive: true });
  const src = path.join(dir, '测试歌手 - 测试歌名.mflac');
  const key = Buffer.alloc(16, 0x21);
  const plain = fakeOgg(4096);
  makeEncryptedFile(src, plain, key, '001MBi1H2Ng3tK', 'F0M0003L2rVp3Xtm28.mflac');

  const info = footer.parseFile(src);
  // 两阶段：先解到临时文件，识别出格式后再定名
  const tempPath = files.tempPathFor(src);
  const { outFormat } = files.decryptToTemp(src, info.audioLength, key.toString('base64'), tempPath);
  assert.strictEqual(outFormat, 'ogg');
  const target = store.targetPathFor(src, outFormat);
  files.commitTemp(tempPath, target);

  assert.strictEqual(target, path.join(dir, '测试歌手 - 测试歌名.ogg'));
  assert.ok(fs.existsSync(target), '解密产物应落在源文件旁边');
  assert.deepStrictEqual(fs.readFileSync(target), plain);

  // 删除原加密文件（"替换"的最后一步）
  fs.unlinkSync(src);
  assert.strictEqual(fs.existsSync(src), false, '原加密文件应被删除');
  assert.ok(fs.existsSync(target), '解密产物仍在');
});

test('可写性探测：只读目录判定为不可写', () => {
  const writable = path.join(TMP_ROOT, 'writable-dir');
  fs.mkdirSync(writable, { recursive: true });
  assert.strictEqual(store.canWriteTarget(path.join(writable, 'x.flac')), true);
  assert.strictEqual(store.canWriteTarget(path.join(TMP_ROOT, 'no-such-dir', 'x.flac')), false);
});

test('目标路径与源文件同目录同 stem，只换扩展名', () => {
  const dir = path.join(TMP_ROOT, 'target-name');
  const src = path.join(dir, '歌手 - 歌名.mflac');
  assert.strictEqual(store.targetPathFor(src, 'flac'), path.join(dir, '歌手 - 歌名.flac'));
  assert.strictEqual(store.targetPathFor(src, 'ogg'), path.join(dir, '歌手 - 歌名.ogg'));
});

test('封面搬运：无封面的文件不会被当成有封面', () => {
  // 需要 ffmpeg/ffprobe；缺失时跳过（不因环境缺工具而误报失败）
  const probe = spawnSync('ffprobe', ['-version'], { encoding: 'utf8' });
  if (probe.error) { return; }

  const dir = path.join(TMP_ROOT, 'cover-none');
  fs.mkdirSync(dir, { recursive: true });
  const plain = path.join(dir, 'plain.ogg');
  fs.writeFileSync(plain, fakeOgg(4096));
  assert.strictEqual(files.extractCover(plain), null, '没有视频流就不该抠出封面');
  assert.strictEqual(files.attachCover(plain, path.join(dir, 'nonexistent.jpg')), false);
});

// ────────────────────────────────────────────────────────────────
// 自动提取登录态（本机 QQ音乐 客户端）
// ────────────────────────────────────────────────────────────────

test('自动提取：脚本输出解析正确', () => {
  // 脚本输出的是一行 base64 编码的 JSON
  const payload = {
    ok: true, authst: 'W_X_63b0aDHal6PM40C8', uin: '1152921504855439482',
    ct: '19', cv: '2276', loginType: '1', guid: 'F70461122379EC3F', process: 'QQMusic', pid: 1234,
  };
  const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  const parsed = authstMod.parseOutput(b64 + '\r\n');
  assert.strictEqual(parsed.ok, true);
  assert.strictEqual(parsed.uin, '1152921504855439482');
  assert.strictEqual(parsed.authst, 'W_X_63b0aDHal6PM40C8');
  assert.strictEqual(parsed.loginType, '1');
  assert.strictEqual(parsed.process, 'QQMusic');
});

test('自动提取：脚本输出异常时不抛异常', () => {
  const empty = authstMod.parseOutput('');
  assert.strictEqual(empty.ok, false);
  assert.strictEqual(empty.code, 'EMPTY_OUTPUT');

  const garbage = authstMod.parseOutput('这不是 base64');
  assert.strictEqual(garbage.ok, false);
  assert.strictEqual(garbage.code, 'BAD_OUTPUT');
});

test('自动提取：只在 Windows 上可用', () => {
  // 这个断言在任何平台上都成立：isSupported 必须与运行平台一致
  assert.strictEqual(authstMod.isSupported(), process.platform === 'win32');
  if (authstMod.isSupported()) return;
  // 非 Windows：调用 extract 应直接返回"不支持"，而不是去跑 PowerShell
  return authstMod.extract().then(r => {
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, 'UNSUPPORTED_PLATFORM');
  });
});

test('自动提取：提取脚本存在且是只读的内存扫描', () => {
  const ps1 = path.join(SERVER, 'qqm', 'win-authst.ps1');
  assert.ok(fs.existsSync(ps1), '提取脚本应随服务端一起发布');
  const text = fs.readFileSync(ps1, 'utf8');
  assert.ok(text.includes('PROCESS_VM_READ'), '应以只读方式打开进程');
  assert.ok(!/WriteProcessMemory|InjectDll|NtWrite/i.test(text), '不应包含任何写入/注入操作');
});

// ────────────────────────────────────────────────────────────────
// 接口请求结构
// ────────────────────────────────────────────────────────────────

test('GetEVkey 请求体结构正确', () => {
  const payload = ekeyApi.buildEkeyPayload(
    [{ mid: '0039MnYb0qxYhV', resFilename: 'O4M0001oKbZM0vSt49.mgg' }],
    { uin: '10000', authst: 'TOKEN', loginType: '3' },
    '27'
  );
  assert.strictEqual(payload.comm.authst, 'TOKEN');
  assert.strictEqual(payload.comm.uin, '10000');
  assert.strictEqual(payload.req_1.module, 'music.vkey.GetEVkey');
  assert.strictEqual(payload.req_1.method, 'CgiGetEVkey');
  assert.deepStrictEqual(payload.req_1.param.filename, ['O4M0001oKbZM0vSt49.mgg']);
  assert.deepStrictEqual(payload.req_1.param.songmid, ['0039MnYb0qxYhV']);
  assert.deepStrictEqual(payload.req_1.param.songtype, [1]);
  assert.strictEqual(payload.req_1.param.platform, '27');
});

test('元数据查询按 50 个一批切分，URL 用逗号分隔', () => {
  const mids = Array.from({ length: 120 }, (_, i) => `mid${i}`);
  const chunks = metadataApi.chunkMids(mids);
  assert.strictEqual(chunks.length, 3);
  assert.strictEqual(chunks[0].length, 50);
  assert.strictEqual(chunks[2].length, 20);
  const url = metadataApi.buildMetaPath(['a', 'b']);
  assert.ok(url.includes('songmid=a%2Cb'), `URL 应把逗号编码进 query: ${url}`);
  assert.ok(url.includes('format=json'));
});

test('入库歌名采用 QQ 音乐完整 title，保留 Live 等版本后缀', () => {
  assert.strictEqual(
    metadataApi.pickSongTitle({ name: '突然的自我', title: '突然的自我 (Live)' }),
    '突然的自我 (Live)'
  );
  assert.strictEqual(
    metadataApi.pickSongTitle({ name: '无条件', title: '无条件 (Live 2015)' }),
    '无条件 (Live 2015)'
  );
  assert.strictEqual(
    metadataApi.pickSongTitle({ name: '给自己的歌', title: '给自己的歌 (现场版)' }),
    '给自己的歌 (现场版)'
  );
  assert.strictEqual(
    metadataApi.pickSongTitle({ name: '分分钟需要你', title: '分分钟需要你' }),
    '分分钟需要你'
  );
  assert.strictEqual(metadataApi.pickSongTitle({ name: '只有短名' }), '只有短名');
});

test('已入库短名可回补成完整 title，手工改过的歌名不动', () => {
  const liveMeta = { name: '突然的自我', title: '突然的自我 (Live)' };
  assert.strictEqual(metadataApi.shouldRefreshStoredTitle('突然的自我', liveMeta), true);
  assert.strictEqual(metadataApi.shouldRefreshStoredTitle('突然的自我 (Live)', liveMeta), false);
  assert.strictEqual(metadataApi.shouldRefreshStoredTitle('突然的自我（现场收藏）', liveMeta), false);
  assert.strictEqual(
    metadataApi.shouldRefreshStoredTitle('分分钟需要你', { name: '分分钟需要你', title: '分分钟需要你' }),
    false
  );
});

