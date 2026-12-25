// 单个加密文件的解密（纯文件操作，不碰数据库）。
//
// 单独拆成一个模块，是为了让它能在没有 better-sqlite3 的环境里被单元测试
// 直接引用（数据库相关的编排放 decryptor.js）。
//
// 解密过程分两步，因为**产物的扩展名要等解出第一块才能确定**：
//   1. decryptToTemp：分块读入密文并按全局偏移逐块解密（两种算法都对偏移
//      敏感，分块边界必须传对 offset），写进临时文件；同时用第一块识别
//      容器格式（ogg/flac/m4a/mp3，识别成 bin 说明 ekey 不对，直接失败）；
//   2. commitTemp：把临时文件改名成最终目标文件（同目录 rename 是原子操作），
//      中途失败不会留下"看起来正常"的半成品。
//
// 目标文件路径由调用方决定：
//   - 原地替换：与加密源文件同目录、同文件名，只换扩展名（.mflac → .flac）
//   - 缓存回退：data/qqm/decrypted/<mid>.<ext>（源目录不可写时）

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const qmc2 = require('./qmc2');

const CHUNK_SIZE = 256 * 1024;

let tempSeq = 0;

// 临时文件必须和最终目标在同一个目录（同一文件系统），rename 才是原子操作。
function tempPathFor(targetPath) {
  tempSeq = (tempSeq + 1) % 100000;
  return `${targetPath}.qqm-part-${process.pid}-${tempSeq}`;
}

// 解密到临时文件。返回 { tempPath, outFormat, size }。
function decryptToTemp(absPath, audioLength, ekey, tempPath) {
  const key = qmc2.deriveKey(ekey);
  const fd = fs.openSync(absPath, 'r');
  let wf = null;
  try {
    const dir = path.dirname(tempPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const first = Buffer.alloc(Math.min(CHUNK_SIZE, audioLength));
    const read = fs.readSync(fd, first, 0, first.length, 0);
    if (read <= 0) throw new Error('加密音频部分为空');
    const head = first.subarray(0, read);
    qmc2.decryptChunk(head, key, 0);
    const fmt = qmc2.detectFormat(head);
    if (fmt === 'bin') {
      // 说明：解密出来的头不是任何已知音频容器。实测这说明**这份文件与拿到的
      // ekey 不是同一套密钥**：同一把 ekey 解当前 CDN 上的同一资源完全正常
      // （解出合法 FLAC），但解这份本地文件就不行；且两者的字节从第 0 字节起
      // 就不同。这里只陈述现象，不替用户下结论。
      throw new Error('ekey 与该文件不匹配（解密结果不是可识别的音频容器）；本地文件与当前提供的资源不是同一份');
    }

    wf = fs.openSync(tempPath, 'w');
    fs.writeSync(wf, head);
    let offset = head.length;
    const buf = Buffer.alloc(CHUNK_SIZE);
    while (offset < audioLength) {
      const want = Math.min(CHUNK_SIZE, audioLength - offset);
      const n = fs.readSync(fd, buf, 0, want, offset);
      if (n <= 0) break;
      const part = buf.subarray(0, n);
      qmc2.decryptChunk(part, key, offset);
      fs.writeSync(wf, part);
      offset += n;
    }
    fs.closeSync(wf);
    wf = null;
    return { tempPath, outFormat: fmt, size: offset };
  } catch (e) {
    if (wf !== null) { try { fs.closeSync(wf); } catch (e2) { /* ignore */ } }
    try { fs.rmSync(tempPath, { force: true }); } catch (e2) { /* ignore */ }
    throw e;
  } finally {
    fs.closeSync(fd);
  }
}

// 临时文件 → 最终目标文件（改名）。
function commitTemp(tempPath, targetPath) {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.renameSync(tempPath, targetPath);
  return targetPath;
}

// 把旧产物里的**内嵌封面**搬到新产物上。
//
// 为什么需要：QQ音乐 下载的加密文件里没有封面，封面是另外那套工具（或用户
// 自己）后来嵌进去的。解密产物本身不带封面 —— 如果直接覆盖目标文件，
// 用户那份封面就没了。所以覆盖之前先把旧文件的封面抠出来，覆盖之后贴回去。
//
// 只搬封面（视频流），不动音频：音频是这次刚解出来的，标签也保持新解出来的
// 那份（歌名/歌手/专辑本来就对）。
//
// 分两步走，是因为"旧文件"在覆盖那一刻就没了：
//   extractCover(oldPath) → 抠出封面图片（返回临时文件路径，或 null）
//   attachCover(newPath, coverPath) → 把封面贴进新文件
//
// 返回 true 表示封面已搬运。
function extractCover(oldPath) {
  if (!oldPath || !fs.existsSync(oldPath)) return null;
  // 旧文件没有视频流 → 没有封面可搬
  let hasCover = false;
  try {
    const out = execFileSync('ffprobe', [
      '-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', oldPath,
    ], { timeout: 20000 }).toString().trim();
    hasCover = !!out;
  } catch (e) {
    return null;
  }
  if (!hasCover) return null;

  const tmpCover = `${oldPath}.qqm-cover-${process.pid}.jpg`;
  try {
    execFileSync('ffmpeg', ['-y', '-i', oldPath, '-map', '0:v:0', '-frames:v', '1', tmpCover],
      { timeout: 120000, stdio: 'pipe' });
    return fs.existsSync(tmpCover) && fs.statSync(tmpCover).size > 0 ? tmpCover : null;
  } catch (e) {
    try { fs.rmSync(tmpCover, { force: true }); } catch (e2) { /* ignore */ }
    return null;
  }
}

// 把抠出来的封面贴进音频文件（音频流直接 copy，不重编码）。
function attachCover(audioPath, coverPath) {
  if (!audioPath || !coverPath || !fs.existsSync(coverPath)) return false;
  // 临时输出必须保留原扩展名 —— ffmpeg 靠扩展名判断输出格式，
  // 名字后面挂一串随机后缀会导致它认不出该写什么格式。
  const ext = path.extname(audioPath) || '.flac';
  const tmpOut = path.join(path.dirname(audioPath), `.qqm-withcover-${process.pid}${ext}`);
  try {
    execFileSync('ffmpeg', [
      '-y', '-i', audioPath, '-i', coverPath,
      '-map', '0:a', '-map', '1:v',
      '-c:a', 'copy', '-c:v', 'mjpeg',
      '-disposition:v', 'attached_pic',
      '-metadata:s:v', 'title=Album cover',
      '-metadata:s:v', 'comment=Cover (front)',
      // bitexact：不写入 ffmpeg 自己的编码器标记（Lavf…），保持原文件的元数据干净
      '-fflags', '+bitexact', '-flags:v', '+bitexact',
      tmpOut,
    ], { timeout: 120000, stdio: 'pipe' });
    fs.renameSync(tmpOut, audioPath);
    return true;
  } catch (e) {
    // 搬运失败不算致命：新文件本身是好的，只是少了封面
    try { fs.rmSync(tmpOut, { force: true }); } catch (e2) { /* ignore */ }
    return false;
  } finally {
    try { fs.rmSync(coverPath, { force: true }); } catch (e2) { /* ignore */ }
  }
}

// 一步到位：解到临时文件再改名成 targetPath。
// 供"目标路径已知"的场景使用（缓存回退、单元测试）。
function decryptFileTo(absPath, audioLength, ekey, targetPath) {
  if (!targetPath) throw new Error('缺少目标文件路径');
  const tempPath = tempPathFor(targetPath);
  try {
    const { outFormat } = decryptToTemp(absPath, audioLength, ekey, tempPath);
    commitTemp(tempPath, targetPath);
    return { outPath: targetPath, outFormat };
  } catch (e) {
    try { fs.rmSync(tempPath, { force: true }); } catch (e2) { /* ignore */ }
    throw e;
  }
}

module.exports = {
  decryptToTemp,
  commitTemp,
  decryptFileTo,
  extractCover,
  attachCover,
  tempPathFor,
  CHUNK_SIZE,
};
