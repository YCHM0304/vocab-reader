/**
 * Owns the two lookup tables and turns a surface form into a lemma.
 *
 * Both tables are fetched once and kept in module scope. MV3 tears the service
 * worker down when it goes idle, so "once" means once per worker lifetime --
 * cheap enough (about 1 MB of JSON) that a smarter cache is not worth it yet.
 *
 * freq.json is a rank-ordered ARRAY, not a {word: rank} object; see
 * scripts/build-freq.py for why. Rank is the 1-based index.
 */

const LEMMA_URL = "lib/lemma.json";
const FREQ_URL = "lib/freq.json";

/** Rank handed out for anything the frequency list has never heard of. */
export const UNKNOWN_RANK = 99999;

/**
 * The rank at which §6.1's prior reaches the marking cutoff, for a given
 * threshold: base(rank, threshold) = (ln rank - ln threshold) / 2, so it hits
 * 0.6 at threshold * e^1.2. Anything commoner than this would not have been
 * marked on its own merits.
 */
const MARK_FROM = (threshold) => threshold * Math.exp(1.2);
const DEFAULT_THRESHOLD = 6000;

/**
 * British spellings, mapped to the American form the frequency list actually
 * counts. OpenSubtitles is American-heavy: 138 words in the list exist only in
 * their American spelling, and where both appear the British one ranks far
 * worse ("criticise" 28,825 vs "criticize" 11,728). The Economist spells
 * British throughout, so without this every -ise, -our and -re word on the page
 * scores as one of the rarest words in English.
 *
 * Longest suffix first. A variant is only ever used when it turns out to be a
 * real entry in the list, which is what keeps a rule like -re/-er from doing
 * damage: "genre" would become "gener", find nothing, and be left alone.
 */
const SPELLING_RULES = [
  ["isations", "izations"], ["isation", "ization"],
  ["ising", "izing"], ["ises", "izes"], ["ised", "ized"], ["ise", "ize"],
  ["ysing", "yzing"], ["yses", "yzes"], ["ysed", "yzed"], ["yse", "yze"],
  ["ouring", "oring"], ["oured", "ored"], ["ours", "ors"], ["our", "or"],
  ["ogues", "ogs"], ["ogue", "og"],
  ["lling", "ling"], ["lled", "led"], ["ller", "ler"],
  ["ences", "enses"], ["ence", "ense"],
  ["res", "ers"], ["re", "er"],
];

function americanSpelling(word) {
  for (const [british, american] of SPELLING_RULES) {
    if (word.endsWith(british) && word.length - british.length >= 2) {
      return word.slice(0, -british.length) + american;
    }
  }
  return null;
}

/**
 * Frequency rank, counting a British spelling and its American twin as one
 * word. Takes the better of the two: the word's real frequency is the sum of
 * both spellings, and the lower rank is the closer approximation.
 */
export function rankOf(word, rank) {
  const direct = rank.get(word);
  const american = americanSpelling(word);
  const variant = american ? rank.get(american) : undefined;
  if (direct && variant) return Math.min(direct, variant);
  return direct ?? variant ?? UNKNOWN_RANK;
}

let tablesPromise = null;

export function loadTables() {
  tablesPromise ??= (async () => {
    const [lemma, order] = await Promise.all([
      fetch(chrome.runtime.getURL(LEMMA_URL)).then((res) => res.json()),
      fetch(chrome.runtime.getURL(FREQ_URL)).then((res) => res.json()),
    ]);
    return { lemma, rank: new Map(order.map((word, i) => [word, i + 1])) };
  })();
  return tablesPromise;
}

/** stopped -> stop, but kiss -> kiss (only a real doubled consonant collapses). */
function undouble(stem) {
  return /([bdfglmnprt])\1$/.test(stem) ? stem.slice(0, -1) : stem;
}

/**
 * Suffix-stripping fallback for words the lemma table does not cover, in the
 * order the spec lists them. Every candidate still has to prove it is a real
 * word before it is accepted, which is what keeps "seed" from becoming "se".
 */
function* suffixCandidates(word) {
  if (word.endsWith("ies") && word.length > 4) {
    yield word.slice(0, -3) + "y"; // studies -> study
  }
  if (word.endsWith("es") && word.length > 3) {
    yield word.slice(0, -2); // boxes -> box
    yield word.slice(0, -1); // uses  -> use
  }
  if (word.endsWith("s") && !word.endsWith("ss") && word.length > 3) {
    yield word.slice(0, -1); // dogs -> dog
  }
  if (word.endsWith("ed") && word.length > 3) {
    yield word.slice(0, -2); // walked  -> walk
    yield word.slice(0, -1); // used    -> use
    yield undouble(word.slice(0, -2)); // stopped -> stop
  }
  if (word.endsWith("ing") && word.length > 4) {
    yield word.slice(0, -3); // walking  -> walk
    yield word.slice(0, -3) + "e"; // using    -> use
    yield undouble(word.slice(0, -3)); // stopping -> stop
  }
}

/**
 * Strips a plural ending without asking whether the result is a known word.
 * Only ever used as a last resort, on words no table has heard of at all.
 */
function pluralStem(word) {
  if (word.endsWith("ss") || word.endsWith("us") || word.endsWith("is")) return null;
  if (word.endsWith("ies") && word.length > 5) return word.slice(0, -3) + "y";
  if (word.endsWith("es") && word.length > 5) return word.slice(0, -2);
  if (word.endsWith("s") && word.length > 4) return word.slice(0, -1);
  return null;
}

function lemmatize(word, { lemma, rank }, markFrom) {
  const mapped = lemma[word];
  if (mapped) {
    // The table is authoritative about form, not about frequency. 666 of its
    // entries map a word the frequency list knows onto a lemma it has never
    // heard of, and taking the lemma throws away the only rank we had: "data"
    // (2,025) becomes "datum" (unranked), scores 1.00, and is marked in an
    // article the reader understands perfectly.
    //
    // Only override when the surface form is common enough that we would not
    // have marked it anyway. Past that line both forms score the same, and the
    // table's real job -- keeping "vocalised" and "vocalising" on one Anki card
    // (§7.4) -- matters more than a rank neither of them would have used.
    // "centralised" (45,365 as "centralized") stays "centralise"; "data" does
    // not stay "datum".
    if (rankOf(mapped, rank) < UNKNOWN_RANK) return mapped;
    return rankOf(word, rank) < markFrom ? word : mapped;
  }

  // Already a word in its own right -- do not strip it down further.
  if (rank.has(word)) return word;

  // The table wins outright when it recognises any candidate.
  for (const candidate of suffixCandidates(word)) {
    if (candidate.length >= 3 && lemma[candidate]) return lemma[candidate];
  }

  // Otherwise take the commonest candidate the frequency list vouches for,
  // rather than the first one to validate.
  //
  // Order alone cannot decide this. "duking" offers "duk" and "duke", and the
  // subtitle corpus really does contain "duk" -- taking the first match gave
  // the reader an ISO language code. Putting the -e form first instead breaks
  // "singing", where "singe" is a word but "sing" is the answer. Frequency
  // separates them: a lemma is not rarer than the form it was inflected from.
  //
  // rankOf, not rank.has: "localise" is absent from the list but "localize" is
  // there, and it is still the right lemma for "localising".
  let best = null;
  let bestRank = UNKNOWN_RANK;
  for (const candidate of suffixCandidates(word)) {
    if (candidate.length < 3) continue;
    const candidateRank = rankOf(candidate, rank);
    if (candidateRank < bestRank) {
      best = candidate;
      bestRank = candidateRank;
    }
  }
  if (best) return best;

  // Nothing validated, so this word is outside every table we ship. For plurals
  // take the stripped form anyway: "carmakers" and "carmaker" are one word, and
  // leaving them apart would build two Anki cards for it, against §7.4. Both
  // forms score identically when neither is in the frequency list, so a wrong
  // strip only ever merges two rare words -- which one click of "我認識" settles
  // for both at once.
  //
  // Deliberately NOT extended to -ed/-ing: those rules are far likelier to cut
  // into a stem ("seed", "morning"), and the payoff is smaller.
  return pluralStem(word) ?? word;
}

/** @param {string[]} surfaces @returns {Promise<Record<string, string>>} */
export async function lemmatizeAll(surfaces, threshold = DEFAULT_THRESHOLD) {
  const tables = await loadTables();
  const markFrom = MARK_FROM(threshold);
  const out = {};
  for (const surface of surfaces) {
    out[surface] = lemmatize(surface, tables, markFrom);
  }
  return out;
}
