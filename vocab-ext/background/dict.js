/**
 * Dictionary lookups (spec §8.1).
 *
 * Every fact about the dictionary source lives behind lookup(); nothing outside
 * this file knows the shape of what any API returns. §8.1 planned for the
 * source being swapped once it proved unreliable, and that is what happened:
 * api.dictionaryapi.dev went from twenty-second responses, to 522s on words it
 * demonstrably had, to answering nothing at all. It is gone.
 *
 * Wiktionary's REST API replaces it. Same content lineage -- dictionaryapi.dev
 * was itself a Wiktionary scrape -- but served by Wikimedia, which answers in
 * about a third of a second and is not going to disappear.
 *
 * There is no pronunciation. Wiktionary keeps audio behind a second endpoint
 * that measured 466-3807ms against the definition's 71-443ms for the same word,
 * and Wikimedia rate-limits hard enough that the request was worth more spent
 * elsewhere. The reader asked for it to go; the cards never used it.
 *
 * IPA is gone for a different reason: the REST endpoints do not carry it, and
 * digging it out of the rendered page is not worth a request either.
 */

const DEFINITION_URL = "https://en.wiktionary.org/api/rest_v1/page/definition/";
const TIMEOUT_MS = 6000;

/** Enough to cover a card without turning it into a dictionary page. */
const MAX_PARTS_OF_SPEECH = 4;
const MAX_DEFINITIONS_PER_PART = 2;
const MAX_LENGTH = 220;

/** Per worker lifetime; the service worker dies on idle and takes it with it. */
const CACHE_LIMIT = 500;
const cache = new Map();

const ENTITIES = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
  "&nbsp;": " ",
  "&ndash;": "–",
  "&mdash;": "—",
  "&hellip;": "…",
};

/**
 * Wiktionary definitions arrive as rendered HTML: wiki links, italics, and
 * TemplateStyles <style> blocks whose contents are CSS. A service worker has no
 * DOMParser, so the tags come off with regular expressions -- and the style and
 * script blocks have to go first, or their contents survive as text.
 */
function plainText(html) {
  return String(html ?? "")
    .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&[a-z]+;/gi, (entity) => ENTITIES[entity.toLowerCase()] ?? entity)
    .replace(/\s+/g, " ")
    .trim();
}

function shorten(text) {
  if (text.length <= MAX_LENGTH) return text;
  const cut = text.slice(0, MAX_LENGTH);
  const lastSpace = cut.lastIndexOf(" ");
  return `${cut.slice(0, lastSpace > MAX_LENGTH * 0.6 ? lastSpace : MAX_LENGTH)}…`;
}

function remember(lemma, result) {
  if (cache.size >= CACHE_LIMIT) {
    cache.delete(cache.keys().next().value); // oldest first
  }
  cache.set(lemma, result);
  return result;
}

/**
 * What we already know about a word, without asking anyone. Building a card
 * must never wait on the dictionary: the reader pressed a button, the sentence
 * and the word are already in hand, and a definition that arrives later can be
 * merged in on the next visit.
 */
export function cached(lemma) {
  return cache.get(lemma) ?? null;
}

/**
 * Wikimedia asks clients to identify themselves. Chrome will not let an
 * extension set User-Agent, but Api-User-Agent is honoured in its place, and
 * being identifiable is the difference between a polite client and one that
 * gets throttled.
 */
const HEADERS = { "Api-User-Agent": "VocabReader/0.1 (Edge extension; personal reading tool)" };

/**
 * When Wikimedia has told us to stop, honoured until it passes.
 *
 * A 429 arrives with Retry-After, and it is not a small number -- a session
 * that leaned on the API hard was told to wait 1000 seconds. Without this the
 * extension keeps asking on every click for the whole of that window: each one
 * costs a round trip, gets refused, and counts against whatever budget decides
 * when the window ends. Failing instantly is both faster for the reader and
 * politer to the service.
 *
 * Deliberately not persisted. A service worker restart clears it, which is the
 * right amount of forgetting: the cost of one probing request after a restart
 * is a round trip, while persisting a stale deadline could keep the dictionary
 * switched off long after the block had lifted.
 */
let blockedUntil = 0;

async function getJson(url) {
  const waitMs = blockedUntil - Date.now();
  if (waitMs > 0) {
    throw new Error(`Wiktionary 限流中，還要 ${Math.ceil(waitMs / 1000)} 秒`);
  }

  const response = await fetch(url, {
    headers: HEADERS,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status === 404) return { missing: true };
  if (response.status === 429) {
    const after = Number(response.headers.get("retry-after"));
    const seconds = Number.isFinite(after) && after > 0 ? after : 60;
    blockedUntil = Date.now() + seconds * 1000;
    throw new Error(`Wiktionary 限流，${seconds} 秒後再試`);
  }
  if (!response.ok) throw new Error(`Wiktionary returned ${response.status}`);
  return { data: await response.json() };
}

/**
 * The parts of speech a reader of the Economist meets a word in, put ahead of
 * the rest. Wiktionary lists sections in its own order, and only four fit on
 * the card: for "can" they went to a Translingual symbol, the modal verb, an
 * interjection and a particle, and the noun -- a tin can -- never made it
 * (2026-10-10, the reader's screenshot).
 */
const COMMON_POS = new Set(["noun", "verb", "adjective", "adverb"]);

/**
 * The English blocks only. The endpoint answers for every language at once,
 * and its `en` key is not only English: it carries Translingual sections too
 * ("can": "ISO 639-3 language code for Chambri"). A block with no language
 * named is taken as English.
 */
function definitionsFrom(payload) {
  const english = (payload?.en ?? []).filter((block) => (block.language ?? "English") === "English");
  // Common parts of speech first, each side in Wiktionary's own order.
  const isCommon = (block) => COMMON_POS.has(String(block.partOfSpeech ?? "").toLowerCase());
  const ordered = [...english.filter(isCommon), ...english.filter((block) => !isCommon(block))];

  const groups = [];
  for (const block of ordered) {
    if (groups.length >= MAX_PARTS_OF_SPEECH) break;

    const senses = [];
    for (const sense of block.definitions ?? []) {
      if (senses.length >= MAX_DEFINITIONS_PER_PART) break;
      const meaning = shorten(plainText(sense.definition));
      if (!meaning) continue;
      const example =
        plainText(sense.parsedExamples?.[0]?.example ?? sense.examples?.[0] ?? "") || null;
      senses.push({ meaning, example: example ? shorten(example) : null });
    }
    if (senses.length) {
      groups.push({ pos: String(block.partOfSpeech ?? "").toLowerCase(), senses });
    }
  }
  return groups;
}

/**
 * Lookups already on the wire, so that two callers wanting the same word share
 * one answer.
 *
 * Hovering a word starts a lookup and clicking it a moment later starts
 * another. The cache is only written when the answer arrives, so the second
 * call found it empty and fetched everything again: four requests for one
 * click. That is what Wikimedia was throttling -- a reading session showed the
 * two halves of such a pair finishing together at 5920ms and 5875ms.
 */
const inFlight = new Map();

/**
 * @returns {Promise<
 *   { word, definitions } |
 *   { notFound: true } |
 *   { unavailable: true, reason: string }
 * >} `unavailable` is never cached -- the next click should try again.
 */
export async function lookup(lemma) {
  if (cache.has(lemma)) return cache.get(lemma);

  const running = inFlight.get(lemma);
  if (running) return running;

  const request = fetchEntry(lemma).finally(() => inFlight.delete(lemma));
  inFlight.set(lemma, request);
  return request;
}

async function fetchEntry(lemma) {
  let definitionResult;
  try {
    definitionResult = await getJson(DEFINITION_URL + encodeURIComponent(lemma));
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    return {
      unavailable: true,
      reason: timedOut ? `no answer in ${TIMEOUT_MS / 1000}s` : (err?.message ?? "network error"),
    };
  }

  if (definitionResult.missing) return remember(lemma, { notFound: true });

  const definitions = definitionsFrom(definitionResult.data);
  if (!definitions.length) return remember(lemma, { notFound: true });

  return remember(lemma, { word: lemma, definitions });
}
