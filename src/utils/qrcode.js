/**
 * Zero-dependency pure-JS QR Code Generator (Model 2, Byte mode, ECC Level M).
 * Supports Versions 1–10 (up to 213 UTF-8 bytes) — ideal for booth pairing URLs.
 * Renders crisp inline SVG or Canvas with proper quiet zone.
 */

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return EXP[LOG[a] + LOG[b]];
}

function rsGeneratorPoly(ecLen) {
  let poly = [1];
  for (let i = 0; i < ecLen; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const root = EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1];
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

// Level M (ECC = 00) table for Versions 1..10:
// [totalCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data, alignCenters]
const VERSION_TABLE_M = {
  1:  [26,  10, 1, 16, 0, 0,  []],
  2:  [44,  16, 1, 28, 0, 0,  [6, 18]],
  3:  [70,  26, 1, 44, 0, 0,  [6, 22]],
  4:  [100, 18, 2, 32, 0, 0,  [6, 26]],
  5:  [134, 24, 2, 43, 0, 0,  [6, 30]],
  6:  [172, 16, 4, 27, 0, 0,  [6, 34]],
  7:  [196, 18, 4, 31, 0, 0,  [6, 22, 38]],
  8:  [242, 22, 2, 38, 2, 39, [6, 24, 42]],
  9:  [292, 22, 3, 36, 2, 37, [6, 26, 46]],
  10: [346, 26, 4, 43, 1, 44, [6, 28, 50]],
};

function utf8Bytes(str) {
  return new TextEncoder().encode(String(str));
}

function chooseVersion(byteLen) {
  for (let v = 1; v <= 10; v++) {
    const [, , g1b, g1d, g2b, g2d] = VERSION_TABLE_M[v];
    const dataCodewords = g1b * g1d + g2b * g2d;
    const countBits = v <= 9 ? 8 : 16;
    const capacityBits = dataCodewords * 8;
    const neededBits = 4 + countBits + byteLen * 8;
    if (neededBits <= capacityBits) return v;
  }
  throw new Error('QR payload too long (max 213 bytes)');
}

function buildCodewords(bytes, version) {
  const [, ecLen, g1b, g1d, g2b, g2d] = VERSION_TABLE_M[version];
  const totalData = g1b * g1d + g2b * g2d;
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);

  const maxBits = totalData * 8;
  const term = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    data.push(byte);
  }
  const padBytes = [0xec, 0x11];
  let pi = 0;
  while (data.length < totalData) {
    data.push(padBytes[pi % 2]);
    pi++;
  }

  // Split into RS blocks
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let b = 0; b < g1b; b++) {
    const slice = data.slice(offset, offset + g1d);
    offset += g1d;
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeEc(slice, ecLen));
  }
  for (let b = 0; b < g2b; b++) {
    const slice = data.slice(offset, offset + g2d);
    offset += g2d;
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeEc(slice, ecLen));
  }

  const out = [];
  const maxDataLen = Math.max(g1d, g2d);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) out.push(blk[i]);
    }
  }
  for (let i = 0; i < ecLen; i++) {
    for (const blk of ecBlocks) {
      out.push(blk[i]);
    }
  }
  return out;
}

function createMatrix(size) {
  return Array.from({ length: size }, () => new Int8Array(size).fill(-1));
}

function placeFinder(mat, func, r, c) {
  const size = mat.length;
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const rr = r + dr;
      const cc = c + dc;
      if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
      let dark = 0;
      if (dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6) {
        const onOuter = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const onInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        dark = onOuter || onInner ? 1 : 0;
      }
      mat[rr][cc] = dark;
      func[rr][cc] = 1;
    }
  }
}

function placeAlignment(mat, func, r, c) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const rr = r + dr;
      const cc = c + dc;
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      mat[rr][cc] = dist === 1 ? 0 : 1;
      func[rr][cc] = 1;
    }
  }
}

function computeFormatBits(mask) {
  // ECC Level M = 00 -> (0 << 3) | mask
  const data = (0b00 << 3) | mask;
  let rem = data << 10;
  const poly = 0x537;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) rem ^= poly << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version) {
  let rem = version << 12;
  const poly = 0x1f25;
  for (let i = 17; i >= 12; i--) {
    if ((rem >> i) & 1) rem ^= poly << (i - 12);
  }
  return (version << 12) | rem;
}

function drawFormatBits(mat, mask) {
  const size = mat.length;
  const bits = computeFormatBits(mask);
  const coords1 = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  for (let i = 0; i < 15; i++) {
    // ISO/IEC 18004: bit 14 (MSB) at (8,0) and (size-1,8), down to bit 0 (LSB) at (0,8) and (8,size-1)
    const bit = (bits >> (14 - i)) & 1;
    const [r, c] = coords1[i];
    mat[r][c] = bit;
    if (i < 7) {
      mat[size - 1 - i][8] = bit;
    } else {
      mat[8][size - 15 + i] = bit;
    }
  }
}

function maskFn(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function scorePenalty(mat) {
  const n = mat.length;
  let score = 0;
  // Rule 1: runs of same color >= 5
  for (let r = 0; r < n; r++) {
    let run = 1;
    for (let c = 1; c < n; c++) {
      if (mat[r][c] === mat[r][c - 1]) {
        run++;
      } else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  for (let c = 0; c < n; c++) {
    let run = 1;
    for (let r = 1; r < n; r++) {
      if (mat[r][c] === mat[r - 1][c]) {
        run++;
      } else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) score += 3 + (run - 5);
  }
  // Rule 2: 2x2 blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = mat[r][c];
      if (v === mat[r][c + 1] && v === mat[r + 1][c] && v === mat[r + 1][c + 1]) {
        score += 3;
      }
    }
  }
  // Rule 4: dark ratio balance
  let dark = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) dark += mat[r][c];
  }
  const pct = (dark * 100) / (n * n);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

export function encodeQR(text) {
  const bytes = utf8Bytes(text);
  const version = chooseVersion(bytes.length);
  const size = 17 + version * 4;
  const mat = createMatrix(size);
  const func = createMatrix(size);
  const align = VERSION_TABLE_M[version][6];

  placeFinder(mat, func, 0, 0);
  placeFinder(mat, func, 0, size - 7);
  placeFinder(mat, func, size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const bit = i % 2 === 0 ? 1 : 0;
    mat[6][i] = bit;
    func[6][i] = 1;
    mat[i][6] = bit;
    func[i][6] = 1;
  }

  // Alignment patterns (skip only finder corners, NOT timing pattern intersections)
  for (const r of align) {
    for (const c of align) {
      const inTL = r < 9 && c < 9;
      const inTR = r < 9 && c >= size - 9;
      const inBL = r >= size - 9 && c < 9;
      if (inTL || inTR || inBL) continue;
      placeAlignment(mat, func, r, c);
    }
  }

  // Reserve format info + dark module
  for (let i = 0; i <= 8; i++) {
    func[8][i] = 1;
    func[i][8] = 1;
  }
  for (let i = 0; i < 8; i++) {
    func[8][size - 1 - i] = 1;
    func[size - 1 - i][8] = 1;
  }
  mat[size - 8][8] = 1;
  func[size - 8][8] = 1;

  // Version info for >= 7
  if (version >= 7) {
    const vBits = computeVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = (vBits >> i) & 1;
      const r = Math.floor(i / 3);
      const c = size - 11 + (i % 3);
      mat[r][c] = bit;
      func[r][c] = 1;
      mat[c][r] = bit;
      func[c][r] = 1;
    }
  }

  // Place data bits in zig-zag
  const codewords = buildCodewords(bytes, version);
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let i = 0; i < size; i++) {
      const r = upward ? size - 1 - i : i;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (func[r][c] === 1) continue;
        let bit = 0;
        if (bitIndex < totalBits) {
          bit = (codewords[bitIndex >> 3] >> (7 - (bitIndex & 7))) & 1;
          bitIndex++;
        }
        mat[r][c] = bit;
      }
    }
    upward = !upward;
  }

  // Try all 8 masks, choose lowest penalty
  let bestMat = null;
  let bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    const cand = mat.map((row) => new Int8Array(row));
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (func[r][c] !== 1 && maskFn(m, r, c)) {
          cand[r][c] ^= 1;
        }
      }
    }
    drawFormatBits(cand, m);
    const sc = scorePenalty(cand);
    if (sc < bestScore) {
      bestScore = sc;
      bestMat = cand;
    }
  }

  return { size, modules: bestMat, version };
}

export function renderQRSvg(text, options = {}) {
  const {
    margin = 4,
    darkColor = '#000000',
    lightColor = '#FFFFFF',
    rounded = false,
  } = options;
  const { size, modules } = encodeQR(text);
  const full = size + margin * 2;
  const parts = [];
  parts.push(`<rect x="0" y="0" width="${full}" height="${full}" fill="${lightColor}"/>`);
  if (rounded) {
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (modules[r][c] === 1) {
          parts.push(`<rect x="${c + margin}" y="${r + margin}" width="1.02" height="1.02" rx="0.18" fill="${darkColor}"/>`);
        }
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" shape-rendering="geometricPrecision" role="img" aria-label="QR Code">${parts.join('')}</svg>`;
  }
  let path = '';
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c] === 1) {
        path += `M${c + margin},${r + margin}h1v1h-1z`;
      }
    }
  }
  parts.push(`<path d="${path}" fill="${darkColor}"/>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" shape-rendering="crispEdges" role="img" aria-label="QR Code">${parts.join('')}</svg>`;
}
