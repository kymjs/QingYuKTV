// 按歌曲 MID 批量查询曲名/歌手/专辑/时长。
//
// QQ 音乐下载的加密文件名是一串资源码（如 O4M0001oKbZM0vSt49.mgg），
// footer 里只有 MID，没有可读的歌名。不查一次的话，KTV 曲库里就是一排
// 看不懂的资源码。这个接口把 MID 换成人能读的信息。
//
// 端点: GET https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg
//       ?songmid=<mid1,mid2,...>&format=json
//
// 实测结论（2026-12）：逗号分隔可以一次查多首；返回的 data 数组里没有
// songmid 字段，因此必须**按下标对齐**请求顺序，不能靠字段匹配。

const https = require('https');
const log = require('../logger');

const HOST = 'c.y.qq.com';
const PATH = '/v8/fcg-bin/fcg_play_single_song.fcg';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) QQMusic/20';

// 一次请求最多查多少首。
const MAX_BATCH = 50;

class MetadataError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'MetadataError';
    this.code = code || 'META_FAILED';
  }
}

function getJson(host, path, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host,
      path,
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        'Referer': 'https://y.qq.com/',
        'Accept': 'application/json, text/plain, */*',
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (!text) return reject(new MetadataError('QQ 音乐接口返回了空响应', 'EMPTY_RESPONSE'));
        try {
          resolve(JSON.parse(text));
        } catch (e) {
          reject(new MetadataError(`QQ 音乐接口返回的不是合法 JSON: ${text.slice(0, 200)}`, 'BAD_JSON'));
        }
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new MetadataError('连接 QQ 音乐接口超时', 'TIMEOUT'));
    });
    req.on('error', e => {
      if (e instanceof MetadataError) return reject(e);
      reject(new MetadataError(`无法连接 QQ 音乐接口: ${e.message}`, 'NETWORK'));
    });
    req.end();
  });
}

function pickArtist(item) {
  const singers = item && Array.isArray(item.singer) ? item.singer : [];
  const names = singers.map(s => s && s.name).filter(Boolean);
  return names.join(' / ');
}

// QQ 音乐同一首歌会同时给两个名字：
//   name  —— 去掉版本后缀的短名，例如 "突然的自我"
//   title —— 带版本的完整歌名，例如 "突然的自我 (Live)"、"无条件 (Live 2015)"
// 点歌列表要能区分录音室版和 Live 版，所以入库和展示都用完整 title。
function pickSongTitle(item) {
  if (!item) return '';
  return String(item.title || item.name || item.songname || '').trim();
}

function pickSongName(item) {
  if (!item) return '';
  return String(item.name || item.songname || '').trim();
}

// 只在当前库内歌名还是 QQ 短名、而完整 title 多出版本后缀时才回补。
// 管理员手工改过的歌名不会被覆盖。
function shouldRefreshStoredTitle(currentTitle, meta) {
  const next = String((meta && meta.title) || '').trim();
  const current = String(currentTitle || '').trim();
  if (!next || current === next) return false;
  const base = String((meta && meta.name) || '').trim();
  return !!(base && current === base && next !== base);
}

function pickSingers(item) {
  const singers = item && Array.isArray(item.singer) ? item.singer : [];
  return singers
    .filter(s => s && (s.mid || s.name))
    .map(s => ({ mid: s.mid || '', name: s.name || '' }));
}

// 构造查询 URL：逗号分隔的 mid 可以一次查多首。
function buildMetaPath(mids) {
  return `${PATH}?songmid=${encodeURIComponent((mids || []).join(','))}&format=json`;
}

// 把 mid 列表按上限切批。
function chunkMids(mids, size = MAX_BATCH) {
  const out = [];
  const list = mids || [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// 查询一批 MID 的元数据。
// 返回 Map<mid, { title, artist, album, duration, albumMid }>；查不到的 MID 不在 Map 里。
async function fetchSongMeta(mids) {
  const list = Array.from(new Set((mids || []).filter(Boolean)));
  const out = new Map();
  if (!list.length) return out;

  for (const chunk of chunkMids(list)) {
    let response;
    try {
      response = await getJson(HOST, buildMetaPath(chunk));
    } catch (e) {
      log.warn('QQM', `查询歌曲信息失败（${chunk.length} 首）: ${e.message}`);
      continue; // 查不到就回退用源文件名，不阻断解密
    }
    if (!response || response.code !== 0) {
      log.warn('QQM', `查询歌曲信息返回异常 code=${response && response.code}`);
      continue;
    }
    const data = Array.isArray(response.data) ? response.data : [];
    chunk.forEach((mid, i) => {
      const item = data[i];
      if (!item) return;
      const title = pickSongTitle(item);
      if (!title) return;
      const album = item.album || {};
      const mv = item.mv || {};
      out.set(mid, {
        title,
        name: pickSongName(item),
        artist: pickArtist(item),
        album: album.name || album.title || '',
        albumMid: album.mid || '',
        duration: Number(item.interval) || 0,
        songId: Number(item.id) || 0,
        singers: pickSingers(item),
        mvVid: mv.vid || '',
      });
    });
  }
  return out;
}

module.exports = {
  fetchSongMeta,
  buildMetaPath,
  chunkMids,
  MetadataError,
  MAX_BATCH,
  pickSingers,
  pickSongTitle,
  pickSongName,
  shouldRefreshStoredTitle,
};

