// QQ 音乐解密功能的真实曲库验收脚本。
//
// 在本机运行（需要 better-sqlite3 与 ffprobe）：
//   node tests/tools/qqm-verify.js
//
// 它做四件事：
//   1. 打印台账与曲库的现状（各状态计数、已入库的 QQ 曲目）；
//   2. 找出"有对应普通音频产物"与"没有产物"的文件分别有多少；
//   3. 对每个样本执行一次真实的复用/解密任务，核对：
//      产物 sha256 是否被改动、封面与标签是否保住、加密源是否删除、
//      曲库 song id 是否保持不变；
//   4. 跑一次全库扫描回归，确认 QQ 曲目不会被误删。
//
// 默认只跑少量样本（LIMIT=5）；跑全量用：
//   $env:LIMIT=0; node tests/tools/qqm-verify.js
// （LIMIT=0 表示不限制样本数 —— 跑之前请确认曲库目录可写）

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const SERVER = path.join(__dirname, '..', '..', 'server');
const db = require(path.join(SERVER, 'db.js'));
const decryptor = require(path.join(SERVER, 'qqm', 'decryptor'));
const metadataApi = require(path.join(SERVER, 'qqm', 'metadata'));
const { MV_DIR } = require(path.join(SERVER, 'paths'));

const LIMIT = Number(process.env.LIMIT === undefined ? 5 : process.env.LIMIT);

const SRC_EXT_TO_FORMAT = { '.mflac': 'flac', '.mgg': 'ogg', '.mmp4': 'm4a' };

function sha(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function duration(file) {
  try {
    return parseFloat(execFileSync('ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
      { timeout: 30000 }).toString().trim());
  } catch (e) { return null; }
}
function coverStreams(file) {
  try {
    const out = execFileSync('ffprobe',
      ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file],
      { timeout: 30000 }).toString();
    return out.split('\n').map(s => s.trim()).filter(Boolean).length;
  } catch (e) { return 0; }
}
function tags(file) {
  try {
    return execFileSync('ffprobe',
      ['-v', 'error', '-show_entries', 'format_tags', '-of', 'json', file],
      { timeout: 30000 }).toString().trim();
  } catch (e) { return ''; }
}

// 某个加密文件对应的"目标普通音频"路径（同目录同 stem，只换扩展名）。
function productPathOf(absPath) {
  const ext = SRC_EXT_TO_FORMAT[path.extname(absPath).toLowerCase()];
  if (!ext) return null;
  return path.join(path.dirname(absPath), path.basename(absPath, path.extname(absPath)) + '.' + ext);
}

function section(title) {
  console.log('\n=== ' + title + ' ===');
}

(async () => {
  section('1. 当前状态');
  const counts = db.prepare('SELECT status, COUNT(*) c FROM qqm_files GROUP BY status').all();
  console.log('台账: ' + JSON.stringify(counts));
  const qqmSongs = db.prepare("SELECT id,title,artist,filename,duration FROM songs WHERE source='qqm' ORDER BY id").all();
  console.log('曲库总数: ' + db.prepare('SELECT COUNT(*) c FROM songs').get().c +
    '，其中 QQ 曲目: ' + qqmSongs.length);
  qqmSongs.forEach(s => console.log('  id=' + s.id + ' ' + s.title + '/' + s.artist + ' ' + s.duration + 's  ' + s.filename));

  section('2. 产物盘点');
  const pending = db.prepare("SELECT * FROM qqm_files WHERE status='pending'").all();
  let withProduct = 0;
  const without = [];
  for (const r of pending) {
    const p = productPathOf(r.abs_path);
    if (p && fs.existsSync(p)) withProduct++;
    else without.push(r);
  }
  console.log('待处理 ' + pending.length + ' 个：有同名产物（会复用）' + withProduct +
    ' 个，无产物（会新解）' + without.length + ' 个');
  if (without.length) {
    console.log('无产物的样本:');
    without.slice(0, 10).forEach(r => console.log('  ' + r.rel_path));
  }

  section('3. 逐个执行真实解密任务');
  const samples = (withProduct > 0
    ? pending.filter(r => { const p = productPathOf(r.abs_path); return p && fs.existsSync(p); })
    : pending).slice(0, LIMIT > 0 ? LIMIT : undefined);
  if (!samples.length) console.log('（没有可执行的样本）');

  for (const r of samples) {
    const product = productPathOf(r.abs_path);
    const before = product && fs.existsSync(product)
      ? { sha: sha(product), cover: coverStreams(product), tags: tags(product), dur: duration(product) }
      : null;
    const songBefore = db.prepare('SELECT id,play_count,source FROM songs WHERE filename=?')
      .get(path.relative(MV_DIR, product));

    const job = decryptor.startDecryptJob({ ids: [r.id] });
    for (let i = 0; i < 600; i++) {
      await new Promise(res => setTimeout(res, 500));
      const j = decryptor.getJob(job.id);
      if (j.state === 'done' || j.state === 'failed') {
        console.log('  ' + path.basename(r.rel_path) + ' → ' + j.state +
          ' 成功=' + j.done + ' 失败=' + j.failed +
          (j.errors && j.errors.length ? '  错误: ' + j.errors[0].error : ''));
        break;
      }
    }

    console.log('    加密源已删除? ' + !fs.existsSync(r.abs_path));
    if (before) {
      const after = fs.existsSync(product)
        ? { sha: sha(product), cover: coverStreams(product), tags: tags(product) } : null;
      console.log('    产物未被覆盖? ' + (after && after.sha === before.sha) +
        '   封面 ' + before.cover + '→' + (after ? after.cover : '文件没了') +
        '   标签未变? ' + (after && after.tags === before.tags));
    }
    const songAfter = db.prepare('SELECT id,play_count,source,duration,source_mid FROM songs WHERE filename=?')
      .get(path.relative(MV_DIR, product));
    console.log('    曲库: ' + JSON.stringify(songAfter) +
      '   song id 保持? ' + (songBefore && songAfter && songBefore.id === songAfter.id));
  }

  section('4. 全库扫描回归');
  const { scanLibrary } = require(path.join(SERVER, 'scanner'));
  const beforeCount = db.prepare('SELECT COUNT(*) c FROM songs').get().c;
  const qqmIdsBefore = db.prepare("SELECT id FROM songs WHERE source='qqm'").all().map(r => r.id);
  const scanResult = await scanLibrary();
  const afterCount = db.prepare('SELECT COUNT(*) c FROM songs').get().c;
  const qqmIdsAfter = db.prepare("SELECT id FROM songs WHERE source='qqm'").all().map(r => r.id);
  console.log('扫描: ' + JSON.stringify(scanResult));
  console.log('曲库总数 ' + beforeCount + ' → ' + afterCount);
  console.log('QQ 曲目全部存活? ' +
    qqmIdsBefore.every(id => qqmIdsAfter.includes(id)) + '（' + qqmIdsBefore.length + ' 首）');
  const encInSongs = db.prepare(
    "SELECT COUNT(*) c FROM songs WHERE filename LIKE '%.mflac' OR filename LIKE '%.mgg' OR filename LIKE '%.mmp4'"
  ).get().c;
  console.log('曲库里残留的加密文件记录（应为 0）: ' + encInSongs);
  console.log('台账最终: ' + JSON.stringify(db.prepare('SELECT status, COUNT(*) c FROM qqm_files GROUP BY status').all()));
})();
