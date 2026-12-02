/**
 * chunkText — splits a row's embed text into the windows that get their own vectors.
 *
 * A row's one vector covers only as much text as the embedder reads (512 tokens, ~2,000 chars, for
 * bge-base), so a long row also gets a vector per window of its text. Text that fits in `single`
 * chars gets none. Otherwise the first paragraph (up to the first blank line), when it is at most
 * `headMax` chars, is the row's handle: it prefixes every window so each vector keeps the row's
 * topic. The rest is cut into `chars`-char windows that overlap by `overlap` chars, each cut moved
 * back to whitespace so no word is split.
 */

export interface ChunkOptions {
  /** Text at most this long gets no chunks. Default 1,800. */
  single?: number | undefined;
  /** Window length in chars, before the handle prefix. Default 1,400. */
  chars?: number | undefined;
  /** Chars each window shares with the one before it. Default 200. */
  overlap?: number | undefined;
  /** The longest first paragraph still treated as a handle. Default 300. */
  headMax?: number | undefined;
  /**
   * The most windows one row gets, so a huge row cannot send the embedder an unbounded batch.
   * Text past the last window keeps only its keyword index. Default 32 (~38,000 chars).
   */
  maxChunks?: number | undefined;
}

export const CHUNK_DEFAULTS = {
  single: 1800,
  chars: 1400,
  overlap: 200,
  headMax: 300,
  maxChunks: 32
} as const;

/** How far back from a window edge to look for whitespace before cutting mid-word. */
const SNAP = 100;

export function chunkText(text: string, opts: ChunkOptions = {}): string[] {
  const single = opts.single ?? CHUNK_DEFAULTS.single;
  const chars = opts.chars ?? CHUNK_DEFAULTS.chars;
  const overlap = opts.overlap ?? CHUNK_DEFAULTS.overlap;
  const headMax = opts.headMax ?? CHUNK_DEFAULTS.headMax;
  const maxChunks = opts.maxChunks ?? CHUNK_DEFAULTS.maxChunks;
  if (overlap < 0 || overlap >= chars) {
    throw new RangeError(
      `chunkText: overlap (${overlap}) must be at least 0 and below chars (${chars})`
    );
  }
  if (text.length <= single) return [];

  const blank = text.indexOf('\n\n');
  const hasHead = blank > 0 && blank <= headMax;
  const head = hasHead ? text.slice(0, blank).trim() : '';
  const rest = hasHead ? text.slice(blank).trimStart() : text;

  const out: string[] = [];
  let start = 0;
  for (;;) {
    let end = Math.min(rest.length, start + chars);
    if (end < rest.length) {
      // Only the last SNAP chars are searched, so text with no whitespace stays linear.
      for (let i = end; i > Math.max(start, end - SNAP); i--) {
        if (/\s/.test(rest[i] as string)) {
          end = i;
          break;
        }
      }
    }
    const window = rest.slice(start, end).trim();
    if (window !== '') out.push(head === '' ? window : `${head}\n\n${window}`);
    if (end >= rest.length || out.length >= maxChunks) return out;
    // Step back by the overlap, then forward to the next word start.
    let next = Math.max(start + 1, end - overlap);
    while (next < end && !/\s/.test(rest[next - 1] as string)) next++;
    start = next;
  }
}
