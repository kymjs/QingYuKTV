const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const db = require('./db');
const { removeHLS } = require('./hlsgen');
const qqm = require('./qqm/decryptor');

const { MV_DIR } = require('./paths');
// 新增对 .mpg (MPEG-1/2 Program Stream) 格式的支持：曲库扫描环节只需要把
// 后缀加入白名单即可正常入库；实际播放走 hlsgen.js 的转码流程，非 h264
// 编码（.mpg 源文件常见的 mpeg1video/mpeg2video）会被 SAFE_VIDEO_CODECS
// 判定为不可直拷贝，自动走 VAAPI/libx264 转码分支，不需要针对该格式
// 额外改动转码逻辑。
const VIDEO_EXT = ['.mp4', '.mkv', '.avi', '.flv', '.mov', '.webm', '.mpg'];
// 本地音乐库以纯音频文件为主。只收录 ffmpeg 能直接解码的常见格式。
const AUDIO_EXT = ['.mp3', '.flac', '.ogg', '.wav', '.m4a', '.aac', '.wma', '.opus'];
// QQ 音乐加密音频（musicex V1）：.mgg/.mflac/.mmp4。这些文件 ffmpeg 解不了，
// 必须先解密成普通音频才能播放。扫描时把它们登记进解密台账（qqm_files），
// 已经解密过的按普通音频入库（播放走 play_path），还没解密的先不入库，
// 等解密任务完成后再由 decryptor 写进曲库。
const ENCRYPTED_EXT = ['.mgg', '.mflac', '.mmp4'];
const MEDIA_EXT = VIDEO_EXT.concat(AUDIO_EXT, ENCRYPTED_EXT);

// Bug修复：原唱/伴唱切换失效的根源——浏览器的 HTMLMediaElement.audioTracks
// 在本应用运行的浏览器内核里没有真正实现（对本地文件播放，长度恒为0），前端
// 永远无法知道一个 MV 到底有几条音轨，只能靠猜（猜错就把双音轨文件当单音轨/
// 声道型处理）。真正可靠的办法是在扫描曲库时用 ffprobe 直接读取音轨数量存入
// 数据库，播放时把这个数字告诉前端，播放器不用再猜。
function probeAudioTracks(filepath) {
  try {
    const out = execFileSync('ffprobe', [
      '-v', 'error',
      '-select_streams', 'a',
      '-show_entries', 'stream=index',
      '-of', 'csv=p=0',
      filepath
    ], { timeout: 15000 }).toString();
    const count = out.split('\n').map(l => l.trim()).filter(Boolean).length;
    return count > 0 ? count : 1;
  } catch (e) {
    console.error('ffprobe 音轨检测失败(' + path.basename(filepath) + '):', e.message);
    return 1; // 探测失败时按单音轨处理，不影响正常播放，只是不启用切换
  }
}

// Bug2修复：排除"已缺失的文件"。
// 原实现只根据 readdir 返回的目录项类型（entry.isDirectory()/文件名后缀）来判断是否入库，
// 完全没有校验文件是否真的可读/真的存在。这在网络曲库（NAS/软链接）场景下会漏判两类
// "已缺失"的情况：
//   1) 断开的软链接：readdirSync 只看链接本身的类型，不会跟随链接去检查目标是否存在，
//      一个指向已删除源文件的死链接会被当成正常视频文件收录进曲库，点唱时才发现播放不了。
//   2) 子目录在遍历过程中变得不可访问（网络共享抖动/权限变化）：原来的 readdirSync 会直接
//      抛异常，导致整个 scanLibrary() 中途崩溃退出，后面"清理已不存在文件记录"的逻辑根本
//      没机会执行，已经真正丢失的文件反而没有被清理掉。
// 修复：用 fs.existsSync(full) 顺着链接校验目标真实存在性来过滤死链接；用 try/catch 包裹
// 每一层目录的读取，单个坏目录只跳过不中断整体扫描。
function listFilesRecursive(dir) {
  let results = [];
  if (!fs.existsSync(dir)) return results;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    console.error('曲库目录读取失败，已跳过(' + dir + '):', e.message);
    return results;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    // fs.existsSync 会跟随符号链接检查目标是否真实存在；断链/目标已删除的文件在此被排除
    if (!fs.existsSync(full)) continue;
    let isDir;
    try {
      isDir = entry.isDirectory() || fs.statSync(full).isDirectory();
    } catch (e) {
      continue; // 探测失败（如挂载点抖动导致stat失败），视为不可用文件，跳过
    }
    if (isDir) {
      results = results.concat(listFilesRecursive(full));
    } else if (MEDIA_EXT.includes(path.extname(entry.name).toLowerCase())) {
      results.push(full);
    }
  }
  return results;
}

// 文件名解析规则: "歌手 - 歌名.mp4" 或 "歌名.mp4"
function parseFilename(filename) {
  const base = path.basename(filename, path.extname(filename));
  const sepList = [' - ', '-', '_'];
  for (const sep of sepList) {
    if (base.includes(sep)) {
      const idx = base.indexOf(sep);
      const artist = base.slice(0, idx).trim();
      const title = base.slice(idx + sep.length).trim();
      if (artist && title) return { artist, title };
    }
  }
  return { artist: '未知歌手', title: base };
}

// 判断一个文件里到底有没有音频流。
// 用于处理"扩展名是 .mgg 但内容其实是未加密的普通音频"这种情况
// （QQ 音乐直接下载的 .ogg 有时会被改名成 .mgg），这种情况应当按普通
// 媒体正常入库，而不是当成加密文件卡住。
function probeHasAudioStream(filepath) {
  try {
    const out = execFileSync('ffprobe', [
      '-v', 'error',
      '-select_streams', 'a',
      '-show_entries', 'stream=codec_type',
      '-of', 'csv=p=0',
      filepath
    ], { timeout: 60000 }).toString();
    return out.split('\n').map(l => l.trim()).filter(Boolean).length > 0;
  } catch (e) {
    return false;
  }
}

// 加密文件（.mgg/.mflac/.mmp4）的扫描处理。
// 返回本次新增入库的曲目数（0 表示没新增）。
//
// 三种情况：
//   1. 已经是 musicex 加密文件 → 登记到 qqm_files 台账，等待解密；
//   2. 已经解密过（台账里 status='decrypted' 且产物还在）→ 用解密产物入库，
//      播放时走 play_path；
//   3. 不是 musicex（未加密的普通音频，只是扩展名像加密格式）→ 按普通媒体入库。
async function handleEncryptedFile(absPath, rel, insert, existingSet) {
  const { row, error } = qqm.registerEncryptedFile(absPath, rel);
  if (!row) return 0;

  if (row.status === 'decrypted' && row.out_path && fs.existsSync(row.out_path)) {
    if (existingSet.has(rel)) return 0;
    // 歌名用**源文件名**（通常是"歌手 - 歌名"），而不是解密产物文件名
    // （那是 MID，用户看不懂）。真正的曲名/歌手由解密任务按 MID 查 QQ音乐
    // 接口补全，这里只是"曲库记录被误删后重新扫回来"的兜底。
    const { artist, title } = parseFilename(absPath);
    const r = insert.run({
      title, artist, filename: rel, filepath: absPath,
      audio_tracks: probeAudioTracks(row.out_path),
      source: 'qqm', source_mid: row.mid, play_path: row.out_path,
    });
    return r.changes > 0 ? 1 : 0;
  }

  if (row.status === 'unsupported') {
    if (probeHasAudioStream(absPath)) {
      if (existingSet.has(rel)) return 0;
      const { artist, title } = parseFilename(absPath);
      const r = insert.run({
        title, artist, filename: rel, filepath: absPath,
        audio_tracks: probeAudioTracks(absPath),
        source: 'local', source_mid: null, play_path: null,
      });
      return r.changes > 0 ? 1 : 0;
    }
    console.error('曲库扫描-无法识别的加密格式文件(' + rel + '):', error);
  }
  return 0;
}

// 让出一次事件循环。ffprobe 探测本身用的是同步的 execFileSync，扫描期间没法
// 避免这一小段阻塞，但只要在处理完每一个文件后都让一次事件循环，HTTP/WS
// 请求就能在文件与文件之间的间隙被正常处理，不会排队等到整轮扫描结束——这也
// 是让新入库的曲目能立刻通过 /api/songs 查到、主界面列表随扫描进度逐步变长
// （而不是等全部扫描完才一次性出现）的关键。
function yieldToEventLoop() {
  return new Promise(resolve => setImmediate(resolve));
}

async function scanLibrary() {
  // Bug2修复（关键安全防护）：MV_DIR 根目录如果暂时挂载失败/不可访问，listFilesRecursive
  // 会静默返回空数组，若不加防护，后面"清理已不存在文件记录"的逻辑会把当前数据库里
  // 全部曲目都当成"已缺失"一次性删光，属于灾难性误删。这里明确区分"目录不存在/不可访问"
  // 和"目录存在但确实没有文件"两种情况，前者直接中止扫描，不触发清理。
  if (!fs.existsSync(MV_DIR)) {
    console.error('曲库目录不可访问，已跳过本次扫描以避免误删曲库:', MV_DIR);
    return { total: 0, added: 0, removed: 0, error: 'MV_DIR_UNAVAILABLE' };
  }
  const files = listFilesRecursive(MV_DIR);
  // 曲库目录在、但一个媒体文件都没扫到时，不能按“全部缺失”清空数据库。
  // 本机曲库如果还没接上（例如 mv/music 联接失败），一次扫描就会把歌单删光。
  if (files.length === 0) {
    const existingCount = db.prepare('SELECT COUNT(*) c FROM songs').get().c;
    if (existingCount > 0) {
      console.error('曲库目录可访问，但没有扫到任何媒体文件，已跳过清理以免误删曲库:', MV_DIR);
      return { total: 0, added: 0, removed: 0, error: 'MV_DIR_EMPTY' };
    }
  }
  const insert = db.prepare(`
    INSERT INTO songs (title, artist, filename, filepath, audio_tracks, source, source_mid, play_path)
    VALUES (@title, @artist, @filename, @filepath, @audio_tracks, @source, @source_mid, @play_path)
    ON CONFLICT(filename) DO NOTHING
  `);
  const existing = db.prepare('SELECT filename FROM songs').all().map(r => r.filename);
  const existingSet = new Set(existing);

  // 渐进式扫描：原来是先把所有新文件（含耗时的 ffprobe 音轨探测）都收集进一个
  // 数组，最后开一个大事务一次性批量 INSERT——这意味着不管曲库有多少首歌，都
  // 要等"最后一首"探测完，数据库里才会一次性冒出所有新歌，/api/songs 在这之
  // 前一直只能看到上一次扫描的结果。曲库越大（尤其首次安装、一次性批量导入
  // 几百上千首）主界面/点歌页面看起来就越像长时间"没有歌"，要等全部扫描完才
  // 突然出现完整列表。
  // 现在改成逐个文件探测、探测完立即单独 INSERT 并让出一次事件循环：前面已经
  // 扫完的歌马上就能被 /api/songs 查到，主界面列表随扫描推进逐步变长，不需要
  // 等后面的文件也扫完。单条记录探测/入库失败只记日志跳过，不影响其余文件
  // 继续扫描（沿用原来的"单条失败不影响整体"原则）。
  let added = 0;
  for (const f of files) {
    const rel = path.relative(MV_DIR, f);
    const ext = path.extname(f).toLowerCase();
    if (ENCRYPTED_EXT.includes(ext)) {
      // 加密文件走独立分支：登记台账 + 判断是否已解密。
      try {
        const r = await handleEncryptedFile(f, rel, insert, existingSet);
        if (r) added += r;
      } catch (e) {
        console.error('曲库扫描-加密文件登记失败(' + rel + '):', e.message);
      }
      await yieldToEventLoop();
      continue;
    }
    if (!existingSet.has(rel)) {
      try {
        const { artist, title } = parseFilename(f);
        // 新文件入库时顺手探测音轨数，避免播放时才发现切换不了
        const audio_tracks = probeAudioTracks(f);
        const r = insert.run({
          title, artist, filename: rel, filepath: f, audio_tracks,
          source: 'local', source_mid: null, play_path: null,
        });
        if (r.changes > 0) added++;
      } catch (e) {
        console.error('曲库扫描-新增文件入库失败(' + rel + '):', e.message);
      }
    }
    await yieldToEventLoop();
  }

  // 兼容旧版本升级：把之前没探测过(audio_tracks为空)的老曲目补一遍。同样逐条
  // 处理并让出事件循环，避免老曲目数量很多时这一步又变成新的阻塞点。
  try {
    const pending = db.prepare('SELECT id, filepath FROM songs WHERE audio_tracks IS NULL').all();
    const upd = db.prepare('UPDATE songs SET audio_tracks = ? WHERE id = ?');
    for (const row of pending) {
      try {
        upd.run(probeAudioTracks(row.filepath), row.id);
      } catch (e) {
        console.error('曲库扫描-音轨补全失败(id=' + row.id + '):', e.message);
      }
      await yieldToEventLoop();
    }
  } catch (e) {
    console.error('曲库扫描-音轨补全阶段失败:', e.message);
  }

  // 清理已不存在的文件记录：这一步只有本地数据库增删操作，没有 ffprobe 这类
  // 耗时 IO，不是本次"渐进式"要解决的瓶颈，保持原有一次性事务写法。
  let removed = 0;
  try {
    const currentRelSet = new Set(files.map(f => path.relative(MV_DIR, f)));
    const all = db.prepare('SELECT id, filename FROM songs').all();
    // queue 表对 songs.id 有真实的外键约束，但 /api/queue/next 只会把已播完的
    // 队列条目标记成 status='done'，从来不会真正从 queue 表删除——这些"done"的
    // 历史队列记录会一直留着引用 song_id，导致下面删 songs 这一行时被外键约束
    // 挡住(FOREIGN KEY constraint failed)，曲目实际没删掉，扫描结果里的歌曲数目
    // 也就跟着不对。删除歌曲前先把 queue/history/favorites 里所有指向这个
    // song_id 的记录一起清掉（history/favorites 虽然 schema 里没写真正的
    // FOREIGN KEY，但同样是指向已删除歌曲的悬空引用，一并清理避免后续查询/
    // 展示出问题），再删 songs 本身。
    const delQueue = db.prepare('DELETE FROM queue WHERE song_id = ?');
    const delHistory = db.prepare('DELETE FROM history WHERE song_id = ?');
    const delFavorites = db.prepare('DELETE FROM favorites WHERE song_id = ?');
    const del = db.prepare('DELETE FROM songs WHERE id = ?');
    const delMedia = db.prepare('DELETE FROM song_media WHERE song_id = ?');
    const delSongAndRefs = db.transaction((id) => {
      delQueue.run(id);
      delHistory.run(id);
      delFavorites.run(id);
      delMedia.run(id);
      del.run(id);
    });
    for (const row of all) {
      if (!currentRelSet.has(row.filename)) {
        // 竞态保护：QQ音乐解密曲目可能是"解密过程中被替换"的——解密任务
        // 把 .mflac 换成了 .flac，而本次扫描的目录列表是扫描开始时拍的快照，
        // 里面还没有这个新文件。这时如果按快照把它当成"文件已丢失"删掉，
        // 刚解出来的歌就没了。所以这里再确认一次：文件还在就别删。
        if (row.source === 'qqm' && row.filepath && fs.existsSync(row.filepath)) {
          continue;
        }
        try {
          delSongAndRefs(row.id);
          try { require('./media-store').removeSongMedia(row.id); } catch (e2) { /* ignore */ }
          removeHLS(row.id);
          removed++;
        } catch (e) {
          // 单条记录删除失败（如HLS缓存目录权限问题）只记日志、跳过，不影响其余记录清理
          console.error('曲库扫描-删除已缺失曲目失败(id=' + row.id + '):', e.message);
        }
      }
    }
  } catch (e) {
    console.error('曲库扫描-清理缺失文件阶段失败:', e.message);
  }

  // QQ 音乐加密文件台账同样要清理：用户把加密源文件删掉/移走后，
  // 台账里的记录就成了指向不存在文件的僵尸行（解密任务会一直失败）。
  try {
    const pruned = qqm.pruneMissingFiles();
    if (pruned.removed) {
      console.log('曲库扫描-已清理 ' + pruned.removed + ' 条失效的加密文件记录');
    }
  } catch (e) {
    console.error('曲库扫描-清理加密文件台账失败:', e.message);
  }

  return { total: files.length, added, removed };
}

module.exports = { scanLibrary, MV_DIR, probeAudioTracks };
