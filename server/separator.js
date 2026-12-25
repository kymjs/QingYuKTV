const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { SEPARATOR_VENV, STEM_DIR, ensureDir } = require('./paths');
const log = require('./logger');

function pythonPath() {
  if (process.env.SEPARATOR_PYTHON && fs.existsSync(process.env.SEPARATOR_PYTHON)) {
    return process.env.SEPARATOR_PYTHON;
  }
  const venvPy = path.join(SEPARATOR_VENV, 'Scripts', 'python.exe');
  if (fs.existsSync(venvPy)) return venvPy;
  const unixPy = path.join(SEPARATOR_VENV, 'bin', 'python');
  if (fs.existsSync(unixPy)) return unixPy;
  return '';
}

function isReady() {
  return !!pythonPath();
}

function stemOutputPath(songId) {
  return path.join(STEM_DIR, String(songId), 'accompaniment.flac');
}

function separateSong(songId, inputPath) {
  return new Promise((resolve, reject) => {
    const py = pythonPath();
    if (!py) {
      const err = new Error('分离环境尚未安装');
      err.code = 'SEPARATOR_MISSING';
      reject(err);
      return;
    }
    if (!inputPath || !fs.existsSync(inputPath)) {
      reject(new Error('原唱文件不存在'));
      return;
    }
    const outPath = stemOutputPath(songId);
    ensureDir(path.dirname(outPath));
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 1024) {
      resolve(outPath);
      return;
    }
    const script = path.join(__dirname, 'separator', 'separate.py');
    const child = spawn(py, [script, '--input', inputPath, '--output', outPath], {
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', d => { stderr += d.toString(); if (stderr.length > 4000) stderr = stderr.slice(-4000); });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 1024) {
        log.info('STEM', `伴奏分离完成 id=${songId}`);
        resolve(outPath);
      } else {
        reject(new Error(stderr.trim() || ('分离进程退出码 ' + code)));
      }
    });
  });
}

module.exports = { isReady, pythonPath, separateSong, stemOutputPath };
