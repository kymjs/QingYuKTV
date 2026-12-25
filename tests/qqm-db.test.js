// 解密相关、需要数据库的用例（decryptor / credentials）。
//
// 需要 better-sqlite3 —— 依赖装在 server/node_modules 里，所以从仓库根目录
// 运行时要把 server/node_modules 加进模块搜索路径。
//
// 运行（仓库根目录）：
//   node --test tests/qqm-db.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

// 让 server/node_modules 里的原生模块（better-sqlite3）能被找到。
const SERVER = path.join(__dirname, '..', 'server');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  try {
    return origResolve.call(this, request, ...rest);
  } catch (e) {
    if (request === 'better-sqlite3' || request.startsWith('better-sqlite3/')) {
      return origResolve.call(this, request, path.join(SERVER, 'node_modules'), ...rest);
    }
    throw e;
  }
};

// 数据库与曲库根目录都指向临时目录，不能碰到真实曲库。
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ktv-qqm-db-'));
process.env.DATA_DIR = path.join(TMP_ROOT, 'data');
process.env.MV_DIR = path.join(TMP_ROOT, 'mv');

const db = require(path.join(SERVER, 'db.js'));
const decryptor = require(path.join(SERVER, 'qqm', 'decryptor'));
const footer = require(path.join(SERVER, 'qqm', 'footer'));
const { MV_DIR } = require(path.join(SERVER, 'paths.js'));

// ────────────────────────────────────────────────────────────────
// 工具
// ────────────────────────────────────────────────────────────────

// 造一个带 musicex footer 的"加密文件"（内容随便，footer 格式正确即可）。
function makeEncryptedFile(target, songMid, resFilename) {
  const FOOTER_SIZE = 192;
  const footer = Buffer.alloc(FOOTER_SIZE);
  footer.writeUInt32LE(FOOTER_SIZE, FOOTER_SIZE - 16);
  footer.write(songMid, 0x0c, 'utf16le');
  footer.write(resFilename, 0x48, 'utf16le');
  footer.write('musicex\0', FOOTER_SIZE - 8, 'latin1');
  const body = Buffer.alloc(1024);
  for (let i = 0; i < body.length; i++) body[i] = (i * 31 + 7) & 0xff;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, Buffer.concat([body, footer]));
  return target;
}

function clearLedger() {
  db.exec('DELETE FROM qqm_files');
  db.exec('DELETE FROM songs');
  db.exec('DELETE FROM queue');
  db.exec('DELETE FROM history');
  db.exec('DELETE FROM favorites');
}

// ────────────────────────────────────────────────────────────────
// 清理"解不开"的加密文件
// ────────────────────────────────────────────────────────────────

test('清理：删除解不开的加密文件，并删掉随之变空的歌手目录', () => {
  clearLedger();
  const artistDir = path.join(MV_DIR, 'VipSongsDownload', '测试歌手');
  const file = makeEncryptedFile(path.join(artistDir, '测试歌手 - 坏歌.mflac'), '001TESTBAD1', 'F0MTESTBAD1.mflac');

  // 登记进台账并标成解密失败
  decryptor.registerEncryptedFile(file, path.relative(MV_DIR, file));
  db.prepare("UPDATE qqm_files SET status='failed', error='ekey 与该文件不匹配' WHERE rel_path=?")
    .run(path.relative(MV_DIR, file));

  const preview = decryptor.cleanupUndecryptable({ dryRun: true });
  assert.strictEqual(preview.removed.length, 1, 'dryRun 应识别出 1 个待删文件');
  assert.strictEqual(fs.existsSync(file), true, 'dryRun 不应真的删文件');

  const result = decryptor.cleanupUndecryptable({ dryRun: false });
  assert.strictEqual(result.removed.length, 1);
  assert.strictEqual(fs.existsSync(file), false, '解不开的加密文件应被删除');
  assert.strictEqual(fs.existsSync(artistDir), false, '歌手目录变空后应一并删除');
  // 歌手目录上面的空目录也一并清掉（只删空目录）
  assert.strictEqual(fs.existsSync(path.dirname(artistDir)), false, '变空的父目录也应被清理');
  assert.ok(result.removedDirs.length >= 1);
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM qqm_files WHERE rel_path=?')
    .get(path.relative(MV_DIR, file)).c, 0, '台账行也应清掉');
});

test('清理：已经有对应已解密产物的加密文件不会被删', () => {
  clearLedger();
  const artistDir = path.join(MV_DIR, 'VipSongsDownload', '歌手乙');
  const enc = makeEncryptedFile(path.join(artistDir, '歌手乙 - 好歌.mflac'), '001TESTGOOD1', 'F0MTESTGOOD1.mflac');
  // 同名同目录的已解密产物（内容随意，只要存在）
  fs.writeFileSync(path.join(artistDir, '歌手乙 - 好歌.flac'), Buffer.from('fLaCfake'));

  decryptor.registerEncryptedFile(enc, path.relative(MV_DIR, enc));
  db.prepare("UPDATE qqm_files SET status='failed' WHERE rel_path=?").run(path.relative(MV_DIR, enc));

  const result = decryptor.cleanupUndecryptable({ dryRun: false });
  assert.strictEqual(result.removed.length, 0, '有对应产物的文件不该被删');
  assert.strictEqual(result.skipped.length, 1);
  assert.strictEqual(fs.existsSync(enc), true, '加密源文件应保留（交给替换流程处理）');
});

test('清理：已不是加密格式的文件不会被当成"解不开"删掉', () => {
  clearLedger();
  const artistDir = path.join(MV_DIR, 'VipSongsDownload', '歌手丙');
  const plain = path.join(artistDir, '歌手丙 - 歌.flac');
  fs.mkdirSync(artistDir, { recursive: true });
  fs.writeFileSync(plain, Buffer.from('fLaCfake-not-encrypted'));

  // 台账里留一条指向普通音频的历史行（原地替换后就是这种状态）
  db.prepare(`INSERT INTO qqm_files (rel_path, abs_path, mid, res_filename, status)
              VALUES (?, ?, '001TESTPLAIN1', 'X.mflac', 'failed')`)
    .run(path.relative(MV_DIR, plain), plain);

  const result = decryptor.cleanupUndecryptable({ dryRun: false });
  assert.strictEqual(result.removed.length, 0);
  assert.strictEqual(fs.existsSync(plain), true, '已经是普通音频的文件不能删');
});

test('清理：曲库里指向该文件的残留记录会被一并清掉', () => {
  clearLedger();
  const artistDir = path.join(MV_DIR, 'VipSongsDownload', '歌手丁');
  const enc = makeEncryptedFile(path.join(artistDir, '歌手丁 - 歌.mflac'), '001TESTDB1', 'F0MTESTDB1.mflac');
  const rel = path.relative(MV_DIR, enc);
  decryptor.registerEncryptedFile(enc, rel);
  db.prepare("UPDATE qqm_files SET status='failed' WHERE rel_path=?").run(rel);
  db.prepare("INSERT INTO songs (id,title,artist,filename,filepath) VALUES (9001,'歌','歌手',?,?)").run(rel, enc);
  db.prepare("INSERT INTO favorites (song_id, device_id) VALUES (9001,'dev1')").run();

  decryptor.cleanupUndecryptable({ dryRun: false });
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM songs WHERE id=9001').get().c, 0);
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM favorites WHERE song_id=9001').get().c, 0);
});

test('清理：歌手目录里还有别的文件时，目录保留', () => {
  clearLedger();
  const artistDir = path.join(MV_DIR, 'VipSongsDownload', '歌手戊');
  const enc = makeEncryptedFile(path.join(artistDir, '歌手戊 - 坏歌.mflac'), '001TESTKEEP1', 'F0MTESTKEEP1.mflac');
  const other = path.join(artistDir, '歌手戊 - 好歌.flac');
  fs.writeFileSync(other, Buffer.from('fLaCfake'));
  decryptor.registerEncryptedFile(enc, path.relative(MV_DIR, enc));
  db.prepare("UPDATE qqm_files SET status='failed' WHERE rel_path=?").run(path.relative(MV_DIR, enc));

  const result = decryptor.cleanupUndecryptable({ dryRun: false });
  assert.strictEqual(result.removed.length, 1);
  assert.strictEqual(result.removedDirs.length, 0, '目录里还有别的文件，不该删目录');
  assert.strictEqual(fs.existsSync(artistDir), true);
  assert.strictEqual(fs.existsSync(other), true);
});
