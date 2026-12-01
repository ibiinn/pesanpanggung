'use strict';

// Tes efek "emote meledak" di panggung Saintdiva: saat banyak reaksi datang
// berdekatan, emoji menyebar dari satu titik.
//
// Kode yang diuji diambil langsung dari public/saintdiva/stage.html, lalu
// dijalankan dengan DOM tiruan. Dengan begitu tes ikut gagal kalau logika
// ledakan di halaman berubah, bukan menguji salinan logika di dalam tes.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const stageHtml = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'saintdiva', 'stage.html'),
  'utf8'
);

function extractBurstSource() {
  const start = stageHtml.indexOf('function floatEmoji(emoji)');
  const end = stageHtml.indexOf('let lastMessageCount = 0;');
  assert.ok(start !== -1, 'floatEmoji tidak ditemukan di stage.html');
  assert.ok(end > start, 'batas akhir blok reaksi tidak ditemukan di stage.html');
  return stageHtml.slice(start, end);
}

const BURST_SOURCE = extractBurstSource();

function createElement(tag) {
  const el = {
    tag,
    className: '',
    textContent: '',
    children: [],
    parent: null,
    removed: false,
    style: {
      setProperty(name, value) {
        this[name] = value;
      }
    },
    addEventListener() {},
    append(child) {
      child.parent = el;
      el.children.push(child);
    },
    remove() {
      el.removed = true;
      if (el.parent) {
        el.parent.children = el.parent.children.filter((node) => node !== el);
        el.parent = null;
      }
    }
  };
  return el;
}

// Menjalankan blok reaksi dari stage.html dengan jam dan DOM tiruan supaya
// ambang waktu bisa diuji tanpa menunggu sungguhan.
function createBurstHarness() {
  const handlers = {};
  const timers = [];
  const clock = { now: 0 };
  const layer = createElement('div');

  const socket = {
    on(event, handler) {
      handlers[event] = handler;
    }
  };
  const document = { createElement };
  const setTimeout = (fn, ms) => {
    timers.push({ fn, ms });
    return timers.length;
  };
  const Date = { now: () => clock.now };

  // eslint-disable-next-line no-new-func
  new Function(
    'socket',
    'reactionLayer',
    'document',
    'setTimeout',
    'Date',
    BURST_SOURCE
  )(socket, layer, document, setTimeout, Date);

  return {
    layer,
    timers,
    clock,
    react(emoji) {
      handlers.emoji_reaction({ emoji });
    }
  };
}

function bursts(layer) {
  return layer.children.filter((node) => node.className === 'burst');
}

function floats(layer) {
  return layer.children.filter((node) => node.className === 'reaction');
}

test('empat reaksi belum meledak, reaksi kelima memicu ledakan', () => {
  const harness = createBurstHarness();

  for (const emoji of ['🔥', '🔥', '😂', '❤️']) {
    harness.react(emoji);
  }

  assert.equal(floats(harness.layer).length, 4, 'empat emoji tetap melayang');
  assert.equal(bursts(harness.layer).length, 0, 'ledakan belum boleh muncul');

  harness.react('🔥');

  const [burst] = bursts(harness.layer);
  assert.ok(burst, 'ledakan harus muncul pada reaksi kelima');
  assert.equal(burst.children.length, 18, 'ledakan memakai 18 emoji');
  assert.ok(
    burst.children.every((node) => node.className === 'burst-emoji'),
    'isi ledakan memakai kelas burst-emoji'
  );
  assert.ok(
    burst.children.every((node) => node.textContent === '🔥'),
    'ledakan memakai emoji pemicunya'
  );
  assert.equal(floats(harness.layer).length, 5, 'reaksi kelima tetap melayang');
});

test('emoji ledakan menyebar ke berbagai arah', () => {
  const harness = createBurstHarness();
  for (let i = 0; i < 5; i += 1) {
    harness.react('😂');
  }

  const [burst] = bursts(harness.layer);
  assert.ok(burst);

  const vectors = burst.children.map((node) => ({
    dx: parseFloat(node.style['--dx']),
    dy: parseFloat(node.style['--dy']),
    rot: parseFloat(node.style['--rot'])
  }));

  assert.ok(
    vectors.every((v) => Number.isFinite(v.dx) && Number.isFinite(v.dy)),
    'setiap emoji punya arah --dx/--dy'
  );

  const distances = vectors.map((v) => Math.hypot(v.dx, v.dy));
  assert.ok(
    distances.every((d) => d >= 12 && d <= 28.2),
    'jarak ledakan berada di rentang 12-28vh'
  );

  const dxs = new Set(vectors.map((v) => v.dx));
  assert.ok(dxs.size >= 12, 'posisi horizontal tersebar, bukan menumpuk');

  // Arah dikelompokkan per 30 derajat; ledakan harus menutup banyak arah.
  const directions = new Set(
    vectors.map((v) => Math.round((Math.atan2(v.dy, v.dx) * 180) / Math.PI / 30))
  );
  assert.ok(directions.size >= 6, 'ledakan menyebar ke minimal enam arah');

  assert.ok(
    vectors.some((v) => v.rot !== 0),
    'emoji berputar dengan sudut acak'
  );
});

test('ledakan dibersihkan setelah 1,8 detik', () => {
  const harness = createBurstHarness();
  for (let i = 0; i < 5; i += 1) {
    harness.react('❤️');
  }

  const [burst] = bursts(harness.layer);
  assert.ok(burst);

  const cleanup = harness.timers.find((timer) => timer.ms === 1800);
  assert.ok(cleanup, 'ledakan dijadwalkan dibersihkan setelah 1,8 detik');

  cleanup.fn();
  assert.equal(burst.removed, true, 'node ledakan ditandai terhapus');
  assert.equal(bursts(harness.layer).length, 0, 'ledakan hilang dari layar');
});

test('tidak ada ledakan beruntun selama cooldown', () => {
  const harness = createBurstHarness();

  for (let i = 0; i < 5; i += 1) {
    harness.react('🔥');
  }
  assert.equal(bursts(harness.layer).length, 1, 'ledakan pertama muncul');

  harness.clock.now = 1000;
  for (let i = 0; i < 5; i += 1) {
    harness.react('🔥');
  }
  assert.equal(bursts(harness.layer).length, 1, 'ledakan ditahan saat cooldown');

  harness.clock.now = 2700;
  harness.react('🔥');
  assert.equal(bursts(harness.layer).length, 2, 'ledakan boleh lagi setelah cooldown');
});
