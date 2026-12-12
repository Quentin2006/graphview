// Dependency-free QR encoder for short URLs (the phone-access panel): byte mode, error
// correction level M, versions 1-10 — ample for any URL the server lists, and small enough
// to audit. Returns the module matrix (true = dark, no quiet zone) or null when the text
// does not fit; the caller then shows the plain URL instead. Generated entirely client-side.

// Per-version (1..10) totals at EC level M: all codewords, EC codewords, EC blocks.
const TOTAL_CODEWORDS = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346];
const EC_CODEWORDS = [10, 16, 26, 36, 48, 64, 72, 88, 110, 130];
const EC_BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}
const gfMul = (a: number, b: number): number => (a && b ? GF_EXP[GF_LOG[a] + GF_LOG[b]] : 0);

/** Reed-Solomon parity for one block: build the generator divisor (roots α^0…α^(deg-1)),
 *  then synthetic-divide the data by it. */
function rsParity(data: Uint8Array, deg: number): Uint8Array {
  const divisor = new Array<number>(deg).fill(0);
  divisor[deg - 1] = 1;
  let root = 1;
  for (let i = 0; i < deg; i++) {
    for (let j = 0; j < deg; j++) {
      divisor[j] = gfMul(divisor[j]!, root);
      if (j + 1 < deg) divisor[j] ^= divisor[j + 1]!;
    }
    root = gfMul(root, 2);
  }
  const out = new Uint8Array(deg);
  for (const b of data) {
    const factor = b ^ out[0];
    out.copyWithin(0, 1);
    out[deg - 1] = 0;
    for (let j = 0; j < deg; j++) out[j] ^= gfMul(divisor[j]!, factor);
  }
  return out;
}

interface RSBlock { dataCodewords: number; ecCodewords: number }

/** Split the version's data codewords into EC blocks the standard way (group 2 blocks are 1 longer). */
function rsBlocks(version: number): RSBlock[] {
  const total = TOTAL_CODEWORDS[version - 1]!;
  const blocks = EC_BLOCKS[version - 1]!;
  const dataTotal = total - EC_CODEWORDS[version - 1]!;
  const inGroup2 = total % blocks;
  const perGroup1 = Math.floor(dataTotal / blocks);
  const ecPerBlock = Math.floor(total / blocks) - perGroup1;
  return Array.from({ length: blocks }, (_, i) => ({
    dataCodewords: perGroup1 + (i >= blocks - inGroup2 ? 1 : 0),
    ecCodewords: ecPerBlock,
  }));
}

/** Data + EC codewords for `version`, interleaved block-wise. */
function encodeCodewords(dataBytes: Uint8Array, version: number): Uint8Array {
  const total = TOTAL_CODEWORDS[version - 1]!;
  const blocks = rsBlocks(version);
  const dataTotal = blocks.reduce((n, b) => n + b.dataCodewords, 0);
  // Bit stream: mode (0100) + count + bytes, terminator, byte-align, EC/11 pad bytes.
  const bits: number[] = [];
  const put = (value: number, count: number) => { for (let i = count - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
  put(0b0100, 4);
  put(dataBytes.length, version <= 9 ? 8 : 16);
  for (const b of dataBytes) put(b, 8);
  const capacityBits = dataTotal * 8;
  put(0, Math.min(4, capacityBits - bits.length));
  while (bits.length % 8) bits.push(0);
  for (let pad = 0xec; bits.length < capacityBits; pad ^= 0xec ^ 0x11) put(pad, 8);

  const dataCw = new Uint8Array(dataTotal);
  for (let i = 0; i < dataTotal; i++) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i * 8 + j]!;
    dataCw[i] = v;
  }
  const blockData: Uint8Array[] = [];
  const blockEc: Uint8Array[] = [];
  let offset = 0;
  for (const b of blocks) {
    const slice = dataCw.slice(offset, offset + b.dataCodewords);
    blockData.push(slice);
    blockEc.push(rsParity(slice, b.ecCodewords));
    offset += b.dataCodewords;
  }
  const out = new Uint8Array(total);
  let at = 0;
  const maxData = Math.max(...blockData.map((d) => d.length));
  for (let i = 0; i < maxData; i++) for (const d of blockData) if (i < d.length) out[at++] = d[i]!;
  const maxEc = Math.max(...blockEc.map((d) => d.length));
  for (let i = 0; i < maxEc; i++) for (const d of blockEc) if (i < d.length) out[at++] = d[i]!;
  return out;
}

const bitLen = (v: number): number => 32 - Math.clz32(v);
function formatBits(mask: number): number {
  // EC level M indicator is 00; 5 data bits + BCH(15,5), XOR the format mask.
  const data = mask;
  let d = data << 10;
  while (bitLen(d) > 10) d ^= 0x537 << (bitLen(d) - 11);
  return (((data << 10) | d) ^ 0x5412) & 0x7fff;
}
function versionBits(version: number): number {
  const G18 = (1 << 12) | (1 << 11) | (1 << 10) | (1 << 9) | (1 << 8) | (1 << 5) | (1 << 2) | 1;
  let d = version << 12;
  while (bitLen(d) > 12) d ^= G18 << (bitLen(d) - 13);
  return (version << 12) | d;
}

function alignmentCoords(version: number, size: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = size === 145 ? 26 : Math.ceil((size - 13) / (2 * count - 2)) * 2;
  // First coordinate is 6, last is size-7, intermediates step back by `step`.
  const out = [6];
  let pos = size - 7;
  const middle: number[] = [];
  while (pos > 6 + step) { pos -= step; middle.unshift(pos); }
  return [...out, ...middle, size - 7];
}

const maskBit = (mask: number, r: number, c: number): boolean => {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return (r * c) % 2 + (r * c) % 3 === 0;
    case 6: return ((r * c) % 2 + (r * c) % 3) % 2 === 0;
    default: return ((r * c) % 3 + (r + c) % 2) % 2 === 0;
  }
};

function penalty(m: boolean[][]): number {
  const size = m.length;
  let score = 0;
  // N1: runs of ≥5 same-colour modules.
  for (let i = 0; i < size; i++) {
    let runRow = 1, runCol = 1;
    for (let j = 1; j <= size; j++) {
      if (j < size && m[i]![j] === m[i]![j - 1]) runRow++; else { if (runRow >= 5) score += 3 + runRow - 5; runRow = 1; }
      if (j < size && m[j]![i] === m[j - 1]![i]) runCol++; else { if (runCol >= 5) score += 3 + runCol - 5; runCol = 1; }
    }
  }
  // N2: 2×2 same-colour blocks.
  for (let r = 0; r < size - 1; r++) for (let c = 0; c < size - 1; c++) {
    const v = m[r]![c]!;
    if (v === m[r]![c + 1] && v === m[r + 1]![c] && v === m[r + 1]![c + 1]) score += 3;
  }
  // N3: finder-like 1:1:3:1:1 patterns with a 4-module light flank.
  for (let i = 0; i < size; i++) {
    let rowBits = 0, colBits = 0;
    for (let j = 0; j < size; j++) {
      rowBits = ((rowBits << 1) & 0x7ff) | (m[i]![j] ? 1 : 0);
      colBits = ((colBits << 1) & 0x7ff) | (m[j]![i] ? 1 : 0);
      if (j >= 10 && (rowBits === 0x5d0 || rowBits === 0x05d)) score += 40;
      if (j >= 10 && (colBits === 0x5d0 || colBits === 0x05d)) score += 40;
    }
  }
  // N4: dark proportion deviation from 50%, in 5% steps.
  let dark = 0;
  for (const row of m) for (const v of row) if (v) dark++;
  score += Math.abs(Math.ceil((dark * 100 / (size * size)) / 5) - 10) * 10;
  return score;
}

/** QR matrix for `text` (rows of dark/light), or null when it exceeds version 10 at EC M. */
export function qrMatrix(text: string): boolean[][] | null {
  const dataBytes = new TextEncoder().encode(text);
  let version = 0;
  for (let v = 1; v <= 10; v++) {
    const dataTotal = TOTAL_CODEWORDS[v - 1]! - EC_CODEWORDS[v - 1]!;
    const needed = 4 + (v <= 9 ? 8 : 16) + dataBytes.length * 8;
    if (needed <= dataTotal * 8) { version = v; break; }
  }
  if (!version) return null;
  const size = version * 4 + 17;
  const modules: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const reserved: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const set = (r: number, c: number, dark: boolean) => {
    if (r >= 0 && r < size && c >= 0 && c < size) { modules[r]![c] = dark; reserved[r]![c] = true; }
  };
  // Timing patterns (full row/column 6; finders drawn over them below).
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  // Finder patterns with separators, at three corners.
  for (const [cr, cc] of [[3, 3], [3, size - 4], [size - 4, 3]] as const) {
    for (let dr = -4; dr <= 4; dr++) for (let dc = -4; dc <= 4; dc++) {
      const r = cr + dr, c = cc + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const ring = Math.max(Math.abs(dr), Math.abs(dc));
      set(r, c, ring !== 2 && ring !== 4);
    }
  }
  // Alignment patterns (skipping the three finder corners).
  const coords = alignmentCoords(version, size);
  for (const r of coords) for (const c of coords) {
    const corner = (r === coords[0] && c === coords[0]) || (r === coords[0] && c === coords[coords.length - 1]) || (r === coords[coords.length - 1] && c === coords[0]);
    if (corner) continue;
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {
      set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
    }
  }
  // Reserve format-info cells (values drawn per mask candidate below) and the dark module.
  for (let i = 0; i < 9; i++) { reserved[8]![i] = true; reserved[i]![8] = true; }
  for (let i = 0; i < 8; i++) { reserved[8]![size - 1 - i] = true; reserved[size - 1 - i]![8] = true; }
  set(size - 8, 8, true);
  // Version info (versions ≥7).
  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const r = Math.floor(i / 3), c = size - 11 + (i % 3);
      set(r, c, dark);
      set(c, r, dark);
    }
  }
  // Place codeword bits in the zig-zag, MSB first (trailing remainder modules stay light).
  const codewords = encodeCodewords(dataBytes, version);
  const totalBits = codewords.length * 8;
  let bitIndex = 0;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const c = col - j;
        const upward = ((col + 1) & 2) === 0;
        const r = upward ? size - 1 - vert : vert;
        if (!reserved[r]![c]) {
          modules[r]![c] = bitIndex < totalBits && (((codewords[bitIndex >> 3]! >>> (7 - (bitIndex & 7))) & 1) === 1);
          bitIndex++;
        }
      }
    }
  }
  const drawFormat = (m: boolean[][], mask: number) => {
    const bits = formatBits(mask);
    for (let i = 0; i < 15; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      if (i < 6) m[i]![8] = dark;
      else if (i < 8) m[i + 1]![8] = dark;
      else m[size - 15 + i]![8] = dark;
      if (i < 8) m[8]![size - 1 - i] = dark;
      else if (i < 9) m[8]![15 - i - 1 + 1] = dark;
      else m[8]![15 - i - 1] = dark;
    }
    m[size - 8]![8] = true;
  };
  let best: boolean[][] | null = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = modules.map((row) => [...row]);
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) {
      if (!reserved[r]![c] && maskBit(mask, r, c)) candidate[r]![c] = !candidate[r]![c];
    }
    drawFormat(candidate, mask);
    const score = penalty(candidate);
    if (score < bestScore) { bestScore = score; best = candidate; }
  }
  return best;
}
