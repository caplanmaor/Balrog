// Draws the Balrog app icon (the blue mark from the header on a rounded tile) and writes
// resources/icon.png and resources/icon.ico. No image library needed. Run: node scripts/make-icon.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'resources');
const BLUE = [0x3b, 0x5b, 0xff], WHITE = [255, 255, 255];

/** Coverage of one pixel by a shape, from a 4x4 grid of samples. */
const cover = (x, y, inside) => { let n = 0; for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) if (inside(x + (i + 0.5) / 4, y + (j + 0.5) / 4)) n++; return n / 16; };

function draw(size) {
  const px = Buffer.alloc(size * size * 4);
  const r = size * 0.225; // corner radius of the tile
  const tile = (x, y) => { const dx = Math.max(r - x, x - (size - r), 0), dy = Math.max(r - y, y - (size - r), 0); return dx * dx + dy * dy <= r * r; };
  const cx = size / 2, cy = size * 0.585, cr = size * 0.2;
  const dot = (x, y) => (x - cx) ** 2 + (y - cy) ** 2 <= cr * cr;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const a = cover(x, y, tile), w = cover(x, y, dot), o = (y * size + x) * 4;
    for (let c = 0; c < 3; c++) px[o + c] = Math.round(BLUE[c] * (1 - w) + WHITE[c] * w);
    px[o + 3] = Math.round(a * 255);
  }
  return px;
}

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type), data]); const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body)); return Buffer.concat([len, body, sum]); };

function png(size) {
  const px = draw(size);
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) px.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  const head = Buffer.alloc(13); head.writeUInt32BE(size, 0); head.writeUInt32BE(size, 4); head[8] = 8; head[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'icon.png'), png(512));
const sizes = [16, 24, 32, 48, 64, 128, 256];
const images = sizes.map(png);
const dir = Buffer.alloc(6 + 16 * sizes.length);
dir.writeUInt16LE(1, 2); dir.writeUInt16LE(sizes.length, 4);
let offset = dir.length;
sizes.forEach((s, i) => {
  const e = 6 + 16 * i;
  dir[e] = s === 256 ? 0 : s; dir[e + 1] = s === 256 ? 0 : s;
  dir.writeUInt16LE(1, e + 4); dir.writeUInt16LE(32, e + 6);
  dir.writeUInt32LE(images[i].length, e + 8); dir.writeUInt32LE(offset, e + 12);
  offset += images[i].length;
});
fs.writeFileSync(path.join(out, 'icon.ico'), Buffer.concat([dir, ...images]));
console.log('wrote resources/icon.png and resources/icon.ico');
