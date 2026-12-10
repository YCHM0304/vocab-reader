/**
 * The word card.
 *
 * Lives in a Shadow DOM so the Economist's stylesheet cannot reach it: a card
 * that inherits the host page's fonts and colours looks different on every site,
 * and the reader stops trusting it. `all: initial` on the host cuts inheritance;
 * everything the card looks like is declared below.
 *
 * The card is drawn the moment it is asked for, with the word, the sentence it
 * came from and its chips already usable. What it says about the word is one
 * block, 「解釋」 (§8.4, 3.8), arriving into space already held for it: the
 * local model's sense of the word in this sentence -- or, when the model is
 * off, fails, or has not answered in five seconds, the dictionary in the same
 * place. The card used to fill in twice -- the dictionary at 0.5-0.7s, then the
 * model's Chinese pushing it down at 1.3-1.5s -- and that second jolt is what
 * the reader asked to be rid of; since 3.8 the dictionary is not on the card at
 * all while the model answers.
 */

globalThis.VK ??= {};

(() => {
  const CARD_WIDTH = 360;
  const GAP = 6;
  const EDGE = 8;
  const SENTENCE_BREAK = /[.!?]/;

  /**
   * Room held below the card when it is placed (see place()), for what can
   * still make it taller once it is open: the dictionary standing in for the
   * model (3.8; a word with four senses runs about 160px past the model's
   * slot), its examples opened with 「解釋 ▸」, and a card's sentence shown
   * while its chip is hovered.
   *
   * Measured when the dictionary was a fold under the chips, on 34 real
   * Wiktionary entries: unfolded it was 85-469px, median 186, and the
   * single-part-of-speech words a reader is usually shown were 85-172, so 180
   * kept those inside the window.
   */
  const DICT_ROOM = 180;

  /** How long the model has before the dictionary stands in for it (§8.4, 3.8). */
  const MODEL_WAIT_MS = 5000;

  let host = null;
  let root = null;
  let openLemma = null;
  /** The sense this sentence gives the open word, once the model has answered. */
  let openSense = null;
  /**
   * Whether the local model is switched on, as of the last word opened. The
   * card is drawn before OPEN_WORD can say, and a wrong guess costs a jolt
   * either way -- a placeholder that vanishes, or one that appears. Remembering
   * the last answer makes the guess right on every word but the first after the
   * setting changes.
   */
  let llmOn = true;
  let knownWord = false;
  /** The open word's cards by id: what their chips say, and their sentences for hover. */
  let openCards = new Map();
  let openId = 0;
  /** The sentence the open word was clicked in. */
  let openContext = null;
  /** The dictionary's answer for the open word, once DEFINE has given one. */
  let openEntry = null;
  /**
   * What the 「解釋」 block shows: the model's sense ("model"), or the
   * dictionary standing in for it ("dict"). Once the dictionary is there it
   * stays for this opening: a sense arriving late would change the block
   * under the reader's eyes, and move the chips (§8.4).
   */
  let explainMode = "model";
  /**
   * Where this sentence of this article went before (OPEN_WORD's `chosen`,
   * 3.8): ticked on its card, and while still in the queue, movable or taken
   * back by pressing again.
   */
  let openChosen = [];
  /** The card whose sentence the sentence box shows, null for this one. */
  let showing = null;

  // Dark in both schemes, so it stands off any page; 16px from the corner, as
  // the screen's button is from the other one.
  const TOAST_CSS = `
    :host { all: initial; }
    .toast {
      position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;
      max-width: 320px; padding: 10px 14px;
      font: 13px/1.5 -apple-system, "Segoe UI", system-ui, "Microsoft JhengHei", sans-serif;
      color: #f4f1ea; background: #26241f;
      border-radius: 8px; box-shadow: 0 8px 26px rgba(20, 18, 12, .28);
    }
    .toast.bad { background: #7d2d1c; }
    .toast .act {
      margin-left: 12px; padding: 0; border: 0; background: none; cursor: pointer;
      font: inherit; font-weight: 650; color: #e0bb5e;
      text-decoration: underline; text-underline-offset: 3px;
    }
  `;

  // Colours come from VK.THEME_CSS (theme.js), shared with the screen.
  const CSS = `
    :host { all: initial; position: absolute; z-index: 2147483647; }
    .card {
      box-sizing: border-box;
      width: ${CARD_WIDTH}px;
      font: 14px/1.55 -apple-system, "Segoe UI", system-ui, "Microsoft JhengHei", sans-serif;
      color: var(--vk-text);
      background: var(--vk-surface);
      border: 1px solid var(--vk-border);
      border-radius: 10px;
      box-shadow: 0 10px 34px rgba(20, 18, 12, .18);
      overflow: hidden;
      position: relative;
    }
    .head { display: flex; align-items: baseline; gap: 8px; padding: 12px 14px 8px; }
    .word { font-size: 18px; font-weight: 650; letter-spacing: -.01em; }
    .spacer { flex: 1; }
    .badge {
      font-size: 11px; padding: 2px 7px; border-radius: 999px;
      background: var(--vk-chip-bg); color: var(--vk-chip-text); letter-spacing: .02em;
    }
    button {
      font: inherit; cursor: pointer; border-radius: 6px;
      border: 1px solid var(--vk-button-border); background: var(--vk-button-bg); color: inherit;
      padding: 5px 10px;
    }
    button:hover:not(:disabled) { background: var(--vk-hover); }
    button:disabled { opacity: .45; cursor: default; }
    .icon { border: 0; background: none; padding: 2px 4px; font-size: 15px; line-height: 1; }
    .body { padding: 0 14px 4px; }
    .status { padding: 4px 0 8px; color: var(--vk-text-muted); }
    /* §8.4: the sense this sentence uses is the card's whole explanation; the
       dictionary stands in for it only when the model cannot answer. The
       sense's slot is drawn at the height an answer usually takes -- one line
       of Chinese, two of English -- so the answer lands without moving anything
       below it. Widths are classes rather than style attributes: a page's CSP
       can refuse inline styles. */
    .gloss {
      margin-top: 10px;
      /* One line of Chinese and two of English, held open even when the answer
         is shorter. Definitions are capped at fifteen words and many fit on one
         line, so a slot sized by its content would shrink under the reader the
         moment the answer arrived -- the jolt this slot exists to prevent. */
      min-height: calc(16px * 1.55 + 2 * 14px * 1.55 + 2px);
    }
    .gloss .zh { display: block; font-size: 16px; font-weight: 650; color: var(--vk-gold); }
    .gloss .en { display: block; color: var(--vk-text-soft); margin-top: 2px; }
    .gloss .en + .en { margin-top: 0; }
    .gloss .bar {
      display: inline-block; vertical-align: middle; height: .7em; border-radius: 4px;
      background: var(--vk-skeleton); animation: vk-pulse 1.4s ease-in-out infinite;
    }
    .gloss .b1 { width: 46%; }
    .gloss .b2 { width: 94%; }
    .gloss .b3 { width: 58%; }
    @keyframes vk-pulse { 50% { opacity: .4; } }
    @media (prefers-reduced-motion: reduce) { .gloss .bar, .dl .bar { animation: none; } }
    /* The dictionary in the 「解釋」 block (3.8, tests/manual/popup-explain.html):
       each part of speech on a line of its own in the gold of the model's
       Chinese, its senses numbered under it, every sense written out whole, in
       the size and grey of the model's English. Held at least as tall as the
       model's slot, so a short dictionary lands without moving the chips.
       Where some part of speech is numbered, the number column keeps a digit's
       width under every part of speech, so all the senses start in one line. */
    .dl { min-height: calc(16px * 1.55 + 2 * 14px * 1.55 + 2px); min-width: 0; color: var(--vk-text-soft); }
    .dl .bar {
      display: inline-block; vertical-align: middle; height: .7em; border-radius: 4px;
      background: var(--vk-skeleton); animation: vk-pulse 1.4s ease-in-out infinite;
    }
    .dl .b1 { width: 46%; }
    .dl .b2 { width: 94%; }
    .dl .b3 { width: 58%; }
    .dl .status { padding: 0; }
    .dl .why { margin-top: 6px; font-size: 12px; color: var(--vk-text-muted); }
    .dpos { font-size: 11.5px; font-weight: 650; letter-spacing: .04em; line-height: 18px; color: var(--vk-gold-soft); }
    .dgrid { display: grid; grid-template-columns: max-content minmax(0, 1fr); column-gap: 6px; row-gap: 3px; align-items: baseline; }
    .dgrid + .dpos { margin-top: 7px; }
    .dpos + .dgrid { margin-top: 1px; }
    .dnum { font-size: 12px; color: var(--vk-text-muted); font-variant-numeric: tabular-nums; }
    .dl.numbered .dnum { min-width: .6em; }
    .dtxt { min-width: 0; }
    .dex { display: block; margin-top: 1px; font-style: italic; color: var(--vk-text-muted); }
    /* 「解釋 ▸」: the label itself, pressable only when the dictionary stands
       in and has examples to show. */
    .cmp-label .explink {
      border: 0; background: none; padding: 0; border-radius: 0;
      font: inherit; line-height: inherit; color: inherit; white-space: nowrap;
    }
    .cmp-label .explink:hover:not(:disabled) { background: none; color: var(--vk-gold); }
    .cmp-label .explink:disabled { opacity: 1; cursor: default; }
    /* Nothing in the card scrolls on its own -- the sentence and the dictionary
       are always shown whole. The reader asked for that over boxes that
       scroll inside the card; a card taller than the window scrolls with the
       page instead. */
    /* The sentence is the last thing on the card: there is no row of buttons
       under it since 3.8. A small tab on its top edge says whose sentence it
       is -- 原句 at rest, a card's own while that card's chip is hovered, on a
       tint (3.8, A2 in tests/manual/popup-choice.html). */
    .context {
      position: relative;
      margin: 12px 14px 14px; padding: 10px 12px;
      background: var(--vk-surface-sunk); border-radius: 8px;
      font: 14px/1.6 Georgia, "Times New Roman", serif; color: #3b3830;
    }
    .context b { font-weight: 700; color: #17161a; }
    .context.theirs { background: #f5efdf; }
    .context .whose {
      position: absolute; top: -9px; right: 10px; padding: 0 7px; border-radius: 999px;
      font: 11px/17px -apple-system, "Segoe UI", system-ui, "Microsoft JhengHei", sans-serif;
      color: var(--vk-text-muted); background: var(--vk-surface); border: 1px solid var(--vk-border);
    }

    /* 3.8 (§8.4): what this sentence means, over the word's cards -- the two
       things the reader compares, each under a label in a column of its own.
       Chosen from five rounds of tests/manual/popup-senses.html. */
    .cmp { display: grid; grid-template-columns: 40px minmax(0, 1fr); column-gap: 10px; margin-top: 10px; }
    .cmp .gloss { margin-top: 0; }
    /* The English is shown whole, and the block has no hover text (2026-10-04,
       the reader's call). The label column leaves the sense 281px, where 3 of
       36 real answers (89-98 characters) ran to a third line: those push the
       chips down a line as they land -- the price chosen over a line cut short. */
    .cmp-label { font-size: 12px; line-height: 25px; color: var(--vk-gold-soft); }
    .cmp-label.mine, .chips { border-top: 1px solid #efebe2; margin-top: 8px; padding-top: 6px; }
    /* One chip per card, pressed to add this sentence to it; the last makes a
       new card. The card's word for either -- first card or another meaning --
       is 新卡片, which the toast already says. */
    .chips { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
    .chip {
      border-radius: 999px; padding: 3px 11px; font-size: 13px;
      max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .chip .plus { color: var(--vk-gold-soft); margin-right: 3px; }
    .chip .tag {
      font-size: 11px; margin-left: 5px; padding: 1px 7px; border-radius: 999px;
      background: var(--vk-chip-bg); color: var(--vk-chip-text); vertical-align: 1px;
    }
    /* A card whose meaning is still being asked for (CARD_LABELS). */
    .chip .bar {
      display: inline-block; width: 4em; height: .7em; vertical-align: middle; border-radius: 4px;
      background: var(--vk-skeleton); animation: vk-pulse 1.4s ease-in-out infinite;
    }
    @media (prefers-reduced-motion: reduce) { .chip .bar { animation: none; } }
    .chip.create { border-color: #c8b26a; color: var(--vk-gold); font-weight: 600; }
    .chip.create:hover:not(:disabled) { background: #faf6ea; }
    /* Gold, solid and bold, ✓ for ＋: the card this sentence went to (3.8,
       the reader's pick in tests/manual/popup-choice.html). The only chip
       drawn this way -- the model no longer suggests a card. The tag keeps
       its own weight. */
    .chip.chosen { border-color: #d9c07a; background: #efe0b0; color: #5c4610; font-weight: 600; }
    .chip.chosen .tag { font-weight: 400; }
    .chip.chosen .plus { color: #8a6d1f; }
    .chip.chosen:hover:not(:disabled) { background: #e8d59c; }
    /* 「我認識」 in the header, beside ×: quiet, but plainly something to press. */
    .head .known {
      border: 0; background: none; padding: 0 4px; margin-right: 4px;
      font-size: 12px; color: var(--vk-text-muted);
      text-decoration: underline; text-underline-offset: 3px;
    }
    .head .known:hover:not(:disabled) { background: none; color: var(--vk-text); }

    /* The sentence's own greys: a step off the text colour, with the word in it
       a step brighter than the text. The chips' lines and gold, the card's own. */
    @media (prefers-color-scheme: dark) {
      .context { color: #d6d2ca; }
      .context b { color: #fdfcf9; }
      .context.theirs { background: #2f2a20; }
      .cmp-label.mine, .chips { border-top-color: #33312c; }
      .chip.create { border-color: #7a6a33; }
      .chip.create:hover:not(:disabled) { background: #33302a; }
      .chip.chosen { border-color: #9a8340; background: #6a5626; color: #fbe9b5; }
      .chip.chosen .plus { color: #f0d58a; }
      .chip.chosen:hover:not(:disabled) { background: #77612b; }
    }
  `;

  const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

  function escape(text) {
    return String(text).replace(/[&<>"]/g, (ch) => ESCAPES[ch]);
  }

  function build() {
    host = document.createElement("div");
    host.id = "vk-popup";
    root = host.attachShadow({ mode: "open" });
    document.body.appendChild(host);
  }

  /**
   * A line of feedback that outlives the card.
   *
   * Adding a word used to hold the card open until Anki answered -- about a
   * second, and the reader had already moved on. The write does not need the
   * card: sendMessage hands it to the background, which finishes whether or not
   * anything is still listening. So the card closes at once, like 「我認識」
   * does, and the answer arrives here instead.
   */
  const TOAST_MS = { ok: 2600, bad: 6000 };
  let toastHost = null;
  let toastTimer = null;

  /**
   * @param {{ label: string, run: Function, ms?: number }} [action] one button
   *        on the toast -- the post-reading screen's 「復原」 -- which closes it
   *        and runs. The toast stays for `ms`, the time the action is on offer.
   */
  VK.toast = function toast(text, kind = "ok", action = null) {
    if (!toastHost) {
      toastHost = document.createElement("div");
      toastHost.id = "vk-toast";
      toastHost.attachShadow({ mode: "open" });
      document.body.appendChild(toastHost);
    }
    toastHost.shadowRoot.innerHTML =
      `<style>${TOAST_CSS}</style><div class="toast ${kind === "bad" ? "bad" : ""}">` +
      `<span class="text"></span>${action ? '<button class="act"></button>' : ""}</div>`;
    toastHost.shadowRoot.querySelector(".text").textContent = text;

    const dismiss = () => {
      clearTimeout(toastTimer);
      toastHost?.remove();
      toastHost = null;
    };
    if (action) {
      const button = toastHost.shadowRoot.querySelector(".act");
      button.textContent = action.label;
      button.addEventListener("click", () => {
        dismiss();
        action.run();
      });
    }

    clearTimeout(toastTimer);
    toastTimer = setTimeout(dismiss, action?.ms ?? TOAST_MS[kind] ?? TOAST_MS.ok);
  };

  function close() {
    openLemma = null;
    openSense = null;
    openCards = new Map();
    openContext = null;
    openEntry = null;
    openChosen = [];
    showing = null;
    if (host) host.remove();
    host = null;
    root = null;
  }
  VK.closePopup = close;

  /**
   * Places the card, once, as it opens. Nothing that arrives afterwards moves it.
   *
   * It used to be placed again whenever its height changed, and unfolding the
   * dictionary changes it by 85-469px. Measured in an 800px window: a card
   * under a word halfway down flipped above it (359-388px), and a card already
   * above a word near the foot grew upwards (305px), taking the line the
   * reader had just clicked with it. So the top edge stays where it was drawn
   * and the card only grows downwards. A card that grows past the bottom of
   * the window stays whole and scrolls with the page -- nothing inside it
   * scrolls, and nothing moves it.
   *
   * Which side of the word is therefore decided here, with the dictionary's
   * room counted in -- there is no second chance. Placed above, the card still
   * unfolds downwards, over the word, whose sentence it is already showing;
   * near the foot of the window that means sitting higher, to leave the room.
   */
  function place(rect) {
    const card = root && root.querySelector(".card");
    if (!card) return;

    const height = card.offsetHeight;
    const floor = window.innerHeight - EDGE;
    const below = rect.bottom + GAP;
    const above = rect.top - GAP - height;

    let top;
    if (below + height + DICT_ROOM <= floor) top = below;
    else if (above >= EDGE) top = Math.max(EDGE, Math.min(above, floor - height - DICT_ROOM));
    else if (below + height <= floor) top = below;
    // A window too short for the card on either side: the side with more room.
    else top = floor - below >= rect.top - EDGE ? below : EDGE;

    const left = Math.min(
      Math.max(EDGE, rect.left),
      Math.max(EDGE, window.innerWidth - CARD_WIDTH - EDGE)
    );

    host.style.top = `${top + window.scrollY}px`;
    host.style.left = `${left + window.scrollX}px`;
  }


  /**
   * The dictionary standing in for the model (§8.4, 3.8): each part of speech
   * on a line of its own, its senses numbered under it -- but not a part of
   * speech with a single sense, where a lone "1" says nothing -- every sense
   * written out whole, and the examples only once 「解釋 ▸」 has been pressed.
   * The reader's pick from tests/manual/popup-explain.html.
   */
  function dictionaryHtml(entry, examples) {
    return (entry.definitions ?? [])
      .map((group) => {
        const numbered = group.senses.length > 1;
        const senses = group.senses
          .map((sense, i) => {
            const example = examples && sense.example ? `<span class="dex">${escape(sense.example)}</span>` : "";
            return (
              `<span class="dnum">${numbered ? i + 1 : ""}</span>` +
              `<span class="dtxt">${escape(sense.meaning)}${example}</span>`
            );
          })
          .join("");
        return `<div class="dpos">${escape(POS_ZH[group.pos] ?? group.pos)}</div><div class="dgrid">${senses}</div>`;
      })
      .join("");
  }

  function contextHtml(context) {
    const { text, wordOffset, wordLength } = context;
    const before = escape(text.slice(0, wordOffset));
    const word = escape(text.slice(wordOffset, wordOffset + wordLength));
    const after = escape(text.slice(wordOffset + wordLength));
    return `${before}<b>${word}</b>${after}`;
  }

  /**
   * The sentence the word sits in, plus where the word is inside it. Built from
   * the block's text rather than the clicked node's: a sentence routinely spans
   * several text nodes, and once the word is wrapped in a mark it certainly does.
   */
  VK.sentenceAround = function sentenceAround(textNode, offset, length) {
    const block = VK.nearestBlock(textNode) ?? textNode.parentElement;
    if (!block) return null;

    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let text = "";
    let wordStart = -1;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node === textNode) wordStart = text.length + offset;
      text += node.nodeValue;
    }
    if (wordStart < 0) return null;

    let start = 0;
    for (let i = wordStart - 1; i >= 0; i--) {
      if (SENTENCE_BREAK.test(text[i])) {
        start = i + 1;
        break;
      }
    }
    let end = text.length;
    for (let i = wordStart + length; i < text.length; i++) {
      if (SENTENCE_BREAK.test(text[i])) {
        end = i + 1;
        break;
      }
    }

    const slice = text.slice(start, end);
    const lead = slice.length - slice.replace(/^\s+/, "").length;
    return {
      text: slice.trim(),
      wordOffset: wordStart - start - lead,
      wordLength: length,
    };
  };

  /** Finds the word under the pointer, for Alt+click on unmarked text. */
  VK.wordAtPoint = function wordAtPoint(x, y) {
    const range = document.caretRangeFromPoint && document.caretRangeFromPoint(x, y);
    const node = range && range.startContainer;
    if (!node || node.nodeType !== Node.TEXT_NODE) return null;

    const text = node.nodeValue;
    let start = range.startOffset;
    let end = range.startOffset;
    while (start > 0 && /[A-Za-z]/.test(text[start - 1])) start--;
    while (end < text.length && /[A-Za-z]/.test(text[end])) end++;
    if (end - start < 2) return null;

    return {
      textNode: node,
      offset: start,
      length: end - start,
      surface: text.slice(start, end).toLowerCase(),
    };
  };

  /**
   * The sense's slot while the model thinks: one line of Chinese and two of
   * English, at the heights the real text takes, so the answer replaces it
   * without moving anything below.
   */
  const GLOSS_LOADING = `
    <div class="gloss loading" aria-label="語境意思查詢中">
      <span class="zh"><i class="bar b1"></i></span>
      <span class="en"><i class="bar b2"></i></span>
      <span class="en"><i class="bar b3"></i></span>
    </div>`;

  /** 「解釋」 with the model's slot: the first row of the card (§8.4, 3.8). */
  const EXPLAIN_LABEL = `<div class="cmp-label here">解釋</div>`;

  /** The bars a slot shows while it waits. */
  const BARS = `<span class="bar b1"></span><span class="bar b2"></span><span class="bar b3"></span>`;

  /**
   * 「解釋」 with the dictionary standing in for the model: the label opens the
   * examples, once there are some to open.
   */
  const DICT_LABEL = `<div class="cmp-label here"><button class="explink" disabled title="看例句">解釋</button></div>`;
  const DICT_SLOT = `<div class="dl">${BARS}</div>`;

  /**
   * The chip that makes a card: the word's first, or another meaning -- one
   * word for both, so a new word's card and a carded word's are the same card
   * with more or fewer chips (§8.4). Disabled until OPEN_WORD has said which
   * word this is: a card made on the surface form would be the wrong card.
   */
  const CREATE_CHIP = `<button class="chip create" disabled><span class="plus">＋</span>新卡片</button>`;

  function shell(word, context) {
    const contextBlock = context
      ? `<div class="context"><span class="whose">原句</span>${contextHtml(context)}</div>`
      : "";
    return `
      <div class="card">
        <div class="head">
          <span class="word">${escape(word)}</span>
          <span class="badge" hidden>已認識</span>
          <span class="spacer"></span>
          <button class="known" disabled>我認識</button>
          <button class="icon close" title="關閉 (Esc)">&times;</button>
        </div>
        <div class="body">
          <div class="cmp">
            ${llmOn ? EXPLAIN_LABEL + GLOSS_LOADING : DICT_LABEL + DICT_SLOT}
            <div class="cmp-label mine">你的卡</div>
            <div class="chips">${CREATE_CHIP}</div>
          </div>
        </div>
        ${contextBlock}
      </div>`;
  }

  const meaningOf = (card) => card?.sense?.zh || card?.sense?.en || "";

  /**
   * "…Right thinkers have…": the card's word in its sentence, for a card with
   * no meaning to show -- the model off, and the note from before there were
   * senses. Still says which card it is, which 「現有的卡」 did not.
   */
  function snippetOf(card) {
    const words = String(card?.front ?? "").split(/\s+/).filter(Boolean);
    const target = String(card?.front_word ?? "").toLowerCase();
    const at = target ? words.findIndex((word) => word.toLowerCase().includes(target)) : -1;
    if (at < 0) return "";
    const from = Math.max(0, at - 1);
    const to = Math.min(words.length, at + 2);
    return `${from > 0 ? "…" : ""}${words.slice(from, to).join(" ")}${to < words.length ? "…" : ""}`;
  }

  /** What a chip calls its card: its meaning, or else a few words of its sentence. */
  const chipName = (card) => meaningOf(card) || snippetOf(card);

  /**
   * One of the word's cards: its meaning, pressed to add this sentence to it.
   * A card with no meaning yet shows a placeholder while one is asked for
   * (nameCards).
   *
   * The card this sentence went to is ticked (3.8): gold, ✓ for ＋. The card
   * this sentence made says 新卡片 where a card on its way to Anki says 等 Anki.
   *
   * No chip has hover text: the browser's tooltip opens over the sentence box,
   * which is what hovering a chip is for (showSentence).
   */
  function cardChip(card) {
    const name = chipName(card);
    const add = openChosen.find((chosen) => chosen.card === card.id);
    const tag = add?.new_card
      ? '<span class="tag">新卡片</span>'
      : card.queued
        ? '<span class="tag">等 Anki</span>'
        : "";
    return (
      `<button class="chip${add ? " chosen" : ""}" data-card="${Number(card.id)}">` +
      `<span class="plus">${add ? "✓" : "＋"}</span><span class="name">${name ? escape(name) : '<i class="bar"></i>'}</span>` +
      `${tag}</button>`
    );
  }

  /**
   * Meanings for the chips that have none (CARD_LABELS): read off the note, or
   * given by the model from the card's own sentence. Sent once the word's own
   * sense has come, so it never makes the reader wait for that. A chip that
   * still has nothing to say falls back to 「現有的卡」.
   */
  function nameCards(lemma, ids, still) {
    if (!ids.length) return;
    const rename = () => {
      for (const id of ids) {
        const card = openCards.get(id);
        const label = root?.querySelector(`.chip[data-card="${id}"] .name`);
        if (label) label.textContent = chipName(card) || "現有的卡";
      }
    };
    VK.send("CARD_LABELS", { lemma, cards: ids })
      .then((answer) => {
        if (!still()) return;
        for (const card of answer?.cards ?? []) openCards.set(card.id, { ...openCards.get(card.id), ...card });
        rename();
      })
      .catch(() => {
        if (still()) rename();
      });
  }

  /** The sentence with its word in bold, for the hover card. */
  function sentenceWith(text, word) {
    const at = word ? text.toLowerCase().indexOf(word.toLowerCase()) : -1;
    if (at < 0) return escape(text);
    return (
      escape(text.slice(0, at)) +
      `<b>${escape(text.slice(at, at + word.length))}</b>` +
      escape(text.slice(at + word.length))
    );
  }

  /**
   * The sentence box at the foot of the card: this sentence, labelled 原句, or
   * -- while a card's chip is hovered or focused -- that card's own sentence
   * (§8.4, 3.8; A2 in tests/manual/popup-choice.html). Swapped in place rather
   * than laid over the card, so nothing is half covered; only the card's foot
   * moves, and nothing anyone is pointing at. A card whose sentence is not
   * known shows this one.
   */
  function showSentence(cardId) {
    const box = root?.querySelector(".context");
    if (!box || !openContext) return;
    const card = cardId == null ? null : openCards.get(cardId);
    const target = card?.front ? cardId : null;
    if (target === showing) return;
    showing = target;
    if (target == null) {
      box.classList.remove("theirs");
      box.innerHTML = `<span class="whose">原句</span>${contextHtml(openContext)}`;
      return;
    }
    // A front read back off the note can differ from the page in its spacing.
    const flat = (text) => String(text).replace(/\s+/g, " ").trim();
    const same = flat(card.front) === flat(openContext.text);
    box.classList.add("theirs");
    box.innerHTML =
      `<span class="whose">${same ? "這張卡用的就是這一句" : "這張卡的句子"}</span>` +
      (same ? contextHtml(openContext) : sentenceWith(card.front, card.front_word));
  }

  /**
   * Puts the dictionary in the 「解釋」 block (§8.4, 3.8) -- the model switched
   * off, failed, or five seconds without an answer: its words once DEFINE has
   * answered, the bars until then. `reason` is why the model is not there, for
   * a model that failed rather than one switched off or slow.
   */
  function showDictionary(reason = null) {
    if (explainMode === "dict") return;
    explainMode = "dict";
    root.querySelector(".cmp-label.here").outerHTML = DICT_LABEL;
    root.querySelector(".gloss").outerHTML = DICT_SLOT;
    if (reason) root.querySelector(".dl").dataset.reason = reason;
    renderDictionary();
  }

  /** The dictionary in the 「解釋」 block, as far as it has answered. */
  function renderDictionary() {
    if (explainMode !== "dict" || !openEntry) return;
    const list = root.querySelector(".dl");
    const link = root.querySelector(".explink");
    // Why the model's answer is not here, when it failed rather than being
    // switched off or slow -- a blocked origin wants a different fix from an
    // Ollama that is not running.
    const reason = list.dataset.reason;
    const note = reason ? `<div class="why">模型：${escape(reason)}</div>` : "";
    const groups = openEntry.definitions ?? [];
    const examples = list.classList.contains("examples");
    list.classList.toggle("numbered", groups.some((group) => group.senses.length > 1));
    if (openEntry.notFound) {
      list.innerHTML = `<div class="status">字典查無此字。仍然可以建卡。</div>${note}`;
    } else if (openEntry.unavailable) {
      list.innerHTML = `<div class="status">字典暫時無法連線（${escape(openEntry.reason)}）。仍然可以建卡。</div>${note}`;
    } else {
      list.innerHTML = (dictionaryHtml(openEntry, examples) || `<div class="status">字典沒有給出釋義。</div>`) + note;
    }
    const hasExamples = groups.some((group) => group.senses.some((sense) => sense.example));
    link.disabled = !hasExamples;
    link.textContent = hasExamples ? (examples ? "解釋 ▾" : "解釋 ▸") : "解釋";
  }

  /** 「解釋 ▸」: the dictionary's examples, under each sense. */
  function toggleExamples() {
    const list = root?.querySelector(".dl");
    if (!list) return;
    list.classList.toggle("examples");
    renderDictionary();
  }

  /**
   * Adds this sentence to a card -- one of the word's, or a new one when
   * `card` is null -- and closes the word card at once (§7.4, §8.4). `name` is
   * the chip's meaning, for the toast.
   */
  async function addToAnki(click, context, card, name) {
    const lemma = openLemma;
    const target = name ? `${lemma}「${name}」` : lemma;
    // Pressed again on the card this sentence went to (3.8): taken back while
    // it waits in the queue; once it is in Anki there is nothing to do here.
    const already = card == null ? [] : openChosen.filter((add) => add.card === card);
    if (already.length) {
      const waiting = already.filter((add) => add.queued).map((add) => add.row);
      close();
      if (!waiting.length) VK.toast(`這一句已經在 ${name ? target : `${lemma} `}上了`);
      else if (already.some((add) => add.new_card)) await takeBack(waiting, lemma, `已收回：${target} 這張新卡片不開了`);
      else await takeBack(waiting, lemma, `已收回：這一句不加到 ${target}`);
      return;
    }
    // A sentence already in Anki on another card stays there; this one is
    // added besides (only what is still queued moves).
    const staying = openChosen.filter((add) => !add.queued && add.card !== card);
    // Whatever the model had given us by the moment the chip was pressed: the
    // sense the reader actually saw is the one a new card is made with. Pressed
    // before it arrived, this is null and the background asks for one itself
    // while the add waits in the queue -- the card has already closed, so
    // nobody watches that wait. An existing card keeps its own description
    // whatever is sent (§7.1, 3.8).
    const sense = openSense;
    // The names of the word's cards, for a toast that says where a moved
    // sentence came from; the card is about to close.
    const names = new Map([...openCards].map(([id, known]) => [id, chipName(known)]));
    const wasLevel = VK.article?.scoreOf?.get(lemma)?.level ?? null;
    close();

    // Say it on the page before asking anyone. A word with no mark -- Alt+click
    // on plain text, or a word marked known -- has nothing to repaint and is
    // the only case that still needs a scan afterwards.
    const repainted = VK.setLevel(lemma, "learning");

    try {
      const done = await VK.send("ADD_TO_ANKI", {
        lemma,
        word: click.surface,
        sense,
        context,
        card,
        url: location.href,
        site: location.hostname.replace(/^www\./, ""),
        title: document.title,
      });
      const added = done.new_card
        ? `新卡片：${lemma}${sense?.zh ? `（${sense.zh}）` : ""}`
        : target;
      // Moved from another card (3.8): what it was queued as went back.
      const was = done.moved?.[0];
      const from = was ? (was.new_card ? "原本開的新卡片" : `原本的「${names.get(was.card) || "那張卡"}」`) : "";
      // Nothing has reached Anki yet: it waits UNDO_MS in the queue, and
      // 「復原」 takes it back.
      const kept = staying.length ? `（「${names.get(staying[0].card) || "那張卡"}」上的已經進 Anki，不會拿掉）` : "";
      VK.toast(was ? `改加到 ${added}（${from}收回了）` : `已加入 ${added}${kept}`, "ok", {
        label: "復原",
        ms: UNDO_TOAST_MS,
        run: () => takeBack([done.row], lemma),
      });
      if (!repainted) await VK.rescan();
    } catch (err) {
      VK.toast(`${lemma} 寫入失敗：${err.message}`, "bad");
      if (wasLevel) VK.setLevel(lemma, wasLevel);
    }
  }

  /** How long the toast offers 「復原」; the queue holds the add a little longer (UNDO_MS). */
  const UNDO_TOAST_MS = 10000;

  /**
   * 「復原」: the add goes back before it reaches Anki (UNDO_ADD), and the
   * page is marked again from what is now true of the word -- it may still
   * have another card.
   */
  async function takeBack(ids, lemma, done = `已復原：這一句不會加入 ${lemma}`) {
    try {
      const { undone } = await VK.send("UNDO_ADD", { ids, via: "card" });
      if (!undone?.length) {
        VK.toast(`${lemma} 已經送進 Anki，來不及復原了`, "bad");
        return;
      }
      VK.toast(done);
      await VK.rescan();
    } catch (err) {
      VK.toast(`復原失敗：${err.message}`, "bad");
    }
  }

  /**
   * @param {{ surface, lemma?, textNode, offset, length, rect, source, unmarkable? }} click
   */
  VK.openPopup = async function openPopup(click) {
    close();
    build();

    const mine = ++openId;
    const context = VK.sentenceAround(click.textNode, click.offset, click.length);
    const shown = click.lemma ?? click.surface;
    openLemma = shown;
    openContext = context;
    explainMode = llmOn ? "model" : "dict";

    root.innerHTML = `<style>${VK.THEME_CSS ?? ""}${CSS}</style>${shell(shown, context)}`;

    root.querySelector(".close").addEventListener("click", close);
    knownWord = false;
    // Every chip -- a card to add this sentence to, or 新卡片 -- goes the same
    // way (§8.4): one press, and the card closes.
    const chipsRow = root.querySelector(".chips");
    chipsRow.addEventListener("click", (event) => {
      const chip = event.target.closest("button.chip");
      if (!chip || chip.disabled) return;
      const card = chip.dataset.card ? Number(chip.dataset.card) : null;
      addToAnki(click, context, card, card != null ? chipName(openCards.get(card)) || null : null);
    });
    // A card's chip, hovered or focused, puts the sentence it was saved from in
    // the sentence box; anything else in the row -- 新卡片, the gaps -- and
    // leaving the row put this sentence back.
    const sentenceAt = (event) => {
      const chip = event.target.closest("button.chip[data-card]");
      showSentence(chip ? Number(chip.dataset.card) : null);
    };
    chipsRow.addEventListener("mouseover", sentenceAt);
    chipsRow.addEventListener("focusin", sentenceAt);
    chipsRow.addEventListener("mouseleave", () => showSentence(null));
    chipsRow.addEventListener("focusout", () => showSentence(null));
    root.querySelector(".cmp").addEventListener("click", (event) => {
      if (event.target.closest(".explink:not(:disabled)")) toggleExamples();
    });

    root.querySelector(".known").addEventListener("click", async () => {
      const lemma = openLemma;
      const undo = knownWord;
      close();
      try {
        if (undo) {
          await VK.send("MARK_UNKNOWN", { lemma, url: location.href });
          // The word's marks were removed when it was learnt; only a fresh pass
          // can put them back.
          await VK.rescan();
        } else {
          await VK.send("MARK_KNOWN", { lemma, url: location.href });
          VK.unmark(lemma);
          VK.marksChanged();
        }
      } catch (err) {
        console.warn(`[VocabReader] ${undo ? "undo" : "mark known"} failed:`, err.message);
      }
    });

    place(click.rect);

    // Which word this is has to be settled before anything can act on it. The
    // chips and 「我認識」 operate on the lemma; acting on the surface form flags
    // the wrong row and leaves the marks on the page untouched. And the word's
    // cards come with the answer. OPEN_WORD does no network work, so they wait
    // milliseconds rather than however long the dictionary takes.
    let opened;
    try {
      opened = await VK.send("OPEN_WORD", {
        lemma: click.lemma ?? null,
        surface: click.surface,
        source: click.source,
        // Alt+click inside a link: a word the marking never had a say over.
        unmarkable: click.unmarkable === true,
        sentence: context ? context.text : null,
        url: location.href,
      });
    } catch (err) {
      if (root && openId === mine) {
        root.querySelector(".body").innerHTML =
          `<div class="status">查詢失敗：${escape(err.message)}</div>`;
      }
      return;
    }
    if (!root || openId !== mine) return;

    openLemma = opened.lemma;
    VK.screened?.add(opened.lemma); // the screen need not ask about this one
    VK.refreshScreenOffer?.(); // and its button counts one fewer, if it is showing
    knownWord = Boolean(opened.known);
    root.querySelector(".word").textContent = opened.lemma;

    // The word's cards, oldest first, ahead of 新卡片. The card was placed
    // with 新卡片 alone in the row; more chips can only add a line below, and
    // the card is not moved for it (§8.4). A sentence that made a card of its
    // own has no use for 新卡片 a second time (3.8).
    const chips = root.querySelector(".chips");
    const cards = opened.cards ?? [];
    openCards = new Map(cards.map((card) => [card.id, card]));
    openChosen = opened.chosen ?? [];
    chips.insertAdjacentHTML("afterbegin", cards.map(cardChip).join(""));
    if (openChosen.some((add) => add.new_card)) chips.querySelector(".chip.create")?.remove();
    const unnamed = cards.filter((card) => !meaningOf(card)).map((card) => card.id);
    for (const chip of chips.querySelectorAll("button.chip")) chip.disabled = false;

    const knownButton = root.querySelector(".known");
    knownButton.disabled = false;
    if (knownWord) {
      root.querySelector(".badge").hidden = false;
      knownButton.textContent = "取消";
      knownButton.title = "取消「我認識」";
    }

    // What the card says about the word comes from two requests sent at once
    // (§8.2): the model's sense, which is the answer, and the dictionary, which
    // stands in for it only when the model cannot answer (§8.4, 3.8). The model
    // is not given the dictionary's answer -- it reads the sentence better
    // without it -- so neither waits for the other.
    //
    // `mine` guards both. The card may have been closed, or replaced by a click
    // on another word, while either was thinking.
    const still = () => root && openId === mine;

    llmOn = opened.llm !== false;
    if (!llmOn) {
      // Model switched off: the dictionary is the explanation.
      showDictionary();
    } else if (explainMode === "dict") {
      // Switched on since the last word: hold the model's place now, before
      // any answer. Nothing was in the dictionary's yet -- DEFINE has not
      // answered -- so nothing anyone has begun to read changes.
      root.querySelector(".cmp-label.here").outerHTML = EXPLAIN_LABEL;
      root.querySelector(".dl").outerHTML = GLOSS_LOADING;
      explainMode = "model";
    }

    // Neither answer calls place(): the card grows downwards, into room that
    // was held for it when it opened. The dictionary is fetched either way --
    // the note needs it, and the model may yet fail.
    VK.send("DEFINE", { lemma: opened.lemma })
      .then((entry) => {
        if (still()) showDefinition(entry);
      })
      .catch((err) => {
        if (still()) showDefinition({ unavailable: true, reason: err.message });
      });

    // Chips with no meaning are named after the word's own sense has come --
    // the model answers one request at a time, and that one is the answer.
    if (!llmOn) {
      nameCards(opened.lemma, unnamed, still);
      return;
    }
    // Five seconds for the model, then the dictionary stands in (§8.4, 3.8):
    // an Ollama still loading the model, or busy with another request, can
    // take far longer, and the card must say something meanwhile.
    const slow = setTimeout(() => {
      if (still() && explainMode === "model" && !openSense) showDictionary();
    }, MODEL_WAIT_MS);
    VK.send("ENRICH", { lemma: opened.lemma, sentence: context ? context.text : null })
      .then((result) => {
        if (still()) showSense(result);
      })
      .catch((err) => {
        if (still()) showSense({ unavailable: true, reason: err.message });
      })
      .finally(async () => {
        clearTimeout(slow);
        if (!still()) return;
        nameCards(opened.lemma, unnamed, still);
      });
  };

  /** Chinese names for the parts of speech Wiktionary uses most. */
  const POS_ZH = {
    noun: "名詞",
    "proper noun": "專有名詞",
    verb: "動詞",
    adjective: "形容詞",
    adverb: "副詞",
    pronoun: "代名詞",
    preposition: "介系詞",
    conjunction: "連接詞",
    interjection: "感嘆詞",
    determiner: "限定詞",
    article: "冠詞",
    numeral: "數詞",
    particle: "小品詞",
    phrase: "片語",
    "prepositional phrase": "介系詞片語",
    idiom: "慣用語",
    prefix: "字首",
    suffix: "字尾",
    abbreviation: "縮寫",
  };

  /**
   * The dictionary's answer, kept for the 「解釋」 block -- shown only when it
   * stands in for the model.
   */
  function showDefinition(entry) {
    openEntry = entry ?? { unavailable: true, reason: "沒有回應" };
    renderDictionary();
  }

  /**
   * The model's half of the card: the sense this sentence uses, into the space
   * held for it.
   *
   * With no sense to show, the dictionary stands in, with a line saying why
   * (showDictionary). A sense that comes after the dictionary already has is
   * kept -- a new card is made with it -- but not shown: it would change the
   * block under the reader's eyes.
   */
  function showSense(result) {
    const sense = result?.sense?.zh || result?.sense?.en ? result.sense : null;
    // Kept for the chips, which send it with the add: a new card is made with
    // the sense the reader saw (§5.4).
    if (sense) openSense = sense;
    if (explainMode !== "model") return;
    if (!sense) {
      showDictionary(result?.disabled ? null : (result?.reason ?? "沒有回應"));
      return;
    }
    const gloss = root.querySelector(".gloss");
    gloss.classList.remove("loading");
    gloss.removeAttribute("aria-label");
    gloss.innerHTML =
      (sense.zh ? `<span class="zh">${escape(sense.zh)}</span>` : "") +
      (sense.en ? `<span class="en">${escape(sense.en)}</span>` : "");
  }

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && host) close();
  });

  document.addEventListener(
    "mousedown",
    (event) => {
      if (host && !event.composedPath().includes(host)) close();
    },
    true
  );
})();
