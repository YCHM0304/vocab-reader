/**
 * Threshold calibration (spec §6.3).
 *
 * The threshold decides how rare a word has to be before it gets marked, and
 * the right value is a property of the reader, not of the software. 6000 was a
 * guess. Two rates measured from the reader's own behaviour say which way it is
 * wrong:
 *
 *   miss rate    they had to reach for a word nothing had marked
 *   ignore rate  words were marked and read straight past
 *
 * Both are computed here, and both from `events` alone -- §5.2 keeps that table
 * append-only precisely so a number like this can be recomputed from scratch
 * rather than trusted from a running total that may have drifted.
 *
 * The spec's wording for the direction ("往低頻調 / 往高頻調") is ambiguous
 * about which end of the frequency list it means, so this file defines the
 * direction by its effect instead: missing words means mark more, which means a
 * LOWER threshold, because the prior in §6.1 is a distance past it.
 *
 * Everything here is pure. Reading the events and writing the setting belongs
 * to background.js; this file only does the arithmetic, so it can be tested
 * against synthetic histories that would take twenty articles to produce by
 * hand.
 */

import { ENGAGED_TYPES } from "./db.js";

/** Articles the rates look back over, and how often calibration runs. */
export const WINDOW_ARTICLES = 20;

/** §6.3's limits and step. */
export const MISS_LIMIT = 0.15;
export const IGNORE_LIMIT = 0.7;
export const STEP = 0.1;

/** Matches the bounds the options page enforces on a hand-typed threshold. */
export const MIN_THRESHOLD = 500;
export const MAX_THRESHOLD = 50000;

/**
 * Reaching for a word nothing had marked, however the reader reached for it.
 *
 * Unless nothing COULD have marked it: a word met only inside a link is never
 * underlined (constraint #8), so an Alt+click on it, or a 不會 on the screen
 * that asked about it, is not the threshold's miss. Such events carry
 * `payload.unmarkable` and count on neither side of the rate.
 */
const MISSED_TYPES = ["click_manual", "screen_dontknow"];

/**
 * The post-reading screen's answers. The reader can change one while the
 * panel is open -- a mis-click is not an answer -- and every change appends
 * another event (§5.2 keeps the table append-only), so for these the last
 * answer per article and word is the one that counts. Counting them all
 * would turn a 不會 corrected to 會 into a miss.
 */
const SCREEN_TYPES = ["screen_know", "screen_dontknow"];

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/**
 * The last `window` articles in the history, newest first.
 *
 * Ordering by each article's first event rather than its last: an article
 * reopened a week later is still the same reading session as far as the
 * threshold is concerned, and letting a stray revisit jump it to the front of
 * the window would quietly evict a whole article's worth of real data.
 */
function recentArticles(events, window) {
  const firstSeen = new Map();
  for (const event of events) {
    if (!event?.article_id) continue;
    const at = firstSeen.get(event.article_id);
    if (at == null || event.ts < at) firstSeen.set(event.article_id, event.ts ?? 0);
  }
  return new Set(
    [...firstSeen.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, window)
      .map(([article]) => article)
  );
}

/**
 * How many distinct articles the reader has been through since a given moment.
 *
 * Counted by each article's first event, so reopening something read long ago
 * does not make it look new. This is what paces calibration: §6.3 asks every 20
 * articles, and the count comes from `events` rather than a stored tally so it
 * cannot drift out of step with the data the rates are computed from.
 */
export function articlesSince(events, since = 0) {
  const firstSeen = new Map();
  for (const event of events) {
    if (!event?.article_id) continue;
    const at = firstSeen.get(event.article_id);
    if (at == null || (event.ts ?? 0) < at) firstSeen.set(event.article_id, event.ts ?? 0);
  }
  let count = 0;
  for (const at of firstSeen.values()) if (at > since) count++;
  return count;
}

/**
 * @returns {{
 *   articles: number,
 *   miss: { rate: number|null, missed: number, caught: number },
 *   ignore: { rate: number|null, ignored: number, marked: number }
 * }} A rate is null when nothing happened to divide by -- a fresh install, or
 * an article the reader opened and closed. Null never triggers an adjustment.
 */
export function rates(events, window = WINDOW_ARTICLES) {
  const scope = recentArticles(events, window);

  let missed = 0;
  let caught = 0;
  // Per article and lemma, not per occurrence: a word marked six times in one
  // piece is one thing the reader ignored, not six (§6.2 rule 5 counts the same
  // way, and the two rates have to agree about what "ignored" means).
  const marked = new Set();
  const engaged = new Set();
  const lastAnswer = new Map(); // pair -> the screen's final answer (SCREEN_TYPES)

  // Nor a word the reader had marked known (`payload.known`, 3.8): with its
  // underline taken away by the reader, Alt+click is the only way back to it.
  const isMiss = (event) =>
    MISSED_TYPES.includes(event.type) && !event.payload?.unmarkable && !event.payload?.known;

  for (const event of events) {
    if (!scope.has(event?.article_id)) continue;
    const pair = `${event.article_id}\u0000${event.lemma}`;

    if (event.type === "marked") marked.add(pair);
    else if (ENGAGED_TYPES.includes(event.type)) engaged.add(pair);

    if (SCREEN_TYPES.includes(event.type)) {
      // Later wins; on a tie, the one appended later.
      const before = lastAnswer.get(pair);
      if (!before || (event.ts ?? 0) >= (before.ts ?? 0)) lastAnswer.set(pair, event);
    } else if (isMiss(event)) missed++;
    else if (event.type === "click_marked") caught++;
  }
  for (const answer of lastAnswer.values()) if (isMiss(answer)) missed++;

  let ignored = 0;
  for (const pair of marked) if (!engaged.has(pair)) ignored++;

  return {
    articles: scope.size,
    miss: {
      rate: missed + caught > 0 ? missed / (missed + caught) : null,
      missed,
      caught,
    },
    ignore: {
      rate: marked.size > 0 ? ignored / marked.size : null,
      ignored,
      marked: marked.size,
    },
  };
}

/**
 * @returns {{ next: number, reason: string }} `next` equals `threshold` when
 * nothing should change; the reason is written for the options page to show.
 */
export function decide({ miss, ignore }, threshold) {
  const tooFew = miss.rate != null && miss.rate > MISS_LIMIT;
  const tooMany = ignore.rate != null && ignore.rate > IGNORE_LIMIT;

  const asPercent = (rate) => (rate == null ? "—" : `${Math.round(rate * 100)}%`);
  const seen = `漏標 ${asPercent(miss.rate)}、忽略 ${asPercent(ignore.rate)}`;

  // Both at once is not a threshold problem. It says the marking is missing
  // words the reader wants AND flagging words they do not, which no single
  // cutoff fixes -- that is what the Phase 3 model is for. Recorded rather
  // than acted on.
  if (tooFew && tooMany) {
    return { next: threshold, reason: `${seen}：兩個訊號互相矛盾，門檻不動` };
  }
  if (!tooFew && !tooMany) {
    return { next: threshold, reason: `${seen}：都在範圍內，不需調整` };
  }

  // Missing words means mark more means a lower threshold (§6.1: the prior is
  // how far past the threshold a word sits).
  const direction = tooFew ? 1 - STEP : 1 + STEP;
  const next = clamp(
    Math.round((threshold * direction) / 100) * 100,
    MIN_THRESHOLD,
    MAX_THRESHOLD
  );

  if (next === threshold) {
    return { next, reason: `${seen}：已經到${tooFew ? "下" : "上"}限 ${threshold}，無法再調` };
  }
  return {
    next,
    reason: tooFew
      ? `${seen}：漏標超過 ${MISS_LIMIT * 100}%，要標更多 → ${threshold} 調降到 ${next}`
      : `${seen}：忽略超過 ${IGNORE_LIMIT * 100}%，要標更少 → ${threshold} 調升到 ${next}`,
  };
}
