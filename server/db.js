const Database = require('better-sqlite3');
const path = require('path');
const { DATA_DIR, ensureRuntimeDirs, migrateLegacyContainerPaths } = require('./paths');

ensureRuntimeDirs();

const db = new Database(path.join(DATA_DIR, 'ktv.db'));
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS songs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  artist TEXT,
  filename TEXT UNIQUE NOT NULL,
  filepath TEXT NOT NULL,
  cover TEXT,
  duration INTEGER,
  pinyin TEXT,
  play_count INTEGER DEFAULT 0,
  audio_tracks INTEGER,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  song_id INTEGER NOT NULL,
  nickname TEXT DEFAULT '匿名歌手',
  is_top INTEGER DEFAULT 0,
  status TEXT DEFAULT 'waiting', -- waiting | playing | done
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (song_id) REFERENCES songs(id)
);

CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  song_id INTEGER NOT NULL,
  nickname TEXT,
  played_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS favorites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  song_id INTEGER NOT NULL,
  device_id TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(song_id, device_id)
);

-- 简单的键值配置表。目前只用来存「曲库管理」的管理员密码哈希
-- (key = 'admin_password_hash')：首次打开「曲库管理」时由用户自己设置，
-- 存在这张表里（跟随 data 目录一起持久化，重启服务都不受影响）。
--
-- QQ 音乐解密功能也会用到这张表：qqm_uin / qqm_authst / qqm_authst_at /
-- qqm_platform / qqm_persist_ekey。注意 authst 是敏感数据，只在用户主动
-- 在后台录入时才会写进来。
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

-- QQ 音乐加密文件台账：记录曲库目录下发现的每个 musicex 文件(.mgg/.mflac/.mmp4)
-- 及其解密状态。songs 表里存的是"解密后入库的曲目"，这张表存的是"解密任务
-- 本身的状态"，两者通过 rel_path 关联。
CREATE TABLE IF NOT EXISTS qqm_files (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  rel_path     TEXT UNIQUE NOT NULL,
  abs_path     TEXT NOT NULL,
  size         INTEGER,
  mtime        INTEGER,
  mid          TEXT,
  res_filename TEXT,
  audio_len    INTEGER,
  src_format   TEXT,
  status       TEXT NOT NULL DEFAULT 'pending',
  ekey_source  TEXT,
  out_path     TEXT,
  out_format   TEXT,
  error        TEXT,
  updated_at   DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 手工粘贴的 ekey（兜底方案：服务端没有 authst 时也能解密）。
-- (mid, res_filename) 唯一；mid 或 res_filename 缺失时用 '*' 占位。
CREATE TABLE IF NOT EXISTS qqm_ekeys (
  mid          TEXT NOT NULL,
  res_filename TEXT NOT NULL,
  ekey         TEXT NOT NULL,
  added_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (mid, res_filename)
);
`);

// Bug修复：老版本数据库里没有 audio_tracks 列，CREATE TABLE IF NOT EXISTS 对已存在的
// 表不会补列，这里做一次幂等迁移，升级安装时也能补上，不影响已有数据。
try {
  const cols = db.prepare("PRAGMA table_info(songs)").all().map(c => c.name);
  if (!cols.includes('audio_tracks')) {
    db.exec('ALTER TABLE songs ADD COLUMN audio_tracks INTEGER');
  }
} catch (e) { console.error('音轨字段迁移失败:', e.message); }

// QQ 音乐解密功能带来的三个新列，同样做幂等迁移：
//   source      —— 'local' 普通本地文件 / 'qqm' QQ音乐解密曲目
//   source_mid  —— QQ 音乐曲目 MID（用于回溯与重新取 ekey）
//   play_path   —— 实际用于播放的文件路径。
//
// 为什么 play_path 要单独一列、而不是直接把 filepath 指向解密产物：
// scanner.js 的"清理已不存在文件"阶段靠 songs.filename（相对曲库根目录的路径）
// 判断曲目是否还在曲库里。如果 filename 改成指向 data/qqm/decrypted 下的
// 解密产物，那份产物根本不在曲库目录里，每次扫描都会把解密过的曲目全当成
// "文件已丢失"删掉。所以约定：
//   filename / filepath —— 始终指向**加密源文件**（继续参与去重与清理判断）
//   play_path          —— 指向解密产物，播放时优先使用它
try {
  const cols = db.prepare("PRAGMA table_info(songs)").all().map(c => c.name);
  if (!cols.includes('source')) db.exec("ALTER TABLE songs ADD COLUMN source TEXT DEFAULT 'local'");
  if (!cols.includes('source_mid')) db.exec('ALTER TABLE songs ADD COLUMN source_mid TEXT');
  if (!cols.includes('play_path')) db.exec('ALTER TABLE songs ADD COLUMN play_path TEXT');
} catch (e) { console.error('QQ音乐字段迁移失败:', e.message); }

// 演唱资料本地缓存索引。歌词、伴奏、MV、写真全部落在 data 目录，
// 这张表只记录路径和状态。播放时只读本地文件，QQ 音乐只用来补齐缺失项。
db.exec(`
CREATE TABLE IF NOT EXISTS song_media (
  song_id INTEGER PRIMARY KEY,
  qq_mid TEXT,
  qq_song_id INTEGER,
  singer_mids TEXT,
  album_mid TEXT,
  lyric_path TEXT,
  lyric_status TEXT DEFAULT 'pending',
  lyric_format TEXT,
  mv_vid TEXT,
  mv_path TEXT,
  mv_status TEXT DEFAULT 'pending',
  mv_duration INTEGER,
  mv_offset_ms INTEGER DEFAULT 0,
  stem_path TEXT,
  stem_status TEXT DEFAULT 'pending',
  photo_status TEXT DEFAULT 'pending',
  cover_path TEXT,
  has_native_video INTEGER DEFAULT 0,
  last_error TEXT,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (song_id) REFERENCES songs(id)
);
`);

try {
  const migrated = migrateLegacyContainerPaths(db);
  if (migrated.songs || migrated.files) {
    console.log(`已将旧容器路径改写为本机路径：songs=${migrated.songs}, qqm_files=${migrated.files}`);
  }
} catch (e) { console.error('旧容器路径迁移失败:', e.message); }

module.exports = db;
