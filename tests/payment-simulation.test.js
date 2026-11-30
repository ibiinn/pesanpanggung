'use strict';

// Tes simulasi pembayaran tanpa uang sungguhan dan tanpa memanggil Kasera.
// Alurnya sama seperti produksi: request dibuat, lalu webhook bertanda tangan
// mengubah status jadi lunas dan memasukkan request ke wall.

process.env.NODE_ENV = 'test';
process.env.PORT = '0';
process.env.PUBLIC_URL = 'http://127.0.0.1';
process.env.ADMIN_PASSWORD = 'test-password';
process.env.KASERA_PAY_KEY = ''; // tanpa key, server tidak memanggil API Kasera
process.env.KASERA_PAY_WEBHOOK_SECRET = 'whsec_test_simulation';
delete process.env.KASERA_PAY_BASE_URL;

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const server = require('../server.js');

const WEBHOOK_SECRET = process.env.KASERA_PAY_WEBHOOK_SECRET;
const MIN_AMOUNT = 15000;

let base;

function waitForListening() {
  if (server.http.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.http.once('listening', resolve);
    server.http.once('error', reject);
  });
}

function signedHeaders(rawBody) {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');

  return {
    'Content-Type': 'application/json',
    'Kasera-Signature-V1': `t=${timestamp},v1=${signature}`
  };
}

function sendWebhook(event, options = {}) {
  const rawBody = JSON.stringify(event);
  const headers = options.invalidSignature
    ? { 'Content-Type': 'application/json', 'Kasera-Signature-V1': 't=1,v1=deadbeef' }
    : signedHeaders(rawBody);

  return fetch(`${base}/api/kasera/webhook`, {
    method: 'POST',
    headers,
    body: rawBody
  });
}

async function createRequest(overrides = {}) {
  const res = await fetch(`${base}/create-kasera-payment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'Penguji',
      song: 'Lagu Simulasi',
      note: 'Tes pembayaran otomatis',
      amount: MIN_AMOUNT,
      ...overrides
    })
  });

  return { status: res.status, body: await res.json() };
}

async function getStatus(paymentId) {
  const res = await fetch(`${base}/api/payment/${paymentId}/kasera-status`);
  return { status: res.status, body: await res.json() };
}

function paidEventFor(paymentId) {
  return {
    type: 'payment.paid',
    data: {
      external_id: `song-request-${paymentId}`,
      status: 'succeeded',
      paid_at: new Date().toISOString()
    }
  };
}

before(async () => {
  await waitForListening();
  const { port } = server.http.address();
  base = `http://127.0.0.1:${port}`;
});

after(() => {
  server.io.close();
  server.http.closeAllConnections?.();
  server.http.close();
});

test('request yang lunas lewat webhook masuk ke wall sebagai request', async () => {
  const created = await createRequest();
  assert.equal(created.status, 200);
  assert.ok(created.body.paymentId, 'paymentId harus ada');

  const before = await getStatus(created.body.paymentId);
  assert.equal(before.body.request.status, 'pending');

  const wallBefore = server.getMessageHistory().length;

  const webhook = await sendWebhook(paidEventFor(created.body.paymentId));
  assert.equal(webhook.status, 200);
  assert.equal((await webhook.json()).success, true);

  const afterStatus = await getStatus(created.body.paymentId);
  assert.equal(afterStatus.body.request.status, 'paid');
  assert.equal(afterStatus.body.request.messageAdded, true);

  const wall = server.getMessageHistory();
  assert.equal(wall.length, wallBefore + 1, 'wall bertambah satu pesan');

  const message = wall[wall.length - 1];
  assert.equal(message.username, 'Penguji');
  assert.equal(message.type, 'request');
  assert.equal(message.song, 'Lagu Simulasi');
  assert.equal(message.note, 'Tes pembayaran otomatis');
  assert.match(message.text, /Lagu Simulasi/);
  assert.match(message.text, /Tes pembayaran otomatis/);
  assert.match(message.time, /^\d{2}\.\d{2}$/);
});

test('webhook yang dikirim ulang tidak menggandakan pesan di wall', async () => {
  const created = await createRequest({ song: 'Lagu Idempoten' });
  const event = paidEventFor(created.body.paymentId);

  assert.equal((await sendWebhook(event)).status, 200);
  const wallAfterFirst = server.getMessageHistory().length;

  assert.equal((await sendWebhook(event)).status, 200);
  assert.equal(server.getMessageHistory().length, wallAfterFirst, 'tidak ada duplikat');
});

test('webhook dengan signature salah ditolak dan tidak mengubah wall', async () => {
  const created = await createRequest({ song: 'Lagu Palsu' });
  const wallBefore = server.getMessageHistory().length;

  const res = await sendWebhook(paidEventFor(created.body.paymentId), { invalidSignature: true });
  assert.equal(res.status, 400);

  const status = await getStatus(created.body.paymentId);
  assert.equal(status.body.request.status, 'pending');
  assert.equal(server.getMessageHistory().length, wallBefore);
});

test('nominal di bawah minimum ditolak tanpa membuat request', async () => {
  const created = await createRequest({ amount: MIN_AMOUNT - 1 });
  assert.equal(created.status, 400);
  assert.equal(created.body.success, false);
});
