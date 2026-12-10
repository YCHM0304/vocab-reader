/**
 * Finds the LIVE article root for the current page.
 *
 * Readability is built to chew on a throwaway clone and hand back an HTML
 * string, but we need to mark text inside the real DOM (T4), so the string is
 * useless to us. The way across:
 *
 *   1. stamp every element in the live page with data-vk-node="<n>"
 *   2. clone the document and let Readability pick the article out of the clone
 *   3. read the stamps off the elements that survived and look the same
 *      elements up in the live page
 *   4. take their common ancestor
 *
 * This works because Readability only ever removes class and presentational
 * attributes (align, width, style, ...), so data-* stamps come through intact,
 * and because the `serializer` option lets us keep the element instead of its
 * innerHTML.
 */

globalThis.VK ??= {};

(() => {
  const STAMP = "data-vk-node";

  // Elements that actually hold prose. Anchoring on these rather than on every
  // surviving node keeps one stray sidebar link from dragging the common
  // ancestor all the way up to <body>.
  const CONTENT_SELECTOR = "p, li, blockquote, h1, h2, h3, h4, h5, h6, dd, dt, figcaption, td";

  function commonAncestor(nodes) {
    let ancestor = nodes[0] ?? null;
    for (const node of nodes) {
      while (ancestor && !ancestor.contains(node)) {
        ancestor = ancestor.parentElement;
      }
      if (!ancestor) return null;
    }
    return ancestor;
  }

  /** Share of the kept text a container must hold to count as the article. */
  const PROSE_SHARE = 0.8;

  /**
   * Narrows the kept blocks to the ones inside the article proper.
   *
   * Readability keeps more than the prose: on the Economist the "Sign up to our
   * Bartleby newsletter" heading survives, sitting well below the article in a
   * promo box. Blocks like that are outliers by text mass -- thirty characters
   * against several thousand -- so the article is the deepest container holding
   * nearly all of it, and anything outside that container goes.
   *
   * Falling back to every block is the right answer when no container qualifies:
   * an article split across sibling containers is unusual but real, and marking
   * one stray heading beats marking nothing.
   */
  function proseOnly(blocks) {
    const lengthOf = (element) => element.textContent.length;
    const total = blocks.reduce((sum, block) => sum + lengthOf(block), 0);
    if (!total) return blocks;

    // Start from the longest block: whatever else it is, it is prose.
    const anchor = blocks.reduce((a, b) => (lengthOf(b) > lengthOf(a) ? b : a));

    for (let element = anchor; element && element !== document.body; element = element.parentElement) {
      const held = blocks.reduce(
        (sum, block) => sum + (element.contains(block) ? lengthOf(block) : 0),
        0
      );
      if (held / total >= PROSE_SHARE) {
        return blocks.filter((block) => element.contains(block));
      }
    }
    return blocks;
  }

  /**
   * How much real prose a page needs before it counts as an article at all.
   *
   * Readability answers "what is the article here", never "is there one". It is
   * happy to name the best few blocks on a page that has no article, and it did:
   * the reader's Gmail inbox was extracted like an article for two days, putting
   * "noreply", "myaccount", "epassbook" and "coupang" into the vocabulary store.
   * Six of thirteen pages in their first week were not articles, and every word
   * from them dilutes the rates §6.3 calibrates against.
   *
   * The shape is Readability's own isProbablyReaderable, which our vendored copy
   * does not export: only paragraphs past MIN_BLOCK count, each contributing
   * sqrt(length - MIN_BLOCK), so a page carried by many short blocks scores far
   * below one with sustained paragraphs. It runs on the blocks proseOnly already
   * kept, not on the raw page, so a promo box full of text cannot vouch for a
   * page with no article behind it.
   *
   * Only paragraph-like elements count. Table cells are data, not prose, and
   * counting them was the first version's undoing: a Gmail inbox is a <table>
   * whose every row is a <td> holding sender, subject and snippet -- a shade
   * over MIN_BLOCK each, five hundred of them -- and it scored 1085 where a BBC
   * article scores 75. Mean block length does not separate the two (146 against
   * 145 characters); what differs is that one is a document and the other is a
   * grid, and the tag says so. Five hundred rows of 305-character cells score
   * 6457 counting <td> and 0 without, while every real article measured below
   * is unchanged either way.
   *
   * MIN_PROSE is not upstream's 20. Running this exact pipeline over real pages:
   *
   *   BBC article        75      BBC news index     34
   *   BBC article       114      BBC sport index     4
   *   BBC article       246
   *
   * 20 would have let the news index through -- 162 blocks of headline summary,
   * exactly the kind of page that fills the store with junk. 50 is the midpoint
   * between the lowest article and the highest non-article.
   *
   * What this does NOT solve: pages that are genuinely long-form English the
   * reader simply does not want studied. The Anki documentation scores 389. No
   * content heuristic can exclude that -- it is prose. Site scope is the tool
   * for those, not this gate.
   */
  const MIN_BLOCK = 140;
  const MIN_PROSE = 50;
  const PROSE_TAGS = new Set(["P", "LI", "BLOCKQUOTE", "DD", "FIGCAPTION"]);

  /**
   * @param {Set<Element>} paragraphs live <div>s that were read as paragraphs
   *        (divsToParagraphs); they count as the <p> they were read as.
   */
  function proseScore(blocks, paragraphs) {
    return blocks.reduce((score, block) => {
      if (!PROSE_TAGS.has(block.tagName) && !paragraphs.has(block)) return score;
      const length = block.textContent.trim().length;
      return length < MIN_BLOCK ? score : score + Math.sqrt(length - MIN_BLOCK);
    }, 0);
  }

  /** HTML's block-level elements. A <div> holding none of them holds running text. */
  const BLOCK_SELECTOR = [
    "address", "article", "aside", "blockquote", "dd", "details", "dialog", "div", "dl", "dt",
    "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6",
    "header", "hgroup", "hr", "li", "main", "nav", "ol", "p", "pre", "section", "table", "ul",
  ].join(", ");

  /** Readability's own floor for a paragraph worth scoring. */
  const MIN_PARAGRAPH = 25;

  /**
   * In the clone Readability is about to parse, turns every <div> that holds
   * nothing but running text into the <p> it is.
   *
   * Left alone, Readability rebuilds such a <div> itself, into <p>s it creates
   * ("Put phrasing content into paragraphs" in _grabArticle), and a <p> it
   * creates carries no stamp: the paragraph can no longer be found in the page.
   * An Economist interactive page writes all of its prose that way. What could
   * still be found were headings and chart labels, the prose scored 0, and the
   * page was skipped as not an article.
   *
   * Matching the rebuilt text back to the page was the first fix, and it did
   * not survive the real page. Readability does more than rename: it splits a
   * paragraph at any inline element missing from its phrasing list -- a custom
   * tag, <u>, an <svg> icon -- and at <br><br>, and it drops buttons and
   * aria-hidden pieces, so the text stops matching. A local copy of each of
   * those six shapes still scored 0. Readability does not rebuild a <p>, so
   * renaming the <div> first keeps the stamp through all of them.
   *
   * Cells are left alone: they are data, which is the Gmail lesson above.
   *
   * @returns {Set<string>} the stamps of the divs renamed
   */
  function divsToParagraphs(doc) {
    const renamed = new Set();
    for (const div of doc.body?.querySelectorAll("div") ?? []) {
      if (div.querySelector(BLOCK_SELECTOR) || div.closest("td, th")) continue;
      if (div.textContent.trim().length < MIN_PARAGRAPH) continue;
      const p = doc.createElement("p");
      for (const { name, value } of [...div.attributes]) p.setAttribute(name, value);
      p.append(...div.childNodes);
      div.replaceWith(p);
      const id = p.getAttribute(STAMP);
      if (id !== null) renamed.add(id);
    }
    return renamed;
  }

  /**
   * The renamed paragraph an unstamped block was cut out of, if any.
   *
   * Readability still splits a <p> at <br><br>, turning it back into a <div>
   * of <p>s it creates; those pieces belong to the paragraph they came from.
   * Anything whose nearest stamped ancestor is not such a paragraph stays lost,
   * as it always was.
   */
  function stampOfParagraphAround(element, renamed) {
    for (let node = element.parentElement; node; node = node.parentElement) {
      const id = node.getAttribute(STAMP);
      if (id !== null) return renamed.has(id) ? id : null;
    }
    return null;
  }

  /** Document order, which the "first occurrence only" marking depends on. */
  function inDocumentOrder(elements) {
    return elements.sort((a, b) =>
      a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
    );
  }

  /** "DIV 12、H2 5" -- what a skipped page's blocks were, for the console line. */
  function tally(blocks) {
    const counts = new Map();
    for (const block of blocks) counts.set(block.tagName, (counts.get(block.tagName) ?? 0) + 1);
    return [...counts]
      .sort((a, b) => b[1] - a[1])
      .map(([tag, n]) => `${tag} ${n}`)
      .join("、");
  }

  /** Document order, which the "first occurrence only" marking depends on. */
  function inDocumentOrder(elements) {
    return elements.sort((a, b) =>
      a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
    );
  }

  /**
   * An article is a document, not a grid. Landing on a table means Readability
   * found the best text on a page laid out as rows -- a mail client, a
   * dashboard, a spreadsheet -- and none of those are worth studying.
   */
  const GRID_TAGS = new Set(["TABLE", "TBODY", "THEAD", "TFOOT", "TR", "TD", "TH"]);

  /** Drops any element already contained by another in the list. */
  function outermost(elements) {
    return elements.filter(
      (element, i) => !elements.some((other, j) => j !== i && other.contains(element))
    );
  }

  /**
   * One reading of the stamped page: Readability on a clone, its choice mapped
   * back to live elements, and the verdict on whether that is an article.
   *
   * @param {boolean} divParagraphs read text-only <div>s as <p>s first
   * @returns {{ found: object } | { skip: { reason: string, grid?: boolean } }}
   */
  function read(divParagraphs) {
    const clone = document.cloneNode(true);
    const renamed = divParagraphs ? divsToParagraphs(clone) : new Set();

    const article = new Readability(clone, {
      serializer: (el) => el, // hand back the element, not its innerHTML
      disableJSONLD: true, // we want the node; metadata costs work we skip
    }).parse();
    if (!article?.content) return { skip: { reason: "Readability 認不出這頁的正文" } };

    let kept = [...article.content.querySelectorAll(CONTENT_SELECTOR)];
    if (!kept.length) kept = [...article.content.querySelectorAll(`[${STAMP}]`)];

    const found = new Set();
    for (const element of kept) {
      const id =
        element.getAttribute(STAMP) ??
        (renamed.size ? stampOfParagraphAround(element, renamed) : null);
      const live = id === null ? null : document.querySelector(`[${STAMP}="${id}"]`);
      if (live) found.add(live);
    }
    if (!found.size) {
      return { skip: { reason: `Readability 挑出的 ${kept.length} 個區塊對不回頁面上的元素` } };
    }
    const live = inDocumentOrder([...found]);
    const paragraphs = new Set(live.filter((element) => renamed.has(element.getAttribute(STAMP))));

    const root = commonAncestor(live);
    // Landing on <body> means the pieces Readability kept are scattered all
    // over the page -- that is a failed extraction, not an article. What the
    // prose would have scored is reported anyway: it is the difference between
    // scattered scraps and an article laid out as top-level sections.
    if (!root || root === document.body || root === document.documentElement) {
      const prose = Math.round(proseScore(proseOnly(outermost(live)), paragraphs));
      const tag = root ? root.tagName.toLowerCase() : "無";
      return {
        skip: { reason: `${live.length} 個區塊散在整頁，共同祖先是 <${tag}>，正文分數 ${prose}` },
      };
    }

    // The blocks, not their common ancestor, are the article. On the Economist
    // the ancestor also swallows the newsletter promo and the "Explore more"
    // rail that sit beside the prose, and marking those is worse than missing
    // a stray sentence.
    const blocks = proseOnly(outermost(live));
    const prose = Math.round(proseScore(blocks, paragraphs));

    if (GRID_TAGS.has(root.tagName)) {
      return {
        skip: {
          grid: true,
          reason: `正文落在 <${root.tagName.toLowerCase()}> 裡，是表格不是文章；正文分數 ${prose}`,
        },
      };
    }
    if (prose < MIN_PROSE) {
      return {
        skip: { reason: `正文分數 ${prose} < ${MIN_PROSE}，${blocks.length} 個區塊：${tally(blocks)}` },
      };
    }
    return { found: { root, blocks, title: article.title ?? null, prose } };
  }

  /**
   * @returns {{ root: Element, blocks: Element[], title: string|null } | null}
   *          `blocks` is what actually gets tokenised; `root` only exists to
   *          give the signature check and the observer something to hold.
   *          null when the page has no article Readability is willing to name,
   *          or when what it named is too thin to be one. `VK.lastSkip.reason`
   *          says which, for the console line in index.js.
   */
  VK.findArticleRoot = function findArticleRoot() {
    VK.lastSkip = null;
    if (typeof Readability !== "function" || !document.body) return null;

    const stamped = document.body.querySelectorAll("*");
    stamped.forEach((el, i) => el.setAttribute(STAMP, String(i)));

    try {
      const asWritten = read(false);
      if (asWritten.found) return asWritten.found;
      if (asWritten.skip.grid) {
        VK.lastSkip = asWritten.skip;
        return null;
      }

      // Only a page that fails as written is read a second time, with its
      // text-only <div>s as paragraphs. A page whose prose is in <p>s passes
      // the first reading and is never read any differently; the cost -- a
      // second parse -- falls on pages that were about to be skipped.
      const withDivParagraphs = read(true);
      if (withDivParagraphs.found) return withDivParagraphs.found;

      VK.lastSkip = {
        reason: `${asWritten.skip.reason}；把 <div> 當段落再讀一次：${withDivParagraphs.skip.reason}`,
      };
      return null;
    } finally {
      stamped.forEach((el) => el.removeAttribute(STAMP));
    }
  };
})();
