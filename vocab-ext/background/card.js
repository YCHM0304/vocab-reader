/**
 * Building and merging VocabReader note fields (spec §7.1).
 *
 * The merge rules exist to protect one thing: whatever the reader has done to a
 * card in Anki. A word met again in a second article adds to its note; it never
 * rewrites it. Definition keeps every part of speech already there and only
 * gains new ones, Contexts and Sources accumulate, Tags are added and never
 * removed. Nothing here ever touches scheduling.
 *
 * Fields are HTML, and this file both writes and reads that HTML -- a service
 * worker has no DOMParser, so the markup below is deliberately flat and parsed
 * back with regular expressions. That is only safe because we own the shape:
 * one block per line, and no <div> inside a block. The senses inside a
 * definition are spans for exactly that reason -- a nested div made the
 * non-greedy match stop at the inner closing tag and quietly truncate the
 * block, which only showed up when a merged field came back malformed.
 */

/** §7.1 caps. */
export const MAX_CONTEXTS = 3;
export const MAX_COLLOCATIONS = 6;
/** §7.2 card 2: at most three alternatives on the back. */
export const MAX_ALTERNATIVES = 3;

const BLOCK = {
  def: /<div class="def"[\s\S]*?<\/div>/g,
  ctx: /<div class="ctx">[\s\S]*?<\/div>/g,
  src: /<div class="src">[\s\S]*?<\/div>/g,
  chip: /<span class="chip">[\s\S]*?<\/span>/g,
  recall: /<div class="recall (?:plain|blank)">[\s\S]*?<\/div>/g,
  usage: /<div class="usage">[\s\S]*?<\/div>/g,
};

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

function escape(text) {
  return String(text ?? "").replace(/[&<>"]/g, (ch) => ESCAPES[ch]);
}

function blocks(html, kind) {
  return String(html ?? "").match(BLOCK[kind]) ?? [];
}

/**
 * Whatever the field holds that our own markup does not account for.
 *
 * A reader who edits a field in Anki types plain text, not our block markup.
 * Recognising only our own shapes and rebuilding the field from them would
 * quietly delete their work, which is the one thing §7.1 exists to prevent --
 * so anything unrecognised is carried through untouched.
 */
function unrecognised(html, kind) {
  const rest = String(html ?? "").replace(BLOCK[kind], "").trim();
  return textOf(rest) ? rest : "";
}

/** The part of speech a definition block was built for, or "" if unreadable. */
function posOf(block) {
  return /data-pos="([^"]*)"/.exec(block)?.[1] ?? "";
}

/** Compares blocks by their visible text, so whitespace edits do not duplicate. */
function textOf(block) {
  return block
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * The wording of each sense in a definition block, without the part-of-speech
 * label. Comparing whole blocks would never match text the reader has pasted in
 * plain, because ours carries a "verb" or "noun" in front of it.
 */
function sensesOf(block) {
  return (block.match(/<span class="sense">[\s\S]*?<\/span>/g) ?? [])
    .map(textOf)
    .filter(Boolean);
}

export function definitionHtml(entry) {
  if (!entry || entry.notFound || entry.unavailable || !entry.definitions?.length) {
    return "";
  }
  return entry.definitions
    .map((group) => {
      const senses = group.senses
        .map((sense) => `<span class="sense">${escape(sense.meaning)}</span>`)
        .join("");
      return (
        `<div class="def" data-pos="${escape(group.pos)}">` +
        `<span class="pos">${escape(group.pos)}</span>${senses}</div>`
      );
    })
    .join("\n");
}

/**
 * What the word means in this sentence: one line of Chinese over one line of
 * English (§7.1, §8.4).
 *
 * Its own field, not a line inside Contexts. The back hides the first context
 * because the front has just shown it, so a sense written in there would be
 * hidden along with it -- which is what the first attempt at this did.
 */
export function senseHtml(sense) {
  if (!sense) return "";
  const zh = String(sense.zh ?? "").trim();
  const en = String(sense.en ?? "").trim();
  return (
    (zh ? `<span class="zh">${escape(zh)}</span>` : "") +
    (en ? `<span class="en">${escape(en)}</span>` : "")
  );
}

/**
 * The sense a note carries, read back out of its Sense field, or null when the
 * field is empty. backfill.js hands it to the model so that what it adds to
 * the card keeps to the sense already there, and the card sync puts it on the
 * card's chip.
 *
 * The reader fixes a card's description by editing this field in Anki (3.8),
 * and may type over our markup rather than inside it: whatever text is there
 * is then the sense, as its Chinese line. Read as null, an edit like that
 * never reached the chip -- the card kept the description it was corrected
 * from.
 */
export function senseFields(html) {
  const text = String(html ?? "");
  const zh = decode(/<span class="zh">([\s\S]*?)<\/span>/.exec(text)?.[1] ?? "");
  const en = decode(/<span class="en">([\s\S]*?)<\/span>/.exec(text)?.[1] ?? "");
  if (zh || en) return { zh, en };
  // Line breaks between what the reader typed become spaces, not nothing.
  const own = decode(text.replace(/<(br|\/div|\/p)\b[^>]*>/gi, " "));
  return own ? { zh: own, en: "" } : null;
}

/**
 * Collocations as chips (§7.1).
 *
 * One span each rather than a comma-separated line: rendered side by side, a
 * smaller grey paragraph was indistinguishable from more definition and got
 * read straight past. Shape is what separates them, so the field has to carry
 * the shape.
 */
export function collocationsHtml(list) {
  return (list ?? [])
    .map((item) => String(item ?? "").trim())
    .filter(Boolean)
    .slice(0, MAX_COLLOCATIONS)
    .map((item) => `<span class="chip">${escape(item)}</span>`)
    .join("");
}

/** One sentence with the target word in bold, as the card's front (§7.2). */
export function contextHtml(context) {
  if (!context?.text) return "";
  const { text, wordOffset, wordLength } = context;
  if (typeof wordOffset !== "number" || wordOffset < 0) {
    return `<div class="ctx">${escape(text)}</div>`;
  }
  const before = escape(text.slice(0, wordOffset));
  const word = escape(text.slice(wordOffset, wordOffset + wordLength));
  const after = escape(text.slice(wordOffset + wordLength));
  return `<div class="ctx">${before}<b>${word}</b>${after}</div>`;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/**
 * Field markup back to the text it shows: tags off, entities decoded,
 * whitespace folded. Decoded, not just untagged -- escape() wrote "&amp;" into
 * the field, and Anki's editor turns spaces into "&nbsp;" when the reader
 * touches the card -- but not lower-cased, unlike textOf, which only compares.
 */
function decode(html) {
  return String(html ?? "")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name) => {
      if (/^#x/i.test(name)) return String.fromCodePoint(parseInt(name.slice(2), 16));
      if (name.startsWith("#")) return String.fromCodePoint(Number(name.slice(1)));
      return ENTITIES[name.toLowerCase()] ?? entity;
    })
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The sentence on the front of a note: its first context block (§7.1), as the
 * markup that sits in the field, as the plain text a model can be given, and
 * the form the word takes in it.
 *
 * @returns {{ html: string, text: string, word: string } | null} null when the
 *          field holds no block of ours, which is a front the reader has
 *          rewritten by hand.
 */
export function frontContext(fields) {
  const html = blocks(fields?.Contexts, "ctx")[0];
  if (!html) return null;
  const text = decode(html);
  const word = decode(/<b>([\s\S]*?)<\/b>/.exec(html)?.[1] ?? "");
  return text ? { html, text, word } : null;
}

/**
 * What a card shows of itself on the word card (§5.7, 3.8): the meaning of
 * its front sentence, and that sentence. Read off the note's fields, so after
 * a merge that moved a new sentence to the front it is that sentence and its
 * meaning -- what the card itself now asks about. A sense the reader has
 * retyped as plain text is theirs, not ours to parse: the chip then has no
 * meaning to show.
 */
export function cardFace(fields) {
  const front = frontContext(fields);
  return { sense: senseFields(fields?.Sense), front: front?.text ?? null, front_word: front?.word || null };
}

/**
 * A card's face after reading its note: what the note says, and what the card
 * already knew where the note says nothing -- a meaning the model gave a chip
 * for a note whose Sense is still empty (CARD_LABELS) is not wiped by the next
 * read of that note.
 */
export function faceOver(card, face) {
  return {
    sense: face.sense ?? card?.sense ?? null,
    front: face.front ?? card?.front ?? null,
    front_word: face.front_word ?? card?.front_word ?? null,
  };
}

/** The word a note is for, as the words store keys it (§5.1): its Lemma field, plain and lower case. */
export function lemmaOf(fields) {
  return decode(fields?.Lemma).toLowerCase();
}

/**
 * Card 2's front (§7.2): the sentence with the reader's own everyday word in
 * the place of the one they read, or -- when the model had no such word -- a
 * gap. Either way it is the front of card 1 with one token changed, so the two
 * cards ask about the same sentence; without a position for the word there is
 * nothing to change, and no card 2.
 */
export function recallHtml(context, plain) {
  if (!context?.text) return "";
  const { text, wordOffset, wordLength } = context;
  if (typeof wordOffset !== "number" || wordOffset < 0) return "";
  const before = escape(text.slice(0, wordOffset));
  const word = text.slice(wordOffset, wordOffset + wordLength);
  const after = escape(text.slice(wordOffset + wordLength));
  return recallBlock(before, word, after, plain);
}

/**
 * The same, from the context block already on a note, for filling a card in
 * later (backfill.js). A front without our <b> around the word has been
 * rewritten by hand and is not ours to build on.
 */
export function recallFromContext(block, plain) {
  const match = /^<div class="ctx">([\s\S]*?)<b>([\s\S]*?)<\/b>([\s\S]*)<\/div>$/.exec(
    String(block ?? "").trim()
  );
  if (!match) return "";
  const [, before, word, after] = match;
  return recallBlock(before, decode(word), after, plain);
}

function recallBlock(beforeHtml, word, afterHtml, plain) {
  const standIn = String(plain ?? "").trim();
  if (!standIn) {
    return `<div class="recall blank">${beforeHtml}<span class="gap">____</span>${afterHtml}</div>`;
  }
  return `<div class="recall plain">${beforeHtml}<b>${escape(matchCase(standIn, word))}</b>${afterHtml}</div>`;
}

/** "Tempered" opening a sentence stays capitalised when "reduced" takes its place. */
function matchCase(word, like) {
  const first = like?.[0] ?? "";
  if (!first || first === first.toLowerCase()) return word;
  return word[0].toUpperCase() + word.slice(1);
}

/**
 * Card 2's back (§7.2): the frame the word takes, and the alternatives a
 * writer could reach for instead, each with what tells it apart. Spans inside
 * one div -- the field is parsed back with regular expressions, and a nested
 * div would end the block early (see the note at the top of this file).
 */
export function usageHtml(usage) {
  if (!usage) return "";
  const pattern = String(usage.pattern ?? "").trim();
  const alternatives = (usage.alternatives ?? [])
    .map((alt) => ({ word: String(alt?.word ?? "").trim(), note: String(alt?.note ?? "").trim() }))
    .filter((alt) => alt.word)
    .slice(0, MAX_ALTERNATIVES);
  if (!pattern && !alternatives.length) return "";
  return (
    `<div class="usage">` +
    (pattern ? `<span class="pattern">${escape(pattern)}</span>` : "") +
    alternatives
      .map(
        (alt) =>
          `<span class="alt"><b>${escape(alt.word)}</b>` +
          (alt.note ? `<span class="note">${escape(alt.note)}</span>` : "") +
          `</span>`
      )
      .join("") +
    `</div>`
  );
}

/** Site, date and link (§7.1). */
export function sourceHtml(source) {
  if (!source?.url) return "";
  const site = escape(source.site ?? new URL(source.url).hostname);
  const date = escape(source.date ?? new Date().toISOString().slice(0, 10));
  const title = escape(source.title ?? source.url);
  return `<div class="src">${site} · ${date} · <a href="${escape(source.url)}">${title}</a></div>`;
}

/** `src::economist`, `seen::2026-09` (§7.1). */
export function tagsFor(source) {
  const tags = [];
  if (source?.url) {
    try {
      const host = new URL(source.url).hostname.replace(/^www\./, "");
      tags.push(`src::${host.split(".")[0]}`);
    } catch {
      // A source without a usable URL simply contributes no site tag.
    }
  }
  const date = source?.date ?? new Date().toISOString();
  tags.push(`seen::${date.slice(0, 7)}`);
  return tags;
}

/**
 * Fields for a note that does not exist yet.
 * @param {{ lemma, word, entry, sense, collocations, plain, usage, context,
 *           source, recall? }} input `recall: false` leaves Recall empty, which
 *           is how card 2 is switched off for a note: Anki makes no card from
 *           an empty front (§7.2).
 */
export function buildFields(input) {
  return {
    Lemma: input.lemma,
    Word: input.word ?? input.lemma,
    Sense: senseHtml(input.sense),
    Definition: definitionHtml(input.entry),
    Contexts: contextHtml(input.context),
    Collocations: collocationsHtml(input.collocations),
    Usage: usageHtml(input.usage),
    Recall: input.recall === false ? "" : recallHtml(input.context, input.plain),
    Sources: sourceHtml(input.source),
  };
}

/**
 * Merges what we just learnt into the fields already on the note (§7.1).
 *
 * @returns {Object} only the fields that actually change. Sending an unchanged
 *          field back to Anki is not harmful, but sending only what moved makes
 *          the update reviewable and keeps an accidental overwrite impossible.
 */
export function mergeFields(existing, incoming) {
  const changed = {};

  // Definition: everything already on the card stays exactly as it is -- both
  // the blocks we wrote and anything the reader has typed over them. Only parts
  // of speech that are genuinely absent get appended.
  const keptDefs = existing.Definition ?? "";
  const havePos = new Set(blocks(keptDefs, "def").map(posOf));
  const haveDefText = textOf(keptDefs);
  const newDefs = blocks(incoming.Definition, "def").filter((block) => {
    if (havePos.has(posOf(block))) return false;
    // Already there in some other shape -- pasted in as plain text, most
    // likely. Adding it again would just make the card longer.
    const senses = sensesOf(block);
    return !senses.length || !senses.every((text) => haveDefText.includes(text));
  });
  if (newDefs.length) {
    changed.Definition = [keptDefs, ...newDefs].filter(Boolean).join("\n");
  }

  // Contexts: newest first, capped. A sentence already on the card is not
  // added twice, however it has been reformatted since.
  const haveCtx = blocks(existing.Contexts, "ctx");
  const seenCtx = new Set(haveCtx.map(textOf));
  const newCtx = blocks(incoming.Contexts, "ctx").filter((block) => !seenCtx.has(textOf(block)));
  if (newCtx.length) {
    // §7.1 caps the blocks, but anything the reader added by hand is not ours
    // to drop.
    const note = unrecognised(existing.Contexts, "ctx");
    changed.Contexts = [note, ...newCtx, ...haveCtx.slice(0, MAX_CONTEXTS - newCtx.length)]
      .filter(Boolean)
      .join("\n");
  }

  // Sources accumulate; the same article does not get listed twice.
  const haveSrc = blocks(existing.Sources, "src");
  const seenSrc = new Set(haveSrc.map(textOf));
  const newSrc = blocks(incoming.Sources, "src").filter((block) => !seenSrc.has(textOf(block)));
  if (newSrc.length) {
    const note = unrecognised(existing.Sources, "src");
    changed.Sources = [note, ...haveSrc, ...newSrc].filter(Boolean).join("\n");
  }

  // Collocations: union of the chips, capped, order preserved. Anything else
  // in the field is the reader's, and stays in front of them.
  const haveColl = blocks(existing.Collocations, "chip");
  const seenColl = new Set(haveColl.map(textOf));
  const newColl = blocks(incoming.Collocations, "chip").filter((chip) => {
    if (seenColl.has(textOf(chip))) return false;
    seenColl.add(textOf(chip)); // the incoming list may repeat itself
    return true;
  });
  if (newColl.length && haveColl.length < MAX_COLLOCATIONS) {
    const note = unrecognised(existing.Collocations, "chip");
    const room = MAX_COLLOCATIONS - haveColl.length;
    changed.Collocations = [note, ...haveColl, ...newColl.slice(0, room)].filter(Boolean).join("");
  }

  // Sense names the card's meaning (§7.1, 3.8): one meaning, one card, so the
  // sentences on it all mean the same and their senses differ only in wording.
  // It is written when the card is made, filled in where it is empty, and
  // never rewritten -- whichever sentence is added, and whatever it was worded
  // as that time. Until 3.8 it followed the front sentence, because a word had
  // a single card holding every meaning; with one card per meaning that only
  // kept rewording the card's chip and the description the next sentence is
  // compared with (the reader's report, 2026-09-30). Whatever is in it -- ours
  // or the reader's own words -- stays.
  if (!String(existing.Sense ?? "").trim() && String(incoming.Sense ?? "").trim()) {
    changed.Sense = incoming.Sense;
  }

  // Recall is card 2's version of the sentence on the front of the card, the
  // first context (§7.2), so it follows that sentence, not whichever answer
  // arrived last:
  //
  //   a new sentence takes the front -> its Recall replaces the old one, or
  //     clears it when it came without one: card 2 must not ask about a
  //     sentence that is no longer on the front
  //   the front sentence again        -> filled in if empty; may also go from a
  //     gap to the plain word, which is not a rewording but the answer arriving
  //     late (backfill.js)
  //   an older sentence again         -> the front is unchanged, and so is it
  //
  // Anything the reader typed themselves is never touched: constraint #3
  // outranks all of the above.
  const arriving = blocks(incoming.Contexts, "ctx")[0];
  const sameFront = Boolean(arriving && haveCtx[0]) && textOf(arriving) === textOf(haveCtx[0]);
  if (ours(existing.Recall, "Recall")) {
    const had = String(existing.Recall ?? "");
    const next = String(incoming.Recall ?? "");
    const upgrade = /class="recall blank"/.test(had) && /class="recall plain"/.test(next);
    if (newCtx.length) {
      if (next !== had) changed.Recall = next;
    } else if (sameFront && next && (!had.trim() || upgrade)) {
      changed.Recall = next;
    }
  }

  // Usage belongs to the word: generated once, filled in where empty, and never
  // rewritten. The reader may have edited it (constraint #3), and a later add
  // from another sense would otherwise swap the alternatives under a card that
  // has been reviewed with the first set -- the same limit §8.3 records for the
  // collocations.
  if (ours(existing.Usage, "Usage") && !String(existing.Usage ?? "").trim() && String(incoming.Usage ?? "").trim()) {
    changed.Usage = incoming.Usage;
  }

  return changed;
}

/** What our own markup looks like in each field that follows a rule above. */
const OURS = {
  Recall: /<div class="recall (plain|blank)">/,
  Usage: /<div class="usage">/,
};

/** Whether a field holds our markup (or nothing) rather than the reader's own writing. */
function ours(value, name) {
  const text = String(value ?? "").trim();
  return !text || OURS[name].test(text);
}
