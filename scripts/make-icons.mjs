// Draws the toolbar icons (a small globe on a rounded teal tile) as PNG files, no dependencies.
// Run `npm run icons` to regenerate icons/icon-{16,32,48,128}.png.
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from './zip.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Colour at a point (x, y in 0..1) as [r, g, b, a] in 0..1, or null when outside the tile.
function shade(x, y, size) {
  const r = 0.22; // tile corner radius
  const dx = Math.max(Math.abs(x - 0.5) - (0.5 - r), 0);
  const dy = Math.max(Math.abs(y - 0.5) - (0.5 - r), 0);
  if (Math.hypot(dx, dy) > r) return null;

  const t = (x + y) / 2; // diagonal gradient blue -> teal
  let col = [0.14 + (0.05 - 0.14) * t, 0.39 + (0.65 - 0.39) * t, 0.92 + (0.66 - 0.92) * t];

  const w = Math.max(0.065, 1.25 / size); // stroke width, thicker on tiny icons
  const R = 0.3;
  const px = x - 0.5;
  const py = y - 0.5;
  const dist = Math.hypot(px, py);
  const ring = Math.abs(dist - R) < w / 2;
  const equator = Math.abs(py) < w / 2 && dist < R;
  const meridian = dist < R && Math.abs(Math.hypot(px / 0.14, py / R) - 1) * 0.14 < w / 2;
  const lat = dist < R && Math.abs(Math.abs(py) - 0.16) < w / 3 && Math.abs(px) < Math.sqrt(R * R - 0.16 * 0.16);
  if (ring || equator || meridian || (size >= 48 && lat)) col = [1, 1, 1];
  return [...col, 1];
}

function render(size) {
  const SS = 4;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let j = 0; j < size; j++) {
    raw[j * (size * 4 + 1)] = 0; // filter: none
    for (let i = 0; i < size; i++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const c = shade((i + (sx + 0.5) / SS) / size, (j + (sy + 0.5) / SS) / size, size);
          if (c) { r += c[0]; g += c[1]; b += c[2]; a += 1; }
        }
      }
      const n = SS * SS;
      const o = j * (size * 4 + 1) + 1 + i * 4;
      raw[o] = a ? Math.round((r / a) * 255) : 0;
      raw[o + 1] = a ? Math.round((g / a) * 255) : 0;
      raw[o + 2] = a ? Math.round((b / a) * 255) : 0;
      raw[o + 3] = Math.round((a / n) * 255);
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

mkdirSync(join(root, 'icons'), { recursive: true });
for (const s of [16, 32, 48, 128]) {
  writeFileSync(join(root, 'icons', `icon-${s}.png`), render(s));
  console.log(`icons/icon-${s}.png`);
}
