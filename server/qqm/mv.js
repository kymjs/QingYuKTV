const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { postMusicu, comm, downloadToFile } = require('./client');
const { MV_CACHE_DIR, ensureDir } = require('../paths');

function probeDurationSec(filepath) {
  try {
    const out = execFileSync('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', filepath,
    ], { timeout: 20000 }).toString().trim();
    const n = parseFloat(out);
    return Number.isFinite(n) ? n : 0;
  } catch (e) {
    return 0;
  }
}

function pickMvUrl(entry) {
  if (!entry) return '';
  const mp4 = Array.isArray(entry.mp4) ? entry.mp4 : [];
  const ranked = mp4
    .filter(item => item && (item.freeflow_url || (item.url && item.url.length)))
    .sort((a, b) => (Number(b.filetype) || 0) - (Number(a.filetype) || 0));
  for (const item of ranked) {
    const urls = []
      .concat(item.freeflow_url || [])
      .concat(item.url || []);
    const httpsUrl = urls.find(u => typeof u === 'string' && /^https?:\/\//.test(u));
    if (httpsUrl) return httpsUrl;
  }
  const hls = Array.isArray(entry.hls) ? entry.hls : [];
  for (const item of hls) {
    const urls = [].concat((item && item.freeflow_url) || []).concat((item && item.url) || []);
    const hit = urls.find(u => typeof u === 'string' && /^https?:\/\//.test(u));
    if (hit) return hit;
  }
  return '';
}

async function resolveMvUrl(vid) {
  const json = await postMusicu({
    comm: comm(),
    req_0: {
      module: 'music.stream.MvUrlProxy',
      method: 'GetMvUrls',
      param: {
        vids: [vid],
        request_type: 10001,
        addrtype: 3,
        format: 264,
      },
    },
  });
  const data = ((((json || {}).req_0 || {}).data) || {})[vid] || {};
  return pickMvUrl(data);
}

async function cacheMv(songId, vid) {
  if (!vid) {
    const err = new Error('这首歌没有 MV');
    err.code = 'MV_MISSING';
    throw err;
  }
  ensureDir(MV_CACHE_DIR);
  const url = await resolveMvUrl(vid);
  if (!url) {
    const err = new Error('没有可用的 MV 地址');
    err.code = 'MV_MISSING';
    throw err;
  }
  const dest = path.join(MV_CACHE_DIR, `${songId}.mp4`);
  const tmp = dest + '.tmp';
  await downloadToFile(url, tmp, fs);
  if (!fs.existsSync(tmp) || fs.statSync(tmp).size < 1024) {
    try { fs.rmSync(tmp, { force: true }); } catch (e) { /* ignore */ }
    throw new Error('MV 下载结果为空');
  }
  fs.renameSync(tmp, dest);
  return { path: dest, duration: Math.round(probeDurationSec(dest)), vid };
}

function mvDurationCloseEnough(songDuration, mvDuration) {
  if (!songDuration || !mvDuration) return true;
  const diff = Math.abs(Number(songDuration) - Number(mvDuration));
  return diff <= 8 || diff / Math.max(songDuration, mvDuration) <= 0.08;
}

module.exports = { cacheMv, resolveMvUrl, probeDurationSec, mvDurationCloseEnough };
