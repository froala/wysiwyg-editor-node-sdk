// Upload, validation and resize through lib/utils/disk.management.js.
// The SDK saves relative to require.main, so uploads land in test/uploads and are removed after.
'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const sharp = require('sharp');

const FroalaEditor = require('../lib/froalaEditor.js');
const UP = path.join(__dirname, 'uploads');
fs.mkdirSync(UP, { recursive: true });
after(() => fs.rmSync(UP, { recursive: true, force: true }));

function crc32(buf) {
  let c = -1;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ -1) >>> 0;
}

// A flat-colour RGB PNG of the given size, so the test needs no image library.
function png(w, h) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((w * 3 + 1) * h, 0x80);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const dims = (buf) => ({ w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) });

function post(options, field, name, type, body) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      FroalaEditor.Image.upload(req, '/uploads/', options, (err, data) => {
        res.end(JSON.stringify({ err: err ? String(err) : null, data }));
      });
    }).listen(0, async () => {
      const fd = new FormData();
      fd.append(field, new Blob([body], { type }), name);
      const r = await fetch(`http://127.0.0.1:${srv.address().port}/`, { method: 'POST', body: fd });
      const out = await r.json();
      srv.close();
      resolve(out);
    });
  });
}
const saved = (link) => fs.readFileSync(path.join(__dirname, link));

test('plain upload is saved byte-for-byte under a .png link', async () => {
  const src = png(40, 20);
  const r = await post(null, 'file', 'a.png', 'image/png', src);
  assert.strictEqual(r.err, null);
  assert.match(r.data.link, /^\/uploads\/[0-9a-f]{40}\.png$/);
  assert.ok(saved(r.data.link).equals(src));
});

test('wrong fieldname is refused with the existing message', async () => {
  const r = await post(null, 'nope', 'a.png', 'image/png', png(4, 4));
  assert.strictEqual(r.err, 'Fieldname is not correct. It must be: file');
});

test('object validation rejects a text file and removes it', async () => {
  const before = fs.readdirSync(UP).length;
  const r = await post(null, 'file', 'a.txt', 'text/plain', Buffer.from('hi'));
  assert.strictEqual(r.err, 'File does not meet the validation.');
  assert.strictEqual(fs.readdirSync(UP).length, before);
});

test('resize [100, 100] fits inside, keeping aspect (400x200 -> 100x50)', async () => {
  const r = await post({ resize: [100, 100] }, 'file', 'a.png', 'image/png', png(400, 200));
  assert.strictEqual(r.err, null);
  assert.deepStrictEqual(dims(saved(r.data.link)), { w: 100, h: 50 });
});

test("resize [100, 100, '!'] forces exact size", async () => {
  const r = await post({ resize: [100, 100, '!'] }, 'file', 'a.png', 'image/png', png(400, 200));
  assert.strictEqual(r.err, null);
  assert.deepStrictEqual(dims(saved(r.data.link)), { w: 100, h: 100 });
});

test("resize [800, 800, '>'] never enlarges", async () => {
  const r = await post({ resize: [800, 800, '>'] }, 'file', 'a.png', 'image/png', png(400, 200));
  assert.strictEqual(r.err, null);
  assert.deepStrictEqual(dims(saved(r.data.link)), { w: 400, h: 200 });
});

test('resize on a corrupt image reports an error and leaves no file', async () => {
  const before = fs.readdirSync(UP).length;
  const r = await post({ resize: [100, 100] }, 'file', 'a.png', 'image/png', Buffer.from('not a png'));
  assert.notStrictEqual(r.err, null);
  assert.strictEqual(fs.readdirSync(UP).length, before);
});

test("resize flags gm accepted but sharp has no equivalent for ('%', '@') are refused and leave no file", async () => {
  const before = fs.readdirSync(UP).length;
  const r = await post({ resize: [50, 50, '%'] }, 'file', 'a.png', 'image/png', png(400, 200));
  assert.strictEqual(r.err, 'Unsupported resize option: %');
  await new Promise((res) => setTimeout(res, 50));
  assert.strictEqual(fs.readdirSync(UP).length, before);
});

test('resize keeps a phone photo upright: an orientation-6 JPEG comes out 50x100', async () => {
  // 200x100 pixels tagged orientation 6, so it is shown upright as 100x200.
  const src = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#888' } })
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer();
  const r = await post({ resize: [100, 100] }, 'file', 'a.jpg', 'image/jpeg', src);
  assert.strictEqual(r.err, null);
  const meta = await sharp(saved(r.data.link)).metadata();
  assert.deepStrictEqual({ w: meta.width, h: meta.height, orientation: meta.orientation },
    { w: 50, h: 100, orientation: undefined });
});

test('resize keeps every frame of an animated GIF', async () => {
  const frame = (colour) => sharp({ create: { width: 120, height: 60, channels: 3, background: colour } })
    .png()
    .toBuffer();
  const src = await sharp([await frame('#f00'), await frame('#0f0'), await frame('#00f')], { join: { animated: true } })
    .gif()
    .toBuffer();
  const r = await post({ resize: [60, 60] }, 'file', 'a.gif', 'image/gif', src);
  assert.strictEqual(r.err, null);
  const meta = await sharp(saved(r.data.link), { animated: true }).metadata();
  assert.deepStrictEqual({ pages: meta.pages, w: meta.width, h: meta.pageHeight }, { pages: 3, w: 60, h: 30 });
});

test('resize accepts decimal sizes, as ImageMagick did: [100.5, 80] on 400x200 -> 101x51', async () => {
  const r = await post({ resize: [100.5, 80] }, 'file', 'a.png', 'image/png', png(400, 200));
  assert.strictEqual(r.err, null);
  assert.deepStrictEqual(dims(saved(r.data.link)), { w: 101, h: 51 });
});
