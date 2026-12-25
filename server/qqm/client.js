const https = require('https');
const http = require('http');
const { URL } = require('url');
const credentials = require('./credentials');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) QQMusic/20';

function request(url, { method = 'GET', headers = {}, body = null, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const lib = parsed.protocol === 'http:' ? http : https;
    const req = lib.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
      path: parsed.pathname + parsed.search,
      method,
      headers: Object.assign({
        'User-Agent': USER_AGENT,
        Referer: 'https://y.qq.com/',
      }, headers),
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          buffer: Buffer.concat(chunks),
        });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function getJson(url, timeoutMs) {
  const res = await request(url, { timeoutMs });
  const text = res.buffer.toString('utf8').replace(/^[^{[]+/, '');
  return JSON.parse(text);
}

async function postMusicu(payload, timeoutMs = 20000) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const res = await request('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    method: 'POST',
    timeoutMs,
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': body.length,
    },
    body,
  });
  return JSON.parse(res.buffer.toString('utf8'));
}

function comm(extra = {}) {
  let cred = { uin: '0', authst: '', loginType: '3' };
  try { cred = credentials.getCredentials(); } catch (e) { /* 测试环境可能还没建库 */ }
  return Object.assign({
    ct: 24,
    cv: 4747474,
    uin: cred.uin || '0',
    authst: cred.authst || '',
    tmeLoginType: cred.loginType || '3',
    format: 'json',
  }, extra);
}

async function downloadToFile(url, destPath, fs) {
  const res = await request(url, { timeoutMs: 600000 });
  if (res.status >= 300 && res.status < 400 && res.headers.location) {
    return downloadToFile(res.headers.location, destPath, fs);
  }
  if (res.status !== 200 || !res.buffer.length) {
    throw new Error('下载失败 HTTP ' + res.status);
  }
  fs.writeFileSync(destPath, res.buffer);
  return destPath;
}

module.exports = { request, getJson, postMusicu, comm, downloadToFile, USER_AGENT };
