const { getJson } = require('./client');
const { fetchSongMeta } = require('./metadata');

function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/_hires|_h|_l/g, '')
    .replace(/[\s\-_/·・,，.。!！?？'"“”‘’()（）\[\]【】]/g, '');
}

function artistTokens(artist) {
  return String(artist || '')
    .split(/\/|_|&|、|,|，|\s+/)
    .map(normalize)
    .filter(Boolean);
}

function scoreHit(hit, title, artist) {
  const wantTitle = normalize(title);
  const gotTitle = normalize(hit.title);
  let score = 0;
  if (wantTitle && gotTitle === wantTitle) score += 80;
  else if (wantTitle && (gotTitle.includes(wantTitle) || wantTitle.includes(gotTitle))) score += 40;
  const wantArtists = artistTokens(artist);
  const gotArtists = artistTokens(hit.artist);
  if (wantArtists.length && gotArtists.some(a => wantArtists.includes(a))) score += 30;
  else if (wantArtists.length && gotArtists.some(a => wantArtists.some(w => a.includes(w) || w.includes(a)))) score += 12;
  if (hit.mvVid) score += 2;
  return score;
}

function parseSearchItem(item) {
  if (!item) return null;
  const singers = Array.isArray(item.singer) ? item.singer : [];
  const mv = item.mv || {};
  const album = item.album || {};
  return {
    mid: item.mid || item.songmid || '',
    songId: Number(item.id) || 0,
    title: item.name || item.title || item.songname || '',
    artist: singers.map(s => s && s.name).filter(Boolean).join(' / '),
    singers: singers.filter(s => s && (s.mid || s.name)).map(s => ({ mid: s.mid || '', name: s.name || '' })),
    albumMid: album.mid || item.albummid || '',
    duration: Number(item.interval) || 0,
    mvVid: mv.vid || '',
  };
}

async function searchSongs(keyword, limit = 10) {
  const q = encodeURIComponent(String(keyword || '').trim());
  if (!q) return [];
  const url = `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?w=${q}&p=1&n=${limit}&format=json&new_json=1`;
  const json = await getJson(url);
  const list = (((json || {}).data || {}).song || {}).list || [];
  return list.map(parseSearchItem).filter(item => item && item.mid);
}

async function resolveSongMatch(title, artist) {
  const keyword = [artist, title].filter(Boolean).join(' ');
  const hits = await searchSongs(keyword || title, 12);
  if (!hits.length && title) {
    hits.push(...await searchSongs(title, 12));
  }
  let best = null;
  let bestScore = 0;
  for (const hit of hits) {
    const score = scoreHit(hit, title, artist);
    if (score > bestScore) {
      best = hit;
      bestScore = score;
    }
  }
  if (!best || bestScore < 40) return null;
  try {
    const meta = await fetchSongMeta([best.mid]);
    const extra = meta.get(best.mid);
    if (extra) {
      best.songId = extra.songId || best.songId;
      best.albumMid = extra.albumMid || best.albumMid;
      best.duration = extra.duration || best.duration;
      best.mvVid = extra.mvVid || best.mvVid;
      if (extra.singers && extra.singers.length) best.singers = extra.singers;
      if (extra.artist) best.artist = extra.artist;
      if (extra.title) best.title = extra.title;
    }
  } catch (e) { /* 搜索结果本身已够用 */ }
  return best;
}

module.exports = { searchSongs, resolveSongMatch, normalize, scoreHit };
