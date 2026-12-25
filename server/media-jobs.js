const fs = require('fs');
const db = require('./db');
const log = require('./logger');
const { fetchSongMeta } = require('./qqm/metadata');
const { resolveSongMatch } = require('./qqm/search');
const { cacheLyric, readCachedLyric } = require('./qqm/lyric');
const { cacheMv, probeDurationSec, mvDurationCloseEnough } = require('./qqm/mv');
const { cacheSingerPhotos, cacheAlbumCover, listLocalPhotos } = require('./qqm/singer');
const { hasRealVideoStream } = require('./hls-probe');
const { probeAudioTracks } = require('./scanner');
const separator = require('./separator');
const store = require('./media-store');

const jobs = {
  running: false,
  current: null,
  queue: [],
  priority: null,
};
const inflight = new Map();
let currentToken = 0;
let foreground = 0;
let stemLock = Promise.resolve();
function withStemLock(fn) {
  const run = stemLock.then(fn, fn);
  stemLock = run.catch(() => {});
  return run;
}

function songById(id) {
  return db.prepare('SELECT * FROM songs WHERE id = ?').get(id);
}

function originalPath(song) {
  return song.play_path || song.filepath;
}

function enqueue(songId, { priority = false } = {}) {
  const id = Number(songId);
  if (!id) return;
  jobs.queue = jobs.queue.filter(item => item !== id);
  if (priority) jobs.queue.unshift(id);
  else jobs.queue.push(id);
  pump();
}

function enqueueLibrary() {
  const rows = db.prepare('SELECT id FROM songs ORDER BY id').all();
  rows.forEach(row => enqueue(row.id));
}

async function resolveIdentity(song, media) {
  if (media.qq_mid) {
    try {
      const meta = await fetchSongMeta([media.qq_mid]);
      const item = meta.get(media.qq_mid);
      if (item) {
        store.updateMedia(song.id, {
          qq_song_id: item.songId || media.qq_song_id || 0,
          album_mid: item.albumMid || media.album_mid || '',
          singer_mids: JSON.stringify((item.singers || []).map(s => s.mid).filter(Boolean)),
          mv_vid: item.mvVid || media.mv_vid || '',
        });
        return store.getMedia(song.id);
      }
    } catch (e) {
      log.warn('MEDIA', `补全歌曲身份失败 id=${song.id}: ${e.message}`);
    }
    return media;
  }
  if (song.source_mid) {
    store.updateMedia(song.id, { qq_mid: song.source_mid });
    return resolveIdentity(song, store.getMedia(song.id));
  }
  try {
    const hit = await resolveSongMatch(song.title, song.artist);
    if (!hit) return media;
    store.updateMedia(song.id, {
      qq_mid: hit.mid,
      qq_song_id: hit.songId || 0,
      album_mid: hit.albumMid || '',
      singer_mids: JSON.stringify((hit.singers || []).map(s => s.mid).filter(Boolean)),
      mv_vid: hit.mvVid || '',
    });
    return store.getMedia(song.id);
  } catch (e) {
    log.warn('MEDIA', `搜索 QQ 曲目失败 id=${song.id}: ${e.message}`);
    return media;
  }
}

async function ensureLyric(song, media) {
  if (store.fileReady(store.lyricPath(song.id))) {
    store.updateMedia(song.id, { lyric_status: 'ready', lyric_path: store.lyricPath(song.id) });
    return;
  }
  if (!media.qq_mid) {
    store.updateMedia(song.id, { lyric_status: 'missing' });
    return;
  }
  try {
    const cached = await cacheLyric(song.id, media.qq_mid, media.qq_song_id);
    store.updateMedia(song.id, {
      lyric_status: 'ready',
      lyric_path: cached.path,
      lyric_format: cached.format,
    });
  } catch (e) {
    store.updateMedia(song.id, {
      lyric_status: e.code === 'LYRIC_MISSING' ? 'missing' : 'failed',
      last_error: e.message,
    });
  }
}

async function ensurePhotos(song, media) {
  const mids = store.parseJsonArray(media.singer_mids);
  if (listLocalPhotos(mids).length) {
    store.updateMedia(song.id, { photo_status: 'ready' });
  } else if (mids.length) {
    try {
      for (const mid of mids) await cacheSingerPhotos(mid);
      store.updateMedia(song.id, {
        photo_status: listLocalPhotos(mids).length ? 'ready' : 'missing',
      });
    } catch (e) {
      store.updateMedia(song.id, { photo_status: 'failed', last_error: e.message });
    }
  } else {
    store.updateMedia(song.id, { photo_status: 'missing' });
  }
  if (media.album_mid) {
    const cover = await cacheAlbumCover(song.id, media.album_mid);
    if (cover) store.updateMedia(song.id, { cover_path: cover });
  }
}

async function ensureStem(song, media) {
  if (store.fileReady(store.stemPath(song.id))) {
    store.updateMedia(song.id, { stem_status: 'ready', stem_path: store.stemPath(song.id) });
    db.prepare('UPDATE songs SET audio_tracks = 2 WHERE id = ?').run(song.id);
    return;
  }
  const nativeTracks = probeAudioTracks(originalPath(song));
  if (nativeTracks >= 2) {
    store.updateMedia(song.id, { stem_status: 'native' });
    db.prepare('UPDATE songs SET audio_tracks = ? WHERE id = ?').run(nativeTracks, song.id);
    return;
  }
  if (!separator.isReady()) {
    store.updateMedia(song.id, { stem_status: 'unavailable', last_error: '分离环境尚未安装' });
    return;
  }
  await withStemLock(async () => {
    if (store.fileReady(store.stemPath(song.id))) {
      store.updateMedia(song.id, { stem_status: 'ready', stem_path: store.stemPath(song.id) });
      db.prepare('UPDATE songs SET audio_tracks = 2 WHERE id = ?').run(song.id);
      return;
    }
    store.updateMedia(song.id, { stem_status: 'running' });
    try {
      const out = await separator.separateSong(song.id, originalPath(song));
      store.updateMedia(song.id, { stem_status: 'ready', stem_path: out });
      db.prepare('UPDATE songs SET audio_tracks = 2 WHERE id = ?').run(song.id);
    } catch (e) {
      store.updateMedia(song.id, { stem_status: 'failed', last_error: e.message });
    }
  });
}

async function ensureMv(song, media) {
  const src = originalPath(song);
  const nativeVideo = hasRealVideoStream(src);
  store.updateMedia(song.id, { has_native_video: nativeVideo ? 1 : 0 });
  if (nativeVideo) {
    store.updateMedia(song.id, { mv_status: 'native' });
    return;
  }
  if (store.fileReady(store.mvPath(song.id))) {
    const duration = Math.round(probeDurationSec(store.mvPath(song.id)));
    const songDur = song.duration || Math.round(probeDurationSec(src));
    if (!mvDurationCloseEnough(songDur, duration)) {
      store.updateMedia(song.id, { mv_status: 'mismatch', mv_duration: duration, last_error: 'MV 与原唱时长差过大' });
      return;
    }
    store.updateMedia(song.id, { mv_status: 'ready', mv_path: store.mvPath(song.id), mv_duration: duration });
    return;
  }
  if (!media.mv_vid) {
    store.updateMedia(song.id, { mv_status: 'missing' });
    return;
  }
  try {
    const cached = await cacheMv(song.id, media.mv_vid);
    const songDur = song.duration || Math.round(probeDurationSec(src));
    if (!mvDurationCloseEnough(songDur, cached.duration)) {
      store.updateMedia(song.id, {
        mv_status: 'mismatch',
        mv_path: cached.path,
        mv_duration: cached.duration,
        last_error: 'MV 与原唱时长差过大',
      });
      return;
    }
    store.updateMedia(song.id, {
      mv_status: 'ready',
      mv_path: cached.path,
      mv_vid: cached.vid,
      mv_duration: cached.duration,
    });
  } catch (e) {
    store.updateMedia(song.id, {
      mv_status: e.code === 'MV_MISSING' ? 'missing' : 'failed',
      last_error: e.message,
    });
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function setCurrent(song, stage) {
  const token = ++currentToken;
  jobs.current = { token, songId: song.id, title: song.title, stage };
  return token;
}

function setStage(token, stage) {
  if (jobs.current && jobs.current.token === token) jobs.current.stage = stage;
}

function clearCurrent(token) {
  if (jobs.current && jobs.current.token === token) jobs.current = null;
}

async function prepareMedia(songId) {
  const id = Number(songId);
  if (inflight.has(id)) return inflight.get(id);
  const task = prepareMediaInner(id).finally(() => inflight.delete(id));
  inflight.set(id, task);
  return task;
}

async function prepareSong(songId, { waitStem = false, foreground: isForeground = false } = {}) {
  const id = Number(songId);
  if (isForeground) foreground += 1;
  try {
    await prepareMedia(id);
    const song = songById(id);
    if (!song) throw new Error('歌曲不存在');
    if (waitStem) await ensureStem(song, store.getMedia(id));
    else ensureStem(song, store.getMedia(id)).catch(e => {
      log.warn('MEDIA', `后台分离失败 id=${id}: ${e.message}`);
    });
    return store.publicMedia(id);
  } finally {
    if (isForeground) foreground = Math.max(0, foreground - 1);
  }
}

async function prepareMediaInner(songId) {
  const song = songById(songId);
  if (!song) throw new Error('歌曲不存在');
  store.ensureMediaRow(song.id);
  let media = store.refreshLocalStatus(song.id);
  const token = setCurrent(song, 'identity');

  const lyricReady = store.fileReady(store.lyricPath(song.id));
  const mvReady = store.fileReady(store.mvPath(song.id));
  const photosReady = listLocalPhotos(store.parseJsonArray(media.singer_mids)).length > 0;
  const needNetwork = !(lyricReady && photosReady && (mvReady || media.mv_status === 'missing' || media.mv_status === 'mismatch' || media.has_native_video));

  try {
    if (needNetwork || !media.qq_mid) {
      setStage(token, 'identity');
      media = await resolveIdentity(song, media);
    }
    setStage(token, 'lyric');
    await ensureLyric(song, media);
    setStage(token, 'photo');
    await ensurePhotos(song, store.getMedia(song.id));
    setStage(token, 'mv');
    await ensureMv(song, store.getMedia(song.id));
    return store.publicMedia(song.id);
  } finally {
    clearCurrent(token);
  }
}

async function pump() {
  if (jobs.running) return;
  jobs.running = true;
  try {
    while (jobs.queue.length) {
      while (foreground > 0) await sleep(200);
      const songId = jobs.queue.shift();
      try {
        await prepareSong(songId, { waitStem: true });
      } catch (e) {
        log.warn('MEDIA', `后台准备失败 id=${songId}: ${e.message}`);
      }
    }
  } finally {
    jobs.running = false;
    jobs.current = null;
  }
}

function status() {
  return {
    running: jobs.running,
    current: jobs.current,
    queued: jobs.queue.length,
    separatorReady: separator.isReady(),
    summary: store.summarizeMedia(),
  };
}

module.exports = { enqueue, enqueueLibrary, prepareSong, status, readCachedLyric };
