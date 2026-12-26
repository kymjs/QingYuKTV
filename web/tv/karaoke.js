(function () {
  const stage = document.createElement('div');
  stage.id = 'ktv-stage';
  stage.innerHTML = '<img alt=""><img alt=""><div class="shade"></div>';
  const lyricsEl = document.createElement('div');
  lyricsEl.id = 'ktv-lyrics';
  lyricsEl.innerHTML = '<div class="box"><div class="line" id="ktv-line-cur"></div><div class="next" id="ktv-line-next"></div></div>';
  const prepareEl = document.createElement('div');
  prepareEl.id = 'ktv-prepare';
  document.body.appendChild(stage);
  document.body.appendChild(lyricsEl);
  document.body.appendChild(prepareEl);

  const imgs = stage.querySelectorAll('img');
  let photoTimer = null;
  let photoIndex = 0;
  let photos = [];
  let lyricDoc = null;
  let raf = 0;
  let activeSongId = null;

  function videoEl() { return document.getElementById('ktv-video'); }

  function place() {
    const video = videoEl();
    if (!video) return;
    const fs = !!(window.ktv_fs || video.classList.contains('video-fs'));
    document.body.classList.toggle('fs-karaoke', fs);
    const rect = fs
      ? { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
      : video.getBoundingClientRect();
    [stage, lyricsEl].forEach(el => {
      el.style.left = rect.left + 'px';
      el.style.top = rect.top + 'px';
      el.style.width = rect.width + 'px';
      el.style.height = rect.height + 'px';
      el.style.right = 'auto';
      el.style.bottom = 'auto';
    });
  }

  function setPrepare(text) {
    if (!text) { prepareEl.classList.remove('show'); prepareEl.textContent = ''; return; }
    prepareEl.textContent = text;
    prepareEl.classList.add('show');
    place();
  }

  function stopPhotos() {
    if (photoTimer) { clearInterval(photoTimer); photoTimer = null; }
    stage.classList.remove('show');
    imgs.forEach(img => { img.classList.remove('on'); img.removeAttribute('src'); });
  }

  function showPhoto(i) {
    if (!photos.length) return;
    const next = imgs[photoIndex % 2];
    const prev = imgs[(photoIndex + 1) % 2];
    next.src = photos[i % photos.length];
    next.classList.add('on');
    prev.classList.remove('on');
    photoIndex++;
  }

  function startPhotos(list) {
    stopPhotos();
    photos = (list || []).filter(Boolean);
    if (!photos.length) return;
    stage.classList.add('show');
    showPhoto(0);
    photoTimer = setInterval(() => showPhoto(photoIndex), 6500);
    place();
  }

  function escapeHtml(text) {
    return String(text || '').replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  function renderLine(line, nowMs) {
    if (!line) return '';
    const words = line.words && line.words.length ? line.words : [{ text: line.text, startMs: line.startMs, durationMs: line.durationMs }];
    return words.map(word => {
      const start = Number(word.startMs) || 0;
      const dur = Math.max(1, Number(word.durationMs) || 1);
      let ratio = 0;
      if (nowMs >= start + dur) ratio = 1;
      else if (nowMs > start) ratio = (nowMs - start) / dur;
      const text = escapeHtml(word.text);
      return `<span class="kw">${text}<span class="fill" style="width:${Math.round(ratio * 100)}%">${text}</span></span>`;
    }).join('');
  }

  function currentLines(nowMs) {
    const lines = (lyricDoc && lyricDoc.lines) || [];
    if (!lines.length) return { cur: null, next: null };
    let idx = 0;
    for (let i = 0; i < lines.length; i++) {
      if (nowMs >= lines[i].startMs) idx = i;
      else break;
    }
    return { cur: lines[idx], next: lines[idx + 1] || null };
  }

  function tick() {
    const video = videoEl();
    if (!video || !lyricDoc) return;
    const nowMs = (video.currentTime || 0) * 1000;
    const pair = currentLines(nowMs);
    document.getElementById('ktv-line-cur').innerHTML = renderLine(pair.cur, nowMs);
    document.getElementById('ktv-line-next').textContent = pair.next ? pair.next.text : '';
    lyricsEl.classList.add('show');
    if (!tick._placedAt || Date.now() - tick._placedAt > 300) {
      place();
      tick._placedAt = Date.now();
    }
    raf = requestAnimationFrame(tick);
  }

  function stopLyrics() {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    lyricDoc = null;
    lyricsEl.classList.remove('show');
    document.getElementById('ktv-line-cur').innerHTML = '';
    document.getElementById('ktv-line-next').textContent = '';
  }

  async function loadJson(url, opts) {
    const res = await fetch(url, opts);
    if (!res.ok) return null;
    return res.json();
  }

  async function prepareAndAttach(song) {
    if (!song || !song.song_id) return song;
    activeSongId = song.song_id;
    setPrepare('正在准备歌词和画面…');
    let media = null;
    try {
      const prepared = await loadJson('/api/songs/' + song.song_id + '/prepare?waitStem=0', { method: 'POST' });
      media = prepared && prepared.data ? prepared.data : await loadJson('/api/songs/' + song.song_id + '/media');
    } catch (e) {
      media = await loadJson('/api/songs/' + song.song_id + '/media');
    }
    if (activeSongId !== song.song_id) return song;
    if (media && media.audioTracks) song.audio_tracks = media.audioTracks;
    if (media) song.has_mv = !!(media.hasMv || media.hasNativeVideo);
    stopLyrics();
    stopPhotos();
    if (media && media.lyricReady) {
      lyricDoc = await loadJson('/api/songs/' + song.song_id + '/lyrics');
      if (lyricDoc) tick();
    }
    const useStage = !(media && (media.hasMv || media.hasNativeVideo));
    const video = videoEl();
    if (useStage) {
      if (video) video.style.opacity = '0';
      const pics = (media && media.photos && media.photos.length) ? media.photos
        : (media && media.coverUrl ? [media.coverUrl] : []);
      if (pics.length) startPhotos(pics);
      else {
        stopPhotos();
        stage.classList.add('show');
      }
    } else if (video) {
      video.style.opacity = '1';
    }
    setPrepare('');
    place();
    return song;
  }

  function clear() {
    activeSongId = null;
    stopLyrics();
    stopPhotos();
    setPrepare('');
    const video = videoEl();
    if (video) video.style.opacity = '1';
  }

  window.KtvKaraoke = { prepareAndAttach, clear, place, setPrepare };
  window.addEventListener('resize', place);
  setInterval(place, 800);
})();
