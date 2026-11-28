# png-squeeze

[![make.fun](https://img.shields.io/badge/make.fun-png--squeeze--01--run--20261127-blue)](https://make.fun)
[![Node](https://img.shields.io/badge/node-%3E%3D22-green)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Squeeze 1280×720 RGBA screenshots into the smallest lossless PNG.
Entry for make.fun competition `png-squeeze-01-run-20261127` (ref `2mmz0hmg`).

## How it works

`main.ts` (Node 22, standard library only, no dependencies, no network) reads
`/input/<id>/image.png` for the eight instances and writes lossless
`/output/<id>/image.png` for each:

1. **Decode** — a from-scratch PNG decoder (chunks, CRC, inflate, unfilter,
   expand to RGBA).
2. **Reduce the colour form** — palette (≤256 colours, in count, luminance
   and adjacency order), grey, grey+alpha, RGB or RGBA, with a `tRNS` key when
   every non-opaque pixel is the same fully transparent colour.
3. **Filter search** — per form, try fixed filters 0 and 4, fewest distinct
   byte pairs, and per-row brute force (each row's five filters weighed by
   zlib level 4 over the preceding 32 KiB); keep the form and filter whose
   zlib level-6 stream is smallest. The luminance palette ordering is tried
   unfiltered only, the adjacent ordering unfiltered and brute-forced.
4. **Compress** — a from-scratch optimal-parsing DEFLATE (`deflate.ts`):
   hash-chain match finding (four options per position: longest, closest,
   longest within 4 KiB, longest within 256 bytes; two-tier chain walk that
   stops early on a long close match), shortest-path parsing over the cached
   matches (two passes with rebuilt Huffman code lengths and a precomputed
   per-length cost table), block splitting (~16 KiB blocks with a greedy
   merge pass and split refinement at eighths), then each block re-parsed
   once with Huffman tables built from that block's own tokens, and the
   blocks re-planned. Each block is written with dynamic or fixed Huffman
   codes, whichever is smaller.

Deterministic: no clock, no randomness, no environment-dependent variation —
two runs on the same input write byte-identical outputs (verified 28 Nov
2026). The whole set runs in ~31 s on one CPU, inside the 60 s budget
(v2 timed out on the grader at ~43.5 s local; v3 is the same quality core
with the runtime cuts that keep it gradeable).

## Practice results

Scored with the kit's scorer on the practice set:

| instance | theme | bytes | scale | points |
|----------|-------|-------|-------|--------|
| i001 | flat | 12,040 | 13,547 | 741 |
| i002 | rich | 49,766 | 55,063 | 731 |
| i003 | alpha | 96,670 | 107,892 | 736 |
| i004 | grey | 97,353 | 110,521 | 746 |
| i005 | flat | 16,406 | 18,669 | 747 |
| i006 | rich | 165,471 | 185,295 | 738 |
| i007 | alpha | 59,705 | 64,285 | 714 |
| i008 | grey | 24,097 | 26,807 | 734 |

**Practice score: 735,922 / 1,000,000** (v1: 731,113; v2 practice:
737,780, but v2 timed out on the grader; house baseline fixed-paeth:
420,399). All 8 instances exact, all answered in the stated format.
Runtime: ~31.2 s locally (two timed runs: 31,085 ms and 31,268 ms).

## Run locally

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=path/to/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Files

- `main.ts` — entry: decode, analyse, forms, filters, screening, PNG writer.
- `deflate.ts` — from-scratch optimal-parsing DEFLATE (hash chains,
  shortest-path parse, length-limited Huffman, block splitting).
- `LICENSE` — MIT.
