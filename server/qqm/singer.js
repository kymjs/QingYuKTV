const fs = require('fs');
const path = require('path');
const { postMusicu, comm, downloadToFile } = require('./client');
const { PHOTO_DIR, COVER_DIR, ensureDir } = require('../paths');

function photoDir(singerMid) {
  return path.join(PHOTO_DIR, singerMid);
}

function listLocalPhotos(singerMids) {
  const urls = [];
  (singerMids || []).forEach(mid => {
    if (!mid) return;
    const dir = photoDir(mid);
    if (!fs.existsSync(dir)) return;
    fs.readdirSync(dir)
      .filter(name => /\.(jpg|jpeg|png|webp)$/i.test(name))
      .sort()
      .forEach(name => urls.push(`/media/photos/${encodeURIComponent(mid)}/${encodeURIComponent(name)}`));
  });
  return urls;
}

function collectPhotoUrls(detail) {
  const urls = [];
  const photos = (((detail || {}).photos) || {}).photo || detail.photo || [];
  const list = Array.isArray(photos) ? photos : [];
  list.forEach(item => {
    const url = typeof item === 'string' ? item : (item && (item.pic || item.url || item.photo));
    if (url) urls.push(url);
  });
  const pic = detail && detail.pic && (detail.pic.pic || detail.pic);
  if (typeof pic === 'string' && pic) urls.push(pic);
  return [...new Set(urls.filter(Boolean))];
}

async function fetchSingerDetail(singerMid) {
  const json = await postMusicu({
    comm: comm(),
    req_0: {
      module: 'music.musichallSinger.SingerInfoInter',
      method: 'GetSingerDetail',
      param: {
        singer_mids: [singerMid],
        pic: 1,
        photos: 1,
        group_singer: 0,
        wiki_singer: 0,
        ex_singer: 0,
      },
    },
  });
  const list = (((((json || {}).req_0 || {}).data) || {}).singer_list) || [];
  return list[0] || null;
}

async function cacheSingerPhotos(singerMid) {
  if (!singerMid) return [];
  ensureDir(PHOTO_DIR);
  const dir = photoDir(singerMid);
  ensureDir(dir);
  const existing = listLocalPhotos([singerMid]);
  if (existing.length) return existing;

  const urls = [];
  try {
    const detail = await fetchSingerDetail(singerMid);
    urls.push(...collectPhotoUrls(detail || {}));
  } catch (e) { /* 下面还有头像兜底 */ }
  urls.push(`https://y.gtimg.cn/music/photo_new/T001R800x800M000${singerMid}.jpg`);

  let index = 0;
  for (const url of urls) {
    const dest = path.join(dir, `${String(index + 1).padStart(2, '0')}.jpg`);
    try {
      await downloadToFile(url, dest, fs);
      if (fs.existsSync(dest) && fs.statSync(dest).size > 1024) index++;
      else try { fs.rmSync(dest, { force: true }); } catch (e) { /* ignore */ }
    } catch (e) {
      try { fs.rmSync(dest, { force: true }); } catch (e2) { /* ignore */ }
    }
    if (index >= 12) break;
  }
  return listLocalPhotos([singerMid]);
}

async function cacheAlbumCover(songId, albumMid) {
  if (!albumMid) return '';
  ensureDir(COVER_DIR);
  const dest = path.join(COVER_DIR, `${songId}.jpg`);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 1024) return dest;
  const url = `https://y.gtimg.cn/music/photo_new/T002R800x800M000${albumMid}.jpg`;
  try {
    await downloadToFile(url, dest, fs);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 1024) return dest;
  } catch (e) { /* ignore */ }
  return '';
}

module.exports = { cacheSingerPhotos, cacheAlbumCover, listLocalPhotos, photoDir };
