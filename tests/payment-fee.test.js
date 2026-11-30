'use strict';

// Tes hitungan biaya QRIS Kasera Pay: fee ditambahkan ke nominal QRIS supaya
// uang yang diterima merchant tetap bulat sebesar nominal pokok.

process.env.NODE_ENV = 'test';
process.env.PORT = '0';
process.env.PUBLIC_URL = 'http://127.0.0.1';
process.env.KASERA_PAY_KEY = '';
process.env.KASERA_PAY_WEBHOOK_SECRET = 'whsec_test_simulation';

const { test, after, before } = require('node:test');
const assert = require('node:assert/strict');

const server = require('../server.js');
const { kaseraQrisFee, grossUpKaseraAmount } = server;

let base = '';

before(async () => {
  await new Promise((resolve) => {
    if (server.http.listening) return resolve();
    server.http.once('listening', resolve);
  });
  base = `http://127.0.0.1:${server.http.address().port}`;
});

after(() => {
  server.io.close();
  server.http.closeAllConnections?.();
  server.http.close();
});

test('fee QRIS 0,7% dibulatkan ke atas ditambah Rp 250', () => {
  assert.equal(kaseraQrisFee(15000), 355);   // 105 + 250
  assert.equal(kaseraQrisFee(25000), 425);   // 175 + 250
  assert.equal(kaseraQrisFee(100000), 950);  // 700 + 250
});

test('nominal QRIS ditambah fee, uang masuk tetap bulat', () => {
  for (const baseAmount of [15000, 25000, 50000, 100000, 250000]) {
    const total = grossUpKaseraAmount(baseAmount);
    assert.equal(total - kaseraQrisFee(total), baseAmount, `net harus ${baseAmount}`);
  }
});

test('pembayaran di atas Rp 1.000.000 memakai tarif 1%', () => {
  assert.equal(kaseraQrisFee(1500000), 15000);
});

test('request menyimpan nominal pokok, total QRIS, fee, dan net', async () => {
  const res = await fetch(`${base}/create-kasera-payment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'Penguji',
      song: 'Lagu Biaya',
      note: 'Tes fee',
      amount: 15000
    })
  });

  const created = await res.json();
  assert.equal(res.status, 200);
  assert.ok(created.paymentId);

  const detail = await fetch(`${base}/api/payment/${created.paymentId}`).then((r) => r.json());
  const request = detail.request;

  assert.equal(request.baseAmount, 15000);
  assert.equal(request.amount, 15358);
  assert.equal(request.kaseraFee, 358);
  assert.equal(request.kaseraNet, 15000);
});
