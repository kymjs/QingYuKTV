// 负向路径回归检查：凭据无效、缺 ekey 时的行为（不应崩溃，应给出明确中文原因）。
//
// 用法：
//   node tests/tools/negative-check.js http://127.0.0.1:18083
//
// 前提：容器已启动、且已通过 e2e-check.js 粘贴过至少一条 ekey（否则用例会
// 因为"本来就没有 ekey"而无法区分是哪条路径失败）。

const BASE = process.argv[2] || 'http://127.0.0.1:18083';
let cookie = '';

async function req(path, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  if (cookie) headers.Cookie = cookie;
  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.json);
  }
  const res = await fetch(BASE + path, Object.assign({}, opts, { headers }));
  const sc = res.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { data = text; }
  return { status: res.status, data, text };
}

function check(name, ok, detail) {
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  →  ' + detail : ''}`);
  if (!ok) process.exitCode = 1;
}

(async () => {
  // 先登录（会话是进程内的内存 token，每个脚本进程都要重新登录）
  let r = await req('/api/admin/session');
  if (!r.data.passwordSet) {
    await req('/api/admin/setup', { method: 'POST', json: { password: 'e2e-test-pass' } });
  } else {
    await req('/api/admin/login', { method: 'POST', json: { password: 'e2e-test-pass' } });
  }

  // 用错误的 authst 测试：应当返回明确的失败原因，而不是 500 或崩溃
  r = await req('/api/admin/qqm/credentials/test', {
    method: 'POST',
    json: {
      uin: '10000', authst: 'THIS_IS_NOT_A_REAL_TOKEN',
      mid: '0039MnYb0qxYhV', resFilename: 'O4M0001oKbZM0vSt49.mgg',
    },
  });
  check('无效 authst 返回可读错误（不是 500）', r.status === 200 && r.data && r.data.ok === false,
    r.status + ' / ' + (r.data && r.data.error ? r.data.error : r.text));

  // 清空粘贴的 ekey，制造"完全没有 ekey"的局面
  r = await req('/api/admin/qqm/ekeys', { method: 'DELETE' });
  check('清空粘贴的 ekey', r.status === 200, r.text);

  // 强制重解：应落到 no_ekey 状态并写明原因
  r = await req('/api/admin/qqm/decrypt', { method: 'POST', json: { force: true } });
  check('无凭据强制重解不返回 500', r.status === 200, r.text);
  const jobId = r.data && r.data.data ? r.data.data.jobId : null;
  if (jobId) {
    let job = null;
    for (let i = 0; i < 40; i++) {
      await new Promise(res => setTimeout(res, 500));
      const jr = await req('/api/admin/qqm/jobs/' + jobId);
      job = jr.data && jr.data.data;
      if (job && (job.state === 'done' || job.state === 'failed')) break;
    }
    check('无凭据时任务以失败原因收尾', !!job && job.state === 'done',
      job ? JSON.stringify(job).slice(0, 260) : '无');
    check('失败原因写入台账', !!(job && job.errors && job.errors[0] && job.errors[0].error),
      job && job.errors && job.errors[0] ? job.errors[0].error : '');
  }

  // 服务端整体还活着
  r = await req('/api/stats');
  check('服务仍然正常响应', r.status === 200, r.text);
})().catch(e => { console.error('负向检查脚本异常:', e); process.exit(1); });
