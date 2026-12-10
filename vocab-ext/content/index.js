/**
 * Content script entry point: extract the article, tokenise it, ask the
 * background for lemmas and scores, and hand the result to whatever comes next.
 *
 * T4 picks up VK.article and marks every occurrence whose level is not "none".
 *
 * Nothing under content/ may touch the network, IndexedDB or chrome.storage --
 * it all goes through send() (spec §2).
 */

const TAG = "[VocabReader]";

/** Rescans allowed on a page we have not recognised as an article yet. */
const BLIND_RESCAN_BUDGET = 3;

/**
 * How many times we put marks back after a framework throws them away.
 *
 * The Economist is a Next.js app, and its hydration discards the server-rendered
 * DOM and rebuilds it -- taking our <mark> elements with it about a second after
 * they appear. The rebuilt text is identical, so the signature below cannot see
 * the loss; we have to look for the marks themselves. The budget keeps a page
 * that rebuilds forever from putting us in a loop.
 */
const REMARK_BUDGET = 5;

/**
 * How long to keep an eye on our own marks after a pass, and how often.
 *
 * Guessing when a framework rebuilds is a losing game -- the Economist's
 * hydration can land well after load, and the observer's debounce hides the
 * rest. Watching for the marks going missing needs no guess at all: the check
 * is one querySelector, and it stops as soon as the window closes.
 */
const MARK_WATCH_MS = 10000;
const MARK_POLL_MS = 500;

let watcher = null;
let lastHref = location.href;
let lastSignature = "";
let blindRescans = BLIND_RESCAN_BUDGET;
let remarks = 0;
let expectedMarks = 0;
let markWatchTimer = null;

/** Round trips slower than this are worth saying something about. */
const SLOW_MESSAGE_MS = 50;

async function send(type, payload) {
  const startedAt = performance.now();
  const res = await chrome.runtime.sendMessage({ type, payload });
  const elapsed = performance.now() - startedAt;

  if (!res?.ok) throw new Error(res?.error ?? "no response from background");

  if (elapsed > SLOW_MESSAGE_MS) {
    const { handler = 0, sinceWorkerStart = 0 } = res.timing ?? {};
    const cold = sinceWorkerStart < elapsed + 50 ? "，worker 剛啟動" : "";
    console.log(
      TAG,
      `${type} ${Math.round(elapsed)}ms（背景處理 ${Math.round(handler)}ms，` +
        `worker 已運行 ${Math.round(sinceWorkerStart)}ms${cold}）`
    );
  }
  return res.data;
}

/**
 * Serialises scans. The observer, the verify timers and SPA navigation can all
 * ask for one at the same moment, and two passes interleaving their DOM edits
 * would mark the same text twice. A request that arrives mid-scan is collapsed
 * into a single follow-up.
 */
let scanning = false;
let scanQueued = false;

async function scan(reason) {
  if (scanning) {
    scanQueued = true;
    return;
  }
  scanning = true;
  try {
    await runScan(reason);
  } finally {
    scanning = false;
    if (scanQueued) {
      scanQueued = false;
      scan("queued").catch(report);
    }
  }
}

// popup.js reaches the background through this; content/ has no other route.
VK.send = send;

/**
 * Called after the card removes a word the reader says they know. Without it
 * the watchdog sees fewer marks than it placed and re-scans the whole article
 * to put back a word we just deliberately took away.
 */
VK.marksChanged = function marksChanged() {
  expectedMarks = aliveMarks();
};

/**
 * Forces a full pass. Undoing "我認識" has to put the word's marks back, and
 * they can only be placed by tokenising again -- clearing the signature is what
 * stops runScan from deciding nothing has changed.
 */
VK.rescan = function rescan() {
  lastSignature = "";
  return scan("known changed");
};

/**
 * The words the post-reading screen will ask about (§4 layer 3).
 *
 * Built during the scan and not a moment later: the sentence for each one comes
 * from `hits`, and applyMarks splits the text nodes those positions refer to.
 * After marking there is nothing left to read them from.
 *
 * Ordered by score, so the first questions are the words that came closest to
 * being marked -- which is where the reader's real misses turned out to live
 * (relapse 0.55, forsake 0.55, curriculum 0.58).
 *
 * Eight, one panel's worth: an article asks about its eight closest words and
 * no more (the reader's rule, 2026-09-28; screen.js fixes the eight when the
 * panel is first opened). The pool used to be 25, so that words clicked while
 * reading could be replaced from further down -- which is padding the panel,
 * the thing the reader asked to stop. A word clicked while reading now simply
 * leaves one question fewer.
 */
const SCREEN_POOL = 8;

/**
 * No question below this score, however few that leaves. The panel used to
 * fill its eight from anything rarer than the threshold word, down to scores
 * of a few hundredths -- and a panel that mostly asks about words the reader
 * plainly knows is one they stop trusting (their words, 2026-09-28). Better
 * three good questions than eight padded ones; with none the button stays away.
 *
 * 0.35 is where the evidence puts it. The reader's real misses among unmarked
 * words sat in 0.35-0.6 when the weak underline was measured, and in their own
 * export (2026-09-11) the Alt+clicks under the line were curriculum 0.58,
 * forsake and relapse 0.55, extraordinarily 0.46 -- then hungary 0.34,
 * threshold 0.27, kindergarten 0.20, classroom 0.09, looked up for some other
 * reason. Nine words is thin, so each answer now carries the score it was asked
 * at (SCREEN_RESULT's `score`) and this can be set from the answers themselves.
 */
const SCREEN_FLOOR = 0.35;

/**
 * Words the reader has already dealt with in this article, so the screen does
 * not ask about them again: answered in the panel, or opened in a card while
 * reading -- they looked, they decided. Kept for the article, not the scan:
 * screen.js clears it when the URL changes. It used to be cleared on every
 * scan, and a rescan comes after every panel with a 不會 in it, so what the
 * reader had dealt with was forgotten the moment the underlines were drawn.
 */
VK.screened = new Set();

function screenCandidates(scores, byLemma, linkedByLemma) {
  const out = [];
  for (const entry of scores) {
    if (entry.state === "known" || entry.state === "learning") continue;
    if (entry.score < SCREEN_FLOOR) continue;
    if (byLemma.has(entry.lemma)) {
      if (entry.level !== "none") continue;
      out.push({ entry, hit: byLemma.get(entry.lemma)[0], unmarkable: false });
    } else if (linkedByLemma.has(entry.lemma) && entry.state !== "unknown") {
      // Met only inside a link: nothing could be underlined (constraint #8),
      // so the screen is the one place the reader gets asked -- and the words
      // the marking would have picked come first, by score, like the rest.
      // Once answered 不會 the word is `unknown` and stays so, and unlike a
      // marked word it never leaves the pool by being marked, so it is left
      // out here or it would be asked again on every scan.
      out.push({ entry, hit: linkedByLemma.get(entry.lemma)[0], unmarkable: true });
    }
  }
  out.sort((a, b) => b.entry.score - a.entry.score);

  const picked = [];
  for (const { entry, hit, unmarkable } of out.slice(0, SCREEN_POOL)) {
    const context = VK.sentenceAround(hit.textNode, hit.offset, hit.length);
    if (!context) continue;
    picked.push({ lemma: entry.lemma, score: entry.score, surface: hit.surface, context, unmarkable });
  }
  return picked;
}

/**
 * Repaints one word at a new level, now, without waiting for anything.
 *
 * Adding a word to Anki used to wait out the round trip before the mark
 * changed -- 2.4 seconds with Anki closed -- and then paid for a full rescan,
 * which cleared every mark on the page and tripped the watchdog into blaming
 * the site for removing them. The decision is made the moment the button is
 * pressed, so the page can say so immediately; scoreOf is patched too, or the
 * next remark would put the old line back.
 *
 * @returns {number} marks repainted; 0 when the word has none yet, which is
 * the Alt+click case and the only one that still needs a scan.
 */
VK.setLevel = function setLevel(lemma, level) {
  const entry = VK.article?.scoreOf?.get(lemma);
  if (entry) VK.article.scoreOf.set(lemma, { ...entry, level });
  return VK.relabel(lemma, level);
};

/** How many of our marks are currently in the page. */
function aliveMarks() {
  return document.querySelectorAll("mark[data-vk-lemma]").length;
}

/** Puts the marks back if something on the page throws them away. */
function watchMarks() {
  clearInterval(markWatchTimer);
  if (expectedMarks < 1) return;

  const until = Date.now() + MARK_WATCH_MS;
  markWatchTimer = setInterval(() => {
    // Counting, not just looking. A framework that rebuilds the article takes
    // the marks in it and leaves the ones outside, so "is there still a mark
    // anywhere" answers yes while the page the reader is looking at is bare.
    const alive = aliveMarks();
    if (alive >= expectedMarks) {
      if (Date.now() > until) clearInterval(markWatchTimer);
      return;
    }
    clearInterval(markWatchTimer);
    if (remarks >= REMARK_BUDGET) {
      console.warn(TAG, `the page keeps removing marks; gave up after ${REMARK_BUDGET} tries`);
      return;
    }
    console.log(TAG, `${expectedMarks - alive} of ${expectedMarks} marks removed by the page, re-marking`);
    scan("remark").catch(report);
  }, MARK_POLL_MS);
}

async function runScan(reason) {
  const found = VK.findArticleRoot();
  if (!found) {
    // Worth saying out loud: losing a root we had is a different problem from
    // never finding one, and both end up here.
    if (VK.article) console.warn(TAG, `lost the article root (${reason})`);
    else if (VK.lastSkip) console.log(`${TAG} 不是文章，略過（${VK.lastSkip.reason}）`);
    VK.article = null;
    return;
  }

  // Re-extracting is cheap next to tokenising, so the guard sits here rather
  // than in the observer: same URL and same amount of text means nothing we
  // care about moved.
  const signature = `${location.href}|${found.root.textContent.length}`;
  if (signature === lastSignature) {
    const lost = expectedMarks > 0 && aliveMarks() < expectedMarks;
    if (!lost || remarks >= REMARK_BUDGET) return;
    remarks += 1;
    reason = `remark ${remarks}/${REMARK_BUDGET}`;
  } else {
    lastSignature = signature;
    remarks = 0;
  }

  // Marks from the previous pass are unwrapped first, so tokenising always sees
  // the page as the site wrote it. Wrapping changes no text, which is why the
  // signature above is the same either side of a marking pass.
  //
  // Cleared document-wide rather than under the root: Readability can settle on
  // a different element after a rebuild, and marks left outside the new root
  // would never be reachable again.
  VK.clearMarks(document.body);

  const startedAt = performance.now();
  const hits = VK.collectWords(found.blocks);
  // Words inside links: never marked (constraint #8), but scored, so the
  // post-reading screen can ask about the ones the marking would have chosen.
  // Only the lemmas met nowhere else count as link words -- a word that also
  // appears in plain text is marked there like any other.
  const linkHits = VK.collectWords(found.blocks, { insideLinks: true });
  const lemmaOf = await send("LEMMATIZE", { surfaces: VK.surfacesOf([...hits, ...linkHits]) });
  const byLemma = VK.groupByLemma(hits, lemmaOf);
  const linkedByLemma = VK.groupByLemma(linkHits, lemmaOf);
  for (const lemma of byLemma.keys()) linkedByLemma.delete(lemma);

  const scores = await send("SCORE_BATCH", {
    lemmas: [...byLemma.keys(), ...linkedByLemma.keys()],
    url: location.href,
  });
  const scoreOf = new Map(scores.map((entry) => [entry.lemma, entry]));
  // Link-only words are not in here: nothing is drawn for them, so recording
  // them as marked would decay them for being "read past" (§6.2 rule 5).
  const marked = scores.filter((entry) => entry.level !== "none" && byLemma.has(entry.lemma));
  const elapsed = Math.round(performance.now() - startedAt);

  // hits carry live text node references, which applyMarks invalidates as it
  // splits them. Anything needing positions must read them before this point;
  // T5 works from the clicked <mark> instead.
  const screen = screenCandidates(scores, byLemma, linkedByLemma);
  VK.article = { ...found, hits, byLemma, scoreOf, marked, screen };

  const marking = await VK.applyMarks(VK.article);
  expectedMarks = marking.marked;

  watchMarks();
  VK.offerScreen?.(VK.article);

  send("RECORD_MARKS", {
    url: location.href,
    // weak words count as exposure too: the reader saw a mark and read past it,
    // which is exactly what rule 5 measures.
    marks: marked.map((entry) => ({
      lemma: entry.lemma,
      occurrences: byLemma.get(entry.lemma)?.length ?? 1,
    })),
  }).catch(report);

  // P0 diagnostic: which words the reader keeps skipping, and which have gone
  // quiet because of it. Spec §6.2 rule 5 is invisible from the page otherwise,
  // and its acceptance is "read five articles and check the verdicts by hand".
  const decaying = scores.filter((entry) => entry.ignored > 0);
  if (decaying.length) {
    const silenced = decaying.filter((entry) => entry.state === "known");
    console.log(
      `${TAG} 衰減中 ${decaying.length} 字` +
        (silenced.length ? `，其中 ${silenced.length} 字已轉 known` : ""),
      decaying
        .slice()
        .sort((a, b) => b.ignored - a.ignored)
        .slice(0, 20)
        .map((entry) => `${entry.lemma} ${entry.score.toFixed(2)} (略過 ${entry.ignored})`)
    );
  }

  const tally = { strong: 0, weak: 0, learning: 0 };
  for (const entry of marked) tally[entry.level] = (tally[entry.level] ?? 0) + 1;

  console.log(
    `${TAG} ${byLemma.size} lemmas / ${hits.length} occurrences, ` +
      `marked ${marking.marked} in ${marking.lemmas} words ` +
      `(strong ${tally.strong} / weak ${tally.weak} / learning ${tally.learning}, ` +
      `快篩候選 ${screen.length}` +
      (linkedByLemma.size ? `，連結裡 ${linkedByLemma.size} 字只能快篩` : "") +
      `) ` +
      `(scan ${elapsed}ms, mark ${Math.round(marking.elapsed)}ms` +
      (marking.wall - marking.elapsed > 50
        ? `, +${Math.round(marking.wall - marking.elapsed)}ms waiting for idle`
        : "") +
      `) ` +
      `(${reason}, root <${found.root.tagName.toLowerCase()}>, ${found.blocks.length} blocks, ` +
      `正文分數 ${found.prose})` +
      (found.title ? ` -- ${found.title}` : ""),
    marked
      .slice()
      .sort((a, b) => b.score - a.score)
      .slice(0, 20)
      .map((entry) => `${entry.lemma} ${entry.score.toFixed(2)}`)
  );
}

function onPageChanged() {
  if (location.href !== lastHref) {
    // SPA navigation: the Economist swaps articles without a reload.
    lastHref = location.href;
    lastSignature = "";
    blindRescans = BLIND_RESCAN_BUDGET;
    // A new article is a new set of questions; nothing dealt with carries over.
    if (VK.resetScreen) VK.resetScreen();
    else VK.screened.clear();
    scan("navigation").catch(report);
    return;
  }
  if (VK.article) {
    scan("mutation").catch(report);
    return;
  }
  // Not an article page so far. Give late-loading content a few chances, then
  // stop paying for Readability on every mutation of somebody's web app.
  if (blindRescans-- > 0) scan("mutation").catch(report);
}

/**
 * Fetches the definition of a word the pointer has settled on.
 *
 * The card opens in well under a tick, but the definition behind it is a
 * network round trip -- measured between 71ms and 2.4 seconds. Asking for it
 * while the reader is still moving towards the word turns most clicks into a
 * cache hit, and the ones it misses are no worse than before.
 *
 * Only marked words, only once each, and only after the pointer has actually
 * stopped: sweeping across a paragraph should not fetch everything in it.
 */
/** The viewport rectangle of one word inside a text node. */
function rectOf(hit) {
  const range = document.createRange();
  range.setStart(hit.textNode, hit.offset);
  range.setEnd(hit.textNode, hit.offset + hit.length);
  return range.getBoundingClientRect();
}

function onClick(event) {
  if (event.button !== 0 || !VK.openPopup) return;

  // Alt+click works anywhere, marked word or not -- the spec wants the gesture
  // unconditional. What it RECORDS depends on what it landed on, though, not on
  // the modifier: §5.2 defines click_manual as a click on an unmarked word,
  // because that is the only thing that makes it a miss signal.
  //
  // It used to record click_manual whenever Alt was held. 14 of the reader's
  // first 31 were on words that were already underlined, which pushed the miss
  // rate from 9.7% to 16.3% -- across §6.3's 15% line, so calibration would
  // have decided to mark MORE on the strength of clicks that proved the
  // marking had worked.
  if (event.altKey) {
    const hit = VK.wordAtPoint(event.clientX, event.clientY);
    if (!hit) return;
    event.preventDefault();
    event.stopPropagation();
    const onMark =
      event.target instanceof Element && event.target.closest("mark[data-vk-lemma]");
    // Inside a link nothing could have been marked (constraint #8), so the
    // click says nothing about the marking and must not count as a miss (§6.3).
    const inLink = event.target instanceof Element && Boolean(event.target.closest("a"));
    VK.openPopup({
      ...hit,
      rect: rectOf(hit),
      source: onMark ? "marked" : "manual",
      unmarkable: inLink && !onMark,
    }).catch(report);
    return;
  }

  const mark = event.target instanceof Element
    ? event.target.closest("mark[data-vk-lemma]")
    : null;
  if (!mark || !mark.firstChild) return;

  event.preventDefault();
  event.stopPropagation();
  VK.openPopup({
    lemma: mark.getAttribute("data-vk-lemma"),
    surface: mark.textContent.toLowerCase(),
    textNode: mark.firstChild,
    offset: 0,
    length: mark.textContent.length,
    rect: mark.getBoundingClientRect(),
    source: "marked",
  }).catch(report);
}

/**
 * Alt+Shift+A opens a card for the selected phrase.
 *
 * §7.4 keeps a phrase whole: the phrase itself is the lemma, with no
 * lemmatisation and no word family, because "dark factory" is not a form of
 * "dark" or of "factory".
 */
/** The first text node the selection actually covers, and where it starts. */
function selectionAnchor(range) {
  if (range.startContainer.nodeType === Node.TEXT_NODE) {
    return { node: range.startContainer, offset: range.startOffset };
  }
  // Dragging a selection routinely starts on an element boundary rather than
  // inside a text node, so walk forward to the first text the range covers.
  const walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (range.intersectsNode(node) && node.nodeValue.trim()) {
      return { node, offset: 0 };
    }
  }
  return null;
}

function onKeydown(event) {
  // event.code rather than event.key: with Alt held, and on a machine with a
  // non-Latin input method installed, the key value is not dependable. The
  // physical key is.
  if (!event.altKey || !event.shiftKey) return;
  // Alt+Shift+S opened the post-reading screen until 2026-09-28. The reader had
  // it removed: the button at the end of the article is the one way in.
  if (event.code !== "KeyA") return;
  if (!VK.openPopup) return;

  const selection = window.getSelection();
  const raw = selection?.toString() ?? "";
  const phrase = raw.replace(/\s+/g, " ").trim().toLowerCase();
  if (!phrase) return; // nothing selected; the reader meant something else

  // Everything below used to fail silently, which made the shortcut look dead
  // when it was merely being fussy.
  if (phrase.length < 3 || !/^[a-z][a-z '-]*[a-z]$/.test(phrase)) {
    console.warn(TAG, "Alt+Shift+A 需要一段英文片語，選到的是：", JSON.stringify(raw.slice(0, 60)));
    return;
  }

  const anchor = selectionAnchor(selection.getRangeAt(0));
  if (!anchor) {
    console.warn(TAG, "Alt+Shift+A：選取範圍裡找不到文字節點");
    return;
  }

  event.preventDefault();
  VK.openPopup({
    lemma: phrase,
    surface: phrase,
    textNode: anchor.node,
    offset: anchor.offset,
    length: Math.min(phrase.length, anchor.node.nodeValue.length - anchor.offset),
    rect: selection.getRangeAt(0).getBoundingClientRect(),
    source: "manual",
  }).catch(report);
}

function report(err) {
  // Reloading the extension orphans this script's port; that is expected noise
  // during development, not something the page owner needs to see.
  console.warn(TAG, "content script stopped:", err.message);
}

/** A listed domain covers its subdomains: "economist.com" allows www.economist.com. */
function allowedHere(allowedSites) {
  const host = location.hostname.toLowerCase();
  return allowedSites.some((site) => host === site || host.endsWith(`.${site}`));
}

async function main() {
  // Before anything reads the page. On a site that is not listed this script
  // does nothing at all -- no extraction, no tokenising, no storage.
  const { allowedSites } = await send("GET_SETTINGS");
  if (!allowedHere(allowedSites)) {
    console.log(
      TAG,
      `${location.hostname} 不在允許清單裡，這一頁完全不處理`,
      "（設定頁可以加）"
    );
    return;
  }

  // Installed before the first scan rather than after it. A framework that
  // rebuilds the article during hydration would otherwise wipe the marks while
  // nothing was listening, and the page would settle with no marks and no way
  // back. Marking itself is wrapped in watcher.silence(), so having the observer
  // up early costs nothing.
  watcher = VK.watchPage(onPageChanged);
  VK.watcher = watcher; // mark.js wraps its DOM writes in watcher.silence()

  // Capture phase: sites bind their own click handlers on the article, and a
  // click meant for us should not also count as a click for them.
  document.addEventListener("click", onClick, true);
  document.addEventListener("keydown", onKeydown, true);

  await scan("load");
}

main().catch(report);
