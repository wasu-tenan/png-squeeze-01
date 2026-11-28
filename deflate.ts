// deflate.ts — a from-scratch optimal-parsing DEFLATE compressor.
//
// Written by me for the png-squeeze entry. No code is copied from any
// library: the DEFLATE format tables (length/distance base values and extra
// bits) are part of the public DEFLATE specification (RFC 1951), and the
// algorithms here — hash-chain match finding, shortest-path (optimal)
// parsing over LZ77 tokens, length-limited Huffman codes (plain Huffman, frequencies halved when a code runs long),
// dynamic/fixed block choice and greedy block merging — are implemented from
// my own understanding of those algorithms.
//
// Strategy:
//   1. One sequential pass walks a hash chain at every position, caching
//      four match options per position (longest, closest, longest within
//      4 KiB, longest within 256 bytes). The walk stops early once a long
//      (>= 64) match at a short distance (<= 256) is found.
//   2. A shortest-path dynamic program over those cached matches, first with
//      fixed-Huffman costs, then re-run with code lengths rebuilt from the
//      first pass's token statistics, picks the token stream.
//   3. The token stream is split into blocks (target ~16 KiB of input each);
//      neighbouring blocks are merged when the merged Huffman tables are
//      cheaper; each block is written with dynamic or fixed Huffman codes,
//      whichever is smaller. Each block is then re-parsed once with Huffman
//      tables built from that block's own tokens, keeping the re-parse only
//      when its exact block cost is lower, and the blocks are re-planned
//      over the new token stream.
//   4. The result is wrapped as a zlib stream (header 0x78 0xDA + Adler-32).
//
// Deterministic: no clock, no environment, no randomness — the same input
// bytes always produce the same output bytes.

// ---------------------------------------------------------------------------
// DEFLATE tables (RFC 1951).
// ---------------------------------------------------------------------------

const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
];
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5,
  5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513,
  769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10,
  11, 11, 12, 12, 13, 13,
];

// For a match length 3..258: its length symbol (257..285) and extra bits.
const LEN_SYM = new Int32Array(259);
const LEN_SYM_EXTRA = new Int32Array(259);
for (let c = 0; c < 29; c++) {
  const max = c === 28 ? 258 : LEN_BASE[c] + (1 << LEN_EXTRA[c]) - 1;
  for (let l = LEN_BASE[c]; l <= max; l++) {
    LEN_SYM[l] = 257 + c;
    LEN_SYM_EXTRA[l] = LEN_EXTRA[c];
  }
}
// For a distance 1..32768: its distance symbol (0..29) and extra bits.
const DIST_SYM = new Int32Array(32769);
const DIST_SYM_EXTRA = new Int32Array(32769);
for (let c = 0; c < 30; c++) {
  const max = c === 29 ? 32768 : DIST_BASE[c] + (1 << DIST_EXTRA[c]) - 1;
  for (let d = DIST_BASE[c]; d <= max; d++) {
    DIST_SYM[d] = c;
    DIST_SYM_EXTRA[d] = DIST_EXTRA[c];
  }
}

// Length options the DP offers for a match of length ml: every length up to
// 10 individually (short lengths steer alignment), then the longest length
// of each length-code bucket above 10 (within one code, a longer match at
// the same symbol cost dominates a shorter one, except for alignment, which
// the short options already cover).
const LEN_CODE_MAX = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
];
const MATCH_OPTS = [];
for (let ml = 0; ml <= 258; ml++) {
  const opts = [];
  for (let l = 3; l <= Math.min(ml, 10); l++) opts.push(l);
  for (const m of LEN_CODE_MAX) {
    if (m > 10 && m <= ml) opts.push(m);
  }
  // The full match length itself: without it the DP can never reproduce
  // the greedy path (a match of length ml is only reachable as ml), so
  // the DP would systematically underuse long matches.
  if (ml >= 3 && !opts.includes(ml)) opts.push(ml);
  MATCH_OPTS.push(opts);
}

// Fixed-Huffman code lengths (RFC 1951 section 3.2.6).
const FIXED_LIT_LEN = new Int32Array(288);
for (let s = 0; s < 288; s++) {
  FIXED_LIT_LEN[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
}
const FIXED_DIST_LEN = new Int32Array(30).fill(5);

// ---------------------------------------------------------------------------
// Bit writer (LSB-first, as DEFLATE requires).
// ---------------------------------------------------------------------------

class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(Math.max(1024, capacity));
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  ensure(n) {
    if (this.pos + n + 8 > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.pos + n + 1024));
      nb.set(this.buf.subarray(0, this.pos));
      this.buf = nb;
    }
  }
  write(bits, len) {
    this.bitBuf |= bits << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  // Flush a partial byte, padding with zero bits.
  align() {
    if (this.bitCnt > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  bytes() {
    return this.buf.subarray(0, this.pos);
  }
}

// ---------------------------------------------------------------------------
// Adler-32 (zlib's checksum).
// ---------------------------------------------------------------------------

function adler32(data) {
  let a = 1;
  let b = 0;
  let i = 0;
  const n = data.length;
  while (i < n) {
    const end = Math.min(n, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// Huffman code lengths, limited to a maximum length.
//
// Plain Huffman construction (two-queue method). If the longest code
// exceeds maxLen, the frequencies are halved (floored at 1) and the tree
// rebuilt, until it fits: halving only ever bites on the rarest symbols,
// whose code lengths barely affect the total cost, so the result stays
// within a few bits of optimal while always being a complete code
// (Kraft sum 1) with every used symbol's length in 1..maxLen.
// ---------------------------------------------------------------------------

function buildLengths(freqs, maxLen) {
  const n = freqs.length;
  const lengths = new Int32Array(n);
  let used = 0;
  for (let s = 0; s < n; s++) if (freqs[s] > 0) used++;
  if (used === 0) return lengths;
  if (used === 1) {
    for (let s = 0; s < n; s++) if (freqs[s] > 0) lengths[s] = 1;
    return lengths;
  }
  let f = freqs;
  // A complete code needs used <= 2^maxLen; that always holds here
  // (litlen/dist <= 288 symbols at maxLen 15, code-length <= 19 at 7).
  // The iteration cap is only a guard against an impossible request.
  for (let iter = 0; iter < 60; iter++) {
    huffmanLengths(f, lengths);
    let mx = 0;
    for (let s = 0; s < n; s++) if (lengths[s] > mx) mx = lengths[s];
    if (mx <= maxLen) return lengths;
    const g = new Int32Array(n);
    for (let s = 0; s < n; s++) g[s] = f[s] > 0 ? Math.max(1, f[s] >> 1) : 0;
    f = g;
  }
  return lengths;
}

// Plain Huffman code lengths for frequencies f (every symbol with f > 0
// gets a length >= 1; unused symbols 0). Two-queue method over sorted
// leaves. A child is encoded as -(s+1) for leaf symbol s, or as the
// internal node index (>= 0) otherwise.
function huffmanLengths(f, lengths) {
  const n = f.length;
  lengths.fill(0);
  const syms = [];
  for (let s = 0; s < n; s++) if (f[s] > 0) syms.push(s);
  syms.sort((a, b) => f[a] - f[b] || a - b);
  const nodeW = [];
  const nodeL = [];
  const nodeR = [];
  let q1 = 0;
  let q2 = 0;
  const take = () => {
    if (q2 >= nodeW.length || (q1 < syms.length && f[syms[q1]] <= nodeW[q2])) {
      return -(syms[q1++] + 1);
    }
    return q2++;
  };
  while (syms.length - q1 + (nodeW.length - q2) > 1) {
    const a = take();
    const b = take();
    const wa = a < 0 ? f[-a - 1] : nodeW[a];
    const wb = b < 0 ? f[-b - 1] : nodeW[b];
    nodeW.push(wa + wb);
    nodeL.push(a);
    nodeR.push(b);
  }
  const root = nodeW.length - 1;
  // Walk the tree assigning depths (iterative, explicit stack).
  const stackNode = [root];
  const stackDepth = [0];
  while (stackNode.length > 0) {
    const nd = stackNode.pop();
    const d = stackDepth.pop();
    if (nd < 0) {
      lengths[-nd - 1] = d;
    } else {
      stackNode.push(nodeL[nd], nodeR[nd]);
      stackDepth.push(d + 1, d + 1);
    }
  }
}

// Canonical Huffman codes from code lengths: codes[s] is the code value,
// lengths[s] its bit length (0 = unused). Codes are assigned in order of
// (length, symbol), as DEFLATE requires.
function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Int32Array(n);
  let maxLen = 0;
  for (let s = 0; s < n; s++) if (lengths[s] > maxLen) maxLen = lengths[s];
  const blCount = new Int32Array(maxLen + 1);
  for (let s = 0; s < n; s++) if (lengths[s] > 0) blCount[lengths[s]]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  for (let s = 0; s < n; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = nextCode[l]++;
  }
  return codes;
}

// Bit-reversed write of a Huffman code (DEFLATE packs Huffman codes with
// their bits reversed relative to the canonical value).
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}


// ---------------------------------------------------------------------------
// Match finding (hash chains) + optimal parsing.
// ---------------------------------------------------------------------------

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const WINDOW = 32768;
const MAX_MATCH = 258;
const MIN_MATCH = 3;

// Tunables (chosen by work size, never by clock).
// The chain walk starts with a deep budget, but as soon as a good match
// is found the remaining budget shrinks: a match of 32+ needs only a few
// more candidates to confirm, while a position with no decent match yet
// is worth searching deeply. This is the same idea as zlib's good-match
// chain reduction, and it keeps the walk fast on easy data while still
// finding the matches that matter on hard data.
const CHAIN_LIMIT = 64;
const CHAIN_DEEP = 512;
const NICE_LEN = 258;

function hash3(d, i) {
  // Multiplicative hash of three bytes.
  return (((d[i] << 16) ^ (d[i + 1] << 8) ^ d[i + 2]) * 2654435761) >>> 17 & (HASH_SIZE - 1);
}

// Length of the match between data[a..] and data[b..], capped at maxLen.
// The first three bytes are already known equal (same hash).
function matchLength(d, a, b, maxLen) {
  let len = 0;
  const end = maxLen;
  // Compare 4 bytes at a time where possible, then finish byte by byte.
  while (len + 4 <= end) {
    const x = d[a + len] | (d[a + len + 1] << 8) | (d[a + len + 2] << 16) | (d[a + len + 3] << 24);
    const y = d[b + len] | (d[b + len + 1] << 8) | (d[b + len + 2] << 16) | (d[b + len + 3] << 24);
    if (x !== y) break;
    len += 4;
  }
  while (len < end && d[a + len] === d[b + len]) len++;
  return len;
}

// Shortest-path parse of data[start..end) with the given per-symbol bit
// costs. cacheLen/cacheDist hold the longest match per position (filled by
// the caller during the first pass; reused on later passes). Returns tokens
// as parallel arrays: tokLit (literal byte, or -1), tokLen (0 = literal,
// else match length), tokDist (match distance). Also returns the symbol
// frequencies of the token stream.
function shortestPath(data, n, cacheLen, cacheDist, litCost, lenCost, distCost, cacheLen2, cacheDist2, cacheLen3, cacheDist3, cacheLen4, cacheDist4, start = 0, end = n) {
  const m = end - start;
  // Per-length token bit cost, precomputed once per parse (the length
  // symbol's Huffman length plus its extra bits). All costs are integers,
  // so this reordering is exact: same tokens, same output, less work.
  const lenCostTable = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCostTable[l] = lenCost[LEN_SYM[l]] + LEN_SYM_EXTRA[l];
  const cost = new Float64Array(m + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  const chLen = new Int32Array(m + 1); // token length ending at i (1 = literal)
  const chDist = new Int32Array(m + 1);
  for (let i = start; i < end; i++) {
    const ci = cost[i - start];
    if (ci === Infinity) continue;
    // Literal.
    const cl = ci + litCost[data[i]];
    if (cl < cost[i + 1 - start]) {
      cost[i + 1 - start] = cl;
      chLen[i + 1 - start] = 1;
      chDist[i + 1 - start] = 0;
    }
    // Matches from the cache: the longest match, and (when different)
    // the closest match. Each distance offers its length options.
    // A match may not run past the end of the parsed range.
    for (let mm = 0; mm < 4; mm++) {
      const ml0 = mm === 0 ? cacheLen[i] : mm === 1 ? cacheLen2[i] : mm === 2 ? cacheLen3[i] : cacheLen4[i];
      const ml = ml0 < end - i ? ml0 : end - i;
      if (ml < MIN_MATCH) continue;
      const d = mm === 0 ? cacheDist[i] : mm === 1 ? cacheDist2[i] : mm === 2 ? cacheDist3[i] : cacheDist4[i];
      const dc = distCost[DIST_SYM[d]] + DIST_SYM_EXTRA[d];
      const opts = MATCH_OPTS[ml];
      for (let k = 0; k < opts.length; k++) {
        const l = opts[k];
        const c = ci + lenCostTable[l] + dc;
        const j = i + l - start;
        if (c < cost[j]) {
          cost[j] = c;
          chLen[j] = l;
          chDist[j] = d;
        }
      }
    }
  }
  // Reconstruct tokens backwards.
  const tokLit = new Int32Array(m + 1);
  const tokLen = new Int32Array(m + 1);
  const tokDist = new Int32Array(m + 1);
  let ntok = 0;
  let i = end;
  while (i > start) {
    const l = chLen[i - start];
    if (l === 1) {
      tokLit[ntok] = data[i - 1];
      tokLen[ntok] = 0;
      tokDist[ntok] = 0;
    } else {
      tokLit[ntok] = -1;
      tokLen[ntok] = l;
      tokDist[ntok] = chDist[i - start];
    }
    ntok++;
    i -= l;
  }
  // Reverse in place.
  for (let a = 0, b = ntok - 1; a < b; a++, b--) {
    let t = tokLit[a]; tokLit[a] = tokLit[b]; tokLit[b] = t;
    t = tokLen[a]; tokLen[a] = tokLen[b]; tokLen[b] = t;
    t = tokDist[a]; tokDist[a] = tokDist[b]; tokDist[b] = t;
  }
  // Frequencies.
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  for (let t = 0; t < ntok; t++) {
    if (tokLen[t] === 0) litFreq[tokLit[t]]++;
    else {
      litFreq[LEN_SYM[tokLen[t]]]++;
      distFreq[DIST_SYM[tokDist[t]]]++;
    }
  }
  litFreq[256]++; // end of block
  return { tokLit, tokLen, tokDist, ntok, litFreq, distFreq };
}

// ---------------------------------------------------------------------------
// Block encoding: dynamic vs fixed Huffman, code-length RLE, bit emission.
// ---------------------------------------------------------------------------

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// RLE-encode the litlen+dist code lengths (the sequence `lengths`) into
// code-length symbols + extra bits, as DEFLATE's dynamic header requires.
// Returns { syms, extra } parallel arrays.
function rleCodeLengths(lengths) {
  const syms = [];
  const extra = [];
  let i = 0;
  const n = lengths.length;
  while (i < n) {
    const v = lengths[i];
    if (v === 0) {
      let run = 0;
      while (i + run < n && lengths[i + run] === 0) run++;
      i += run;
      while (run >= 11) {
        const take = Math.min(run, 138);
        syms.push(18); extra.push(take - 11);
        run -= take;
      }
      if (run >= 3) { syms.push(17); extra.push(run - 3); run = 0; }
      while (run > 0) { syms.push(0); extra.push(0); run--; }
    } else {
      syms.push(v); extra.push(0);
      i++;
      let run = 0;
      while (i + run < n && lengths[i + run] === v) run++;
      i += run;
      while (run >= 3) {
        const take = Math.min(run, 6);
        syms.push(16); extra.push(take - 3);
        run -= take;
      }
      while (run > 0) { syms.push(v); extra.push(0); run--; }
    }
  }
  return { syms, extra };
}

// Bit cost of a token range with FIXED Huffman tables (3 header bits + tokens).
function fixedBlockBits(tokLit, tokLen, tokDist, a, b) {
  let bits = 3; // BFINAL + BTYPE
  for (let t = a; t < b; t++) {
    if (tokLen[t] === 0) {
      bits += FIXED_LIT_LEN[tokLit[t]];
    } else {
      const l = tokLen[t];
      bits += FIXED_LIT_LEN[LEN_SYM[l]] + LEN_SYM_EXTRA[l] + 5 + DIST_SYM_EXTRA[tokDist[t]];
    }
  }
  bits += FIXED_LIT_LEN[256]; // end of block
  return bits;
}

// Build the dynamic-Huffman description of a token range and return its
// exact bit cost (header + tokens), plus the tables for emission.
// Returns null when the range cannot use dynamic codes (too many symbols
// is not possible here; kept for safety).
function dynamicBlockInfo(tokLit, tokLen, tokDist, a, b) {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  let hasMatch = false;
  for (let t = a; t < b; t++) {
    if (tokLen[t] === 0) litFreq[tokLit[t]]++;
    else {
      litFreq[LEN_SYM[tokLen[t]]]++;
      distFreq[DIST_SYM[tokDist[t]]]++;
      hasMatch = true;
    }
  }
  litFreq[256]++;
  // A block with no matches still needs a distance code; give it a dummy
  // symbol of frequency 1 so the code stays complete and decodable.
  if (!hasMatch) distFreq[0] = 1;
  const litLen = buildLengths(litFreq, 15);
  const distLen = buildLengths(distFreq, 15);
  let hlit = 286;
  while (hlit > 256 && litLen[hlit] === 0) hlit--;
  let hdist = 29;
  while (hdist > 0 && distLen[hdist] === 0) hdist--;
  const all = new Int32Array(hlit + 1 + hdist + 1);
  all.set(litLen.subarray(0, hlit + 1), 0);
  all.set(distLen.subarray(0, hdist + 1), hlit + 1);
  const { syms, extra } = rleCodeLengths(all);
  const clFreq = new Int32Array(19);
  for (const s of syms) clFreq[s]++;
  // The code-length code must be complete (inflate rejects an incomplete
  // one), so make sure at least two symbols carry frequency.
  {
    let used = 0;
    for (let s = 0; s < 19; s++) if (clFreq[s] > 0) used++;
    if (used < 2) {
      for (let s = 0; s < 19; s++) {
        if (clFreq[s] === 0) { clFreq[s] = 1; break; }
      }
    }
  }
  const clLen = buildLengths(clFreq, 7);
  const clCode = canonicalCodes(clLen);
  let hclen = 18;
  while (hclen > 3 && clLen[CL_ORDER[hclen]] === 0) hclen--;
  // Header bits.
  let bits = 3 + 5 + 5 + 4 + (hclen + 1) * 3;
  for (let k = 0; k < syms.length; k++) {
    bits += clLen[syms[k]];
    if (syms[k] === 16) bits += 2;
    else if (syms[k] === 17) bits += 3;
    else if (syms[k] === 18) bits += 7;
  }
  // Token bits.
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  for (let t = a; t < b; t++) {
    if (tokLen[t] === 0) {
      bits += litLen[tokLit[t]];
    } else {
      const l = tokLen[t];
      bits += litLen[LEN_SYM[l]] + LEN_SYM_EXTRA[l] + distLen[DIST_SYM[tokDist[t]]] + DIST_SYM_EXTRA[tokDist[t]];
    }
  }
  bits += litLen[256];
  return { bits, hlit, hdist, hclen, litLen, distLen, clLen, litCode, distCode, clCode, syms, extra };
}

// Fixed-Huffman canonical codes, computed once.
const FIXED_LIT_CODE = canonicalCodes(FIXED_LIT_LEN);
const FIXED_DIST_CODE = canonicalCodes(FIXED_DIST_LEN);

// Emit one block's tokens with the given tables.
function emitBlock(w, tokLit, tokLen, tokDist, a, b, info, useDynamic, isLast) {
  if (useDynamic) {
    w.write(isLast ? 1 : 0, 1);
    w.write(2, 2); // BTYPE = 10 dynamic
    w.write(info.hlit - 256, 5); // HLIT: #litlen codes - 257
    w.write(info.hdist, 5); // HDIST: #dist codes - 1
    w.write(info.hclen - 3, 4); // HCLEN: #code-length codes - 4
    for (let k = 0; k <= info.hclen; k++) {
      w.write(info.clLen[CL_ORDER[k]], 3);
    }
    for (let k = 0; k < info.syms.length; k++) {
      const s = info.syms[k];
      w.write(reverseBits(info.clCode[s], info.clLen[s]), info.clLen[s]);
      if (s === 16) w.write(info.extra[k], 2);
      else if (s === 17) w.write(info.extra[k], 3);
      else if (s === 18) w.write(info.extra[k], 7);
    }
    for (let t = a; t < b; t++) {
      if (tokLen[t] === 0) {
        const s = tokLit[t];
        w.write(reverseBits(info.litCode[s], info.litLen[s]), info.litLen[s]);
      } else {
        const l = tokLen[t];
        const ls = LEN_SYM[l];
        w.write(reverseBits(info.litCode[ls], info.litLen[ls]), info.litLen[ls]);
        if (LEN_SYM_EXTRA[l] > 0) w.write(l - LEN_BASE[ls - 257], LEN_SYM_EXTRA[l]);
        const ds = DIST_SYM[tokDist[t]];
        w.write(reverseBits(info.distCode[ds], info.distLen[ds]), info.distLen[ds]);
        if (DIST_SYM_EXTRA[tokDist[t]] > 0) w.write(tokDist[t] - DIST_BASE[ds], DIST_SYM_EXTRA[tokDist[t]]);
      }
    }
    w.write(reverseBits(info.litCode[256], info.litLen[256]), info.litLen[256]);
  } else {
    w.write(isLast ? 1 : 0, 1);
    w.write(1, 2); // BTYPE = 01 fixed
    for (let t = a; t < b; t++) {
      if (tokLen[t] === 0) {
        const s = tokLit[t];
        w.write(reverseBits(FIXED_LIT_CODE[s], FIXED_LIT_LEN[s]), FIXED_LIT_LEN[s]);
      } else {
        const l = tokLen[t];
        const ls = LEN_SYM[l];
        w.write(reverseBits(FIXED_LIT_CODE[ls], FIXED_LIT_LEN[ls]), FIXED_LIT_LEN[ls]);
        if (LEN_SYM_EXTRA[l] > 0) w.write(l - LEN_BASE[ls - 257], LEN_SYM_EXTRA[l]);
        const ds = DIST_SYM[tokDist[t]];
        w.write(reverseBits(FIXED_DIST_CODE[ds], 5), 5);
        if (DIST_SYM_EXTRA[tokDist[t]] > 0) w.write(tokDist[t] - DIST_BASE[ds], DIST_SYM_EXTRA[tokDist[t]]);
      }
    }
    w.write(reverseBits(FIXED_LIT_CODE[256], FIXED_LIT_LEN[256]), FIXED_LIT_LEN[256]);
  }
}


// ---------------------------------------------------------------------------
// Driver: cache matches, shortest-path parse (twice), block split, emit.
// ---------------------------------------------------------------------------

// Target input bytes per block (before the merge pass).
const BLOCK_TARGET = 16384;

// A single fixed-Huffman block of literals (used for tiny inputs).
function deflateFixedLiterals(data) {
  const w = new BitWriter(data.length + 16);
  w.write(1, 1); // BFINAL
  w.write(1, 2); // BTYPE = 01 fixed
  for (let i = 0; i < data.length; i++) {
    const s = data[i];
    w.write(reverseBits(FIXED_LIT_CODE[s], FIXED_LIT_LEN[s]), FIXED_LIT_LEN[s]);
  }
  w.write(reverseBits(FIXED_LIT_CODE[256], FIXED_LIT_LEN[256]), FIXED_LIT_LEN[256]);
  w.align();
  return w.bytes();
}

/** Compress data with optimal parsing + dynamic Huffman; returns a zlib stream. */
export function deflateOptimal(data) {
  const n = data.length;
  if (n < 8) return emitTokens(data, null);
  const cache = buildMatchCache(data);
  const tokens = parseTokens(data, cache);
  return emitTokens(data, tokens, cache);
}

// Greedy (lazy) parse only, same Huffman/block machinery: for diagnosis
// and as a fallback. Exported for testing.
export function deflateGreedy(data) {
  const tokens = parseGreedy(data);
  return emitTokens(data, tokens);
}

// Shared: hash-chain match cache for data: one chain walk per position.
function buildMatchCache(data) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const cacheLen = new Int16Array(n);
  const cacheDist = new Int32Array(n);
  // Second option per position: the closest match (smallest distance with
  // length >= 3). A short match close by can beat a long match far away
  // once the distance code's bits are counted.
  const cacheLen2 = new Int16Array(n);
  const cacheDist2 = new Int32Array(n);
  // Fourth option per position: the longest match at distance <= 256.
  const cacheLen4 = new Int16Array(n);
  const cacheDist4 = new Int32Array(n);
  // Third option per position: the longest match at distance <= 4096.
  // A medium-length match close by can beat both the longest (far, pricey
  // distance code) and the closest (short) match once bits are counted.
  const cacheLen3 = new Int16Array(n);
  const cacheDist3 = new Int32Array(n);
  for (let i = 0; i + 2 < n; i++) {
    const h = hash3(data, i);
    prev[i] = head[h];
    head[h] = i;
    const maxLen = Math.min(MAX_MATCH, n - i);
    let bestLen = 0;
    let bestDist = 0;
    let closeDist = 0;
    let closeLen = 0;
    let cheapLen = 0;
    let cheapDist = 0;
    let nearLen = 0;
    let nearDist = 0;
    let cand = prev[i];
    let steps = 0;
    const limit = i - WINDOW;
    // Two-tier walk: a first tier of CHAIN_LIMIT candidates, then a deeper
    // tier only while no decent match has been found yet. Positions with a
    // good match nearby stop early (fast); positions where every recent
    // occurrence is short get the deep search (quality). This keeps the
    // walk cheap on easy data without starving hard positions.
    let tierLimit = CHAIN_LIMIT;
    while (cand > limit && cand >= 0 && steps < tierLimit) {
      steps++;
      const dist = i - cand;
      let len = -1;
      if (bestLen === 0 || data[cand + bestLen] === data[i + bestLen]) {
        len = matchLength(data, i, cand, maxLen);
        if (len >= MIN_MATCH && closeDist === 0) {
          closeDist = dist;
          closeLen = len;
        }
        if (len > bestLen) {
          bestLen = len;
          bestDist = dist;
          if (len >= maxLen) break;
        }
      }
      if (dist <= 4096) {
        if (len < 0) {
          if (cheapLen === 0 || data[cand + cheapLen] === data[i + cheapLen]) {
            len = matchLength(data, i, cand, maxLen);
          }
        }
        if (len >= MIN_MATCH && len > cheapLen) {
          cheapLen = len;
          cheapDist = dist;
        }
      }
      if (dist <= 256) {
        if (len < 0) {
          if (nearLen === 0 || data[cand + nearLen] === data[i + nearLen]) {
            len = matchLength(data, i, cand, maxLen);
          }
        }
        if (len >= MIN_MATCH && len > nearLen) {
          nearLen = len;
          nearDist = dist;
        }
      }
      if (steps === CHAIN_LIMIT && bestLen < 16) tierLimit = CHAIN_DEEP;
      // A match this long this close is never beaten by a later candidate
      // in bits per byte: the closest/cheap/near options already coincide
      // with it, so the rest of the chain cannot improve the token choice.
      if (bestLen >= 64 && bestDist <= 256) break;
      cand = prev[cand];
    }
    if (bestLen >= MIN_MATCH) {
      cacheLen[i] = bestLen;
      cacheDist[i] = bestDist;
    }
    if (closeLen >= MIN_MATCH && closeDist !== bestDist) {
      cacheLen2[i] = closeLen;
      cacheDist2[i] = closeDist;
    }
    if (cheapLen >= MIN_MATCH && cheapDist !== bestDist && cheapDist !== closeDist) {
      cacheLen3[i] = cheapLen;
      cacheDist3[i] = cheapDist;
    }
    if (nearLen >= MIN_MATCH && nearDist !== bestDist && nearDist !== closeDist && nearDist !== cheapDist) {
      cacheLen4[i] = nearLen;
      cacheDist4[i] = nearDist;
    }
  }
  return { cacheLen, cacheDist, cacheLen2, cacheDist2, cacheLen3, cacheDist3, cacheLen4, cacheDist4 };
}

// Lazy greedy parse over the cached matches. Returns token arrays.
function greedyTokens(data, cacheLen, cacheDist) {
  const n = data.length;
  const tokLit = new Int32Array(n + 1);
  const tokLen = new Int32Array(n + 1);
  const tokDist = new Int32Array(n + 1);
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  let ntok = 0;
  let i = 0;
  while (i < n) {
    const ml = cacheLen[i];
    if (ml >= MIN_MATCH) {
      const ml1 = i + 1 < n ? cacheLen[i + 1] : 0;
      if (ml1 > ml) {
        tokLit[ntok] = data[i];
        tokLen[ntok] = 0;
        litFreq[data[i]]++;
        ntok++;
        i++;
        continue;
      }
      tokLit[ntok] = -1;
      tokLen[ntok] = ml;
      tokDist[ntok] = cacheDist[i];
      litFreq[LEN_SYM[ml]]++;
      distFreq[DIST_SYM[cacheDist[i]]]++;
      ntok++;
      i += ml;
    } else {
      tokLit[ntok] = data[i];
      tokLen[ntok] = 0;
      litFreq[data[i]]++;
      ntok++;
      i++;
    }
  }
  litFreq[256]++;
  return { tokLit, tokLen, tokDist, ntok, litFreq, distFreq };
}

function parseGreedy(data) {
  const { cacheLen, cacheDist } = buildMatchCache(data);
  return greedyTokens(data, cacheLen, cacheDist);
}

function parseTokens(data, cache) {
  const n = data.length;
  if (n < 8) return null; // handled by the fixed-literal path in emitTokens
  const { cacheLen, cacheDist, cacheLen2, cacheDist2, cacheLen3, cacheDist3, cacheLen4, cacheDist4 } = cache;
  // Cost model from a lazy greedy parse over the cached matches (cheap:
  // no chain walking), then two shortest-path passes: the second rebuilds
  // the code lengths from the first pass's tokens, so the costs match the
  // token stream they price. (A third pass gains almost nothing.)
  const g = greedyTokens(data, cacheLen, cacheDist);
  const litCost = new Float64Array(288);
  const lenCost = new Float64Array(288);
  const distCost = new Float64Array(30);
  let freq = g;
  for (let pass = 0; pass < 2; pass++) {
    const litLen = buildLengths(freq.litFreq, 15);
    const distLen = buildLengths(freq.distFreq, 15);
    for (let s = 0; s < 288; s++) { litCost[s] = litLen[s]; lenCost[s] = litLen[s]; }
    for (let s = 0; s < 30; s++) distCost[s] = distLen[s];
    freq = shortestPath(data, n, cacheLen, cacheDist, litCost, lenCost, distCost, cacheLen2, cacheDist2, cacheLen3, cacheDist3, cacheLen4, cacheDist4);
  }
  return freq;
}

// Symbol frequencies of the token range [a, b).
function rangeFreqs(tokLit, tokLen, tokDist, a, b) {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  for (let t = a; t < b; t++) {
    if (tokLen[t] === 0) litFreq[tokLit[t]]++;
    else {
      litFreq[LEN_SYM[tokLen[t]]]++;
      distFreq[DIST_SYM[tokDist[t]]]++;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

// Re-parse every block once with Huffman tables built from that block's own
// tokens, keeping the re-parse only when its exact block cost (dynamic or
// fixed) beats the block's current cost.
// The global parse prices every block with the same tables, but a
// screenshot's statistics change from region to region, so a block's own
// tables price its tokens more accurately. Returns new token arrays.
function reparseBlocks(data, cache, tokens, blocks, tokPos) {
  const n = data.length;
  const { tokLit, tokLen, tokDist } = tokens;
  const { cacheLen, cacheDist, cacheLen2, cacheDist2, cacheLen3, cacheDist3, cacheLen4, cacheDist4 } = cache;
  const outLit = [];
  const outLen = [];
  const outDist = [];
  const litCost = new Float64Array(288);
  const lenCost = new Float64Array(288);
  const distCost = new Float64Array(30);
  for (const blk of blocks) {
    const a = blk.a;
    const c = blk.c;
    const start = tokPos[a];
    const end = tokPos[c];
    let keep = null;
    if (c - a >= 8 && end - start >= 512) {
      const curBits = blk.useDyn ? blk.dyn.bits : blk.fix;
      let freq = rangeFreqs(tokLit, tokLen, tokDist, a, c);
      let bestBits = curBits;
      for (let it = 0; it < 1; it++) {
        const litLen = buildLengths(freq.litFreq, 15);
        const distLen = buildLengths(freq.distFreq, 15);
        for (let s = 0; s < 288; s++) { litCost[s] = litLen[s]; lenCost[s] = litLen[s]; }
        for (let s = 0; s < 30; s++) distCost[s] = distLen[s];
        const p = shortestPath(data, n, cacheLen, cacheDist, litCost, lenCost, distCost, cacheLen2, cacheDist2, cacheLen3, cacheDist3, cacheLen4, cacheDist4, start, end);
        const dyn = dynamicBlockInfo(p.tokLit, p.tokLen, p.tokDist, 0, p.ntok);
        const fix = fixedBlockBits(p.tokLit, p.tokLen, p.tokDist, 0, p.ntok);
        const bits = Math.min(dyn.bits, fix);
        if (bits < bestBits) {
          bestBits = bits;
          keep = p;
        }
        freq = p;
      }
    }
    if (keep !== null) {
      for (let t = 0; t < keep.ntok; t++) {
        outLit.push(keep.tokLit[t]);
        outLen.push(keep.tokLen[t]);
        outDist.push(keep.tokDist[t]);
      }
    } else {
      for (let t = a; t < c; t++) {
        outLit.push(tokLit[t]);
        outLen.push(tokLen[t]);
        outDist.push(tokDist[t]);
      }
    }
  }
  return {
    tokLit: Int32Array.from(outLit),
    tokLen: Int32Array.from(outLen),
    tokDist: Int32Array.from(outDist),
    ntok: outLit.length,
  };
}

// Block planning for a token stream: split into ~16 KiB blocks, greedy
// merge, then split refinement at eighths. Returns { blocks, tokPos }.
function planBlocks(tokLit, tokLen, tokDist, ntok) {
  // Input offset of each token.
  const tokPos = new Int32Array(ntok + 1);
  for (let t = 0; t < ntok; t++) {
    tokPos[t + 1] = tokPos[t] + (tokLen[t] === 0 ? 1 : tokLen[t]);
  }

  // Block boundaries by input bytes.
  const bounds = [0];
  {
    let start = 0;
    let startPos = 0;
    for (let t = 0; t < ntok; t++) {
      if (tokPos[t + 1] - startPos >= BLOCK_TARGET && t > start) {
        bounds.push(t);
        start = t;
        startPos = tokPos[t];
      }
    }
    bounds.push(ntok);
  }

  // Per-block choice: dynamic or fixed, by exact bit cost.
  const blocks = [];
  for (let b = 0; b + 1 < bounds.length; b++) {
    const a = bounds[b];
    const c = bounds[b + 1];
    const dyn = dynamicBlockInfo(tokLit, tokLen, tokDist, a, c);
    const fix = fixedBlockBits(tokLit, tokLen, tokDist, a, c);
    blocks.push({ a, c, dyn, fix, useDyn: dyn.bits <= fix });
  }
  // Greedy merge pass: merge neighbouring blocks when the merged block
  // (dynamic or fixed, whichever is cheaper) costs fewer bits.
  for (let b = 0; b + 1 < blocks.length; b++) {
    const x = blocks[b];
    const y = blocks[b + 1];
    const dyn = dynamicBlockInfo(tokLit, tokLen, tokDist, x.a, y.c);
    const fix = fixedBlockBits(tokLit, tokLen, tokDist, x.a, y.c);
    const mergedBits = Math.min(dyn.bits, fix);
    const separateBits = (x.useDyn ? x.dyn.bits : x.fix) + (y.useDyn ? y.dyn.bits : y.fix);
    if (mergedBits < separateBits) {
      blocks[b] = { a: x.a, c: y.c, dyn, fix, useDyn: dyn.bits <= fix };
      blocks.splice(b + 1, 1);
      b--;
    }
  }
  // Split refinement: the merge pass only ever rejoins the fixed 16 KiB
  // boundaries, but the statistics of a screenshot change where the picture
  // does, not on a grid. For each block, try splitting it at eighths of its
  // input span and keep the best split when it costs fewer bits than the
  // block as a whole. Two passes, so a left half produced by a split gets
  // its own chance to split again.
  for (let pass = 0; pass < 2; pass++)
  for (let b = 0; b < blocks.length; b++) {
    const blk = blocks[b];
    const curBits = blk.useDyn ? blk.dyn.bits : blk.fix;
    if (blk.c - blk.a < 8) continue;
    const span = tokPos[blk.c] - tokPos[blk.a];
    if (span < 4096) continue;
    let bestSplit = null;
    for (const frac of [0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875]) {
      const target = tokPos[blk.a] + span * frac;
      // Nearest token boundary to the target input position.
      let lo = blk.a;
      let hi = blk.c;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (tokPos[mid] < target) lo = mid + 1;
        else hi = mid;
      }
      const cut = lo;
      if (cut <= blk.a || cut >= blk.c) continue;
      const d1 = dynamicBlockInfo(tokLit, tokLen, tokDist, blk.a, cut);
      const f1 = fixedBlockBits(tokLit, tokLen, tokDist, blk.a, cut);
      const d2 = dynamicBlockInfo(tokLit, tokLen, tokDist, cut, blk.c);
      const f2 = fixedBlockBits(tokLit, tokLen, tokDist, cut, blk.c);
      const bits = Math.min(d1.bits, f1) + Math.min(d2.bits, f2);
      if (bits < curBits && (bestSplit === null || bits < bestSplit.bits)) {
        bestSplit = {
          bits,
          left: { a: blk.a, c: cut, dyn: d1, fix: f1, useDyn: d1.bits <= f1 },
          right: { a: cut, c: blk.c, dyn: d2, fix: f2, useDyn: d2.bits <= f2 },
        };
      }
    }
    if (bestSplit !== null) {
      blocks.splice(b, 1, bestSplit.left, bestSplit.right);
    }
  }
  return { blocks, tokPos };
}

// Emit a token stream as a zlib stream (block split + merge + Huffman).
function emitTokens(data, tokens, cache = null) {
  const n = data.length;
  if (tokens === null) {
    const raw = deflateFixedLiterals(data);
    return wrapZlib(raw, data);
  }
  let { tokLit, tokLen, tokDist, ntok } = tokens;

  let planned = planBlocks(tokLit, tokLen, tokDist, ntok);
  let blocks = planned.blocks;
  let tokPos = planned.tokPos;
  // Per-block re-parse with the block's own Huffman tables (only when the
  // match cache is available, i.e. the optimal path), then re-plan the
  // blocks over the new token stream.
  if (cache !== null) {
    const tokens2 = reparseBlocks(data, cache, tokens, blocks, tokPos);
    planned = planBlocks(tokens2.tokLit, tokens2.tokLen, tokens2.tokDist, tokens2.ntok);
    blocks = planned.blocks;
    tokPos = planned.tokPos;
    tokLit = tokens2.tokLit;
    tokLen = tokens2.tokLen;
    tokDist = tokens2.tokDist;
    ntok = tokens2.ntok;
  }

  // Emit.
  const w = new BitWriter(n + 1024);
  for (let b = 0; b < blocks.length; b++) {
    const blk = blocks[b];
    emitBlock(w, tokLit, tokLen, tokDist, blk.a, blk.c, blk.dyn, blk.useDyn, b === blocks.length - 1);
  }
  w.align();
  return wrapZlib(w.bytes(), data);
}

// Wrap raw deflate bytes as a zlib stream.
function wrapZlib(raw, data) {
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(raw, 2);
  const a = adler32(data);
  out[out.length - 4] = (a >>> 24) & 0xff;
  out[out.length - 3] = (a >>> 16) & 0xff;
  out[out.length - 2] = (a >>> 8) & 0xff;
  out[out.length - 1] = a & 0xff;
  return out;
}
