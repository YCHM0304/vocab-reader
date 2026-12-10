/**
 * VocabReader service worker.
 *
 * The only place that touches the network, IndexedDB or chrome.storage
 * (spec §2). Content scripts and the options page reach all of it through
 * chrome.runtime.sendMessage; nothing else may read storage directly.
 *
 *   in : { type, payload }
 *   out: { ok: true, data } | { ok: false, error }
 *
 * Handlers are async and just return their data -- dispatch() wraps the result
 * and turns a throw into { ok: false }. Later tasks add their handlers to
 * HANDLERS: SCORE_BATCH (T3), LOOKUP (T5), ADD_TO_ANKI (T6).
 */

import {
  addBackfill,
  allCards,
  allEvents,
  appendEvent,
  articleId,
  cardsOf,
  createCard,
  db,
  deleteCard,
  dropPending,
  enqueue,
  failPending,
  getCard,
  getEnrichment,
  getWords,
  liveCardsOf,
  addsFor,
  pendingForSentence,
  recordExposure,
  pendingCardIds,
  pendingCount,
  pendingRows,
  takeBackPending,
  updateCard,
  updatePending,
  updateWord,
} from "./background/db.js";
import {
  AnkiOffline,
  addNote,
  addTags,
  allNoteIds,
  editedNoteIds,
  deckFor,
  ensureModel,
  isReachable,
  findNoteId,
  noteFields,
  notesFields,
  sync,
  updateNoteFields,
} from "./background/anki.js";
import {
  buildFields,
  cardFace,
  collocationsHtml,
  definitionHtml,
  faceOver,
  lemmaOf,
  mergeFields,
  senseHtml,
  tagsFor,
  usageHtml,
} from "./background/card.js";
import { cached, lookup } from "./background/dict.js";
import { enrich, probe, llmTarget, GROQ_DEFAULT_MODEL } from "./background/llm.js";
import { backfillNotes, queuedEnrichment } from "./background/backfill.js";
import { lemmatizeAll } from "./background/lemma.js";
import { articlesSince, decide, rates, WINDOW_ARTICLES } from "./background/calibrate.js";
import { scoreBatch } from "./background/score.js";

const TAG = "[VocabReader]";

/**
 * When this worker started running.
 *
 * MV3 tears the service worker down after about thirty seconds idle, so most
 * messages arrive at a worker that has just been created for them. Reporting
 * how long ago that was is the only way to tell "our code is slow" apart from
 * "the browser had to start us first", and those two have completely different
 * fixes.
 */
const workerStartedAt = Date.now();

/** Every setting the extension knows about, with its default. */
const SETTINGS_DEFAULTS = {
  /**
   * The only sites the extension touches. A domain covers its subdomains, so
   * "economist.com" reaches www.economist.com.
   *
   * This used to be a blocklist, and a blocklist cannot work here. Readability
   * is willing to call anything with enough text an article, so every new site
   * was marked until the reader noticed and added it -- their Gmail inbox spent
   * two days putting "noreply" and "epassbook" into the vocabulary store. The
   * prose gate in extract.js catches pages that are not articles; it cannot
   * catch pages that are articles the reader has no wish to study, such as the
   * Anki documentation. Only scope can, and the safe default for scope is
   * nothing rather than everything.
   */
  allowedSites: ["economist.com"],
  /**
   * Push new cards to AnkiWeb on their own, so the phone has them the same day
   * (§7.6). Anki shows a floating "sync complete" tooltip every time, and that
   * tooltip sits on top of whatever the reader is looking at -- hence the
   * delay below, and hence this switch.
   */
  syncAfterAdds: true,
  /**
   * Frequency rank where a word stops counting as everyday vocabulary (§6.1).
   * Lower means more words get marked. P3 moves it on its own; the options page
   * can still set it by hand, and does so within the same bounds.
   */
  threshold: 6000,
  /** Whether §6.3 may move the threshold, or only report what it would do. */
  autoCalibrate: true,
  /**
   * The local model that writes the contextual sense and the collocations
   * (§8.2). Off until the options page has been used, because an endpoint that
   * is not there costs a probe on every word opened and gives nothing back.
   *
   * `llmProvider` picks Ollama on this machine or Groq's hosted API (§8.2);
   * each keeps its own model, so switching back and forth loses neither.
   * The Groq key is the one secret in here (constraint #6): it lives in
   * chrome.storage.local only, and publicSettings() keeps it out of every
   * answer -- the content script reads these settings too.
   */
  llmEnabled: false,
  llmProvider: "ollama",
  llmEndpoint: "http://localhost:11434",
  llmModel: "",
  groqApiKey: "",
  groqModel: GROQ_DEFAULT_MODEL,
  /**
   * Card 2 「換句話說」 for words added from now on (§7.2). Off only stops new
   * notes getting one: the field the card is made from is left empty, and Anki
   * makes no card from an empty front. Notes that already have the card keep
   * it, and their review history with it.
   */
  recallCard: true,
  /**
   * What calibration has decided so far. `last_at` paces it -- the next run
   * waits for WINDOW_ARTICLES more articles after that moment -- and `history`
   * is the record the options page shows, including the runs that chose not to
   * change anything and the ones that were only advisory.
   */
  calibration: { last_at: 0, history: [] },
};

/**
 * Runs §6.3 if enough reading has happened since the last time.
 *
 * Paced from `events` rather than from a counter: the rates are computed from
 * that table, so the decision about when to compute them should come from the
 * same place or the two can disagree about what an article is.
 *
 * Keeps at most KEEP_HISTORY entries. Every run is recorded, including the ones
 * that changed nothing -- "we looked and it was fine" is the answer to "is this
 * thing working", and without it a reader who never sees the threshold move
 * cannot tell that from a feature that silently broke.
 */
const KEEP_HISTORY = 24;

async function maybeCalibrate() {
  const settings = await readSettings();
  const stored = settings.calibration ?? { last_at: 0, history: [] };

  const events = await allEvents();
  if (articlesSince(events, stored.last_at) < WINDOW_ARTICLES) return null;

  const measured = rates(events);
  const { next, reason } = decide(measured, settings.threshold);
  const applied = settings.autoCalibrate && next !== settings.threshold;

  const entry = {
    at: Date.now(),
    from: settings.threshold,
    to: next,
    miss_rate: measured.miss.rate,
    ignore_rate: measured.ignore.rate,
    articles: measured.articles,
    applied,
    reason,
  };

  await chrome.storage.local.set({
    calibration: { last_at: entry.at, history: [entry, ...stored.history].slice(0, KEEP_HISTORY) },
    ...(applied ? { threshold: next } : {}),
  });
  console.log(`[VocabReader] 門檻校準：${reason}${applied ? "（已套用）" : "（未套用）"}`);
  return entry;
}

/** Reads defaults for anything not stored yet. */
function readSettings() {
  return chrome.storage.local.get(SETTINGS_DEFAULTS);
}

/**
 * The settings as they may leave the service worker: the Groq key replaced by
 * whether there is one (constraint #6). GET_SETTINGS also answers the content
 * script, which runs inside every allowed page; the options page only ever
 * needs to know that a key is set, and writes a new one through SET_SETTINGS.
 */
function publicSettings({ groqApiKey, ...rest }) {
  return { ...rest, groqKeySet: Boolean(groqApiKey) };
}

const HANDLERS = {
  async PING(payload) {
    return { pong: true, at: Date.now(), echo: payload ?? null };
  },

  async GET_SETTINGS() {
    return publicSettings(await readSettings());
  },

  /** Batched for a whole article at a time -- one call per page, not per word. */
  async LEMMATIZE(payload) {
    const surfaces = Array.isArray(payload?.surfaces) ? payload.surfaces : [];
    const { threshold } = await readSettings();
    return lemmatizeAll(surfaces, threshold);
  },

  /** One call per article: scores every lemma and records the ones we met. */
  async SCORE_BATCH(payload) {
    const lemmas = Array.isArray(payload?.lemmas) ? payload.lemmas : [];
    const { threshold } = await readSettings();
    // The url is what keeps rule 5 from counting the article being read right
    // now; see scoreBatch.
    return scoreBatch(lemmas, threshold, payload?.url ?? null);
  },

  /**
   * Opens a word: resolves the lemma, records the click, and says whether the
   * reader has already marked it known.
   *
   * Deliberately free of network work -- including the question of whether Anki
   * is running, which the card asks separately. Probing a closed port on
   * Windows costs two and a bit seconds, and putting that in front of the
   * buttons defeats the whole point of splitting this from DEFINE.
   *
   * The card cannot act on a word until it knows which word it is -- press "我認識" before the lemma is settled and the
   * surface form gets flagged instead, leaving the real entry untouched and the
   * marks on the page unremoved. Keeping this fast makes that window a few
   * milliseconds wide instead of the dictionary's several seconds.
   *
   * The event is written here and not made conditional on the definition: a
   * click is a fact about the reader whether or not a dictionary in California
   * feels like answering today.
   */
  async OPEN_WORD(payload) {
    const surface = String(payload?.surface ?? "").toLowerCase();
    const { threshold } = await readSettings();
    const lemma =
      payload?.lemma ?? (surface ? (await lemmatizeAll([surface], threshold))[surface] : null);
    if (!lemma) throw new Error("OPEN_WORD needs a lemma or a surface form");

    await scoreBatch([lemma], threshold, payload?.url ?? null); // creates the row if new
    const row = await updateWord(lemma, (word) => ({
      ...word,
      clicks: word.clicks + 1,
      last_seen: Date.now(),
    }));

    const known = row?.manual_flag === "know";
    await appendEvent({
      lemma,
      article_id: articleId(payload?.url ?? ""),
      type: payload?.source === "manual" ? "click_manual" : "click_marked",
      payload: {
        surface: surface || null,
        sentence: payload?.sentence ?? null,
        // Inside a link nothing could have been marked (constraint #8): the
        // calibration leaves such a click out of the miss rate (§6.3).
        unmarkable: payload?.unmarkable === true,
        // Nor a word the reader marked known: it has no underline because
        // they took it away, and Alt+click is the only way back to it (3.8).
        // Rule 4 and the miss rate both skip it (§6.2, §6.3).
        ...(known ? { known: true } : {}),
      },
    });

    return {
      lemma,
      // The card needs this to offer the undo: a word already marked known has
      // no marks left on the page, so Alt+click is the only way back to it.
      known,
      // The word's cards, one per meaning (§7.4, 3.8): a chip each on the word
      // card, to add this sentence to. Local only -- Anki is usually closed,
      // and this answer is what the card's buttons wait for. `queued` is a
      // card still on its way to Anki: it is a card all the same, and without
      // it the reader would make another one for the same meaning.
      // `front` and `front_word` are the card's own sentence and the word in
      // it, shown when the reader hovers its chip.
      cards: (await liveCardsOf(lemma)).map((card) => ({
        id: card.id,
        sense: card.sense ?? null,
        front: card.front ?? null,
        front_word: card.front_word ?? null,
        queued: card.queued,
      })),
      // Where this sentence of this article went, if it was added before
      // (3.8): the card shows it ticked, and while an add is still in the
      // queue the reader can move it to another card or take it back.
      chosen: await addsFor(lemma, articleId(payload?.url ?? ""), payload?.sentence ?? null),
      // Whether the card should hold a place for the contextual sense. The
      // popup remembers it for the next word it opens, so a reader with the
      // model switched off does not see a placeholder appear and vanish.
      llm: (await readSettings()).llmEnabled,
    };
  },

  /**
   * Adds this sentence to one of the word's cards, or makes a new card for it
   * (spec §7.4, 3.8).
   *
   * `payload.card` is the card the reader chose -- its chip on the word card
   * -- and null is 「＋ 新卡片」: the word's first card, or another meaning.
   * Which note in Anki a card is, and whether a new one may share its Lemma
   * with another, is applyToAnki's to settle. Nothing in this path reschedules
   * anything: an existing note gets new fields and new tags, and keeps every
   * interval the reader has earned on it.
   *
   * Queued, Anki open or not, and held there for UNDO_MS (3.8, the reader's
   * choice): 「復原」 on the toast takes it back before anything reaches
   * Anki, and so does pressing the same chip again on the card. The same
   * sentence pressed onto another chip moves it: what it was queued as goes
   * back first, so a sentence is on one card -- unless that add has already
   * left, which is not undone from here.
   */
  async ADD_TO_ANKI(payload) {
    const lemma = String(payload?.lemma ?? "").toLowerCase();
    if (!lemma) throw new Error("ADD_TO_ANKI needs a lemma");

    const url = payload?.url ?? "";
    const source = {
      url,
      site: payload?.site ?? null,
      title: payload?.title ?? null,
      date: new Date().toISOString().slice(0, 10),
    };
    const context = payload?.context ?? null;
    const sentence = context?.text ?? null;

    // The card this sentence goes to. One the reader chose must still be
    // there: a card taken back or deleted meanwhile is not quietly swapped for
    // another of the word's meanings.
    const newCard = payload?.card == null;
    const chosen = newCard ? null : await getCard(payload.card);
    if (!newCard && (!chosen || chosen.lemma !== lemma)) throw new Error("那張卡已經不在了，請重新點開這個字");

    const waiting = await pendingForSentence(lemma, articleId(url), sentence);
    const moved = await takeBackPending(
      waiting.map((row) => row.id),
      sending
    );
    const card =
      chosen ??
      (await createCard({
        lemma,
        sense: payload?.sense ?? null,
        front: sentence,
        front_word: payload?.word ?? null,
      }));

    await forgetKnown(lemma, url);
    const row = await queueAdd({
      lemma,
      card,
      newCard,
      word: payload?.word ?? lemma,
      context,
      sense: senseFor(card, payload?.sense),
      source,
      settings: await readSettings(),
    });
    // What it moved from: recorded, and a card only that add had made goes
    // with it (forgetUnsentCard leaves a card any row still points at).
    for (const old of moved) {
      await appendEvent({
        lemma,
        article_id: articleId(url),
        type: "add_anki_undo",
        payload: { via: "moved", card: old.card_id, row: old.id, sentence },
      });
      await forgetUnsentCard(old.card_id);
    }
    await queued([row.id]);
    return {
      lemma,
      card: card.id,
      new_card: newCard,
      row: row.id,
      moved: moved.map((old) => ({ card: old.card_id, new_card: Boolean(old.new_card) })),
    };
  },

  /**
   * The whole events table, for Phase 2's threshold calibration.
   *
   * Exported rather than analysed here on purpose: §6.3 recalculates from the
   * full log, and being able to take that log out means the analysis can happen
   * anywhere without the extension having to grow a statistics page first.
   */
  /**
   * What §6.3 would say about the history so far, without touching anything.
   * The options page's "立即試算" -- and the only way to see the rates before
   * twenty articles have gone by.
   */
  async CALIBRATION_STATUS() {
    const settings = await readSettings();
    const events = await allEvents();
    const measured = rates(events);
    return {
      threshold: settings.threshold,
      autoCalibrate: settings.autoCalibrate,
      window: WINDOW_ARTICLES,
      since: articlesSince(events, settings.calibration?.last_at ?? 0),
      rates: measured,
      ...decide(measured, settings.threshold),
      history: settings.calibration?.history ?? [],
    };
  },

  /** Applies what CALIBRATION_STATUS last suggested, by hand. */
  async APPLY_CALIBRATION() {
    const settings = await readSettings();
    const events = await allEvents();
    const measured = rates(events);
    const { next, reason } = decide(measured, settings.threshold);
    if (next === settings.threshold) return { threshold: next, changed: false, reason };

    const stored = settings.calibration ?? { last_at: 0, history: [] };
    const entry = {
      at: Date.now(),
      from: settings.threshold,
      to: next,
      miss_rate: measured.miss.rate,
      ignore_rate: measured.ignore.rate,
      articles: measured.articles,
      applied: true,
      reason: `${reason}（手動套用）`,
    };
    await chrome.storage.local.set({
      threshold: next,
      calibration: { last_at: entry.at, history: [entry, ...stored.history].slice(0, KEEP_HISTORY) },
    });
    return { threshold: next, changed: true, reason: entry.reason };
  },

  async EXPORT_EVENTS() {
    const events = await (await db()).getAll("events");
    return {
      exported_at: new Date().toISOString(),
      schema: "vocabreader-events-1",
      count: events.length,
      events,
    };
  },

  /**
   * Whether Anki is answering, and how much is waiting for it.
   *
   * Asked on its own so that a closed Anki delays nothing: on Windows a refused
   * connection to localhost takes about 2.2 seconds, which is far too long to
   * hold a button for.
   */
  /**
   * Meanings for the word card's chips that have none (3.8, §5.7): a card the
   * sync has not read yet, or whose note has no Sense -- the notes made before
   * 3.0 have none at all. A chip must say which meaning it is.
   *
   * The note is read when Anki answers. A card still without a meaning but
   * with its sentence is given one by the model, from that sentence -- the
   * popup's own request -- and it goes into the note's Sense when that field
   * is empty and Anki is there (constraint #3: empty only), or the card waits
   * for the backfill to write it otherwise. So the chip and the card say the
   * same thing. The word card asks only once its own sense has come, so this
   * never makes it wait; and only for the cards on the word being read.
   *
   * @returns {{ cards: Array<{ id, sense, front, front_word }> }}
   */
  async CARD_LABELS(payload) {
    const lemma = String(payload?.lemma ?? "").toLowerCase();
    const ids = (Array.isArray(payload?.cards) ? payload.cards : []).filter(Number.isFinite).slice(0, 6);
    const settings = await readSettings();
    const anki = ids.length ? await ankiReachable() : false;
    const filled = (html) => Boolean(String(html ?? "").replace(/<[^>]+>/g, "").trim());
    const cards = [];
    for (const id of ids) {
      let card = await getCard(id);
      if (!card || card.lemma !== lemma) continue;

      let note = null;
      if (anki && card.note_id != null) {
        note = await noteFields(card.note_id).catch(() => null);
        if (note) card = (await updateCard(id, (current) => faceOver(current, cardFace(note.fields)))) ?? card;
      }

      if (!card.sense && card.front && settings.llmEnabled) {
        const result = await enrich({
          lemma,
          sentence: card.front,
          ...llmTarget(settings),
          kind: "sense",
        });
        if (result.sense) {
          card = (await updateCard(id, () => ({ sense: result.sense }))) ?? card;
          if (note && !filled(note.fields.Sense)) {
            await updateNoteFields(card.note_id, { Sense: senseHtml(result.sense) });
            await scheduleSync();
          } else if (!note && card.note_id != null) {
            await addBackfill(id, lemma);
          }
        }
      }
      cards.push({ id, sense: card.sense ?? null, front: card.front ?? null, front_word: card.front_word ?? null });
    }
    return { cards };
  },

  /**
   * Sends the queue now, brings the cards up to date with Anki and fills in
   * what the notes still owe, for when waiting for the alarm is not the point.
   * The reader pressing this is also the one moment they can see why a
   * backfill is being held.
   */
  async FLUSH_QUEUE() {
    const sent = await flushQueue();
    const cards = await refreshCards().catch((err) => {
      console.warn(TAG, "卡片同步失敗:", err);
      return null;
    });
    const backfill = await fillInNotes().catch((err) => ({ filled: 0, left: 0, waiting: err.message }));
    return { ...sent, cards, backfill };
  },

  /** The slow half of opening a word; the card fills its definition slot later. */
  async DEFINE(payload) {
    const lemma = String(payload?.lemma ?? "").toLowerCase();
    if (!lemma) throw new Error("DEFINE needs a lemma");
    return lookup(lemma);
  },

  /**
   * What the word means in this sentence, from the local model (§8.2).
   *
   * Sent alongside DEFINE rather than after it, and without the dictionary's
   * answer: feeding the definition in made the model copy the first sense
   * instead of reading the sentence, and keeping them independent is what lets
   * the two run at once.
   *
   * The sense and nothing else. The popup leads with it and keeps the
   * dictionary folded away, so this is the one answer the reader waits for.
   * Asking for the sense alone measured 0.44s in node, against 0.89s with
   * collocations and 1.27s with examples as well; in the extension that full
   * request took 1.31-1.54s and landed nearly a second after the dictionary --
   * the two-stage opening the reader asked to be rid of. Collocations are now
   * generated when a word is actually added (noteEnrichment).
   */
  async ENRICH(payload) {
    const lemma = String(payload?.lemma ?? "").toLowerCase();
    if (!lemma) throw new Error("ENRICH needs a lemma");

    const settings = await readSettings();
    // `disabled` rather than a reason to show: a reader who has not turned this
    // on does not need a line about it on every word they open.
    if (!settings.llmEnabled) return { unavailable: true, disabled: true };

    const result = await enrich({
      lemma,
      sentence: payload?.sentence ?? null,
      ...llmTarget(settings),
      kind: "sense",
    });
    if (result.unavailable) return result;
    return { sense: result.sense, model: result.model };
  },

  /** Whether the chosen model is answering, and which ones can be picked. */
  async LLM_STATUS() {
    const settings = await readSettings();
    const target = llmTarget(settings);
    const { online, blocked, unauthorized, models: installed } = await probe(target);
    return {
      enabled: settings.llmEnabled,
      provider: target.provider,
      endpoint: settings.llmEndpoint,
      model: target.model,
      groqKeySet: Boolean(settings.groqApiKey),
      online,
      blocked,
      unauthorized: Boolean(unauthorized),
      installed,
    };
  },

  /** The options page's 「試一句」: proves the whole path with one real word. */
  async LLM_TRY(payload) {
    const target = llmTarget(await readSettings());
    const startedAt = Date.now();
    const result = await enrich({
      lemma: payload?.lemma ?? "overhaul",
      sentence:
        payload?.sentence ??
        "Carrying on with a much-needed economic overhaul does not preclude showing that he understands the difficulties.",
      ...target,
      model: payload?.model || target.model,
      // Never the fast path: the point is to exercise everything.
      kind: "full",
    });
    return { ...result, ms: Date.now() - startedAt };
  },

  /**
   * One answer from the post-reading screen (§4 layer 3).
   *
   * "會" lands in the same place as 「我認識」 and "不會" in the same place as an
   * Alt+click, but both get their own event type: the screen asks about words
   * the reader would otherwise never have looked at, so its answers carry
   * different information about the threshold than a click made while reading,
   * and §6.3 needs to weigh them separately.
   */
  async SCREEN_RESULT(payload) {
    const lemma = String(payload?.lemma ?? "").toLowerCase();
    if (!lemma) throw new Error("SCREEN_RESULT needs a lemma");
    const knows = payload?.knows === true;

    const { threshold } = await readSettings();
    await scoreBatch([lemma], threshold, payload?.url ?? null); // creates the row if new
    const row = await updateWord(lemma, (word) => ({
      ...word,
      manual_flag: knows ? "know" : "dontknow",
      state: knows ? "known" : "unknown",
      ...(knows ? { score: 0 } : {}),
    }));

    await appendEvent({
      lemma,
      article_id: articleId(payload?.url ?? ""),
      type: knows ? "screen_know" : "screen_dontknow",
      payload: {
        // A word met only inside links was asked about because it could not be
        // marked; a 不會 there says nothing about the threshold (§6.3).
        unmarkable: payload?.unmarkable === true,
        // The score the word was asked at. How 會 and 不會 split by score is
        // what the screen's floor (SCREEN_FLOOR in content/index.js) should
        // be set from; the score cannot be rebuilt afterwards, because it
        // depends on the threshold and the history at the time.
        score: Number.isFinite(payload?.score) ? Math.round(payload.score * 1000) / 1000 : null,
      },
    });

    return { lemma, manual_flag: row?.manual_flag ?? null };
  },

  /**
   * The post-reading screen's 不會 words, added to Anki when the panel closes
   * (§4, 3.7) -- the same way as a chip on the word card (queueAdd): held for
   * UNDO_MS so 「復原」 can take them back (UNDO_ADD), and finished by the
   * queue, so neither the close nor the rescan that turns the underlines to
   * "learning" waits on the model. What goes in now is what the panel had --
   * the sentence and the sense the reader saw.
   */
  async SCREEN_ADD(payload) {
    const words = Array.isArray(payload?.words) ? payload.words : [];
    const settings = await readSettings();
    const ids = [];
    const added = [];
    for (const word of words) {
      const lemma = String(word?.lemma ?? "").toLowerCase();
      if (!lemma) continue;
      const url = word.url ?? "";
      const source = {
        url,
        site: word.site ?? null,
        title: word.title ?? null,
        date: new Date().toISOString().slice(0, 10),
      };
      const context = word.context ?? null;
      // Which card (3.8, §4): the screen only asks about words with no card, so
      // this is nearly always the word's first. One added while reading and
      // not yet out of the candidates goes onto the latest of its cards.
      const existing = await liveCardsOf(lemma);
      const newCard = !existing.length;
      const card = newCard
        ? await createCard({ lemma, sense: word.sense ?? null, front: context?.text ?? null, front_word: word.word ?? lemma })
        : existing.at(-1);
      const row = await queueAdd({
        lemma,
        card,
        newCard,
        word: word.word ?? lemma,
        context,
        sense: senseFor(card, word.sense),
        source,
        settings,
        via: "screen",
      });
      ids.push(row.id);
      added.push({ id: row.id, lemma });
    }
    await queued(ids);
    return { queued: added };
  },

  /**
   * 「復原」 -- on the word card's toast and the screen's -- and a chip pressed
   * again on the word card (3.8): the adds go back, if they have not left yet.
   * A card only that add had made goes with it.
   */
  async UNDO_ADD(payload) {
    const ids = (Array.isArray(payload?.ids) ? payload.ids : []).filter(Number.isFinite);
    const taken = await takeBackPending(ids, sending);
    for (const row of taken) {
      await appendEvent({
        lemma: row.lemma,
        article_id: row.article_id ?? articleId(row.owed?.source?.url ?? ""),
        type: "add_anki_undo",
        payload: { via: payload?.via ?? "card", card: row.card_id, row: row.id, sentence: row.sentence ?? null },
      });
      await forgetUnsentCard(row.card_id);
    }
    await refreshBadge();
    return { undone: taken.map((row) => row.lemma) };
  },

  /** "我認識": rule 1 of §6.2, the one signal nothing else overrides. */
  async MARK_KNOWN(payload) {
    const lemma = String(payload?.lemma ?? "").toLowerCase();
    if (!lemma) throw new Error("MARK_KNOWN needs a lemma");

    const { threshold } = await readSettings();
    await scoreBatch([lemma], threshold, payload?.url ?? null);
    await updateWord(lemma, (row) => ({
      ...row,
      manual_flag: "know",
      state: "known",
      score: 0,
    }));
    await appendEvent({
      lemma,
      article_id: articleId(payload?.url ?? ""),
      type: "mark_known",
    });
    return { lemma, state: "known" };
  },

  /**
   * Undoes "我認識". Mis-clicks are inevitable, and without this the only way
   * back is the service worker console.
   *
   * The original mark_known event stays where it is -- §5.2 makes the table
   * append-only, and it did happen. The correction is recorded as its own
   * event, so a replay of the log arrives at the same answer as the store.
   */
  async MARK_UNKNOWN(payload) {
    const lemma = String(payload?.lemma ?? "").toLowerCase();
    if (!lemma) throw new Error("MARK_UNKNOWN needs a lemma");

    const row = await updateWord(lemma, (word) => ({
      ...word,
      manual_flag: null,
      state: "unseen",
    }));
    if (!row) return { lemma, state: null };

    await appendEvent({
      lemma,
      article_id: articleId(payload?.url ?? ""),
      type: "mark_unknown",
    });
    return { lemma, state: row.state };
  },

  /**
   * One `marked` event per lemma per article (spec §3.3, §5.2). Rereading the
   * same article adds nothing: exposure is counted per article, and events can
   * never be deleted to undo a double count.
   */
  async RECORD_MARKS(payload) {
    const marks = Array.isArray(payload?.marks) ? payload.marks : [];
    const article = articleId(payload?.url ?? "");
    const recorded = await recordExposure(article, marks);
    // After the exposure, not before: this article's own marks belong in the
    // window the rates are measured over.
    const calibration = await maybeCalibrate().catch((err) => {
      console.warn("[VocabReader] 校準失敗:", err.message);
      return null;
    });
    return { article_id: article, ...recorded, calibration };
  },

  /** Accepts a partial patch; unknown keys are ignored so storage stays clean. */
  async SET_SETTINGS(payload) {
    const patch = {};
    for (const key of Object.keys(SETTINGS_DEFAULTS)) {
      if (payload && key in payload) patch[key] = payload[key];
    }
    await chrome.storage.local.set(patch);
    return publicSettings(await readSettings());
  },
};

/**
 * Writes one card's fields into Anki, following §7.4's duplicate check.
 *
 * Shared by the button and by the queue, so a card that waited out an Anki
 * restart lands exactly as one added while Anki was open. Since 3.8 a word can
 * have a note per meaning, and the card says which:
 *
 *   - a card with a note: that note, merged into -- or, if the reader deleted
 *     it in Anki, made again;
 *   - the word's first card: a note already in Anki for the word is taken over
 *     (made before 3.8, or the local record lost), and only then one is added,
 *     with Anki's own duplicate check on as the second line of defence;
 *   - a card for another meaning of a word that has one: a new note that
 *     shares its Lemma with the others. Anki checks duplicates on the first
 *     field, so this is the one addNote that lets one through (constraint #4).
 *
 * The note id, and the sentence on the front with its meaning as they now
 * stand, go back on the card. Throws AnkiOffline when Anki is not there; the
 * caller decides what that means.
 */
const ensuredDecks = new Set();

async function applyToAnki({ lemma, card_id: cardId, fields, tags, deck }) {
  // Two AnkiConnect round trips that only ever need doing once per deck; on a
  // queue of seven words the repeats were most of the traffic.
  if (!ensuredDecks.has(deck)) {
    await ensureModel(deck);
    ensuredDecks.add(deck);
  }

  const card = await getCard(cardId);
  if (!card) throw new Error(`card ${cardId} for "${lemma}" is gone`);
  let noteId = card.note_id;
  let note = noteId != null ? await noteFields(noteId) : null;
  const others = (await cardsOf(lemma)).filter((other) => other.id !== cardId && other.note_id != null);

  if (!note && noteId == null && !others.length) {
    const found = await findNoteId(lemma);
    if (found != null) {
      noteId = found;
      note = await noteFields(found);
    }
  }

  let created = false;
  let updated = [];
  let result;
  if (note) {
    const changed = mergeFields(note.fields, fields);
    await updateNoteFields(noteId, changed);
    await addTags(noteId, tags.filter((tag) => !note.tags.includes(tag)));
    updated = Object.keys(changed);
    result = { ...note.fields, ...changed };
  } else {
    noteId = await addNote(fields, tags, deck, { allowDuplicate: others.length > 0 });
    created = true;
    result = fields;
  }

  await updateCard(cardId, (current) => ({ note_id: noteId, ...faceOver(current, cardFace(result)) }));
  // state stays derived: §6.2 rule 3 turns a note id into "learning" on its
  // own, and writing it here would fight rule 1 for a word marked known.
  await updateWord(lemma, (row) => ({ ...row, anki_note_id: noteId }));
  return { noteId, created, updated };
}

/**
 * Adding a word is the reader's latest word on it, and outranks an earlier
 * 「我認識」 (§6.2, 3.8). Rule 1 comes before rule 3, so without this the card
 * reaches Anki while the page goes on treating the word as known: no
 * underline, and a word card showing 已認識 above the card just made. Recorded
 * as a mark_unknown of its own, so a replay of the log arrives at the same
 * answer as the store.
 */
async function forgetKnown(lemma, url) {
  const word = (await getWords([lemma])).get(lemma);
  if (word?.manual_flag !== "know") return;
  await updateWord(lemma, (row) => ({ ...row, manual_flag: null, state: "unseen" }));
  await appendEvent({
    lemma,
    article_id: articleId(url),
    type: "mark_unknown",
    payload: { via: "add_anki" },
  });
}

/**
 * A card that never reached Anki, once nothing is on its way to it any more --
 * its queue row taken back (§5.7). It was never one of the word's cards.
 */
async function forgetUnsentCard(cardId) {
  const card = await getCard(cardId);
  if (!card || card.note_id != null) return;
  if ((await pendingCardIds()).has(cardId)) return;
  await deleteCard(cardId);
}

/**
 * Keeps `cards` true to the collection (§5.7): notes of ours that are not
 * recorded here yet are added -- those made before 3.8, or elsewhere -- cards
 * still missing the sentence and meaning they show get them, notes edited in
 * the last day are read again (a description the reader corrected in Anki
 * reaches the chip; 3.8), and cards whose note the reader deleted in Anki are
 * forgotten, unless a sentence is still queued for them (the queue makes the
 * note again). Read-only on Anki's side.
 *
 * Runs with the queue, when Anki answers; `words.anki_note_id` follows, so
 * rule 3 goes on meaning "this word has a card".
 */
async function syncCards() {
  const inAnki = new Set(await allNoteIds());
  const cards = await allCards();
  const waiting = await pendingCardIds();
  const touched = new Set();

  let removed = 0;
  for (const card of cards) {
    if (card.note_id == null || inAnki.has(card.note_id) || waiting.has(card.id)) continue;
    await deleteCard(card.id);
    touched.add(card.lemma);
    removed += 1;
  }

  const known = new Map(cards.filter((card) => card.note_id != null).map((card) => [card.note_id, card]));
  const incomplete = (card) => card.sense == null || card.front == null || card.front_word == null;
  const edited = new Set(await editedNoteIds());
  const toRead = [...inAnki].filter((id) => !known.has(id) || incomplete(known.get(id)) || edited.has(id));
  const faceOf = (card) => JSON.stringify([card?.sense ?? null, card?.front ?? null, card?.front_word ?? null]);
  let added = 0;
  let filled = 0;
  for (let at = 0; at < toRead.length; at += 100) {
    for (const [noteId, fields] of await notesFields(toRead.slice(at, at + 100))) {
      const face = cardFace(fields);
      const card = known.get(noteId);
      if (card) {
        const next = faceOver(card, face);
        if (faceOf(next) !== faceOf(card)) {
          await updateCard(card.id, () => next);
          filled += 1;
        }
        continue;
      }
      const lemma = lemmaOf(fields);
      if (!lemma) continue;
      await createCard({ lemma, note_id: noteId, ...face });
      touched.add(lemma);
      added += 1;
    }
  }

  // The word's pointer: one of its notes, or none once the last is gone.
  for (const lemma of touched) {
    const left = (await cardsOf(lemma)).filter((card) => card.note_id != null);
    await updateWord(lemma, (row) => ({ ...row, anki_note_id: left.at(-1)?.note_id ?? null }));
  }
  return { added, filled, removed };
}

/** The queue's depth, on the toolbar icon (T7). */
async function refreshBadge() {
  const count = await pendingCount();
  await chrome.action.setBadgeText({ text: count ? String(count) : "" });
  if (count) await chrome.action.setBadgeBackgroundColor({ color: "#b8912f" });
}

/**
 * Fills in what the card could not wait for, on the way out of the queue.
 *
 * ADD_TO_ANKI reads the dictionary cache and never blocks on it, which is
 * right -- a button press must not wait on Wiktionary. But 22 of the reader's
 * first 77 cards reached Anki with no definition at all, because a word queued
 * within a second of the card opening was queued before DEFINE came back, and
 * nothing ever went back for it. §8.3 says the definition merges in "next
 * time"; there is no next time unless the reader happens to click the word
 * again.
 *
 * The queue is the right place to repair that. It runs on an alarm, minutes
 * later, with nobody waiting: a lookup here costs no one anything, and the
 * collocations the model has produced since can come along too.
 *
 * `fetchDefinition: false` reads the cache instead -- an add the reader has
 * just made, which must not wait on Wiktionary. Either way a definition still
 * missing is reported as owed, unless the dictionary has said the word is not
 * in it, and the backfill fills it in later (3.7): a card no longer depends on
 * whether the dictionary happened to answer at the moment it was made.
 *
 * @returns {Promise<{ row, definitionOwed: boolean }>}
 */
async function filledIn(row, { fetchDefinition = true } = {}) {
  const fields = { ...row.fields };
  let definitionOwed = false;

  if (!fields.Definition?.trim()) {
    const entry = fetchDefinition
      ? await lookup(row.lemma).catch((err) => ({ unavailable: true, reason: err?.message }))
      : cached(row.lemma);
    const html = definitionHtml(entry);
    if (html) fields.Definition = html;
    else definitionOwed = !entry?.notFound;
  }

  if (!fields.Collocations?.trim() || !fields.Usage?.trim()) {
    const { model } = llmTarget(await readSettings());
    const stored = await getEnrichment(row.card_id, model);
    if (!fields.Collocations?.trim() && stored?.collocations?.length) {
      fields.Collocations = collocationsHtml(stored.collocations);
    }
    if (!fields.Usage?.trim() && stored?.usage) {
      fields.Usage = usageHtml(stored.usage);
    }
  }

  return { row: { ...row, fields }, definitionOwed };
}

/**
 * Rows on their way to Anki right now. Nothing else takes them: not a second
 * pass, not finishOwed, and not 「復原」 -- what is leaving is no longer the
 * reader's to take back.
 */
const sending = new Set();

/**
 * Rows whose model part finishOwed is asking for right now. Kept apart from
 * `sending`: such a row has not left, and 「復原」 must still take it back --
 * which, in the seconds right after a press, it nearly always is. A row taken
 * back meanwhile is simply not there for finishOwed to write into.
 */
const finishing = new Set();

/**
 * One add, queued (3.8). Every add goes this way -- a chip on the word card, a
 * 不會 on the screen -- and is held in the queue for UNDO_MS so 「復原」 can
 * take it back before anything reaches Anki. The note is built now from what
 * the reader saw: the sentence, and the sense beside it; the model's part is
 * asked for at once in the background (finishOwed), the definition on the way
 * out (filledIn), and whatever is still missing after that is filled in later
 * (fillInNotes) -- so the card is the same whether or not the model and the
 * dictionary were answering. Recorded as an add_anki event naming its row and
 * its sentence: how the word card later shows where the sentence went
 * (addsFor).
 */
async function queueAdd({ lemma, card, newCard, word, context, sense, source, settings, via = null }) {
  const url = source.url;
  const sentence = context?.text ?? null;
  const fields = buildFields({
    lemma,
    word,
    // Cache only: a press never waits on Wiktionary. DEFINE was sent the
    // moment the card opened and has usually landed; when it has not, the way
    // out of the queue looks it up.
    entry: cached(lemma),
    sense,
    plain: "",
    collocations: [],
    usage: null,
    context,
    source,
    recall: settings.recallCard,
  });
  const row = await enqueue({
    lemma,
    card_id: card.id,
    new_card: newCard,
    article_id: articleId(url),
    sentence,
    fields,
    tags: tagsFor(source),
    deck: deckFor(url),
    owed: { word, context, sense, source },
    not_before: Date.now() + UNDO_MS,
  });
  await appendEvent({
    lemma,
    article_id: articleId(url),
    type: "add_anki",
    payload: {
      queued: true,
      card: card.id,
      new_card: newCard,
      row: row.id,
      sentence,
      ...(via ? { source: via } : {}),
    },
  });
  return row;
}

/**
 * The sense an add carries: the card's own description when it has one (§7.1,
 * 3.8), and only otherwise the sense shown beside this sentence. A card not in
 * Anki yet is made from whichever of its rows leaves first, so a row carrying
 * this sentence's wording would make the card under a description the reader
 * never saw on its chip. It is also what the model keeps to when it builds the
 * plain word and the alternatives for this sentence -- the card's meaning.
 */
function senseFor(card, shown) {
  return card?.sense?.zh || card?.sense?.en ? card.sense : (shown ?? null);
}

/**
 * After a press has queued its rows: the badge, a look at the queue once they
 * may leave rather than at the next five-minute tick, and the model's part
 * now, while the model is most likely running -- not when Anki next opens,
 * which may be a day later with Ollama closed. Not awaited: the reader's card
 * has closed and nothing waits for it, and whatever is not finished here the
 * queue finishes on the way out.
 */
async function queued(ids) {
  await refreshBadge();
  if (!ids.length) return;
  chrome.alarms.create(QUEUE_RETRY_ALARM, { delayInMinutes: 0.5 });
  finishOwed(ids).catch((err) => console.warn(TAG, "預先補寫失敗:", err));
}

/**
 * The one way out of the queue (3.7): the model's part if it is still owed,
 * the definition, then Anki -- and a note of what it still went without, which
 * fillInNotes fills in once it can. So a card ends up the same whether the
 * model and the dictionary were answering when it was made.
 */
async function sendPending(row) {
  const settings = row.owed ? await readSettings() : null;
  const { fields, waiting } = await queuedEnrichment(settings, row);
  const { row: ready, definitionOwed } = await filledIn({ ...row, fields });
  const result = await applyToAnki(ready);
  await dropPending(row.id);
  if (waiting || definitionOwed) await addBackfill(row.card_id, row.lemma);
  return result;
}

/**
 * Adds finished ahead of the queue (queueAdd): the model's part written into
 * the waiting row, merged into the row as it is now. A row the model cannot
 * answer for keeps its `owed`, and the way out tries again.
 */
async function finishOwed(ids) {
  if (!ids.length) return;
  const settings = await readSettings();
  for (const id of ids) {
    if (sending.has(id) || finishing.has(id)) continue;
    const row = (await pendingRows()).find((candidate) => candidate.id === id);
    if (!row?.owed) continue;
    finishing.add(id);
    try {
      const { fields, waiting } = await queuedEnrichment(settings, row);
      if (waiting) continue;
      await updatePending(id, (current) => ({
        fields: { ...current.fields, ...mergeFields(current.fields, fields) },
        owed: undefined,
      }));
    } finally {
      finishing.delete(id);
    }
  }
}

/**
 * Sends everything waiting, oldest first.
 *
 * Stops at the first sign that Anki has gone away again rather than burning a
 * retry on every remaining row for the same reason. Anything that fails for its
 * own reasons counts one retry and is retired after MAX_RETRIES, so a single
 * malformed row cannot block the queue for ever.
 *
 * One pass at a time: a pass under way is joined, not repeated. The alarm, the
 * worker waking and 「立即送出佇列」 can all ask at once, and since 3.8 a card
 * can have several rows -- two passes could each send one of a new card's rows
 * before either had the note id back, and make the card twice.
 */
let flushing = null;
function flushQueue() {
  flushing ??= flushOnce().finally(() => {
    flushing = null;
  });
  return flushing;
}

async function flushOnce() {
  const rows = await pendingRows();
  if (!rows.length) {
    await refreshBadge();
    return { sent: 0, left: 0 };
  }
  if (!(await isReachable())) return { sent: 0, left: rows.length };

  // An add waits out its chance to be taken back (UNDO_MS); a row something
  // else is already sending or finishing is left to it.
  const now = Date.now();
  const due = rows.filter((row) => !(row.not_before > now) && !sending.has(row.id) && !finishing.has(row.id));

  let sent = 0;
  for (const row of due) {
    sending.add(row.id);
    try {
      await sendPending(row);
      sent += 1;
    } catch (err) {
      if (err instanceof AnkiOffline) break;
      const failed = await failPending(row.id);
      console.warn(TAG, `queued "${row.lemma}" failed (${failed?.retries}):`, err.message);
    } finally {
      sending.delete(row.id);
    }
  }

  await refreshBadge();
  if (sent) await scheduleSync();

  const left = await pendingCount();
  if (sent || left) console.log(TAG, `queue: sent ${sent}, ${left} left`);

  // A pass that ends with work still waiting means it was cut short -- the
  // worker was suspended, or Anki stopped answering part way. Come back in a
  // minute rather than sitting on it until the five minute alarm.
  if (left) chrome.alarms.create(QUEUE_RETRY_ALARM, { delayInMinutes: 1 });

  return { sent, left };
}

/**
 * Whether Anki answered recently.
 *
 * Cached twice over. In memory, because the card asks on every word opened and
 * the answer does not change between two clicks. And in session storage,
 * because the service worker dies every thirty seconds and the alternative is
 * probing a possibly-closed port again on the next word -- which costs a second
 * or two and is very likely to produce the answer we already had.
 */
const REACH_KEY = "ankiReachable";
const REACH_TTL_MS = 30000;
let reachedAt = 0;
let reachedValue = false;

async function ankiReachable() {
  if (Date.now() - reachedAt < REACH_TTL_MS) return reachedValue;
  reachedValue = await isReachable();
  reachedAt = Date.now();
  await chrome.storage.session.set({ [REACH_KEY]: { online: reachedValue, at: reachedAt } });
  return reachedValue;
}

/** Fires a minute after the last card was added; see SETTINGS_DEFAULTS. */
const SYNC_ALARM = "anki-sync";
const SYNC_DELAY_MINUTES = 1;

/**
 * Asks for one sync, later.
 *
 * Syncing on every add means a floating Anki tooltip over the article for every
 * word, which is worse than the delay it buys. Recreating an alarm of the same
 * name replaces the pending one, so a run of additions collapses into a single
 * sync a minute after the reader stops.
 */
async function scheduleSync() {
  const { syncAfterAdds } = await readSettings();
  if (!syncAfterAdds) return;
  chrome.alarms.create(SYNC_ALARM, { delayInMinutes: SYNC_DELAY_MINUTES });
}

/** §7.6 asks for a ping every five minutes while anything is waiting. */
const QUEUE_ALARM = "anki-queue";
/** One-off follow-up for a pass that did not get to the end of the queue. */
const QUEUE_RETRY_ALARM = "anki-queue-retry";
/**
 * How long an add waits before it may leave the queue (3.8; the screen's since
 * 3.7). The toast offers 「復原」 for ten seconds (popup.js, screen.js); a
 * little longer here, so a click at the last moment still finds the rows.
 */
const UNDO_MS = 15000;
chrome.alarms.create(QUEUE_ALARM, { periodInMinutes: 5 });

/**
 * Notes that reached Anki without the model's part or the dictionary's, filled
 * in now that they may be back (§5.6, §8.2, backfill.js).
 *
 * Runs after the queue, so a word that was waiting for Anki has its note by the
 * time this looks for it -- and only on the alarm and at browser start, never
 * when the worker wakes for a click, so filling in a backlog does not compete
 * with a sense the popup is waiting for.
 */
async function fillInNotes() {
  const result = await backfillNotes(await readSettings());
  const { filled, left, waiting } = result;
  if (filled) {
    console.log(TAG, `補寫：${filled} 張卡補上了缺的欄位${left ? `，還有 ${left} 個字在等` : ""}`);
    await scheduleSync();
  } else if (left && waiting) {
    console.log(TAG, `補寫：${left} 個字還缺欄位（${waiting}）`);
  }
  return result;
}

/**
 * The card sync (§5.7), when Anki answers. After the queue, so the notes just
 * sent are already on their cards; before the backfill, which finds each note
 * through its card.
 */
async function refreshCards() {
  if (!(await ankiReachable())) return null;
  const result = await syncCards();
  if (result.added || result.filled || result.removed) {
    console.log(
      TAG,
      `卡片同步：新記下 ${result.added} 張、更新 ${result.filled} 張的意思或正面那一句、拿掉 ${result.removed} 張`
    );
  }
  return result;
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === SYNC_ALARM) sync();
  if (alarm.name === QUEUE_ALARM || alarm.name === QUEUE_RETRY_ALARM) {
    flushQueue()
      .catch((err) => console.warn(TAG, err))
      .then(refreshCards)
      .catch((err) => console.warn(TAG, "卡片同步失敗:", err))
      .then(fillInNotes)
      .catch((err) => console.warn(TAG, "補寫失敗:", err));
  }
});

// Opening the browser is as good a moment as any to see whether Anki came back.
chrome.runtime.onStartup.addListener(() => {
  flushQueue()
    .catch(() => {})
    .then(refreshCards)
    .catch(() => {})
    .then(fillInNotes)
    .catch(() => {});
});

// The worker restarts constantly, so the badge has to be told what it means
// again every time.
refreshBadge().catch(() => {});

// A best-effort flush, not a guaranteed one: work begun outside an event
// handler can be cut off when the worker is suspended, which is exactly what a
// half-drained queue looks like. Whatever it does not finish is still queued,
// and the retry alarm above picks it up.
flushQueue().catch(() => {});

async function dispatch(message, sender) {
  const { type, payload } = message ?? {};
  const handler = HANDLERS[type];
  if (!handler) {
    return { ok: false, error: `unknown message type: ${String(type)}` };
  }
  const startedAt = performance.now();
  try {
    const data = await handler(payload, sender);
    return {
      ok: true,
      data,
      timing: {
        handler: performance.now() - startedAt,
        sinceWorkerStart: Date.now() - workerStartedAt,
      },
    };
  } catch (err) {
    console.error(TAG, `${type} failed`, err);
    return { ok: false, error: err?.message ?? String(err) };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Handlers are async, so the message channel has to stay open until dispatch
  // settles -- that is what the unconditional `true` below buys us.
  dispatch(message, sender).then(sendResponse);
  return true;
});

// There is no default_popup, so a click would otherwise do nothing. The badge
// that T7 puts on this icon is unaffected.
chrome.action.onClicked.addListener(() => {
  chrome.runtime.openOptionsPage();
});

console.log(TAG, "service worker ready");
