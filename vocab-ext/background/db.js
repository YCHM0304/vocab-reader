/**
 * The vocabulary store (spec §5). Six of the seven stores are open; `articles`
 * is still unused, because nothing has needed per-article aggregates that
 * `events` could not answer.
 *
 * One rule matters more than the rest: `events` is append-only. Nothing here
 * updates or deletes an event, because Phase 3 recomputes the whole model from
 * that table and any lossy edit closes that door for good (spec §5.2).
 */

import { openDB } from "../lib/idb.js";

const DB_NAME = "vocabreader";
const DB_VERSION = 6;

let dbPromise = null;

export function db() {
  dbPromise ??= openDB(DB_NAME, DB_VERSION, {
    upgrade(database, oldVersion, newVersion, transaction) {
      if (oldVersion >= 1) {
        if (oldVersion < 2) {
          // v2 added the index that keeps a reread of the same article from
          // recording its exposure twice.
          transaction.objectStore("events").createIndex("by-article", "article_id");
        }
        if (oldVersion < 3) backfillExposures(transaction);
        // v4 and v5 as they were -- keyed by lemma -- so that v6 has one shape
        // to convert whichever version it starts from.
        if (oldVersion < 4) database.createObjectStore("enrichment", { keyPath: "lemma" });
        if (oldVersion < 5) database.createObjectStore("backfill", { keyPath: "lemma" });
        if (oldVersion < 6) {
          // Half a conversion is worse than none: a failure aborts the upgrade,
          // and the store stays at the version it was.
          toCards(database, transaction).catch((err) => {
            console.error("[VocabReader] v6 upgrade failed:", err);
            transaction.abort();
          });
        }
        return;
      }
      // §5.1 -- keyed by lemma, one row per word we have ever met.
      const words = database.createObjectStore("words", { keyPath: "lemma" });
      words.createIndex("by-state", "state");
      words.createIndex("by-updated", "updated_at");

      // §5.2 -- append-only training data.
      const events = database.createObjectStore("events", {
        keyPath: "id",
        autoIncrement: true,
      });
      events.createIndex("by-lemma", "lemma");
      events.createIndex("by-ts", "ts");
      events.createIndex("by-type", "type");
      events.createIndex("by-article", "article_id");

      // §5.5 -- AnkiConnect offline queue (T7), one row per card since v6.
      const pending = database.createObjectStore("pending", {
        keyPath: "id",
        autoIncrement: true,
      });
      pending.createIndex("by-lemma", "lemma");
      pending.createIndex("by-card", "card_id");

      createEnrichment(database);
      createBackfill(database);
      createCards(database);
    },
  });
  return dbPromise;
}

/**
 * §5.4: what the local model has told us about a card's meaning, so that a
 * service worker restart does not throw it away.
 *
 * Keyed by card (v6; it was the lemma): the collocations, the pattern and the
 * alternatives belong to one meaning, and a word's second meaning has to have
 * its own rather than inherit the first's (§8.3). The model name lives in the
 * row and a row from another model counts as stale, which gets §5.4's "change
 * the model and it is recomputed" without a second key to keep consistent.
 *
 * `sense_in_context` is deliberately not here: it belongs to the sentence, not
 * to the card, and §5.4 has it travelling with the click instead.
 */
function createEnrichment(database) {
  return database.createObjectStore("enrichment", { keyPath: "card_id" });
}

/**
 * §5.6: cards whose note reached Anki without what the local model or the
 * dictionary gives it. Keyed by card (v6; it was the lemma): what is filled in
 * is one note, and a word can have several.
 */
function createBackfill(database) {
  return database.createObjectStore("backfill", { keyPath: "card_id" });
}

/**
 * v6 (§5.7): one row per Anki note -- per meaning of a word, since a word can
 * have several (§7.4, 3.8). The word card's chips come from here, because Anki
 * is usually closed when the reader opens a word.
 */
function createCards(database) {
  const cards = database.createObjectStore("cards", { keyPath: "id", autoIncrement: true });
  cards.createIndex("by-lemma", "lemma");
  cards.createIndex("by-note", "note_id");
  return cards;
}

/**
 * v5 -> v6: from one note per word to one card per meaning.
 *
 * Up to v5 a word had at most one note, `words.anki_note_id`, so each becomes
 * one card and everything keyed by the word -- the queue's rows, the stored
 * collocations and usage, the notes waiting to be filled in -- is hung on that
 * card. A queued word with no note yet gets a card with none. Stored enrichment
 * for a word with no card at all is dropped: it is regenerated when needed.
 *
 * Only IndexedDB requests are awaited here, so the version change transaction
 * stays alive throughout. The meanings are left empty: the card sync fills
 * them in from Anki the first time it answers (§5.7).
 */
async function toCards(database, transaction) {
  const cards = createCards(database);
  const pending = transaction.objectStore("pending");
  pending.createIndex("by-card", "card_id");

  const now = Date.now();
  const cardOf = new Map(); // lemma -> card id
  const make = async (lemma, noteId) => {
    const id = await cards.add({ lemma, note_id: noteId, sense: null, front: null, created_at: now, updated_at: now });
    cardOf.set(lemma, id);
    return id;
  };

  for (const word of await transaction.objectStore("words").getAll()) {
    if (word.anki_note_id != null) await make(word.lemma, word.anki_note_id);
  }
  for (const row of await pending.getAll()) {
    const id = cardOf.get(row.lemma) ?? (await make(row.lemma, null));
    await pending.put({ ...row, card_id: id });
  }

  for (const [name, create] of [["enrichment", createEnrichment], ["backfill", createBackfill]]) {
    const rows = await transaction.objectStore(name).getAll();
    database.deleteObjectStore(name);
    const store = create(database);
    for (const row of rows) {
      const id = cardOf.get(row.lemma);
      if (id != null) await store.put({ ...row, card_id: id });
    }
  }
}

/**
 * v3: `exposures` was declared in §5.1 from the start but never written, and P0
 * uses it to decide which lemmas are even worth asking the events table about.
 * A reader who has already marked words under v2 has that history in `events`
 * and none of it in `words`, so without this pass their existing exposures
 * would be invisible and decay would restart from zero.
 */
function backfillExposures(transaction) {
  const seen = new Map(); // lemma -> Set of article ids
  transaction.objectStore("events").openCursor().then(function step(cursor) {
    if (!cursor) return applyExposures(transaction, seen);
    const event = cursor.value;
    if (event?.type === "marked" && event.lemma) {
      const articles = seen.get(event.lemma) ?? new Set();
      articles.add(event.article_id);
      seen.set(event.lemma, articles);
    }
    return cursor.continue().then(step);
  });
}

function applyExposures(transaction, seen) {
  const words = transaction.objectStore("words");
  return words.openCursor().then(function step(cursor) {
    if (!cursor) return undefined;
    const articles = seen.get(cursor.value?.lemma);
    if (articles && cursor.value.exposures !== articles.size) {
      cursor.update({ ...cursor.value, exposures: articles.size });
    }
    return cursor.continue().then(step);
  });
}

/**
 * The stem used to find same-family words later (spec §5.1: "undermine" keeps
 * "undermin"). A trailing -e is all we strip in Phase 1; Phase 3 can do better
 * without invalidating anything, since this field is only ever a lookup hint.
 */
function familyOf(lemma) {
  return lemma.endsWith("e") ? lemma.slice(0, -1) : lemma;
}

/**
 * A stable id for an article (spec §5.3 keys `articles` by a URL hash).
 * Built from origin + pathname only, so tracking parameters and fragments do
 * not split one article into several. FNV-1a: short, sync, and good enough for
 * a key we never need to reverse.
 */
export function articleId(url) {
  let key = String(url);
  try {
    const parsed = new URL(url);
    key = parsed.origin + parsed.pathname;
  } catch {
    // A malformed URL still deserves a stable id; use it verbatim.
  }
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** A words row for a lemma we have never met, with the §5.1 defaults. */
export function newWord(lemma, freqRank) {
  const now = Date.now();
  return {
    lemma,
    family: familyOf(lemma),
    freq_rank: freqRank,
    state: "unseen",
    score: 0,
    manual_flag: null,
    anki_note_id: null,
    anki_interval: null,
    anki_lapses: null,
    exposures: 0,
    clicks: 0,
    last_seen: now,
    updated_at: now,
  };
}

/** @returns {Promise<Map<string, object>>} only the lemmas already stored. */
export async function getWords(lemmas) {
  const tx = (await db()).transaction("words", "readonly");
  const store = tx.objectStore("words");
  const found = new Map();
  await Promise.all(
    lemmas.map(async (lemma) => {
      const row = await store.get(lemma);
      if (row) found.set(lemma, row);
    })
  );
  await tx.done;
  return found;
}

export async function putWords(rows) {
  if (!rows.length) return;
  const tx = (await db()).transaction("words", "readwrite");
  const store = tx.objectStore("words");
  await Promise.all(rows.map((row) => store.put(row)));
  await tx.done;
}

/**
 * Read-modify-write on one words row. `mutate` receives the stored row and
 * returns the replacement; updated_at is stamped here so no caller can forget.
 * Returns null when the row does not exist -- creating it needs the frequency
 * tables, which is scoreBatch's job, not this file's.
 */
export async function updateWord(lemma, mutate) {
  const tx = (await db()).transaction("words", "readwrite");
  const store = tx.objectStore("words");
  const row = await store.get(lemma);
  if (!row) {
    await tx.done;
    return null;
  }
  const next = { ...mutate(row), updated_at: Date.now() };
  await store.put(next);
  await tx.done;
  return next;
}

/** Every event, for the calibration rates and the options-page export. */
export async function allEvents() {
  return (await db()).getAll("events");
}

/** Append-only: the one way an event ever enters the table. */
export async function appendEvent(event) {
  return (await db()).add("events", { ts: Date.now(), ...event });
}

/**
 * Which of these lemmas the reader has ever Alt+clicked (spec §6.2 rule 4).
 * Callers pass only lemmas with clicks on record, so this stays a handful of
 * index lookups rather than a scan.
 *
 * Not a click on a word the reader had marked known (`payload.known`, 3.8):
 * with its underline gone, Alt+click is the only way back to it, and that says
 * nothing about the marking having missed it.
 */
export async function lemmasWithManualClicks(lemmas) {
  const hits = new Set();
  if (!lemmas.length) return hits;

  const tx = (await db()).transaction("events", "readonly");
  const index = tx.objectStore("events").index("by-lemma");
  await Promise.all(
    lemmas.map(async (lemma) => {
      for (const event of await index.getAll(lemma)) {
        if (event.type === "click_manual" && !event.payload?.known) {
          hits.add(lemma);
          return;
        }
      }
    })
  );
  await tx.done;
  return hits;
}

/**
 * What counts as the reader having dealt with a word in an article.
 *
 * Exported because two things ask the question and they must not drift apart:
 * §6.2 rule 5 decides whether to decay a word, and §6.3's ignore rate decides
 * whether the threshold marks too much. Screen answers are deliberately not
 * here -- the screen only ever asks about words that were NOT marked, so they
 * can never appear in either denominator.
 */
export const ENGAGED_TYPES = ["click_marked", "click_manual"];

/**
 * Records that an article marked these words: one `marked` event each, and one
 * more `exposures` on each row.
 *
 * The two have to happen together. `ignoredCounts` trusts `exposures > 0` to
 * decide which lemmas are even worth asking the events table about, so a caller
 * that appended the event and forgot the counter would make its own history
 * invisible to rule 5. Keeping both behind one function removes the chance.
 *
 * Rereading an article changes nothing: §3.3 wants one exposure per lemma per
 * article however many times the page is opened, and events can never be
 * deleted to fix a double count after the fact.
 */
export async function recordExposure(article, marks) {
  const already = await markedLemmas(article);
  const fresh = marks.filter((mark) => mark?.lemma && !already.has(mark.lemma));

  for (const { lemma, occurrences } of fresh) {
    await appendEvent({
      lemma,
      article_id: article,
      type: "marked",
      occurrences_in_article: occurrences ?? 1,
    });
  }
  await bumpExposures(fresh.map((mark) => mark.lemma));

  return { recorded: fresh.length, skipped: marks.length - fresh.length };
}

/**
 * How many articles marked each lemma and got no click in return (§6.2 rule 5).
 *
 * "Ignored" is per article, not per occurrence: a word marked six times in one
 * piece the reader skimmed is one piece of evidence, not six. `exclude` drops
 * the article being read right now, and every caller mid-scan must pass it --
 * the scan records its own `marked` events before the reader has had any chance
 * to click, so counting the current article would decay words out from under
 * someone still reading the page.
 *
 * Callers pass only lemmas whose row has exposures > 0, so this stays a handful
 * of index lookups rather than one per word on the page.
 *
 * @returns {Promise<Map<string, number>>}
 */
export async function ignoredCounts(lemmas, exclude = null) {
  const counts = new Map(lemmas.map((lemma) => [lemma, 0]));
  if (!lemmas.length) return counts;

  const tx = (await db()).transaction("events", "readonly");
  const index = tx.objectStore("events").index("by-lemma");
  await Promise.all(
    lemmas.map(async (lemma) => {
      const marked = new Set();
      const clicked = new Set();
      for (const event of await index.getAll(lemma)) {
        if (event.article_id === exclude) continue;
        if (event.type === "marked") marked.add(event.article_id);
        else if (ENGAGED_TYPES.includes(event.type)) clicked.add(event.article_id);
      }
      let ignored = 0;
      for (const article of marked) if (!clicked.has(article)) ignored++;
      counts.set(lemma, ignored);
    })
  );
  await tx.done;
  return counts;
}

/**
 * One more article that showed these words (§5.1 `exposures`). Called with the
 * lemmas RECORD_MARKS actually appended an event for, so rereading an article
 * does not count twice. Rows that do not exist are skipped rather than created:
 * building one needs the frequency tables, which is scoreBatch's job.
 */
export async function bumpExposures(lemmas) {
  if (!lemmas.length) return;
  const tx = (await db()).transaction("words", "readwrite");
  const store = tx.objectStore("words");
  const now = Date.now();
  await Promise.all(
    lemmas.map(async (lemma) => {
      const row = await store.get(lemma);
      if (!row) return;
      await store.put({ ...row, exposures: (row.exposures ?? 0) + 1, updated_at: now });
    })
  );
  await tx.done;
}

/**
 * Lemmas already recorded as marked in this article. Spec §3.3 wants one
 * exposure per lemma per article however many times the page is opened, and
 * events can never be deleted to fix a double count after the fact.
 */
export async function markedLemmas(article) {
  const events = await (await db()).getAllFromIndex("events", "by-article", article);
  return new Set(
    events.filter((event) => event.type === "marked").map((event) => event.lemma)
  );
}

/* ── enrichment: what the local model knows about a card (spec §5.4) ────── */

/**
 * What the model has stored about a card's meaning, if it came from the model
 * now in use: its collocations and, since card 2 (§7.2), its usage -- the
 * pattern and the alternatives. Both belong to the meaning rather than to a
 * sentence, which is what makes them worth keeping; and to the meaning rather
 * than to the word (3.8), so a word's second card does not inherit its first's.
 *
 * A row from a different model is not returned at all: §5.4 says changing the
 * model means recomputing, and half-answering with the old one would show the
 * reader a card built by a model they have replaced.
 *
 * Examples used to be stored here for the popup, and went when the popup
 * stopped showing them: the dictionary's senses already carry examples, the
 * note never had them, and generating two sentences cost 0.4s on every word
 * opened. The plain word for card 2's front is not here either: it belongs to
 * the sentence, like the sense.
 */
export async function getEnrichment(cardId, model = null) {
  if (cardId == null) return null;
  const row = await (await db()).get("enrichment", cardId);
  if (!row) return null;
  if (model && row.model !== model) return null;
  return row;
}

/**
 * `usage` is written even when null: a row with the key is a card the model
 * has been asked about, a row without it (written before card 2) is one that
 * has not, and backfill.js tells the two apart.
 */
export async function putEnrichment({ card_id, lemma, model, collocations, usage = null, status = "ok" }) {
  if (card_id == null) return;
  await (await db()).put("enrichment", {
    card_id,
    lemma,
    model,
    collocations: collocations ?? [],
    usage,
    fetched_at: Date.now(),
    status,
  });
}

/* ── backfill: notes still owed their fields (spec §5.6) ────────────────── */

/** An unusable answer this many times for one card, and the card is let go. */
export const MAX_BACKFILL_ATTEMPTS = 3;

/**
 * Remembers that a card's note went without the model's part or the
 * dictionary's.
 *
 * Only the card, and its word for the dictionary. The sense has to explain
 * whatever sentence is on the front of the card when the model finally
 * answers, and that is read off the note then rather than stored here to go
 * stale. A card already waiting keeps its place in line and its count.
 */
export async function addBackfill(cardId, lemma) {
  if (cardId == null) return;
  const tx = (await db()).transaction("backfill", "readwrite");
  const store = tx.objectStore("backfill");
  if (!(await store.get(cardId))) await store.put({ card_id: cardId, lemma, since: Date.now(), attempts: 0 });
  await tx.done;
}

/** Oldest first: the cards have waited in the order they were added. */
export async function backfillRows() {
  const rows = await (await db()).getAll("backfill");
  return rows.sort((a, b) => a.since - b.since);
}

export async function dropBackfill(cardId) {
  await (await db()).delete("backfill", cardId);
}

/**
 * Counts an answer the model could not give for this card, and lets the card
 * go at MAX_BACKFILL_ATTEMPTS. A model that is simply not running never gets
 * this far -- the pass checks for one first -- so what is counted here is an
 * answer that came back unusable, or the odd timeout.
 */
export async function failBackfill(cardId) {
  const tx = (await db()).transaction("backfill", "readwrite");
  const store = tx.objectStore("backfill");
  const row = await store.get(cardId);
  let result = null;
  if (row) {
    const attempts = (row.attempts ?? 0) + 1;
    const dropped = attempts >= MAX_BACKFILL_ATTEMPTS;
    if (dropped) await store.delete(cardId);
    else await store.put({ ...row, attempts });
    result = { ...row, attempts, dropped };
  }
  await tx.done;
  return result;
}

/* ── cards: one per Anki note, one note per meaning (spec §5.7, 3.8) ────── */

/**
 * A card for a word: its first, or another meaning. `note_id` is null until
 * the note reaches Anki -- the queue's row points at the card (`card_id`) and
 * the note id is written back when it lands.
 */
export async function createCard({ lemma, note_id = null, sense = null, front = null }) {
  const now = Date.now();
  const row = { lemma, note_id, sense, front, created_at: now, updated_at: now };
  const id = await (await db()).add("cards", row);
  return { ...row, id };
}

export async function getCard(id) {
  if (id == null) return null;
  return (await (await db()).get("cards", id)) ?? null;
}

/** A word's cards, oldest first -- the order the chips are drawn in. */
export async function cardsOf(lemma) {
  const rows = await (await db()).getAllFromIndex("cards", "by-lemma", lemma);
  return rows.sort((a, b) => a.created_at - b.created_at || a.id - b.id);
}

export async function allCards() {
  return (await db()).getAll("cards");
}

/**
 * Rewrites a card from the row as it is now. `change(row)` returns the fields
 * to set; a key set to undefined is removed. Returns the new row, or null when
 * the card is gone.
 */
export async function updateCard(id, change) {
  const tx = (await db()).transaction("cards", "readwrite");
  const store = tx.objectStore("cards");
  const row = await store.get(id);
  let next = null;
  if (row) {
    next = { ...row, ...change(row), updated_at: Date.now() };
    for (const [key, value] of Object.entries(next)) if (value === undefined) delete next[key];
    await store.put(next);
  }
  await tx.done;
  return next;
}

/**
 * Forgets a card -- one taken back before it reached Anki, or whose note the
 * reader deleted there. The card only, never its word or its events.
 */
export async function deleteCard(id) {
  await (await db()).delete("cards", id);
}

/**
 * The cards a word card shows: those in Anki, and those still on their way (a
 * waiting queue row points at them). A card whose row was taken back or ran out
 * of retries never became a note, and is not one of the word's cards.
 */
export async function liveCardsOf(lemma) {
  const [cards, waiting] = await Promise.all([cardsOf(lemma), pendingCardIds()]);
  // `queued`: not in Anki yet. A card already there with a sentence waiting to
  // be added to it is simply a card.
  return cards
    .filter((card) => card.note_id != null || waiting.has(card.id))
    .map((card) => ({ ...card, queued: card.note_id == null }));
}

/* ── pending: the AnkiConnect offline queue (spec §5.5) ─────────────────── */

/** Beyond this many failed attempts a row stops being retried (T7). */
export const MAX_RETRIES = 5;

/**
 * Queues one add to one card (§5.5).
 *
 * Every add is a row of its own (3.8). 「復原」 takes back exactly the add it
 * was offered for, and a sentence moved to another card takes back exactly
 * that sentence -- which a row with several adds merged into it could not do.
 * Two rows for one card reach Anki one after the other and merge into its note
 * there (applyToAnki), as an add to a card already in Anki always has; until
 * 3.8 the second add was merged into the first row instead.
 *
 * What a row carries besides its note: `owed`, what the model's part is still
 * to be built from -- asked for in the background once the row is queued, or
 * on its way out when that did not get an answer; `not_before`, the moment it
 * may leave, so the reader can take it back first; and `article_id`,
 * `sentence` and `new_card`, where the add came from and whether it made its
 * card -- what the word card needs to show which card a sentence went to
 * (addsFor).
 */
export async function enqueue(entry) {
  if (entry.card_id == null) throw new Error("enqueue needs the card the add is for");
  const row = {
    action: "add",
    lemma: entry.lemma,
    card_id: entry.card_id,
    fields: entry.fields,
    tags: entry.tags ?? [],
    deck: entry.deck,
    created_at: Date.now(),
    retries: 0,
    status: "waiting",
    ...(entry.new_card ? { new_card: true } : {}),
    ...(entry.article_id ? { article_id: entry.article_id } : {}),
    ...(entry.sentence ? { sentence: entry.sentence } : {}),
    ...(entry.owed ? { owed: entry.owed } : {}),
    ...(entry.not_before ? { not_before: entry.not_before } : {}),
  };
  const id = await (await db()).add("pending", row);
  return { ...row, id };
}

/** Oldest first: a word met twice should reach Anki in the order it was read. */
export async function pendingRows() {
  const rows = await (await db()).getAll("pending");
  return rows
    .filter((row) => row.status !== "failed")
    .sort((a, b) => a.created_at - b.created_at);
}

export async function pendingCount() {
  return (await pendingRows()).length;
}

/**
 * Lemmas waiting to reach Anki (§6.2 rule 3).
 *
 * A queued word is being learned as surely as a carded one -- Anki simply was
 * not open. Without this the mark stays solid until the queue drains, the
 * reader reads it as "not dealt with yet", and adds it again: four of their
 * first five repeat-adds were exactly that, and 59 of 64 adds went through the
 * queue rather than straight to Anki.
 *
 * Read whole rather than per lemma because the queue is short by construction,
 * and it self-corrects: a row that exhausts its retries becomes `failed`,
 * drops out of pendingRows, and the word goes back to being unmarked-unknown,
 * which is the truth -- it never made it to a card.
 */
export async function pendingLemmas() {
  return new Set((await pendingRows()).map((row) => row.lemma));
}

/** Cards with an add waiting to reach Anki. */
export async function pendingCardIds() {
  return new Set((await pendingRows()).map((row) => row.card_id));
}

/** Drops a row that has reached Anki. */
export async function dropPending(id) {
  await (await db()).delete("pending", id);
}

/**
 * Rewrites a waiting row in place, from the row as it is now. `change(row)`
 * returns the fields to set; a key set to undefined is removed. A row gone
 * (sent, taken back) or retired is left alone.
 */
export async function updatePending(id, change) {
  const tx = (await db()).transaction("pending", "readwrite");
  const store = tx.objectStore("pending");
  const row = await store.get(id);
  if (row && row.status !== "failed") {
    const next = { ...row, ...change(row) };
    for (const [key, value] of Object.entries(next)) if (value === undefined) delete next[key];
    await store.put(next);
  }
  await tx.done;
}

/**
 * Takes back rows that have not left yet -- 「復原」 on the word card's toast
 * and the screen's, and a sentence moved to another card. A row already sent is
 * gone from the store, and a row being sent this moment (`busy`, the
 * background's `sending`) is on its way: neither is returned, and what reached
 * Anki is not deleted from here.
 *
 * @returns {Promise<Array>} the rows removed.
 */
export async function takeBackPending(ids, busy = new Set()) {
  const tx = (await db()).transaction("pending", "readwrite");
  const store = tx.objectStore("pending");
  const taken = [];
  for (const id of ids) {
    if (busy.has(id)) continue;
    const row = await store.get(id);
    if (!row || row.status === "failed") continue;
    await store.delete(id);
    taken.push(row);
  }
  await tx.done;
  return taken;
}

/**
 * The rows still waiting with this sentence of this article in them -- what
 * pressing another chip for the same sentence takes back (3.8).
 */
export async function pendingForSentence(lemma, articleId, sentence) {
  if (!sentence) return [];
  const rows = await (await db()).getAllFromIndex("pending", "by-lemma", lemma);
  return rows.filter((row) => row.status !== "failed" && row.article_id === articleId && row.sentence === sentence);
}

/**
 * Where this sentence of this article went (3.8): the adds of it that stand --
 * neither taken back nor retired after failing -- each with its card, whether
 * the add made that card, and whether it is still in the queue (and can still
 * be moved or taken back) or has reached Anki. Read from the events, which
 * record every add and every take-back with the row it concerned, and the
 * queue, which says what has not left yet. Adds recorded before 3.8 name no
 * row, and do not count.
 *
 * @returns {Promise<Array<{ row, card, new_card: boolean, queued: boolean }>>}
 */
export async function addsFor(lemma, articleId, sentence) {
  if (!sentence) return [];
  const database = await db();
  const [events, rows] = await Promise.all([
    database.getAllFromIndex("events", "by-lemma", lemma),
    database.getAllFromIndex("pending", "by-lemma", lemma),
  ]);
  const standing = new Map();
  for (const event of events.sort((a, b) => a.ts - b.ts)) {
    const row = event.payload?.row;
    if (row == null) continue;
    if (event.type === "add_anki" && event.article_id === articleId && event.payload.sentence === sentence) {
      standing.set(row, { row, card: event.payload.card, new_card: Boolean(event.payload.new_card) });
    } else if (event.type === "add_anki_undo") {
      standing.delete(row);
    }
  }
  const queue = new Map(rows.map((row) => [row.id, row]));
  const adds = [];
  for (const add of standing.values()) {
    const row = queue.get(add.row);
    if (row?.status === "failed") continue;
    adds.push({ ...add, queued: Boolean(row) });
  }
  return adds;
}

/** Records a failed attempt, retiring the row once it has had enough. */
export async function failPending(id) {
  const database = await db();
  const tx = database.transaction("pending", "readwrite");
  const store = tx.objectStore("pending");
  const row = await store.get(id);
  if (row) {
    row.retries += 1;
    if (row.retries >= MAX_RETRIES) row.status = "failed";
    await store.put(row);
  }
  await tx.done;
  return row;
}
