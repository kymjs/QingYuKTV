// 演唱资料准备调度：已点插入、超前一首、缓冲先分离、前台占用下载路。
//
// 运行（仓库根目录）：
//   node --test tests/media-jobs-schedule.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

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

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ktv-media-jobs-'));
process.env.DATA_DIR = path.join(TMP_ROOT, 'data');
process.env.MV_DIR = path.join(TMP_ROOT, 'mv');

const db = require(path.join(SERVER, 'db.js'));
const store = require(path.join(SERVER, 'media-store.js'));
const mediaJobs = require(path.join(SERVER, 'media-jobs.js'));
const schedule = mediaJobs.scheduleTest;

function addSong(title) {
  const filename = `${title}.mp3`;
  const filepath = path.join(process.env.MV_DIR, filename);
  fs.mkdirSync(path.dirname(filepath), { recursive: true });
  fs.writeFileSync(filepath, 'x');
  const info = db.prepare(
    'INSERT INTO songs (title, artist, filename, filepath, duration, audio_tracks) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(title, '测试歌手', filename, filepath, 180, 1);
  return Number(info.lastInsertRowid);
}

function addQueue(songId, { status = 'waiting', isTop = 0 } = {}) {
  db.prepare('INSERT INTO queue (song_id, nickname, is_top, status) VALUES (?, ?, ?, ?)').run(
    songId, '测试', isTop, status
  );
}

function markMediaDone(songId) {
  store.ensureMediaRow(songId);
  store.updateMedia(songId, {
    lyric_status: 'missing',
    photo_status: 'missing',
    mv_status: 'missing',
    stem_status: 'pending',
  });
}

test.beforeEach(() => {
  db.exec('DELETE FROM queue');
  db.exec('DELETE FROM song_media');
  db.exec('DELETE FROM songs');
  schedule.reset();
});

test('已点歌曲按当时演唱顺序插入：播放、置顶、点歌先后', () => {
  const playing = addSong('playing');
  const top = addSong('top');
  const later = addSong('later');
  addQueue(playing, { status: 'playing' });
  addQueue(later, { status: 'waiting' });
  addQueue(top, { status: 'waiting', isTop: 1 });

  schedule.insertPlaybackSong(later);
  schedule.insertPlaybackSong(playing);
  schedule.insertPlaybackSong(top);

  assert.deepStrictEqual(schedule.getState().playbackPending, [playing, top, later]);
});

test('曲库中的歌被点后提升到已点区', () => {
  const librarySong = addSong('lib');
  const queued = addSong('queued');
  schedule.enqueueLibrarySong(librarySong);
  schedule.enqueueLibrarySong(queued);
  addQueue(queued, { status: 'playing' });
  schedule.insertPlaybackSong(queued);

  const state = schedule.getState();
  assert.deepStrictEqual(state.playbackPending, [queued]);
  assert.deepStrictEqual(state.libraryPending, [librarySong]);
});

test('置顶后不重排已经插入的准备顺序', () => {
  const first = addSong('first');
  const second = addSong('second');
  addQueue(first, { status: 'playing' });
  addQueue(second, { status: 'waiting' });
  schedule.insertPlaybackSong(first);
  schedule.insertPlaybackSong(second);

  db.prepare("UPDATE queue SET is_top = 1 WHERE song_id = ?").run(second);
  schedule.insertPlaybackSong(second);

  assert.deepStrictEqual(schedule.getState().playbackPending, [first, second]);
});

test('资料已齐并在等分离时，后台不再选取下一首下载', () => {
  const buffered = addSong('buffered');
  const next = addSong('next');
  markMediaDone(buffered);
  schedule.enqueueLibrarySong(next);
  schedule.afterMediaReady(buffered);

  assert.strictEqual(schedule.getState().bufferedSongId, buffered);
  assert.strictEqual(schedule.pickBackgroundMediaSong(), null);
});

test('分离优先处理已经缓冲的那一首，而不是新点的歌', () => {
  const buffered = addSong('buffered');
  const queued = addSong('queued');
  markMediaDone(buffered);
  markMediaDone(queued);
  addQueue(queued, { status: 'playing' });
  schedule.afterMediaReady(buffered);
  schedule.insertPlaybackSong(queued);

  assert.strictEqual(schedule.pickStemSong(), buffered);
});

test('前台占用下载路时，后台不选取下载歌曲', () => {
  const songId = addSong('need-media');
  schedule.enqueueLibrarySong(songId);
  schedule.setForegroundDownload(1);
  assert.strictEqual(schedule.pickBackgroundMediaSong(), null);
});

test('状态分别给出下载、等待分离和伴奏分离中的歌', () => {
  const downloading = addSong('downloading');
  const separating = addSong('separating');
  const buffered = addSong('buffered');
  markMediaDone(buffered);
  schedule.setDownloadJob({ songId: downloading, title: 'downloading', foreground: false });
  schedule.setStemJob({ songId: separating, title: 'separating' });
  schedule.setBuffered(buffered);

  const data = schedule.status();
  assert.deepStrictEqual(data.active.map(item => item.songId).sort(), [downloading, separating].sort());
  assert.strictEqual(data.waiting.songId, buffered);
  assert.strictEqual(data.waiting.title, 'buffered');
  assert.ok(data.queued >= 1);
});
