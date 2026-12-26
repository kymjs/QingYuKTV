// 歌手拆分与按歌手归类。
//
// 运行（仓库根目录）：
//   node --test tests/artists.test.js

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const {
  splitArtists,
  songBelongsToArtist,
  listArtists,
  filterSongsByArtist,
} = require(path.join(__dirname, '..', 'server', 'artists'));

test('单歌手保持原名', () => {
  assert.deepStrictEqual(splitArtists('周杰伦'), ['周杰伦']);
  assert.deepStrictEqual(splitArtists('  林俊杰  '), ['林俊杰']);
});

test('QQ 音乐的斜杠合唱拆成多位歌手', () => {
  assert.deepStrictEqual(splitArtists('周杰伦 / 费玉清'), ['周杰伦', '费玉清']);
  assert.deepStrictEqual(
    splitArtists('周杰伦 / Lara梁心颐 / 杨瑞代'),
    ['周杰伦', 'Lara梁心颐', '杨瑞代']
  );
});

test('文件名里的空格下划线合唱也会拆开', () => {
  assert.deepStrictEqual(splitArtists('林俊杰 _ 周杰伦'), ['林俊杰', '周杰伦']);
  assert.deepStrictEqual(
    splitArtists('周杰伦 _ 蔡依林 _ F4'),
    ['周杰伦', '蔡依林', 'F4']
  );
});

test('名字本身带下划线的歌手不会被拆坏', () => {
  assert.deepStrictEqual(splitArtists('S_H_E'), ['S_H_E']);
  assert.deepStrictEqual(splitArtists('G_E_M_邓紫棋'), ['G_E_M_邓紫棋']);
  assert.deepStrictEqual(splitArtists('F_I_R_飞儿乐团'), ['F_I_R_飞儿乐团']);
  assert.deepStrictEqual(
    splitArtists('Martin Arteta _ creamy _ 11_11 Music Group'),
    ['Martin Arteta', 'creamy', '11_11 Music Group']
  );
});

test('& 与顿号也会拆成多位歌手', () => {
  assert.deepStrictEqual(splitArtists('伍佰 & China Blue'), ['伍佰', 'China Blue']);
  assert.deepStrictEqual(splitArtists('周杰伦、蔡依林'), ['周杰伦', '蔡依林']);
});

test('合唱歌分别计入每位歌手，不再生成组合歌手', () => {
  const artists = listArtists([
    '周杰伦',
    '周杰伦',
    '费玉清',
    '周杰伦 / 费玉清',
    '林俊杰 _ 周杰伦',
    'S_H_E',
  ]);
  const byName = Object.fromEntries(artists.map(a => [a.artist, a.count]));
  assert.strictEqual(byName['周杰伦'], 4);
  assert.strictEqual(byName['费玉清'], 2);
  assert.strictEqual(byName['林俊杰'], 1);
  assert.strictEqual(byName['S_H_E'], 1);
  assert.strictEqual(byName['周杰伦 / 费玉清'], undefined);
  assert.strictEqual(byName['林俊杰 _ 周杰伦'], undefined);
});

test('从任意一位合唱歌手都能找到这首歌', () => {
  const songs = [
    { id: 1, title: '青花瓷', artist: '周杰伦' },
    { id: 2, title: '千里之外', artist: '周杰伦 / 费玉清' },
    { id: 3, title: '江南', artist: '林俊杰' },
    { id: 4, title: '说好不哭', artist: '林俊杰 _ 周杰伦' },
  ];
  assert.deepStrictEqual(
    filterSongsByArtist(songs, '周杰伦').map(s => s.id),
    [1, 2, 4]
  );
  assert.deepStrictEqual(
    filterSongsByArtist(songs, '费玉清').map(s => s.id),
    [2]
  );
  assert.deepStrictEqual(
    filterSongsByArtist(songs, '林俊杰').map(s => s.id),
    [3, 4]
  );
  assert.strictEqual(songBelongsToArtist('S_H_E', 'S_H_E'), true);
  assert.strictEqual(songBelongsToArtist('S_H_E', 'S'), false);
});
