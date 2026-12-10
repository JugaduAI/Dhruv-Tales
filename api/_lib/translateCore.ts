/**
 * Edge-safe English <-> Hindi translation core (zero Node built-ins).
 * Uses hardcoded trusted neural translation endpoints with sentence-aware chunking
 * so long synopses translate into natural Hindi/English (never phonetic transliteration).
 */

export type SupportedTranslateLang = 'en' | 'hi';

export interface TranslateRequestInput {
  text: string;
  from: SupportedTranslateLang;
  to: SupportedTranslateLang;
}

export interface TranslateResult {
  translatedText: string;
  provider: 'google' | 'mymemory';
}

export const MAX_TRANSLATE_CHARS = 2000;
const MYMEMORY_CHUNK_MAX_CHARS = 360;
const MYMEMORY_CONTACT_EMAIL = 'support@dhruvtales.com';

const DEVANAGARI_RE = /[\u0900-\u097F]/;
const LATIN_RE = /[A-Za-z]/;

export function isSupportedTranslateLang(value: unknown): value is SupportedTranslateLang {
  return value === 'en' || value === 'hi';
}

export function validateTranslateInput(raw: unknown):
  | { ok: true; value: TranslateRequestInput }
  | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'Invalid translation request body.' };
  }
  const obj = raw as Record<string, unknown>;
  const from = obj.from;
  const to = obj.to;
  if (!isSupportedTranslateLang(from) || !isSupportedTranslateLang(to)) {
    return { ok: false, error: 'Only English ("en") and Hindi ("hi") translations are supported.' };
  }
  if (from === to) {
    return { ok: false, error: 'Source and target languages must be different.' };
  }
  const text = typeof obj.text === 'string' ? obj.text.trim() : '';
  if (!text) {
    return { ok: false, error: 'Text to translate is required.' };
  }
  if (text.length > MAX_TRANSLATE_CHARS) {
    return {
      ok: false,
      error: `Text must be ${MAX_TRANSLATE_CHARS} characters or fewer.`,
    };
  }
  return { ok: true, value: { text, from, to } };
}

/**
 * Splits a paragraph into sentence-aligned chunks each within `maxChars`
 * so MyMemory's 500-byte per-query cap is never exceeded.
 */
export function splitIntoTranslationChunks(
  text: string,
  maxChars = MYMEMORY_CHUNK_MAX_CHARS
): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  // Split by sentence terminators (English . ! ? and Hindi danda ।)
  const rawSentences = clean.match(/[^.!?।\n]+(?:[.!?।]+|$)/g) ?? [clean];
  const chunks: string[] = [];
  let current = '';

  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) chunks.push(trimmed);
    current = '';
  };

  for (const rawSentence of rawSentences) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;

    if (sentence.length > maxChars) {
      flush();
      // Split an oversized sentence at clause boundaries or word spaces
      const words = sentence.split(/\s+/);
      let piece = '';
      for (const word of words) {
        if (!piece) {
          piece = word;
        } else if (piece.length + 1 + word.length <= maxChars) {
          piece = `${piece} ${word}`;
        } else {
          chunks.push(piece);
          piece = word;
        }
      }
      if (piece) chunks.push(piece);
      continue;
    }

    if (!current) {
      current = sentence;
    } else if (current.length + 1 + sentence.length <= maxChars) {
      current = `${current} ${sentence}`;
    } else {
      flush();
      current = sentence;
    }
  }
  flush();

  return chunks;
}

/**
 * Parses Google Translate's `translate_a/single` JSON response into a single string.
 * Expected shape: `[[[translatedSegment, originalSegment, ...], ...], ...]`
 */
export function parseGoogleTranslatePayload(payload: unknown): string | null {
  if (!Array.isArray(payload) || !Array.isArray(payload[0])) return null;
  const segments: string[] = [];
  for (const item of payload[0]) {
    if (Array.isArray(item) && typeof item[0] === 'string') {
      segments.push(item[0]);
    }
  }
  const joined = segments.join('').trim();
  return joined || null;
}

function isValidForTargetLang(text: string, to?: SupportedTranslateLang): boolean {
  const cleaned = text.trim();
  if (
    !cleaned ||
    cleaned.toUpperCase().startsWith('MYMEMORY WARNING:') ||
    cleaned.toUpperCase().startsWith('QUERY LENGTH LIMIT EXCEEDED')
  ) {
    return false;
  }
  if (to === 'hi') {
    return DEVANAGARI_RE.test(cleaned);
  }
  if (to === 'en') {
    return LATIN_RE.test(cleaned);
  }
  return true;
}

/**
 * Parses MyMemory's `/get` JSON response.
 * Prefers the clean neural machine translation entry (`created-by === 'MT!'`) over
 * noisy crowdsourced translation-memory segments, and checks target script validity.
 */
export function parseMyMemoryPayload(
  payload: unknown,
  to?: SupportedTranslateLang
): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const data = payload as {
    responseStatus?: number | string;
    quotaFinished?: boolean;
    responseData?: { translatedText?: unknown };
    matches?: Array<{
      translation?: unknown;
      'created-by'?: unknown;
    }>;
  };
  const numericStatus = Number(data.responseStatus ?? 200);
  if (data.quotaFinished || (Number.isFinite(numericStatus) && numericStatus >= 400)) {
    return null;
  }

  const matches = Array.isArray(data.matches) ? data.matches : [];
  for (const m of matches) {
    if (
      m &&
      m['created-by'] === 'MT!' &&
      typeof m.translation === 'string' &&
      isValidForTargetLang(m.translation, to)
    ) {
      return m.translation.trim();
    }
  }

  const main = data.responseData?.translatedText;
  if (typeof main === 'string' && isValidForTargetLang(main, to)) {
    return main.trim();
  }

  for (const m of matches) {
    if (m && typeof m.translation === 'string' && isValidForTargetLang(m.translation, to)) {
      return m.translation.trim();
    }
  }

  // Allow numeric / punctuation-only text when no script-specific candidate exists
  if (typeof main === 'string') {
    const cleaned = main.trim();
    if (
      cleaned &&
      !cleaned.toUpperCase().startsWith('MYMEMORY WARNING:') &&
      !cleaned.toUpperCase().startsWith('QUERY LENGTH LIMIT EXCEEDED')
    ) {
      return cleaned;
    }
  }

  return null;
}

async function translateChunkWithMyMemory(
  chunk: string,
  from: SupportedTranslateLang,
  to: SupportedTranslateLang,
  fetchImpl: typeof fetch
): Promise<string | null> {
  const mUrl =
    `https://api.mymemory.translated.net/get` +
    `?q=${encodeURIComponent(chunk)}` +
    `&langpair=${encodeURIComponent(`${from}|${to}`)}` +
    `&de=${encodeURIComponent(MYMEMORY_CONTACT_EMAIL)}`;

  const mRes = await fetchImpl(mUrl, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  if (!mRes.ok) return null;
  const payload = (await mRes.json()) as unknown;
  return parseMyMemoryPayload(payload, to);
}

/**
 * Translates text between English and Hindi using hardcoded neural translation hosts.
 * Long text is split along paragraph and sentence boundaries so MyMemory never truncates
 * or fails with query-length errors. Never falls back to phonetic transliteration.
 */
export async function translateEnHiText(
  input: TranslateRequestInput,
  fetchImpl: typeof fetch = fetch
): Promise<TranslateResult> {
  const { text, from, to } = input;

  // 1. Primary: Google Translate neural endpoint
  try {
    const gUrl =
      `https://translate.googleapis.com/translate_a/single` +
      `?client=gtx&sl=${encodeURIComponent(from)}&tl=${encodeURIComponent(to)}&dt=t&q=${encodeURIComponent(text)}`;
    const gRes = await fetchImpl(gUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (gRes.ok) {
      const payload = (await gRes.json()) as unknown;
      const translated = parseGoogleTranslatePayload(payload);
      if (translated) {
        return { translatedText: translated, provider: 'google' };
      }
    }
  } catch {
    // Fall through to sentence-chunked MyMemory fallback
  }

  // 2. Fallback: Sentence-chunked MyMemory neural translation (preserving paragraph breaks)
  const paragraphs = text.split(/\n+/);
  const translatedParagraphs: string[] = [];

  for (const para of paragraphs) {
    const trimmedPara = para.trim();
    if (!trimmedPara) continue;
    const chunks = splitIntoTranslationChunks(trimmedPara, MYMEMORY_CHUNK_MAX_CHARS);
    const translatedChunks = await Promise.all(
      chunks.map((chunk) => translateChunkWithMyMemory(chunk, from, to, fetchImpl))
    );
    if (translatedChunks.some((part) => !part)) {
      throw new Error(
        'Translation service is temporarily unavailable. Please try again in a moment.'
      );
    }
    translatedParagraphs.push((translatedChunks as string[]).join(' '));
  }

  if (translatedParagraphs.length > 0) {
    return {
      translatedText: translatedParagraphs.join('\n'),
      provider: 'mymemory',
    };
  }

  throw new Error('Translation service is temporarily unavailable. Please try again in a moment.');
}
