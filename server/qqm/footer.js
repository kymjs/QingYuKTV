// 解析 musicex 格式文件（.mgg / .mflac / .mmp4）的尾部 footer。
//
// 文件结构：
//   [ 音频密文 ][ footer(192 字节起) ]
//
// footer 固定布局（按 qmunlock 的 Rust 实现对齐）：
//   +0x00  uint32 LE  footer 总长度（192）
//   +0x0C  UTF-16LE  song_mid（如 0039MnYb0qxYhV，最多 30 个字符）
//   +0x48  UTF-16LE  资源文件名（如 O4M0001oKbZM0vSt49.mgg，含扩展名）
//   末尾 8 字节      magic = "musicex\0"
//
// footer 里这两段是后续一切工作的基础：song_mid 用来查曲名/歌手，
// 资源文件名用来向 QQ 音乐换 ekey（必须原样传回去，否则拿不到 ekey）。

const fs = require('fs');

const MAGIC = 'musicex\0';
const MIN_FOOTER_SIZE = 192;
const VALID_EXT = ['.mgg', '.mflac', '.mmp4'];

class NotMusicExError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NotMusicExError';
  }
}

// 从 footer 缓冲区里读一个以 \0 结尾的 UTF-16LE 字段。
function utf16Field(data, start, length) {
  if (start + length > data.length) {
    throw new NotMusicExError('musicex footer 字段越界');
  }
  let out = '';
  for (let i = start; i + 1 < start + length; i += 2) {
    const code = data.readUInt16LE(i);
    if (code === 0) break;
    out += String.fromCharCode(code);
  }
  return out;
}

// 解析 footer 缓冲区（已读出完整的 footer 字节）。
function parseFooterBuffer(footer) {
  if (footer.length < MIN_FOOTER_SIZE) {
    throw new NotMusicExError('文件太小，不是有效的 musicex 文件');
  }
  if (footer.subarray(footer.length - 8).toString('latin1') !== MAGIC) {
    throw new NotMusicExError('文件尾部不是 musicex 格式');
  }
  const songMid = utf16Field(footer, 0x0c, 60);
  const resFilename = utf16Field(footer, 0x48, 68);
  if (!songMid || !resFilename) {
    throw new NotMusicExError('musicex footer 缺少歌曲 MID 或资源文件名');
  }
  const lower = resFilename.toLowerCase();
  if (!VALID_EXT.some(ext => lower.endsWith(ext))) {
    throw new NotMusicExError(`musicex footer 的资源文件名扩展名非法: ${resFilename}`);
  }
  return {
    songMid,
    resFilename,
    // 资源文件名里的扩展名决定原始容器：.mgg=OGG / .mflac=FLAC / .mmp4=M4A
    srcFormat: lower.slice(lower.lastIndexOf('.') + 1),
  };
}

// 从磁盘上的文件解析 footer。
// 返回 { songMid, resFilename, srcFormat, audioLength, fileSize }
function parseFile(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch (e) {
    throw new NotMusicExError(`无法打开文件: ${e.message}`);
  }
  try {
    const fileSize = fs.fstatSync(fd).size;
    if (fileSize < MIN_FOOTER_SIZE) {
      throw new NotMusicExError('文件太小，不是有效的 musicex 文件');
    }
    const trailer = Buffer.alloc(16);
    fs.readSync(fd, trailer, 0, 16, fileSize - 16);
    if (trailer.subarray(8).toString('latin1') !== MAGIC) {
      throw new NotMusicExError('文件尾部不是 musicex 格式');
    }
    const footerSize = trailer.readUInt32LE(0);
    if (footerSize < MIN_FOOTER_SIZE || footerSize > fileSize) {
      throw new NotMusicExError('musicex footer 长度非法');
    }
    const footer = Buffer.alloc(footerSize);
    fs.readSync(fd, footer, 0, footerSize, fileSize - footerSize);
    const info = parseFooterBuffer(footer);
    return {
      ...info,
      audioLength: fileSize - footerSize,
      fileSize,
    };
  } finally {
    fs.closeSync(fd);
  }
}

// 判断一个文件是不是 musicex 加密文件（只看尾部 magic，不读整个 footer）。
function isMusicEx(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size < MIN_FOOTER_SIZE) return false;
    const fd = fs.openSync(filePath, 'r');
    try {
      const tail = Buffer.alloc(8);
      fs.readSync(fd, tail, 0, 8, stat.size - 8);
      return tail.toString('latin1') === MAGIC;
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    return false;
  }
}

module.exports = { parseFile, parseFooterBuffer, isMusicEx, NotMusicExError, MAGIC, VALID_EXT };
