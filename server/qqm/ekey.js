// 向 QQ 音乐官方接口换取 ekey（加密资源的解密密钥）。
//
// 端点: POST https://u.y.qq.com/cgi-bin/musicu.fcg
// 模块: music.vkey.GetEVkey / CgiGetEVkey
//
// 关键点（都是踩过坑的硬约束，不要随便改）：
//   - filename 必须带 .mgg/.mflac/.mmp4 扩展名，且必须与 footer 里存的
//     资源文件名完全一致，否则返回的 ekey 为空；
//   - songtype 必须是 1（加密资源）；
//   - comm.authst 是登录令牌，没有它/过期了，接口会返回 retcode=0 但 ekey 为空，
//     所以"拿到响应"不等于"拿到 ekey"，必须检查 ekey 字段本身；
//   - filename/songmid 都是数组，可以一次请求换一批 ekey。

const https = require('https');
const log = require('../logger');

const API_URL = 'u.y.qq.com';
const API_PATH = '/cgi-bin/musicu.fcg';
const USER_AGENT = 'QQMusic/20 KTVDecrypt';

// 一次最多带多少首歌去换 ekey（接口对数组长度没有明确上限，保守取值）。
const MAX_BATCH = 50;

class EkeyError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'EkeyError';
    this.code = code || 'EKEY_FAILED';
  }
}

// 发一个 HTTPS POST，返回解析后的 JSON。
function postJson(host, path, payload, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = https.request({
      host,
      path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': body.length,
        'User-Agent': USER_AGENT,
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (!text) return reject(new EkeyError('QQ 音乐接口返回了空响应', 'EMPTY_RESPONSE'));
        try {
          resolve(JSON.parse(text));
        } catch (e) {
          reject(new EkeyError(`QQ 音乐接口返回的不是合法 JSON: ${text.slice(0, 200)}`, 'BAD_JSON'));
        }
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new EkeyError('连接 QQ 音乐接口超时', 'TIMEOUT'));
    });
    req.on('error', e => {
      if (e instanceof EkeyError) return reject(e);
      reject(new EkeyError(`无法连接 QQ 音乐接口: ${e.message}`, 'NETWORK'));
    });
    req.end(body);
  });
}

// 构造 GetEVkey 请求体。单独拆出来是为了能对请求结构做单元测试
// （filename 必须带扩展名、songtype 必须是 1、comm.authst 要带上）。
function buildEkeyPayload(items, credentials, platform = '27') {
  const chunk = items || [];
  return {
    comm: {
      authst: credentials.authst || '',
      ct: '19',
      cv: '1859',
      uin: credentials.uin || '0',
      tmeLoginType: credentials.loginType || '3',
    },
    req_1: {
      module: 'music.vkey.GetEVkey',
      method: 'CgiGetEVkey',
      param: {
        filename: chunk.map(it => it.resFilename),
        guid: '10000',
        songmid: chunk.map(it => it.mid),
        songtype: chunk.map(() => 1),
        uin: credentials.uin || '0',
        loginflag: 1,
        platform: String(platform || '27'),
        ctx: 1,
      },
    },
  };
}

// 把请求/响应对齐成每个文件一条结果。
// 返回 [{ mid, resFilename, ekey, ok, error }]
async function fetchEkeys(items, credentials, platform = '27') {
  const list = (items || []).filter(it => it && it.mid && it.resFilename);
  if (!list.length) return [];

  const results = [];
  for (let start = 0; start < list.length; start += MAX_BATCH) {
    const chunk = list.slice(start, start + MAX_BATCH);
    const payload = buildEkeyPayload(chunk, credentials, platform);

    let response;
    try {
      response = await postJson(API_URL, API_PATH, payload);
    } catch (e) {
      // 网络层面的失败对整批都成立，逐条标记后返回，让调用方决定是否中止。
      for (const it of chunk) {
        results.push({ ...it, ekey: null, ok: false, error: e.message, code: e.code });
      }
      return results;
    }

    const req1 = response.req_1 || {};
    const data = req1.data || {};
    const midinfo = Array.isArray(data.midurlinfo) ? data.midurlinfo : [];

    if (req1.code !== 0 && req1.code !== undefined) {
      const msg = `QQ 音乐接口返回错误 (code=${req1.code})：${data.msg || req1.msg || '未知原因'}`;
      for (const it of chunk) {
        results.push({ ...it, ekey: null, ok: false, error: msg, code: 'API_ERROR' });
      }
      continue;
    }

    chunk.forEach((it, i) => {
      const info = midinfo[i] || {};
      const ekey = typeof info.ekey === 'string' ? info.ekey.trim() : '';
      if (ekey) {
        results.push({ ...it, ekey, ok: true, error: null });
        return;
      }
      // 拿不到 ekey 的原因基本就三类：凭据过期/无权限、权限不足、接口异常。
      const retcode = data.retcode;
      let error;
      if (retcode === 405 || retcode === 1002) {
        error = 'authst 已失效或无权限：请重新登录 QQ 音乐客户端（服务端会自动重新提取登录态）';
      } else if (retcode !== undefined && retcode !== 0) {
        error = `QQ 音乐未返回 ekey（retcode=${retcode}）：可能是账号权限不足或该资源已下架`;
      } else {
        error = 'QQ 音乐未返回 ekey：可能是登录态已过期（重新登录 QQ 音乐客户端即可），或该曲目需要额外的播放权限';
      }
      results.push({ ...it, ekey: null, ok: false, error, code: 'NO_EKEY' });
    });
  }
  return results;
}

// 只取一把 ekey（测试凭据是否可用时用）。
async function fetchOneEkey(mid, resFilename, credentials, platform = '27') {
  const list = await fetchEkeys([{ mid, resFilename }], credentials, platform);
  return list[0] || { mid, resFilename, ekey: null, ok: false, error: '未发起请求' };
}

module.exports = { fetchEkeys, fetchOneEkey, buildEkeyPayload, EkeyError, MAX_BATCH };
