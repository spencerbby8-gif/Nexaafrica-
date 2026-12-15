// Bounded, resumable byte-level scanners for feed payloads.
//
// WHY BYTE-LEVEL
// The largest feeds (Greenhouse cloudflare: 9.9 MB; WWR sales-and-marketing:
// 6.1 MB) cannot be JSON.parsed in one Workflows step on the Workers Free plan
// (measured: JSON.parse of the 9.9 MB payload alone ≈ 39 ms CPU vs the 10 ms
// per-step CPU limit). Instead the raw payload is stored once in R2 and every
// slice step reads a bounded byte range and walks item boundaries in place.
//
// Semantics preservation
// - JSON: items are complete top-level objects of the target array. A tiny
//   string-aware state machine finds matching `}` spans; JSON.parse is then
//   run on the exact item bytes — identical to parsing the whole payload and
//   indexing data.jobs[i] (or data[i] for top-level arrays).
// - RSS: items are the text between `<item>` and the first following
//   `</item>`, case-insensitive — identical to the app's
//   /<item>([\s\S]*?)<\/item>/gi capture group.
//
// The scanners are pure (Uint8Array in → absolute byte spans out) and are
// exercised by test/unit/ingest-scanner.test.ts against the real fixtures and
// adversarial payloads.

export interface ItemSpan {
  /** Absolute byte offset of the item's first byte (JSON `{` or RSS content). */
  start: number;
  /** Absolute byte offset one past the item's last byte. */
  end: number;
}

export interface ScanBudget {
  /** Maximum payload bytes this call may walk. */
  maxScanBytes: number;
  /** Total payload size in bytes (for end-of-payload detection). */
  totalBytes: number;
}

export interface JsonScanResult {
  /** Complete items found in this call, in payload order. */
  items: ItemSpan[];
  /** Absolute offset to resume scanning from (start of the next unreturned item). */
  next: number;
  /** True once the closing `]` of the array (or the payload end) was reached. */
  done: boolean;
  /** Payload bytes walked by this call (counts against the scan budget). */
  scannedBytes: number;
  error?: string;
}

export interface RssScanResult {
  /** Complete items: spans cover the content between `<item>` and `</item>`. */
  items: ItemSpan[];
  /** Absolute offset (at an item boundary) to resume scanning from. */
  next: number;
  done: boolean;
  scannedBytes: number;
  error?: string;
}

const B_QUOTE = 0x22;
const B_BACKSLASH = 0x5c;
const B_LBRACE = 0x7b;
const B_RBRACE = 0x7d;
const B_LBRACKET = 0x5b;
const B_RBRACKET = 0x5d;
const B_COMMA = 0x2c;
const B_COLON = 0x3a;
const B_LT = 0x3c;
const B_GT = 0x3e;
const B_SLASH = 0x2f;

function isWs(c: number): boolean {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
}

function lower(c: number): number {
  return c >= 0x41 && c <= 0x5a ? c | 0x20 : c;
}

/** Case-insensitive match of "<item>" starting at i. */
function isItemOpen(b: Uint8Array, i: number): boolean {
  return (
    i + 6 <= b.length &&
    b[i] === B_LT &&
    lower(b[i + 1]) === 0x69 && // i
    lower(b[i + 2]) === 0x74 && // t
    lower(b[i + 3]) === 0x65 && // e
    lower(b[i + 4]) === 0x6d && // m
    b[i + 5] === B_GT
  );
}

/** Case-insensitive match of "</item>" starting at i. */
function isItemClose(b: Uint8Array, i: number): boolean {
  return (
    i + 7 <= b.length &&
    b[i] === B_LT &&
    b[i + 1] === B_SLASH &&
    lower(b[i + 2]) === 0x69 &&
    lower(b[i + 3]) === 0x74 &&
    lower(b[i + 4]) === 0x65 &&
    lower(b[i + 5]) === 0x6d &&
    b[i + 6] === B_GT
  );
}

export type LocateResult =
  | { ok: true; contentStart: number; topLevelArray: boolean }
  | { ok: false; error: string };

/**
 * Locate the start of the `jobs` array inside a JSON object payload
 * ({"jobs":[...]}), or detect a top-level array ([{...},{...}]).
 * Only the prefix is scanned; every captured feed keeps its `"jobs"` key
 * within the first ~2 KB. Returns the absolute offset just after `[`.
 */
export function locateJsonArrayStart(head: Uint8Array): LocateResult {
  let i = 0;
  while (i < head.length && isWs(head[i])) i++;
  if (i >= head.length) return { ok: false, error: "empty payload" };
  if (head[i] === B_LBRACKET) return { ok: true, contentStart: i + 1, topLevelArray: true };
  if (head[i] !== B_LBRACE) return { ok: false, error: "payload is not a JSON object or array" };

  // Walk top-level object members: "key" : value , ...
  i++;
  while (i < head.length) {
    while (i < head.length && (isWs(head[i]) || head[i] === B_COMMA)) i++;
    if (i >= head.length) break;
    if (head[i] === B_RBRACE) return { ok: false, error: "\"jobs\" array not found before end of object" };
    if (head[i] !== B_QUOTE) return { ok: false, error: `expected object key at byte ${i}` };
    // Read the key string.
    const keyStart = i + 1;
    i++;
    let esc = false;
    let keyEnd = -1;
    while (i < head.length) {
      const c = head[i];
      if (esc) esc = false;
      else if (c === B_BACKSLASH) esc = true;
      else if (c === B_QUOTE) {
        keyEnd = i;
        i++;
        break;
      }
      i++;
    }
    if (keyEnd < 0) break;
    const isJobsKey = keyEnd - keyStart === 4 && head[keyStart] === 0x6a && head[keyStart + 1] === 0x6f && head[keyStart + 2] === 0x62 && head[keyStart + 3] === 0x73;
    while (i < head.length && isWs(head[i])) i++;
    if (i >= head.length) break;
    if (head[i] !== B_COLON) return { ok: false, error: `expected ':' after key at byte ${i}` };
    i++;
    while (i < head.length && isWs(head[i])) i++;
    if (i >= head.length) break;
    if (isJobsKey) {
      if (head[i] === B_LBRACKET) return { ok: true, contentStart: i + 1, topLevelArray: false };
      return { ok: false, error: "\"jobs\" key does not hold an array" };
    }
    // Skip this member's value (string, object, array, number, literal).
    const skipped = skipJsonValueInWindow(head, i);
    if (skipped < 0) {
      return { ok: false, error: "\"jobs\" key not found within the scanned prefix" };
    }
    i = skipped;
  }
  return { ok: false, error: "\"jobs\" key not found within the scanned prefix" };
}

/** Skip one JSON value starting at i inside a single window. Returns end index, or -1 if incomplete. */
function skipJsonValueInWindow(b: Uint8Array, i: number): number {
  if (i >= b.length) return -1;
  const c = b[i];
  if (c === B_QUOTE) {
    let esc = false;
    i++;
    while (i < b.length) {
      const x = b[i];
      if (esc) esc = false;
      else if (x === B_BACKSLASH) esc = true;
      else if (x === B_QUOTE) return i + 1;
      i++;
    }
    return -1;
  }
  if (c === B_LBRACE || c === B_LBRACKET) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    while (i < b.length) {
      const x = b[i];
      if (inStr) {
        if (esc) esc = false;
        else if (x === B_BACKSLASH) esc = true;
        else if (x === B_QUOTE) inStr = false;
      } else if (x === B_QUOTE) inStr = true;
      else if (x === B_LBRACE || x === B_LBRACKET) depth++;
      else if (x === B_RBRACE || x === B_RBRACKET) {
        depth--;
        if (depth === 0) return i + 1;
      }
      i++;
    }
    return -1;
  }
  // number / true / false / null
  while (i < b.length && b[i] !== B_COMMA && b[i] !== B_RBRACE && b[i] !== B_RBRACKET && !isWs(b[i])) i++;
  return i;
}

/**
 * Scan up to `maxScanBytes` of a JSON array body starting at absolute offset
 * `from`, returning the complete top-level object spans found. The returned
 * `next` is always the absolute start of the first item not returned (or the
 * position after the last item) so slices can resume without gaps or repeats.
 */
export function scanJsonItems(
  window: Uint8Array,
  base: number,
  from: number,
  budget: ScanBudget,
): JsonScanResult {
  const items: ItemSpan[] = [];
  let i = from - base;
  if (i < 0) i = 0;
  const budgetEnd = Math.min(window.length, i + Math.max(0, budget.maxScanBytes));
  let scanned = 0;

  while (true) {
    // Skip whitespace and commas between values.
    while (i < budgetEnd && (isWs(window[i]) || window[i] === B_COMMA)) {
      i++;
      scanned++;
    }
    if (i >= budgetEnd) {
      const atPayloadEnd = base + i >= budget.totalBytes - 1;
      return {
        items,
        next: base + i,
        done: atPayloadEnd && i >= window.length,
        scannedBytes: scanned,
      };
    }
    const c = window[i];
    if (c === B_RBRACKET) {
      return { items, next: base + i + 1, done: true, scannedBytes: scanned + 1 };
    }
    if (c !== B_LBRACE) {
      return {
        items,
        next: base + i,
        done: false,
        scannedBytes: scanned,
        error: `unexpected byte 0x${c.toString(16)} at offset ${base + i}`,
      };
    }
    // Scan one object with string awareness.
    const start = i;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let complete = false;
    while (i < budgetEnd) {
      const b = window[i];
      if (inStr) {
        if (esc) esc = false;
        else if (b === B_BACKSLASH) esc = true;
        else if (b === B_QUOTE) inStr = false;
      } else if (b === B_QUOTE) inStr = true;
      else if (b === B_LBRACE || b === B_LBRACKET) depth++;
      else if (b === B_RBRACE || b === B_RBRACKET) {
        depth--;
        if (depth === 0) {
          i++;
          complete = true;
          break;
        }
        if (depth < 0) {
          return {
            items,
            next: base + start,
            done: false,
            scannedBytes: scanned,
            error: `unbalanced JSON at offset ${base + i}`,
          };
        }
      }
      i++;
    }
    scanned += i - start;
    if (!complete) {
      // The item did not complete within this window / scan budget. Resume at
      // its first byte next time.
      return { items, next: base + start, done: false, scannedBytes: scanned };
    }
    items.push({ start: base + start, end: base + i });
  }
}

/**
 * Scan up to `maxScanBytes` of an RSS payload from absolute offset `from`,
 * returning `<item>…</item>` content spans. `next` is always an item boundary
 * (the `<` of the next `<item>`, or the payload end).
 */
export function scanRssItems(
  window: Uint8Array,
  base: number,
  from: number,
  budget: ScanBudget,
): RssScanResult {
  const items: ItemSpan[] = [];
  let i = from - base;
  if (i < 0) i = 0;
  const budgetEnd = Math.min(window.length, i + Math.max(0, budget.maxScanBytes));
  let scanned = 0;

  while (true) {
    // Search for the next "<item>" opener within budget.
    let open = -1;
    let pos = i;
    while (pos + 6 <= budgetEnd) {
      if (isItemOpen(window, pos)) {
        open = pos;
        break;
      }
      pos++;
    }
    if (open < 0) {
      // No opener within budget. Resume with a 5-byte overlap so a marker
      // straddling the window edge is still found on the next call.
      const consumed = budgetEnd - i;
      scanned += consumed;
      const windowExhausted = budgetEnd >= window.length;
      const payloadEnded = base + budgetEnd >= budget.totalBytes;
      if (windowExhausted && payloadEnded) {
        return { items, next: budget.totalBytes, done: true, scannedBytes: scanned };
      }
      const nextRel = Math.max(i, budgetEnd - 5);
      return { items, next: base + nextRel, done: false, scannedBytes: scanned };
    }
    scanned += open - i;
    const contentStart = open + 6;
    // Search for the first closing "</item>" after the opener.
    let close = -1;
    let q = contentStart;
    while (q + 7 <= budgetEnd) {
      if (isItemClose(window, q)) {
        close = q;
        break;
      }
      q++;
    }
    if (close < 0) {
      // Either the item is cut off by the window (resume at its opener) or the
      // payload genuinely ends without a closing tag (the reference regex
      // would not match it either → done).
      const windowExhausted = budgetEnd >= window.length;
      const payloadEnded = base + budgetEnd >= budget.totalBytes;
      if (windowExhausted && payloadEnded) {
        return { items, next: budget.totalBytes, done: true, scannedBytes: scanned };
      }
      return { items, next: base + open, done: false, scannedBytes: scanned };
    }
    scanned += close - contentStart;
    items.push({ start: base + contentStart, end: base + close });
    i = close + 7;
  }
}

const UTF8 = new TextDecoder("utf-8");

/** Decode a UTF-8 byte range (item boundaries are ASCII-aligned by construction). */
export function decodeUtf8(bytes: Uint8Array): string {
  return UTF8.decode(bytes);
}
