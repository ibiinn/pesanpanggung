const express = require('express');
const app = express();
const http = require('http').createServer(app);
const io = require('socket.io')(http);
const path = require('path');
const fs = require('fs');
const { randomUUID, createHmac, timingSafeEqual } = require('crypto');
const QRCode = require('qrcode');
// Saat dijalankan sebagai tes, env dari proses tes yang dipakai supaya tidak
// menimpa konfigurasi dengan key produksi dari .env.
require('dotenv').config({ override: process.env.NODE_ENV !== 'test', quiet: true });

const MAX_WORDS = 20;
// Password admin dipisah per panggung. Saintdiva memakai ADMIN_PASSWORD dari
// .env; Djamoan punya ADMIN_PASSWORD_DJAMOAN (default: djamoanselalu).
const ADMIN_PASSWORDS = {
  saintdiva: process.env.ADMIN_PASSWORD || 'saintdivaselalu',
  djamoan: process.env.ADMIN_PASSWORD_DJAMOAN || 'djamoanselalu'
};
const PORT = process.env.PORT || 3000;
const PUBLIC_URL = process.env.PUBLIC_URL || `http://localhost:${PORT}`;

// ======================
// Kasera Pay Configuration
// ======================
// Key dan signing secret diambil dari dashboard Kasera Pay, menu Developer.
// Mode tes memakai kp_test_..., mode live kp_live_...
const KASERA_BASE_URL = (process.env.KASERA_PAY_BASE_URL || 'https://pay.kasera.id').replace(/\/+$/, '');
const KASERA_KEY = process.env.KASERA_PAY_KEY || '';
const KASERA_WEBHOOK_SECRET = process.env.KASERA_PAY_WEBHOOK_SECRET || '';
const hasKaseraKey = KASERA_KEY.length > 0;
const KASERA_SIGNATURE_TOLERANCE_SECONDS = 300;

console.log('PUBLIC_URL:', PUBLIC_URL);
console.log('Kasera Pay key terpasang:', hasKaseraKey,
  '(mode:', KASERA_KEY.startsWith('kp_live_') ? 'live' : (KASERA_KEY.startsWith('kp_test_') ? 'test' : 'tidak diketahui'), ')');
console.log('Kasera Pay webhook secret terpasang:', KASERA_WEBHOOK_SECRET.length > 0);

// ======================
// Kasera Pay: biaya QRIS
// ======================
// Tarif QRIS: 0,7% (dibulatkan ke atas) + Rp 250 per pembayaran berhasil
// sampai Rp 1.000.000, dan 1% dari seluruh nominal di atasnya.
const KASERA_QRIS_PERCENT_BPS = 70;
const KASERA_QRIS_FLAT_FEE = 250;
const KASERA_QRIS_LARGE_AMOUNT = 1000000;

function kaseraQrisFee(amount) {
  const gross = Math.max(0, Math.round(Number(amount) || 0));

  if (gross > KASERA_QRIS_LARGE_AMOUNT) {
    return Math.ceil(gross * 0.01);
  }

  return Math.ceil((gross * KASERA_QRIS_PERCENT_BPS) / 10000) + KASERA_QRIS_FLAT_FEE;
}

// Pembeli membayar nominal pokok + fee, supaya uang yang diterima tetap bulat
// sebesar nominal pokok yang dimasukkan.
function grossUpKaseraAmount(baseAmount) {
  const base = Math.max(0, Math.round(Number(baseAmount) || 0));
  let total = base;

  for (let i = 0; i < 6; i += 1) {
    const next = base + kaseraQrisFee(total);
    if (next === total) break;
    total = next;
  }

  return total;
}

async function kaseraRequest(method, pathname, options = {}) {
  const headers = {
    Authorization: `Bearer ${KASERA_KEY}`,
    Accept: 'application/json'
  };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;

  const res = await fetch(`${KASERA_BASE_URL}${pathname}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });

  const text = await res.text();
  let payload = {};
  try {
    payload = text ? JSON.parse(text) : {};
  } catch (parseErr) {
    payload = { raw: text.slice(0, 300) };
  }

  if (!res.ok) {
    const err = new Error(`Kasera Pay ${res.status}${payload?.error?.code ? ' ' + payload.error.code : ''}`);
    err.status = res.status;
    err.code = payload?.error?.code;
    err.payload = payload;
    throw err;
  }

  return payload;
}

function kaseraCreatePayment(payload, idempotencyKey) {
  return kaseraRequest('POST', '/v1/transactions', { body: payload, idempotencyKey });
}

function kaseraGetPayment(paymentRequestId) {
  return kaseraRequest('GET', `/v1/transactions/${encodeURIComponent(paymentRequestId)}`);
}

// Kasera membatasi pengecekan status (1 permintaan/detik per transaksi).
// Semua jalur (halaman QRIS, halaman return, background checker) lewat helper
// ini supaya tidak saling menabrak dan memicu 429.
const KASERA_MIN_CHECK_INTERVAL_MS = 5000;
const KASERA_RATE_LIMIT_BACKOFF_MS = 60000;
const KASERA_RATE_LIMIT_LOG_WINDOW_MS = 5 * 60 * 1000;
const kaseraCheckState = new WeakMap();

async function fetchKaseraTransaction(requestItem) {
  if (!hasKaseraKey || !requestItem.kaseraPaymentRequestId) {
    return { skipped: true };
  }

  const state = kaseraCheckState.get(requestItem) || { inFlight: false, nextAt: 0, failures: 0 };
  if (state.inFlight || Date.now() < state.nextAt) {
    return { skipped: true };
  }

  state.inFlight = true;
  kaseraCheckState.set(requestItem, state);

  try {
    const transaction = await kaseraGetPayment(requestItem.kaseraPaymentRequestId);
    state.nextAt = Date.now() + KASERA_MIN_CHECK_INTERVAL_MS;
    state.failures = 0;
    return { transaction };
  } catch (err) {
    state.failures += 1;
    const isRateLimit = err.status === 429;
    const backoffMs = isRateLimit
      ? KASERA_RATE_LIMIT_BACKOFF_MS
      : Math.min(30000 * 2 ** (state.failures - 1), 300000);
    state.nextAt = Date.now() + backoffMs;

    // Log sekali per masa backoff, bukan tiap percobaan, supaya log tidak banjir.
    const quiet = isRateLimit
      && state.lastRateLimitLogAt
      && Date.now() - state.lastRateLimitLogAt < KASERA_RATE_LIMIT_LOG_WINDOW_MS;

    if (!quiet) {
      if (isRateLimit) {
        state.lastRateLimitLogAt = Date.now();
        console.warn(`[Kasera] rate limit 429, cek ulang ${Math.round(backoffMs / 1000)}s lagi: ${requestItem.externalId}`);
      } else {
        console.warn(`[Kasera] cek status gagal (${err.status || 'jaringan'}): ${err.message} - ${requestItem.externalId}`);
      }
    }

    return { skipped: true, error: err };
  } finally {
    state.inFlight = false;
  }
}

// Status Kasera: pending | succeeded | expired | canceled | failed
function mapKaseraStatus(status) {
  const value = String(status || '').toLowerCase();
  if (value === 'succeeded' || value === 'paid') return 'paid';
  if (value === 'expired' || value === 'canceled' || value === 'cancelled' || value === 'failed') return 'failed';
  return 'pending';
}

// Header: Kasera-Signature-V1: t=<unix>,v1=<hex>[,v1=<hex>...]
// Yang ditandatangani: `${t}.${rawBody}` dengan HMAC-SHA256.
function verifyKaseraSignature(rawBody, header, secret) {
  if (!header || !secret) return false;

  const parts = String(header).split(',').map(part => part.trim());
  const timestampPart = parts.find(part => part.startsWith('t='));
  if (!timestampPart) return false;

  const timestamp = Number(timestampPart.slice(2));
  if (!Number.isFinite(timestamp)) return false;
  if (Math.abs(Date.now() / 1000 - timestamp) > KASERA_SIGNATURE_TOLERANCE_SECONDS) return false;

  const expected = Buffer.from(
    createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')
  );

  let matched = false;
  for (const part of parts) {
    if (!part.startsWith('v1=')) continue;
    const signature = Buffer.from(part.slice(3));
    if (signature.length === expected.length && timingSafeEqual(signature, expected)) {
      matched = true;
      break;
    }
  }

  return matched;
}

const bannedWords = [
  "anjing", "kontol", "memek", "tolol", "goblok", "ngentot"
];

// ======================
// UTIL
// ======================
function containsBadWord(text) {
  const lower = text.toLowerCase();
  return bannedWords.some(word => lower.includes(word));
}

function countWords(text) {
  return text.trim().split(/\s+/).length;
}

// ======================
// STORAGE (STABLE VERSION)
// ======================

// socket.id -> username
const socketToUser = new Map();

// username -> socket.id
const userToSocket = new Map();

// ======================
// PENONTON ONLINE
// ======================
// socket.id -> 'viewer' | 'stage' | 'admin'. Panggung dan panel admin tidak
// dihitung sebagai penonton supaya angkanya tidak menggelembung sendiri.
const socketRoles = new Map();

// Emoji yang boleh dipakai pengirim pesan (juga dipakai halaman kirim).
const ALLOWED_EMOJIS = new Set(['❤️', '😂', '🔥', '👏', '🎉', '😮']);

function countViewers() {
  let total = 0;
  socketRoles.forEach((role) => {
    if (role === 'viewer') total += 1;
  });
  return total;
}

function broadcastViewerCount() {
  io.emit('viewer_count', { count: countViewers() });
}

let messageHistory = [];

// ======================
// PANGGUNG (ROOM TERPISAH)
// ======================
// Tiap panggung punya room sendiri, jadi wall dan alert Djamoan tidak
// tercampur dengan Saintdiva.
const STAGE_SLUGS = ['saintdiva', 'djamoan'];
const DEFAULT_STAGE = 'saintdiva';

function normalizeStage(value) {
  return STAGE_SLUGS.includes(value) ? value : DEFAULT_STAGE;
}

function stageRoom(stage) {
  return `stage:${stage}`;
}

function messagesFor(stage) {
  const target = normalizeStage(stage);
  return messageHistory.filter((msg) => normalizeStage(msg.stage) === target);
}

// Wall dibatasi lima pesan per panggung, bukan lima pesan total.
function trimStageHistory(stage) {
  const target = normalizeStage(stage);
  const own = messageHistory.filter((msg) => normalizeStage(msg.stage) === target);
  if (own.length <= 5) return;

  const extra = own.slice(0, own.length - 5);
  messageHistory = messageHistory.filter((msg) => !extra.includes(msg));
}

// Set untuk banned users
const bannedUsers = new Set();
const songRequests = [];

// ======================
// Riwayat request di disk
// ======================
// Total uang dan riwayat lagu tidak boleh hilang setiap server restart,
// jadi daftar request ditulis ke data/song-requests.json.
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SONG_REQUESTS_FILE = path.join(DATA_DIR, 'song-requests.json');
const SONG_REQUEST_ARCHIVE_FILE = path.join(DATA_DIR, 'song-request-archive.json');
const persistenceEnabled = process.env.NODE_ENV !== 'test';
const requestArchive = [];

function loadSongRequests() {
  if (!persistenceEnabled) return;

  try {
    const parsed = JSON.parse(fs.readFileSync(SONG_REQUESTS_FILE, 'utf8'));
    if (!Array.isArray(parsed)) return;

    parsed.forEach((item) => {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string') return;
      if (!Number.isFinite(Number(item.baseAmount))) {
        item.baseAmount = Number(item.amount) || 0;
      }
      songRequests.push(item);
    });

    console.log('Riwayat request dimuat:', songRequests.length);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error('Gagal membaca riwayat request:', err.message);
    }
  }
}

function saveSongRequests() {
  if (!persistenceEnabled) return;

  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tempFile = `${SONG_REQUESTS_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(songRequests, null, 2));
    fs.renameSync(tempFile, SONG_REQUESTS_FILE);
  } catch (err) {
    console.error('Gagal menyimpan riwayat request:', err.message);
  }
}

function loadRequestArchive() {
  if (!persistenceEnabled) return;

  try {
    const parsed = JSON.parse(fs.readFileSync(SONG_REQUEST_ARCHIVE_FILE, 'utf8'));
    if (!Array.isArray(parsed)) return;

    parsed.forEach((item) => {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string') return;
      requestArchive.push(item);
    });

    console.log('Riwayat request mingguan dimuat:', requestArchive.length);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error('Gagal membaca riwayat request mingguan:', err.message);
    }
  }
}

function saveRequestArchive() {
  if (!persistenceEnabled) return;

  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tempFile = `${SONG_REQUEST_ARCHIVE_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(requestArchive, null, 2));
    fs.renameSync(tempFile, SONG_REQUEST_ARCHIVE_FILE);
  } catch (err) {
    console.error('Gagal menyimpan riwayat request mingguan:', err.message);
  }
}

// Kunci minggu (tanggal Senin, zona WIB) untuk mengelompokkan request yang
// dihapus admin di riwayat mingguan.
function requestWeekKey(value) {
  const date = value ? new Date(value) : new Date();
  const time = Number.isNaN(date.getTime()) ? Date.now() : date.getTime();
  const local = new Date(time + 7 * 60 * 60 * 1000);
  const day = local.getUTCDay();
  const diff = (day + 6) % 7;
  const monday = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - diff * 86400000);
  return monday.toISOString().slice(0, 10);
}

loadSongRequests();
loadRequestArchive();

// Fee dan net dari Kasera Pay dipakai kalau tersedia, karena tarif akun bisa
// berbeda dari tarif default. Angka lokal hanya cadangan.
function applyKaseraAmounts(requestItem, data) {
  if (!requestItem || !data) return;

  if (data.fee !== null && data.fee !== undefined) {
    const fee = Number(data.fee);
    if (Number.isFinite(fee) && fee >= 0) requestItem.kaseraFee = fee;
  }

  if (data.net !== null && data.net !== undefined) {
    const net = Number(data.net);
    if (Number.isFinite(net) && net >= 0) requestItem.kaseraNet = net;
  }
}

function escapeRequestText(value) {
  return String(value || '').replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Payload alert request dipakai untuk alert otomatis saat lunas maupun replay
// dari admin, supaya bentuk datanya selalu sama.
function requestAlertPayload(requestItem, replay = false) {
  return {
    id: requestItem.id,
    username: escapeRequestText(requestItem.username),
    song: escapeRequestText(requestItem.song),
    note: escapeRequestText(requestItem.note),
    amount: requestItem.amount,
    baseAmount: Number(requestItem.baseAmount) || Number(requestItem.amount) || 0,
    paidAt: requestItem.paidAt || null,
    startedAt: requestItem.startedAt || null,
    replay,
    replayedAt: replay ? new Date().toISOString() : null
  };
}

// Helper untuk menambah pesan request lagu ke chat
function addSongRequestMessage(requestItem) {
  if (requestItem.messageAdded) return false;

  const safeUser = requestItem.username.replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const safeSong = requestItem.song.replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const safeNote = requestItem.note.replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const text = `Request lagu: ${safeSong}${safeNote ? ' – ' + safeNote : ''}`;

  const stage = normalizeStage(requestItem.stage);

  const messageData = {
    username: safeUser,
    text,
    type: 'request',
    stage,
    song: safeSong,
    note: safeNote,
    amount: Number(requestItem.baseAmount) || Number(requestItem.amount) || 0,
    time: new Date().toLocaleTimeString('id-ID', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Asia/Jakarta'
    })
  };

  messageHistory.push(messageData);
  requestItem.messageAdded = true;
  trimStageHistory(stage);

  io.to(stageRoom(stage)).emit('update_messages', messagesFor(stage));
  io.emit('admin_request_update', { song_requests: songRequests });

  // Alert pembayaran: dipakai halaman admin untuk menampilkan notifikasi
  // request yang baru lunas, lengkap dengan status "sudah dimulai".
  io.to(stageRoom(stage)).emit('song_request_alert', requestAlertPayload(requestItem));

  return true;
}

// Admin mencentang apakah lagu request berbayar sudah mulai diputar.
function setRequestStarted(requestId, started) {
  const id = (requestId || '').trim();
  const requestItem = songRequests.find(item => item.id === id);
  if (!requestItem) return false;

  requestItem.startedAt = started ? new Date().toISOString() : null;
  saveSongRequests();
  io.emit('admin_request_update', { song_requests: songRequests });
  return true;
}

// Pesan percobaan dari tombol "Tes alert": masuk wall, tapi ditandai TES
// supaya tidak dikira request sungguhan.
function addTestAlertMessage(stageSlug, amountValue) {
  const stage = normalizeStage(stageSlug);
  const amount = Math.max(15000, Math.round(Number(amountValue) || 0)) || 15000;
  const time = new Date().toLocaleTimeString('id-ID', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Jakarta'
  });

  messageHistory.push({
    username: 'Tes Alert',
    text: 'Tes alert: Contoh Judul Lagu',
    type: 'test',
    stage,
    song: 'Contoh Judul Lagu',
    note: 'Pesan percobaan dari tombol Tes alert.',
    amount,
    time
  });

  trimStageHistory(stage);

  io.to(stageRoom(stage)).emit('update_messages', messagesFor(stage));
  io.to(stageRoom(stage)).emit('test_alert', {
    username: 'Tes Alert',
    song: 'Contoh Judul Lagu',
    note: 'Pesan percobaan dari tombol Tes alert.',
    time,
    amount
  });
}

// ======================
// APP
// ======================
// Webhook WAJIB didaftarkan sebelum express.json(): signature dihitung dari
// body mentah, dan parser JSON global akan menghabiskan stream-nya lebih dulu.
app.post('/api/kasera/webhook', express.raw({ type: 'application/json' }), kaseraWebhookHandler);

app.use(express.json());
// redirect: false supaya /saintdiva & /djamoan tidak dibelokkan ke folder
// (halamannya ditangani route sendiri di bawah).
app.use(express.static(path.join(__dirname, "public"), { redirect: false }));

// Versi berubah setiap server di-restart. Halaman alert memakainya untuk
// memuat ulang diri sendiri setelah pembaruan, supaya tidak tertahan di JS lama.
const APP_VERSION = String(Date.now());
app.get('/api/app-version', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ version: APP_VERSION });
});

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// Halaman tiap panggung hidup di foldernya sendiri: public/<slug>/.
// Menambah panggung baru = tambah satu entri di sini + satu folder berisi
// kelima halaman (stage, send, request, live-alert, admin).
const STAGE_PAGES = {
  saintdiva: {
    stage: "stage.html",
    send: "send.html",
    request: "request.html",
    "live-alert": "live-alert.html",
    admin: "admin.html"
  },
  djamoan: {
    stage: "stage.html",
    send: "send.html",
    request: "request.html",
    "live-alert": "live-alert.html",
    admin: "admin.html"
  }
};

for (const [slug, pages] of Object.entries(STAGE_PAGES)) {
  for (const [page, file] of Object.entries(pages)) {
    const routes = page === "stage" ? [`/${slug}`, `/${slug}/`] : [`/${slug}/${page}`];
    app.get(routes, (req, res) => {
      res.sendFile(path.join(__dirname, "public", slug, file));
    });
  }
}

// Path lama sebelum folder per panggung tetap dilayani (Saintdiva).
app.get(["/send", "/send.html"], (req, res) => {
  res.sendFile(path.join(__dirname, "public", "saintdiva", "send.html"));
});

app.get(["/request", "/request.html"], (req, res) => {
  res.sendFile(path.join(__dirname, "public", "saintdiva", "request.html"));
});

app.get(["/live-alert", "/live-alert.html"], (req, res) => {
  res.sendFile(path.join(__dirname, "public", "saintdiva", "live-alert.html"));
});

app.get("/admin.html", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "saintdiva", "admin.html"));
});

app.get(["/saintdiva/kasera-return", "/kasera-return", "/xendit-return"], (req, res) => {
  res.sendFile(path.join(__dirname, "public", "kasera-return.html"));
});

app.get(["/saintdiva/payment/checkout/:paymentId", "/payment/checkout/:paymentId"], (req, res) => {
  res.sendFile(path.join(__dirname, "public", "payment-checkout.html"));
});

// Halaman QRIS milik sendiri, supaya pembeli tidak perlu dibawa ke halaman pihak ketiga.
app.get(["/saintdiva/payment/qris/:paymentId", "/payment/qris/:paymentId"], (req, res) => {
  res.sendFile(path.join(__dirname, "public", "qris-payment.html"));
});

app.get('/api/payment/:paymentId', (req, res) => {
  const requestItem = songRequests.find(i => i.id === req.params.paymentId);

  if (!requestItem) {
    return res.status(404).json({
      success: false,
      message: 'Request tidak ditemukan'
    });
  }

  return res.json({
    success: true,
    request: requestItem
  });
});

// Gambar QRIS dibuat dari payload EMV QRIS yang dikembalikan gateway.
app.get('/api/payment/:paymentId/qris', async (req, res) => {
  const requestItem = songRequests.find(i => i.id === req.params.paymentId);

  if (!requestItem) {
    return res.status(404).json({ success: false, message: 'Request tidak ditemukan' });
  }

  if (!requestItem.kaseraQrString) {
    return res.status(404).json({
      success: false,
      message: 'Kode QRIS belum tersedia untuk pembayaran ini.'
    });
  }

  try {
    const qr = await QRCode.toDataURL(requestItem.kaseraQrString, {
      errorCorrectionLevel: 'M',
      margin: 1,
      width: 720,
      color: { dark: '#0f172a', light: '#ffffff' }
    });

    return res.json({
      success: true,
      qr,
      amount: requestItem.amount,
      song: requestItem.song,
      username: requestItem.username,
      status: requestItem.status,
      expiresAt: requestItem.kaseraExpiresAt
    });
  } catch (err) {
    console.error('Gagal membuat gambar QRIS:', err.message);
    return res.status(500).json({ success: false, message: 'Gagal membuat gambar QRIS.' });
  }
});

// Catatan: endpoint simulasi "tandai lunas" (/api/payment/:id/complete) dihapus.
// Status lunas hanya boleh datang dari webhook Kasera Pay atau pengecekan status API.

// ======================
// Kasera Pay: cek status transaksi langsung ke API
// ======================
// Dipakai halaman kasera-return dan tombol "Muat ulang status".
app.get(['/api/payment/:paymentId/kasera-status', '/api/payment/:paymentId/xendit-status'], async (req, res) => {
  const requestItem = songRequests.find(i => i.id === req.params.paymentId);

  if (!requestItem) {
    return res.status(404).json({ success: false, message: 'Request tidak ditemukan' });
  }

  // Kalau status sudah final, langsung balikin
  if (requestItem.status !== 'pending') {
    return res.json({ success: true, request: requestItem });
  }

  if (hasKaseraKey && requestItem.kaseraPaymentRequestId) {
    const { transaction } = await fetchKaseraTransaction(requestItem);

    if (transaction) {
      const mapped = mapKaseraStatus(transaction.status);

      requestItem.kaseraStatus = transaction.status || null;
      applyKaseraAmounts(requestItem, transaction);

      if (mapped === 'paid') {
        requestItem.status = 'paid';
        requestItem.paidAt = transaction.paid_at || new Date().toISOString();
        addSongRequestMessage(requestItem);
        saveSongRequests();
        console.log('Kasera Pay: pembayaran lunas', requestItem.externalId);
      } else if (mapped === 'failed') {
        requestItem.status = 'failed';
        saveSongRequests();
        console.log('Kasera Pay: pembayaran gagal/kedaluwarsa', requestItem.externalId, transaction.status);
      }
    }
  }

  return res.json({ success: true, request: requestItem });
});

// ======================
// Kasera Pay: buat permintaan pembayaran (QRIS)
// ======================
// Path lama /create-xendit-invoice tetap dilayani supaya halaman yang sudah
// terlanjur di-cache tidak rusak, tapi isinya sudah Kasera Pay.
app.post(['/create-kasera-payment', '/create-xendit-invoice'], async (req, res) => {
  const username = (req.body.username || '').trim();
  const song = (req.body.song || '').trim();
  const note = (req.body.note || '').trim();
  const stage = normalizeStage((req.body.stage || '').trim());
  const baseAmount = Math.round(Number(req.body.amount || 0));

  if (!username || !song || !Number.isFinite(baseAmount) || baseAmount <= 0) {
    return res.status(400).json({ success: false, message: 'Data request tidak lengkap' });
  }

  if (baseAmount < 15000) {
    return res.status(400).json({ success: false, message: 'Minimal pembayaran Rp 15.000' });
  }

  // Nominal QRIS = nominal pokok + fee Kasera, jadi uang yang diterima utuh.
  const amount = grossUpKaseraAmount(baseAmount);
  const paymentId = randomUUID();
  const externalId = `song-request-${paymentId}`;

  const newRequest = {
    id: paymentId,
    externalId,
    username,
    song,
    note,
    stage,
    baseAmount,
    amount,
    kaseraFee: amount - baseAmount,
    kaseraNet: baseAmount,
    status: 'pending',
    createdAt: new Date().toISOString(),
    paidAt: null,
    processedAt: null,
    startedAt: null,
    checkoutUrl: `/saintdiva/payment/checkout/${paymentId}`,
    kaseraPaymentRequestId: null,
    kaseraCheckoutUrl: null,
    kaseraQrString: null,
    kaseraExpiresAt: null,
    kaseraStatus: null,
    kaseraNote: null
  };

  songRequests.push(newRequest);
  saveSongRequests();

  if (!hasKaseraKey) {
    newRequest.kaseraNote = 'Pembayaran belum tersedia saat ini. Silakan coba beberapa saat lagi.';
    return res.json({
      success: true,
      paymentId,
      paymentUrl: null,
      qrString: null,
      checkoutUrl: newRequest.checkoutUrl,
      note: newRequest.kaseraNote
    });
  }

  try {
    const transaction = await kaseraCreatePayment({
      amount,
      description: `Request lagu: ${song}`.slice(0, 255),
      external_id: externalId,
      customer: { name: username.slice(0, 120) },
      payment_methods: ['qris'],
      return_url: `${PUBLIC_URL}/saintdiva/kasera-return?paymentId=${paymentId}`,
      expires_in_minutes: 360 // 6 jam
    }, externalId);

    newRequest.kaseraPaymentRequestId = transaction.id || null;
    newRequest.kaseraCheckoutUrl = transaction.checkout_url || null;
    newRequest.kaseraQrString = transaction.payment?.qr_string || null;
    newRequest.kaseraExpiresAt = transaction.expires_at || null;
    newRequest.kaseraStatus = transaction.status || null;
    newRequest.kaseraNote = 'Permintaan pembayaran berhasil dibuat.';
    applyKaseraAmounts(newRequest, transaction);
    saveSongRequests();

    console.log('Kasera Pay: transaksi dibuat', transaction.id, transaction.status);

    return res.json({
      success: true,
      paymentId,
      paymentUrl: newRequest.kaseraCheckoutUrl,
      qrisUrl: newRequest.kaseraQrString ? `/saintdiva/payment/qris/${paymentId}` : null,
      qrString: newRequest.kaseraQrString,
      checkoutUrl: newRequest.checkoutUrl,
      note: newRequest.kaseraNote
    });
  } catch (err) {
    console.error('Kasera Pay create error:', err.status || '', err.message);
    if (err.payload) {
      console.error('Kasera Pay error detail:', JSON.stringify(err.payload).slice(0, 400));
    }

    newRequest.kaseraNote = `Gagal membuat permintaan pembayaran: ${err.message}`;

    return res.json({
      success: false,
      message: newRequest.kaseraNote,
      paymentId,
      paymentUrl: null,
      checkoutUrl: newRequest.checkoutUrl
    });
  }
});

// ======================
// Kasera Pay: webhook
// ======================
// Signature dihitung dari body MENTAH, karena itu route ini didaftarkan
// dengan express.raw() sebelum express.json() di bagian APP.
async function kaseraWebhookHandler(req, res) {
  if (!Buffer.isBuffer(req.body)) {
    return res.status(400).send('raw body required');
  }

  const raw = req.body.toString('utf8');
  const signature = req.get('Kasera-Signature-V1');

  // Fail-closed: tanpa secret, payload tidak bisa diverifikasi, jadi ditolak.
  // Status pembayaran sementara tetap terkonfirmasi lewat pengecekan status API,
  // dan event yang tertunda akan di-retry oleh Kasera setelah secret terpasang.
  if (!KASERA_WEBHOOK_SECRET) {
    console.warn('Kasera webhook ditolak: KASERA_PAY_WEBHOOK_SECRET belum diset');
    return res.status(503).send('webhook secret not configured');
  }

  if (!verifyKaseraSignature(raw, signature, KASERA_WEBHOOK_SECRET)) {
    console.warn('Kasera webhook: signature tidak valid');
    return res.status(400).send('invalid signature');
  }

  let event;
  try {
    event = JSON.parse(raw);
  } catch (err) {
    return res.status(400).send('invalid json');
  }

  const type = event.type || event.event || '';
  const data = event.data || {};
  const externalId = data.external_id || data.externalId || '';
  const paymentRequestId = data.payment_request_id || data.paymentRequestId || data.id || '';

  console.log('Kasera webhook:', type, data.status || '', externalId || paymentRequestId);

  const requestItem = songRequests.find(item =>
    (externalId && item.externalId === externalId) ||
    (paymentRequestId && item.kaseraPaymentRequestId === paymentRequestId)
  );

  if (!requestItem) {
    console.warn('Kasera webhook: request tidak ditemukan untuk', externalId || paymentRequestId);
    return res.json({ success: true, ignored: true });
  }

  const mapped = mapKaseraStatus(data.status);
  applyKaseraAmounts(requestItem, data);

  if (type === 'payment.paid' || mapped === 'paid') {
    if (requestItem.status === 'pending') {
      requestItem.status = 'paid';
      requestItem.paidAt = data.paid_at || new Date().toISOString();
      requestItem.kaseraStatus = data.status || 'succeeded';
      addSongRequestMessage(requestItem);
      saveSongRequests();
      console.log('Kasera webhook: pembayaran lunas', requestItem.externalId);
    }
    return res.json({ success: true });
  }

  if (['payment.expired', 'payment.failed', 'payment.canceled'].includes(type) || mapped === 'failed') {
    if (requestItem.status === 'pending') {
      requestItem.status = 'failed';
      requestItem.kaseraStatus = data.status || type;
      saveSongRequests();
      console.log('Kasera webhook: pembayaran gagal/kedaluwarsa', requestItem.externalId);
    }
  }

  return res.json({ success: true });
}

// ======================
// SOCKET
// ======================
io.on('connection', (socket) => {
    // Log per koneksi sengaja tidak ditulis: terlalu ramai dan bukan kejadian penting.
  // Default: penonton/pages lama otomatis ikut panggung Saintdiva.
  socket.stage = DEFAULT_STAGE;
  socket.join(stageRoom(DEFAULT_STAGE));
  socket.emit('init_messages', messagesFor(DEFAULT_STAGE));
  socket.adminAuthenticated = false;

  socketRoles.set(socket.id, 'viewer');
  broadcastViewerCount();

  // Panggung mendaftar supaya tidak ikut terhitung sebagai penonton.
  socket.on('register_role', (role) => {
    if (role !== 'stage' && role !== 'admin') return;
    socketRoles.set(socket.id, role);
    broadcastViewerCount();
  });

  // Pindah ke wall panggung lain (mis. halaman Djamoan).
  socket.on('join_stage', (slug) => {
    const stage = normalizeStage(slug);
    if (socket.stage === stage) return;

    socket.leave(stageRoom(socket.stage));
    socket.stage = stage;
    socket.join(stageRoom(stage));
    socket.emit('init_messages', messagesFor(stage));
  });

  // Reaksi emoji instan: begitu emoticon di-klik di halaman kirim, langsung
  // melayang di panggung (gaya reaksi Zoom call), tanpa perlu kirim pesan.
  let lastReactionAt = 0;
  socket.on('send_reaction', (data) => {
    const emoji = data && ALLOWED_EMOJIS.has(data.emoji) ? data.emoji : null;
    if (!emoji) return;

    // Batasi supaya satu koneksi tidak membanjiri panggung. Harus lebih rapat
    // dari BURST_WINDOW (2000 ms) di stage.html supaya 5 klik cepat dari satu
    // penonton tetap bisa memicu ledakan emoji.
    if (Date.now() - lastReactionAt < 200) return;
    lastReactionAt = Date.now();

    io.to(stageRoom(socket.stage)).emit('emoji_reaction', {
      emoji,
      username: socketToUser.get(socket.id) || null
    });
  });

  let lastTestAlertAt = 0;
  socket.on('test_alert', (data) => {
    // Batasi supaya tombol tes tidak bisa dipakai spam oleh satu koneksi.
    if (Date.now() - lastTestAlertAt < 10000) return;
    lastTestAlertAt = Date.now();
    console.log('[Tes alert] diterima dari', socket.handshake.address);
    addTestAlertMessage(socket.stage, data && data.amount);
  });

  socket.on('admin_login', (data) => {
    const password = (data.password || '').trim();
    const expected = ADMIN_PASSWORDS[socket.stage] || ADMIN_PASSWORDS.saintdiva;
    if (password === expected) {
      socket.adminAuthenticated = true;
      socketRoles.set(socket.id, 'admin');
      broadcastViewerCount();
      socket.emit('admin_login_success');
      socket.emit('admin_data', {
        messages: messageHistory,
        users: Array.from(socketToUser.values()),
        banned_users: Array.from(bannedUsers),
        song_requests: songRequests,
        request_archive: requestArchive
      });
    } else {
      socket.emit('admin_login_failed');
    }
  });

  // ======================
  // NEW MESSAGE
  // ======================
  socket.on('new_message', (data) => {

    const isAdminMessage = Boolean(data.admin);
    const text = (data.text || '').trim();
    let username = (data.username || '').trim();

    if (!data.agree) {
      return socket.emit("must_check_agree");
    }

    if (!text) return;

    if (isAdminMessage) {
      if (!socket.adminAuthenticated) {
        return socket.emit('admin_forbidden');
      }
      username = 'ADMIN';
    }

    if (!username) return;

    if (!isAdminMessage && bannedUsers.has(username)) {
      return socket.emit("user_banned");
    }

    if (countWords(text) > MAX_WORDS) {
      return socket.emit("max_word_exceeded");
    }

    if (containsBadWord(text)) {
      return socket.emit("bad_word");
    }

    if (!isAdminMessage) {
      const existingSocketId = userToSocket.get(username);

      // kalau username dipakai orang lain
      if (existingSocketId && existingSocketId !== socket.id) {
        return socket.emit("username_taken");
      }

      // ======================
      // ASSIGN USER
      // ======================
      socketToUser.set(socket.id, username);
      userToSocket.set(username, socket.id);
    }

    // ======================
    // SAFE OUTPUT
    // ======================
    const safeUser = username.replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const safeText = text.replace(/</g, "&lt;").replace(/>/g, "&gt;");

    // Emoji hanya boleh dari daftar yang disetujui, supaya klien tidak bisa
    // menyelipkan teks/HTML sembarangan lewat field ini.
    const emoji = ALLOWED_EMOJIS.has(data.emoji) ? data.emoji : null;

    const stage = normalizeStage(socket.stage);

    const messageData = {
      username: safeUser,
      text: safeText,
      stage,
      ...(emoji ? { emoji } : {}),
      time: new Date().toLocaleTimeString('id-ID', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Asia/Jakarta'
      })
    };

    messageHistory.push(messageData);
    trimStageHistory(stage);

    io.to(stageRoom(stage)).emit('update_messages', messagesFor(stage));

    socket.emit("send_success");
  });

  // ======================
  // DISCONNECT (ANTI GHOST USER FIX)
  // ======================
  socket.on("disconnect", () => {
    const username = socketToUser.get(socket.id);

    if (username) {
      userToSocket.delete(username);
      socketToUser.delete(socket.id);
    }

    if (socketRoles.delete(socket.id)) {
      broadcastViewerCount();
    }
  });

  // ======================
  // ADMIN FEATURES
  // ======================
  socket.on('get_admin_data', (data) => {
    if (!socket.adminAuthenticated) {
      return socket.emit('admin_forbidden');
    }

    const users = Array.from(socketToUser.values());
    socket.emit('admin_data', {
      messages: messageHistory,
      users: users,
      banned_users: Array.from(bannedUsers),
      song_requests: songRequests,
      request_archive: requestArchive
    });
  });

  socket.on('admin_delete_message', (data) => {
    if (!socket.adminAuthenticated) {
      return socket.emit('admin_forbidden');
    }

    const index = data.index;
    if (index >= 0 && index < messageHistory.length) {
      messageHistory.splice(index, 1);
      STAGE_SLUGS.forEach((stage) => {
        io.to(stageRoom(stage)).emit('update_messages', messagesFor(stage));
      });
      socket.emit('admin_data', {
        messages: messageHistory,
        users: Array.from(socketToUser.values()),
        banned_users: Array.from(bannedUsers),
        song_requests: songRequests
      });
      console.log(`Message di index ${index} dihapus oleh admin`);
    }
  });

  socket.on('admin_ban_user', (data) => {
    if (!socket.adminAuthenticated) {
      return socket.emit('admin_forbidden');
    }

    const username = (data.username || '').trim();
    if (username) {
      bannedUsers.add(username);
      console.log(`User "${username}" di-ban oleh admin`);
      socket.emit('admin_data', {
        messages: messageHistory,
        users: Array.from(socketToUser.values()),
        banned_users: Array.from(bannedUsers),
        song_requests: songRequests
      });
    }
  });

  socket.on('admin_mark_request_done', (data) => {
    if (!socket.adminAuthenticated) {
      return socket.emit('admin_forbidden');
    }

    const requestId = (data.id || '').trim();
    const requestItem = songRequests.find(i => i.id === requestId);
    if (requestItem && requestItem.status === 'paid') {
      requestItem.status = 'processed';
      requestItem.processedAt = new Date().toISOString();
      saveSongRequests();
      socket.emit('admin_data', {
        messages: messageHistory,
        users: Array.from(socketToUser.values()),
        banned_users: Array.from(bannedUsers),
        song_requests: songRequests
      });
      io.emit('admin_request_update', { song_requests: songRequests });
      console.log(`Request lagu ${requestId} ditandai selesai oleh admin`);
    }
  });

  // Admin menandai apakah lagu dari request yang sudah dibayar mulai diputar.
  // Admin memutar ulang alert live-alert untuk request yang sudah dibayar
  // (termasuk yang sudah diproses). Hanya alert yang dikirim ulang, pesan wall
  // dan status request tidak berubah.
  // Admin menghapus request dari daftar aktif. Datanya tidak dibuang:
  // disimpan ke arsip mingguan supaya rekap tetap bisa dilihat.
  socket.on('admin_delete_song_request', (data) => {
    if (!socket.adminAuthenticated) {
      return socket.emit('admin_forbidden');
    }

    const requestId = (data.id || '').trim();
    const index = songRequests.findIndex(item => item.id === requestId);
    if (index === -1) {
      return socket.emit('admin_delete_result', { ok: false, id: requestId });
    }

    const [requestItem] = songRequests.splice(index, 1);
    const deletedAt = new Date().toISOString();
    requestArchive.push({
      ...requestItem,
      deletedAt,
      weekKey: requestWeekKey(deletedAt)
    });
    saveSongRequests();
    saveRequestArchive();

    socket.emit('admin_delete_result', { ok: true, id: requestId, weekKey: requestWeekKey(deletedAt) });
    socket.emit('admin_data', {
      messages: messageHistory,
      users: Array.from(socketToUser.values()),
      banned_users: Array.from(bannedUsers),
      song_requests: songRequests,
      request_archive: requestArchive
    });
    io.emit('admin_request_update', { song_requests: songRequests, request_archive: requestArchive });
    console.log(`Request lagu ${requestId} dihapus admin (masuk riwayat mingguan)`);
  });

  // Admin menghapus semua request aktif sekaligus. Semuanya arsipkan ke
  // riwayat mingguan supaya rekap tidak hilang.
  socket.on('admin_delete_all_song_requests', () => {
    if (!socket.adminAuthenticated) {
      return socket.emit('admin_forbidden');
    }

    if (songRequests.length === 0) {
      return socket.emit('admin_delete_all_result', { ok: true, count: 0 });
    }

    const deletedAt = new Date().toISOString();
    const weekKey = requestWeekKey(deletedAt);
    const removed = songRequests.splice(0, songRequests.length);
    removed.forEach((requestItem) => {
      requestArchive.push({ ...requestItem, deletedAt, weekKey });
    });
    saveSongRequests();
    saveRequestArchive();

    socket.emit('admin_delete_all_result', { ok: true, count: removed.length });
    socket.emit('admin_data', {
      messages: messageHistory,
      users: Array.from(socketToUser.values()),
      banned_users: Array.from(bannedUsers),
      song_requests: songRequests,
      request_archive: requestArchive
    });
    io.emit('admin_request_update', { song_requests: songRequests, request_archive: requestArchive });
    console.log(`Admin menghapus semua request lagu (${removed.length} masuk riwayat mingguan)`);
  });

  socket.on('admin_replay_request_alert', (data) => {
    if (!socket.adminAuthenticated) {
      return socket.emit('admin_forbidden');
    }

    const requestId = (data.id || '').trim();
    const requestItem = songRequests.find(i => i.id === requestId);
    const replayable = requestItem && (requestItem.status === 'paid' || requestItem.status === 'processed');

    if (!replayable) {
      return socket.emit('admin_replay_result', { ok: false, id: requestId });
    }

    io.to(stageRoom(normalizeStage(requestItem.stage))).emit(
      'song_request_alert',
      requestAlertPayload(requestItem, true)
    );
    socket.emit('admin_replay_result', { ok: true, id: requestItem.id });
    console.log(`Alert request lagu ${requestItem.id} diputar ulang oleh admin`);
  });

  socket.on('admin_set_request_started', (data) => {
    if (!socket.adminAuthenticated) {
      return socket.emit('admin_forbidden');
    }

    const requestId = (data.id || '').trim();
    const started = Boolean(data.started);
    if (!setRequestStarted(requestId, started)) return;

    socket.emit('admin_data', {
      messages: messageHistory,
      users: Array.from(socketToUser.values()),
      banned_users: Array.from(bannedUsers),
      song_requests: songRequests
    });
    io.emit('admin_request_update', { song_requests: songRequests });
    console.log(`Request lagu ${requestId} ditandai ${started ? 'sudah' : 'belum'} dimulai`);
  });

  socket.on('admin_unban_user', (data) => {
    if (!socket.adminAuthenticated) {
      return socket.emit('admin_forbidden');
    }

    const username = (data.username || '').trim();
    if (username) {
      bannedUsers.delete(username);
      console.log(`User "${username}" di-unban oleh admin`);
      socket.emit('admin_data', {
        messages: messageHistory,
        users: Array.from(socketToUser.values()),
        banned_users: Array.from(bannedUsers),
        song_requests: songRequests
      });
    }
  });

  socket.on('admin_clear_all_messages', (data) => {
    if (!socket.adminAuthenticated) {
      return socket.emit('admin_forbidden');
    }

    messageHistory = [];
    STAGE_SLUGS.forEach((stage) => {
      io.to(stageRoom(stage)).emit('update_messages', []);
    });
    socket.emit('admin_data', {
      messages: messageHistory,
      users: Array.from(socketToUser.values()),
      banned_users: Array.from(bannedUsers),
      song_requests: songRequests
    });
    console.log('Semua pesan dihapus oleh admin');
  });

});

// ======================
// Kasera Pay: pengecekan status berkala
// ======================
// Jaring pengaman kalau webhook belum terkirim. Kasera membatasi satu
// permintaan status per detik per transaksi, jadi 30 detik aman.
async function checkPendingPayments() {
  if (!hasKaseraKey) return;

  const pendingRequests = songRequests.filter(
    item => item.status === 'pending' && item.kaseraPaymentRequestId
  );

  if (pendingRequests.length === 0) return;

  for (const requestItem of pendingRequests) {
    const { transaction } = await fetchKaseraTransaction(requestItem);

    if (!transaction) continue;

    const mapped = mapKaseraStatus(transaction.status);

    requestItem.kaseraStatus = transaction.status || null;
    applyKaseraAmounts(requestItem, transaction);

    if (mapped === 'paid') {
      requestItem.status = 'paid';
      requestItem.paidAt = transaction.paid_at || new Date().toISOString();
      addSongRequestMessage(requestItem);
      saveSongRequests();
      console.log(`[Background Check] Lunas: ${requestItem.externalId}`);
    } else if (mapped === 'failed') {
      requestItem.status = 'failed';
      saveSongRequests();
      console.log(`[Background Check] Gagal/kedaluwarsa: ${requestItem.externalId}`);
    }
  }
}

const paymentCheckTimer = setInterval(checkPendingPayments, 30000);
// Jangan menahan proses hidup hanya karena timer ini (mis. saat tes).
paymentCheckTimer.unref();
console.log('Background payment checker started (every 30s)');

// ======================
// START SERVER
// ======================
http.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} sudah dipakai. Gunakan PORT lain atau hentikan proses yang memakai port ini.`);
    process.exit(1);
  }
  throw err;
});

http.listen(PORT, () => {
  console.log(`Server jalan di http://localhost:${PORT}`);
});

// Diekspor untuk tes lokal; tidak dipakai oleh runtime produksi.
module.exports = {
  app,
  http,
  io,
  songRequests,
  requestArchive,
  getMessageHistory: () => messageHistory,
  addTestAlertMessage,
  setRequestStarted,
  mapKaseraStatus,
  kaseraQrisFee,
  grossUpKaseraAmount
};
