// 把 QRC / LRC 解析成统一的逐字时间轴，供大屏按字填色。

function decodeXml(text) {
  return String(text || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&');
}

function extractQrcContent(raw) {
  const text = String(raw || '');
  const attr = text.match(/LyricContent="([\s\S]*?)"\s*\/?>/);
  if (attr) return decodeXml(attr[1]);
  const cdata = text.match(/<!\[CDATA\[([\s\S]*?)\]\]>/);
  if (cdata) return cdata[1];
  return text;
}

function splitChars(text) {
  return Array.from(String(text || ''));
}

function wordsFromLineText(text, startMs, durationMs) {
  const chars = splitChars(text).filter(ch => ch !== '\r');
  if (!chars.length) return [];
  const slice = Math.max(1, Math.round((durationMs || chars.length * 180) / chars.length));
  return chars.map((ch, i) => ({
    text: ch,
    startMs: startMs + i * slice,
    durationMs: slice,
  }));
}

function parseQrc(raw) {
  const content = extractQrcContent(raw);
  const lines = [];
  const lineRe = /\[(\d+),(\d+)\]([^\[]*)/g;
  let match;
  while ((match = lineRe.exec(content))) {
    const startMs = Number(match[1]) || 0;
    const durationMs = Number(match[2]) || 0;
    const body = match[3] || '';
    const words = [];
    const wordRe = /([^\(\)]*?)\((\d+),(\d+)\)/g;
    let wordMatch;
    let consumed = false;
    while ((wordMatch = wordRe.exec(body))) {
      consumed = true;
      const text = wordMatch[1];
      if (!text) continue;
      words.push({
        text,
        startMs: Number(wordMatch[2]) || 0,
        durationMs: Number(wordMatch[3]) || 0,
      });
    }
    const text = consumed ? words.map(w => w.text).join('') : body.replace(/\(\d+,\d+\)/g, '').trim();
    if (!text) continue;
    lines.push({
      startMs,
      durationMs,
      text,
      words: words.length ? words : wordsFromLineText(text, startMs, durationMs),
    });
  }
  return lines;
}

function parseLrcTimestamp(tag) {
  const m = String(tag).match(/(\d+):(\d+)(?:\.(\d+))?/);
  if (!m) return 0;
  const min = Number(m[1]) || 0;
  const sec = Number(m[2]) || 0;
  const frac = m[3] ? Number(m[3].padEnd(3, '0').slice(0, 3)) : 0;
  return ((min * 60) + sec) * 1000 + frac;
}

function parseLrc(raw) {
  const rows = [];
  String(raw || '').split(/\r?\n/).forEach(line => {
    const tags = [...line.matchAll(/\[(\d+:\d+(?:\.\d+)?)\]/g)];
    if (!tags.length) return;
    const text = line.replace(/\[(\d+:\d+(?:\.\d+)?)\]/g, '').trim();
    if (!text) return;
    tags.forEach(tag => rows.push({ startMs: parseLrcTimestamp(tag[1]), text }));
  });
  rows.sort((a, b) => a.startMs - b.startMs);
  return rows.map((row, i) => {
    const next = rows[i + 1];
    const durationMs = next ? Math.max(400, next.startMs - row.startMs) : 4000;
    return {
      startMs: row.startMs,
      durationMs,
      text: row.text,
      words: wordsFromLineText(row.text, row.startMs, durationMs),
    };
  });
}

function parseLyricText(raw) {
  const text = String(raw || '').trim();
  if (!text) return { format: 'none', lines: [] };
  if (/\[\d+,\d+\]/.test(text) && /\(\d+,\d+\)/.test(text)) {
    const lines = parseQrc(text);
    if (lines.length) return { format: 'qrc', lines };
  }
  const lrcLines = parseLrc(text);
  if (lrcLines.length) return { format: 'lrc', lines: lrcLines };
  const qrcLines = parseQrc(text);
  if (qrcLines.length) return { format: 'qrc', lines: qrcLines };
  return { format: 'none', lines: [] };
}

module.exports = { parseLyricText, parseQrc, parseLrc, extractQrcContent };
