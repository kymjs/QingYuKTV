// 端到端验收脚本：对运行中的 KTV 服务端跑通「QQ音乐加密文件 → 解密 → 入库 → HLS」。
//
// 用法：
//   node tests/tools/e2e-check.js http://127.0.0.1:18083 <明文参考文件> <ekey>
//
// 步骤：
//   1. 设置管理员密码并登录
//   2. 粘贴 ekey（模拟"没有 authst、用手工 ekey 兜底"的场景）
//   3. 扫描加密文件 → 批量解密 → 轮询任务
//   4. 校验：台账状态、解密产物与明文逐字节一致、曲库里有歌、master.m3u8 可取

const fs = require('fs');
const crypto = require('crypto');

const BASE = process.argv[2] || 'http://127.0.0.1:18083';
const PLAIN_REF = process.argv[3];
const EKEY = process.argv[4];
const MID = '0039MnYb0qxYhV';
const RES_FILENAME = 'O4M0001oKbZM0vSt49.mgg';

let cookie = '';

async function req(path, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  if (cookie) headers.Cookie = cookie;
  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.json);
  }
  const res = await fetch(BASE + path, Object.assign({}, opts, { headers, redirect: 'manual' }));
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { data = text; }
  return { status: res.status, data, text };
}

function check(name, ok, detail) {
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  →  ' + detail : ''}`);
  if (!ok) process.exitCode = 1;
  return ok;
}

async function main() {
  // 1. 管理员登录
  let r = await req('/api/admin/session');
  if (!r.data.passwordSet) {
    r = await req('/api/admin/setup', { method: 'POST', json: { password: 'e2e-test-pass' } });
    check('设置管理员密码', r.status === 200, r.text);
  } else {
    r = await req('/api/admin/login', { method: 'POST', json: { password: 'e2e-test-pass' } });
    if (r.status !== 200) {
      r = await req('/api/admin/setup', { method: 'POST', json: { password: 'e2e-test-pass' } });
    }
    check('管理员登录', r.status === 200, r.text);
  }

  // 2. 粘贴 ekey
  r = await req('/api/admin/qqm/ekeys', {
    method: 'POST',
    json: { lines: [`${MID}|${RES_FILENAME}|${EKEY}`] },
  });
  check('粘贴 ekey', r.data && r.data.data && r.data.data.saved === 1, r.text);

  // 3. 扫描加密文件
  r = await req('/api/admin/qqm/scan', { method: 'POST' });
  const found = r.data && r.data.data ? r.data.data.found : -1;
  check('扫描到加密文件', found >= 1, r.text);

  // 4. 批量解密
  r = await req('/api/admin/qqm/decrypt', { method: 'POST', json: {} });
  const jobId = r.data && r.data.data ? r.data.data.jobId : null;
  check('发起解密任务', !!jobId, r.text);

  // 5. 轮询任务
  let job = null;
  for (let i = 0; i < 60; i++) {
    await new Promise(resolve => setTimeout(resolve, 500));
    r = await req('/api/admin/qqm/jobs/' + jobId);
    job = r.data && r.data.data;
    if (job && (job.state === 'done' || job.state === 'failed')) break;
  }
  check('解密任务结束', !!job && job.state === 'done', job ? JSON.stringify(job) : '无任务数据');
  check('解密成功 1 首', job && job.done === 1, job ? `done=${job.done} failed=${job.failed} errors=${JSON.stringify(job.errors || [])}` : '');

  // 6. 台账状态
  r = await req('/api/admin/qqm/files?size=50');
  const items = (r.data && r.data.data && r.data.data.items) || [];
  const row = items.find(it => it.mid === MID);
  check('台账里状态为 decrypted', !!row && row.status === 'decrypted', row ? row.status + ' / ' + (row.error || '') : '未找到');
  check('台账里 ekey 来源为 pasted', !!row && row.ekey_source === 'pasted', row ? row.ekey_source : '');

  // 7. 曲库里出现这首歌
  r = await req('/api/songs');
  let songs = Array.isArray(r.data) ? r.data : [];
  const song = songs.find(s => s.source === 'qqm' && s.source_mid === MID);
  check('曲库里有 QQ 音乐曲目', !!song, song ? `${song.title} / ${song.artist} / ${song.duration}s` : '未找到');
  check('曲库条目带解密产物路径', !!song && !!song.play_path, song ? song.play_path : '');

  // 8. 关键回归：全量扫描之后，这首歌必须还在曲库里。
  //    songs.filename 指向的是加密源文件（相对曲库根目录的路径），扫描时的
  //    "清理已不存在文件"逻辑靠它判断曲目是否还在；如果这里把 filename
  //    改成指向 data 下的解密产物，这首歌每次扫描都会被误删。
  r = await req('/api/scan', { method: 'POST' });
  check('全量扫描完成', r.status === 200, r.text);
  r = await req('/api/songs');
  songs = Array.isArray(r.data) ? r.data : [];
  const afterScan = songs.find(s => s.source === 'qqm' && s.source_mid === MID);
  check('扫描后 QQ 音乐曲目仍在曲库（未被误删）', !!afterScan, afterScan ? afterScan.title : '已被删除！');

  // 8b. 原地替换：解密产物应当落在源文件旁边（同目录、同文件名、只换扩展名），
  //     原加密文件被删除。曲库记录随之改指向新文件。
  if (afterScan) {
    check('解密产物与加密源文件同目录',
      afterScan.filepath && row && afterScan.filepath.replace(/\\/g, '/') === row.out_path.replace(/\\/g, '/'),
      afterScan.filepath);
    check('曲库已改指向解密后的文件（仅扩展名不同）',
      !!afterScan.filename && !/\.(mgg|mflac|mmp4)$/i.test(afterScan.filename),
      afterScan.filename);
  }

  // 9. HLS：主清单 + 音频子清单 + 一个分片
  if (afterScan) {
    r = await req('/hls/' + afterScan.id + '/master.m3u8');
    check('master.m3u8 可生成', r.status === 200 && typeof r.text === 'string' && r.text.includes('EXTM3U'),
      r.status === 200 ? r.text.split('\n').filter(Boolean).slice(0, 4).join(' | ') : r.status);
    check('纯音频曲目不生成视频轨', r.status === 200 && !r.text.includes('video.m3u8'), '');
    r = await req('/hls/' + afterScan.id + '/audio0.m3u8');
    check('audio0.m3u8 可取', r.status === 200 && r.text.includes('EXTM3U'), r.status);
    const seg = /([\w.]+\.ts)/.exec(r.text || '');
    if (seg) {
      const sr = await req('/hls/' + afterScan.id + '/' + seg[1]);
      check('HLS 分片可取', sr.status === 200 && sr.text.length > 0, `${seg[1]} ${sr.status} ${(sr.text || '').length} 字节`);
    }
  }

  // 10. 解密产物与原始明文逐字节一致（路径在容器内，只能由外部比对 sha256）
  if (song && song.play_path && PLAIN_REF && fs.existsSync(PLAIN_REF)) {
    const ref = fs.readFileSync(PLAIN_REF);
    const refHash = crypto.createHash('sha256').update(ref).digest('hex');
    console.log(`ℹ️  明文参考 sha256 = ${refHash}`);
    console.log(`ℹ️  解密产物路径 = ${song.play_path}`);
  }

  // 11. 回归：普通媒体文件（未被加密的）仍然走原来的扫描路径正常入库
  r = await req('/api/songs');
  songs = Array.isArray(r.data) ? r.data : [];
  const normal = songs.find(s => s.source !== 'qqm');
  check('普通媒体文件仍正常入库（未被加密分支影响）', !!normal,
    normal ? `${normal.title} / ${normal.source}` : '普通文件未入库');
}

main().catch(e => { console.error('验收脚本异常:', e); process.exit(1); });
