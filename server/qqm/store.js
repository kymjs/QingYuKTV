// 解密产物的存放与清理。
//
// 解密后的普通音频放在 data/qqm/decrypted/<mid>.<ext>：
//   - 放 data（而不是曲库目录）是因为解密产物是"可随时重建的中间产物"，
//     跟着应用数据走；曲库目录则保存用户自己的音乐文件。
//   - 文件名用 MID 而不是原资源码，一来路径可控可预测（避免资源码里的
//     奇怪字符），二来同名不同版本能靠 MID 区分。

const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('../paths');
const QQ_DIR = path.join(DATA_DIR, 'qqm');
const DECRYPT_DIR = path.join(QQ_DIR, 'decrypted');

// 扩展名白名单：只允许识别出来的真实音频容器落盘。
const VALID_OUT_EXT = ['ogg', 'flac', 'm4a', 'mp3'];

function ensureDirs() {
  for (const dir of [QQ_DIR, DECRYPT_DIR]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }
}

// 某个 MID 的解密产物路径（扩展名未知时用 .part）。
function outPathFor(mid, ext) {
  return path.join(DECRYPT_DIR, `${mid}.${ext || 'part'}`);
}

// 原地替换的目标路径：与源文件**同目录、同文件名**，只把扩展名换成真实容器格式。
//   .mflac → .flac
//   .mgg   → .ogg
//   .mmp4  → .m4a
// 这样用户在曲库里看到的还是原来那个文件名，解密完的音频直接躺在原地。
function targetPathFor(srcAbsPath, ext) {
  const dir = path.dirname(srcAbsPath);
  const stem = path.basename(srcAbsPath, path.extname(srcAbsPath));
  return path.join(dir, `${stem}.${ext}`);
}

// 目标位置能不能写。
// 只看目录权限位是不够的（容器里以 root 运行时，权限位看着是 rw，
// 但 bind mount 挂成 :ro 时底层是只读文件系统），所以直接试着建一个探针文件。
function canWriteTarget(targetPath) {
  const probe = `${targetPath}.qqm-probe`;
  try {
    const fd = fs.openSync(probe, 'wx');
    fs.closeSync(fd);
    fs.rmSync(probe, { force: true });
    return true;
  } catch (e) {
    try { fs.rmSync(probe, { force: true }); } catch (e2) { /* ignore */ }
    return false;
  }
}

// 临时文件路径：解密过程中先写 .part，识别出真实格式后再改名成最终文件。
function tempPathFor(mid) {
  return path.join(DECRYPT_DIR, `${mid}.part`);
}

// 删除一个解密产物（源文件被删、或强制重解前调用）。
function removeOut(outPath) {
  if (!outPath) return false;
  try {
    if (fs.existsSync(outPath)) {
      fs.rmSync(outPath, { force: true });
      return true;
    }
  } catch (e) {
    // 删除失败不致命：下一次解密会覆盖同名文件
  }
  return false;
}

// 清理没有任何 songs 记录引用的孤儿解密产物。
// 判定依据：解密产物的文件名就是 MID，而 songs.source_mid 记录了入库曲目的 MID。
function pruneOrphanOutputs(validMids) {
  if (!fs.existsSync(DECRYPT_DIR)) return 0;
  const keep = new Set(validMids || []);
  let removed = 0;
  let entries;
  try {
    entries = fs.readdirSync(DECRYPT_DIR);
  } catch (e) {
    return 0;
  }
  for (const name of entries) {
    const mid = name.replace(/\.[^.]+$/, '');
    if (keep.has(mid)) continue;
    try {
      fs.rmSync(path.join(DECRYPT_DIR, name), { force: true });
      removed++;
    } catch (e) { /* 删不掉就下次再清 */ }
  }
  return removed;
}

module.exports = {
  DATA_DIR,
  QQ_DIR,
  DECRYPT_DIR,
  VALID_OUT_EXT,
  ensureDirs,
  outPathFor,
  targetPathFor,
  canWriteTarget,
  tempPathFor,
  removeOut,
  pruneOrphanOutputs,
};
