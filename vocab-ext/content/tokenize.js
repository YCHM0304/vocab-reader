/**
 * Walks the article root and collects every word worth scoring, together with
 * where it sits in the DOM so T4 can wrap it without re-searching the page.
 *
 * Lemmatisation itself happens in the background (it owns lemma.json and
 * freq.json); this file only produces the surface forms and their positions,
 * and groups the result once the background has answered.
 */

globalThis.VK ??= {};

(() => {
  // Text inside these never gets marked, so there is no point collecting it.
  //
  // <a> is not on the list, though link text is never marked either
  // (constraint #8: wrapping it breaks the link). Link text is walked and set
  // aside instead -- see collectWords' `insideLinks` -- because the words in
  // it are still words the reader met, and the post-reading screen can ask
  // about them even though nothing can be underlined (§4).
  //
  // SVG and MathML are not on it because they cannot be: their elements report
  // tagName in lower case ("svg"), so an upper-case entry never matched, and
  // chart labels were being collected. textNodesIn drops everything outside
  // the HTML namespace instead.
  const SKIP_TAGS = new Set([
    "BUTTON", "CODE", "KBD", "NOSCRIPT", "OPTION", "PRE",
    "SAMP", "SCRIPT", "SELECT", "STYLE", "TEXTAREA", "VAR",
    // Player fallback text ("Your browser does not support the audio element")
    // sits inside the article container on the Economist and reads as prose.
    "AUDIO", "VIDEO", "CANVAS", "EMBED", "IFRAME", "OBJECT", "SOURCE", "TRACK",
    // Datelines. A <time> never holds vocabulary.
    "TIME",
  ]);

  // Used to tell "<span>W</span>hen" (one word, split by a drop cap) from
  // "<p>One</p><p>Two</p>" (two words that merely look adjacent).
  const BLOCK_TAGS = new Set([
    "ARTICLE", "ASIDE", "BLOCKQUOTE", "DD", "DIV", "DL", "DT", "FIELDSET",
    "FIGCAPTION", "FIGURE", "FOOTER", "FORM", "H1", "H2", "H3", "H4", "H5",
    "H6", "HEADER", "LI", "MAIN", "NAV", "OL", "P", "SECTION", "TABLE", "TD",
    "TH", "TR", "UL",
  ]);

  const HTML_NS = "http://www.w3.org/1999/xhtml";

  const WORD_RE = /^[a-z]+$/;
  const MIN_LENGTH = 3;
  const HAS_INNER_CAPITAL = /.[A-Z]/;
  // A semicolon never ends a sentence, so a capitalised word after one is a
  // name rather than a sentence opener. Colons stay: the Economist does open
  // sentences with them.
  const SENTENCE_END = /[.!?:"'\u201c\u201d\u2018\u2019(\[\u2014]/;

  function nearestBlock(node) {
    for (let el = node.parentElement; el; el = el.parentElement) {
      if (BLOCK_TAGS.has(el.tagName)) return el;
    }
    return null;
  }

  /** popup.js needs this to find the sentence a clicked word belongs to. */
  VK.nearestBlock = nearestBlock;

  /**
   * Every text node under root in document order -- whitespace-only ones
   * included -- plus each <br>.
   *
   * The blank pieces never yield a word, but collectWords has to see them:
   * they are what separates "<span>central</span> <span>banks</span>" into two
   * words. Left out, the two spans look butted together, exactly like a drop
   * cap's "W" against "hen", and both words were thrown away as halves of one.
   * Measured on the walker that skipped them: a sentence wrapped a word per
   * span -- the way text animations tend to split their text -- kept none of
   * its 11 words, and "the <em>central</em> <em>banks</em> said" and
   * "central banks<br>raise rates" each lost the two words in the middle.
   */
  function textNodesIn(root) {
    return document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          // REJECT drops the whole subtree; SKIP keeps descending but does not
          // emit the element itself.
          // Outside the HTML namespace -- an <svg> chart, a <math> formula --
          // a <mark> is an element the renderer does not draw, and it takes
          // the word inside it along: marking a chart label erases it.
          if (
            SKIP_TAGS.has(node.tagName) ||
            node.namespaceURI !== HTML_NS ||
            node.hidden ||
            node.isContentEditable
          ) {
            return NodeFilter.FILTER_REJECT;
          }
          return node.tagName === "BR" ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
  }

  /**
   * A capitalised word is only a proper-noun suspect when something other than
   * sentence-ending punctuation precedes it. Running off the front of the text
   * node counts as a sentence start: the first word of a paragraph is by far
   * the commonest case, and guessing the other way would drop real vocabulary.
   */
  function startsSentence(text, index) {
    for (let i = index - 1; i >= 0; i--) {
      const ch = text[i];
      if (/\s/.test(ch)) continue;
      return SENTENCE_END.test(ch);
    }
    return true;
  }

  /** Whether a text node sits inside a link. */
  const linked = (node) => Boolean(node.parentElement?.closest("a"));

  /**
   * @param {Element[]} contentBlocks the elements Readability kept, from
   *        extract.js. Walking these rather than their common ancestor is what
   *        keeps promo boxes and "Explore more" rails out of the word list.
   * @param {{ insideLinks?: boolean }} [options] which side of the links to
   *        read: the default is everything outside them, the words that can be
   *        marked; `insideLinks: true` is the words inside them, which cannot
   *        be marked (constraint #8) but can be asked about (§4). Every text
   *        node is walked either way, so that a word split by a link boundary
   *        is still seen as split.
   * @returns {Array<{ textNode: Text, offset: number, length: number, surface: string }>}
   *          in document order.
   */
  VK.collectWords = function collectWords(contentBlocks, { insideLinks = false } = {}) {
    const segmenter = new Intl.Segmenter("en", { granularity: "word" });

    // Collected up front so each node can see its neighbours. A word split
    // across elements shows up as a tail on one node and a head on the next,
    // and neither half is a word -- both need dropping.
    const nodes = [];
    for (const block of contentBlocks) {
      const walker = textNodesIn(block);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        nodes.push(node);
      }
    }
    // Nodes in different blocks are never adjacent, and nearestBlock already
    // reports that, so concatenating each block's nodes is safe.
    const blocks = nodes.map(nearestBlock);
    const textOf = (node) => (node.nodeType === Node.TEXT_NODE ? node.nodeValue : "\n");

    const hits = [];
    // Surfaces seen capitalised mid-sentence, and surfaces seen in lower case.
    // A word needs to be in the first and absent from the second to count as a
    // name: "International" inside "International Court" must not silence the
    // "international" three paragraphs down.
    const properNouns = new Set();
    const lowercased = new Set();

    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const text = textOf(node);
      // Separators are in the list to be seen by their neighbours, not read.
      if (!text.trim()) continue;
      // So is the other side of every link.
      if (node.nodeType === Node.TEXT_NODE && linked(node) !== insideLinks) continue;

      // The Economist opens articles with a drop cap, so "When" arrives as
      // <span>W</span> + "hen ...". A letter butted up against this node from
      // inside the same block means the word straddles the boundary -- and so
      // does a hyphen with a letter behind it: <a>anti</a>-corruption is one
      // word, and "anti" on its own is not one worth a card.
      const joinsLeft =
        i > 0 && blocks[i - 1] === blocks[i] && /[A-Za-z]-?$/.test(textOf(nodes[i - 1]));
      const joinsRight =
        i + 1 < nodes.length &&
        blocks[i + 1] === blocks[i] &&
        /^-?[A-Za-z]/.test(textOf(nodes[i + 1]));

      for (const { segment, index, isWordLike } of segmenter.segment(text)) {
        if (!isWordLike) continue;

        // At the node's edge, or one hyphen away from it: "anti-" + <a>corruption</a>
        // leaves "anti" a hyphen short of the end, and it is still half a word.
        const end = index + segment.length;
        const atStart = index === 0 || (index === 1 && text[0] === "-");
        const atEnd = end === text.length || (end === text.length - 1 && text.endsWith("-"));
        if (atStart && joinsLeft) continue;
        if (atEnd && joinsRight) continue;

        const surface = segment.toLowerCase();
        if (surface.length < MIN_LENGTH || !WORD_RE.test(surface)) continue;

        // All-caps runs are acronyms (BBC, GDP, NATO) or shouting -- never
        // vocabulary worth a card, and they slip past the proper-noun test
        // whenever they open a sentence.
        if (segment === segment.toUpperCase()) continue;

        // A capital anywhere but the front is a brand, never a word:
        // AlixPartners, McKinsey, iPhone, eBay. All-caps was dropped just
        // above, so this only ever sees mixed case.
        if (HAS_INNER_CAPITAL.test(segment)) continue;

        const capitalised = segment[0] !== surface[0];
        if (capitalised && !startsSentence(text, index)) {
          // Remembered so the same name is dropped where it opens a sentence
          // too: casing is a property of the word, not of where it sits.
          properNouns.add(surface);
          continue;
        }

        if (!capitalised) lowercased.add(surface);
        hits.push({ textNode: node, offset: index, length: segment.length, surface });
      }
    }

    // Second look: a word caught as a name anywhere in the article, and never
    // written in lower case there, is a name everywhere in it. "Nissan
    // announced ..." opening a sentence is invisible to the casing test on its
    // own; "... with Nissan to borrow ..." further down gives it away.
    const names = [...properNouns].filter((surface) => !lowercased.has(surface));
    if (!names.length) return hits;

    const drop = new Set(names);
    return hits.filter((hit) => !drop.has(hit.surface));
  };

  /** The distinct surface forms in a hit list, for one batched background call. */
  VK.surfacesOf = function surfacesOf(hits) {
    return [...new Set(hits.map((h) => h.surface))];
  };

  /**
   * @param {Array} hits           from collectWords
   * @param {Object} lemmaOf       surface -> lemma, from the background
   * @returns {Map<string, Array<{ textNode, offset, length, surface }>>}
   *          occurrences grouped by lemma, each list in document order.
   */
  VK.groupByLemma = function groupByLemma(hits, lemmaOf) {
    const byLemma = new Map();
    for (const hit of hits) {
      const lemma = lemmaOf[hit.surface] ?? hit.surface;
      let list = byLemma.get(lemma);
      if (!list) byLemma.set(lemma, (list = []));
      list.push(hit);
    }
    return byLemma;
  };
})();
