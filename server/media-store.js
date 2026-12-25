const fs = require('fs');
const path = require('path');
const db = require('./db');
const { LYRIC_DIR, STEM_DIR, MV_CACHE_DIR, PHOTO_DIR, COVER_DIR } = require('./paths');

function parseJsonArray(text) {
  try {
    const value = JSON.parse(text || '[]');
    return Array.isArray(value) ? value : [];
  } catch (e) {
    return [];
  }
}

function ensureMediaRow(songId) {
  db.prepare('INSERT OR IGNORE INTO song_media (song_id) VALUES (?)').run(songId);
}

function getMedia(songId) {
  ensureMediaRow(songId);
  return db.prepare('SELECT * FROM song_media WHERE song_id = ?').get(songId);
}

function updateMedia(songId, fields) {
  ensureMediaRow(songId);
  const keys = Object.keys(fields || {});
  if (!keys.length) return getMedia(songId);
  const sets = keys.map(k => `${k} = @${k}`).join(', ');
  db.prepare(`UPDATE song_media SET ${sets}, updated_at = CURRENT_TIMESTAMP WHERE song_id = @song_id`)
    .run(Object.assign({ song_id: songId }, fields));
  return getMedia(songId);
}

function fileReady(filepath) {
  try {
    return !!(filepath && fs.existsSync(filepath) && fs.statSync(filepath).size > 0);
  } catch (e) {
    return false;
  }
}

function lyricPath(songId) {
  return path.join(LYRIC_DIR, `${songId}.json`);
}
function stemPath(songId) {
  return path.join(STEM_DIR, String(songId), 'accompaniment.flac');
}
function mvPath(songId) {
  return path.join(MV_CACHE_DIR, `${songId}.mp4`);
}
function coverPath(songId) {
  return path.join(COVER_DIR, `${songId}.jpg`);
}

function refreshLocalStatus(songId) {
  const row = getMedia(songId);
  const lyricOk = fileReady(row.lyric_path) || fileReady(lyricPath(songId));
  const stemOk = fileReady(row.stem_path) || fileReady(stemPath(songId));
  const mvOk = fileReady(row.mv_path) || fileReady(mvPath(songId));
  const singerMids = parseJsonArray(row.singer_mids);
  const photoOk = singerMids.some(mid => {
    const dir = path.join(PHOTO_DIR, mid);
    return fs.existsSync(dir) && fs.readdirSync(dir).some(name => /\.(jpg|jpeg|png|webp)$/i.test(name));
  });
  const patch = {};
  if (lyricOk && row.lyric_status !== 'ready') {
    patch.lyric_status = 'ready';
    patch.lyric_path = fileReady(row.lyric_path) ? row.lyric_path : lyricPath(songId);
  }
  if (stemOk && row.stem_status !== 'ready') {
    patch.stem_status = 'ready';
    patch.stem_path = fileReady(row.stem_path) ? row.stem_path : stemPath(songId);
  }
  if (mvOk && row.mv_status !== 'ready' && row.mv_status !== 'mismatch') {
    patch.mv_status = 'ready';
    patch.mv_path = fileReady(row.mv_path) ? row.mv_path : mvPath(songId);
  }
  if (photoOk && row.photo_status !== 'ready') patch.photo_status = 'ready';
  if (Object.keys(patch).length) return updateMedia(songId, patch);
  return row;
}

function publicMedia(songId) {
  const song = db.prepare('SELECT id, title, artist, audio_tracks, duration, source_mid FROM songs WHERE id = ?').get(songId);
  if (!song) return null;
  const row = refreshLocalStatus(songId);
  const singerMids = parseJsonArray(row.singer_mids);
  const photos = [];
  singerMids.forEach(mid => {
    const dir = path.join(PHOTO_DIR, mid);
    if (!fs.existsSync(dir)) return;
    fs.readdirSync(dir).filter(name => /\.(jpg|jpeg|png|webp)$/i.test(name)).sort()
      .forEach(name => photos.push(`/media/photos/${encodeURIComponent(mid)}/${encodeURIComponent(name)}`));
  });
  const cover = fileReady(row.cover_path) ? `/media/covers/${songId}.jpg`
    : (fileReady(coverPath(songId)) ? `/media/covers/${songId}.jpg` : '');
  const lyricReady = fileReady(row.lyric_path) || fileReady(lyricPath(songId));
  const stemReady = fileReady(row.stem_path) || fileReady(stemPath(songId));
  const mvReady = (fileReady(row.mv_path) || fileReady(mvPath(songId))) && row.mv_status !== 'mismatch';
  return {
    songId,
    title: song.title,
    artist: song.artist,
    audioTracks: stemReady ? 2 : (song.audio_tracks || 1),
    hasNativeVideo: !!row.has_native_video,
    hasMv: !!mvReady,
    lyricReady,
    stemReady,
    photoReady: photos.length > 0,
    coverUrl: cover,
    photos,
    lyricUrl: lyricReady ? `/api/songs/${songId}/lyrics` : '',
    mvOffsetMs: row.mv_offset_ms || 0,
    status: {
      lyric: lyricReady ? 'ready' : (row.lyric_status || 'pending'),
      stem: stemReady ? 'ready' : (row.stem_status || 'pending'),
      mv: mvReady ? 'ready' : (row.mv_status || 'pending'),
      photo: photos.length ? 'ready' : (row.photo_status || 'pending'),
    },
    lastError: row.last_error || '',
  };
}

function removeSongMedia(songId) {
  const row = db.prepare('SELECT * FROM song_media WHERE song_id = ?').get(songId);
  db.prepare('DELETE FROM song_media WHERE song_id = ?').run(songId);
  const targets = [
    lyricPath(songId),
    stemPath(songId),
    mvPath(songId),
    coverPath(songId),
    path.join(STEM_DIR, String(songId)),
  ];
  if (row) {
    if (row.lyric_path) targets.push(row.lyric_path);
    if (row.stem_path) targets.push(row.stem_path);
    if (row.mv_path) targets.push(row.mv_path);
    if (row.cover_path) targets.push(row.cover_path);
  }
  targets.forEach(p => {
    try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  });
}

function summarizeMedia() {
  const total = db.prepare('SELECT COUNT(*) c FROM songs').get().c;
  const rows = db.prepare('SELECT * FROM song_media').all();
  const count = (key) => rows.filter(r => r[key] === 'ready').length;
  return {
    total,
    lyricReady: count('lyric_status'),
    stemReady: count('stem_status'),
    mvReady: count('mv_status'),
    photoReady: count('photo_status'),
  };
}

module.exports = {
  ensureMediaRow,
  getMedia,
  updateMedia,
  refreshLocalStatus,
  publicMedia,
  removeSongMedia,
  summarizeMedia,
  parseJsonArray,
  fileReady,
  lyricPath,
  stemPath,
  mvPath,
  coverPath,
};
