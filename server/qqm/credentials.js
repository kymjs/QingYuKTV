// QQ 音乐登录凭据（uin + authst）与手工粘贴 ekey 的存取。
//
// 凭据有两条来源：
//   1. **自动提取**（Windows，本机部署时的默认方式）：服务跑在装了 QQ音乐
//      客户端的同一台机器上，可以直接从客户端进程内存里读出它每次请求用的
//      {"comm":{"authst":"...","uin":"..."}}。客户端自己会用 refreshKey 续期，
//      我们只是搭便车，因此 authst 过期时也能立刻拿到新的 —— 不用再手工粘贴。
//      实现见 ./authst.js。
//   2. **手工录入**：后台填 uin + authst。非 Windows 部署、或不想读进程内存时用。
//
// 安全说明：
//   - authst 存进 SQLite 的 settings 表（明文）。data 目录被拷走即等于
//     泄露登录态，所以支持"仅本次运行有效"模式（不落库，进程重启即失效）。
//   - authst / ekey 一律不写日志、不出现在接口响应里（测试接口只回前 12 位）。

const db = require('../db');
const authstExtractor = require('./authst');

// authst 有效期约 22 小时（QQ 音乐客户端会自己用 refreshKey 刷新，
// 但服务端拿不到 refreshKey，所以过期后只能人工重新录入）。
const AUTHST_TTL_MS = 22 * 60 * 60 * 1000;

const KEY_UIN = 'qqm_uin';
const KEY_AUTHST = 'qqm_authst';
const KEY_AUTHST_AT = 'qqm_authst_at';
const KEY_PLATFORM = 'qqm_platform';
const KEY_PERSIST_EKEY = 'qqm_persist_ekey';
const KEY_LOGIN_TYPE = 'qqm_login_type';
// 是否启用"从本机 QQ音乐 客户端自动提取登录态"。
// 默认：Windows 上开，其它平台关（那些平台根本没有进程内存可读）。
const KEY_AUTO_AUTHST = 'qqm_auto_authst';
// 自动提取到的客户端 comm 参数（仅作记录/诊断，不回显给前端）。
const KEY_AUTO_META = 'qqm_auto_meta';
// 自动提取的运行状态：来源、上次尝试时间、上次错误。
const KEY_AUTO_SOURCE = 'qqm_auto_source';
const KEY_AUTO_AT = 'qqm_auto_at';
const KEY_AUTO_ERROR = 'qqm_auto_error';

function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setSetting(key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, value == null ? null : String(value));
}

// 自动提取开关。Windows 上默认开启，用户可以在后台关掉。
function isAutoEnabled() {
  const raw = getSetting(KEY_AUTO_AUTHST);
  if (raw === null || raw === undefined || raw === '') {
    return authstExtractor.isSupported();
  }
  return raw === '1';
}

function setAutoEnabled(enabled) {
  setSetting(KEY_AUTO_AUTHST, enabled ? '1' : '0');
}

// 读取当前凭据状态（不包含明文 authst 的回显，只在内部使用时给出）。
function getCredentials() {
  const authst = getSetting(KEY_AUTHST) || '';
  const savedAt = Number(getSetting(KEY_AUTHST_AT)) || 0;
  const ageMs = savedAt ? Date.now() - savedAt : 0;
  const autoMeta = (() => {
    try { return JSON.parse(getSetting(KEY_AUTO_META) || '{}'); }
    catch (e) { return {}; }
  })();
  return {
    uin: getSetting(KEY_UIN) || '',
    authst,
    loginType: getSetting(KEY_LOGIN_TYPE) || '3',
    platform: getSetting(KEY_PLATFORM) || '27',
    persistEkey: getSetting(KEY_PERSIST_EKEY) !== '0',
    savedAt,
    ageHours: savedAt ? Math.round((ageMs / 3600000) * 10) / 10 : 0,
    expired: !authst || (ageMs > AUTHST_TTL_MS),
    // 自动提取相关（给后台页面展示用，不含任何敏感值）
    auto: {
      enabled: isAutoEnabled(),
      supported: authstExtractor.isSupported(),
      source: getSetting(KEY_AUTO_SOURCE) || '',
      lastAttemptAt: Number(getSetting(KEY_AUTO_AT)) || 0,
      lastError: getSetting(KEY_AUTO_ERROR) || '',
      lastProcess: autoMeta.process || '',
      lastUin: autoMeta.uin || '',
    },
  };
}

// 是否具备"用 authst 自动换 ekey"的条件。
function hasUsableCredentials() {
  const c = getCredentials();
  return !!(c.authst && c.uin);
}

// 保存凭据。authst 传空字符串表示"不落库、仅本次运行有效"。
function saveCredentials({ uin, authst, platform, loginType, persistEkey }) {
  const current = getCredentials();
  const nextUin = (uin === undefined || uin === null) ? current.uin : String(uin).trim();
  const nextAuthst = (authst === undefined || authst === null) ? current.authst : String(authst).trim();

  if (!nextUin) throw new Error('QQ 号(uin)不能为空');
  if (!nextAuthst) throw new Error('authst 不能为空');

  setSetting(KEY_UIN, nextUin);
  setSetting(KEY_AUTHST, nextAuthst);
  setSetting(KEY_AUTHST_AT, Date.now());
  if (platform) setSetting(KEY_PLATFORM, String(platform));
  if (loginType) setSetting(KEY_LOGIN_TYPE, String(loginType));
  if (persistEkey !== undefined && persistEkey !== null) {
    setSetting(KEY_PERSIST_EKEY, persistEkey ? '1' : '0');
  }
  // 手工录入的凭据标记为 manual，这样后台能区分它和自动提取来的。
  setSetting(KEY_AUTO_SOURCE, 'manual');
  setSetting(KEY_AUTO_ERROR, '');
  return getCredentials();
}

// 清除凭据（连同可选的粘贴 ekey）。
//
// 如果当前存的凭据来自"本机自动提取"，清除的同时会把自动提取也关掉 ——
// 否则下一次解密任务立刻又把它捞回来，用户会觉得"清除"没生效。
function clearCredentials({ clearEkeys = false, disableAuto = null } = {}) {
  const fromLocal = getSetting(KEY_AUTO_SOURCE) === 'local-client';
  setSetting(KEY_UIN, '');
  setSetting(KEY_AUTHST, '');
  setSetting(KEY_AUTHST_AT, '');
  setSetting(KEY_AUTO_ERROR, '');
  setSetting(KEY_AUTO_SOURCE, '');
  if (disableAuto === null) disableAuto = fromLocal;
  if (disableAuto) setAutoEnabled(false);
  if (clearEkeys) clearEkeys_();
  return getCredentials();
}

// ---------- 自动提取（本机 QQ音乐 客户端） ----------

// 从本机 QQ音乐 客户端提取登录态并存进 settings。
//
// 返回 { ok, changed, error, ... }：
//   ok     —— 提取是否成功（成功不代表之前存的变了）
//   changed—— 存进去的凭据与之前是否不同（变了说明客户端续期过）
//   error  —— 失败原因（中文，可直接展示给用户）
//
// 只在"自动提取"开着的时候才会真的去扫描进程。
async function refreshFromLocalClient({ force = false } = {}) {
  if (!isAutoEnabled()) {
    return { ok: false, changed: false, error: '自动提取未启用' };
  }
  const result = await authstExtractor.extract({ force });
  setSetting(KEY_AUTO_AT, Date.now());

  if (!result.ok) {
    const message = result.message || '自动提取失败';
    setSetting(KEY_AUTO_ERROR, message);
    return { ok: false, changed: false, error: message, code: result.code };
  }

  const current = getCredentials();
  const changed = current.authst !== result.authst || current.uin !== result.uin;

  setSetting(KEY_UIN, result.uin);
  setSetting(KEY_AUTHST, result.authst);
  setSetting(KEY_AUTHST_AT, Date.now());
  setSetting(KEY_AUTO_SOURCE, 'local-client');
  setSetting(KEY_AUTO_ERROR, '');
  setSetting(KEY_AUTO_META, JSON.stringify({
    process: result.process || '',
    pid: result.pid || 0,
    uin: result.uin,
    ct: result.ct || '',
    cv: result.cv || '',
    loginType: result.loginType || '',
    guid: result.guid || '',
  }));

  // 客户端的 comm 参数一并采纳：那是它真正发出去的请求头，
  // 比我们硬编码的默认值更贴近真实客户端。
  if (result.loginType) setSetting(KEY_LOGIN_TYPE, String(result.loginType));

  return {
    ok: true,
    changed,
    uin: result.uin,
    process: result.process || '',
    error: null,
  };
}

// 确保凭据是"可用且新鲜"的。
//
// 解密任务在换 ekey 之前会调它：如果凭据缺失或过期，而自动提取又开着，
// 就先去本机 QQ音乐 客户端捞一份新的。这样 authst 过期不再需要人工干预。
//
// 返回 { ok, refreshed, error }。
async function ensureFreshCredentials({ force = false } = {}) {
  const current = getCredentials();
  const usable = !!(current.authst && current.uin);
  if (usable && !current.expired && !force) {
    return { ok: true, refreshed: false, error: null };
  }
  if (!isAutoEnabled()) {
    return {
      ok: usable && !current.expired,
      refreshed: false,
      error: usable ? null : '缺少 QQ音乐 登录凭据',
    };
  }
  const result = await refreshFromLocalClient({ force });
  return { ok: result.ok, refreshed: result.ok && result.changed, error: result.error };
}

// ---------- 粘贴的 ekey ----------

// 一行三种常见写法都兼容：
//   <mid>|<资源文件名>|<ekey>
//   <mid>=<资源文件名>=<ekey>
//   <资源文件名>|<ekey>            （没有 mid 时只按资源名匹配）
function parseEkeyLine(line) {
  const text = String(line || '').trim();
  if (!text) return null;
  const parts = text.split(/[|\t]/).map(s => s.trim()).filter(s => s.length);
  if (parts.length >= 3) {
    return { mid: parts[0], resFilename: parts[1], ekey: parts.slice(2).join('|') };
  }
  if (parts.length === 2) {
    const [a, b] = parts;
    // 资源文件名一定带 .mgg/.mflac/.mmp4 后缀，据此区分哪一段是 mid。
    if (/\.(mgg|mflac|mmp4)$/i.test(a)) return { mid: '', resFilename: a, ekey: b };
    if (/\.(mgg|mflac|mmp4)$/i.test(b)) return { mid: a, resFilename: b, ekey: '' };
    return null;
  }
  // 单段：只可能是 ekey 本身，没有可定位信息
  return { mid: '', resFilename: '', ekey: parts[0] };
}

// 批量保存粘贴的 ekey。返回 { saved, skipped, errors }。
function saveEkeys(lines) {
  const list = Array.isArray(lines) ? lines : String(lines || '').split(/\r?\n/);
  const stmt = db.prepare(
    'INSERT INTO qqm_ekeys (mid, res_filename, ekey) VALUES (?, ?, ?) ' +
    'ON CONFLICT(mid, res_filename) DO UPDATE SET ekey = excluded.ekey, added_at = CURRENT_TIMESTAMP'
  );
  let saved = 0;
  let skipped = 0;
  const errors = [];
  list.forEach((raw, index) => {
    if (!String(raw || '').trim()) return;
    const parsed = parseEkeyLine(raw);
    if (!parsed || !parsed.ekey) {
      skipped++;
      errors.push(`第 ${index + 1} 行格式无法识别`);
      return;
    }
    stmt.run(parsed.mid || '*', parsed.resFilename || '*', parsed.ekey);
    saved++;
  });
  return { saved, skipped, errors };
}

// 按 (mid, 资源文件名) 查 ekey；找不到时退化为按资源文件名查。
function findEkey(mid, resFilename) {
  const exact = db.prepare('SELECT ekey FROM qqm_ekeys WHERE mid = ? AND res_filename = ?').get(mid, resFilename);
  if (exact) return exact.ekey;
  const byName = db.prepare("SELECT ekey FROM qqm_ekeys WHERE res_filename = ? AND mid = '*'").get(resFilename);
  if (byName) return byName.ekey;
  const byMid = db.prepare("SELECT ekey FROM qqm_ekeys WHERE mid = ? AND res_filename = '*'").get(mid);
  if (byMid) return byMid.ekey;
  return null;
}

function listEkeys() {
  return db.prepare('SELECT mid, res_filename, ekey, added_at FROM qqm_ekeys ORDER BY added_at DESC').all();
}

function clearEkeys_() {
  db.prepare('DELETE FROM qqm_ekeys').run();
}

module.exports = {
  AUTHST_TTL_MS,
  getCredentials,
  hasUsableCredentials,
  saveCredentials,
  clearCredentials,
  isAutoEnabled,
  setAutoEnabled,
  refreshFromLocalClient,
  ensureFreshCredentials,
  saveEkeys,
  parseEkeyLine,
  findEkey,
  listEkeys,
  clearEkeys: clearEkeys_,
  getSetting,
  setSetting,
};
