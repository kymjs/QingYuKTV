// 校验管理后台页面：内联 JS 语法 + 面板依赖的接口是否都存在。
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const HTML = path.join(__dirname, '..', '..', 'web', 'admin', 'index.html');
const html = fs.readFileSync(HTML, 'utf8');

const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
console.log('内联 script 数量: ' + scripts.length);
for (const [i, code] of scripts.entries()) {
  try {
    new vm.Script(code, { filename: 'inline-' + i + '.js' });
    console.log('OK 内联脚本 ' + (i + 1) + ' 语法正确（' + code.length + ' 字符）');
  } catch (e) {
    console.log('FAIL 内联脚本 ' + (i + 1) + ' 语法错误: ' + e.message);
    process.exitCode = 1;
  }
}

// 面板里用到的接口路径，逐个对照服务端实现
const used = [...html.matchAll(/['"`](\/api\/admin\/qqm\/[^'"`]*)['"`]/g)].map(m => m[1]);
const routes = [...new Set(used)].sort();
const serverCode = fs.readFileSync(
  path.join(__dirname, '..', '..', 'server', 'index.js'), 'utf8');

let missing = 0;
console.log('\n面板调用的接口与服务端路由对照：');
for (const r of routes) {
  const clean = r.split('?')[0];
  // 把末段的数字（歌曲 id / 任务 id）换成 :id
  const prefix = clean.replace(/\/[0-9]+$/, '/:id');
  const base = prefix.split('/:id')[0];
  const found = serverCode.indexOf("'" + prefix + "'") >= 0 ||
    (prefix.indexOf('/:id') >= 0 && serverCode.indexOf("'" + base + "/:id'") >= 0) ||
    serverCode.indexOf("'" + clean + "'") >= 0 ||
    // 前端用模板字符串拼 id：'/api/admin/qqm/jobs/' + jobId
    (clean.slice(-1) === '/' && serverCode.indexOf("'" + clean + ":id'") >= 0);
  console.log((found ? 'OK   ' : 'MISS ') + clean + '  ->  ' + prefix);
  if (!found) missing++;
}
if (missing) {
  console.log('\n有 ' + missing + ' 个路径未自动匹配到服务端路由，请人工确认');
  process.exitCode = 1;
} else {
  console.log('\n全部接口都能在服务端找到对应路由');
}
