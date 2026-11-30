'use strict';

// Tes fitur panggung: hitungan penonton online dan reaksi emoji.
// Klien socket sungguhan dipakai (socket.io-client) supaya yang diuji adalah
// perilaku server, bukan tiruan.

process.env.NODE_ENV = 'test';
process.env.PORT = '0';
process.env.PUBLIC_URL = 'http://127.0.0.1';
process.env.KASERA_PAY_KEY = '';
process.env.KASERA_PAY_WEBHOOK_SECRET = 'whsec_test_simulation';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { io: createClient } = require('socket.io-client');

const server = require('../server.js');

after(() => {
  server.io.close();
  server.http.closeAllConnections?.();
  server.http.close();
});

function serverUrl() {
  return `http://127.0.0.1:${server.http.address().port}`;
}

// Setiap koneksi otomatis ditutup saat tesnya selesai, supaya hitungan
// penonton di tes berikutnya tidak terpengaruh koneksi sisa.
function connect(t) {
  return new Promise((resolve, reject) => {
    const client = createClient(serverUrl(), {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false
    });

    t.after(() => client.close());
    client.once('connect', () => resolve(client));
    client.once('connect_error', reject);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Menunggu sampai predikat terpenuhi (dicek ulang tiap 20 ms).
async function waitUntil(predicate, label, timeout = 2500) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeout) {
    if (predicate()) return;
    await sleep(20);
  }
  throw new Error(`Timeout menunggu: ${label}`);
}

test('panggung tidak dihitung sebagai penonton', async (t) => {
  const viewer = await connect(t);
  const counts = [];
  viewer.on('viewer_count', (data) => counts.push(data.count));

  const stage = await connect(t);
  await waitUntil(() => counts.includes(2), 'dua koneksi terhitung penonton');

  stage.emit('register_role', 'stage');
  await waitUntil(
    () => counts[counts.length - 1] === 1,
    'panggung dikeluarkan dari hitungan'
  );
});

test('penonton berkurang saat koneksi ditutup', async (t) => {
  const watcher = await connect(t);
  const counts = [];
  watcher.on('viewer_count', (data) => counts.push(data.count));

  const extraViewer = await connect(t);
  await waitUntil(
    () => counts.length > 0 && counts[counts.length - 1] === 2,
    'penonton bertambah menjadi dua'
  );

  extraViewer.close();
  await waitUntil(
    () => counts[counts.length - 1] === 1,
    'penonton berkurang setelah disconnect'
  );
});

test('reaksi emoji valid diteruskan ke panggung', async (t) => {
  const stage = await connect(t);
  stage.emit('register_role', 'stage');

  const sender = await connect(t);
  const reactions = [];
  stage.on('emoji_reaction', (data) => reactions.push(data));

  sender.emit('send_reaction', { emoji: '🔥' });

  await waitUntil(() => reactions.length === 1, 'reaksi diterima');
  assert.equal(reactions[0].emoji, '🔥');
});

test('emoji di luar daftar diabaikan', async (t) => {
  const stage = await connect(t);
  stage.emit('register_role', 'stage');

  const sender = await connect(t);
  const reactions = [];
  stage.on('emoji_reaction', (data) => reactions.push(data));

  sender.emit('send_reaction', { emoji: '<img src=x onerror=alert(1)>' });
  sender.emit('send_reaction', { emoji: '💩' });

  await sleep(400);
  assert.deepEqual(reactions, [], 'emoji tak dikenal tidak boleh disiarkan');
});

test('satu koneksi tidak bisa membanjiri reaksi (rate limit)', async (t) => {
  const stage = await connect(t);
  stage.emit('register_role', 'stage');

  const sender = await connect(t);
  const reactions = [];
  stage.on('emoji_reaction', (data) => reactions.push(data));

  // Dua klik beruntun: hanya yang pertama lolos (jeda minimal 500 ms).
  sender.emit('send_reaction', { emoji: '❤️' });
  sender.emit('send_reaction', { emoji: '😂' });

  await sleep(700);
  assert.equal(reactions.length, 1, 'hanya satu reaksi yang boleh lolos');
  assert.equal(reactions[0].emoji, '❤️');
});

test('pesan menyimpan emoji valid dari pengirim', async (t) => {
  const watcher = await connect(t);
  const sender = await connect(t);

  const updates = [];
  watcher.on('update_messages', (messages) => updates.push(messages));

  sender.emit('new_message', {
    username: 'PengujiEmoji',
    text: 'halo dengan emoji',
    emoji: '😂',
    agree: true
  });

  await waitUntil(() => updates.length > 0, 'update_messages diterima');
  const lastMessage = updates[updates.length - 1].at(-1);
  assert.equal(lastMessage.emoji, '😂');
});

test('pesan Djamoan tidak bocor ke wall Saintdiva', async (t) => {
  const saintdivaWatcher = await connect(t); // default: panggung Saintdiva
  const djamoanWatcher = await connect(t);
  djamoanWatcher.emit('join_stage', 'djamoan');
  await sleep(60);

  const saintdivaUpdates = [];
  const djamoanUpdates = [];
  saintdivaWatcher.on('update_messages', (messages) => saintdivaUpdates.push(messages));
  djamoanWatcher.on('update_messages', (messages) => djamoanUpdates.push(messages));

  const sender = await connect(t);
  sender.emit('join_stage', 'djamoan');
  await sleep(60);

  sender.emit('new_message', {
    username: 'PengujiDjamoan',
    text: 'pesan khusus panggung djamoan',
    agree: true
  });

  await waitUntil(() => djamoanUpdates.length > 0, 'wall Djamoan menerima pesan');
  await sleep(200);

  assert.equal(saintdivaUpdates.length, 0, 'wall Saintdiva tidak boleh ikut menerima');
  assert.equal(djamoanUpdates.at(-1).at(-1).stage, 'djamoan');
});

test('reaksi emoji Djamoan tidak sampai ke panggung Saintdiva', async (t) => {
  const saintdivaStage = await connect(t);
  saintdivaStage.emit('register_role', 'stage');

  const djamoanStage = await connect(t);
  djamoanStage.emit('register_role', 'stage');
  djamoanStage.emit('join_stage', 'djamoan');
  await sleep(60);

  const saintdivaReactions = [];
  const djamoanReactions = [];
  saintdivaStage.on('emoji_reaction', (data) => saintdivaReactions.push(data));
  djamoanStage.on('emoji_reaction', (data) => djamoanReactions.push(data));

  const sender = await connect(t);
  sender.emit('join_stage', 'djamoan');
  await sleep(60);

  sender.emit('send_reaction', { emoji: '🔥' });

  await waitUntil(() => djamoanReactions.length === 1, 'reaksi sampai ke Djamoan');
  await sleep(200);

  assert.equal(djamoanReactions[0].emoji, '🔥');
  assert.deepEqual(saintdivaReactions, [], 'panggung Saintdiva tidak boleh menerima reaksi Djamoan');
});

test('wall dibatasi lima pesan per panggung, bukan lima total', async (t) => {
  const djamoanWatcher = await connect(t);
  djamoanWatcher.emit('join_stage', 'djamoan');
  await sleep(60);

  const updates = [];
  djamoanWatcher.on('update_messages', (messages) => updates.push(messages));

  const sender = await connect(t);
  sender.emit('join_stage', 'djamoan');
  await sleep(60);

  for (let i = 1; i <= 7; i += 1) {
    sender.emit('new_message', {
      username: `PengujiBatas${i}`,
      text: `pesan batas ${i}`,
      agree: true
    });
    await sleep(80);
  }

  await waitUntil(() => updates.length >= 7, 'tujuh update diterima');
  const lastWall = updates.at(-1);

  assert.equal(lastWall.length, 5, 'wall Djamoan tetap lima pesan');
  assert.ok(
    lastWall.every((message) => message.stage === 'djamoan'),
    'isi wall hanya pesan Djamoan'
  );
});

test('emoji liar pada pesan dibuang, pesannya tetap masuk', async (t) => {
  const watcher = await connect(t);
  const sender = await connect(t);

  const updates = [];
  watcher.on('update_messages', (messages) => updates.push(messages));

  sender.emit('new_message', {
    username: 'PengujiEmojiLiar',
    text: 'pesan tanpa emoji sah',
    emoji: '<script>alert(1)</script>',
    agree: true
  });

  await waitUntil(() => updates.length > 0, 'update_messages diterima');
  const lastMessage = updates[updates.length - 1].at(-1);
  assert.equal(lastMessage.text, 'pesan tanpa emoji sah');
  assert.equal('emoji' in lastMessage, false, 'field emoji tidak boleh disimpan');
});
