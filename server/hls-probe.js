const { execFileSync } = require('child_process');

function hasRealVideoStream(filepath) {
  try {
    const out = execFileSync('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_name:stream_disposition=attached_pic',
      '-of', 'json',
      filepath,
    ], { timeout: 15000 }).toString();
    const stream = (JSON.parse(out).streams || [])[0];
    if (!stream) return false;
    if (stream.disposition && Number(stream.disposition.attached_pic) === 1) return false;
    const codec = String(stream.codec_name || '').toLowerCase();
    if (['mjpeg', 'png', 'bmp', 'gif', 'webp'].includes(codec)) return false;
    return !!codec;
  } catch (e) {
    return false;
  }
}

module.exports = { hasRealVideoStream };
