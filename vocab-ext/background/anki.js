/**
 * AnkiConnect (spec §7).
 *
 * Everything that speaks to Anki goes through invoke(). AnkiConnect answers
 * every request with 200 and puts failures in the body, so the error handling
 * that matters happens here rather than at the HTTP layer.
 *
 * One rule outranks the rest: this file never reschedules anything. There is no
 * call to forgetCards, no card action of any kind. Adding a sentence to a word
 * met again must not cost the reader the interval they have earned on it
 * (§7.4).
 */

const ENDPOINT = "http://localhost:8765";
const API_VERSION = 6;
const TIMEOUT_MS = 5000;
/**
 * Reachability gets its own, much shorter deadline. On Windows a refused
 * connection to localhost takes about 2.2 seconds to come back, and a local
 * service that has not answered in under a second is not going to.
 */
const PROBE_TIMEOUT_MS = 800;

export const MODEL = "VocabReader";
export const DECK_ROOT = "Reading";
export const DECK_DEFAULT = `${DECK_ROOT}::Other`;

/**
 * Which subdeck an article belongs in (§7.3). The deck tree exists so that the
 * daily new-card limit can be set once on the parent while the Economist stays
 * separable from everything else.
 */
export function deckFor(url) {
  try {
    const host = new URL(url).hostname;
    if (host.endsWith("economist.com")) return `${DECK_ROOT}::Economist`;
  } catch {
    // No usable URL: the default deck is the honest place for it.
  }
  return DECK_DEFAULT;
}

export const FIELDS = [
  "Lemma",
  "Word",
  /**
   * What the word means in the sentence it was read in (§7.1, §8.4). Its own
   * field rather than a line inside Contexts: the back hides the first context
   * because the front already showed it, and a sense tucked in there would be
   * hidden along with it.
   */
  "Sense",
  "Definition",
  "Contexts",
  "Collocations",
  /**
   * Card 2 「換句話說」 (§7.2): the frame the word takes and two or three
   * alternatives with what tells them apart, on the back of both cards; and
   * the front of card 2 -- the front sentence with the reader's own everyday
   * word in place of the one they read, or a gap. Card 2 is made from Recall,
   * so a note with it empty has no card 2: that is how the setting switches
   * the card off for new notes without deleting anything.
   */
  "Usage",
  "Recall",
  "Sources",
];

/**
 * Fields this note type used to have.
 *
 * `Family` was declared in 1.6 and never filled: computing a word family needs
 * either a stemmer we do not have or an LLM, and the LLM got all three tries
 * wrong when it was finally measured. The reader does not want it either, so
 * the field goes rather than sitting on every card as a promise we are not
 * keeping.
 */
const RETIRED_FIELDS = ["Family"];

/** Thrown when Anki is not reachable, so T7 can tell it apart and queue. */
export class AnkiOffline extends Error {
  constructor(reason) {
    super(`AnkiConnect unreachable: ${reason}`);
    this.name = "AnkiOffline";
  }
}

export async function invoke(action, params = {}, timeoutMs = TIMEOUT_MS) {
  let response;
  try {
    response = await fetch(ENDPOINT, {
      method: "POST",
      body: JSON.stringify({ action, version: API_VERSION, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new AnkiOffline(err?.name === "TimeoutError" ? "timed out" : (err?.message ?? "no route"));
  }
  if (!response.ok) throw new AnkiOffline(`HTTP ${response.status}`);

  const body = await response.json();
  if (body?.error) throw new Error(`AnkiConnect: ${body.error}`);
  return body?.result;
}

export async function isReachable() {
  try {
    await invoke("version", {}, PROBE_TIMEOUT_MS);
    return true;
  } catch {
    return false;
  }
}

/** Front of card 1: the first context sentence, no definition (§7.2). */
const FRONT = `<div class="front">{{Contexts}}</div>`;

const BACK = `{{FrontSide}}
<hr id="answer">
<div class="lemma">{{Lemma}}</div>
{{#Sense}}<div class="section gloss">{{Sense}}</div>{{/Sense}}
{{#Definition}}<div class="section">{{Definition}}</div>{{/Definition}}
{{#Collocations}}<div class="section colloc"><span class="label">搭配詞</span>{{Collocations}}</div>{{/Collocations}}
{{#Usage}}<div class="section usage-block"><span class="label">句型與相近的字</span>{{Usage}}</div>{{/Usage}}
{{#Contexts}}<div class="section rest">{{Contexts}}</div>{{/Contexts}}
{{#Sources}}<div class="sources">{{Sources}}</div>{{/Sources}}`;

/**
 * Card 2 「換句話說」 (§7.2), for the reader's own writing: the front is the
 * same sentence as card 1's with the word they would have reached for -- or a
 * gap -- and the Chinese sense as the cue; the back is the word they read,
 * back in its sentence, with its frame and the alternatives.
 *
 * The whole front sits inside {{#Recall}}: Anki makes no card from a front
 * that renders empty, so a note with no Recall has no card 2 and nothing has
 * to be deleted to switch the card off (§7.2). No script in the template --
 * the front is a stored field, so it renders the same on AnkiMobile as here.
 */
const RECALL_FRONT = `{{#Recall}}<div class="recall-front">
{{#Sense}}<div class="gloss">{{Sense}}</div>{{/Sense}}
{{Recall}}
<div class="ask">換一個更精準的字</div>
</div>{{/Recall}}`;

const RECALL_BACK = `{{FrontSide}}
<hr id="answer">
<div class="recall-answer">
<div class="lemma">{{Lemma}}</div>
<div class="front">{{Contexts}}</div>
{{#Sense}}<div class="section gloss">{{Sense}}</div>{{/Sense}}
{{#Usage}}<div class="section usage-block"><span class="label">句型與相近的字</span>{{Usage}}</div>{{/Usage}}
{{#Collocations}}<div class="section colloc"><span class="label">搭配詞</span>{{Collocations}}</div>{{/Collocations}}
</div>`;

const CARDS = [
  { name: "語境識義", front: FRONT, back: BACK },
  { name: "換句話說", front: RECALL_FRONT, back: RECALL_BACK },
];

const CSS = `.card {
  font-family: Georgia, "Times New Roman", serif;
  font-size: 19px;
  line-height: 1.6;
  color: #17161a;
  background: #fdfcf9;
  text-align: left;
  padding: 18px 20px;
}
/* The front shows one sentence: later contexts live in the same field and are
   hidden until the answer. */
.front { font-size: 22px; }
.front .ctx ~ .ctx { display: none; }
.lemma { font-size: 24px; font-weight: 700; margin: 10px 0 4px; }
.section { margin-top: 12px; }
.pos {
  display: block; font-size: 12px; letter-spacing: .07em; text-transform: uppercase;
  color: #a08a3c; font-family: system-ui, sans-serif;
}
.sense { display: block; margin: 2px 0 6px; font-size: 17px; }
/* The sense this sentence uses, above the dictionary's list of all of them. */
.gloss .zh {
  display: block; font-size: 20px; font-weight: 600; color: #8a6d1f;
  font-family: system-ui, "Microsoft JhengHei", sans-serif;
}
.gloss .en { display: block; font-size: 15px; color: #5d584f; margin-top: 3px; }
.colloc { font-size: 16px; color: #4a463e; }
/* Collocations are set apart by shape, not by size or colour: a smaller,
   greyer paragraph read as more definition and got skipped. */
.colloc .label, .usage-block .label {
  display: block; font-size: 12px; letter-spacing: .07em;
  color: #a08a3c; font-family: system-ui, "Microsoft JhengHei", sans-serif;
  margin-bottom: 4px;
}
.colloc .chip {
  display: inline-block; margin: 0 6px 6px 0; padding: 3px 10px;
  border: 1px solid #ddd6c4; border-radius: 999px; background: #f6f2e8;
  font-size: 15px; color: #4a463e;
}
/* The frame the word takes, then the alternatives: word first, its note in
   the smaller face beside it. */
.usage { font-size: 16px; color: #4a463e; }
.usage .pattern {
  display: block; margin-bottom: 4px; font-size: 15px; color: #17161a;
  font-family: ui-monospace, Consolas, monospace;
}
.usage .alt { display: block; margin-top: 3px; }
.usage .alt b { font-weight: 600; color: #17161a; }
.usage .alt .note {
  margin-left: 8px; font-size: 14px; color: #7d786e;
  font-family: system-ui, "Microsoft JhengHei", sans-serif;
}
/* The sentence already shown on the front is not worth repeating. */
.rest .ctx:first-child { display: none; }
.rest .ctx { font-size: 16px; color: #4a463e; margin-top: 6px; }
.sources { margin-top: 16px; font-size: 12px; color: #8a857a; }
.sources a { color: inherit; }
hr#answer { border: 0; border-top: 1px solid #ddd8ce; margin: 16px 0; }

/* Card 2 「換句話說」. The front shows the Chinese sense as the cue and keeps
   the English line for the back; the sentence carries the reader's own word
   in bold, or a gap where the model had none. On the back the sense is shown
   again with only its English line, under the word in its own sentence. */
.recall-front .gloss .en { display: none; }
.recall-front .recall { font-size: 22px; margin-top: 8px; }
/* The gap is the underscores in the field, coloured -- not a border as well:
   the two drew as two lines, offset from each other. */
.recall-front .gap { color: #a08a3c; font-weight: 600; letter-spacing: -.02em; }
.ask {
  margin-top: 10px; font-size: 13px; letter-spacing: .06em; color: #a08a3c;
  font-family: system-ui, "Microsoft JhengHei", sans-serif;
}
.recall-answer .gloss .zh { display: none; }
.recall-answer .gloss { margin-top: 6px; }

@media (max-width: 520px) {
  .card { font-size: 20px; padding: 14px; }
  .front, .recall-front .recall { font-size: 24px; }
}
@media (prefers-color-scheme: dark) {
  .card { color: #ece9e3; background: #23222a; }
  .pos { color: #d6b054; }
  .colloc, .rest .ctx, .usage { color: #b6b1a8; }
  .gloss .zh { color: #e0bb5e; }
  .gloss .en { color: #b0aaa1; }
  .colloc .label, .usage-block .label, .ask { color: #d6b054; }
  .colloc .chip { background: #2e2b26; border-color: #4a463c; color: #ddd8ce; }
  .usage .pattern, .usage .alt b { color: #ece9e3; }
  .usage .alt .note { color: #a29d95; }
  .recall-front .gap { color: #d6b054; }
  .sources { color: #8b8579; }
  hr#answer { border-top-color: #3b3844; }
}`;

/** For the preview page and the tests; nothing else reads templates from here. */
export const PRESENTATION = { css: CSS, cards: CARDS };

/**
 * Identifies one version of the card's presentation.
 *
 * FNV-1a over the parts joined by a separator, rather than over
 * JSON.stringify of a templates object: that would make the answer depend on
 * key order, which is an invisible dependency on what AnkiConnect happens to
 * return. The separator only has to be something no stylesheet or template
 * would contain, so it carries no escape sequence -- the fingerprints in
 * SHIPPED_PRESENTATIONS are pasted by hand and a stray backslash in here would
 * silently change every one of them.
 *
 * Two fingerprints are taken since card 2 arrived: over the CSS and card 1
 * alone, which is what every shipped fingerprint was taken over and so is the
 * one compared with them; and over everything, which says whether the
 * collection is current.
 */
const PART_SEPARATOR = "|--vocabreader--|";

export function presentationId(css, ...templates) {
  const text = [css, ...templates].join(PART_SEPARATOR);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Every presentation this file has ever shipped.
 *
 * ensureModel used to create the note type and then never look at it again --
 * deliberately, because an Anki user may restyle their own cards and
 * overwriting that is §7.1's "never overwrite the reader's own edits" applied
 * to templates. The cost only became visible after 77 cards had been made:
 * `.sense { display: block }` was added in d551807 and never reached the
 * collection, because the model had been created two commits earlier. Every
 * card since ran the two senses of one part of speech together into a single
 * paragraph -- "...or revision.The process after the fire..." -- and no amount
 * of fixing this file could have changed that.
 *
 * So the model is now kept current, but only over a presentation we recognise
 * as one of our own. Anything else belongs to the reader and is left alone.
 * Add the previous fingerprint here whenever CSS, FRONT or BACK changes;
 * scripts/ has no generator for it because `presentationId` is right here --
 * log it once from the console and paste it in.
 */
export const SHIPPED_PRESENTATIONS = new Set([
  "1f777d1d", // d77f075 (T6) .. de20eda
  "fa445257", // d551807 .. 2b42fb2 -- .sense gained display:block
  // Not one of ours exactly: fa445257 as Anki rewrote it when Family was
  // removed before the templates had stopped mentioning it. retireFields now
  // runs last so nothing reaches this state again, but a collection that got
  // there during L0 still has to be recoverable, and it is every bit as much
  // our own work as the version it was derived from.
  "1e7a3f73",
  "3c1aafdf", // 7bab0bc (L0) .. 3.3 -- Sense at the top, chips, Family gone
  // 3.3: card 2 換句話說, Usage and Recall, usage on card 1's back, the phone
  // rule that hid every extra context gone. Applied to the reader's collection
  // 2026-09-19 (79 notes, 79 cards before and after).
  "ab8324df",
]);

/**
 * Brings an existing note type up to the current CSS and templates, adding
 * card 2's template when the collection predates it.
 *
 * Silent when there is nothing to do, loud when it declines: a reader who has
 * edited their own templates should hear that their cards are not getting the
 * newer styling, rather than wonder why a fix never arrived. The gate is card
 * 1's fingerprint, the one every shipped version was taken over; card 2 only
 * ever comes from this file.
 */
async function refreshPresentation() {
  const [card1, card2] = CARDS;
  const wanted = presentationId(CSS, ...CARDS.flatMap((card) => [card.front, card.back]));
  const wantedGate = presentationId(CSS, card1.front, card1.back);

  const styling = await invoke("modelStyling", { modelName: MODEL });
  const templates = await invoke("modelTemplates", { modelName: MODEL });
  const first = templates?.[card1.name];
  if (!first) return; // renamed or restructured by hand; not ours to touch
  const second = templates?.[card2.name] ?? null;

  const css = styling?.css ?? "";
  const current = presentationId(css, first.Front, first.Back, second?.Front ?? "", second?.Back ?? "");
  if (current === wanted) return;

  const gate = presentationId(css, first.Front, first.Back);
  if (gate !== wantedGate && !SHIPPED_PRESENTATIONS.has(gate)) {
    console.warn(
      `[VocabReader] Anki 的卡片樣式看起來是你自己改過的（${gate}），` +
        "所以沒有套用新版。想用新版的話，在 Anki 裡把 VocabReader 的樣式與模板刪掉重建。"
    );
    return;
  }

  await invoke("updateModelStyling", { model: { name: MODEL, css: CSS } });
  if (!second) {
    // Cards are made only for notes whose Recall is filled, so adding the
    // template to a collection of older notes creates nothing (§7.2).
    await invoke("modelTemplateAdd", {
      modelName: MODEL,
      template: { Name: card2.name, Front: card2.front, Back: card2.back },
    });
    console.log(`[VocabReader] Anki 筆記型別新增卡片模板「${card2.name}」`);
  }
  await invoke("updateModelTemplates", {
    model: {
      name: MODEL,
      templates: Object.fromEntries(CARDS.map((card) => [card.name, { Front: card.front, Back: card.back }])),
    },
  });
  console.log(`[VocabReader] 卡片樣式已更新 ${current} → ${wanted}`);
}

/**
 * Adds any field FIELDS has gained. Runs before refreshPresentation, because a
 * template mentioning {{Sense}} has no business being saved until Sense exists.
 */
async function addMissingFields() {
  const have = await invoke("modelFieldNames", { modelName: MODEL });
  for (const [index, name] of FIELDS.entries()) {
    if (have.includes(name)) continue;
    await invoke("modelFieldAdd", { modelName: MODEL, fieldName: name, index });
    console.log(`[VocabReader] Anki 筆記型別新增欄位 ${name}`);
  }
}

/**
 * Drops fields this note type no longer has, last of all.
 *
 * Removal is not the mirror image of adding, in two ways.
 *
 * It destroys data: modelFieldRemove erases that field's content on every note
 * in the collection, with no undo we control. So a field only goes once Anki
 * itself confirms no note has anything in it -- §7.1's "never overwrite the
 * reader's own edits", applied to the one operation worse than an overwrite. A
 * field left behind costs nothing but a blank line in the editor.
 *
 * And it edits the templates: Anki strips every reference to a removed field
 * from them itself. Doing this before refreshPresentation left the collection
 * on a presentation neither we nor the reader wrote -- ours with the
 * {{#Family}} section cut out -- which the fingerprint check then correctly
 * refused to touch, and the new styling never arrived. Removing last means the
 * templates have already stopped mentioning the field, so Anki's edit is a
 * no-op and the fingerprint stays where refreshPresentation put it.
 */
async function retireFields() {
  const have = await invoke("modelFieldNames", { modelName: MODEL });
  for (const name of RETIRED_FIELDS) {
    if (!have.includes(name)) continue;
    // `Family:_*` is Anki's own search for "this field has at least one
    // character in it", so the collection answers the question rather than a
    // note-by-note scan here.
    const used = await invoke("findNotes", { query: `"note:${MODEL}" "${name}:_*"` });
    if (used.length) {
      console.warn(
        `[VocabReader] ${name} 欄位在 ${used.length} 張卡上有內容，所以保留沒有移除。`
      );
      continue;
    }
    await invoke("modelFieldRemove", { modelName: MODEL, fieldName: name });
    console.log(`[VocabReader] Anki 筆記型別移除空欄位 ${name}`);
  }
}

/**
 * Makes sure the note type and deck exist, and that an existing one is running
 * the current fields and presentation. Safe to call on every add: creating a
 * deck that is already there is a no-op, and all three migrations do nothing
 * once the collection already agrees with this file.
 */
export async function ensureModel(deck = DECK_DEFAULT) {
  const models = await invoke("modelNames");
  if (!models.includes(MODEL)) {
    await invoke("createModel", {
      modelName: MODEL,
      inOrderFields: FIELDS,
      css: CSS,
      isCloze: false,
      cardTemplates: CARDS.map((card) => ({ Name: card.name, Front: card.front, Back: card.back })),
    });
  } else {
    await addMissingFields();
    await refreshPresentation();
    await retireFields();
  }
  await invoke("createDeck", { deck });
}

/** Anki search syntax; a phrase needs the quotes, a single word survives them. */
function searchFor(lemma) {
  return `"Lemma:${String(lemma).replace(/["\\]/g, "\\$&")}"`;
}

export async function findNoteId(lemma) {
  const ids = await invoke("findNotes", { query: `${searchFor(lemma)} "note:${MODEL}"` });
  return ids?.[0] ?? null;
}

/** Every note of ours in the collection, for the card sync (§5.7). Read only. */
export async function allNoteIds() {
  return (await invoke("findNotes", { query: `"note:${MODEL}"` })) ?? [];
}

/**
 * Notes of ours edited in the last day -- by the reader, who corrects a card's
 * description in Anki (3.8), or by us. The card sync reads these again so a
 * correction reaches the chip. Anki counts `edited:1` from its own day
 * boundary, so a pass every five minutes sees each edit many times over; the
 * sync only writes what changed. Read only.
 */
export async function editedNoteIds() {
  return (await invoke("findNotes", { query: `"note:${MODEL}" edited:1` })) ?? [];
}

/**
 * Several notes' fields at once, for the card sync: one round trip for a
 * whole collection's worth rather than one per note. Notes that no longer
 * exist are left out.
 *
 * @returns {Promise<Map<number, Object>>} note id -> fields
 */
export async function notesFields(noteIds) {
  const found = new Map();
  if (!noteIds.length) return found;
  for (const info of (await invoke("notesInfo", { notes: noteIds })) ?? []) {
    if (!info || info.noteId == null) continue;
    const fields = {};
    for (const [name, value] of Object.entries(info.fields ?? {})) fields[name] = value.value;
    found.set(info.noteId, fields);
  }
  return found;
}

/**
 * A note's fields and tags, or null when there is no such note.
 *
 * Both no entry and an entry without a noteId count as missing. Which of the
 * two AnkiConnect returns for a note the reader has deleted has not been
 * checked on this machine, and a note with no id is not one anything can be
 * written to either way.
 */
export async function noteFields(noteId) {
  const [info] = (await invoke("notesInfo", { notes: [noteId] })) ?? [];
  if (!info || info.noteId == null) return null;
  const fields = {};
  for (const [name, value] of Object.entries(info.fields ?? {})) {
    fields[name] = value.value;
  }
  return { fields, tags: info.tags ?? [] };
}

/**
 * A queue row written before a field was retired still adds cleanly: measured
 * on this AnkiConnect, both addNote and updateNoteFields ignore a field name
 * the note type does not have rather than refusing the note. So nothing here
 * filters the incoming fields, and §5.5's promise -- a decision made while Anki
 * was closed is not lost -- survives a field going away while it waited.
 */
export async function addNote(fields, tags, deck = DECK_DEFAULT, { allowDuplicate = false } = {}) {
  return invoke("addNote", {
    note: {
      deckName: deck,
      modelName: MODEL,
      fields,
      tags,
      // Second line of defence behind our own duplicate check (§7.4). Anki's
      // check is on the first field, the Lemma, so a word's second meaning --
      // a new card the reader asked for, 3.8 -- is the one note that has to be
      // let through; nothing else passes true (constraint #4).
      options: { allowDuplicate, duplicateScope: "deck" },
    },
  });
}

/** Only the fields that changed, and only ever fields -- never scheduling. */
export async function updateNoteFields(noteId, fields) {
  if (!Object.keys(fields).length) return;
  await invoke("updateNoteFields", { note: { id: noteId, fields } });
}

export async function addTags(noteId, tags) {
  if (!tags.length) return;
  await invoke("addTags", { notes: [noteId], tags: tags.join(" ") });
}

/** Pushes to AnkiWeb so the phone sees the card the same day (§7.6). */
export async function sync() {
  try {
    await invoke("sync");
  } catch (err) {
    // A failed sync is worth knowing about but must not fail the add: the card
    // is already in the collection and will go up with the next sync.
    console.warn("[VocabReader] Anki sync failed:", err.message);
  }
}
