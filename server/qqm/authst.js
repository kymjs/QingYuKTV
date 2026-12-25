// 从本机运行的 QQ音乐 客户端进程里自动提取登录态（authst + uin）。
//
// 为什么需要这个：authst 是 QQ音乐 服务端签发的登录令牌，有效期约 22 小时。
// 服务端拿不到 QQ音乐 客户端的刷新凭据，所以令牌一过期就只能让人手工重新
// 录入 —— 这是这套解密功能最大的运维痛点。
//
// 现在服务跑在本机（不再是 Docker 容器），而且 QQ音乐 客户端就装在同一台机器上，
// 于是服务端可以像官方客户端那样，直接从客户端进程内存里把登录态读出来：
//   - 客户端每次请求都会把 {"comm":{"authst":"...","uin":"...",...}} 组装好，
//     这段请求头就躺在它的内存里；
//   - 读出来之后，authst 过期了也能立刻从客户端拿到新的 —— 客户端自己会用
//     refreshKey 续期，我们只是搭个便车。
//
// 读取方式是**只读**的：不注入、不 hook、不改写客户端任何状态，只用
// PROCESS_VM_READ 把内存读出来做正则匹配。
//
// 跨平台：只有 Windows 能这么干（进程内存是 Windows 特有概念）。其它平台上
// 本模块直接返回"不支持"，服务端回落到手工录入 authst 的老路���。

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const SCRIPT_PATH = path.join(__dirname, 'win-authst.ps1');

// 扫描一次大约 1 秒。成功结果缓存 5 分钟；失败结果缓存 60 秒，
// 避免"QQ音乐 没开"时每次解密任务都去空转一遍。
const SUCCESS_TTL_MS = 5 * 60 * 1000;
const FAILURE_TTL_MS = 60 * 1000;

// 单次扫描的上限。正常 1 秒内就出结果，30 秒还没出来基本是卡住了。
const SCAN_TIMEOUT_MS = 30000;

// 当前进程是否为 64 位。QQ音乐 是 32 位程序，但进程内存读取不受影响，
// 这里只是留个记录，方便排查。
function isSupported() {
  return process.platform === 'win32';
}

// 缓存
let cache = { at: 0, result: null };

function now() {
  return Date.now();
}

function readCache() {
  if (!cache.result) return null;
  const ttl = cache.result.ok ? SUCCESS_TTL_MS : FAILURE_TTL_MS;
  if (now() - cache.at > ttl) return null;
  return cache.result;
}

// 解析脚本输出：脚本输出的是一行 base64 编码的 JSON。
function parseOutput(stdout) {
  const line = String(stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0];
  if (!line) return { ok: false, code: 'EMPTY_OUTPUT', message: '提取脚本没有输出' };
  let json;
  try {
    json = JSON.parse(Buffer.from(line, 'base64').toString('utf8'));
  } catch (e) {
    return { ok: false, code: 'BAD_OUTPUT', message: `无法解析提取结果: ${e.message}` };
  }
  return json;
}

// 从本机 QQ音乐 客户端提取登录态。
//
// 返回 { ok, authst, uin, ct, cv, loginType, guid, process, pid, code, message }
//   - ok=true 时 authst / uin 一定都有值
//   - ok=false 时 code 是失败分类：NO_PROCESS / PERMISSION / NOT_FOUND / ...
//
// 失败不会抛异常 —— 调用方自己决定怎么把失败展示给用户。
function extract({ force = false } = {}) {
  if (!isSupported()) {
    return Promise.resolve({
      ok: false,
      code: 'UNSUPPORTED_PLATFORM',
      message: '只有 Windows 才能从本机 QQ音乐 客户端自动提取登录态',
    });
  }
  if (!fs.existsSync(SCRIPT_PATH)) {
    return Promise.resolve({
      ok: false,
      code: 'SCRIPT_MISSING',
      message: `找不到提取脚本: ${SCRIPT_PATH}`,
    });
  }

  if (!force) {
    const cached = readCache();
    if (cached) return Promise.resolve(cached);
  }

  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT_PATH],
      { timeout: SCAN_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        let result;
        if (err && !stdout) {
          result = {
            ok: false,
            code: err.killed ? 'TIMEOUT' : 'PS_FAILED',
            message: err.killed
              ? `提取超时（${Math.round(SCAN_TIMEOUT_MS / 1000)} 秒）`
              : `提取脚本执行失败: ${(stderr || err.message || '').toString().trim().slice(0, 300)}`,
          };
        } else {
          result = parseOutput(stdout);
        }

        // 补齐字段，避免调用方到处判空
        if (!result.authst) result.authst = '';
        if (!result.uin) result.uin = '';
        if (!result.ct) result.ct = '';
        if (!result.cv) result.cv = '';
        if (!result.loginType) result.loginType = '';
        if (!result.guid) result.guid = '';

        // 只有 authst 与 uin 同时在手才算提取成功
        if (result.ok && (!result.authst || !result.uin)) {
          result = {
            ok: false,
            code: 'INCOMPLETE',
            message: '只取到了部分字段，无法用于换 ekey',
          };
        }

        cache = { at: now(), result };
        resolve(result);
      }
    );
  });
}

// 清掉缓存（拿到新的登录态后调用，或手动刷新时调用）。
function clearCache() {
  cache = { at: 0, result: null };
}

module.exports = {
  isSupported,
  extract,
  clearCache,
  parseOutput,
  SUCCESS_TTL_MS,
  FAILURE_TTL_MS,
  SCAN_TIMEOUT_MS,
};
