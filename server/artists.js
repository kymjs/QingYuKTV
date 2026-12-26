// 歌手点歌：一首歌可以同时属于多位歌手。
//
// 曲库里合唱歌的 artist 字段经常是拼在一起的整串，例如：
//   QQ 音乐元数据： "周杰伦 / 费玉清"
//   部分本地文件名： "林俊杰 _ 周杰伦"
//   少数写法：       "伍佰 & China Blue"
// 如果按整串分组，歌星列表就会多出一个并不存在的“新歌手”，点原来的
// 歌手也找不到这首合唱。这里把整串拆成独立歌手，列表和按歌手查歌都走
// 同一套拆分规则。
//
// 不能按单独的 "_" 或 "/" 切开：F_I_R_飞儿乐团、G_E_M_邓紫棋、S_H_E
// 这类名字本身就带下划线。

const ARTIST_SPLIT_RE = /\s+\/\s+|\s+_\s+|\s+&\s+|\s*、\s*|\s+(?:feat\.?|ft\.?|featuring)\s+/i;

function splitArtists(artist) {
  const raw = String(artist || '').trim();
  if (!raw) return [];
  const seen = new Set();
  const names = [];
  for (const part of raw.split(ARTIST_SPLIT_RE)) {
    const name = part.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names.length ? names : [raw];
}

function songBelongsToArtist(songArtist, query) {
  const q = String(query || '').trim();
  if (!q) return false;
  const raw = String(songArtist || '').trim();
  if (!raw) return false;
  if (raw === q) return true;
  return splitArtists(raw).includes(q);
}

function listArtists(artistValues) {
  const counts = new Map();
  for (const artist of artistValues || []) {
    for (const name of splitArtists(artist)) {
      counts.set(name, (counts.get(name) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([artist, count]) => ({ artist, count }))
    .sort((a, b) => a.artist.localeCompare(b.artist, 'zh-CN'));
}

function filterSongsByArtist(songs, artist) {
  return (songs || []).filter(song => songBelongsToArtist(song && song.artist, artist));
}

module.exports = {
  splitArtists,
  songBelongsToArtist,
  listArtists,
  filterSongsByArtist,
};
