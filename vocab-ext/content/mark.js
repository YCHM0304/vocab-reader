/**
 * Wraps the words worth marking in <mark> elements.
 *
 * Two things make this safe to run on somebody else's page:
 *
 *   * Occurrences inside one text node are wrapped RIGHT TO LEFT. Splitting a
 *     text node invalidates every offset after the split, so going backwards
 *     keeps the offsets we have not used yet correct.
 *   * Every DOM write goes through the observer's silence() and the whole pass
 *     runs in requestIdleCallback batches, so marking neither retriggers a
 *     rescan nor blocks the page.
 *
 * Wrapping changes the shape of the DOM but not one character of its text, so
 * the article signature in index.js is identical before and after -- a second
 * layer of protection against marking in a loop.
 */

globalThis.VK ??= {};

(() => {
  const MARK_ATTR = "data-vk-lemma";
  const BATCH_SIZE = 200; // text nodes per idle slice

  function idle(fn) {
    return typeof requestIdleCallback === "function"
      ? requestIdleCallback(fn, { timeout: 500 })
      : setTimeout(fn, 0);
  }

  function silence(fn) {
    return VK.watcher ? VK.watcher.silence(fn) : fn();
  }

  /** Wraps one occurrence. Returns false when the DOM moved under us. */
  function wrapOccurrence({ hit, lemma, level }) {
    const { textNode, offset, length, surface } = hit;
    if (!textNode.parentNode) return false;

    const text = textNode.nodeValue;
    if (text.slice(offset, offset + length).toLowerCase() !== surface) return false;

    textNode.splitText(offset + length); // tail, left in place as a sibling
    const word = textNode.splitText(offset);

    const element = document.createElement("mark");
    element.className = `vk-${level}`;
    element.setAttribute(MARK_ATTR, lemma);
    word.replaceWith(element);
    element.appendChild(word);
    return true;
  }

  /**
   * @param {{ byLemma: Map, scoreOf: Map }} article from index.js
   * @returns {Promise<{ marked: number, lemmas: number, elapsed: number, wall: number }>}
   *          `elapsed` is time spent wrapping, `wall` includes idle waiting.
   */
  VK.applyMarks = function applyMarks({ byLemma, scoreOf }) {
    const byNode = new Map();
    let lemmas = 0;

    // One mark per word per article (§3.3), the first occurrence only.
    //
    // Earlier versions marked every occurrence and faded the repeats. The fade
    // could not be seen -- a dotted rule disappears below about half alpha, so
    // the usable range was too narrow to carry a distinction -- and it was
    // aimed at the wrong thing anyway. Across seven articles, 180 of 207 marked
    // words appeared exactly once; the noise came from the handful that
    // appeared many times (neocloud 14, carmaker 11), and nothing but marking
    // fewer of them helps that. This drops a quarter of all marks.
    for (const [lemma, occurrences] of byLemma) {
      const level = scoreOf.get(lemma)?.level;
      if (!level || level === "none") continue;
      const hit = occurrences[0];
      if (!hit) continue;
      lemmas++;
      const item = { hit, lemma, level };
      let list = byNode.get(hit.textNode);
      if (!list) byNode.set(hit.textNode, (list = []));
      list.push(item);
    }

    // Right to left within each node, so earlier offsets survive the splits.
    for (const list of byNode.values()) {
      list.sort((a, b) => b.hit.offset - a.hit.offset);
    }

    const nodes = [...byNode.values()];
    const startedAt = performance.now();
    let cursor = 0;
    let marked = 0;
    // Time spent wrapping, as opposed to time spent waiting for the browser to
    // go idle. On a page still busy hydrating the wait dwarfs the work, and
    // reporting the two as one number makes marking look far more expensive
    // than it is.
    let working = 0;

    return new Promise((resolve) => {
      function step() {
        const until = Math.min(cursor + BATCH_SIZE, nodes.length);
        const sliceStart = performance.now();
        silence(() => {
          for (; cursor < until; cursor++) {
            for (const item of nodes[cursor]) {
              if (wrapOccurrence(item)) marked++;
            }
          }
        });
        working += performance.now() - sliceStart;

        if (cursor < nodes.length) idle(step);
        else resolve({ marked, lemmas, elapsed: working, wall: performance.now() - startedAt });
      }
      if (!nodes.length) resolve({ marked: 0, lemmas: 0, elapsed: 0, wall: 0 });
      else idle(step);
    });
  };

  /**
   * Unwraps marks, putting the text back exactly as it was.
   *
   * @param {Element|Document} [root]
   * @param {string} [lemma] only this word; omit for every mark under root
   * @returns {number} marks removed
   */
  VK.clearMarks = function clearMarks(root, lemma) {
    const scope = root ?? document.body;
    if (!scope) return 0;

    const selector = lemma
      ? `mark[${MARK_ATTR}="${CSS.escape(lemma)}"]`
      : `mark[${MARK_ATTR}]`;
    const marks = [...scope.querySelectorAll(selector)];
    if (!marks.length) return 0;

    silence(() => {
      const parents = new Set();
      for (const element of marks) {
        const parent = element.parentNode;
        if (!parent) continue;
        while (element.firstChild) parent.insertBefore(element.firstChild, element);
        parent.removeChild(element);
        parents.add(parent);
      }
      // Merges the split halves back into single text nodes, so a later pass
      // sees the same DOM it would have seen if we had never marked at all.
      for (const parent of parents) parent.normalize();
    });

    return marks.length;
  };

  /**
   * Swaps the line style on a word already marked, without a scan.
   *
   * @returns {number} marks changed; 0 when the word has none on the page
   */
  VK.relabel = function relabel(lemma, level) {
    const scope = VK.article?.root ?? document.body;
    if (!scope) return 0;
    const marks = [...scope.querySelectorAll(`mark[${MARK_ATTR}="${CSS.escape(lemma)}"]`)];
    if (!marks.length) return 0;
    silence(() => {
      for (const element of marks) element.className = `vk-${level}`;
    });
    return marks.length;
  };

  /** "我認識" in T5 calls this to clear one word from the whole article. */
  VK.unmark = function unmark(lemma) {
    return VK.clearMarks(VK.article?.root, lemma);
  };
})();
