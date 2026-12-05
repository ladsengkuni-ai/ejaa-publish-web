// Ejaa Publish Web v1 — web publish milik Joko sendiri (tanpa Postiz)
// Alur: upload video di web ini -> isi judul/deskripsi/hashtag (dari Ejaa/Muse)
//      -> Publish Sekarang atau Jadwalkan -> server upload ke YouTube via YouTube Data API v3
// v1 hanya YouTube. Facebook ditambahkan di v8 (OAuth + pilih Fanspage +
// publish video ke Fanspage). TikTok / Instagram menyusul, masing-masing
// butuh aplikasi developer sendiri (lihat ROADMAP.md).
require('dotenv').config();
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
// CORS untuk Ejaa Enterprise: halaman Ejaa jalan di browser Joko,
// jadi fetch dari Ejaa ke localhost:3000 ini harus diizinkan browser.
// Tanpa header ini, browser memblokir "Kirim Langsung" dari Ejaa.
// Catatan: ini hanya mengizinkan browser di komputer Joko sendiri;
// server tetap hanya bisa dijangkau dari komputer itu, bukan dari internet.
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
// Kata sandi (WAJIB kalau web dijadikan online, karena siapa pun di internet
// bisa membuka alamat web itu). Isi PUBLISH_PASSWORD di hosting, lalu buka
// /login.html dan masukkan kata sandi itu. Mode lokal tanpa password = tanpa login.
const PUBLISH_PASSWORD = process.env.PUBLISH_PASSWORD || '';
app.post('/api/login', (req, res) => {
  if (!PUBLISH_PASSWORD) return res.json({ ok: true });
  const isForm = req.is('application/x-www-form-urlencoded');
  if (req.body && req.body.password === PUBLISH_PASSWORD) {
    // Express sudah meng-encode nilai cookie sendiri; jangan encode lagi
    // (dulu double-encode membuat cookie tidak cocok saat dibaca balik).
    // secure hanya bila HTTPS (Railway) supaya login lokal http tetap jalan.
    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.cookie('ejaa_key', PUBLISH_PASSWORD, { httpOnly: true, sameSite: 'lax', secure: isHttps, maxAge: 30*24*3600*1000 });
    if (isForm) return res.redirect('/');
    return res.json({ ok: true });
  }
  if (isForm) return res.redirect('/login.html?error=1');
  res.status(401).json({ ok: false, error: 'Kata sandi salah' });
});
app.use((req, res, next) => {
  if (!PUBLISH_PASSWORD) return next();
  if (req.path === '/login.html' || req.path === '/api/login' || req.path.startsWith('/auth/youtube') || req.path.startsWith('/auth/facebook')) return next();
  // Kirim Langsung dari Ejaa Enterprise: cookie login tidak ikut terkirim
  // lintas situs, jadi Ejaa mengirim kunci lewat ?key= atau header
  // x-publish-key (isinya sama dengan PUBLISH_PASSWORD). Tanpa kunci yang
  // benar, endpoint ini tetap tertutup. Status YouTube (hanya boolean)
  // boleh dibaca tanpa login supaya tombol Cek Status di Ejaa bekerja.
  if (req.path === '/api/youtube/status' || req.path === '/api/facebook/status') return next();
  if (req.path === '/api/import-package' || req.path === '/api/import-with-video' || req.path === '/api/import-photo-batch') {
    const key = req.query.key || req.headers['x-publish-key'];
    if (key && key === PUBLISH_PASSWORD) return next();
  }
  const cookie = req.headers.cookie || '';
  const key = cookie.split(';').map(s => s.trim()).find(s => s.startsWith('ejaa_key='));
  if (key) {
    try { if (decodeURIComponent(key.slice('ejaa_key='.length)) === PUBLISH_PASSWORD) return next(); } catch { /* abaikan cookie rusak */ }
  }
  if (req.path.startsWith('/api/')) return res.status(401).json({ ok: false, error: 'Login dulu di /login.html' });
  return res.redirect('/login.html');
});
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// DATA_DIR: di hosting online, isi dengan path volume persisten (misal /data).
// Kalau tidak diisi, pakai folder server seperti di PC (lokal).
const DATA_DIR = process.env.DATA_DIR || __dirname;
const DB = path.join(DATA_DIR, 'jobs.json');
const TOKENS = path.join(DATA_DIR, 'tokens.json');
function fileHash(p) { try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } catch { return null; } }
function normTags(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') return v.split(',').map(s => s.trim().replace(/^#/, '')).filter(Boolean);
  return [];
}
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
function loadSettings() { try { return { autoScheduleFb: true, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) }; } catch { return { autoScheduleFb: true }; } }
function saveSettings(s) { try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2)); } catch {} }
const schedulingBatches = new Set();
async function schedulePhotoBatch(batchId) {
  if (schedulingBatches.has(batchId)) return { ok: false, error: 'Batch sedang dijadwalkan' };
  schedulingBatches.add(batchId);
  try {
    return await runSchedulePhotoBatch(batchId);
  } finally {
    schedulingBatches.delete(batchId);
  }
}
function loadJobs() {
  try {
    const d = JSON.parse(fs.readFileSync(DB, 'utf8'));
    if (!Array.isArray(d)) return [];
    return d.map(j => ({ ...j, tags: normTags(j.tags) }));
  } catch { return []; }
}
function saveJobs(j) { fs.writeFileSync(DB, JSON.stringify(j, null, 2)); }

const upload = multer({
  dest: path.join(DATA_DIR, 'uploads'),
  limits: { fileSize: 1024 * 1024 * 1024 * 4 } // 4 GB, YouTube long video
});

function oauthClient() {
  // Kalau variabel ini kosong di Railway, Google akan gagal dengan error
  // "Cannot read properties of undefined (reading 'client_id')" — itu
  // artinya server jalan tanpa Client ID/Secret. Pesan ini yang ditampilkan,
  // bukan error aneh dari library Google.
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    throw new Error('GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET tidak terbaca di server. Cek Railway > Variables (harus ada 5 variabel), lalu Redeploy.');
  }
  if (!process.env.GOOGLE_REDIRECT_URI) {
    throw new Error('GOOGLE_REDIRECT_URI tidak terbaca di server. Isi dengan alamat online + /auth/youtube/callback, lalu Redeploy.');
  }
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
  );
}
function loadTokens() {
  try { return JSON.parse(fs.readFileSync(TOKENS, 'utf8')); } catch { return null; }
}
function youtubeClient() {
  // Klien YouTube dari token yang tersimpan; null kalau belum terhubung.
  const tokens = loadTokens();
  if (!tokens) return null;
  const auth = oauthClient();
  auth.setCredentials(tokens);
  return google.youtube({ version: 'v3', auth });
}

// 1. Hubungkan YouTube
app.get('/auth/youtube', (req, res) => {
  const auth = oauthClient();
  const url = auth.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube']
  });
  res.redirect(url);
});
app.get('/auth/youtube/callback', async (req, res) => {
  try {
    if (req.query.error) return res.status(400).send('Google menolak: ' + req.query.error + ' — ' + (req.query.error_description || ''));
    if (!req.query.code) return res.status(400).send('Tidak ada kode dari Google. Ulangi dari tombol Hubungkan YouTube, jangan buka alamat callback ini langsung.');
    const auth = oauthClient();
    const { tokens } = await auth.getToken(req.query.code);
    if (!tokens) throw new Error('Google tidak mengembalikan token. Coba lagi dari tombol Hubungkan YouTube.');
    fs.writeFileSync(TOKENS, JSON.stringify(tokens, null, 2));
    res.send('YouTube sudah terhubung. Tutup tab ini, kembali ke web Ejaa Publish.');
  } catch (e) {
    res.status(500).send('Gagal hubungkan YouTube: ' + e.message);
  }
});

// ================= FACEBOOK (v8) =================
// Cara kerja: Joko membuat aplikasi sendiri di developers.facebook.com
// (lihat PANDUAN_FACEBOOK.txt), lalu server memakai App ID/Secret itu
// untuk login Facebook (OAuth) dan mengambil daftar Fanspage yang dia
// kelola. Video diterbitkan ke Fanspage yang dipilih via Graph API.
// Token user long-lived (~60 hari) + token tiap Fanspage disimpan di
// fb-tokens.json (di DATA_DIR, ikut volume persisten di Railway).
const FB_TOKENS = path.join(DATA_DIR, 'fb-tokens.json');
const FB_API = 'https://graph.facebook.com/v19.0';
function loadFbTokens() { try { return JSON.parse(fs.readFileSync(FB_TOKENS, 'utf8')); } catch { return null; } }
function saveFbTokens(x) { fs.writeFileSync(FB_TOKENS, JSON.stringify(x, null, 2)); }
function fbConfigured() { return !!(process.env.FACEBOOK_APP_ID && process.env.FACEBOOK_APP_SECRET && process.env.FACEBOOK_REDIRECT_URI); }

// 1d. Hubungkan Facebook (OAuth)
app.get('/auth/facebook', (req, res) => {
  if (!fbConfigured()) return res.status(500).send('FACEBOOK_APP_ID / FACEBOOK_APP_SECRET / FACEBOOK_REDIRECT_URI belum diisi di server. Lihat PANDUAN_FACEBOOK.txt, isi Variables di Railway, lalu Redeploy.');
  const q = new URLSearchParams({
    client_id: process.env.FACEBOOK_APP_ID,
    redirect_uri: process.env.FACEBOOK_REDIRECT_URI,
    scope: 'pages_show_list,pages_read_engagement,pages_manage_posts',
    response_type: 'code'
  });
  res.redirect('https://www.facebook.com/v19.0/dialog/oauth?' + q.toString());
});
app.get('/auth/facebook/callback', async (req, res) => {
  try {
    if (req.query.error) return res.status(400).send('Facebook menolak: ' + req.query.error + ' — ' + (req.query.error_description || ''));
    if (!req.query.code) return res.status(400).send('Tidak ada kode dari Facebook. Ulangi dari tombol Hubungkan Facebook.');
    // Tukar kode -> token pendek -> token panjang (~60 hari)
    const tokUrl = new URL(FB_API + '/oauth/access_token');
    tokUrl.searchParams.set('client_id', process.env.FACEBOOK_APP_ID);
    tokUrl.searchParams.set('client_secret', process.env.FACEBOOK_APP_SECRET);
    tokUrl.searchParams.set('redirect_uri', process.env.FACEBOOK_REDIRECT_URI);
    tokUrl.searchParams.set('code', req.query.code);
    const short = await (await fetch(tokUrl)).json();
    if (short.error) throw new Error('Facebook: ' + (short.error.message || 'gagal tukar kode'));
    const longUrl = new URL(FB_API + '/oauth/access_token');
    longUrl.searchParams.set('grant_type', 'fb_exchange_token');
    longUrl.searchParams.set('client_id', process.env.FACEBOOK_APP_ID);
    longUrl.searchParams.set('client_secret', process.env.FACEBOOK_APP_SECRET);
    longUrl.searchParams.set('fb_exchange_token', short.access_token);
    const long = await (await fetch(longUrl)).json();
    if (long.error) throw new Error('Facebook: ' + (long.error.message || 'gagal perpanjang token'));
    // Daftar Fanspage yang dikelola akun ini, beserta token tiap halaman
    const meUrl = new URL(FB_API + '/me/accounts');
    meUrl.searchParams.set('access_token', long.access_token);
    const pages = await (await fetch(meUrl)).json();
    if (pages.error) throw new Error('Facebook: ' + (pages.error.message || 'gagal membaca Fanspage'));
    const list = (pages.data || []).map(pg => ({ id: pg.id, name: pg.name, access_token: pg.access_token }));
    if (!list.length) return res.send('Facebook terhubung, tapi akun ini tidak mengelola Fanspage apa pun. Buat dulu Fanspage di Facebook, lalu ulangi Hubungkan Facebook.');
    saveFbTokens({ userToken: long.access_token, pages: list, selectedPageId: list[0].id, connectedAt: new Date().toISOString() });
    res.send('Facebook sudah terhubung. ' + list.length + ' Fanspage ditemukan, halaman pertama terpilih otomatis. Tutup tab ini, kembali ke web Ejaa Publish dan pilih Fanspage di bagian Konek Platform.');
  } catch (e) {
    res.status(500).send('Gagal hubungkan Facebook: ' + e.message);
  }
});
app.get('/api/facebook/status', (req, res) => {
  const fb = loadFbTokens();
  res.json({
    configured: fbConfigured(),
    connected: !!fb,
    pages: fb ? fb.pages.map(pg => ({ id: pg.id, name: pg.name })) : [],
    selectedPageId: fb ? fb.selectedPageId : null
  });
});

// 1e. Analitik Fanspage Facebook yang terhubung (terpisah dari YouTube).
// Menampilkan: nama + jumlah pengikut halaman, dan 10 postingan terbaru
// beserta suka/komentar/bagikan. Memakai izin pages_read_engagement
// yang sudah ditambahkan di aplikasi Meta. Jangkauan/impresi butuh
// izin tambahan read_insights (belum ditambahkan) — jadi belum tampil.
app.get('/api/facebook/analytics', async (req, res) => {
  try {
    const fb = loadFbTokens();
    if (!fb) return res.json({ ok: false, error: 'Facebook belum terhubung' });
    const page = fb.pages.find(pg => pg.id === fb.selectedPageId) || fb.pages[0];
    if (!page) return res.json({ ok: false, error: 'Tidak ada Fanspage' });
    const infoUrl = new URL(FB_API + '/' + page.id);
    infoUrl.searchParams.set('fields', 'name,followers_count,fan_count');
    infoUrl.searchParams.set('access_token', page.access_token);
    const info = await (await fetch(infoUrl, { signal: AbortSignal.timeout(12000) })).json();
    if (info.error) throw new Error(info.error.message || 'Gagal membaca halaman');
    const postsUrl = new URL(FB_API + '/' + page.id + '/posts');
    postsUrl.searchParams.set('fields', 'id,message,created_time,permalink_url,likes.summary(true),comments.summary(true),shares');
    postsUrl.searchParams.set('limit', '10');
    postsUrl.searchParams.set('access_token', page.access_token);
    const postsData = await (await fetch(postsUrl, { signal: AbortSignal.timeout(12000) })).json();
    const posts = (postsData.data || []).map(po => ({
      id: po.id,
      message: (po.message || '').slice(0, 140),
      created: po.created_time,
      url: po.permalink_url || ('https://www.facebook.com/' + po.id),
      likes: (po.likes && po.likes.summary && po.likes.summary.total_count) || 0,
      comments: (po.comments && po.comments.summary && po.comments.summary.total_count) || 0,
      shares: (po.shares && po.shares.count) || 0
    }));
    const totalLikes = posts.reduce((a, x) => a + x.likes, 0);
    const totalComments = posts.reduce((a, x) => a + x.comments, 0);
    // Jangkauan 7 hari terakhir (butuh izin read_insights; bila belum
    // ada, dilewati dengan sopan dan reach=null).
    let reach = null, engaged = null;
    try {
      const now = Math.floor(Date.now() / 1000);
      const since = now - 7 * 24 * 3600;
      const insUrl = new URL(FB_API + '/' + page.id + '/insights');
      insUrl.searchParams.set('metric', 'page_impressions,page_engaged_users');
      insUrl.searchParams.set('period', 'day');
      insUrl.searchParams.set('since', String(since));
      insUrl.searchParams.set('until', String(now));
      insUrl.searchParams.set('access_token', page.access_token);
      const ins = await (await fetch(insUrl, { signal: AbortSignal.timeout(12000) })).json();
      if (!ins.error && Array.isArray(ins.data)) {
        const sum = (name) => (ins.data.find(d => d.name === name)?.values || []).reduce((a, v) => a + (v.value || 0), 0);
        reach = sum('page_impressions');
        engaged = sum('page_engaged_users');
      }
    } catch {}
    res.json({ ok: true, page: {
      name: info.name || page.name,
      followers: info.followers_count || 0,
      fans: info.fan_count || 0,
      posts: posts,
      totalLikes, totalComments,
      reach, engaged
    }});
  } catch (e) {
    res.json({ ok: false, error: e.message || 'Gagal membaca analitik Facebook' });
  }
});

app.post('/api/facebook/select-page', (req, res) => {
  const fb = loadFbTokens();
  if (!fb) return res.status(400).json({ ok: false, error: 'Facebook belum terhubung' });
  const page = fb.pages.find(pg => pg.id === (req.body && req.body.pageId));
  if (!page) return res.status(400).json({ ok: false, error: 'Fanspage tidak ketemu' });
  fb.selectedPageId = page.id;
  saveFbTokens(fb);
  res.json({ ok: true, page: { id: page.id, name: page.name } });
});
app.post('/api/facebook/disconnect', (req, res) => {
  try { fs.unlinkSync(FB_TOKENS); } catch {}
  res.json({ ok: true });
});

// 3b. Terbitkan video job ke Fanspage Facebook yang dipilih
app.post('/api/publish-facebook/:id', async (req, res) => {
  const jobs = loadJobs();
  const job = jobs.find(j => j.id === req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: 'Job tidak ketemu' });
  if (!job.file) return res.status(400).json({ ok: false, error: 'Job ini belum ada file videonya. Video hanya bisa masuk dari Ejaa Enterprise.' });
  const fb = loadFbTokens();
  if (!fb) return res.status(400).json({ ok: false, error: 'Facebook belum terhubung. Klik Hubungkan Facebook dulu.' });
  const page = fb.pages.find(pg => pg.id === fb.selectedPageId) || fb.pages[0];
  if (!page) return res.status(400).json({ ok: false, error: 'Tidak ada Fanspage. Hubungkan ulang Facebook.' });
  try {
    const filePath = path.join(DATA_DIR, 'uploads', job.file);
    const form = new FormData();
    form.append('source', new Blob([fs.readFileSync(filePath)]), job.filename || 'video.mp4');
    form.append('title', job.title || '');
    form.append('description', (job.description || '') + ((job.tags || []).length ? '\n\n' + job.tags.map(x => '#' + x).join(' ') : ''));
    const r = await fetch(FB_API + '/' + page.id + '/videos?access_token=' + encodeURIComponent(page.access_token), { method: 'POST', body: form });
    const out = await r.json();
    if (out.error) throw new Error(out.error.message || 'Facebook menolak upload');
    job.facebookId = out.id;
    job.facebookUrl = 'https://www.facebook.com/' + page.id + '/videos/' + out.id;
    job.facebookStatus = 'terbit';
    saveJobs(jobs);
    res.json({ ok: true, job });
  } catch (e) {
    job.facebookStatus = 'gagal';
    job.facebookError = e.message;
    saveJobs(jobs);
    res.status(500).json({ ok: false, error: e.message, job });
  }
});

app.get('/api/youtube/status', (req, res) => {
  // configured = Client ID/Secret terbaca di server (tanpa menampilkan isinya).
  // Kalau configured false, tombol Hubungkan YouTube pasti gagal — perbaiki Variables dulu.
  res.json({ connected: !!loadTokens(), configured: !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) });
});

// 0b. Analisis perkembangan channel YouTube yang terhubung (TARA).
// Statistik channel + 5 video terbaru dengan jumlah tontonan, untuk kartu
// "Perkembangan Channel" di halaman utama. Gagal dengan sopan bila token
// belum ada / API belum diizinkan.
app.get('/api/youtube/analytics', async (req, res) => {
  try {
    const yt = youtubeClient();
    if (!yt) return res.json({ ok: false, error: 'YouTube belum terhubung' });
    const ch = await yt.channels.list({ part: 'snippet,statistics,contentDetails', mine: true });
    const c = ch.data.items && ch.data.items[0];
    if (!c) return res.json({ ok: false, error: 'Channel tidak ditemukan' });
    const s = c.statistics || {};
    const sn = c.snippet || {};
    let videos = [];
    try {
      const pl = c.contentDetails && c.contentDetails.relatedPlaylists && c.contentDetails.relatedPlaylists.uploads;
      if (pl) {
        const items = await yt.playlistItems.list({ part: 'contentDetails', playlistId: pl, maxResults: 5 });
        const ids = (items.data.items || []).map(i => i.contentDetails.videoId).filter(Boolean);
        if (ids.length) {
          const vs = await yt.videos.list({ part: 'snippet,statistics', id: ids.join(',') });
          videos = (vs.data.items || []).map(v => ({
            title: v.snippet.title,
            views: Number(v.statistics.viewCount || 0),
            likes: Number(v.statistics.likeCount || 0),
            publishedAt: v.snippet.publishedAt,
            url: 'https://www.youtube.com/watch?v=' + v.id
          }));
        }
      }
    } catch (e) { videos = []; }
    res.json({ ok: true, channel: {
      name: sn.title || 'Channel kamu',
      thumb: (sn.thumbnails && sn.thumbnails.default && sn.thumbnails.default.url) || '',
      subscribers: Number(s.subscriberCount || 0),
      views: Number(s.viewCount || 0),
      videos: Number(s.videoCount || 0),
      recent: videos
    }});
  } catch (e) {
    res.json({ ok: false, error: e.message || 'Gagal membaca analitik' });
  }
});

// 1b. Terima paket dari Ejaa Enterprise (paket-ejaa.json)
// Ejaa Enterprise tidak bisa langsung memanggil localhost di komputermu,
// jadi Ejaa mengunduh paket JSON, lalu web ini yang mengimpornya.
// Isi paket: { title, description, hashtags/tags, schedule, videoFilename, project }
// Endpoint ini menyimpan paket sebagai job "paket-dari-ejaa" —
// lalu Joko upload file videonya ke job itu, dan publish seperti biasa.
app.post('/api/import-package', (req, res) => {
  const p = req.body || {};
  if (!p.title) return res.status(400).json({ ok: false, error: 'Paket Ejaa tidak ada judulnya' });
  const jobs = loadJobs();
  const job = {
    id: Date.now().toString(),
    filename: p.videoFilename || p.filename || '',
    file: null,
    title: p.title,
    description: p.description || '',
    tags: normTags(p.tags || p.hashtags),
    schedule: p.schedule || p.scheduleText || '',
    publishAt: p.publishAt || '',
    fromEjaa: true,
    project: p.project || p.projectName || '',
    status: 'paket-dari-ejaa',
    youtubeUrl: null,
    createdAt: new Date().toISOString()
  };
  jobs.unshift(job);
  saveJobs(jobs);
  res.json({ ok: true, job });
});

// 1c. Impor paket + video sekaligus (kirim otomatis dari Ejaa Enterprise)
// Dipakai server Ejaa setelah video selesai dianalisis: satu request berisi
// file video + paket (judul/deskripsi/hashtag/jadwal riset). Kunci kirim
// lewat header x-publish-key kalau web dikunci kata sandi.
app.post('/api/import-with-video', upload.single('video'), (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, error: 'Tidak ada file video' });
  const b = req.body || {};
  if (!b.title) return res.status(400).json({ ok: false, error: 'Paket tidak ada judulnya' });
  const jobs = loadJobs();
  const job = {
    id: Date.now().toString(),
    filename: req.file.originalname,
    file: req.file.filename,
    title: b.title,
    description: b.description || '',
    tags: (b.tags || '').split(',').map(s => s.trim()).filter(Boolean),
    schedule: b.schedule || '',
    publishAt: b.publishAt || '',
    fromEjaa: true,
    project: b.project || '',
    status: 'siap',
    youtubeUrl: null,
    createdAt: new Date().toISOString()
  };
  jobs.unshift(job);
  saveJobs(jobs);
  res.json({ ok: true, job });
});


// ================= BATCH FOTO FACEBOOK (v9) =================
// Dari Ejaa Enterprise: satu batch berisi banyak foto (misal 48 foto),
// masing-masing dengan caption Inggris + hashtag + jam tayang sendiri.
// Foto disimpan sebagai job kind:'photo', lalu dijadwalkan ke Fanspage
// lewat Graph API: upload foto dengan published=false +
// scheduled_publish_time (detik Unix). Facebook sendiri yang menyimpan
// jadwalnya — server tidak perlu menyala terus. Syarat Facebook:
// jadwal minimal 10 menit ke depan, maksimal 75 hari ke depan.
const photoUpload = multer({
  dest: path.join(DATA_DIR, 'uploads'),
  limits: { fileSize: 1024 * 1024 * 200, files: 48 } // 200 MB per foto, maks 48 foto
});

// Terima satu batch foto dari Ejaa: file foto + JSON items
// items: [{ filename, caption, hashtags:[], publishAt }]
// Menerima field apa pun dari Ejaa: batch / items / data (JSON string atau
// objek), dan file foto dari field apa pun (photos / photo / file / files).
// Foto dicocokkan ke item berdasarkan nama berkas, atau bila tidak cocok,
// berdasarkan urutan (foto ke-n untuk item ke-n) — supaya batch tidak
// pernah gagal hanya karena nama field berbeda.
app.post('/api/import-photo-batch', photoUpload.any(), (req, res) => {
  let items = [];
  const raw = req.body.batch || req.body.items || req.body.data || req.body.photos;
  try { items = typeof raw === 'string' ? JSON.parse(raw) : (raw || []); } catch { return res.status(400).json({ ok: false, error: 'Data batch tidak bisa dibaca' }); }
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ ok: false, error: 'Batch kosong' });
  if (!req.files || !req.files.length) return res.status(400).json({ ok: false, error: 'Tidak ada file foto' });
  const byName = {};
  req.files.forEach(f => { byName[f.originalname] = f; });
  const jobs = loadJobs();
  const batchId = 'batch-' + Date.now().toString();
  const made = [];
  const seenHashes = new Set(jobs.map(j => j.hash).filter(Boolean));
  const batchHashes = new Set();
  const skipped = [];
  items.forEach((it, idx) => {
    const f = byName[it.filename] || byName[it.name] || req.files[idx];
    if (!f) return; // foto yang tidak terkirim dilewati, dicatat di bawah
    const hash = fileHash(f.path);
    if (hash && (seenHashes.has(hash) || batchHashes.has(hash))) { skipped.push(f.originalname); return; } // duplikat: isi foto sama
    if (hash) batchHashes.add(hash);
    const job = {
      id: Date.now().toString() + '-' + made.length,
      kind: 'photo',
      platform: 'facebook',
      batchId,
      filename: f.originalname,
      file: f.filename,
      hash: hash || null,
      title: (it.caption || f.originalname).split('\n')[0].slice(0, 120),
      description: it.caption || '',
      tags: normTags(it.hashtags),
      publishAt: it.publishAt || '',
      status: 'siap',
      facebookUrl: null,
      facebookStatus: null,
      createdAt: new Date().toISOString()
    };
    jobs.unshift(job);
    made.push(job);
  });
  saveJobs(jobs);
  const missing = items.filter((it, idx) => !(byName[it.filename] || byName[it.name] || req.files[idx])).map(it => it.filename || it.name);
  res.json({ ok: true, batchId, count: made.length, missing, duplicates: skipped.length, skipped });
  // Jadwalkan otomatis ke Facebook begitu batch masuk (bila diaktifkan dan
  // Facebook terhubung). Berjalan di latar belakang supaya jawaban import
  // tidak menunggu 48 unggahan; status tiap foto bisa dipantau di Antrean.
  if (made.length && loadSettings().autoScheduleFb && loadFbTokens()) {
    setImmediate(() => { schedulePhotoBatch(batchId).catch(e => console.error('auto-schedule gagal:', e.message)); });
  }
});

// Kirim satu foto job ke Fanspage: langsung terbit, atau terjadwal
// bila publishAt-nya lebih dari 10 menit ke depan.
async function postPhotoToPage(job, page) {
  const filePath = path.join(DATA_DIR, 'uploads', job.file);
  const form = new FormData();
  form.append('source', new Blob([fs.readFileSync(filePath)]), job.filename || 'foto.jpg');
  const caption = (job.description || '') + ((job.tags || []).length ? '\n\n' + job.tags.map(x => '#' + x).join(' ') : '');
  form.append('caption', caption);
  let sched = null;
  if (job.publishAt) {
    const when = Math.floor(new Date(job.publishAt).getTime() / 1000);
    const now = Math.floor(Date.now() / 1000);
    if (when > now + 600 && when < now + 75 * 24 * 3600) { // 10 menit – 75 hari
      form.append('published', 'false');
      form.append('scheduled_publish_time', String(when));
      sched = job.publishAt;
    }
  }
  const r = await fetch(FB_API + '/' + page.id + '/photos?access_token=' + encodeURIComponent(page.access_token), { method: 'POST', body: form });
  const out = await r.json();
  if (out.error) throw new Error(out.error.message || 'Facebook menolak foto');
  return { id: out.id, url: 'https://www.facebook.com/' + page.id + '/posts/' + out.id, scheduled: !!sched };
}

app.post('/api/publish-facebook-photo/:id', async (req, res) => {
  const jobs = loadJobs();
  const job = jobs.find(j => j.id === req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: 'Job tidak ketemu' });
  if (job.kind !== 'photo' || !job.file) return res.status(400).json({ ok: false, error: 'Job ini bukan foto' });
  const fb = loadFbTokens();
  if (!fb) return res.status(400).json({ ok: false, error: 'Facebook belum terhubung. Klik Hubungkan Facebook dulu.' });
  const page = fb.pages.find(pg => pg.id === fb.selectedPageId) || fb.pages[0];
  if (!page) return res.status(400).json({ ok: false, error: 'Tidak ada Fanspage. Hubungkan ulang Facebook.' });
  const myHash = job.hash || fileHash(path.join(DATA_DIR, 'uploads', job.file));
  if (myHash && jobs.some(j => j.id !== job.id && j.kind === 'photo' && (j.facebookStatus === 'terjadwal' || j.facebookStatus === 'terbit') && (j.hash || fileHash(path.join(DATA_DIR, 'uploads', j.file || ''))) === myHash)) {
    return res.status(400).json({ ok: false, error: 'Foto ini duplikat — sudah pernah dijadwalkan/diterbitkan, jadi dilewati.' });
  }
  try {
    const out = await postPhotoToPage(job, page);
    job.facebookId = out.id;
    job.facebookUrl = out.url;
    job.facebookStatus = out.scheduled ? 'terjadwal' : 'terbit';
    saveJobs(jobs);
    res.json({ ok: true, job });
  } catch (e) {
    job.facebookStatus = 'gagal';
    job.facebookError = e.message;
    saveJobs(jobs);
    res.status(500).json({ ok: false, error: e.message, job });
  }
});

// Jadwalkan SELURUH batch foto ke Fanspage, satu per satu berurutan.
app.post('/api/schedule-photo-batch/:batchId', async (req, res) => {
  const out = await schedulePhotoBatch(req.params.batchId);
  if (out.error) return res.status(400).json(out);
  res.json(out);
});

async function runSchedulePhotoBatch(batchId) {
  const jobs = loadJobs();
  const batch = jobs.filter(j => j.batchId === batchId && j.kind === 'photo');
  if (!batch.length) return { ok: false, error: 'Batch tidak ketemu' };
  const fb = loadFbTokens();
  if (!fb) return { ok: false, error: 'Facebook belum terhubung. Klik Hubungkan Facebook dulu.' };
  const page = fb.pages.find(pg => pg.id === fb.selectedPageId) || fb.pages[0];
  if (!page) return { ok: false, error: 'Tidak ada Fanspage. Hubungkan ulang Facebook.' };
  const hashOf = (job) => {
    if (job.hash) return job.hash;
    const h = fileHash(path.join(DATA_DIR, 'uploads', job.file || ''));
    if (h) job.hash = h;
    return h;
  };
  const postedHashes = new Set();
  jobs.forEach(j => { if (j.kind === 'photo' && (j.facebookStatus === 'terjadwal' || j.facebookStatus === 'terbit')) { const h = hashOf(j); if (h) postedHashes.add(h); } });
  const done = [], failed = [], dups = [], scheduledTimes = [];
  // Susun ulang jadwal: TIDAK ADA foto yang langsung terbit. Foto yang
  // jamnya sudah lewat digeser ke slot 30 menit berikutnya, berurutan,
  // mulai 11 menit dari sekarang (batas minimal Facebook 10 menit).
  // Slot juga tidak bertabrakan dengan foto batch ini yang sudah terjadwal.
  let slot = Date.now() + 11 * 60 * 1000;
  batch.forEach(j => { if (j.facebookStatus === 'terjadwal' && j.publishAt) { const t0 = new Date(j.publishAt).getTime(); if (!isNaN(t0)) slot = Math.max(slot, t0 + 30 * 60 * 1000); } });
  const sorted = [...batch].sort((a, b) => new Date(a.publishAt || 0) - new Date(b.publishAt || 0));
  for (const job of sorted) {
    if (job.facebookStatus === 'terjadwal' || job.facebookStatus === 'terbit') { done.push(job.id); continue; }
    const h = hashOf(job);
    if (h && postedHashes.has(h)) { job.facebookStatus = 'duplikat'; dups.push(job.id); saveJobs(jobs); continue; }
    let target = job.publishAt ? new Date(job.publishAt).getTime() : NaN;
    if (!target || isNaN(target) || target < slot) target = slot;
    job.publishAt = new Date(target).toISOString();
    slot = target + 30 * 60 * 1000;
    try {
      const out = await postPhotoToPage(job, page);
      job.facebookId = out.id;
      job.facebookUrl = out.url;
      job.facebookStatus = out.scheduled ? 'terjadwal' : 'terbit';
      if (out.scheduled) scheduledTimes.push(target);
      if (h) postedHashes.add(h);
      done.push(job.id);
    } catch (e) {
      job.facebookStatus = 'gagal';
      job.facebookError = e.message;
      failed.push({ id: job.id, error: e.message });
    }
    saveJobs(jobs);
    await new Promise(r => setTimeout(r, 800)); // jeda sopan antar upload
  }
  const first = scheduledTimes.length ? new Date(Math.min(...scheduledTimes)).toISOString() : null;
  const last = scheduledTimes.length ? new Date(Math.max(...scheduledTimes)).toISOString() : null;
  return { ok: failed.length === 0, done: done.length, duplicates: dups.length, failed, first, last };
}

// 2. Upload video ke web ini
app.post('/api/upload', upload.single('video'), (req, res) => {
  const jobs = loadJobs();
  const job = {
    id: Date.now().toString(),
    filename: req.file.originalname,
    file: req.file.filename,
    title: req.body.title || '',
    description: req.body.description || '',
    tags: (req.body.tags || '').split(',').map(s => s.trim()).filter(Boolean),
    status: 'siap',
    youtubeUrl: null,
    createdAt: new Date().toISOString()
  };
  jobs.unshift(job);
  saveJobs(jobs);
  res.json({ ok: true, job });
});

// 2b. Tempel file video ke paket Ejaa yang sudah diimpor (job tanpa file)
// Dipakai dari Antrean untuk job status paket-dari-ejaa.
app.post('/api/upload-to-job/:id', upload.single('video'), (req, res) => {
  const jobs = loadJobs();
  const job = jobs.find(j => j.id === req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: 'Job tidak ketemu' });
  if (!req.file) return res.status(400).json({ ok: false, error: 'Pilih dulu file videonya' });
  job.file = req.file.filename;
  job.filename = req.file.originalname;
  job.status = 'siap';
  saveJobs(jobs);
  res.json({ ok: true, job });
});

// 3. Publish / jadwalkan ke YouTube
app.post('/api/publish/:id', async (req, res) => {
  const jobs = loadJobs();
  const job = jobs.find(j => j.id === req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: 'Job tidak ketemu' });
  if (!job.file) return res.status(400).json({ ok: false, error: 'Job ini belum ada file videonya. Pilih dulu file video untuk paket ini di Antrean, lalu Upload.' });
  const tokens = loadTokens();
  if (!tokens) return res.status(400).json({ ok: false, error: 'YouTube belum terhubung. Klik Hubungkan YouTube dulu.' });

  const { title, description, tags, publishAt, privacy } = req.body;
  job.title = title || job.title;
  job.description = description || job.description;
  job.tags = tags || job.tags;
  job.status = 'mengunggah';
  saveJobs(jobs);

  try {
    const auth = oauthClient();
    auth.setCredentials(tokens);
    const youtube = google.youtube({ version: 'v3', auth });
    const filePath = path.join(DATA_DIR, 'uploads', job.file);
    const result = await youtube.videos.insert({
      part: ['snippet', 'status'],
      requestBody: {
        snippet: { title: job.title, description: job.description, tags: job.tags, categoryId: '22' },
        status: {
          privacyStatus: publishAt ? 'private' : (privacy || 'public'),
          publishAt: publishAt || undefined,
          selfDeclaredMadeForKids: false
        }
      },
      media: { body: fs.createReadStream(filePath) }
    });
    job.status = publishAt ? 'terjadwal' : 'terbit';
    job.youtubeUrl = 'https://www.youtube.com/watch?v=' + result.data.id;
    job.youtubeId = result.data.id;
    saveJobs(jobs);
    res.json({ ok: true, job });
  } catch (e) {
    job.status = 'gagal';
    job.error = e.message;
    saveJobs(jobs);
    res.status(500).json({ ok: false, error: e.message, job });
  }
});

app.get('/api/check-duplicates', (req, res) => {
  const jobs = loadJobs();
  let changed = false;
  const byHash = {};
  jobs.forEach(j => {
    if (j.kind !== 'photo' || !j.file) return;
    if (!j.hash) { const h = fileHash(path.join(DATA_DIR, 'uploads', j.file)); if (h) { j.hash = h; changed = true; } }
    if (!j.hash) return;
    (byHash[j.hash] = byHash[j.hash] || []).push({ id: j.id, filename: j.filename, batchId: j.batchId, facebookStatus: j.facebookStatus || null });
  });
  if (changed) saveJobs(jobs);
  const groups = Object.values(byHash).filter(g => g.length > 1);
  res.json({ ok: true, totalPhotos: Object.values(byHash).reduce((a, g) => a + g.length, 0), duplicateGroups: groups.length, duplicatePhotos: groups.reduce((a, g) => a + g.length - 1, 0), groups });
});

app.get('/api/settings', (req, res) => res.json(loadSettings()));
app.post('/api/settings', express.json(), (req, res) => {
  const s = loadSettings();
  if (typeof req.body.autoScheduleFb === 'boolean') s.autoScheduleFb = req.body.autoScheduleFb;
  saveSettings(s);
  res.json(s);
});

app.get('/api/jobs', (req, res) => res.json(loadJobs()));

app.listen(PORT, () => console.log('Ejaa Publish Web jalan di http://localhost:' + PORT));
