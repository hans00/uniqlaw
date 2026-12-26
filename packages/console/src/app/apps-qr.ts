// A QR code as a grid of dark and light modules, for the QRCode component (docs/design/apps.md §4.3). No imports:
// the phone app and the desktop app take this file by path. Byte mode (the text as UTF-8), error correction level
// M, versions 1 to 25 (up to 997 bytes), the mask with the lowest penalty. The tables and the steps are those of
// ISO/IEC 18004; a test reads every version back with a decoder.

/** Error-correction codewords per block, level M, by version (index 0 unused). */
const ECC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28];
/** Number of blocks, level M, by version. */
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21];
export const QR_MAX_VERSION = 25;

/** How many modules hold data and error correction in a version (all that the patterns leave). */
function rawModules(version: number): number {
  let n = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2;
    n -= (25 * align - 10) * align - 55;
    if (version >= 7) n -= 36;
  }
  return n;
}
const dataCodewords = (version: number): number => Math.floor(rawModules(version) / 8) - ECC_PER_BLOCK[version]! * BLOCKS[version]!;
/** The most bytes of text a version holds (byte mode: 4 bits of mode, 8 or 16 of length). */
export const qrCapacity = (version: number): number => Math.floor((dataCodewords(version) * 8 - 4 - (version < 10 ? 8 : 16)) / 8);

function utf8(text: string): number[] {
  const out: number[] = [];
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}

// Reed-Solomon over GF(256), polynomial 0x11d.
function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11d); z ^= ((y >>> i) & 1) * x; }
  return z;
}
function rsDivisor(degree: number): number[] {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) { result[j] = gfMul(result[j]!, root); if (j + 1 < degree) result[j] = result[j]! ^ result[j + 1]!; }
    root = gfMul(root, 2);
  }
  return result;
}
function rsRemainder(data: number[], divisor: number[]): number[] {
  const result = divisor.map(() => 0);
  for (const b of data) {
    const factor = b ^ result.shift()!;
    result.push(0);
    divisor.forEach((coef, i) => { result[i] = result[i]! ^ gfMul(coef, factor); });
  }
  return result;
}

function alignmentPositions(version: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2, size = version * 4 + 17;
  const step = Math.floor((version * 8 + count * 3 + 5) / (count * 4 - 4)) * 2;
  const result = [6];
  for (let pos = size - 7; result.length < count; pos -= step) result.splice(1, 0, pos);
  return result;
}

export interface QR { size: number; version: number; /** Row by row: true is a dark module. */ modules: boolean[][] }

/** The code for a text; undefined when it is longer than the largest version here holds. */
export function qrCode(text: string): QR | undefined {
  const bytes = utf8(text);
  let version = 1;
  while (version <= QR_MAX_VERSION && bytes.length > qrCapacity(version)) version++;
  if (version > QR_MAX_VERSION) return undefined;
  const size = version * 4 + 17;

  // The bit stream: mode, length, the bytes, a terminator, padding to whole codewords, then pad codewords.
  const bits: number[] = [];
  const put = (value: number, length: number) => { for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
  put(4, 4);
  put(bytes.length, version < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  const capacity = dataCodewords(version) * 8;
  put(0, Math.min(4, capacity - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) put(pad, 8);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));

  // Blocks with their error correction, interleaved.
  const blocks = BLOCKS[version]!, ecc = ECC_PER_BLOCK[version]!, raw = Math.floor(rawModules(version) / 8);
  const shortBlocks = blocks - (raw % blocks), shortLen = Math.floor(raw / blocks);
  const divisor = rsDivisor(ecc), parts: number[][] = [];
  for (let i = 0, k = 0; i < blocks; i++) {
    const dat = data.slice(k, k + shortLen - ecc + (i < shortBlocks ? 0 : 1));
    k += dat.length;
    const block = dat.concat(rsRemainder(dat, divisor));
    if (i < shortBlocks) block.splice(shortLen - ecc, 0, -1); // a placeholder, so all blocks are as long
    parts.push(block);
  }
  const codewords: number[] = [];
  for (let i = 0; i < parts[0]!.length; i++) for (const block of parts) if (block[i] !== -1) codewords.push(block[i]!);

  const modules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const fixed = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const set = (x: number, y: number, dark: boolean) => { modules[y]![x] = dark; fixed[y]![x] = true; };

  // Timing, finders, alignment, version, and room for the format bits.
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  const finder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const d = Math.max(Math.abs(dx), Math.abs(dy)), x = cx + dx, y = cy + dy;
      if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, d !== 2 && d !== 4);
    }
  };
  finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
  const align = alignmentPositions(version), last = align.length - 1;
  align.forEach((cy, i) => align.forEach((cx, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }));
  const format = (mask: number) => {
    const d = (0 << 3) | mask; // level M is 00
    let rem = d;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const v = ((d << 10) | rem) ^ 0x5412;
    const bit = (i: number) => ((v >>> i) & 1) !== 0;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  format(0);
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const v = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((v >>> i) & 1) !== 0, a = size - 11 + (i % 3), b = Math.floor(i / 3);
      set(a, b, dark); set(b, a, dark);
    }
  }

  // The codewords, in the zigzag from the bottom right.
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) for (let j = 0; j < 2; j++) {
      const x = right - j, upward = ((right + 1) & 2) === 0, y = upward ? size - 1 - vert : vert;
      if (!fixed[y]![x] && i < codewords.length * 8) { modules[y]![x] = ((codewords[i >>> 3]! >>> (7 - (i & 7))) & 1) !== 0; i++; }
    }
  }

  const MASKS: ((x: number, y: number) => boolean)[] = [
    (x, y) => (x + y) % 2 === 0, (_x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
  ];
  const apply = (mask: number) => { for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fixed[y]![x] && MASKS[mask]!(x, y)) modules[y]![x] = !modules[y]![x]; };
  let best = 0, least = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    apply(mask); format(mask);
    const p = penalty(modules);
    if (p < least) { least = p; best = mask; }
    apply(mask); // the same mask again takes it off
  }
  apply(best); format(best);
  return { size, version, modules };
}

function penalty(m: boolean[][]): number {
  const size = m.length;
  let result = 0, dark = 0;
  const line = (at: (i: number) => boolean) => {
    let run = 0, colour = false, score = 0;
    const history = [0, 0, 0, 0, 0, 0, 0];
    const add = (n: number) => { history.pop(); history.unshift(n === 0 ? 0 : n); };
    const finderLike = () => { const n = history[1]!; return n > 0 && history[2] === n && history[3] === n * 3 && history[4] === n && history[5] === n; };
    const count = () => (finderLike() && history[0]! >= history[1]! * 4 && history[6]! >= history[1]! ? 1 : 0) + (finderLike() && history[6]! >= history[1]! * 4 && history[0]! >= history[1]! ? 1 : 0);
    let first = true;
    for (let i = 0; i < size; i++) {
      if (at(i) === colour) { run++; if (run === 5) score += 3; else if (run > 5) score++; }
      else { add(first ? run + size : run); first = false; if (!colour) score += count() * 40; colour = at(i); run = 1; }
    }
    // The end of the line, with the light border after it.
    if (colour) { add(first ? run + size : run); first = false; run = 0; }
    add((first ? run + size : run) + size);
    score += count() * 40;
    return score;
  };
  for (let y = 0; y < size; y++) result += line((x) => m[y]![x]!);
  for (let x = 0; x < size; x++) result += line((y) => m[y]![x]!);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (m[y]![x]) dark++;
    if (x + 1 < size && y + 1 < size && m[y]![x] === m[y]![x + 1] && m[y]![x] === m[y + 1]![x] && m[y]![x] === m[y + 1]![x + 1]) result += 3;
  }
  const total = size * size;
  result += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
  return result;
}

/** The dark modules as one SVG path in a square of `size`, with a quiet zone of `quiet` modules around the code.
 *  Runs of dark modules in a row are one rectangle. */
export function qrPath(qr: QR, size: number, quiet = 4): string {
  const cell = size / (qr.size + quiet * 2), r = (v: number) => Math.round(v * 100) / 100;
  let d = "";
  for (let y = 0; y < qr.size; y++) for (let x = 0; x < qr.size; x++) {
    if (!qr.modules[y]![x]) continue;
    let end = x;
    while (end + 1 < qr.size && qr.modules[y]![end + 1]) end++;
    d += `M${r((x + quiet) * cell)} ${r((y + quiet) * cell)}h${r((end - x + 1) * cell)}v${r(cell)}h${r(-(end - x + 1) * cell)}z`;
    x = end;
  }
  return d;
}
