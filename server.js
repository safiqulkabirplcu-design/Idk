/**
 * ════════════════════════════════════════════════════════════════
 *  ANIMEX — Production Anime Streaming Server
 *  server.js — Single-file backend (Express + Node.js)
 * ════════════════════════════════════════════════════════════════
 *
 *  TERMUX QUICK SETUP:
 *  ─────────────────────────────────────────────────────────────
 *  pkg update && pkg upgrade -y
 *  pkg install nodejs -y
 *  npm install express
 *  node server.js
 *
 *  ACCESS FROM ANOTHER DEVICE (same Wi-Fi):
 *  ─────────────────────────────────────────────────────────────
 *  Find your IP:  ip route | grep src
 *  Then open:     http://<YOUR_IP>:3000
 *
 *  TRANSLOADIT TEMPLATE GUIDE:
 *  ─────────────────────────────────────────────────────────────
 *  Create a template at https://transloadit.com/templates/
 *  with these steps (JSON format):
 *
 *  {
 *    "encode": {
 *      "use": ":original",
 *      "robot": "/video/encode",
 *      "preset": "mp4",
 *      "width": 1280, "height": 720,
 *      "result": true
 *    },
 *    "thumbs": {
 *      "use": ":original",
 *      "robot": "/video/thumbs",
 *      "count": 1,
 *      "result": true
 *    }
 *  }
 *
 *  After saving, copy the Template ID into setup prompt.
 * ════════════════════════════════════════════════════════════════
 */

'use strict';

const express  = require('express');
const crypto   = require('crypto');
const fs       = require('fs');
const path     = require('path');
const os       = require('os');
const readline = require('readline');

// ─── Constants ────────────────────────────────────────────────────────────────
const PORT        = parseInt(process.env.PORT, 10) || 3000;
const API_FILE    = path.join(__dirname, 'API.json');
const TOKEN_TTL   = 8 * 60 * 60 * 1000;   // 8 hours in ms
const MAX_TOKENS  = 20;                     // cap active sessions

// ─── In-memory state ──────────────────────────────────────────────────────────
let cfg          = null;              // config block from API.json
let videoStore   = [];                // video array (in-memory cache)
let sessions     = new Map();         // token → expiry
let flushPending = false;             // batched write guard

// ─── Express app ──────────────────────────────────────────────────────────────
const app = express();

// Block direct access to sensitive files BEFORE static middleware
app.use((req, res, next) => {
  const p = req.path.toLowerCase();
  if (p === '/api.json' || p === '/server.js') {
    return res.status(403).json({ error: 'Forbidden' });
  }
  next();
});

// Security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Static file serving (index.html, style.css, script.js)
app.use(express.static(__dirname, {
  index:  'index.html',
  maxAge: '2h',
  etag:   true,
}));

// JSON body parser — strict limit to prevent memory abuse
app.use(express.json({ limit: '256kb', strict: true }));

// ─── Auth middleware ───────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  const token = (req.headers['x-admin-token'] || '').trim();
  if (!token) return res.status(401).json({ error: 'Authentication required' });

  const expiry = sessions.get(token);
  if (expiry === undefined) return res.status(401).json({ error: 'Invalid token' });

  if (Date.now() > expiry) {
    sessions.delete(token);
    return res.status(401).json({ error: 'Session expired — please log in again' });
  }

  next();
}

// ─── Validation helpers ───────────────────────────────────────────────────────
const isString  = (v, max = 500) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const isHttpsUrl = (v) => {
  try { return new URL(v).protocol === 'https:'; } catch { return false; }
};

// ─── Atomic disk persistence ──────────────────────────────────────────────────
function schedulePersist() {
  if (flushPending) return;
  flushPending = true;
  setImmediate(async () => {
    flushPending = false;
    const payload = JSON.stringify({ config: cfg, videos: videoStore }, null, 2);
    const tmp     = API_FILE + '.tmp~';
    try {
      await fs.promises.writeFile(tmp, payload, 'utf8');
      await fs.promises.rename(tmp, API_FILE);      // atomic swap
    } catch (err) {
      console.error('[PERSIST] Write failed:', err.message);
      try { await fs.promises.unlink(tmp); } catch { /* ignore */ }
    }
  });
}

// ─── Transloadit signed params ────────────────────────────────────────────────
function buildUploadSignature() {
  const expiry = new Date(Date.now() + 3600 * 1000).toISOString(); // 1-hour window
  const params = {
    auth: {
      key:     cfg.transloadit_key,
      expires: expiry,
    },
    template_id: cfg.template_id,
  };
  const paramsStr = JSON.stringify(params);
  const sigHex    = crypto
    .createHmac('sha384', cfg.transloadit_secret)
    .update(Buffer.from(paramsStr, 'utf8'))
    .digest('hex');

  return { params: paramsStr, signature: `sha384:${sigHex}` };
}

// ─── Public routes ─────────────────────────────────────────────────────────────

// List all videos (safe projection — no internal fields)
app.get('/api/videos', (_req, res) => {
  const safe = videoStore.map(({ id, title, description, thumbnail_url, created_at }) =>
    ({ id, title, description, thumbnail_url, created_at })
  );
  res.json(safe);
});

// Single video (includes video_url for playback)
app.get('/api/video/:id', (req, res) => {
  const v = videoStore.find(v => v.id === req.params.id);
  if (!v) return res.status(404).json({ error: 'Video not found' });
  const { assembly_id: _a, ...safe } = v; // strip internal field
  res.json(safe);
});

// ─── Admin routes ──────────────────────────────────────────────────────────────

// Login → token
app.post('/api/admin/login', (req, res) => {
  const { password } = req.body || {};
  if (!password || typeof password !== 'string') {
    return res.status(400).json({ error: 'Password is required' });
  }

  // Constant-time comparison (prevent timing attacks)
  const a = Buffer.alloc(64); Buffer.from(cfg.admin_password, 'utf8').copy(a);
  const b = Buffer.alloc(64); Buffer.from(password,           'utf8').copy(b);
  if (!crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Incorrect password' });
  }

  // Prune expired sessions
  const now = Date.now();
  for (const [t, exp] of sessions) { if (now > exp) sessions.delete(t); }

  // Hard cap to prevent memory growth
  if (sessions.size >= MAX_TOKENS) {
    const oldest = [...sessions.entries()].sort((a, b) => a[1] - b[1])[0];
    sessions.delete(oldest[0]);
  }

  const token  = crypto.randomBytes(32).toString('hex');
  const expiry = now + TOKEN_TTL;
  sessions.set(token, expiry);

  res.json({ token, expires_at: new Date(expiry).toISOString() });
});

// Signed Transloadit upload params
app.post('/api/admin/upload-signature', requireAuth, (_req, res) => {
  try {
    res.json(buildUploadSignature());
  } catch (err) {
    console.error('[SIGN]', err.message);
    res.status(500).json({ error: 'Failed to generate upload signature' });
  }
});

// Save video metadata after Transloadit assembly completes
app.post('/api/admin/add-video', requireAuth, (req, res) => {
  const { title, description, thumbnail_url, video_url, assembly_id } = req.body || {};

  if (!isString(title, 200))           return res.status(400).json({ error: 'title is required (max 200 chars)' });
  if (!isString(description, 2000))    return res.status(400).json({ error: 'description is required (max 2000 chars)' });
  if (!isHttpsUrl(thumbnail_url))      return res.status(400).json({ error: 'thumbnail_url must be a valid HTTPS URL' });
  if (!isHttpsUrl(video_url))          return res.status(400).json({ error: 'video_url must be a valid HTTPS URL' });

  const video = {
    id:            crypto.randomBytes(10).toString('hex'),
    title:         title.trim(),
    description:   description.trim(),
    thumbnail_url: thumbnail_url.trim(),
    video_url:     video_url.trim(),
    assembly_id:   typeof assembly_id === 'string' ? assembly_id.slice(0, 64) : null,
    created_at:    new Date().toISOString(),
  };

  videoStore.unshift(video);   // newest first
  schedulePersist();

  res.status(201).json({ success: true, video });
});

// Edit video metadata
app.put('/api/admin/edit/:id', requireAuth, (req, res) => {
  const idx = videoStore.findIndex(v => v.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Video not found' });

  const { title, description } = req.body || {};

  if (title !== undefined && !isString(title, 200))
    return res.status(400).json({ error: 'Invalid title' });
  if (description !== undefined && !isString(description, 2000))
    return res.status(400).json({ error: 'Invalid description' });

  if (title)       videoStore[idx].title       = title.trim();
  if (description) videoStore[idx].description = description.trim();
  videoStore[idx].updated_at = new Date().toISOString();

  schedulePersist();
  res.json({ success: true, video: videoStore[idx] });
});

// Delete video entry
app.delete('/api/admin/delete/:id', requireAuth, (req, res) => {
  const idx = videoStore.findIndex(v => v.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Video not found' });

  videoStore.splice(idx, 1);
  schedulePersist();
  res.json({ success: true });
});

// Logout (invalidate token)
app.post('/api/admin/logout', requireAuth, (req, res) => {
  sessions.delete(req.headers['x-admin-token']);
  res.json({ success: true });
});

// SPA catch-all (Express 5 requires named wildcard)
app.get('/{*path}', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// ─── First-run terminal setup ─────────────────────────────────────────────────
function ask(rl, question) {
  return new Promise(resolve => rl.question(question, resolve));
}

async function runSetup() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  console.log('\n');
  console.log('  ░█████╗░███╗░░██╗██╗███╗░░░███╗███████╗██╗░░██╗');
  console.log('  ██╔══██╗████╗░██║██║████╗░████║██╔════╝╚██╗██╔╝');
  console.log('  ███████║██╔██╗██║██║██╔████╔██║█████╗░░░╚███╔╝░');
  console.log('  ██╔══██║██║╚████║██║██║╚██╔╝██║██╔══╝░░░██╔██╗░');
  console.log('  ██║░░██║██║░╚███║██║██║░╚═╝░██║███████╗██╔╝╚██╗');
  console.log('  ╚═╝░░╚═╝╚═╝░░╚══╝╚═╝╚═╝░░░░╚═╝╚══════╝╚═╝░░╚═╝');
  console.log('\n  ── First-Time Configuration ──\n');

  const getRequired = async (prompt, minLen = 4) => {
    let val = '';
    while (!val || val.trim().length < minLen) {
      val = await ask(rl, prompt);
      if (val.trim().length < minLen)
        console.log(`  ⚠  Must be at least ${minLen} characters.`);
    }
    return val.trim();
  };

  const transloadit_key    = await getRequired('  Transloadit Auth Key    → ', 8);
  const transloadit_secret = await getRequired('  Transloadit Auth Secret → ', 8);
  const template_id        = await getRequired('  Template ID             → ', 4);
  const admin_password     = await getRequired('  Admin Password (min 8)  → ', 8);

  rl.close();

  const data = {
    config: { transloadit_key, transloadit_secret, template_id, admin_password },
    videos: [],
  };

  // Write atomically
  const tmp = API_FILE + '.init~';
  await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await fs.promises.rename(tmp, API_FILE);

  console.log('\n  ✓ Configuration saved to API.json\n');
  return data;
}

// ─── Bootstrap ────────────────────────────────────────────────────────────────
async function bootstrap() {
  let data;

  try {
    const raw = await fs.promises.readFile(API_FILE, 'utf8');
    data      = JSON.parse(raw);
    const c   = data?.config;
    const ok  = c?.transloadit_key && c?.transloadit_secret &&
                c?.template_id     && c?.admin_password;
    if (!ok) throw new Error('Incomplete configuration — re-running setup.');
  } catch (err) {
    console.warn('\n  [CONFIG]', err.message);
    data = await runSetup();
  }

  cfg        = data.config;
  videoStore = Array.isArray(data.videos) ? data.videos : [];

  // Resolve local LAN IP
  let lanIp = '127.0.0.1';
  outer: for (const iface of Object.values(os.networkInterfaces())) {
    for (const addr of iface) {
      if (addr.family === 'IPv4' && !addr.internal) { lanIp = addr.address; break outer; }
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    const pad = (s, n) => s + ' '.repeat(Math.max(0, n - s.length));
    const W   = 52;
    const border = '═'.repeat(W);
    console.log(`\n  ╔${border}╗`);
    console.log(`  ║${pad('', W)}║`);
    console.log(`  ║${pad('       ⸸  ANIMEX  IS  LIVE  ⸸', W)}║`);
    console.log(`  ║${pad('', W)}║`);
    console.log(`  ╠${border}╣`);
    console.log(`  ║  ${pad(`Local    →  http://localhost:${PORT}`, W - 2)}║`);
    console.log(`  ║  ${pad(`Network  →  http://${lanIp}:${PORT}`, W - 2)}║`);
    console.log(`  ╠${border}╣`);
    console.log(`  ║  ${pad(`Videos in library : ${videoStore.length}`, W - 2)}║`);
    console.log(`  ║  ${pad(`Active sessions   : ${sessions.size}`, W - 2)}║`);
    console.log(`  ║${pad('', W)}║`);
    console.log(`  ╚${border}╝\n`);
  });
}

// Graceful shutdown
process.on('SIGINT',  () => { console.log('\n  [ANIMEX] Shutting down…'); process.exit(0); });
process.on('SIGTERM', () => { console.log('\n  [ANIMEX] Terminated.');   process.exit(0); });

bootstrap().catch(err => {
  console.error('\n  [FATAL]', err.message);
  process.exit(1);
});
