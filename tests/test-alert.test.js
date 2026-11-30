'use strict';

// Tes bagian server dari tombol "Tes alert": pesan percobaan harus masuk
// riwayat wall dengan penanda type "test", bukan request sungguhan.

process.env.NODE_ENV = 'test';
process.env.PORT = '0';
process.env.PUBLIC_URL = 'http://127.0.0.1';
process.env.KASERA_PAY_KEY = '';
process.env.KASERA_PAY_WEBHOOK_SECRET = 'whsec_test_simulation';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const server = require('../server.js');

after(() => {
  server.io.close();
  server.http.closeAllConnections?.();
  server.http.close();
});

test('pesan tes alert masuk wall dengan penanda test', () => {
  const before = server.getMessageHistory().length;

  server.addTestAlertMessage();

  const wall = server.getMessageHistory();
  assert.equal(wall.length, before + 1);

  const message = wall[wall.length - 1];
  assert.equal(message.username, 'Tes Alert');
  assert.equal(message.type, 'test');
  assert.equal(message.song, 'Contoh Judul Lagu');
  assert.ok(message.note);
  assert.match(message.text, /Tes alert/);
  assert.match(message.time, /^\d{2}\.\d{2}$/);
});

test('wall tetap dibatasi lima pesan setelah pesan tes', () => {
  for (let i = 0; i < 8; i += 1) {
    server.addTestAlertMessage();
  }

  const wall = server.getMessageHistory();
  assert.ok(wall.length <= 5, `wall menyimpan ${wall.length} pesan`);
  assert.equal(wall[wall.length - 1].type, 'test');
});
