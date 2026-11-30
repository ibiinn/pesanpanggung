'use strict';

// Tes centang "lagu sudah dimulai": admin menandai request lunas sudah diputar,
// dan bisa membatalkan centangnya. Status disimpan di data request.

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

function addPaidRequest(id) {
  const requestItem = {
    id,
    externalId: `song-request-${id}`,
    username: 'Penguji',
    song: 'Lagu Simulasi',
    note: 'Tes centang mulai',
    amount: 15000,
    status: 'paid',
    createdAt: new Date().toISOString(),
    paidAt: new Date().toISOString(),
    processedAt: null,
    startedAt: null
  };

  server.songRequests.push(requestItem);
  return requestItem;
}

test('request lunas bisa ditandai sudah dimulai', () => {
  const requestItem = addPaidRequest('req-started-1');

  assert.equal(server.setRequestStarted(requestItem.id, true), true);
  assert.ok(requestItem.startedAt, 'startedAt harus terisi');
  assert.match(requestItem.startedAt, /^\d{4}-\d{2}-\d{2}T/);
});

test('centang bisa dibatalkan kembali', () => {
  const requestItem = addPaidRequest('req-started-2');

  server.setRequestStarted(requestItem.id, true);
  assert.ok(requestItem.startedAt);

  assert.equal(server.setRequestStarted(requestItem.id, false), true);
  assert.equal(requestItem.startedAt, null);
});

test('request yang tidak ada tidak mengubah apa pun', () => {
  assert.equal(server.setRequestStarted('req-tidak-ada', true), false);
  assert.equal(server.setRequestStarted('', true), false);
});
