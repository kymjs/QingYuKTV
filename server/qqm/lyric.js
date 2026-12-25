const fs = require('fs');
const path = require('path');
const { postMusicu, comm, getJson } = require('./client');
const { decodeMaybeQrc } = require('./qrc');
const { parseLyricText } = require('./lyric-parse');
const { LYRIC_DIR, ensureDir } = require('../paths');

async function fetchLyricPayload(mid, songId) {
  const param = {
    crypt: 1,
    qrc: 1,
    qrc_t: 0,
    lrc_t: 0,
    trans: 1,
    roma: 0,
    type: 1,
  };
  if (songId) param.songID = Number(songId);
  if (mid) param.songMid = mid;
  const json = await postMusicu({
    comm: comm({ ct: 19, cv: 1859 }),
    req_0: {
      module: 'music.musichallSong.PlayLyricInfo',
      method: 'GetPlayLyricInfo',
      param,
    },
  });
  const data = (((json || {}).req_0 || {}).data) || {};
  const lyric = decodeMaybeQrc(data.lyric);
  if (lyric) return lyric;
  if (!mid) return '';
  const fallback = await getJson(`https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${encodeURIComponent(mid)}&format=json&nobase64=1&g_tk=5381`);
  return decodeMaybeQrc(fallback && fallback.lyric);
}

async function cacheLyric(songId, mid, qqSongId) {
  ensureDir(LYRIC_DIR);
  const raw = await fetchLyricPayload(mid, qqSongId);
  const parsed = parseLyricText(raw);
  if (!parsed.lines.length) {
    const err = new Error('没有可用歌词');
    err.code = 'LYRIC_MISSING';
    throw err;
  }
  const dest = path.join(LYRIC_DIR, `${songId}.json`);
  const tmp = dest + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({
    format: parsed.format,
    mid: mid || '',
    lines: parsed.lines,
  }), 'utf8');
  fs.renameSync(tmp, dest);
  return { path: dest, format: parsed.format, lineCount: parsed.lines.length };
}

function readCachedLyric(songId) {
  const dest = path.join(LYRIC_DIR, `${songId}.json`);
  if (!fs.existsSync(dest)) return null;
  try {
    return JSON.parse(fs.readFileSync(dest, 'utf8'));
  } catch (e) {
    return null;
  }
}

module.exports = { fetchLyricPayload, cacheLyric, readCachedLyric };
