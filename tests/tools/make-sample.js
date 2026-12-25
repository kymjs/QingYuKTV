// 生成一个合成的 QQ 音乐加密样本（.mgg），用于端到端验证解密流程。
//
// 用法：
//   node tests/tools/make-sample.js <输出目录> [密钥字节]
//
// 产出：
//   <输出目录>/O4M0001oKbZM0vSt49.mgg   —— 带 musicex footer 的加密文件
//   stdout 里打印对应的 ekey（base64），可以直接粘到后台的 ekey 输入框
//
// 原理：先让 ffmpeg 生成一段真实的 OGG 音频，再用与解密同一套算法把它
// 加密（异或型算法，加解密同源），最后按真实布局拼上 192 字节 footer。
// 因此这份样本能被本项目的解密流程完整还原，并用 ffprobe 正常识别。

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const SERVER = path.join(__dirname, '..', '..', 'server');
const qmc2 = require(path.join(SERVER, 'qqm', 'qmc2'));

const SONG_MID = '0039MnYb0qxYhV';
const RES_FILENAME = 'O4M0001oKbZM0vSt49.mgg';

function buildFooter(songMid, resFilename) {
  const FOOTER_SIZE = 192;
  const buf = Buffer.alloc(FOOTER_SIZE);
  buf.writeUInt32LE(FOOTER_SIZE, FOOTER_SIZE - 16);
  buf.write(songMid, 0x0c, 'utf16le');
  buf.write(resFilename, 0x48, 'utf16le');
  buf.write('musicex\0', FOOTER_SIZE - 8, 'latin1');
  return buf;
}

function makeOgg(target) {
  execFileSync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
    '-ac', '2', '-c:a', 'libvorbis', '-strict', '-2', target,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
}

function main() {
  const outDir = process.argv[2] || path.join(__dirname, 'sample');
  const keyByte = Number(process.argv[3] || 0x33);
  fs.mkdirSync(outDir, { recursive: true });

  const plainPath = path.join(outDir, 'plain.ogg');
  makeOgg(plainPath);
  const plain = fs.readFileSync(plainPath);

  const key = Buffer.alloc(16, keyByte);
  const cipher = Buffer.from(plain);
  qmc2.decryptChunk(cipher, key, 0);

  const target = path.join(outDir, RES_FILENAME);
  fs.writeFileSync(target, Buffer.concat([cipher, buildFooter(SONG_MID, RES_FILENAME)]));

  console.log(JSON.stringify({
    target,
    mid: SONG_MID,
    resFilename: RES_FILENAME,
    ekey: key.toString('base64'),
    plainSize: plain.length,
    cipherSize: fs.statSync(target).size,
  }, null, 2));
}

main();
