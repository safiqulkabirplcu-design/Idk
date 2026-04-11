/**
 * ════════════════════════════════════════════════════════════
 *  ANIMEX — script.js
 *  SPA Router · API layer · Transloadit upload · Plyr player
 * ════════════════════════════════════════════════════════════
 */

'use strict';

/* ─── App state ──────────────────────────────────────────────────────────────── */
const state = {
  videos:       [],           // cached video list
  adminToken:   null,         // session token (memory only)
  currentVideo: null,         // video object in player
  plyr:         null,         // Plyr instance
  hlsInstance:  null,         // hls.js instance
  editTarget:   null,         // video id being edited
  selectedFile: null,         // File object for upload
  uploading:    false,        // upload lock
};

/* ─── DOM shortcuts ──────────────────────────────────────────────────────────── */
const $  = (sel, ctx = document) => ctx.querySelector(sel);
const $$ = (sel, ctx = document) => [...ctx.querySelectorAll(sel)];

const el = {
  views:         $$('.view'),
  navLinks:      $$('.nav-link'),
  // Home
  heroTitle:     $('#hero-title'),
  heroSub:       $('#hero-sub'),
  heroPlayBtn:   $('#hero-play-btn'),
  videoGrid:     $('#video-grid'),
  videoCount:    $('#video-count'),
  emptyState:    $('#empty-state'),
  searchInput:   $('#search-input'),
  // Player
  playerVideo:   $('#player-video'),
  playerTitle:   $('#player-title'),
  playerDate:    $('#player-date'),
  playerDesc:    $('#player-desc'),
  btnBack:       $('#btn-back'),
  // Admin login
  adminLogin:    $('#admin-login'),
  adminDash:     $('#admin-dashboard'),
  adminPw:       $('#admin-pw'),
  btnLogin:      $('#btn-login'),
  loginError:    $('#login-error'),
  // Admin dashboard
  dashCount:     $('#dash-count'),
  btnLogout:     $('#btn-logout'),
  dropZone:      $('#drop-zone'),
  fileInput:     $('#file-input'),
  filePreview:   $('#file-preview'),
  fileName:      $('#file-name'),
  btnClearFile:  $('#btn-clear-file'),
  upTitle:       $('#up-title'),
  upDesc:        $('#up-desc'),
  uploadProgress:$('#upload-progress'),
  progressStatus:$('#progress-status'),
  progressPct:   $('#progress-pct'),
  progressBar:   $('#progress-bar'),
  manualUrls:    $('#manual-urls'),
  manualVideo:   $('#manual-video'),
  manualThumb:   $('#manual-thumb'),
  btnUpload:     $('#btn-upload'),
  btnSaveManual: $('#btn-save-manual'),
  adminVideoList:$('#admin-video-list'),
  // Edit modal
  editModal:     $('#edit-modal'),
  editTitle:     $('#edit-title'),
  editDesc:      $('#edit-desc'),
  btnSaveEdit:   $('#btn-save-edit'),
  btnCancelEdit: $('#btn-cancel-edit'),
  modalClose:    $('#modal-close'),
  // Toast
  toast:         $('#toast'),
};

/* ─── Toast ──────────────────────────────────────────────────────────────────── */
let toastTimer;
function showToast(msg, type = 'info') {
  clearTimeout(toastTimer);
  el.toast.textContent = msg;
  el.toast.className   = `toast ${type} show`;
  toastTimer = setTimeout(() => { el.toast.className = 'toast'; }, 3200);
}

/* ─── API helpers ────────────────────────────────────────────────────────────── */
async function apiFetch(method, path, body = null, useToken = false) {
  const headers = { 'Content-Type': 'application/json' };
  if (useToken && state.adminToken) {
    headers['x-admin-token'] = state.adminToken;
  }
  const opts = { method, headers };
  if (body) opts.body = JSON.stringify(body);

  const res  = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

const api = {
  getVideos: ()             => apiFetch('GET',    '/api/videos'),
  getVideo:  (id)           => apiFetch('GET',    `/api/video/${id}`),
  login:     (pw)           => apiFetch('POST',   '/api/admin/login',            { password: pw }),
  logout:    ()             => apiFetch('POST',   '/api/admin/logout',            null, true),
  getSign:   ()             => apiFetch('POST',   '/api/admin/upload-signature',  null, true),
  addVideo:  (body)         => apiFetch('POST',   '/api/admin/add-video',         body, true),
  editVideo: (id, body)     => apiFetch('PUT',    `/api/admin/edit/${id}`,        body, true),
  deleteVideo:(id)          => apiFetch('DELETE', `/api/admin/delete/${id}`,      null, true),
};

/* ─── Router ─────────────────────────────────────────────────────────────────── */
function getRoute() {
  return location.hash.slice(1) || 'home';
}

function showView(name) {
  el.views.forEach(v => v.classList.toggle('active', v.id === `view-${name}`));
  el.navLinks.forEach(a => a.classList.toggle('active', a.dataset.view === name));
}

async function navigate(route) {
  if (!route || route === 'home') {
    showView('home');
    await loadVideos();
    return;
  }

  if (route === 'admin') {
    showView('admin');
    if (state.adminToken) {
      showDashboard();
    } else {
      showLoginPanel();
    }
    return;
  }

  if (route.startsWith('watch/')) {
    const id = route.split('/')[1];
    showView('player');
    await openPlayer(id);
    return;
  }

  // Fallback
  location.hash = 'home';
}

window.addEventListener('hashchange', () => navigate(getRoute()));

/* ─── Video loading / grid ───────────────────────────────────────────────────── */
async function loadVideos() {
  try {
    state.videos = await api.getVideos();
  } catch {
    showToast('Failed to load video library', 'error');
    state.videos = [];
  }
  renderGrid(state.videos);
  updateHero();
}

function renderGrid(videos) {
  const count = videos.length;
  el.videoCount.textContent = count ? `${count} title${count === 1 ? '' : 's'}` : '';
  el.emptyState.style.display = count ? 'none' : 'block';
  el.videoGrid.innerHTML = '';

  const now = Date.now();

  videos.forEach((v, i) => {
    const isNew = (now - new Date(v.created_at).getTime()) < 3 * 24 * 60 * 60 * 1000;
    const date  = new Date(v.created_at).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });

    const card = document.createElement('article');
    card.className = 'video-card';
    card.setAttribute('role', 'listitem');
    card.setAttribute('tabindex', '0');
    card.setAttribute('aria-label', v.title);
    card.dataset.id = v.id;

    card.innerHTML = `
      <div class="card-thumb-wrap">
        <img
          class="card-thumb"
          src="${escHtml(v.thumbnail_url)}"
          alt="${escHtml(v.title)}"
          loading="lazy"
          decoding="async"
          onerror="this.src='data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22100%22 height=%22140%22%3E%3Crect fill=%22%230e0e1c%22 width=%22100%25%22 height=%22100%25%22/%3E%3C/svg%3E'"
        />
        <div class="card-play-overlay">
          <div class="card-play-icon">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="#fff"><path d="M8 5v14l11-7z"/></svg>
          </div>
        </div>
        ${isNew ? '<span class="card-badge">New</span>' : ''}
      </div>
      <div class="card-info">
        <p class="card-title">${escHtml(v.title)}</p>
        <p class="card-date">${date}</p>
      </div>
    `;

    card.addEventListener('click',  () => { location.hash = `watch/${v.id}`; });
    card.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); location.hash = `watch/${v.id}`; } });

    el.videoGrid.appendChild(card);
  });
}

/* ─── Hero spotlight (latest video) ─────────────────────────────────────────── */
function updateHero() {
  const v = state.videos[0];
  if (!v) return;
  el.heroTitle.textContent   = v.title;
  el.heroSub.textContent     = v.description.slice(0, 100) + (v.description.length > 100 ? '…' : '');
  el.heroPlayBtn.style.display = 'inline-flex';
  el.heroPlayBtn.onclick       = () => { location.hash = `watch/${v.id}`; };
}

/* ─── Search / filter ────────────────────────────────────────────────────────── */
let searchDebounce;
el.searchInput.addEventListener('input', () => {
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => {
    const q = el.searchInput.value.trim().toLowerCase();
    const filtered = q
      ? state.videos.filter(v => v.title.toLowerCase().includes(q) || v.description.toLowerCase().includes(q))
      : state.videos;
    renderGrid(filtered);
  }, 200);
});

/* ─── Player ─────────────────────────────────────────────────────────────────── */
async function openPlayer(id) {
  let video = state.videos.find(v => v.id === id);

  // Fetch full record (includes video_url) if not in cache or no url yet
  try {
    video = await api.getVideo(id);
  } catch {
    showToast('Could not load video', 'error');
    location.hash = 'home';
    return;
  }

  state.currentVideo = video;

  el.playerTitle.textContent = video.title;
  el.playerDesc.textContent  = video.description;
  el.playerDate.textContent  = new Date(video.created_at)
    .toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

  destroyPlayer();
  initPlayer(video.video_url);
}

function initPlayer(url) {
  const isHLS = url.includes('.m3u8');

  if (isHLS && window.Hls && Hls.isSupported()) {
    state.hlsInstance = new Hls({ maxBufferLength: 30, maxMaxBufferLength: 60 });
    state.hlsInstance.loadSource(url);
    state.hlsInstance.attachMedia(el.playerVideo);
    state.hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
      createPlyr();
    });
    state.hlsInstance.on(Hls.Events.ERROR, (_e, data) => {
      if (data.fatal) showToast('Stream error — try refreshing', 'error');
    });
  } else {
    el.playerVideo.src = url;
    createPlyr();
  }
}

function createPlyr() {
  if (state.plyr) return;
  state.plyr = new Plyr('#player-video', {
    controls: ['play-large', 'play', 'rewind', 'fast-forward', 'progress', 'current-time', 'duration', 'mute', 'volume', 'fullscreen'],
    keyboard: { focused: true, global: false },
    tooltips: { controls: true, seek: true },
    ratio:    '16:9',
    resetOnEnd: false,
    invertTime: false,
  });
}

function destroyPlayer() {
  if (state.plyr)        { state.plyr.destroy(); state.plyr = null; }
  if (state.hlsInstance) { state.hlsInstance.destroy(); state.hlsInstance = null; }
  el.playerVideo.src = '';
  el.playerVideo.removeAttribute('src');
}

el.btnBack.addEventListener('click', () => {
  destroyPlayer();
  history.back();
});

/* ─── Admin — login / logout ─────────────────────────────────────────────────── */
function showLoginPanel() {
  el.adminLogin.style.display = 'block';
  el.adminDash.style.display  = 'none';
  el.loginError.style.display = 'none';
  el.adminPw.value            = '';
}

function showDashboard() {
  el.adminLogin.style.display = 'none';
  el.adminDash.style.display  = 'block';
  loadAdminLibrary();
}

el.btnLogin.addEventListener('click', doLogin);
el.adminPw.addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });

async function doLogin() {
  const pw = el.adminPw.value;
  if (!pw) return;

  el.btnLogin.disabled    = true;
  el.btnLogin.textContent = 'Authenticating…';

  try {
    const { token } = await api.login(pw);
    state.adminToken = token;
    el.adminPw.value = '';
    showDashboard();
  } catch (err) {
    el.loginError.textContent   = err.message || 'Login failed';
    el.loginError.style.display = 'block';
    el.adminPw.focus();
  } finally {
    el.btnLogin.disabled    = false;
    el.btnLogin.textContent = 'Authenticate';
  }
}

el.btnLogout.addEventListener('click', async () => {
  try { await api.logout(); } catch { /* ignore */ }
  state.adminToken = null;
  showLoginPanel();
  showToast('Logged out successfully');
});

/* ─── Admin — upload (Transloadit) ──────────────────────────────────────────── */

// Drop zone events
el.dropZone.addEventListener('click',   ()  => el.fileInput.click());
el.dropZone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.fileInput.click(); } });

el.dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  el.dropZone.classList.add('drag-over');
});

el.dropZone.addEventListener('dragleave', () => el.dropZone.classList.remove('drag-over'));

el.dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  el.dropZone.classList.remove('drag-over');
  const file = e.dataTransfer?.files?.[0];
  if (file) selectFile(file);
});

el.fileInput.addEventListener('change', () => {
  if (el.fileInput.files?.[0]) selectFile(el.fileInput.files[0]);
});

el.btnClearFile.addEventListener('click', clearFile);

function selectFile(file) {
  if (!file.type.startsWith('video/')) {
    showToast('Please select a video file', 'error');
    return;
  }
  state.selectedFile         = file;
  el.fileName.textContent    = file.name;
  el.filePreview.style.display = 'flex';
  el.dropZone.style.display  = 'none';
  validateUploadForm();
}

function clearFile() {
  state.selectedFile         = null;
  el.fileInput.value         = '';
  el.filePreview.style.display = 'none';
  el.dropZone.style.display  = 'block';
  validateUploadForm();
}

// Enable upload button only when required fields are filled
[el.upTitle, el.upDesc].forEach(inp => {
  inp.addEventListener('input', validateUploadForm);
});

function validateUploadForm() {
  const ready = state.selectedFile &&
                el.upTitle.value.trim().length > 0 &&
                el.upDesc.value.trim().length  > 0 &&
                !state.uploading;
  el.btnUpload.disabled = !ready;
}

// Progress update helper
function setProgress(status, pct) {
  el.progressStatus.textContent = status;
  el.progressPct.textContent    = pct !== null ? `${Math.round(pct)}%` : '';
  el.progressBar.style.width    = pct !== null ? `${pct}%` : '0%';
}

el.btnUpload.addEventListener('click', startUpload);

async function startUpload() {
  if (!state.selectedFile || state.uploading) return;
  state.uploading = true;
  el.btnUpload.disabled = true;

  el.uploadProgress.style.display = 'block';
  el.manualUrls.style.display     = 'none';
  el.btnSaveManual.style.display  = 'none';
  setProgress('Signing upload…', 0);

  let assemblyData = null;

  try {
    // 1. Get signed params from server
    const { params, signature } = await api.getSign();
    setProgress('Uploading to Transloadit…', 5);

    // 2. Build FormData and POST directly to Transloadit
    const fd = new FormData();
    fd.append('params',    params);
    fd.append('signature', signature);
    fd.append('file',      state.selectedFile);

    const uploadRes = await xhrUpload('https://api2.transloadit.com/assemblies', fd, (pct) => {
      setProgress('Uploading…', 5 + pct * 0.65); // 5–70%
    });

    if (uploadRes.error) throw new Error(uploadRes.message || 'Transloadit upload error');
    setProgress('Processing…', 72);

    // 3. Poll until assembly complete
    assemblyData = await pollAssembly(uploadRes.assembly_ssl_url, (step) => {
      setProgress(`Processing: ${step}`, 80);
    });

    setProgress('Extracting URLs…', 94);

    // 4. Extract video + thumbnail URL from results
    const { videoUrl, thumbUrl } = extractAssemblyUrls(assemblyData);

    if (!videoUrl) {
      // Fallback: show manual URL entry
      el.manualUrls.style.display    = 'block';
      el.btnSaveManual.style.display = 'inline-flex';
      el.btnSaveManual.onclick       = () => saveVideoRecord(
        el.manualVideo.value.trim(),
        el.manualThumb.value.trim(),
        assemblyData?.assembly_id || null
      );
      setProgress('⚠ Auto-extract failed — enter URLs manually', null);
      showToast('Paste video/thumbnail URLs below', 'error');
      state.uploading = false;
      return;
    }

    // 5. Save to our server
    await saveVideoRecord(videoUrl, thumbUrl, assemblyData.assembly_id);

  } catch (err) {
    console.error('[UPLOAD]', err);
    showToast(err.message || 'Upload failed', 'error');
    setProgress('Upload failed', 0);
    state.uploading = false;
    el.btnUpload.disabled = false;
  }
}

// XHR upload with progress tracking
function xhrUpload(url, formData, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();

    xhr.upload.addEventListener('progress', (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    });

    xhr.addEventListener('load', () => {
      try {
        resolve(JSON.parse(xhr.responseText));
      } catch {
        reject(new Error('Invalid Transloadit response'));
      }
    });

    xhr.addEventListener('error', () => reject(new Error('Network error during upload')));
    xhr.addEventListener('abort', () => reject(new Error('Upload aborted')));

    xhr.open('POST', url);
    xhr.send(formData);
  });
}

// Poll Transloadit assembly
async function pollAssembly(assemblyUrl, onStatus) {
  const MAX_POLLS = 120;  // 4 minutes max
  const INTERVAL  = 2000;

  for (let i = 0; i < MAX_POLLS; i++) {
    await sleep(INTERVAL);
    let data;
    try {
      const res = await fetch(assemblyUrl);
      data = await res.json();
    } catch {
      continue; // transient network error — retry
    }

    const status = data.ok || data.error || 'unknown';

    if (status === 'ASSEMBLY_COMPLETED') return data;

    if (data.error) {
      throw new Error(`Transloadit error: ${data.message || data.error}`);
    }

    // Still processing — report current step
    const currentStep = Object.keys(data.results || {})[0] || status;
    if (onStatus) onStatus(currentStep);
  }
  throw new Error('Processing timed out — check Transloadit dashboard');
}

// Smart URL extractor — works regardless of step names
function extractAssemblyUrls(data) {
  let videoUrl = null;
  let thumbUrl = null;

  for (const files of Object.values(data.results || {})) {
    for (const f of files) {
      const mime = (f.mime || '').toLowerCase();
      const url  = f.ssl_url || f.url || '';
      if (!url) continue;

      if (!videoUrl && (mime.startsWith('video/') || /\.(mp4|webm|m3u8|ts)$/i.test(url))) {
        videoUrl = url;
      }
      if (!thumbUrl && (mime.startsWith('image/') || /\.(jpg|jpeg|png|webp|gif)$/i.test(url))) {
        thumbUrl = url;
      }
    }
  }

  // If no thumbnail extracted, use a placeholder
  if (!thumbUrl && videoUrl) {
    thumbUrl = `https://placehold.co/300x420/0e0e1c/666680?text=No+Thumbnail`;
  }

  return { videoUrl, thumbUrl };
}

async function saveVideoRecord(videoUrl, thumbUrl, assemblyId) {
  try {
    if (!videoUrl || !/^https?:\/\//.test(videoUrl)) {
      showToast('Invalid video URL', 'error');
      return;
    }

    setProgress('Saving to library…', 97);

    await api.addVideo({
      title:         el.upTitle.value.trim(),
      description:   el.upDesc.value.trim(),
      thumbnail_url: thumbUrl || `https://placehold.co/300x420/0e0e1c/666680?text=No+Thumbnail`,
      video_url:     videoUrl,
      assembly_id:   assemblyId,
    });

    setProgress('Done ✓', 100);
    showToast('Anime uploaded successfully!', 'success');

    // Reset form
    setTimeout(() => {
      clearFile();
      el.upTitle.value           = '';
      el.upDesc.value            = '';
      el.uploadProgress.style.display = 'none';
      el.manualUrls.style.display     = 'none';
      el.btnSaveManual.style.display  = 'none';
      state.uploading            = false;
      el.btnUpload.disabled      = true;
      validateUploadForm();
    }, 1200);

    // Refresh lists
    await loadVideos();
    loadAdminLibrary();

  } catch (err) {
    showToast(err.message || 'Failed to save video', 'error');
    state.uploading = false;
    el.btnUpload.disabled = false;
  }
}

/* ─── Admin — library management ────────────────────────────────────────────── */
function loadAdminLibrary() {
  el.dashCount.textContent = `${state.videos.length} video${state.videos.length === 1 ? '' : 's'} in library`;

  if (!state.videos.length) {
    el.adminVideoList.innerHTML = '<p class="admin-empty">No videos yet — upload your first title above.</p>';
    return;
 