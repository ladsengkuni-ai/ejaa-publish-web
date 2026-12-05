// Ejaa Publish Web v1 — web publish milik Joko sendiri (tanpa Postiz)
// Alur: upload video di web ini -> isi judul/deskripsi/hashtag (dari Ejaa/Muse)
//      -> Publish Sekarang atau Jadwalkan -> server upload ke YouTube via YouTube Data API v3
// v1 hanya YouTube. TikTok / Instagram / Facebook menyusul, masing-masing
// butuh aplikasi developer sendiri (lihat ROADMAP.md).
require('dotenv').config();
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');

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
  if (req.path === '/login.html' || req.path === '/api/login' || req.path.startsWith('/auth/youtube')) return next();
  // Kirim Langsung dari Ejaa Enterprise: cookie login tidak ikut terkirim
  // lintas situs, jadi Ejaa mengirim kunci lewat ?key= atau header
  // x-publish-key (isinya sama dengan PUBLISH_PASSWORD). Tanpa kunci yang
  // benar, endpoint ini tetap tertutup. Status YouTube (hanya boolean)
  // boleh dibaca tanpa login supaya tombol Cek Status di Ejaa bekerja.
  if (req.path === '/api/youtube/status') return next();
  if (req.path === '/api/import-package' || req.path === '/api/import-with-video') {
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
function loadJobs() { try { return JSON.parse(fs.readFileSync(DB, 'utf8')); } catch { return []; } }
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
    tags: p.tags || p.hashtags || [],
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

app.get('/api/jobs', (req, res) => res.json(loadJobs()));

app.listen(PORT, () => console.log('Ejaa Publish Web jalan di http://localhost:' + PORT));
