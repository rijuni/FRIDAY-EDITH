import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ICONS_DIR = path.resolve(__dirname, '../assets/icons');

// CRC32 lookup for valid PNG chunk generation
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function clampByte(v) {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function renderFridayOrbRgba(size, { ringRgb, coreRgb, badgeRgb = null }) {
  const buf = Buffer.alloc(size * size * 4);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const maxR = size * 0.45;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = x - cx;
      const dy = y - cy;
      const d = Math.sqrt(dx * dx + dy * dy);
      const norm = d / maxR;
      const idx = (y * size + x) * 4;

      if (norm > 1.04) {
        buf[idx + 3] = 0;
        continue;
      }

      // Soft outer anti-aliased edge
      const alpha = norm <= 0.94 ? 255 : clampByte(((1.04 - norm) / 0.10) * 255);

      // Dark cosmic background inside circle + bright plasma ring + core glow
      const bg = [14, 10, 32];
      const ringWeight = Math.exp(-Math.pow((norm - 0.72) / 0.16, 2));
      const coreWeight = Math.exp(-Math.pow(norm / 0.42, 2));

      let r = bg[0] + ringRgb[0] * ringWeight * 0.9 + coreRgb[0] * coreWeight * 0.95;
      let g = bg[1] + ringRgb[1] * ringWeight * 0.9 + coreRgb[1] * coreWeight * 0.95;
      let b = bg[2] + ringRgb[2] * ringWeight * 0.9 + coreRgb[2] * coreWeight * 0.95;

      // Optional bottom-right status dot for active/mic tray states
      if (badgeRgb) {
        const bx = size * 0.78;
        const by = size * 0.78;
        const bd = Math.sqrt((x - bx) ** 2 + (y - by) ** 2);
        const br = size * 0.17;
        if (bd <= br) {
          r = badgeRgb[0];
          g = badgeRgb[1];
          b = badgeRgb[2];
        } else if (bd <= br * 1.25) {
          r = 12;
          g = 10;
          b = 24;
        }
      }

      buf[idx] = clampByte(r);
      buf[idx + 1] = clampByte(g);
      buf[idx + 2] = clampByte(b);
      buf[idx + 3] = alpha;
    }
  }
  return buf;
}

function buildIcoFromPngBuffers(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // ICO type
  header.writeUInt16LE(entries.length, 4);

  const dir = Buffer.alloc(entries.length * 16);
  let offset = 6 + dir.length;

  entries.forEach(({ size, png }, i) => {
    const base = i * 16;
    dir[base] = size >= 256 ? 0 : size;
    dir[base + 1] = size >= 256 ? 0 : size;
    dir[base + 2] = 0;
    dir[base + 3] = 0;
    dir.writeUInt16LE(1, base + 4);
    dir.writeUInt16LE(32, base + 6);
    dir.writeUInt32LE(png.length, base + 8);
    dir.writeUInt32LE(offset, base + 12);
    offset += png.length;
  });

  return Buffer.concat([header, dir, ...entries.map((e) => e.png)]);
}

function generateAllIcons() {
  fs.mkdirSync(ICONS_DIR, { recursive: true });

  const basePalette = { ringRgb: [147, 51, 234], coreRgb: [56, 189, 248] };
  const activePalette = { ringRgb: [34, 211, 238], coreRgb: [168, 85, 247], badgeRgb: [34, 211, 238] };
  const micPalette = { ringRgb: [16, 185, 129], coreRgb: [52, 211, 153], badgeRgb: [16, 185, 129] };

  // App PNG (256x256) and multi-res Windows .ico
  const icoSizes = [16, 32, 48, 256];
  const icoEntries = icoSizes.map((size) => ({
    size,
    png: encodePng(size, size, renderFridayOrbRgba(size, basePalette))
  }));
  fs.writeFileSync(path.join(ICONS_DIR, 'friday.ico'), buildIcoFromPngBuffers(icoEntries));
  fs.writeFileSync(path.join(ICONS_DIR, 'friday-256.png'), icoEntries[3].png);

  // Tray PNG icons (32x32 crisp on Windows DPI)
  fs.writeFileSync(path.join(ICONS_DIR, 'tray-idle.png'), encodePng(32, 32, renderFridayOrbRgba(32, basePalette)));
  fs.writeFileSync(path.join(ICONS_DIR, 'tray-active.png'), encodePng(32, 32, renderFridayOrbRgba(32, activePalette)));
  fs.writeFileSync(path.join(ICONS_DIR, 'tray-mic.png'), encodePng(32, 32, renderFridayOrbRgba(32, micPalette)));

  console.log(`Generated Windows desktop & tray icons in ${ICONS_DIR}`);
}

generateAllIcons();
