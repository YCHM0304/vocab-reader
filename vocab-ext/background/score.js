/**
 * Turns a lemma into "how likely is the reader not to know this" (spec §6).
 *
 * Rules 1, 3, 4 and 5 of §6.2 are implemented; rule 2 (Anki interval) needs the
 * review data read-back of Phase 3. The rules are checked in order because the
 * spec has earlier ones override later ones -- which is why a word the reader
 * has Alt+clicked never decays, however often they later skip it.
 */

import {
  articleId,
  getWords,
  ignoredCounts,
  lemmasWithManualClicks,
  newWord,
  pendingLemmas,
  putWords,
} from "./db.js";
import { loadTables, rankOf, UNKNOWN_RANK } from "./lemma.js";

/**
 * Above this a word is probably unknown and gets marked (§3.2).
 *
 * There is no second "weak" band. One was built and measured: of the words the
 * reader had to Alt+click because nothing was marked, the real vocabulary did
 * cluster in 0.35-0.6 (relapse, forsake, curriculum, extraordinarily), so the
 * band worked as designed. It was dropped anyway, because catching four words
 * an article cost a second dotted underline on roughly as many words again,
 * and the reader would rather Alt+click the occasional miss than read a page
 * with twice the marks. §4 layer 1 covers the gap; P2's post-reading screen is
 * the other half.
 */
export const STRONG_CUTOFF = 0.6;

/**
 * What one article's worth of being marked and ignored costs a word (§6.2
 * rule 5), and the score below which that verdict becomes "known".
 *
 * Deliberately not a setting. The spec's numbers are a starting point and P3's
 * calibration is the proper way to move them; a slider in the options page
 * would only give the reader and the calibrator two ways to fight over the
 * same quantity.
 *
 * Note what the arithmetic implies: a word right at the marking cutoff goes
 * quiet after four skipped articles, while one the frequency list has never
 * heard of takes nine. That is the intended shape -- the rarer the word, the
 * more evidence it takes to conclude the reader knew it all along.
 */
const IGNORE_DECAY = 0.08;
const KNOWN_BELOW = 0.3;

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/** §6.1 prior: how far past the threshold this word sits, in log-rank terms. */
export function base(freqRank, threshold) {
  const rank = freqRank || UNKNOWN_RANK;
  return clamp((Math.log(rank) - Math.log(threshold)) / 2, 0, 1);
}

/**
 * Which mark a word gets (§3.2). `state` decides before the score does in one
 * case: a word with an Anki card scores a flat 0.5, below the cutoff, but it
 * should not therefore go unmarked -- it is a word the reader is learning, and
 * §3.3 gives it a line of its own. Without this, adding a word to Anki makes
 * its mark vanish, which is what the reader saw and reported.
 */
export function level(score, state = null) {
  if (state === "learning") return "learning";
  return score >= STRONG_CUTOFF ? "strong" : "none";
}

export function scoreWord(
  word,
  threshold,
  { manualClick = false, ignored = 0, queued = false } = {}
) {
  // 1. The reader said they know it. Nothing else can override that.
  if (word.manual_flag === "know") return { score: 0, state: "known" };

  // 3. An Anki card exists -- or is queued for when Anki next opens -- so this
  // is a word being learned rather than an unknown one. Queued counts because
  // the reader has already decided; whether Anki happened to be running is not
  // something the page should reflect back at them.
  if (word.anki_note_id != null || queued) return { score: 0.5, state: "learning" };

  // A one- or two-letter lemma with no frequency data is an abbreviation the
  // lemma table happens to cover (wk, yd), never vocabulary worth a card.
  // Without this it would score as the rarest word in English and every "wks"
  // on the page would light up.
  if (word.lemma.length < 3 && word.freq_rank >= UNKNOWN_RANK) {
    return { score: 0, state: word.state };
  }

  const prior = base(word.freq_rank, threshold);

  // 4. Alt+clicked at some point: the strongest signal we missed it.
  if (manualClick) return { score: clamp(prior + 0.3, 0, 1), state: "unknown" };

  // 4b. Answered "I don't know this one" in the post-reading screen (§4 layer
  // 3). Same weight as an Alt+click, because it is the same statement: the
  // marking missed a word. Kept as a separate flag rather than folded into
  // manual_flag = know's opposite, so §6.3 can tell a deliberate answer from a
  // click while reading.
  if (word.manual_flag === "dontknow") {
    return { score: clamp(prior + 0.3, 0, 1), state: "unknown" };
  }

  // 5. Marked and skipped, article after article. Each one is weak evidence
  // that the reader knew it and read straight past.
  //
  // The verdict needs `ignored` in it, not just the score: "the" sits at 0
  // because it is the commonest word in English, and concluding the reader
  // knows it would be right by accident. Only decay that actually happened
  // says anything about this reader.
  const score = clamp(prior - IGNORE_DECAY * ignored, 0, 1);
  if (ignored > 0 && score < KNOWN_BELOW) return { score, state: "known" };

  // "known" and "learning" are claims the rules above own, and reaching here
  // means this pass found no evidence for either -- so a row still saying one
  // of them is repeating a verdict that has expired, and it has to give way.
  //
  // Both cases are real. A rescan that excludes the article being read undoes
  // a decay verdict, and P3 moving the threshold will undo them in batches; a
  // queued card that exhausts its retries undoes a learning verdict, and the
  // word has to go back to looking unhandled, because it is.
  const stale = word.state === "known" || word.state === "learning";
  return { score, state: stale ? "unseen" : word.state };
}

/**
 * Scores a whole article's worth of lemmas in one pass, creating rows for any
 * we have never met so the vocabulary store learns what the reader is exposed
 * to even before they click anything.
 *
 * `currentUrl` is the article being scored, and leaving it out is a bug with a
 * visible symptom: this scan's own `marked` events are already in the table by
 * the time anything rescans the page, so without it rule 5 counts the article
 * the reader is still on and words vanish from under them mid-paragraph.
 *
 * @returns {Promise<Array<{ lemma, score, level, state, ignored }>>} `ignored`
 * is how many past articles marked this word and got no click back.
 */
export async function scoreBatch(lemmas, threshold, currentUrl = null) {
  const unique = [...new Set(lemmas)];
  if (!unique.length) return [];

  const { rank } = await loadTables();
  const stored = await getWords(unique);

  const dirty = new Set();
  const rows = unique.map((lemma) => {
    const freqRank = rankOf(lemma, rank);
    const known = stored.get(lemma);

    if (!known) {
      const row = newWord(lemma, freqRank);
      dirty.add(row);
      return row;
    }
    // freq_rank is derived from the shipped table, not something the reader
    // owns, so refresh it when the table or the lookup changes. Without this a
    // row written before a fix keeps its wrong score forever.
    if (known.freq_rank !== freqRank) {
      known.freq_rank = freqRank;
      dirty.add(known);
    }
    return known;
  });

  // Both lookups are filtered down to the rows that could possibly answer yes:
  // only a word with clicks on record can have a click_manual event, and only
  // one some article has already marked can have been ignored.
  const [manual, ignored, queued] = await Promise.all([
    lemmasWithManualClicks(rows.filter((row) => row.clicks > 0).map((row) => row.lemma)),
    ignoredCounts(
      rows.filter((row) => row.exposures > 0).map((row) => row.lemma),
      currentUrl ? articleId(currentUrl) : null
    ),
    pendingLemmas(),
  ]);

  const scored = rows.map((row) => {
    const skipped = ignored.get(row.lemma) ?? 0;
    const { score, state } = scoreWord(row, threshold, {
      manualClick: manual.has(row.lemma),
      ignored: skipped,
      queued: queued.has(row.lemma),
    });
    // §5.1 declares both fields; until rule 5 they were dead, because every
    // verdict was recomputed from the tables anyway. Decay gives the store one
    // of its own to remember, and P2's screen picks its candidates by reading
    // state off the row rather than rescoring the whole vocabulary.
    if (row.score !== score || row.state !== state) {
      row.score = score;
      row.state = state;
      dirty.add(row);
    }
    return { lemma: row.lemma, score, level: level(score, state), state, ignored: skipped };
  });

  if (dirty.size) {
    const now = Date.now();
    await putWords([...dirty].map((row) => ({ ...row, updated_at: now })));
  }
  return scored;
}
