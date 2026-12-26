// QQ 音乐加密文件的解密编排。
//
// 整体流程：
//   发现(.mgg/.mflac/.mmp4) → 解析 footer(mid / 资源文件名)
//   → 换 ekey(authst 优先，粘贴 ekey 兜底) → 解密落盘到 data/qqm/decrypted
//   → 查曲名/歌手/专辑/时长 → 以普通曲目写入 songs 表
//
// 关键设计：解密发生在**入库之前**。入库之后曲库里放的是解密产物，
// 播放链路（hlsgen）看到的完全是普通音频文件，因此不需要为加密格式
// 改动 ffmpeg/HLS 的任何逻辑。
//
// 而 songs.filename / filepath 仍然指向**加密源文件**——scanner.js 的
// "清理已不存在文件"阶段靠 filename 判断曲目是否还在曲库里，如果改成
// 指向 data 下的解密产物，每次扫描都会把解密过的曲目误删。

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const db = require('../db');
const log = require('../logger');
const footer = require('./footer');
const qmc2 = require('./qmc2');
const files = require('./files');
const ekeyApi = require('./ekey');
const metadataApi = require('./metadata');
const credentials = require('./credentials');
const store = require('./store');

const ENCRYPTED_EXT = ['.mgg', '.mflac', '.mmp4'];
const CHUNK_SIZE = 256 * 1024;

// 任务表：解密是后台异步跑的，前端轮询 /api/admin/qqm/jobs/:id 看进度。
const jobs = new Map();
let jobSeq = 0;

// ────────────────────────────────────────────────────────────────
// 发现与登记
// ────────────────────────────────────────────────────────────────

function isEncryptedName(name) {
  return ENCRYPTED_EXT.includes(path.extname(name).toLowerCase());
}

// 登记一个加密文件到 qqm_files。返回 { row, error }。
// 重复登记同一个文件时更新路径/大小/mtime；源文件变了就把状态重置回
// pending（旧解密产物随之失效，需要重新解）。
function registerEncryptedFile(absPath, relPath) {
  let stat;
  try {
    stat = fs.statSync(absPath);
  } catch (e) {
    return { error: `无法读取文件: ${e.message}` };
  }

  const existing = db.prepare('SELECT * FROM qqm_files WHERE rel_path = ?').get(relPath);
  let info = null;
  let parseError = null;
  try {
    info = footer.parseFile(absPath);
  } catch (e) {
    parseError = e.message;
  }

  if (!info) {
    // 不是 musicex 文件：可能是"扩展名是 .mgg 但内容其实是普通音频"，
    // 这种情况交给扫描器按普通媒体处理，这里只登记为不支持。
    if (existing) {
      db.prepare("UPDATE qqm_files SET status='unsupported', error=?, updated_at=CURRENT_TIMESTAMP WHERE id=?")
        .run(parseError, existing.id);
      return { row: db.prepare('SELECT * FROM qqm_files WHERE id=?').get(existing.id), error: parseError };
    }
    db.prepare(`
      INSERT INTO qqm_files (rel_path, abs_path, size, mtime, status, error)
      VALUES (?, ?, ?, ?, 'unsupported', ?)
    `).run(relPath, absPath, stat.size, Math.floor(stat.mtimeMs), parseError);
    return { row: db.prepare('SELECT * FROM qqm_files WHERE rel_path=?').get(relPath), error: parseError };
  }

  const changed = existing && (existing.size !== stat.size || existing.mtime !== Math.floor(stat.mtimeMs));

  if (existing) {
    db.prepare(`
      UPDATE qqm_files SET
        abs_path = ?, size = ?, mtime = ?, mid = ?, res_filename = ?, audio_len = ?,
        src_format = ?, status = ?, error = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      absPath, stat.size, Math.floor(stat.mtimeMs), info.songMid, info.resFilename,
      info.audioLength, info.srcFormat,
      changed ? 'pending' : existing.status,
      changed ? null : existing.error,
      existing.id
    );
    const row = db.prepare('SELECT * FROM qqm_files WHERE id=?').get(existing.id);
    return { row, error: null, changed };
  }

  db.prepare(`
    INSERT INTO qqm_files (rel_path, abs_path, size, mtime, mid, res_filename, audio_len, src_format, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')
  `).run(relPath, absPath, stat.size, Math.floor(stat.mtimeMs), info.songMid, info.resFilename,
    info.audioLength, info.srcFormat);
  const row = db.prepare('SELECT * FROM qqm_files WHERE rel_path=?').get(relPath);
  return { row, error: null, changed: true };
}

// 已解密且产物仍在的曲目：给扫描器用（判断能否当普通媒体入库）。
function getDecryptedInfo(relPath) {
  const row = db.prepare("SELECT * FROM qqm_files WHERE rel_path = ? AND status = 'decrypted'").get(relPath);
  if (!row || !row.out_path) return null;
  if (!fs.existsSync(row.out_path)) return null;
  return row;
}

// ────────────────────────────────────────────────────────────────
// 解密
// ────────────────────────────────────────────────────────────────
// 单文件解密的具体实现在 ./files.js（不依赖数据库，方便单独做单元测试）。

// 曲库根目录（与 scanner.js 保持一致；这里不 require scanner 是为了避免循环依赖）。
const { MV_DIR } = require('../paths');

// 是否用解密产物替换掉原来的加密文件。默认替换（用户明确要求"解密后直接替换
// 原始加密音频"）；把环境变量设为 0 可以保留原加密文件。
const REPLACE_SOURCE = process.env.QQM_REPLACE_SOURCE !== '0';

// 源文件对应的"真实容器格式"（.mflac→flac / .mgg→ogg / .mmp4→m4a）。
// QQ 音乐的 musicex 资源名与后缀是对应的，所以在**解密之前**就能算出
// "目标文件叫什么"，从而可以先看看目标位置是不是已经有解密好的文件了。
const SRC_EXT_TO_FORMAT = {
  '.mflac': 'flac',
  '.mgg': 'ogg',
  '.mmp4': 'm4a',
};

// 目标位置已经有文件时，能不能直接复用。
//
// 复用条件：文件存在 + 是可解析的音频 + 时长与 QQ音乐 接口给的时长对得上。
// 时长对不上就说明那不是同一首歌（或者文件坏了），这时宁可重新解一遍覆盖它，
// 也不能把别的歌留在库里、却把原加密文件删掉。
//
// 这个判断存在的意义：用户可能已经用别的工具（或者本功能之前的版本）把
// 同一首歌解密过一次了，那份文件往往还带着封面和标签——直接复用比覆盖它更好。
function canReuseTarget(targetPath, expectedDuration) {
  if (!targetPath || !fs.existsSync(targetPath)) return false;
  if (!expectedDuration) return false; // 拿不到时长就不敢复用
  try {
    const out = execFileSync('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', targetPath,
    ], { timeout: 20000 }).toString().trim();
    const duration = parseFloat(out);
    if (!isFinite(duration) || duration <= 0) return false;
    return Math.abs(duration - expectedDuration) < 3;
  } catch (e) {
    return false;
  }
}

// 尝试"直接复用已存在的解密产物"：目标位置已经有同名的普通音频、且时长与
// QQ音乐 接口一致 —— 那就说明这份文件之前已经被解过（多半还带着封面和标签），
// 不用再解一遍，直接删掉加密源文件完成替换。
//
// 这一步刻意放在**换取 ekey 之前**：authst 只有约 22 小时有效期，一旦过期，
// 换不到 ekey 就什么都做不了；但"已有产物 + 时长对得上"这个判断只需要
// 公开的元数据接口，与登录状态无关。把判断提前，authst 过期时也能把
// 加密文件替换成普通音频。
//
// 返回 { outPath, outFormat }（可复用）、{ skip: true, reason }（目标已有
// 产物但无法确认是同一首，不动它）或 null（没有产物，正常解密）。
function tryReuseExisting(row, meta) {
  if (!REPLACE_SOURCE) return null;
  const ext = SRC_EXT_TO_FORMAT[path.extname(row.abs_path).toLowerCase()];
  if (!ext) return null;
  const candidate = store.targetPathFor(row.abs_path, ext);
  if (!fs.existsSync(candidate)) return null;

  const expectedDuration = meta && meta.duration ? Number(meta.duration) : 0;
  if (!expectedDuration) {
    // 目标位置已经有文件，但拿不到时长（多半是元数据接口挂了），
    // 无法确认它就是同一首歌。这时**绝不覆盖**那份可能带封面的产物，
    // 也不删加密源 —— 保守地跳过，等下次接口正常了再来。
    return { skip: true, reason: '目标位置已有同名音频，但无法确认是否为同一首（取不到时长），已跳过以免覆盖它' };
  }
  if (!canReuseTarget(candidate, expectedDuration)) return null;
  return { outPath: candidate, outFormat: ext };
}

// 探测一个文件是不是可识别的音频（用于判断"它已经不是加密文件了"）。
//
// 返回三态而不是布尔：
//   'audio'   —— 确实有音频流
//   'no-audio'—— 能正常探测，但里面没有音频流（真的不是音频）
//   'unknown' —— 探测本身失败了（超时、ffmpeg 忙、文件正被占用……）
//
// 必须区分 'no-audio' 和 'unknown'：把"探测超时"当成"这不是音频"，
// 会把一个 30MB 的正常 FLAC 误判成不可用文件 —— 这种误判曾真实发生过。
function probeAudio(filepath) {
  try {
    const out = execFileSync('ffprobe', [
      '-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', filepath,
    ], { timeout: 60000 }).toString();
    const lines = out.split('\n').map(l => l.trim()).filter(Boolean);
    return lines.length > 0 ? 'audio' : 'no-audio';
  } catch (e) {
    // ffprobe 退出码非 0 说明它没能读出流信息（超时、文件被占用、格式不认识……），
    // 这不等于"文件里没有音频"。
    return 'unknown';
  }
}

// 决定解密产物放哪，并把文件解密出来。
//
// 优先**原地替换**：与加密源文件同目录、同文件名，只把扩展名换成真实容器格式
//   .mflac → .flac / .mgg → .ogg / .mmp4 → .m4a
// 写完就把原加密文件删掉，曲库里也改指向新文件。
//
// 源目录不可写时（比如把音乐库挂成 :ro）自动回退到缓存目录
// data/qqm/decrypted/<mid>.<ext>，此时原加密文件保留，曲库通过 play_path
// 指向缓存产物，播放一样正常。
//
// 返回 { outPath, outFormat, replaced }，replaced=true 表示做了原地替换。
function decryptToFinal(row, ekey, meta) {
  const audioLength = row.audio_len || 0;
  const canWriteInPlace = store.canWriteTarget(row.abs_path);

  if (REPLACE_SOURCE && canWriteInPlace) {
    // 说明："目标位置已有可复用产物"这条路径在 runJob 里、更早的位置就处理掉了
    // （见 tryReuseExisting）——放在这里需要先换到 ekey，authst 过期时用不上。
    const tempPath = files.tempPathFor(row.abs_path);
    try {
      const { outFormat } = files.decryptToTemp(row.abs_path, audioLength, ekey, tempPath);
      const target = store.targetPathFor(row.abs_path, outFormat);
      // 目标位置可能已经有一份带封面的产物（force 重解、或者之前解过一次）。
      // 解密产物本身不带封面，直接覆盖会把那份封面抹掉 —— 先把封面抠出来，
      // 覆盖之后再贴回去。抠出来的临时图必须保证被清掉，否则会残留在音乐库里。
      const coverPath = fs.existsSync(target) ? files.extractCover(target) : null;
      try {
        files.commitTemp(tempPath, target);
        if (coverPath) {
          if (files.attachCover(target, coverPath)) {
            log.info('QQM', `${path.basename(target)} 原有的内嵌封面已保留`);
          }
        }
      } catch (e) {
        if (coverPath) { try { fs.rmSync(coverPath, { force: true }); } catch (e2) { /* ignore */ } }
        throw e;
      }
      // 解密产物已经落盘。原加密文件的删除由调用方在**写完台账与曲库之后**
      // 统一做（见 runJob），避免"文件没了、库里却没指向任何东西"的空窗。
      return { outPath: target, outFormat, replaced: true };
    } catch (e) {
      try { fs.rmSync(tempPath, { force: true }); } catch (e2) { /* ignore */ }
      throw e;
    }
  }

  // 回退：不解密到源目录（源目录不可写，或配置为保留原加密文件），
  // 解密产物放缓存目录，原加密文件保留，曲库通过 play_path 指向缓存产物。
  store.ensureDirs();
  const tempPath = files.tempPathFor(path.join(store.DECRYPT_DIR, `${row.mid}.qqm-part`));
  try {
    const { outFormat } = files.decryptToTemp(row.abs_path, audioLength, ekey, tempPath);
    const target = store.outPathFor(row.mid, outFormat);
    files.commitTemp(tempPath, target);
    log.warn('QQM', canWriteInPlace
      ? `已按配置保留原加密文件，解密产物放在缓存目录 ${target}`
      : `源目录不可写（只读挂载？），已解密到缓存目录 ${target}，原加密文件保留`);
    return { outPath: target, outFormat, replaced: false };
  } catch (e) {
    try { fs.rmSync(tempPath, { force: true }); } catch (e2) { /* ignore */ }
    throw e;
  }
}

// 把解密完成的曲目写进 songs。
//
// filename 保持 = 加密源文件相对曲库根目录的路径（scanner 的去重与清理都靠它）。
//
// 原地替换（replacement 不为空）时情况不一样：解密产物就落在源文件旁边，
// 源文件（.mflac）已经被删掉了，所以曲库记录要改成指向新文件
// （.flac）。这里是**更新原记录**而不是插一条新的——这样歌曲 id、播放次数、
// 收藏、点歌记录都不会丢。
function upsertSong(row, meta, replacement) {
  const fallbackTitle = path.basename(row.rel_path, path.extname(row.rel_path));
  const title = (meta && meta.title) ? meta.title : fallbackTitle;
  const artist = (meta && meta.artist) ? meta.artist : '未知歌手';
  const duration = (meta && meta.duration) ? Math.round(meta.duration) : null;

  if (replacement) {
    // 情况 A：目标文件（.flac/.ogg）在曲库里**已经有记录**。
    // 典型场景：用户之前用别的工具把同一首歌解过一次，扫描器已经把它当普通
    // 媒体入库了（source='local'）。这时解密任务只是"复用"了那份产物，
    // 曲库里应该沿用那一条记录并补上 MID/时长等信息——**绝不能删掉重建**，
    // 否则 song id 变了，播放次数、收藏、点歌记录全丢。
    const targetRow = db.prepare('SELECT id FROM songs WHERE filename = ?').get(replacement.newRelPath);
    if (targetRow) {
      db.prepare(`
        UPDATE songs SET title=@title, artist=@artist, filepath=@filepath,
          play_path=NULL, source='qqm', source_mid=@mid, duration=@duration, audio_tracks=1
        WHERE id=@id
      `).run({
        title, artist, duration,
        filepath: replacement.newAbsPath,
        mid: row.mid,
        id: targetRow.id,
      });
      // 加密源文件那条记录（如果曾经入库过）已经没意义了，去掉以免同一首歌
      // 在曲库里出现两条。
      db.prepare('DELETE FROM songs WHERE filename = ? AND id <> ?')
        .run(replacement.oldRelPath, targetRow.id);
      return;
    }

    // 情况 B：曲库里没有目标记录，但有加密源文件那条记录 → 直接改名过去，
    // 同样保住 song id / 播放次数 / 收藏。
    const updated = db.prepare(`
      UPDATE songs SET title=@title, artist=@artist, filename=@filename, filepath=@filepath,
        play_path=NULL, source='qqm', source_mid=@mid, duration=@duration, audio_tracks=1
      WHERE filename=@oldFilename
    `).run({
      title, artist, duration,
      filename: replacement.newRelPath,
      filepath: replacement.newAbsPath,
      mid: row.mid,
      oldFilename: replacement.oldRelPath,
    });
    if (updated.changes > 0) return;
  }

  // 兜底 INSERT。原地替换时曲库里既没有目标记录、也没有源记录（例如扫描
  // 还没跑到这个目录），这里新建一条——文件名要用**替换后的**路径，
  // 不能用 row.rel_path（那还是加密源的路径）。
  const insertRelPath = replacement ? replacement.newRelPath : row.rel_path;
  const insertAbsPath = replacement ? replacement.newAbsPath : row.abs_path;
  db.prepare(`
    INSERT INTO songs (title, artist, filename, filepath, audio_tracks, duration, source, source_mid, play_path)
    VALUES (@title, @artist, @filename, @filepath, 1, @duration, 'qqm', @mid, @play_path)
    ON CONFLICT(filename) DO UPDATE SET
      title = @title, artist = @artist, filepath = @filepath,
      duration = @duration, source = 'qqm', source_mid = @mid,
      play_path = @play_path, audio_tracks = 1
  `).run({
    title,
    artist,
    filename: insertRelPath,
    filepath: insertAbsPath,
    duration,
    mid: row.mid,
    // 原地替换后，解密产物就是 songs.filepath 本身，不需要再指一份 play_path；
    // 只有"解密到缓存目录"的回退模式才需要 play_path。
    play_path: replacement ? null : row.out_path,
  });
}

// 取得一把 ekey：先查手工粘贴的，再考虑用 authst 去换。
async function resolveEkeys(rows) {
  const results = new Map(); // rel_path -> { ekey, source, error }
  const needRemote = [];

  for (const row of rows) {
    if (!row.mid || !row.res_filename) {
      results.set(row.rel_path, { ekey: null, source: null, error: '文件缺少 MID 或资源文件名，无法定位 ekey' });
      continue;
    }
    const pasted = credentials.findEkey(row.mid, row.res_filename);
    if (pasted) {
      results.set(row.rel_path, { ekey: pasted, source: 'pasted', error: null });
    } else {
      needRemote.push(row);
    }
  }

  // 换 ekey 之前先确保凭据是新鲜的：authst 过期时，Windows 上会自动去本机
  // QQ音乐 客户端进程里捞一份新的（客户端自己会续期），不用人工干预。
  if (needRemote.length) {
    const fresh = await credentials.ensureFreshCredentials();
    if (fresh.refreshed) {
      log.info('QQM', '登录凭据已过期，已从本机 QQ音乐 客户端自动刷新');
    }
  }

  if (needRemote.length && credentials.hasUsableCredentials()) {
    const cred = credentials.getCredentials();
    const fetched = await ekeyApi.fetchEkeys(
      needRemote.map(r => ({ mid: r.mid, resFilename: r.res_filename })),
      cred,
      cred.platform
    );
    // fetchEkeys 的返回顺序与请求顺序一致，逐个对齐回台账行。
    fetched.forEach((item, i) => {
      const row = needRemote[i];
      if (!row) return;
      results.set(row.rel_path, {
        ekey: item.ok ? item.ekey : null,
        source: item.ok ? 'authst' : null,
        error: item.ok ? null : item.error,
      });
    });
  } else if (needRemote.length) {
    for (const row of needRemote) {
      results.set(row.rel_path, {
        ekey: null,
        source: null,
        error: '缺少 ekey：请确认 QQ音乐 客户端正在运行且已登录（服务端会自动提取登录态换取 ekey）',
      });
    }
  }

  return results;
}

// ────────────────────────────────────────────────────────────────
// 任务
// ────────────────────────────────────────────────────────────────

function createJob(total) {
  const job = {
    id: ++jobSeq,
    state: 'queued',
    total,
    done: 0,
    failed: 0,
    current: null,
    errors: [],
    startedAt: Date.now(),
    finishedAt: null,
  };
  jobs.set(job.id, job);
  // 只保留最近 20 个任务，避免内存无限增长
  if (jobs.size > 20) {
    const oldest = [...jobs.keys()].sort((a, b) => a - b)[0];
    jobs.delete(oldest);
  }
  return job;
}

function getJob(id) {
  return jobs.get(Number(id)) || null;
}

function lastJob() {
  if (!jobs.size) return null;
  const id = Math.max(...jobs.keys());
  return jobs.get(id);
}

// 选一批待解密的台账行。
function selectTargets(ids) {
  if (Array.isArray(ids) && ids.length) {
    const clean = ids.map(Number).filter(n => Number.isInteger(n) && n > 0);
    if (!clean.length) return [];
    const placeholders = clean.map(() => '?').join(',');
    return db.prepare(`SELECT * FROM qqm_files WHERE id IN (${placeholders})`).all(...clean);
  }
  return db.prepare(
    "SELECT * FROM qqm_files WHERE status IN ('pending', 'no_ekey', 'failed') ORDER BY id"
  ).all();
}

// 后台执行解密任务。
async function runJob(job, rows) {
  job.state = 'running';
  const usable = rows.filter(r => r.mid && r.res_filename);
  // 只有**仍然是加密格式**的文件才需要换 ekey；已经解密过的（原地替换后
  // 台账指向的是普通文件）不用白跑一趟接口。
  const stillEncrypted = usable.filter(r => {
    try { return footer.isMusicEx(r.abs_path); } catch (e) { return false; }
  });

  // 元数据批量查一次就够：按 mid 去重后分批请求。
  // 这个接口是公开的，不需要登录态 —— 所以先查它，后面的"复用已有产物"
  // 判定才能在 authst 过期时也能用。
  const mids = Array.from(new Set(usable.map(r => r.mid).filter(Boolean)));
  let metaMap = new Map();
  try {
    metaMap = await metadataApi.fetchSongMeta(mids);
  } catch (e) {
    log.warn('QQM', `查询歌曲信息失败，本次全部回退用源文件名: ${e.message}`);
  }

  // 复用判定：目标位置已经有解密好的普通音频、且时长与接口一致 —— 直接复用，
  // 连 ekey 都不用换。这条路必须在换 ekey 之前走，否则 authst 一过期，
  // 这类文件就只能一直卡在 pending。
  //
  // 注意：force（强制重解）时不走复用 —— 复用是"沿用已有产物"，
  // 强制重解的语义恰恰是"重新解一遍覆盖掉"。
  const reuseMap = new Map();
  if (!job.force) {
    for (const row of stillEncrypted) {
      const reuse = tryReuseExisting(row, metaMap.get(row.mid));
      if (reuse) reuseMap.set(row.rel_path, reuse);
    }
    if (reuseMap.size) {
      log.info('QQM', `${reuseMap.size} 个文件的解密产物已存在且时长一致，直接复用（无需换 ekey）`);
    }
  }

  const results = await resolveEkeys(stillEncrypted.filter(r => !reuseMap.has(r.rel_path)));

  for (const row of rows) {
    job.current = row.rel_path;
    const res = results.get(row.rel_path);
    try {
      // 台账里的行可能已经指向一个**解密后的普通文件**了（比如上一轮已经
      // 原地替换过、或用户自己换过文件）。这种行不该再去解密，先确认一下。
      if (!footer.isMusicEx(row.abs_path)) {
        const probe = probeAudio(row.abs_path);
        if (probe === 'audio') {
          db.prepare(`UPDATE qqm_files SET status='decrypted', error=NULL, out_path=?, out_format=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`)
            .run(row.abs_path, path.extname(row.abs_path).replace('.', '').toLowerCase(), row.id);
          const fresh = db.prepare('SELECT * FROM qqm_files WHERE id=?').get(row.id);
          upsertSong(fresh, metaMap.get(row.mid), null);
          job.done++;
          log.info('QQM', `${row.rel_path} 已经是普通音频文件，无需解密`);
          continue;
        }
        if (probe === 'unknown') {
          // 探测本身失败了（超时/文件被占用），不能就此断定它不是音频。
          // 保持 pending，下次重试 —— 误判成 unsupported 会让这首歌永远
          // 既不入库、也不再被解密任务捡起来。
          const reason = '无法探测该文件是否为音频（ffprobe 超时或读取失败），稍后重试';
          db.prepare("UPDATE qqm_files SET status='pending', error=?, updated_at=CURRENT_TIMESTAMP WHERE id=?")
            .run(reason, row.id);
          job.failed++;
          job.errors.push({ id: row.id, file: row.rel_path, error: reason });
          continue;
        }
        db.prepare("UPDATE qqm_files SET status='unsupported', error=?, updated_at=CURRENT_TIMESTAMP WHERE id=?")
          .run('文件已不是加密格式，且不是可识别的音频', row.id);
        job.failed++;
        job.errors.push({ id: row.id, file: row.rel_path, error: '文件已不是加密格式，且不是可识别的音频' });
        continue;
      }

      // 复用已有产物：不需要 ekey，直接把加密源换成那份已解好的普通音频。
      const reuse = reuseMap.get(row.rel_path);
      if (reuse && reuse.skip) {
        // 目标已有同名音频但无法确认是同一首 → 什么都不动。
        db.prepare("UPDATE qqm_files SET status='pending', error=?, updated_at=CURRENT_TIMESTAMP WHERE id=?")
          .run(reuse.reason, row.id);
        job.failed++;
        job.errors.push({ id: row.id, file: row.rel_path, error: reuse.reason });
        log.warn('QQM', `${row.rel_path}: ${reuse.reason}`);
        continue;
      }
      if (reuse) {
        const oldRelPath = row.rel_path;
        const oldAbsPath = row.abs_path;
        const newRelPath = path.relative(MV_DIR, reuse.outPath);
        // 先写台账与曲库，再删加密源文件。
        // 顺序很重要：万一写库失败，加密源还在，数据不会丢；
        // 反过来先删文件再写库，一旦写库抛错就变成"源没了、库里也没指向它"。
        db.prepare('DELETE FROM qqm_files WHERE rel_path = ? AND id <> ?').run(newRelPath, row.id);
        db.prepare(`
          UPDATE qqm_files SET status='decrypted', error=NULL, ekey_source=NULL,
            abs_path=?, rel_path=?, out_path=?, out_format=?, updated_at=CURRENT_TIMESTAMP WHERE id=?
        `).run(reuse.outPath, newRelPath, reuse.outPath, reuse.outFormat, row.id);
        const fresh = db.prepare('SELECT * FROM qqm_files WHERE id=?').get(row.id);
        upsertSong(fresh, metaMap.get(row.mid), {
          oldRelPath, oldAbsPath, newRelPath, newAbsPath: reuse.outPath,
        });
        // 库里的记录已经指向那份普通音频了，这时删掉加密源才是安全的。
        try {
          fs.unlinkSync(oldAbsPath);
        } catch (e) {
          log.warn('QQM', `已复用 ${path.basename(reuse.outPath)}，但原加密文件删除失败（${e.message}），文件仍保留`);
        }
        job.done++;
        log.info('QQM', `${oldRelPath} 的解密产物已存在且时长一致，直接复用 ${path.basename(reuse.outPath)}`);
        continue;
      }

      if (!res || !res.ekey) {
        const error = (res && res.error) || '未能获取 ekey';
        // 之前已经解出来过、产物还在的话，不要把状态降级成 no_ekey——
        // 曲库里那首歌仍然能正常播放，只是这次没重新解而已。
        const stillDecrypted = row.out_path && fs.existsSync(row.out_path);
        db.prepare(`UPDATE qqm_files SET status=?, error=?, ekey_source=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?`)
          .run(stillDecrypted ? 'decrypted' : 'no_ekey', error, row.id);
        if (stillDecrypted) job.done++;
        else job.failed++;
        job.errors.push({ id: row.id, file: row.rel_path, error });
        continue;
      }

      // deriveKey 失败说明拿到的 ekey 根本不是合法的密钥串
      try {
        qmc2.deriveKey(res.ekey);
      } catch (e) {
        db.prepare("UPDATE qqm_files SET status='failed', error=?, ekey_source=?, updated_at=CURRENT_TIMESTAMP WHERE id=?")
          .run(`ekey 解析失败: ${e.message}`, res.source, row.id);
        job.failed++;
        job.errors.push({ id: row.id, file: row.rel_path, error: `ekey 解析失败: ${e.message}` });
        continue;
      }

      const oldRelPath = row.rel_path;
      const oldAbsPath = row.abs_path;
      const meta = metaMap.get(row.mid);
      const { outPath, outFormat, replaced } = decryptToFinal(row, res.ekey, meta);

      // 原地替换后，解密产物就落在源文件旁边：台账与曲库的路径都要跟着换。
      const newAbsPath = replaced ? outPath : oldAbsPath;
      const newRelPath = replaced ? path.relative(MV_DIR, newAbsPath) : oldRelPath;

      // 新路径可能已被别的台账行占用（rel_path 是唯一键），先清掉再更新。
      db.prepare('DELETE FROM qqm_files WHERE rel_path = ? AND id <> ?').run(newRelPath, row.id);
      db.prepare(`
        UPDATE qqm_files SET status='decrypted', error=NULL, ekey_source=?,
          abs_path=?, rel_path=?, out_path=?, out_format=?, updated_at=CURRENT_TIMESTAMP WHERE id=?
      `).run(res.source, newAbsPath, newRelPath, outPath, outFormat, row.id);

      const fresh = db.prepare('SELECT * FROM qqm_files WHERE id=?').get(row.id);
      upsertSong(fresh, metaMap.get(row.mid), replaced ? {
        oldRelPath, oldAbsPath, newRelPath, newAbsPath,
      } : null);
      // 台账与曲库都已经指向解密产物了，这时删掉原加密文件才是安全的。
      // 放在写库之后：万一前面任何一步抛错，加密源都还在，不会丢数据。
      if (replaced) {
        try {
          fs.unlinkSync(oldAbsPath);
        } catch (e) {
          log.warn('QQM', `已解密到 ${path.basename(outPath)}，但原加密文件删除失败（${e.message}），文件仍保留`);
        }
      }
      job.done++;
      log.info('QQM', `解密成功: ${oldRelPath} → ${path.basename(outPath)} (${outFormat}, ekey 来源: ${res.source}${replaced ? ', 已原地替换并删除原加密文件' : ''})`);
    } catch (e) {
      db.prepare("UPDATE qqm_files SET status='failed', error=?, ekey_source=?, updated_at=CURRENT_TIMESTAMP WHERE id=?")
        .run(e.message, res ? res.source : null, row.id);
      job.failed++;
      job.errors.push({ id: row.id, file: row.rel_path, error: e.message });
      log.error('QQM', `解密失败: ${row.rel_path}: ${e.message}`);
    }
  }

  job.current = null;
  job.state = 'done';
  job.finishedAt = Date.now();
  log.info('QQM', `解密任务 #${job.id} 结束：成功 ${job.done} 首，失败 ${job.failed} 首`);
}

// 发起一次批量解密（后台异步，立刻返回 jobId）。
function startDecryptJob({ ids, force = false } = {}) {
  store.ensureDirs();
  let rows = selectTargets(ids);
  if (force) {
    // 强制重解：把已解密的也拉进来（旧产物会被覆盖）
    const all = ids && ids.length
      ? rows
      : db.prepare('SELECT * FROM qqm_files ORDER BY id').all();
    rows = all;
  } else {
    rows = rows.filter(r => {
      if (r.status === 'decrypted' && r.out_path && fs.existsSync(r.out_path)) return false;
      return true;
    });
  }
  if (!rows.length) {
    const job = createJob(0);
    job.state = 'done';
    job.finishedAt = Date.now();
    return job;
  }

  const job = createJob(rows.length);
  // 强制重解时不能走"复用已有产物"那条路（复用是沿用旧产物，
  // 与"重新解一遍覆盖掉"的语义相反）。
  job.force = !!force;
  // 后台跑，不阻塞 HTTP 响应
  setImmediate(() => {
    runJob(job, rows).catch(e => {
      job.state = 'failed';
      job.errors.push({ error: e.message });
      log.error('QQM', `解密任务 #${job.id} 异常终止: ${e.message}`);
    });
  });
  return job;
}

// 扫描曲库目录里所有加密文件并登记到台账。
// 与 scanner.js 的全量扫描分开：这里只找加密格式，代价小，后台点一次
// 就能把台账补齐，不必等整库扫描。
function scanEncryptedFiles(mvDir) {
  const found = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      let isDir = entry.isDirectory();
      try {
        if (!isDir && !fs.existsSync(full)) continue;
        isDir = isDir || fs.statSync(full).isDirectory();
      } catch (e) {
        continue;
      }
      if (isDir) {
        walk(full);
      } else if (isEncryptedName(entry.name)) {
        found.push(full);
      }
    }
  };
  walk(mvDir);

  let registered = 0;
  let updated = 0;
  let unsupported = 0;
  for (const abs of found) {
    const rel = path.relative(mvDir, abs);
    const before = db.prepare('SELECT id FROM qqm_files WHERE rel_path = ?').get(rel);
    const { row } = registerEncryptedFile(abs, rel);
    if (!row) continue;
    if (row.status === 'unsupported') unsupported++;
    else if (before) updated++;
    else registered++;
  }
  return { found: found.length, registered, updated, unsupported };
}

// 清理台账里源文件已经不存在的记录（用户把加密文件删了/移走了）。
// 返回清理条数。
function pruneMissingFiles() {
  const rows = db.prepare('SELECT id, abs_path FROM qqm_files').all();
  let removed = 0;
  for (const row of rows) {
    if (!fs.existsSync(row.abs_path)) {
      db.prepare('DELETE FROM qqm_files WHERE id = ?').run(row.id);
      removed++;
    }
  }
  return { removed };
}

// ────────────────────────────────────────────────────────────────
// 清理"本地解不开"的加密文件
// ────────────────────────────────────────────────────────────────
//
// 什么算"解不开"？严格三条件同时成立才算：
//   1. 台账状态是 failed（换到 ekey 了但解不开）或 unsupported；
//   2. 文件本身**仍然是 musicex 加密格式**（footer magic 还在）；
//   3. 目标位置**没有**对应的已解密普通音频。
//
// 条件 2 和 3 缺一不可：
//   - 台账里有一些历史行指向的是**已经解密好的普通音频**（原地替换后
//     rel_path 改成了 .flac）。那些文件是能播的，删了就是删了好歌。
//   - 加密文件如果已经有对应的 .flac 产物，它并不是"解不开"，只是
//     还没做替换 —— 那是批量解密该做的事，不该在这里删掉源文件。
//
// 删除后如果**歌手目录**变空了，把那个目录一并删掉；再往上如果父目录
// 也空了，也一并清掉（一直清到曲库根目录为止，但不会删曲库根本身）。
//
// 返回 { files: [...], removedDirs: [...], skipped: [...] }
function cleanupUndecryptable({ dryRun = false } = {}) {
  const rows = db.prepare(
    "SELECT * FROM qqm_files WHERE status IN ('failed', 'unsupported')"
  ).all();

  const removed = [];
  const skipped = [];
  const removedDirs = [];

  for (const row of rows) {
    const abs = row.abs_path;
    if (!fs.existsSync(abs)) {
      skipped.push({ rel: row.rel_path, reason: '文件已不存在' });
      continue;
    }
    // 条件 2：必须是真正的加密文件
    let isMusicEx = false;
    try { isMusicEx = footer.isMusicEx(abs); } catch (e) { isMusicEx = false; }
    if (!isMusicEx) {
      skipped.push({ rel: row.rel_path, reason: '已不是加密格式（可能是已解密的普通音频，不删）' });
      continue;
    }
    // 条件 3：不能已经有对应的已解密产物
    const ext = SRC_EXT_TO_FORMAT[path.extname(abs).toLowerCase()];
    const product = ext ? store.targetPathFor(abs, ext) : null;
    if (product && fs.existsSync(product)) {
      skipped.push({ rel: row.rel_path, reason: '已有对应的已解密音频，可走替换流程，不删' });
      continue;
    }

    if (!dryRun) {
      // 先删曲库里的残留记录（连带 queue / history / favorites 的悬空引用），
      // 再删文件 —— 顺序反了会在删文件后留下指向空路径的记录。
      const song = db.prepare('SELECT id FROM songs WHERE filename = ?').get(row.rel_path);
      if (song) {
        db.prepare('DELETE FROM queue WHERE song_id = ?').run(song.id);
        db.prepare('DELETE FROM history WHERE song_id = ?').run(song.id);
        db.prepare('DELETE FROM favorites WHERE song_id = ?').run(song.id);
        db.prepare('DELETE FROM songs WHERE id = ?').run(song.id);
      }
      try {
        fs.unlinkSync(abs);
      } catch (e) {
        skipped.push({ rel: row.rel_path, reason: '删除文件失败: ' + e.message });
        continue;
      }
      db.prepare('DELETE FROM qqm_files WHERE id = ?').run(row.id);
    }

    removed.push({ rel: row.rel_path, abs, size: row.size, error: row.error });

    // 歌手目录空了就删（并向上清理空父目录）
    if (!dryRun) {
      let dir = path.dirname(abs);
      while (dir && dir !== MV_DIR && dir.startsWith(MV_DIR)) {
        let entries;
        try { entries = fs.readdirSync(dir); } catch (e) { break; }
        if (entries.length) break;
        try {
          fs.rmdirSync(dir);
          removedDirs.push(path.relative(MV_DIR, dir));
          log.info('QQM', `歌手目录已空，一并删除: ${path.relative(MV_DIR, dir)}`);
        } catch (e) {
          break;
        }
        dir = path.dirname(dir);
      }
    }
  }

  if (removed.length && !dryRun) {
    log.info('QQM', `清理了 ${removed.length} 个无法解密的加密文件` +
      (removedDirs.length ? `，并删除 ${removedDirs.length} 个空目录` : ''));
  }
  return { removed, removedDirs, skipped };
}

// ────────────────────────────────────────────────────────────────
// 查询
// ────────────────────────────────────────────────────────────────

function listFiles({ status, search, page = 1, size = 50 } = {}) {
  const where = [];
  const params = [];
  if (status && status !== 'all') {
    where.push('status = ?');
    params.push(status);
  }
  if (search) {
    where.push('(rel_path LIKE ? OR mid LIKE ? OR res_filename LIKE ?)');
    const like = `%${search}%`;
    params.push(like, like, like);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) c FROM qqm_files ${clause}`).get(...params).c;
  const limit = Math.max(1, Math.min(Number(size) || 50, 500));
  const offset = (Math.max(1, Number(page) || 1) - 1) * limit;
  const items = db.prepare(
    `SELECT id, rel_path, size, mid, res_filename, src_format, status, ekey_source,
            out_path, out_format, error, updated_at
     FROM qqm_files ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`
  ).all(...params, limit, offset);
  return { total, items };
}

function getCounts() {
  const rows = db.prepare('SELECT status, COUNT(*) c FROM qqm_files GROUP BY status').all();
  const counts = { pending: 0, decrypted: 0, failed: 0, no_ekey: 0, unsupported: 0, decrypting: 0 };
  for (const r of rows) counts[r.status] = r.c;
  return counts;
}

function getStatus() {
  const cred = credentials.getCredentials();
  const counts = getCounts();
  const encryptedInLibrary = db.prepare('SELECT COUNT(*) c FROM qqm_files').get().c;
  const decryptedInLibrary = db.prepare("SELECT COUNT(*) c FROM songs WHERE source = 'qqm'").get().c;
  const job = lastJob();
  return {
    credentials: {
      hasUin: !!cred.uin,
      // QQ 号本身不是机密（后台页面本来就要显示它），回显出来方便确认
      // 自动提取抓到的是哪个账号。
      uin: cred.uin,
      hasAuthst: !!cred.authst,
      platform: cred.platform,
      savedAt: cred.savedAt,
      ageHours: cred.ageHours,
      expired: cred.expired,
      persistEkey: cred.persistEkey,
      usable: !!(cred.authst && cred.uin),
      // 自动提取状态（不含任何令牌内容）
      auto: cred.auto,
    },
    pastedEkeyCount: db.prepare('SELECT COUNT(*) c FROM qqm_ekeys').get().c,
    counts,
    encryptedInLibrary,
    decryptedInLibrary,
    lastJob: job ? {
      id: job.id, state: job.state, total: job.total, done: job.done,
      failed: job.failed, current: job.current, errors: job.errors,
    } : null,
  };
}

// 把已入库 QQ 音乐曲目的歌名回补成接口返回的完整 title。
// 只改 songs.title，不碰歌词/MV/伴奏缓存，也不改歌曲 id。
async function refreshQqmSongTitles() {
  const rows = db.prepare(`
    SELECT id, title, source_mid
    FROM songs
    WHERE source = 'qqm' AND source_mid IS NOT NULL AND source_mid != ''
  `).all();
  if (!rows.length) return { total: 0, updated: 0 };

  const metaMap = await metadataApi.fetchSongMeta(rows.map(r => r.source_mid));
  const upd = db.prepare('UPDATE songs SET title = ? WHERE id = ?');
  let updated = 0;
  const apply = db.transaction(() => {
    for (const row of rows) {
      const meta = metaMap.get(row.source_mid);
      if (!meta || !metadataApi.shouldRefreshStoredTitle(row.title, meta)) continue;
      upd.run(meta.title, row.id);
      updated += 1;
    }
  });
  apply();
  return { total: rows.length, updated };
}

// 已解密入库的 QQ 音乐曲目列表。
function listDecryptedSongs() {
  const items = db.prepare(`
    SELECT id, title, artist, filename, duration, source_mid, play_path, audio_tracks
    FROM songs WHERE source = 'qqm' ORDER BY id DESC
  `).all();
  return { total: items.length, items };
}

// 清理孤儿解密产物：曲库里已经没有对应 MID 的产物文件。
function cleanupOrphanOutputs() {
  const mids = db.prepare("SELECT source_mid FROM songs WHERE source='qqm' AND source_mid IS NOT NULL").all()
    .map(r => r.source_mid);
  const removed = store.pruneOrphanOutputs(mids);
  return { removed };
}

module.exports = {
  ENCRYPTED_EXT,
  isEncryptedName,
  registerEncryptedFile,
  getDecryptedInfo,
  scanEncryptedFiles,
  decryptFile: files.decryptFileTo,
  upsertSong,
  startDecryptJob,
  getJob,
  lastJob,
  listFiles,
  getCounts,
  getStatus,
  listDecryptedSongs,
  refreshQqmSongTitles,
  cleanupOrphanOutputs,
  cleanupUndecryptable,
  pruneMissingFiles,
};
