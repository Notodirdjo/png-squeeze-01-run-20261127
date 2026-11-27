// png-squeeze-01 entry: lossless PNG re-encoder for 1280x720 RGBA screenshots.
// Own implementation (colour-type reduction, palette forms, per-row adaptive
// filter search, zlib level 9). Node 22, built-ins only, no installs, deterministic.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

const W = 1280;
const H = 720;
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- PNG writing ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    v.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0); out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2); out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    v.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(ct) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, W);
  new DataView(d.buffer).setUint32(4, H);
  d[8] = 8; d[9] = ct;
  return d;
}

// ---------- PNG reading (input is stored type-6, but handle any filter) ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let ct = -1, width = 0, height = 0;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8); height = view.getUint32(at + 12);
      ct = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  if (ct !== 6 || width !== W || height !== H) throw new Error('unexpected input PNG');
  const raw = inflateSync(Buffer.concat(idat));
  const stride = W * 4;
  const rgba = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) rgba.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= 4 ? rgba[o + i - 4] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (((i >= 4 ? rgba[o + i - 4] : 0) + (y > 0 ? rgba[p + i] : 0)) >> 1);
    else for (let i = 0; i < stride; i++) {
      const a = i >= 4 ? rgba[o + i - 4] : 0;
      const b = y > 0 ? rgba[p + i] : 0;
      const c = y > 0 && i >= 4 ? rgba[p + i - 4] : 0;
      rgba[o + i] = raw[src + i] + paeth(a, b, c);
    }
  }
  return rgba;
}

// ---------- Analysis ----------
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true, grey = true, many = false;
  const counts = new Map();
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------- Filtering ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  else if (type === 3) for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  else for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
const BRUTE_CONTEXT = 32768;
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'pairs') {
        cost = 0;
        const row = trial[t];
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp + 1) { seen[pair] = stamp + 1; cost++; }
        }
        stamp++;
      } else { // brute: real deflate cost of this row after the previous 32 KiB
        cost = deflateSync(trial[t], before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---------- Optimal-parse DEFLATE (zopt) ----------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const LEN_CODE = (() => { const c = new Uint16Array(259); for (let i = 0; i < 29; i++) for (let l = LEN_BASE[i]; l < (i + 1 < 29 ? LEN_BASE[i + 1] : 259); l++) c[l] = 257 + i; return c; })();
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function distCode(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
  return lo;
}
// Candidate match lengths to try in the DP: length-code boundaries + longest.
const BOUNDARIES = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const IS_BOUNDARY = new Uint8Array(259);
for (const b of BOUNDARIES) IS_BOUNDARY[b] = 1;

function hash3(d, i) {
  return ((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & 0x7fff;
}

// Length-limited Huffman code lengths (max maxBits) from frequencies, by the
// package-merge algorithm (Moffat-Turpin): optimal under the length limit, and
// always a complete code (Kraft sum exactly 1) when >= 2 symbols are used.
// Deterministic: ties broken by node creation order.
// Each level's list holds the previous level's packages plus fresh singletons;
// it is drained pair by pair into the next list (odd leftover dropped), and
// only the final list is truncated to the n-1 smallest packages.
function buildLengths(freq, maxBits = 15) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  const k = syms.length;
  if (k === 0) return lens;
  if (k === 1) { lens[syms[0]] = 1; return lens; }
  const order = syms.slice().sort((a, b) => freq[a] - freq[b] || a - b);
  let nextId = 0;
  const singletons = order.map((s) => ({ w: freq[s], id: nextId++, sym: s }));
  const cmp = (a, b) => a.w !== b.w ? a.w - b.w : a.id - b.id;
  const mergeSorted = (a, b) => {
    const out = [];
    let i = 0, j = 0;
    while (i < a.length && j < b.length) {
      if (cmp(a[i], b[j]) <= 0) out.push(a[i++]);
      else out.push(b[j++]);
    }
    while (i < a.length) out.push(a[i++]);
    while (j < b.length) out.push(b[j++]);
    return out;
  };
  let cur = singletons;
  for (let level = 0; level < maxBits; level++) {
    const pkgs = [];
    for (let i = 0; i + 1 < cur.length; i += 2) {
      pkgs.push({ w: cur[i].w + cur[i + 1].w, id: nextId++, l: cur[i], r: cur[i + 1] });
    }
    if (level === maxBits - 1) { cur = pkgs; break; }
    cur = mergeSorted(pkgs, singletons);
  }
  // A symbol's length is the number of times it occurs among the n-1 smallest
  // packages of the final list (counting multiplicity inside a package).
  const chosen = cur.slice(0, k - 1);
  const count = (node) => {
    if (node.sym !== undefined) { lens[node.sym]++; return; }
    count(node.l);
    count(node.r);
  };
  for (const item of chosen) count(item);
  return lens;
}

function canonicalCodes(lengths) {
  const max = Math.max(0, ...lengths);
  const count = new Int32Array(max + 2);
  for (const l of lengths) count[l]++;
  count[0] = 0;
  const next = new Int32Array(max + 2);
  let code = 0;
  for (let b = 1; b <= max; b++) { code = (code + count[b - 1]) << 1; next[b] = code; }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l !== 0) codes[i] = next[l]++;
  }
  return codes;
}

// Bit writer (LSB-first)
class BW {
  constructor() { this.out = []; this.acc = 0; this.nbits = 0; }
  bits(v, n) {
    this.acc |= (v & ((1 << n) - 1)) << this.nbits;
    this.nbits += n;
    while (this.nbits >= 8) { this.out.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  // Emit a Huffman code MSB-first (its first bit is the code's top bit).
  huff(v, n) {
    let r = 0;
    for (let i = 0; i < n; i++) r = (r << 1) | ((v >> i) & 1);
    this.bits(r, n);
  }
  align() {
    if (this.nbits > 0) { this.out.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
  }
  bytes() { return Uint8Array.from(this.out); }
}

function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// RLE-encode a code-length sequence into (symbol, extra) pairs.
function rleLengths(lens) {
  const out = [];
  let i = 0;
  while (i < lens.length) {
    const v = lens[i];
    let run = 1;
    while (i + run < lens.length && lens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); out.push([18, take - 11, 7]); r -= take; }
      if (r >= 3) { out.push([17, r - 3, 3]); r = 0; }
      while (r > 0) { out.push([0, 0, 0]); r--; }
    } else {
      out.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); out.push([16, take - 3, 2]); r -= take; }
      while (r > 0) { out.push([v, 0, 0]); r--; }
    }
    i += run;
  }
  return out;
}

// Parse data into symbols with greedy+lazy matching (for initial stats) or DP.
// Returns {syms: Int32Array-ish array of {lit} or {len,dist}, ...}
function matchLen(d, a, b, maxLen) {
  let l = 0;
  const lim = Math.min(maxLen, d.length - a, d.length - b);
  while (l < lim && d[a + l] === d[b + l]) l++;
  return l;
}

// Greedy parse with lazy matching; returns symbol list and frequencies.
function greedyParse(d, chain, niceLen) {
  const n = d.length;
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const syms = []; // {t:0,lit} or {t:1,len,dist}
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  const find = (pos) => {
    if (pos + 2 >= n) return [0, 0];
    const h = hash3(d, pos);
    let best = 0, bestDist = 0, cand = head[h], count = 0;
    const maxLen = Math.min(258, n - pos);
    while (cand >= 0 && count++ < chain && pos - cand <= 32768) {
      // prune: a candidate can only beat `best` if it matches at offsets best and best-1
      if (best > 0 && best < maxLen && cand + best < n && pos + best < n &&
          (d[cand + best] !== d[pos + best] || d[cand + best - 1] !== d[pos + best - 1])) {
        cand = prev[cand];
        continue;
      }
      const l = matchLen(d, cand, pos, maxLen);
      if (l > best) { best = l; bestDist = pos - cand; if (l >= niceLen) break; }
      cand = prev[cand];
    }
    return [best, bestDist];
  };
  let i = 0;
  while (i < n) {
    const [len, dist] = find(i);
    if (i + 2 < n) { const h = hash3(d, i); prev[i] = head[h]; head[h] = i; }
    if (len >= 3) {
      const [len2] = i + 1 < n ? find(i + 1) : [0, 0];
      if (len2 > len) { syms.push(d[i]); litFreq[d[i]]++; i++; continue; }
      syms.push({ len, dist });
      litFreq[LEN_CODE[len]]++;
      distFreq[distCode(dist)]++;
      for (let j = i + 1; j < i + len; j++) {
        if (j + 2 < n) { const h = hash3(d, j); prev[j] = head[h]; head[h] = j; }
      }
      i += len;
    } else {
      syms.push(d[i]); litFreq[d[i]]++;
      i++;
    }
  }
  syms.push(256); // end of block marker as symbol 256 (counted as literal)
  litFreq[256]++;
  return { syms, litFreq, distFreq };
}

// Optimal-parse DP with given bit-cost tables. Returns symbol list.
function dpParse(d, litBits, lenBits, distBits, chain, niceLen, second = true, goodThresh = 0, goodDiv = 4) {
  const n = d.length;
  // Precompute match-length costs (length-code bits + extra bits) and distance costs.
  const lenCost = new Float64Array(259);
  for (let L = 3; L <= 258; L++) lenCost[L] = lenBits[LEN_CODE[L]] + LEN_EXTRA[LEN_CODE[L] - 257];
  const distCost = new Float64Array(30);
  for (let c = 0; c < 30; c++) distCost[c] = distBits[c] + DIST_EXTRA[c];
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const cost = new Float64Array(n + 1).fill(Infinity);
  const choice = new Int32Array(n + 1); // length taken from i (0 = literal)
  const choiceDist = new Int32Array(n + 1);
  cost[0] = 0;
  let prevBest = 0;
  for (let i = 0; i < n; i++) {
    const c0 = cost[i];
    if (c0 === Infinity) continue;
    // literal
    const cl = c0 + litBits[d[i]];
    if (cl < cost[i + 1]) { cost[i + 1] = cl; choice[i + 1] = 0; }
    // match (chain shortened when the previous position already had a good match)
    let best = 0;
    if (i + 2 < n) {
      const h = hash3(d, i);
      best = 0; let bestDist = 0, bestDist2 = 0, best2 = 0;
      let cand = head[h], count = 0;
      const maxLen = Math.min(258, n - i);
      const lim = goodThresh > 0 && prevBest >= goodThresh ? Math.max(8, chain / goodDiv | 0) : chain;
      while (cand >= 0 && count++ < lim && i - cand <= 32768) {
        if (best > 0 && best < maxLen && cand + best < n && i + best < n &&
            (d[cand + best] !== d[i + best] || d[cand + best - 1] !== d[i + best - 1])) {
          cand = prev[cand];
          continue;
        }
        const l = matchLen(d, cand, i, maxLen);
        if (l > best) { best2 = best; bestDist2 = bestDist; best = l; bestDist = i - cand; if (l >= niceLen) break; }
        else if (l >= 3 && bestDist2 === 0) { best2 = l; bestDist2 = i - cand; }
        cand = prev[cand];
      }
      const cands = [];
      if (best >= 3) cands.push([best, bestDist]);
      if (second && best2 >= 3 && bestDist2 !== bestDist) cands.push([best2, bestDist2]);
      for (let ci = 0; ci < cands.length; ci++) {
        const ml = cands[ci][0], md = cands[ci][1];
        const dc = distCost[distCode(md)];
        for (let bi = 0; bi < BOUNDARIES.length; bi++) {
          const L = BOUNDARIES[bi];
          if (L > ml) break;
          const c = c0 + lenCost[L] + dc;
          if (c < cost[i + L]) { cost[i + L] = c; choice[i + L] = L; choiceDist[i + L] = md; }
        }
        if (!IS_BOUNDARY[ml]) {
          const c = c0 + lenCost[ml] + dc;
          if (c < cost[i + ml]) { cost[i + ml] = c; choice[i + ml] = ml; choiceDist[i + ml] = md; }
        }
      }
    }
    if (i + 2 < n) prevBest = best;
    // insert position i into chains
    if (i + 2 < n) { const h = hash3(d, i); prev[i] = head[h]; head[h] = i; }
  }
  // backtrack
  const syms = [];
  let i = n;
  while (i > 0) {
    const L = choice[i];
    if (L === 0) { syms.push(0); i--; }
    else { syms.push({ len: L, dist: choiceDist[i] }); i -= L; }
  }
  syms.reverse();
  // fix literal values: walk forward, syms entries 0 need the byte
  const out = [];
  let pos = 0;
  for (const s of syms) {
    if (s === 0) { out.push(d[pos]); pos++; }
    else { out.push(s); pos += s.len; }
  }
  out.push(256);
  return out;
}

function symsFreq(syms) {
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  for (const s of syms) {
    if (s === 256) litFreq[256]++;
    else if (typeof s === 'number') litFreq[s]++;
    else { litFreq[LEN_CODE[s.len]]++; distFreq[distCode(s.dist)]++; }
  }
  return { litFreq, distFreq };
}

// Emit one dynamic-Huffman block for a symbol slice.
function emitBlock(bw, syms, litLen, litCode, distLen, distCodeArr, isFinal) {
  // A block with no matches still needs one (dummy) distance code.
  if (!distLen.some((l) => l > 0)) distLen = Uint8Array.of(1, ...distLen.slice(1));
  // find HLIT/HDIST
  let hlit = 257, hdist = 1;
  for (let i = 286; i >= 257; i--) if (litLen[i] > 0) { hlit = i + 1; break; }
  for (let i = 29; i >= 0; i--) if (distLen[i] > 0) { hdist = i + 1; break; }
  const all = [];
  for (let i = 0; i < hlit; i++) all.push(litLen[i]);
  for (let i = 0; i < hdist; i++) all.push(distLen[i]);
  const rle = rleLengths(all);
  // code-length code lengths
  const clFreq = new Float64Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLen = buildLengths(clFreq, 7);
  const clCode = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.bits(isFinal ? 1 : 0, 1);
  bw.bits(2, 2); // dynamic
  bw.bits(hlit - 257, 5);
  bw.bits(hdist - 1, 5);
  bw.bits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.bits(clLen[CL_ORDER[i]], 3);
  for (const [s, extra, nbits] of rle) {
    bw.huff(clCode[s], clLen[s]);
    if (nbits) bw.bits(extra, nbits);
  }
  for (const s of syms) {
    if (s === 256) { bw.huff(litCode[256], litLen[256]); }
    else if (typeof s === 'number') { bw.huff(litCode[s], litLen[s]); }
    else {
      const lc = LEN_CODE[s.len];
      bw.huff(litCode[lc], litLen[lc]);
      if (LEN_EXTRA[lc - 257]) bw.bits(s.len - LEN_BASE[lc - 257], LEN_EXTRA[lc - 257]);
      const dc = distCode(s.dist);
      bw.huff(distCodeArr[dc], distLen[dc]);
      if (DIST_EXTRA[dc]) bw.bits(s.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
}

// Main entry: deflate data (Uint8Array) -> zlib stream (Uint8Array).
function deflateOptimal(data, opts = {}) {
  const chain = opts.chain ?? 32;
  const niceLen = opts.niceLen ?? 128;
  const iterations = opts.iterations ?? 1;
  const blockBytes = opts.blockBytes ?? 262144;
  // 1. greedy parse for initial stats
  const g = greedyParse(data, chain, niceLen);
  let litLen = buildLengths(g.litFreq);
  let distLen = buildLengths(g.distFreq);
  const litBits = new Float64Array(288);
  const lenBits = new Float64Array(288);
  const distBits = new Float64Array(30);
  let syms;
  for (let it = 0; it < iterations; it++) {
    for (let i = 0; i < 288; i++) { litBits[i] = litLen[i] || 0; lenBits[i] = litLen[i] || 0; }
    for (let i = 0; i < 30; i++) distBits[i] = distLen[i] || 0;
    // symbols with zero length must not be chosen: give them a big cost
    for (let i = 0; i < 288; i++) if (litLen[i] === 0) { litBits[i] = 30; lenBits[i] = 30; }
    for (let i = 0; i < 30; i++) if (distLen[i] === 0) distBits[i] = 30;
    syms = dpParse(data, litBits, lenBits, distBits, chain, niceLen, opts.second !== false, opts.goodThresh ?? 0, opts.goodDiv ?? 4);
    const f = symsFreq(syms);
    litLen = buildLengths(f.litFreq);
    distLen = buildLengths(f.distFreq);
  }
  // 2. split symbol stream into blocks at input-byte boundaries; per-block tables.
  // Map each symbol to the input position it starts at.
  const starts = new Int32Array(syms.length + 1);
  {
    let p = 0;
    for (let i = 0; i < syms.length; i++) {
      starts[i] = p;
      const s = syms[i];
      p += s === 256 ? 0 : typeof s === 'number' ? 1 : s.len;
    }
    starts[syms.length] = p;
  }
  // block boundaries: cut after the last symbol starting before each multiple of blockBytes
  const cuts = [0];
  for (let b = blockBytes; b < data.length; b += blockBytes) {
    let lo = 0, hi = syms.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (starts[mid] < b) lo = mid + 1; else hi = mid; }
    if (lo > cuts[cuts.length - 1]) cuts.push(lo);
  }
  cuts.push(syms.length);
  const bw = new BW();
  bw.bits(0x78, 8); bw.bits(0x9c, 8); // zlib header (CMF 0x78, FLG 0x9c: level 9-ish, FCHECK ok: 0x789c % 31 == 0)
  for (let bi = 0; bi < cuts.length - 1; bi++) {
    const slice = syms.slice(cuts[bi], cuts[bi + 1]);
    const isLast = bi === cuts.length - 2;
    if (!isLast) slice.push(256); // every block ends with the end-of-block symbol
    const f = symsFreq(slice);
    const ll = buildLengths(f.litFreq);
    const dl = buildLengths(f.distFreq);
    const lc = canonicalCodes(ll);
    const dc = canonicalCodes(dl);
    emitBlock(bw, slice, ll, lc, dl, dc, isLast);
  }
  bw.align();
  const ad = adler32(data);
  const out = new Uint8Array(bw.out.length + 4);
  out.set(bw.out, 0);
  out[bw.out.length] = (ad >>> 24) & 0xff;
  out[bw.out.length + 1] = (ad >>> 16) & 0xff;
  out[bw.out.length + 2] = (ad >>> 8) & 0xff;
  out[bw.out.length + 3] = ad & 0xff;
  return out;
}


// ---------- Compression ----------
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL = { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL_FILT = { level: 9, memLevel: 9, strategy: constants.Z_FILTERED };
const FILTER_CHOICES = {
  palette: [0, 'minsum'],  // brute never won on palette data (i001/i005 identical with/without it)
  channels: [0, 'minsum', 'pairs', 'brute'],
};
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

function encode(rgba) {
  const forms = formsOf(rgba);
  let best = null;
  for (const form of forms) {
    const choices = form.colourType === 3 ? FILTER_CHOICES.palette : FILTER_CHOICES.channels;
    for (const choice of choices) {
      const data = filtered(form.samples, W, H, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunkBytes(form);
      if (best === null || bytes < best.bytes) best = { form, data, bytes };
    }
  }
  // Finish the winner: optimal-parse deflate (chain by data size) vs zlib level 9
  // (both strategies); keep the smaller stream. The zlib path is a safety net
  // so we never do worse than the plain level-9 encoder.
  const chain = best.data.length > 2000000 ? 512 : 1024;
  const zo = deflateOptimal(best.data, { chain, niceLen: 128, iterations: 1, blockBytes: 262144 });
  const z1 = deflateSync(best.data, FINAL);
  const z2 = deflateSync(best.data, FINAL_FILT);
  let idat = zo;
  if (z1.length < idat.length) idat = z1;
  if (z2.length < idat.length) idat = z2;
  const chunks = [['IHDR', ihdrOf(best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(idat)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

for (const id of readdirSync(I).sort()) {
  const rgba = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encode(rgba));
}
