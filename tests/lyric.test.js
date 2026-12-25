const test = require('node:test');
const assert = require('node:assert');
const { parseLyricText } = require('../server/qqm/lyric-parse');
const { scoreHit, normalize } = require('../server/qqm/search');
const { mvDurationCloseEnough } = require('../server/qqm/mv');

test('解析逐字 QRC 时间轴', () => {
  const raw = '[ti:测试]\n[1000,2000]你(1000,400)好(1400,600)\n[3000,1000]啊(3000,1000)';
  const parsed = parseLyricText(raw);
  assert.equal(parsed.format, 'qrc');
  assert.equal(parsed.lines.length, 2);
  assert.equal(parsed.lines[0].words.length, 2);
  assert.equal(parsed.lines[0].words[0].text, '你');
  assert.equal(parsed.lines[0].words[1].startMs, 1400);
});

test('整行 LRC 会拆成可填色的字', () => {
  const parsed = parseLyricText('[00:01.00]你好\n[00:03.00]世界');
  assert.equal(parsed.format, 'lrc');
  assert.equal(parsed.lines[0].words.length, 2);
  assert.equal(parsed.lines[0].startMs, 1000);
});

test('歌名匹配会忽略常见后缀', () => {
  assert.equal(normalize('侧脸_hires'), normalize('侧脸'));
  const score = scoreHit({ title: '成都', artist: '赵雷', mvVid: 'x' }, '成都', '赵雷');
  assert.ok(score >= 80);
});

test('MV 时长接近才算匹配成功', () => {
  assert.equal(mvDurationCloseEnough(240, 243), true);
  assert.equal(mvDurationCloseEnough(240, 280), false);
});
