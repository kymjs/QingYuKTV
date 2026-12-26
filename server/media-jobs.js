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

const inflight = new Map();
let currentToken = 0;
let stemLock = Promise.resolve();
function withStemLock(fn) {
  const run = stemLock.then(fn, fn);
  stemLock = run.catch(() => {});
  return run;
}

const playbackPending = [];
const libraryPending = [];
let downloadJob = null;
let stemJob = null;
let bufferedSongId = null;
let downloadBusy = false;
let foregroundDownload = 0;
let downloadLoop = false;
let stemLoop = false;
let autoKick = true;
const slotWaiters = [];
const stemWaiters = new Map();

const MEDIA_DONE_LYRIC = new Set(['ready', 'missing', 'failed']);
const MEDIA_DONE_PHOTO = new Set(['ready', 'missing', 'failed']);
const MEDIA_DONE_MV = new Set(['ready', 'missing', 'mismatch', 'native', 'failed']);
const STEM_DONE = new Set(['ready', 'native', 'unavailable', 'failed']);

function songById(id) {
  return db.prepare('SELECT * FROM songs WHERE id = ?').get(id);
}

function originalPath(song) {
  return song.play_path || song.filepath;
}

function playbackSongIds() {
  const rows = db.prepare(`
    SELECT song_id FROM queue
    WHERE status != 'done'
    ORDER BY (status = 'playing') DESC, is_top DESC, id ASC
  `).all();
  const ids = [];
  const seen = new Set();
  rows.forEach(row => {
    const id = Number(row.song_id);
    if (!id || seen.has(id)) return;
    seen.add(id);
    ids.push(id);
  });
  return ids;
}

function inActive(songId) {
  return (downloadJob && downloadJob.songId === songId)
    || (stemJob && stemJob.songId === songId)
    || bufferedSongId === songId;
}

function inPending(songId) {
  return playbackPending.includes(songId) || libraryPending.includes(songId);
}

function removeFromPending(songId) {
  const playbackIndex = playbackPending.indexOf(songId);
  if (playbackIndex >= 0) playbackPending.splice(playbackIndex, 1);
  const libraryIndex = libraryPending.indexOf(songId);
  if (libraryIndex >= 0) libraryPending.splice(libraryIndex, 1);
}

function prunePending() {
  const keep = (id) => {
    if (inActive(id)) return true;
    if (!songById(id)) return false;
    return needsMedia(id) || needsStem(id);
  };
  for (let i = playbackPending.length - 1; i >= 0; i -= 1) {
    if (!keep(playbackPending[i])) playbackPending.splice(i, 1);
  }
  for (let i = libraryPending.length - 1; i >= 0; i -= 1) {
    if (!keep(libraryPending[i])) libraryPending.splice(i, 1);
  }
  if (bufferedSongId && !needsStem(bufferedSongId)) bufferedSongId = null;
}

function needsMedia(songId) {
  const id = Number(songId);
  const song = songById(id);
  if (!song) return false;
  store.ensureMediaRow(id);
  const row = store.refreshLocalStatus(id);
  const lyricDone = MEDIA_DONE_LYRIC.has(row.lyric_status) || store.fileReady(store.lyricPath(id));
  const photos = listLocalPhotos(store.parseJsonArray(row.singer_mids));
  const photoDone = photos.length > 0 || MEDIA_DONE_PHOTO.has(row.photo_status);
  const mvFileReady = store.fileReady(store.mvPath(id)) && row.mv_status !== 'mismatch';
  const mvDone = MEDIA_DONE_MV.has(row.mv_status) || !!row.has_native_video || mvFileReady;
  return !(lyricDone && photoDone && mvDone);
}

function needsStem(songId) {
  const id = Number(songId);
  const song = songById(id);
  if (!song) return false;
  if (store.fileReady(store.stemPath(id))) return false;
  store.ensureMediaRow(id);
  const row = store.getMedia(id);
  if (STEM_DONE.has(row.stem_status)) return false;
  return true;
}

function insertPlaybackSong(songId) {
  const id = Number(songId);
  if (!id) return;
  if (playbackPending.includes(id) || inActive(id)) return;
  const libraryIndex = libraryPending.indexOf(id);
  if (libraryIndex >= 0) libraryPending.splice(libraryIndex, 1);

  const order = playbackSongIds();
  const rank = new Map(order.map((song, index) => [song, index]));
  const newRank = rank.has(id) ? rank.get(id) : order.length;
  let insertAt = playbackPending.length;
  for (let i = 0; i < playbackPending.length; i += 1) {
    const otherRank = rank.has(playbackPending[i]) ? rank.get(playbackPending[i]) : null;
    if (otherRank == null) continue;
    if (newRank < otherRank) {
      insertAt = i;
      break;
    }
  }
  playbackPending.splice(insertAt, 0, id);
}

function enqueueLibrarySong(songId) {
  const id = Number(songId);
  if (!id) return;
  if (inPending(id) || inActive(id)) return;
  if (!needsMedia(id) && !needsStem(id)) return;
  libraryPending.push(id);
}

function kick() {
  if (!autoKick) return;
  runDownloadWorker();
  runStemWorker();
}

function enqueue(songId, { priority = false, playback = false } = {}) {
  const id = Number(songId);
  if (!id) return;
  if (playback || priority) insertPlaybackSong(id);
  else enqueueLibrarySong(id);
  kick();
}

function enqueueLibrary() {
  const queued = new Set(playbackSongIds());
  const rows = db.prepare('SELECT id FROM songs ORDER BY id').all();
  rows.forEach(row => {
    if (queued.has(row.id)) enqueue(row.id, { playback: true });
    else enqueue(row.id);
  });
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

function setCurrent(song, stage) {
  const token = ++currentToken;
  if (downloadJob && downloadJob.songId === song.id) {
    downloadJob.token = token;
    downloadJob.title = song.title;
    downloadJob.stage = stage;
  }
  return token;
}

function setStage(token, stage) {
  if (downloadJob && downloadJob.token === token) downloadJob.stage = stage;
}

function clearCurrent(token) {
  if (downloadJob && downloadJob.token === token) downloadJob.stage = '';
}

async function prepareMedia(songId) {
  const id = Number(songId);
  if (inflight.has(id)) return inflight.get(id);
  const task = prepareMediaInner(id).finally(() => inflight.delete(id));
  inflight.set(id, task);
  return task;
}

function notifySlotWaiters() {
  const waiters = slotWaiters.splice(0, slotWaiters.length);
  waiters.forEach(resolve => resolve());
}

function notifyStemWaiters(songId) {
  const waiters = stemWaiters.get(songId) || [];
  stemWaiters.delete(songId);
  waiters.forEach(resolve => resolve());
}

function waitForStem(songId) {
  const id = Number(songId);
  if (!needsStem(id)) return Promise.resolve();
  return new Promise(resolve => {
    const list = stemWaiters.get(id) || [];
    list.push(resolve);
    stemWaiters.set(id, list);
  });
}

async function acquireDownloadSlot(isForeground) {
  while (downloadBusy || (!isForeground && foregroundDownload > 0)) {
    await new Promise(resolve => slotWaiters.push(resolve));
  }
  downloadBusy = true;
}

function releaseDownloadSlot() {
  downloadBusy = false;
  notifySlotWaiters();
}

function requeueForStem(songId) {
  const id = Number(songId);
  if (!id || inPending(id) || inActive(id)) return;
  if (playbackSongIds().includes(id)) insertPlaybackSong(id);
  else libraryPending.push(id);
}

function afterMediaReady(songId) {
  const id = Number(songId);
  removeFromPending(id);
  if (!needsStem(id)) return;
  if (!bufferedSongId || bufferedSongId === id) {
    bufferedSongId = id;
    return;
  }
  requeueForStem(id);
}

function pickBackgroundMediaSong() {
  prunePending();
  if (bufferedSongId) return null;
  if (foregroundDownload > 0 || downloadBusy) return null;
  const pickFrom = (list) => {
    for (const id of list) {
      if (stemJob && stemJob.songId === id) continue;
      if (needsMedia(id)) return id;
    }
    return null;
  };
  return pickFrom(playbackPending) || pickFrom(libraryPending);
}

function pickStemSong() {
  prunePending();
  if (bufferedSongId) {
    const id = bufferedSongId;
    bufferedSongId = null;
    return id;
  }
  const pickFrom = (list) => {
    for (const id of list) {
      if (downloadJob && downloadJob.songId === id) continue;
      if (!needsMedia(id) && needsStem(id)) return id;
    }
    return null;
  };
  return pickFrom(playbackPending) || pickFrom(libraryPending);
}

async function runDownloadWorker() {
  if (downloadLoop) return;
  downloadLoop = true;
  try {
    while (true) {
      if (downloadBusy || foregroundDownload > 0) break;
      const songId = pickBackgroundMediaSong();
      if (!songId) break;
      const song = songById(songId);
      if (!song) {
        removeFromPending(songId);
        continue;
      }
      await acquireDownloadSlot(false);
      if (foregroundDownload > 0) {
        releaseDownloadSlot();
        break;
      }
      removeFromPending(songId);
      downloadJob = { songId, title: song.title, foreground: false, stage: 'identity', token: 0 };
      try {
        await prepareMedia(songId);
        afterMediaReady(songId);
      } catch (e) {
        log.warn('MEDIA', `后台准备失败 id=${songId}: ${e.message}`);
      } finally {
        downloadJob = null;
        releaseDownloadSlot();
      }
      runStemWorker();
    }
  } finally {
    downloadLoop = false;
  }
}

async function runStemWorker() {
  if (stemLoop) return;
  stemLoop = true;
  try {
    while (!stemJob) {
      const songId = pickStemSong();
      if (!songId) break;
      const song = songById(songId);
      removeFromPending(songId);
      if (!song) {
        notifyStemWaiters(songId);
        continue;
      }
      stemJob = { songId, title: song.title };
      if (autoKick) runDownloadWorker();
      try {
        await ensureStem(song, store.getMedia(songId));
      } catch (e) {
        log.warn('MEDIA', `后台分离失败 id=${songId}: ${e.message}`);
        store.updateMedia(songId, { stem_status: 'failed', last_error: e.message });
      } finally {
        stemJob = null;
        notifyStemWaiters(songId);
      }
    }
  } finally {
    stemLoop = false;
  }
  if (autoKick) runDownloadWorker();
}

async function prepareSong(songId, { waitStem = false, foreground: isForeground = false } = {}) {
  const id = Number(songId);
  if (isForeground) foregroundDownload += 1;
  try {
    if (isForeground) enqueue(id, { playback: true });
    const song = songById(id);
    if (!song) throw new Error('歌曲不存在');

    await acquireDownloadSlot(isForeground);
    downloadJob = { songId: id, title: song.title, foreground: !!isForeground, stage: 'identity', token: 0 };
    try {
      await prepareMedia(id);
      afterMediaReady(id);
    } finally {
      downloadJob = null;
      releaseDownloadSlot();
    }

    kick();
    if (waitStem) await waitForStem(id);
    return store.publicMedia(id);
  } finally {
    if (isForeground) foregroundDownload = Math.max(0, foregroundDownload - 1);
    notifySlotWaiters();
    kick();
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

function activeJobs() {
  const active = [];
  if (downloadJob) active.push({ songId: downloadJob.songId, title: downloadJob.title || '', role: 'download' });
  if (stemJob) active.push({ songId: stemJob.songId, title: stemJob.title || '', role: 'stem' });
  return active;
}

function queuedCount() {
  prunePending();
  const ids = new Set([...playbackPending, ...libraryPending]);
  if (bufferedSongId) ids.add(bufferedSongId);
  if (downloadJob) ids.delete(downloadJob.songId);
  if (stemJob) ids.delete(stemJob.songId);
  return ids.size;
}

function waitingJob() {
  if (!bufferedSongId) return null;
  const song = songById(bufferedSongId);
  return { songId: bufferedSongId, title: song ? song.title : '', role: 'waiting' };
}

function status() {
  const active = activeJobs();
  const waiting = waitingJob();
  const current = active[0] ? { songId: active[0].songId, title: active[0].title, stage: active[0].role } : null;
  return {
    running: !!(downloadJob || stemJob || downloadBusy || playbackPending.length || libraryPending.length || bufferedSongId),
    current,
    active,
    waiting,
    queued: queuedCount(),
    separatorReady: separator.isReady(),
    summary: store.summarizeMedia(),
  };
}

function resetScheduleForTest() {
  playbackPending.length = 0;
  libraryPending.length = 0;
  downloadJob = null;
  stemJob = null;
  bufferedSongId = null;
  downloadBusy = false;
  foregroundDownload = 0;
  autoKick = false;
}

function getScheduleState() {
  return {
    playbackPending: playbackPending.slice(),
    libraryPending: libraryPending.slice(),
    downloadJob: downloadJob ? { ...downloadJob } : null,
    stemJob: stemJob ? { ...stemJob } : null,
    bufferedSongId,
    foregroundDownload,
    downloadBusy,
  };
}

module.exports = {
  enqueue,
  enqueueLibrary,
  prepareSong,
  status,
  readCachedLyric,
  scheduleTest: {
    reset: resetScheduleForTest,
    insertPlaybackSong,
    enqueueLibrarySong,
    pickBackgroundMediaSong,
    pickStemSong,
    needsMedia,
    needsStem,
    afterMediaReady,
    setBuffered(songId) { bufferedSongId = songId ? Number(songId) : null; },
    setDownloadJob(job) { downloadJob = job; downloadBusy = !!job; },
    setStemJob(job) { stemJob = job; },
    setForegroundDownload(count) { foregroundDownload = Number(count) || 0; },
    getState: getScheduleState,
    status,
  },
};
