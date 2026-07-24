'use strict';
/**
 * make-icons.js -- generates the tray and app icons as real PNG files.
 *
 * Rendering them here rather than committing binaries keeps the repo text-only
 * and makes the shapes editable. Everything is drawn with signed distance
 * fields and 4x supersampling, so the edges are properly antialiased.
 *
 *   node tools/make-icons.js
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const OUT_DIR = path.join(__dirname, '..', 'assets');

const PALETTE = {
  active: [0xf5, 0xa6, 0x23, 0xff], // amber -- readable on light and dark taskbars
  idle: [0x8a, 0x8f, 0x98, 0xff], // grey -- paused or no device
};

// -- signed distance helpers ------------------------------------------------

function roundedRectSDF(px, py, cx, cy, halfW, halfH, radius) {
  const dx = Math.abs(px - cx) - (halfW - radius);
  const dy = Math.abs(py - cy) - (halfH - radius);
  const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  const inside = Math.min(Math.max(dx, dy), 0);
  return outside + inside - radius;
}

/**
 * A keycap: rounded-rect outline with three "keys" inside and a wide
 * spacebar below them. Reads as a keyboard even at 16 px.
 */
function keyboardAlpha(x, y, size) {
  const s = size / 32; // design grid is 32x32
  const px = x / s;
  const py = y / s;

  const body = roundedRectSDF(px, py, 16, 16, 14, 10, 3.2);
  const bodyStroke = Math.abs(body) - 1.35;

  let d = bodyStroke;

  const keyY = 13.2;
  for (const keyX of [9.2, 16, 22.8]) {
    d = Math.min(d, roundedRectSDF(px, py, keyX, keyY, 2.1, 2.1, 0.8));
  }
  d = Math.min(d, roundedRectSDF(px, py, 16, 20.2, 7.6, 1.9, 0.9));

  // d < 0 is inside the shape; convert to coverage across roughly one pixel.
  return Math.max(0, Math.min(1, 0.5 - d * s));
}

// -- PNG encoding -----------------------------------------------------------

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function encodePNG(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// -- rendering --------------------------------------------------------------

const SUPERSAMPLE = 4;

function render(size, colour) {
  const rgba = Buffer.alloc(size * size * 4);
  const [r, g, b] = colour;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let coverage = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy += 1) {
        for (let sx = 0; sx < SUPERSAMPLE; sx += 1) {
          coverage += keyboardAlpha(
            x + (sx + 0.5) / SUPERSAMPLE,
            y + (sy + 0.5) / SUPERSAMPLE,
            size
          );
        }
      }
      coverage /= SUPERSAMPLE * SUPERSAMPLE;

      const offset = (y * size + x) * 4;
      rgba[offset] = r;
      rgba[offset + 1] = g;
      rgba[offset + 2] = b;
      rgba[offset + 3] = Math.round(coverage * 255);
    }
  }
  return encodePNG(size, size, rgba);
}

function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const targets = [
    ['tray.png', 32, PALETTE.active],
    ['tray@2x.png', 64, PALETTE.active],
    ['tray-idle.png', 32, PALETTE.idle],
    ['tray-idle@2x.png', 64, PALETTE.idle],
    ['icon.png', 256, PALETTE.active],
  ];

  for (const [name, size, colour] of targets) {
    const file = path.join(OUT_DIR, name);
    fs.writeFileSync(file, render(size, colour));
    console.log(`wrote ${path.relative(path.join(__dirname, '..'), file)} (${size}x${size})`);
  }
}

if (require.main === module) main();

module.exports = { encodePNG, render, keyboardAlpha };
