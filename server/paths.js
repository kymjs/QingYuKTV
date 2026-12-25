// 本机运行时的目录约定。
//
// 以前服务跑在 Docker 里，数据和曲库固定挂到 /data、/mv。现在直接启动
// Node 进程，默认改到仓库根目录下的 data/ 与 mv/。仍可用环境变量覆盖。

const fs = require('fs');
const path = require('path');

const PROJECT_ROOT = path.resolve(__dirname, '..');

function resolveDir(envValue, fallback) {
  return path.resolve(envValue && String(envValue).trim() ? envValue : fallback);
}

const DATA_DIR = resolveDir(process.env.DATA_DIR, path.join(PROJECT_ROOT, 'data'));
const MV_DIR = resolveDir(process.env.MV_DIR, path.join(PROJECT_ROOT, 'mv'));
const HLS_DIR = resolveDir(process.env.HLS_DIR, path.join(DATA_DIR, 'hls'));
const COVER_DIR = resolveDir(process.env.COVER_DIR, path.join(DATA_DIR, 'covers'));
const LYRIC_DIR = resolveDir(process.env.LYRIC_DIR, path.join(DATA_DIR, 'lyrics'));
const STEM_DIR = resolveDir(process.env.STEM_DIR, path.join(DATA_DIR, 'stems'));
const MV_CACHE_DIR = resolveDir(process.env.MV_CACHE_DIR, path.join(DATA_DIR, 'mv-cache'));
const PHOTO_DIR = resolveDir(process.env.PHOTO_DIR, path.join(DATA_DIR, 'artist-photos'));
const SEPARATOR_VENV = resolveDir(process.env.SEPARATOR_VENV, path.join(DATA_DIR, 'separator-venv'));
const PORT = Number(process.env.PORT || 8083);

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function ensureRuntimeDirs() {
  ensureDir(DATA_DIR);
  ensureDir(MV_DIR);
  ensureDir(HLS_DIR);
  ensureDir(COVER_DIR);
  ensureDir(LYRIC_DIR);
  ensureDir(STEM_DIR);
  ensureDir(MV_CACHE_DIR);
  ensureDir(PHOTO_DIR);
}

// 把旧容器里的 /mv/...、/data/... 路径改写成本机绝对路径。
function rewriteLegacyPath(input) {
  if (input == null || input === '') return input;
  const raw = String(input);
  const norm = raw.replace(/\\/g, '/');
  if (norm === '/mv' || norm.startsWith('/mv/')) {
    const rel = norm.slice(3).replace(/^\/+/, '');
    return rel ? path.join(MV_DIR, rel) : MV_DIR;
  }
  if (norm === '/data' || norm.startsWith('/data/')) {
    const rel = norm.slice(5).replace(/^\/+/, '');
    return rel ? path.join(DATA_DIR, rel) : DATA_DIR;
  }
  return raw;
}

function migrateLegacyContainerPaths(db) {
  const songRows = db.prepare('SELECT id, filepath, play_path FROM songs').all();
  const updSong = db.prepare('UPDATE songs SET filepath = ?, play_path = ? WHERE id = ?');
  let songs = 0;
  for (const row of songRows) {
    const filepath = rewriteLegacyPath(row.filepath);
    const playPath = rewriteLegacyPath(row.play_path);
    if (filepath !== row.filepath || playPath !== row.play_path) {
      updSong.run(filepath, playPath, row.id);
      songs++;
    }
  }

  let files = 0;
  try {
    const qqmRows = db.prepare('SELECT id, abs_path, out_path FROM qqm_files').all();
    const updFile = db.prepare('UPDATE qqm_files SET abs_path = ?, out_path = ? WHERE id = ?');
    for (const row of qqmRows) {
      const absPath = rewriteLegacyPath(row.abs_path);
      const outPath = rewriteLegacyPath(row.out_path);
      if (absPath !== row.abs_path || outPath !== row.out_path) {
        updFile.run(absPath, outPath, row.id);
        files++;
      }
    }
  } catch (e) {
    // 旧库如果还没有 qqm_files 表，跳过即可。
  }

  return { songs, files };
}

module.exports = {
  PROJECT_ROOT,
  DATA_DIR,
  MV_DIR,
  HLS_DIR,
  COVER_DIR,
  LYRIC_DIR,
  STEM_DIR,
  MV_CACHE_DIR,
  PHOTO_DIR,
  SEPARATOR_VENV,
  PORT,
  ensureDir,
  ensureRuntimeDirs,
  rewriteLegacyPath,
  migrateLegacyContainerPaths,
};
