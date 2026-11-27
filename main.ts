// png-squeeze — make.fun "Squeeze screenshots into the smallest PNG" entry.
// Node 22, standard library only. Plain JavaScript in a .ts file (no TypeScript-only
// syntax), ESM imports, exactly like the house's own entrypoints.
//
// Protocol (harness program/v1): the grader runs `node /bot/main.ts` with no network
// as user 65534, repo read-only at /bot, input read-only at $MAKEFUN_INPUT_DIR
// (default /input), empty writable output at $MAKEFUN_OUTPUT_DIR (default /output).
// Each execution answers one instance: $MAKEFUN_INPUT_DIR/image.png (1280x720 RGBA,
// stored PNG) -> $MAKEFUN_OUTPUT_DIR/image.png, written losslessly in as few bytes
// as possible. Every file *.png in the input directory is answered with the same
// name, so a multi-image input directory works too.
//
// Method:
//   1. Decode the input PNG fully (any colour type / bit depth 8, any row filter).
//   2. Pick the smallest lossless representation per image:
//        <=256 unique colours -> palette (colour type 3) + tRNS when any alpha < 255
//        grey + opaque         -> grey (type 0)
//        grey + alpha          -> grey+alpha (type 4)
//        opaque                -> RGB (type 2)
//        otherwise             -> RGBA (type 6)
//      Palette entries keep first-appearance (insertion) order: on screenshots
//      that beats frequency order, because the background colour seen first in
//      scan order is the one flat bands repeat.
//   3. Per row, try all five PNG filters (None/Sub/Up/Average/Paeth) and keep the one
//      with the smallest total variation of the signed filtered bytes — constant
//      residuals compress far better under LZ77 than merely small ones, which is
//      why this beats both the classic sum-of-absolutes heuristic and a fixed
//      Paeth on screenshots. Fixed all-Sub / all-Up / all-Paeth streams are built
//      too: on gradient and noise rows a single filter for the whole image often
//      wins. Every candidate is deflated and the smallest real output wins, in two
//      fixed stages (all schemes once, then the three best schemes with the other
//      zlib settings), so the choice is deterministic and never time-based.
//   4. Compress with zlib level 9, trying memLevel 9 and 8 with the default and
//      the filtered strategy — no single setting wins everywhere, so the smallest
//      of the four is kept.
//   5. Emit only IHDR, PLTE (palette only), tRNS (only when needed), IDAT (one zlib
//      stream, chunked at 64 KiB) and IEND, bit depth 8, not interlaced, CRCs correct.
//
// Nothing is read from the repository or the network, nothing is written outside
// $MAKEFUN_OUTPUT_DIR, no directory is chmodded, and the program never touches
// timestamps or randomness, so repeated runs are byte-identical.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import zlib from 'node:zlib';

// ---------------------------------------------------------------- CRC32
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// ---------------------------------------------------------------- PNG decode
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function parsePNG(buf) {
  if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    throw new Error('not a PNG file');
  }
  let off = 8;
  let ihdr = null;
  let plte = null;
  let trns = null;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (off + 12 + len > buf.length) throw new Error('truncated PNG chunk ' + type);
    if (type === 'IHDR') ihdr = data;
    else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (!ihdr) throw new Error('PNG without IHDR');
  const width = ihdr.readUInt32BE(0);
  const height = ihdr.readUInt32BE(4);
  const bitDepth = ihdr[8];
  const colorType = ihdr[9];
  const interlace = ihdr[12];
  if (bitDepth !== 8) throw new Error('unsupported bit depth ' + bitDepth);
  if (interlace !== 0) throw new Error('interlaced PNG not supported');
  if (!(colorType in CHANNELS)) throw new Error('unsupported colour type ' + colorType);
  return { width, height, colorType, plte, trns, idat: Buffer.concat(idat) };
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePNG(buf) {
  const { width, height, colorType, plte, trns, idat } = parsePNG(buf);
  const raw = zlib.inflateSync(idat);
  const ch = CHANNELS[colorType];
  const stride = width * ch;
  if (raw.length !== height * (stride + 1)) throw new Error('unexpected IDAT length');
  const rgba = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? out[x - ch] : 0;
      const b = prev[x];
      const c = x >= ch ? prev[x - ch] : 0;
      const v = row[x];
      let r;
      if (f === 0) r = v;
      else if (f === 1) r = v + a;
      else if (f === 2) r = v + b;
      else if (f === 3) r = v + ((a + b) >> 1);
      else if (f === 4) r = v + paeth(a, b, c);
      else throw new Error('bad filter ' + f);
      out[x] = r & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const s = x * ch;
      const d = (y * width + x) * 4;
      if (colorType === 6) {
        rgba[d] = out[s]; rgba[d + 1] = out[s + 1]; rgba[d + 2] = out[s + 2]; rgba[d + 3] = out[s + 3];
      } else if (colorType === 2) {
        rgba[d] = out[s]; rgba[d + 1] = out[s + 1]; rgba[d + 2] = out[s + 2]; rgba[d + 3] = 255;
      } else if (colorType === 0) {
        rgba[d] = out[s]; rgba[d + 1] = out[s]; rgba[d + 2] = out[s]; rgba[d + 3] = 255;
      } else if (colorType === 4) {
        rgba[d] = out[s]; rgba[d + 1] = out[s]; rgba[d + 2] = out[s]; rgba[d + 3] = out[s + 1];
      } else {
        const i = out[s] * 3;
        rgba[d] = plte[i]; rgba[d + 1] = plte[i + 1]; rgba[d + 2] = plte[i + 2];
        rgba[d + 3] = trns && i / 3 < trns.length ? trns[i / 3] : 255;
      }
    }
    prev = out;
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- PNG encode
function filterRow(type, row, prev, bpp, out) {
  const n = row.length;
  if (type === 0) {
    out.set(row);
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = i >= bpp && prev ? prev[i - bpp] : 0;
    let p;
    if (type === 1) p = a;
    else if (type === 2) p = b;
    else if (type === 3) p = (a + b) >> 1;
    else p = paeth(a, b, c);
    out[i] = (row[i] - p) & 0xff;
  }
}

function scoreFiltered(buf) {
  // Total variation of the signed filtered bytes. A row of constant residuals
  // (a flat band under Up, a smooth gradient under Sub) scores near zero and
  // deflates to almost nothing; merely-small but jumpy residuals do not.
  let s = 0;
  let prev = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = buf[i] < 128 ? buf[i] : buf[i] - 256;
    s += Math.abs(v - prev);
    prev = v;
  }
  return s;
}

function buildFiltered(rows, stride, height, bpp, scheme) {
  // scheme: 'heur' (per-row best filter by scoreFiltered) or 0..4 (one filter
  // for every row).
  const filtered = Buffer.alloc(height * (stride + 1));
  const cand = [];
  for (let f = 0; f < 5; f++) cand.push(new Uint8Array(stride));
  let prev = null;
  for (let y = 0; y < height; y++) {
    const row = rows.subarray(y * stride, (y + 1) * stride);
    let f = scheme;
    if (scheme === 'heur') {
      let best = 0;
      let bestScore = Infinity;
      for (let ff = 0; ff < 5; ff++) {
        filterRow(ff, row, prev, bpp, cand[ff]);
        const s = scoreFiltered(cand[ff]);
        if (s < bestScore) {
          bestScore = s;
          best = ff;
        }
      }
      f = best;
    } else {
      filterRow(f, row, prev, bpp, cand[f]);
    }
    const fo = y * (stride + 1);
    filtered[fo] = f;
    filtered.set(cand[f], fo + 1);
    prev = row;
  }
  return filtered;
}

const ZLIB_SETTINGS = [
  { level: 9, memLevel: 9, strategy: zlib.constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: zlib.constants.Z_FILTERED },
  { level: 9, memLevel: 8, strategy: zlib.constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 8, strategy: zlib.constants.Z_FILTERED },
];

function encodePNG(rgba, width, height) {
  const n = width * height;
  // ---- analyse: unique colours (stop counting past 256), grey?, opaque?
  const counts = new Map();
  let grey = true;
  let opaque = true;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (counts.size <= 256) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  const paletteable = counts.size <= 256;

  // ---- pick target representation
  let colorType;
  let bpp;
  let plte = null;
  let trns = null;
  let indexOf = null;
  if (paletteable) {
    colorType = 3;
    bpp = 1;
    const entries = [...counts.keys()]; // first-appearance order, never sorted
    indexOf = new Map();
    plte = Buffer.alloc(entries.length * 3);
    const alphas = new Uint8Array(entries.length);
    let lastOpaque = -1;
    for (let i = 0; i < entries.length; i++) {
      const key = entries[i];
      indexOf.set(key, i);
      plte[i * 3] = (key >>> 24) & 0xff;
      plte[i * 3 + 1] = (key >>> 16) & 0xff;
      plte[i * 3 + 2] = (key >>> 8) & 0xff;
      alphas[i] = key & 0xff;
      if (alphas[i] !== 255) lastOpaque = i;
    }
    if (lastOpaque >= 0) trns = Buffer.from(alphas.subarray(0, lastOpaque + 1));
  } else if (grey && opaque) {
    colorType = 0;
    bpp = 1;
  } else if (grey) {
    colorType = 4;
    bpp = 2;
  } else if (opaque) {
    colorType = 2;
    bpp = 3;
  } else {
    colorType = 6;
    bpp = 4;
  }

  // ---- build target rows
  const stride = width * bpp;
  const rows = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ro = y * stride;
    const so = y * width * 4;
    if (colorType === 3) {
      for (let x = 0; x < width; x++) {
        const d = so + x * 4;
        const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
        rows[ro + x] = indexOf.get(key);
      }
    } else if (colorType === 0) {
      for (let x = 0; x < width; x++) rows[ro + x] = rgba[so + x * 4];
    } else if (colorType === 4) {
      for (let x = 0; x < width; x++) {
        rows[ro + x * 2] = rgba[so + x * 4];
        rows[ro + x * 2 + 1] = rgba[so + x * 4 + 3];
      }
    } else if (colorType === 2) {
      for (let x = 0; x < width; x++) {
        const d = so + x * 4;
        rows[ro + x * 3] = rgba[d];
        rows[ro + x * 3 + 1] = rgba[d + 1];
        rows[ro + x * 3 + 2] = rgba[d + 2];
      }
    } else {
      rows.set(rgba.subarray(so, so + width * 4), ro);
    }
  }

  // ---- filter + compress: try the heuristic stream and the three fixed
  // filters that ever win (Paeth, Sub, Up); stage 1 deflates each once, stage 2
  // re-deflates the three best with the remaining zlib settings. Fixed order,
  // strict "smaller wins", so the result is deterministic.
  const schemes = ['heur', 4, 1, 2];
  const streams = schemes.map((s) => buildFiltered(rows, stride, height, bpp, s));
  // Stage 1: deflate every stream once with the first zlib setting; keep the
  // compressed buffers so nothing is deflated twice.
  const stage1 = streams.map((buf) => zlib.deflateSync(buf, ZLIB_SETTINGS[0]));
  const order = stage1.map((z, i) => i).sort((a, b) => stage1[a].length - stage1[b].length);
  let best = stage1[order[0]];
  let bestSize = best.length;
  for (let k = 1; k < order.length; k++) {
    if (stage1[order[k]].length < bestSize) {
      best = stage1[order[k]];
      bestSize = best.length;
    }
  }
  // Stage 2: the three best streams with the remaining zlib settings.
  for (let k = 0; k < 3; k++) {
    const buf = streams[order[k]];
    for (let s = 1; s < ZLIB_SETTINGS.length; s++) {
      const z = zlib.deflateSync(buf, ZLIB_SETTINGS[s]);
      if (z.length < bestSize) {
        best = z;
        bestSize = z.length;
      }
    }
  }

  // ---- assemble PNG: IHDR, PLTE?, tRNS?, IDAT (one zlib stream), IEND
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // not interlaced
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  for (let off = 0; off < best.length; off += 65536) {
    parts.push(chunk('IDAT', best.subarray(off, Math.min(best.length, off + 65536))));
  }
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- main
function main() {
  const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  let names = [];
  try {
    names = readdirSync(inputDir)
      .filter((f) => f.toLowerCase().endsWith('.png'))
      .sort();
  } catch (e) {
    console.error('cannot read input dir ' + inputDir + ': ' + e.message);
    process.exit(1);
  }
  if (names.length === 0) {
    console.error('no PNG input found in ' + inputDir);
    process.exit(1);
  }
  try {
    mkdirSync(outputDir, { recursive: true });
  } catch {
    // The grader provides the directory; a later write will fail loudly if not.
  }
  for (const name of names) {
    const { width, height, rgba } = decodePNG(readFileSync(join(inputDir, name)));
    const out = encodePNG(rgba, width, height);
    writeFileSync(join(outputDir, name), out, { mode: 0o644 });
    console.log(name + ': ' + width + 'x' + height + ' -> ' + out.length + ' bytes');
  }
}

main();
