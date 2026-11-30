import { apiJson, formatTime } from '/shared.js';

async function apiFetch(path, opts = {}) {
  const body = opts.body ? JSON.parse(opts.body) : undefined;
  return apiJson(path, body);
}

(() => {
  const DIRECTIONS = ['front', 'left', 'right'];
  const DIR_LABEL = { front: '正前方', left: '左侧', right: '右侧' };

  let currentState = null;
  let latestHistoryId = '';
  let frameVersion = { front: '', left: '', right: '' };
  let toastTimer = null;

  const $ = (id) => document.getElementById(id);

  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2400);
  }

  function formatAge(atMs) {
    if (!atMs) return '';
    const sec = Math.max(0, (Date.now() - atMs) / 1000);
    return sec < 10 ? `${sec.toFixed(1)}s` : `${Math.round(sec)}s`;
  }

  function renderCameras(cameras) {
    let onlineCount = 0;
    for (const cam of cameras || []) {
      const dir = cam.direction;
      if (!DIRECTIONS.includes(dir)) continue;
      if (cam.status === 'online') onlineCount++;

      const badge = $(`badge-${dir}`);
      if (badge) {
        badge.className = `cam-badge ${cam.status || ''}`;
        const ageText = cam.lastFrameAtMs ? ` · ${formatAge(cam.lastFrameAtMs)}` : '';
        const stateText = cam.status === 'online'
          ? ageText
          : cam.status === 'stale'
            ? ` · 延迟${ageText}`
            : ' · 离线';
        badge.innerHTML = `<span class="dot"></span>${DIR_LABEL[dir]}${stateText}`;
      }

      const img = $(`img-${dir}`);
      const empty = $(`empty-${dir}`);
      if (cam.lastFrameId && cam.lastFrameId !== frameVersion[dir]) {
        frameVersion[dir] = cam.lastFrameId;
        img.src = `/api/frame/${dir}?v=${encodeURIComponent(cam.lastFrameId)}`;
        img.hidden = false;
        empty.hidden = true;
      }

      const hostInput = $(`host-${dir}`);
      if (hostInput && document.activeElement !== hostInput && cam.host) {
        hostInput.value = cam.host;
      }
    }

    const pill = $('pill-cameras');
    pill.className = `pill ${onlineCount === 3 ? 'ok' : onlineCount > 0 ? 'warn' : 'err'}`;
    pill.innerHTML = `<span class="dot"></span>相机 ${onlineCount}/3`;
  }

  function renderAnswer(record) {
    if (!record) return;
    const qEl = $('answer-question');
    if (record.question) {
      qEl.textContent = `用户：${record.question}`;
      qEl.hidden = false;
    } else {
      qEl.hidden = true;
    }
    const box = $('answer-box');
    box.classList.remove('placeholder');
    box.textContent = record.answer || record.spokenText || '';
    const latency = record.latencyMs ? ` · ${(record.latencyMs / 1000).toFixed(1)}s` : '';
    $('answer-meta').textContent = `${formatTime(record.createdAtMs || Date.now())}${latency}`;
  }

  function renderWatch(watch) {
    const strip = $('watch-strip');
    if (!watch || watch.status !== 'active') {
      strip.hidden = true;
      return;
    }
    strip.hidden = false;
    const hitCount = Number(watch.hitCount || (watch.alert ? 1 : 0));
    strip.className = `watch-strip ${watch.alert ? 'alert' : ''}`;
    const alertPart = watch.alert ? ` ｜ 最新提醒：${watch.alert.spokenText}` : '';
    strip.textContent = `持续关注「${watch.target}」· 已检查 ${watch.checks || 0} 次 · 命中 ${hitCount} 次${alertPart}`;
  }

  function renderState(state) {
    currentState = state;
    renderCameras(state.cameras);

    const mobileCount = state.mobileClients || 0;
    const pillMobile = $('pill-mobile');
    pillMobile.className = `pill ${mobileCount > 0 ? 'ok' : ''}`;
    pillMobile.innerHTML = `<span class="dot"></span>盲人端 ${mobileCount}`;

    const pillQwen = $('pill-qwen');
    pillQwen.className = `pill ${state.qwenConfigured ? 'ok' : 'err'}`;
    pillQwen.innerHTML = `<span class="dot"></span>${state.qwenConfigured ? 'Qwen 就绪' : '未配 Qwen'}`;

    if (state.connection) {
      $('token-text').textContent = state.connection.token || 'hjl';
      $('mobile-url-text').textContent = state.connection.primaryUrl || '';
      if (state.connection.primaryQrSvg) {
        $('qr-container').innerHTML = state.connection.primaryQrSvg;
      }
    }

    if (state.locate?.message) {
      $('locate-msg').textContent = state.locate.message;
    }

    renderWatch(state.watch);
    if (state.history?.length) {
      const latest = state.history[state.history.length - 1];
      if (latest && latest.id !== latestHistoryId) {
        latestHistoryId = latest.id;
        renderAnswer(latest);
      }
    }
  }

  $('btn-open-mobile').addEventListener('click', () => { $('modal-mobile').hidden = false; });
  $('btn-open-devices').addEventListener('click', () => { $('modal-devices').hidden = false; });
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => { $(btn.dataset.closeModal).hidden = true; });
  });
  document.querySelectorAll('.modal-backdrop').forEach((bg) => {
    bg.addEventListener('click', (e) => { if (e.target === bg) bg.hidden = true; });
  });

  $('btn-copy-url').addEventListener('click', async () => {
    const url = currentState?.connection?.primaryUrl || '';
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      showToast('已复制链接');
    } catch {
      showToast('复制失败');
    }
  });

  $('btn-locate').addEventListener('click', async () => {
    try {
      await apiFetch('/api/cameras/locate', { method: 'POST', body: '{}' });
      showToast('正在自动定位相机');
    } catch (err) {
      showToast(err.message || '定位失败');
    }
  });

  $('hosts-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {};
    for (const dir of DIRECTIONS) {
      const val = $(`host-${dir}`).value.trim();
      if (val) payload[dir] = val;
    }
    try {
      await apiFetch('/api/cameras/hosts', { method: 'POST', body: JSON.stringify(payload) });
      showToast('相机 IP 已更新');
      $('modal-devices').hidden = true;
    } catch (err) {
      showToast(err.message || '更新失败');
    }
  });

  $('ask-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = $('ask-input').value.trim();
    if (!q) return;
    $('ask-input').value = '';
    $('modal-devices').hidden = true;
    try {
      const res = await apiFetch('/api/ask', {
        method: 'POST',
        body: JSON.stringify({ mode: 'custom', question: q, source: 'desktop' }),
      });
      if (res?.id) latestHistoryId = res.id;
      renderAnswer(res);
    } catch (err) {
      showToast(err.message || '提问失败');
    }
  });

  function connectEvents() {
    const es = new EventSource('/api/events?client=desktop');
    es.addEventListener('state', (e) => { try { renderState(JSON.parse(e.data)); } catch {} });
    es.addEventListener('answer', (e) => {
      try {
        const rec = JSON.parse(e.data);
        if (rec?.id) latestHistoryId = rec.id;
        renderAnswer(rec);
      } catch {}
    });
  }

  apiFetch('/api/state').then(renderState).catch(() => {});
  connectEvents();

  setInterval(() => { apiFetch('/api/state').then(renderState).catch(() => {}); }, 1000);
  setInterval(() => { if (currentState?.cameras) renderCameras(currentState.cameras); }, 500);
})();
