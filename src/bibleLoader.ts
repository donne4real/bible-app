/**
 * Bible data loader with LRU caching.
 *
 * Handles two kinds of translations:
 * - **Bundled** (19 translations): loaded from `/bibles/{id}.json` static files.
 *   Full translation data is fetched once, cached in memory (max 2 translations),
 *   and chapters are served from the cached object.
 * - **Remote** (NLT, AMP, NIV): fetched per-chapter from `/api/bible/{id}/{book}/{chapter}`,
 *   which proxies to api.bible via the Cloudflare Worker. Chapters are cached
 *   individually (max 100 entries).
 *
 * Also provides whole-Bible search and text matching utilities.
 *
 * @module bibleLoader
 */

import { Verse } from './types';

/** Abort fetch requests that take longer than this to prevent indefinite hangs. */
const FETCH_TIMEOUT_MS = 15_000;

type ChapterVerses = { verse: number; text: string }[];
type BookData      = { [chapter: string]: ChapterVerses };
type TranslationData = { [bookId: string]: BookData };

// Licensed translations (NLT, AMP, NIV) aren't bundled — they're fetched live, per chapter,
// from a Cloudflare Worker proxy in front of api.bible (see worker/index.ts). This keeps the
// API key server-side and avoids bulk-redistributing copyrighted text.
// Always use absolute URL - works for both web and native (Capacitor) builds
const API_BASE = 'https://bible-app.leyesapps.workers.dev';

const REMOTE_TRANSLATIONS = new Set(['nlt', 'amp', 'niv']);
export function isRemoteTranslation(translationId: string): boolean {
  const lower = translationId.toLowerCase();
  const isRemote = REMOTE_TRANSLATIONS.has(lower);
  // Debug alert to see what's being passed
  if (typeof window !== 'undefined' && (window as any).Capacitor) {
    alert(`[DEBUG] isRemoteTranslation("${translationId}") -> lower="${lower}" -> ${isRemote}`);
  }
  return isRemote;
}

const MAX_CACHED_CHAPTERS = 100;
const remoteChapterCache = new Map<string, ChapterVerses | null>();

async function loadRemoteChapter(
  translationId: string,
  bookId: string,
  chapter: number
): Promise<ChapterVerses | null> {
  const key = `${translationId}:${bookId}:${chapter}`;
  if (remoteChapterCache.has(key)) {
    const data = remoteChapterCache.get(key)!;
    remoteChapterCache.delete(key);
    remoteChapterCache.set(key, data);
    return data;
  }

  // Debug: confirm function is called
  if (typeof window !== 'undefined' && (window as any).Capacitor) {
    alert(`[DEBUG] loadRemoteChapter called: ${translationId}/${bookId}/${chapter}`);
  }

  let data: ChapterVerses;
  try {
    // Worker expects lowercase translation IDs (niv, amp, nlt)
    const url = `${API_BASE}/api/bible/${translationId.toLowerCase()}/${bookId}/${chapter}`;
    
    // Debug: show URL before fetch
    if (typeof window !== 'undefined' && (window as any).Capacitor) {
      alert(`[DEBUG] Fetching: ${url}`);
    }
    
    // Use XMLHttpRequest instead of fetch for better iOS WKWebView compatibility
    const response = await new Promise<{ ok: boolean; status: number; json: () => Promise<any> }>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', url);
      xhr.timeout = FETCH_TIMEOUT_MS;
      xhr.onload = () => {
        resolve({
          ok: xhr.status >= 200 && xhr.status < 300,
          status: xhr.status,
          json: () => Promise.resolve(JSON.parse(xhr.responseText)),
        });
      };
      xhr.onerror = () => reject(new TypeError('Load failed'));
      xhr.ontimeout = () => reject(new TypeError('Timeout'));
      xhr.send();
    });
    
    // Debug: show response status
    if (typeof window !== 'undefined' && (window as any).Capacitor) {
      alert(`[DEBUG] Response status: ${response.status}`);
    }
    
    if (!response.ok) {
      console.warn(`[bibleLoader] Remote chapter fetch failed: ${url} -> ${response.status}`);
      return null; // not cached — allow retry
    }
    data = await response.json();
    
    // Debug: show response data
    if (typeof window !== 'undefined' && (window as any).Capacitor) {
      alert(`[DEBUG] Got ${data?.length || 0} verses`);
    }
  } catch (err) {
    console.error(`[bibleLoader] Remote chapter fetch error: ${translationId}/${bookId}/${chapter}`, err);
    // Show visible alert for debugging
    if (typeof window !== 'undefined' && (window as any).Capacitor) {
      alert(`[DEBUG] Fetch exception: ${err}\nType: ${err?.constructor?.name}`);
    }
    return null; // network error or timeout — allow retry
  }

  remoteChapterCache.set(key, data);
  while (remoteChapterCache.size > MAX_CACHED_CHAPTERS) {
    const oldest = remoteChapterCache.keys().next().value;
    if (oldest !== undefined) remoteChapterCache.delete(oldest);
  }
  return data;
}

// LRU cache capped at MAX_CACHED translations (~4-5 MB each).
// Evicts the least-recently-used entry when the cap is exceeded so low-end
// devices never accumulate the full ~35 MB set in the JS heap at once.
const MAX_CACHED = 2;
const cache     = new Map<string, TranslationData | null>();

function evictIfNeeded() {
  while (cache.size > MAX_CACHED) {
    // Map iteration order is insertion order — first entry is least recently used
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

async function loadTranslation(translationId: string): Promise<TranslationData | null> {
  if (cache.has(translationId)) {
    // Move to end (most recently used) by re-inserting
    const data = cache.get(translationId)!;
    cache.delete(translationId);
    cache.set(translationId, data);
    return data;
  }

  let data: TranslationData;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    const res = await fetch(`/bibles/${translationId}.json`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return null; // non-200 — do not cache, allow retry
    data = await res.json();
  } catch {
    // network error or timeout — do not cache so the next attempt retries the fetch
    return null;
  }

  cache.set(translationId, data);
  evictIfNeeded();
  return data;
}

// ── Diacritic/letter-variant-insensitive matching ──────────────────────────────
// Arabic scripture text (e.g. the Van Dyck translation) is fully diacritized —
// vowel marks (tashkeel) are interspersed between letters, and it uses letter
// variants (e.g. Alef Wasla ٱ) that differ from what a user naturally types.
// A plain substring search against that text effectively never matches, so
// matching is done against a normalized copy while still highlighting/returning
// ranges in the original text.
const ARABIC_DIACRITIC_RANGES: [number, number][] = [[0x064B, 0x065F], [0x06D6, 0x06ED]];
function isArabicDiacritic(ch: string): boolean {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp === 0x0670) return true; // superscript alef
  return ARABIC_DIACRITIC_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi);
}
function normalizeChar(ch: string): string {
  if ('أإآٱ'.includes(ch)) return 'ا';
  if (ch === 'ى') return 'ي';
  return ch.toLowerCase();
}

// Builds a normalized copy of `text` for matching, plus a map from each kept
// character back to its index in the original string.
function normalizeForSearch(text: string): { normalized: string; map: number[] } {
  let normalized = '';
  const map: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (isArabicDiacritic(ch)) continue;
    normalized += normalizeChar(ch);
    map.push(i);
  }
  return { normalized, map };
}

/**
 * Finds `query` inside `text` ignoring diacritics, letter variants, and case.
 * Returns the [start, end) byte range in the ORIGINAL text for highlighting,
 * or null if no match. Works with Arabic diacritics and other Unicode text.
 */
export function findMatchRange(text: string, query: string): [number, number] | null {
  const nq = normalizeForSearch(query).normalized;
  if (!nq) return null;
  const { normalized, map } = normalizeForSearch(text);
  const idx = normalized.indexOf(nq);
  if (idx === -1) return null;
  return [map[idx], map[idx + nq.length - 1] + 1];
}

/**
 * Returns true if `text` contains `query` (diacritic- and case-insensitive).
 */
export function matchesSearch(text: string, query: string): boolean {
  return findMatchRange(text, query) !== null;
}

export interface WholeBibleSearchResult {
  results: Verse[];
  total: number;
}

/**
 * Searches every book/chapter of a bundled translation already in memory.
 * Since any chapter view loads the full translation JSON, this normally
 * requires no extra network fetch.
 *
 * Not supported for remote translations (NLT, AMP, NIV) — searching all
 * ~1,200 chapters live would exceed the api.bible daily quota.
 *
 * @param translationId - Translation to search (must be bundled)
 * @param query - Search string
 * @param books - Book metadata for ordering and display names
 * @param limit - Max results to return (default 200)
 * @returns Matching verses and total count, or null if unsupported
 */
export async function searchWholeBible(
  translationId: string,
  query: string,
  books: { id: string; name: string }[],
  limit = 200
): Promise<WholeBibleSearchResult | null> {
  // Remote translations are fetched one chapter at a time on demand — there's no bundled
  // full-text blob to search in memory, and searching all ~1,200 chapters live would burn
  // through the daily api.bible quota. Not supported for these translations.
  if (isRemoteTranslation(translationId)) return null;

  const translation = await loadTranslation(translationId);
  if (!translation) return null;

  const q = query.trim();
  if (!q) return { results: [], total: 0 };

  const results: Verse[] = [];
  let total = 0;

  for (const book of books) {
    const bookData = translation[book.id];
    if (!bookData) continue;
    const chapterNums = Object.keys(bookData).map(Number).sort((a, b) => a - b);
    for (const ch of chapterNums) {
      for (const v of bookData[String(ch)]) {
        if (!matchesSearch(v.text, q)) continue;
        total++;
        if (results.length < limit) {
          results.push({ book_id: book.id, book_name: book.name, chapter: ch, verse: v.verse, text: v.text });
        }
      }
    }
  }

  return { results, total };
}

/**
 * Loads verses for a specific chapter.
 * Uses the Worker proxy for remote translations, or the in-memory cache for bundled ones.
 *
 * @param translationId - Translation ID (e.g. 'web', 'nlt')
 * @param bookId - Book ID (e.g. 'GEN', 'MAT')
 * @param bookName - Display name for the book
 * @param chapter - Chapter number (1-based)
 * @returns Array of Verse objects, or null if not found
 */
export async function getVerses(
  translationId: string,
  bookId: string,
  bookName: string,
  chapter: number
): Promise<Verse[] | null> {
  const chapterData = isRemoteTranslation(translationId)
    ? await loadRemoteChapter(translationId, bookId, chapter)
    : (await loadTranslation(translationId))?.[bookId]?.[String(chapter)];

  if (!Array.isArray(chapterData) || chapterData.length === 0) return null;

  return chapterData.map(v => ({
    book_id: bookId,
    book_name: bookName,
    chapter,
    verse: v.verse,
    text: v.text,
  }));
}

/** Clears all in-memory translation and chapter caches. Used in tests. */
export function clearCache() {
  cache.clear();
  remoteChapterCache.clear();
}
