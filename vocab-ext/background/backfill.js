/**
 * What the local model contributes to a note (§8.2): the sense, the plain
 * word for card 2's front, the collocations, and the pattern and alternatives
 * for card 2's back -- given when a word is added, and, when they could not be
 * given then, filled in once the model can.
 *
 * The second half exists because "the next time the word is added" is not a
 * plan. The spec used to leave a note with no sense until the reader happened
 * to add the same word again, which is exactly how 22 of the reader's first 77
 * cards went without a definition before the queue learnt to fetch one. Most
 * words are added once. So a word added while the model was off, unreachable
 * or too slow is remembered in `backfill` (§5.6), and filled in on the queue's
 * alarm once both Anki and the model answer.
 *
 * The dictionary's definition is filled in the same way (3.7): a note sent
 * before the dictionary answered -- an add that found Anki open reads only the
 * cache -- or while Wiktionary was refusing us is remembered too, and needs
 * only the dictionary, not the model, to be finished.
 *
 * Settings come in as an argument: this file never reads chrome.storage, which
 * keeps background.js the one place that does (§2) and lets node run all of it.
 */

import {
  backfillRows,
  dropBackfill,
  failBackfill,
  getCard,
  getEnrichment,
  pendingCardIds,
  putEnrichment,
  updateCard,
} from "./db.js";
import { isReachable, noteFields, updateNoteFields } from "./anki.js";
import {
  buildFields,
  cardFace,
  collocationsHtml,
  faceOver,
  definitionHtml,
  frontContext,
  mergeFields,
  recallFromContext,
  senseFields,
  senseHtml,
  usageHtml,
} from "./card.js";
import { lookup } from "./dict.js";
import { enrich, probe, llmTarget } from "./llm.js";

/**
 * How long adding a word may wait for the model.
 *
 * Nobody watches this wait -- the popup closed and the mark turned teal the
 * moment the button was pressed -- but the toast does, and a closed or wedged
 * Ollama must not hold a card for llm.js's thirty seconds. Five covers what is
 * worth waiting for: the full request runs about 2.1s warm (§8.2), and a
 * model that had been unloaded adds 2.3s of loading on top.
 */
export const NOTE_LLM_WAIT_MS = 5000;

const has = (value) => Boolean(String(value ?? "").trim());

/**
 * What the model has stored about a card: its collocations and its usage,
 * which belong to the card's meaning and are generated once (§5.4). A row
 * written before card 2 existed has no `usage` key at all, which is how it is
 * told apart from a card the model had no usage for: the former is asked
 * again, the latter is settled.
 */
function wordParts(stored) {
  const complete = Boolean(stored?.collocations?.length) && stored != null && "usage" in stored;
  return { complete, collocations: stored?.collocations ?? [], usage: stored?.usage ?? null };
}

/**
 * The sense, plain word, collocations and usage a note should carry, and
 * whether it is going to Anki short of them.
 *
 * The sense is the one the popup showed whenever there is one: that is what the
 * reader read, and the model words the same sense differently from run to run.
 * The parts that go with the meaning come from the store and are generated --
 * once per card per model -- only when a card is actually added to, so the
 * many words opened and never kept cost the GPU nothing, and a word's second
 * meaning gets its own rather than the first's (3.8). The plain word belongs
 * to the sentence, so every add with a sentence asks the model for it: the
 * full request when the card's parts are still owed, the sentence request
 * otherwise (§8.2).
 *
 * If the model does not answer in time the note is built without any of it
 * and the request carries on regardless, storing the card's parts for
 * backfillNotes to pick up. A model that answered with no plain word is not
 * owed one: that is its answer, and the card keeps its gap.
 *
 * @returns {{ sense, plain, collocations, usage, waiting }} `waiting` means the
 *          model owed this note something and did not deliver: the caller
 *          records the card in `backfill`.
 */
export async function noteEnrichment(
  settings,
  { cardId, lemma, sentence, surface = null, sense: shownSense = null, waitMs = NOTE_LLM_WAIT_MS }
) {
  const { llmEnabled } = settings;
  const target = llmTarget(settings);
  const stored = wordParts(await getEnrichment(cardId, target.model));
  const known = {
    sense: shownSense,
    plain: "",
    collocations: stored.collocations,
    usage: stored.usage,
    waiting: false,
  };

  if (!sentence) return known; // nothing to ask with
  // Switched off: owed all the same, so that switching it back on fills these in.
  if (!llmEnabled) return { ...known, waiting: true };

  const kind = stored.complete ? "sentence" : "full";
  // The sense the popup showed goes along, so the plain word and the
  // alternatives are built for the sense that is on the card. Measured: the
  // full request on its own picked 制裁 for "voted to sanction the deal" in 4
  // runs of 6, while the popup's request had said 核准 6 times of 6.
  const request = enrich({
    lemma,
    sentence,
    surface,
    sense: shownSense,
    ...target,
    kind,
  })
    .then(async (result) => {
      if (!result.unavailable && kind === "full") {
        await putEnrichment({
          card_id: cardId,
          lemma,
          model: target.model,
          collocations: result.collocations,
          usage: result.usage,
        });
      }
      return result;
    })
    .catch((err) => ({ unavailable: true, reason: err?.message ?? "enrichment failed" }));
  const timeout = new Promise((resolve) => setTimeout(resolve, waitMs, null));

  const result = await Promise.race([request, timeout]);
  if (!result || result.unavailable) return { ...known, waiting: true };
  return {
    sense: shownSense ?? result.sense,
    plain: result.plain,
    collocations: stored.complete ? stored.collocations : result.collocations,
    usage: stored.complete ? stored.usage : result.usage,
    waiting: false,
  };
}

/**
 * The model's part for a queued add that was left to the queue to finish --
 * the post-reading screen's 不會 words (§4, 3.7), queued when the panel
 * closes with only what the panel had.
 *
 * Asked on the way out rather than at the close: a panel with four 不會 in it
 * would otherwise hold its rescan for four model answers, eight seconds, before
 * the underlines could turn to "learning". Nobody waits on the queue. The note
 * is rebuilt from the recipe with what the model gives and merged into the
 * row's fields under §7.1's rules -- the same sentence, so a sense the panel
 * showed is kept and card 2's gap becomes the plain word -- which also keeps
 * anything a later add by hand merged into the row. The definition is left to
 * filledIn, which fetches it for every queued row. A model that cannot answer
 * now is reported as `waiting`, and the note goes to Anki without it and is
 * filled in later (backfillNotes), so it ends up the same card either way.
 *
 * @returns {Promise<{ fields: Object, waiting: boolean }>}
 */
export async function queuedEnrichment(settings, row) {
  if (!row?.owed) return { fields: row?.fields ?? {}, waiting: false };
  const { word = null, context = null, sense: shown = null, source = null } = row.owed;
  const parts = await noteEnrichment(settings, {
    cardId: row.card_id,
    lemma: row.lemma,
    sentence: context?.text ?? null,
    surface: word,
    sense: shown,
  });
  const rebuilt = buildFields({
    lemma: row.lemma,
    word: word ?? row.lemma,
    entry: null,
    sense: parts.sense,
    plain: parts.plain,
    collocations: parts.collocations,
    usage: parts.usage,
    context,
    source,
    recall: settings.recallCard,
  });
  return { fields: { ...row.fields, ...mergeFields(row.fields, rebuilt) }, waiting: parts.waiting };
}

/**
 * How many notes one pass fills in.
 *
 * Small on purpose. Ollama answers one request at a time, and the pass runs on
 * an alarm that pays no attention to whether the reader is clicking words:
 * three full answers are about six seconds of the model, which a sense the
 * popup is waiting for could otherwise spend queued behind a backlog. The rest
 * wait five minutes for the next alarm; nobody is reviewing them before then.
 */
export const BACKFILL_BATCH = 3;

let running = null;

/**
 * Fills in the notes that went to Anki without the model's part or the
 * dictionary's.
 *
 * Anki has to answer for anything to happen. Beyond that each part waits on its
 * own source: the definition on the dictionary, the rest on the model switched
 * on and Ollama serving it. A word waiting only on a source that is not
 * answering is passed over and nothing is counted against it -- being switched
 * off or closed is not a failure of that word. A pass already under way is
 * joined rather than repeated, so two alarms firing together cannot generate
 * twice.
 *
 * `batch` caps the words a pass asks anyone about -- the model, or Wiktionary,
 * which throttles hard -- not the words it looks at: a word waiting on a model
 * that is off costs nothing to pass over, and must not keep a definition
 * behind it waiting.
 *
 * @returns {Promise<{ filled: number, left: number, waiting?: string }>}
 *          `waiting` names what the words still waiting are held up by, when
 *          it is something other than their turn.
 */
export function backfillNotes(settings, { batch = BACKFILL_BATCH } = {}) {
  running ??= fillNotes(settings, batch).finally(() => {
    running = null;
  });
  return running;
}

async function fillNotes(settings, batch) {
  const rows = await backfillRows();
  if (!rows.length) return { filled: 0, left: 0 };
  const held = (waiting) => ({ filled: 0, left: rows.length, waiting });

  // A card still queued has no note yet, or one with a sentence still to come.
  // The queue is sent before this runs, so it is only still queued when Anki
  // is not answering.
  const queued = await pendingCardIds();
  const ready = rows.filter((row) => !queued.has(row.card_id));
  if (!ready.length) return held("還在佇列裡");
  if (!(await isReachable())) return held("Anki 沒開");
  const model = await modelFor(settings);

  let filled = 0;
  let asked = 0;
  for (const row of ready) {
    if (asked >= batch) break;
    const result = await fillNote(row, model);
    if (result.asked) asked += 1;
    if (result.outcome === "filled") filled += 1;
    // One unusable answer is enough for this pass: the next word would most
    // likely sit through the same timeout.
    if (result.outcome === "failed") break;
  }
  const left = (await backfillRows()).length;
  return { filled, left, ...(left && !model.running ? { waiting: model.why } : {}) };
}

/** Whether the model can be asked now -- and its name either way, for the store. */
async function modelFor(settings) {
  const target = llmTarget(settings);
  const off = (why) => ({ ...target, name: target.model, running: false, why });
  if (!settings.llmEnabled || !target.model) return off("模型沒開");
  const served = await probe(target);
  if (served.unauthorized) return off("Groq 金鑰沒有設定或無效");
  if (!served.online || served.blocked) return off("模型連不上");
  if (!served.models.includes(target.model)) return off(`模型 ${target.model} 沒有安裝`);
  return { ...target, name: target.model, running: true };
}

/**
 * One card's note, filled in where it is still empty.
 *
 * Empty is the only thing filled -- and, for card 2's front, a gap. A sense or
 * usage the reader has typed are theirs (constraint #3), and a later add with
 * the model running may have filled a field already; either way there is
 * nothing left to do. A front with no Recall at all is a note added with card 2
 * switched off, and is not given one now. The model's part is merged through
 * mergeFields with the note's own front sentence as the arriving context, so it
 * lands under exactly the rules §7.1 already applies: the front sentence again,
 * filled if empty.
 *
 * The definition is the dictionary's and needs no model. "Not in Wiktionary"
 * is an answer and settles it; no answer yet leaves it owed. The model's part
 * is asked for only while the model is running, and is otherwise left owed.
 * The card stops waiting once nothing is owed.
 *
 * @returns {Promise<{ outcome: "filled" | "nothing" | "gone" | "waiting" | "failed", asked: boolean }>}
 *          `asked`: the dictionary or the model was asked something.
 */
async function fillNote({ card_id: cardId, lemma }, model) {
  const note = await findNote(cardId);
  if (!note) {
    // Deleted in Anki since, or never made it there. Nothing to fill.
    await dropBackfill(cardId);
    return { outcome: "gone", asked: false };
  }
  const { fields } = note;
  const front = frontContext(fields);
  const need = {
    definition: !has(fields.Definition),
    sense: !has(fields.Sense),
    recall: /class="recall blank"/.test(String(fields.Recall ?? "")),
    collocations: !has(fields.Collocations),
    usage: !has(fields.Usage),
  };
  const changed = {};
  let asked = false;

  let definitionOwed = false;
  if (need.definition) {
    asked = true;
    const entry = await lookup(lemma).catch((err) => ({ unavailable: true, reason: err?.message }));
    const html = definitionHtml(entry);
    if (html) changed.Definition = html;
    else definitionOwed = Boolean(entry?.unavailable);
  }

  // The card's parts may have arrived since -- a slow answer that finished
  // after its note was built -- and then need no second request. Without a
  // front sentence there is nothing to ask the model with.
  const stored = wordParts(await getEnrichment(cardId, model.name));
  const askWord = (need.collocations || need.usage) && !stored.complete;
  const askSentence = need.sense || need.recall;
  const fromStore = (need.collocations || need.usage) && stored.complete;
  const modelPart = Boolean(front) && (askWord || askSentence || fromStore);

  let modelOwed = false;
  let result = null;
  if (modelPart && (askWord || askSentence)) {
    if (!model.running) {
      modelOwed = true;
    } else {
      asked = true;
      const kind = askWord ? "full" : "sentence";
      result = await enrich({
        lemma,
        sentence: front.text,
        surface: front.word,
        // A sense already on the card is kept to; only a card with none lets
        // the model choose.
        sense: need.sense ? null : senseFields(fields.Sense),
        provider: model.provider,
        endpoint: model.endpoint,
        apiKey: model.apiKey,
        model: model.name,
        kind,
      });
      if (result.unavailable) {
        // What the dictionary gave still goes on the card.
        if (Object.keys(changed).length) await updateNoteFields(note.id, changed);
        await failBackfill(cardId);
        return { outcome: "failed", asked };
      }
      if (kind === "full") {
        await putEnrichment({
          card_id: cardId,
          lemma,
          model: model.name,
          collocations: result.collocations,
          usage: result.usage,
        });
      }
    }
  }
  if (modelPart && (result || fromStore)) {
    const parts = stored.complete ? stored : { collocations: result?.collocations ?? [], usage: result?.usage ?? null };
    Object.assign(
      changed,
      mergeFields(fields, {
        Contexts: front.html,
        Sense: need.sense && result ? senseHtml(result.sense) : "",
        Recall: need.recall && result ? recallFromContext(front.html, result.plain ?? "") : "",
        Collocations: need.collocations ? collocationsHtml(parts.collocations) : "",
        Usage: need.usage ? usageHtml(parts.usage) : "",
      })
    );
  }

  const filledSomething = Object.keys(changed).length > 0;
  if (filledSomething) {
    await updateNoteFields(note.id, changed);
    // The word card's chip shows the meaning this just gave the note, rather
    // than waiting for the next card sync (§5.7).
    await updateCard(cardId, (current) => faceOver(current, cardFace({ ...fields, ...changed })));
  }
  const owed = definitionOwed || modelOwed;
  if (!owed) await dropBackfill(cardId);
  return { outcome: filledSomething ? "filled" : owed ? "waiting" : "nothing", asked };
}

/**
 * The card's note. No search by the word: a word can have several notes now
 * (§7.4), and which one this is was settled when the card was sent -- the
 * note id is on the card. A card with none never reached Anki.
 */
async function findNote(cardId) {
  const card = await getCard(cardId);
  if (card?.note_id == null) return null;
  const note = await noteFields(card.note_id);
  return note ? { id: card.note_id, fields: note.fields } : null;
}
