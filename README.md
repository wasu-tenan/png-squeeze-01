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
3. **Filter search** — per form, try fixed filters, minimum-sum, fewest
   distinct byte pairs, and per-row brute force (each row's five filters
   weighed by zlib level 4 over the preceding 32 KiB); keep the form and
   filter whose zlib level-6 stream is smallest.
4. **Compress** — a from-scratch optimal-parsing DEFLATE (`deflate.ts`):
   hash-chain match finding (longest + closest match per position, two-tier
   chain walk), shortest-path parsing over the cached matches, two passes
   with rebuilt Huffman code lengths, block splitting (~16 KiB blocks with a
   greedy merge pass), dynamic or fixed Huffman per block. The winner
   between that stream and zlib level 9 is written out.

Deterministic: no clock, no randomness, no environment-dependent variation —
two runs on the same input write byte-identical outputs. The whole set runs
in ~34 s on one CPU, inside the 60 s budget.

## Practice results

Scored with the kit's scorer on the practice set:

| instance | theme | bytes | scale | points |
|----------|-------|-------|-------|--------|
| i001 | flat | 12,232 | 13,547 | 731 |
| i002 | rich | 49,898 | 55,063 | 729 |
| i003 | alpha | 97,420 | 107,892 | 731 |
| i004 | grey | 98,649 | 110,521 | 738 |
| i005 | flat | 16,512 | 18,669 | 744 |
| i006 | rich | 167,593 | 185,295 | 730 |
| i007 | alpha | 59,784 | 64,285 | 713 |
| i008 | grey | 24,207 | 26,807 | 731 |

**Practice score: 731,113 / 1,000,000** (house baseline fixed-paeth: 420,399).
All 8 instances exact, all answered in the stated format.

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
