/**
 * The post-reading screen: the third of §4's three layers against missed words.
 *
 * Alt+click catches one word at a time, and only when the reader notices. This
 * asks about a handful at once, after the article is read, and it asks about
 * exactly the words the marking decided against -- scored just under the line,
 * commonest first. In the reader's own history that is where the real misses
 * were (relapse 0.55, forsake 0.55, curriculum 0.58, extraordinarily 0.46),
 * which is also why the weak underline was dropped: this is the cheaper way to
 * cover the same words, because it costs nothing while actually reading.
 *
 * Whether it is worth having at all is still an open question, and ROWS below
 * explains what is being measured to settle it.
 *
 * Nothing is looked up before an answer, and that is the point rather than a
 * saving. Shown the definition first, the reader is no longer answering "do I
 * know this word" but "does this definition look familiar" -- an easier and
 * different question, whose answers would lean towards 會 and quietly corrupt
 * the one signal this panel exists to collect.
 *
 * The moment a row is answered, its meaning appears on the word's own line:
 * the Chinese gloss and the line of English that head the word card, from the
 * local model, for that row's sentence. Verifying yourself is worth having and
 * by then it cannot change the answer. The reader chose this over a 「釋義」
 * button per row (2026-09-28, from tests/manual/screen-options.html): two
 * lines under the sentence made eight open rows 414px taller, and on the
 * word's line an answered row is no taller than an unanswered one. That line
 * never wraps -- the English is cut short with an ellipsis instead, and the
 * whole of it is on hover -- because a meaning arrives half a second after the
 * click, and a row growing then pushes the next row away from the pointer on
 * its way there. Measured on 56 real answers: 1024px and wider fits every one.
 *
 * The answer sits beside the word, not across the row: the keys are on the
 * left, one small 會｜不會 control per row, and once answered the choice fills
 * its half. On the right the reader could not see what they had said while
 * looking at the word (see the CSS for how the keys got their shape).
 *
 * An answer can be changed until the panel closes -- a mis-click is not an
 * answer. The control keeps both halves; clicking the other, or Y／N on an
 * answered row the arrows have gone back to, sends another SCREEN_RESULT, and
 * §6.3 counts only the last.
 *
 * Every final 不會 goes to Anki when the panel closes (3.7). The reader asked
 * for it: the words they answered 不會 were the words they went on to add, one
 * underline at a time. They go through the queue with a moment to take them
 * back (「復原」 on the toast), so undoing never means deleting a card. The
 * card itself is not opened from here: that was tried twice and the reader
 * turned both down -- beside the row, where it covered the rows below, and at
 * the word's sentence in the article, scrolled to with the panel tucked away.
 *
 * The reader asked about this: without a definition it is hard to be sure. The
 * answer is that being unsure IS the answer -- 不會 -- and the asymmetry is
 * deliberate, though since 3.7 a wrong 不會 costs a note (two cards) unless
 * it is changed before closing or taken back straight after. A wrong 會 sets
 * §6.2 rule 1, the one verdict nothing overrides, and the word is never
 * offered again -- unless it is changed here first.
 *
 * Answers go straight to the store, one message each, so quitting half way
 * keeps whatever was answered. Marking the "don't know" words is left to a
 * single rescan on close, after they are queued, so they come back with the
 * dashed "learning" underline: their positions in `hits` died with
 * applyMarks, and the scores in the store are already right, so one pass
 * repaints them all.
 */

globalThis.VK ??= {};

(() => {
  /**
   * Questions per article.
   *
   * Fifteen was the spec's number. Eight is what it became before the feature
   * had earned its keep: candidates come ordered by score, so the first few
   * carry most of the hit rate and the tail is mostly words the reader knows,
   * and eight is cheap enough to actually do after every article -- which is
   * the only way the measurement below ever gets taken.
   *
   * Whether this feature survives depends on that measurement: how many of the
   * eight come back "don't know". One or two an article and it is not worth the
   * interruption -- Alt+click already covers the misses the reader notices.
   * Four or five and it is finding words that would otherwise go unseen
   * entirely. close() logs the number.
   */
  const ROWS = 8;

  // Shared colours come from VK.THEME_CSS (theme.js), as the word card's do;
  // what only the screen uses -- its rules, the cursor's row, the 會｜不會
  // control -- is set here, with its dark values at the end.
  const CSS = `
    :host { all: initial; }
    .sheet {
      position: fixed; inset: auto 0 0 0; z-index: 2147483646;
      max-height: 78vh; display: flex; flex-direction: column;
      font: 14px/1.6 -apple-system, "Segoe UI", system-ui, "Microsoft JhengHei", sans-serif;
      color: var(--vk-text); background: var(--vk-surface);
      border-top: 1px solid var(--vk-border);
      box-shadow: 0 -12px 40px rgba(20, 18, 12, .16);
    }
    .head {
      display: flex; align-items: baseline; gap: 12px;
      padding: 12px 20px; border-bottom: 1px solid #eee9e0;
    }
    .title { font-weight: 650; }
    .hint { color: var(--vk-text-muted); font-size: 12px; }
    .spacer { flex: 1; }
    .list { overflow-y: auto; padding: 4px 0; }
    /* The keys come first, beside the word the eye is on: on the right, the
       answer was out of view while reading the word. Their column is the same
       width on every row and a line runs between it and the text, unbroken
       from row to row -- which is why the vertical padding lives in the cells
       rather than the row. Chosen by the reader from five ways of setting the
       keys apart (tests/manual/screen-answer-marks.html). */
    .row {
      display: grid; grid-template-columns: 104px 1fr; align-items: stretch;
      padding: 0 20px 0 17px; border-left: 3px solid transparent;
    }
    .row[data-at="1"] { background: #f3efe4; border-left-color: rgba(184, 134, 11, .85); }
    .keys {
      display: flex; align-items: center; justify-content: flex-end;
      padding: 10px 14px 10px 0; border-right: 1px solid #e2dccf;
    }
    /* A grid item will not shrink below its content without min-width, and
       the word's line would widen the column instead of being cut short. */
    .text {
      min-width: 0; padding: 10px 0 10px 16px;
      display: flex; flex-direction: column; justify-content: center;
    }
    /* The word, then its meaning once answered -- one line, never two (see
       the top of the file). Cut at the end, which is the English. */
    .line1 { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; line-height: 1.3; }
    /* The word card's type, one size down: the word in the interface's sans,
       as the card's headword; the sentence in the article's serif, as the
       card's quote. They were the other way round here, and the reader chose
       the card's way over the screen's or serif for both
       (tests/manual/fonts.html, 2026-09-29). */
    .word { font: 650 16px/1.3 -apple-system, "Segoe UI", system-ui, "Microsoft JhengHei", sans-serif; letter-spacing: -.01em; }
    /* A word met only inside a link: asked here because it could not be
       underlined, and it will not be underlined after 不會 either. */
    .tag {
      font-size: 11px; font-weight: 400; margin-left: 8px; padding: 2px 7px;
      border-radius: 999px; background: var(--vk-chip-bg); color: var(--vk-chip-text);
      vertical-align: middle;
      font-family: -apple-system, "Segoe UI", system-ui, "Microsoft JhengHei", sans-serif;
    }
    .sentence { color: #56524b; font: 13px/1.6 Georgia, "Times New Roman", serif; margin-top: 2px; }
    .sentence b { color: var(--vk-text); font-weight: 650; }
    /* Nothing in an answered row fades -- the keys say it is answered. A faded
       sentence was tried, and a whole 會 row faded: the one clashed with the
       meaning beside it, the other pulled the eye more than it quieted. */
    /* The meaning: the card's colours and weights, one size down -- the card
       sets them under an 18px word, this row's word is 16px. */
    .gloss { margin-left: 12px; }
    .gloss .zh { font-size: 15px; font-weight: 650; color: var(--vk-gold); margin-right: 10px; }
    .gloss .en { font-size: 13px; color: var(--vk-text-soft); }
    /* The dictionary, when it stands in for the model. */
    .gloss .pos { font-size: 11px; letter-spacing: .04em; color: var(--vk-chip-text); margin-right: 6px; }
    .gloss .note { font-size: 12px; color: var(--vk-text-muted); }
    .gloss .bar {
      display: inline-block; width: 64px; height: .7em; vertical-align: middle;
      border-radius: 4px; background: var(--vk-skeleton); animation: vk-pulse 1.4s ease-in-out infinite;
    }
    @keyframes vk-pulse { 50% { opacity: .4; } }
    @media (prefers-reduced-motion: reduce) { .gloss .bar { animation: none; } }
    button {
      font: inherit; cursor: pointer; border-radius: 6px; padding: 5px 10px;
      border: 1px solid var(--vk-button-border); background: var(--vk-button-bg);
      color: var(--vk-text); white-space: nowrap;
    }
    button:hover { background: var(--vk-hover); }
    /* 會｜不會 as one small segmented control: one object is quieter beside
       the words than two separate buttons, which fought them for the eye. Its
       outline stays after an answer, so the other half is still there to click,
       and the choice fills its half -- amber for 不會, the colour the word's
       underline will be, grey for 會. So an open row is an empty outline and an
       answered one has a half filled: they differ in shape, which the reader
       could tell apart at a glance, where shading alone they could not. Away
       from the cursor an open row's outline is lighter still, since its answer
       is not being asked for yet. */
    .ans { font-size: 12.5px; padding: 3px 10px; border-radius: 0; }
    .ans:first-child { border-radius: 6px 0 0 6px; }
    .ans:last-child { border-radius: 0 6px 6px 0; margin-left: -1px; }
    .row:not([data-at="1"]) .ans:not(.on):not(.off) { border-color: #e6e1d6; color: #6f6a62; }
    .ans.on, .ans.off { border-color: #ddd7cb; }
    .ans.on, .ans.on:hover { font-weight: 600; cursor: default; }
    .ans.on[data-answer="dontknow"] { background: #f8ecc9; color: #7a5a0a; }
    .ans.on[data-answer="know"] { background: #ebe7df; color: #4a463e; }
    .ans.off { background: transparent; color: #a8a298; }
    .ans.off:hover { background: #f3efe4; color: #56524b; }
    /* The word card's ×, so the two close the same way (popup.js .icon). */
    .icon { border: 0; background: none; padding: 2px 4px; font-size: 15px; line-height: 1; }

    /* 16px from the corner, as the toast is from the other one. */
    .launch {
      position: fixed; left: 16px; bottom: 16px; z-index: 2147483645;
      font: 12px/1 -apple-system, "Segoe UI", system-ui, "Microsoft JhengHei", sans-serif;
      padding: 8px 12px; border-radius: 999px;
      border: 1px solid rgba(184, 134, 11, .35); background: rgba(253, 252, 250, .94);
      color: var(--vk-chip-text); cursor: pointer; box-shadow: 0 4px 14px rgba(20, 18, 12, .1);
    }
    /* The surface, not white: in dark mode white lit the button up on hover. */
    .launch:hover { background: var(--vk-surface); }

    @media (prefers-color-scheme: dark) {
      .head { border-bottom-color: #302e2a; }
      .sentence { color: #a29d95; }
      .row[data-at="1"] { background: #2b2823; border-left-color: rgba(214, 176, 84, .8); }
      .keys { border-right-color: #423f38; }
      .row:not([data-at="1"]) .ans:not(.on):not(.off) { border-color: #3a3833; color: #a29d95; }
      .ans.on, .ans.off { border-color: #3f3c36; }
      .ans.on[data-answer="dontknow"] { background: #3d331c; color: #e8c068; }
      .ans.on[data-answer="know"] { background: #33312c; color: #d6d2ca; }
      .ans.off { background: transparent; color: #6f6a62; }
      .ans.off:hover { background: #2b2823; color: #b0aaa1; }
      .launch { background: rgba(32, 31, 28, .94); border-color: rgba(214, 176, 84, .3); }
    }
  `;

  const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
  const escape = (text) => String(text).replace(/[&<>"]/g, (ch) => ESCAPES[ch]);

  /** The sentence with the word in bold, from sentenceAround's offsets. */
  function sentenceHtml({ text, wordOffset, wordLength }) {
    const before = escape(text.slice(0, wordOffset));
    const word = escape(text.slice(wordOffset, wordOffset + wordLength));
    const after = escape(text.slice(wordOffset + wordLength));
    return `${before}<b>${word}</b>${after}`;
  }

  let host = null;
  let root = null;
  let items = [];
  let cursor = 0;
  let writes = []; // SCREEN_RESULT calls still in the air
  /**
   * The open panel's meanings: rows waiting for one, and what the model has
   * said so far. One per panel, so a lookup still running when the panel
   * closes has nowhere to write and stops.
   */
  let lookups = null;
  /**
   * The article the open panel belongs to, taken when it opens: by the time a
   * panel closes on navigation the address and title are already the next
   * article's, and the words were read in this one (Sources on the card).
   */
  let panelSource = null;

  /**
   * @param {{ rescan?: boolean }} [options] rescan: false when the article
   * itself is going away (resetScreen), and the scan of the next one will
   * draw whatever needs drawing.
   */
  async function close({ rescan = true } = {}) {
    // The measurement this feature is on trial for (see ROWS).
    const asked = items.filter((item) => item.done).length;
    if (asked) {
      const no = items.filter((item) => item.done === "dontknow").length;
      // Each answer with the score it was asked at: where the 會 answers
      // gather is what SCREEN_FLOOR (index.js) should be moved by.
      console.log(
        `[VocabReader] 快篩：答了 ${asked} 題，其中 ${no} 個「不會」` +
          `（命中率 ${Math.round((no / asked) * 100)}%）`,
        items
          .filter((item) => item.done)
          .map((item) => `${item.lemma} ${Number(item.score).toFixed(2)} ${item.done === "dontknow" ? "不會" : "會"}`)
      );
    }
    // Final answers, not first ones: a 不會 changed to 會 has nothing to mark
    // and nothing to add.
    const notKnown = items.filter((item) => item.done === "dontknow");
    const toMark = notKnown.some((item) => !item.unmarkable);
    const source = panelSource;

    if (lookups) lookups.alive = false;
    lookups = null;
    if (host) host.remove();
    host = null;
    root = null;
    items = [];
    // Back to the corner with what is left of this article's questions, or
    // gone if every one is answered.
    showOffer();

    // One pass for every "don't know" at once. Their scores are already updated,
    // so the normal scan marks them; doing it per answer would cost a full
    // clear-and-remark each time and trip the mark watchdog.
    const inFlight = writes;
    writes = [];
    // The last answer's write may still be on its way if the reader closes
    // straight after it. Rescanning first would read scores that do not include
    // it yet, and the word the reader had just said they did not know would
    // come back unmarked.
    await Promise.allSettled(inFlight);
    // Every 不會 goes to Anki (§4, 3.7) -- queued before the rescan, so its
    // underline comes back as "learning" rather than solid. Also when the
    // article is going away: the answers stand, and the words were read there.
    if (notKnown.length) await queueForAnki(notKnown, source);
    if (toMark && rescan) VK.rescan?.().catch(() => {});
  }

  /** How long the toast offers 「復原」; background.js holds the rows a little longer. */
  const UNDO_MS = 10000;

  /**
   * The panel's 不會 words, to Anki -- when the panel closes, not on each
   * click, so an answer changed in the panel costs nothing. Through the queue
   * (SCREEN_ADD), which finishes each note: the model's part is asked for in
   * the background at once, the definition on the way out, and whatever is
   * still missing after that is filled in later -- the same card a word added
   * from its underline gets. The reader decided that every 不會 is a word to
   * learn, knowing it gives an unsure 不會 a cost (§4).
   */
  async function queueForAnki(words, source) {
    let result;
    try {
      result = await VK.send("SCREEN_ADD", {
        words: words.map((item) => ({
          lemma: item.lemma,
          word: item.surface,
          context: item.context,
          // The sense the reader saw beside the word, when the model gave one.
          sense: item.meaning?.state === "sense" ? { zh: item.meaning.zh, en: item.meaning.en } : null,
          ...source,
        })),
      });
    } catch (err) {
      VK.toast?.(`加入 Anki 失敗：${err.message}`, "bad");
      return;
    }
    const queued = result?.queued ?? [];
    if (!queued.length) return;
    const ids = queued.map((row) => row.id);
    VK.toast?.(`${queued.length} 個字將加入 Anki：${queued.map((row) => row.lemma).join("、")}`, "ok", {
      label: "復原",
      ms: UNDO_MS,
      run: () => takeBack(ids),
    });
  }

  async function takeBack(ids) {
    try {
      const { undone } = await VK.send("UNDO_ADD", { ids, via: "screen" });
      if (!undone?.length) {
        VK.toast?.("已經送進 Anki，來不及復原了", "bad");
        return;
      }
      VK.toast?.(`已復原：${undone.join("、")} 不會加入 Anki`);
      // Back from "learning" to the solid underline of a word not known.
      VK.rescan?.().catch(() => {});
    } catch (err) {
      VK.toast?.(`復原失敗：${err.message}`, "bad");
    }
  }

  function rowHtml(item, index) {
    // Keys first in the markup as on the screen, so the tab order matches.
    return `<div class="row" data-i="${index}" data-at="${index === cursor ? 1 : 0}">
      <div class="keys">
        <button class="ans" data-answer="know" data-i="${index}">會</button>
        <button class="ans" data-answer="dontknow" data-i="${index}">不會</button>
      </div>
      <div class="text">
        <div class="line1"><span class="word">${escape(item.lemma)}</span>${
          item.unmarkable ? '<span class="tag">連結裡</span>' : ""
        }<span class="gloss" data-gloss="${index}"></span></div>
        <div class="sentence">${sentenceHtml(item.context)}</div>
      </div>
    </div>`;
  }

  /** @param {{ follow?: boolean }} [options] follow: bring the cursor row into view. */
  function paint({ follow = false } = {}) {
    const left = items.filter((item) => !item.done).length;
    root.querySelector(".count").textContent = left ? `還有 ${left} 個` : "都答完了";
    for (const row of root.querySelectorAll(".row")) {
      const index = Number(row.dataset.i);
      const item = items[index];
      row.dataset.at = index === cursor ? "1" : "0";
      if (item.done) row.dataset.done = item.done;
      for (const key of row.querySelectorAll(".ans")) {
        key.classList.toggle("on", item.done === key.dataset.answer);
        key.classList.toggle("off", Boolean(item.done) && item.done !== key.dataset.answer);
      }
    }
    // Only when the cursor moved: changing an earlier answer must not scroll
    // the list away from the row the reader just clicked.
    if (follow) root.querySelector('.row[data-at="1"]')?.scrollIntoView({ block: "nearest" });
  }

  async function answer(index, verdict) {
    const item = items[index];
    if (!item || item.done === verdict) return;
    const first = !item.done;
    item.done = verdict;
    // Asked and answered. Without this the next screen on the same page offers
    // the same words again: the candidate pool is only rebuilt by a scan, and a
    // screen answered entirely "會" never triggers one.
    VK.screened?.add(item.lemma);

    // A first answer moves on to the next row still open, and with none left
    // stays where it is, so the arrows carry on from there. A changed answer
    // never moves the cursor: the reader went back to that row on purpose.
    if (first) {
      const next = items.findIndex((row, i) => i > index && !row.done);
      const wrapped = items.findIndex((row) => !row.done);
      cursor = next >= 0 ? next : wrapped >= 0 ? wrapped : index;
    }
    paint({ follow: first });
    wantMeaning(item);

    // In order, one at a time for each word: a change made straight after the
    // first answer must not overtake it, or the store would end on the answer
    // the reader took back.
    const write = (item.write ?? Promise.resolve()).then(() =>
      VK.send("SCREEN_RESULT", {
        lemma: item.lemma,
        knows: verdict === "know",
        // The marking never had a say over a link-only word (§6.3).
        unmarkable: item.unmarkable === true,
        // The score it was asked at, so SCREEN_FLOOR (index.js) can be set from
        // how the answers split by score rather than from a handful of clicks.
        score: item.score,
        url: location.href,
      }).catch((err) => {
        console.warn("[VocabReader] 快篩寫入失敗:", err.message);
        VK.toast?.(`${item.lemma} 記錄失敗：${err.message}`, "bad");
      })
    );
    item.write = write;
    writes.push(write);
    await write;
  }

  /**
   * Queue a row for its meaning, once it has an answer.
   *
   * One lookup at a time, in the order answered. The model runs one request at
   * a time anyway, so this costs the reader nothing; what it buys is that a
   * word card opened meanwhile waits behind one of these rather than eight.
   */
  function wantMeaning(item) {
    const session = lookups;
    if (!session) return;
    if (item.meaning === undefined) {
      item.meaning = { state: "wait" };
    } else if (item.meaning.state === "none" && item.done === "dontknow") {
      // Answered 會 while the model could not answer, now changed to 不會:
      // the dictionary stands in for words not known (see lookUp).
      item.meaning = { state: "wait" };
    } else {
      return;
    }
    paintMeaning(item);
    session.queue.push(item);
    pump(session);
  }

  async function pump(session) {
    if (session.running) return;
    session.running = true;
    while (session.alive && session.queue.length) {
      const item = session.queue.shift();
      const meaning = await lookUp(item, session);
      if (!session.alive) break;
      item.meaning = meaning;
      paintMeaning(item);
    }
    session.running = false;
  }

  /**
   * The meaning for one row: the model's sense of the word in the row's
   * sentence -- the `sense` request the word card sends, kept nowhere (§5.4) --
   * and the dictionary when the model has none.
   *
   * The dictionary stands in only for the words answered 不會, one at a time.
   * Every answered row asks the model, which is local; the dictionary is
   * Wikimedia's, and a 429 there switches the dictionary off for every card
   * for as long as Retry-After says -- 1000 seconds, once -- so it is not asked
   * about words the reader said they know. Once the model has failed in a
   * panel it is not asked again until the panel reopens: the one slow failure
   * is a model that hangs to the 30-second timeout, and eight of those in a
   * row would be four minutes of waiting.
   */
  async function lookUp(item, session) {
    if (!session.trouble) {
      let result;
      try {
        result = await VK.send("ENRICH", { lemma: item.lemma, sentence: item.context.text });
      } catch (err) {
        result = { unavailable: true, reason: err.message };
      }
      const sense = result?.sense;
      if (sense?.zh || sense?.en) return { state: "sense", zh: sense.zh ?? "", en: sense.en ?? "" };
      // Switched off is the reader's choice and gets no explanation, as on
      // the card; anything else says why, on hover.
      session.trouble = result?.disabled ? "off" : `語境意思：${result?.reason ?? "沒有回應"}`;
    }
    if (item.done !== "dontknow") return { state: "none" };

    let entry;
    try {
      entry = await VK.send("DEFINE", { lemma: item.lemma });
    } catch (err) {
      entry = { unavailable: true, reason: err.message };
    }
    const why = session.trouble === "off" ? "" : session.trouble;
    if (entry?.notFound) return { state: "note", text: "字典無此字", why };
    if (entry?.unavailable) return { state: "note", text: `字典暫時無法連線（${entry.reason}）`, why };
    const group = entry?.definitions?.[0];
    const meaning = group?.senses?.[0]?.meaning;
    if (!meaning) return { state: "note", text: "字典沒有給出釋義", why };
    return { state: "dict", pos: group.pos ?? "", text: meaning, why };
  }

  /** Everything the model and the dictionary say is untrusted text (§8.2). */
  function paintMeaning(item) {
    const slot = root?.querySelector(`[data-gloss="${items.indexOf(item)}"]`);
    if (!slot) return;
    const meaning = item.meaning;
    let html = "";
    let full = "";
    if (meaning?.state === "wait") {
      html = '<span class="bar"></span>';
    } else if (meaning?.state === "sense") {
      html =
        (meaning.zh ? `<span class="zh">${escape(meaning.zh)}</span>` : "") +
        (meaning.en ? `<span class="en">${escape(meaning.en)}</span>` : "");
      full = [meaning.zh, meaning.en].filter(Boolean).join("　");
    } else if (meaning?.state === "dict") {
      html = `<span class="pos">${escape(meaning.pos)}</span><span class="en">${escape(meaning.text)}</span>`;
      full = [meaning.why, `${meaning.pos} ${meaning.text}`].filter(Boolean).join("\n");
    } else if (meaning?.state === "note") {
      html = `<span class="note">${escape(meaning.text)}</span>`;
      full = [meaning.why, meaning.text].filter(Boolean).join("\n");
    }
    slot.innerHTML = html;
    // The whole of it on hover, for a line cut short by a narrow window.
    if (full) slot.title = full;
    else slot.removeAttribute("title");
  }

  function onKeydown(event) {
    if (!root) return;
    const keys = {
      ArrowDown: () => move(1),
      ArrowUp: () => move(-1),
      KeyY: () => answer(cursor, "know"),
      KeyN: () => answer(cursor, "dontknow"),
      Escape: close,
    };
    const act = keys[event.code] ?? (event.key === "Escape" ? close : null);
    if (!act) return;
    event.preventDefault();
    event.stopPropagation();
    act();
  }

  /**
   * Every row, answered or not: the reader goes back to read a meaning or to
   * change an answer with Y／N. The arrows used to skip answered rows, which
   * left the keyboard no way to fix a mistake.
   */
  function move(step) {
    if (!items.length) return;
    cursor = (((cursor < 0 ? 0 : cursor) + step) % items.length + items.length) % items.length;
    paint({ follow: true });
  }

  /**
   * This article's questions, fixed the first time the panel opens.
   *
   * An article asks about at most eight words, and the eight do not change once
   * the reader has seen them (the reader's rule, 2026-09-28): a word answered is
   * gone for good, a word left unanswered is asked again next time, and when
   * every one is answered the button goes. Fixed rather than recomputed, because
   * every panel with a 不會 in it ends in a rescan, and a rescan builds the
   * candidate list afresh -- without this each answered word would make room
   * for one further down, and the article would never run out of questions.
   * Null until the first opening; before it, the candidates can still change
   * with the page. resetScreen() clears it for the next article.
   */
  let questions = null;
  /** The end of this article has been on screen, so the button may show. */
  let endSeen = false;

  /**
   * What the panel will ask: the fixed questions not yet dealt with -- answered
   * here, or opened in a card while reading -- or, before the first opening,
   * the candidates less those. The launch button counts with this too, so the
   * number on it is the number the panel asks.
   */
  function nextQuestions(article = VK.article) {
    const open = (item) => !VK.screened?.has(item.lemma);
    if (questions) return questions.filter(open);
    return (article?.screen ?? []).filter(open).slice(0, ROWS);
  }

  /**
   * @returns {number} how many words the panel is asking about; 0 when there is
   * nothing to ask and no panel was opened.
   */
  VK.openScreen = function openScreen() {
    if (root) {
      close();
      return 0;
    }
    const asked = nextQuestions();
    if (!asked.length) {
      VK.toast?.("這篇沒有需要快篩的字");
      return 0;
    }
    questions ??= asked;
    panelSource = {
      url: location.href,
      site: location.hostname.replace(/^www\./, ""),
      title: document.title,
    };

    items = asked.map((item) => ({ ...item, done: null }));
    cursor = 0;
    lookups = { alive: true, running: false, queue: [], trouble: null };

    host = document.createElement("div");
    host.id = "vk-screen";
    root = host.attachShadow({ mode: "open" });
    root.innerHTML = `<style>${VK.THEME_CSS ?? ""}${CSS}</style>
      <div class="sheet">
        <div class="head">
          <span class="title">讀後快篩</span>
          <span class="count"></span>
          <span class="spacer"></span>
          <span class="hint">↑↓ 移動 · Y 會 · N 不會（不確定就選不會）· Esc 關閉</span>
          <button class="icon close" title="關閉 (Esc)">&times;</button>
        </div>
        <div class="list">${items.map(rowHtml).join("")}</div>
      </div>`;
    document.body.appendChild(host);

    root.querySelector(".head .close").addEventListener("click", close);
    root.querySelector(".list").addEventListener("click", (event) => {
      const button = event.target.closest("button[data-answer]");
      if (!button) return;
      answer(Number(button.dataset.i), button.dataset.answer);
    });

    paint({ follow: true });
    return items.length;
  };

  /**
   * The way in -- the only one since Alt+Shift+S was removed at the reader's
   * request (2026-09-28).
   *
   * Appears once the end of the article has been on screen, and sits in the
   * opposite corner from the toast so the two never overlap. Deliberately
   * small: the Anki sync tooltip taught us that anything covering the page gets
   * asked to leave. After a panel closes it comes back with whatever is left
   * unanswered, and goes when nothing is.
   */
  let launchHost = null;
  let watcher = null;

  /**
   * The number on it is the number of questions the panel will ask. It used to
   * show the size of the candidate pool -- 25 on a long article, for a panel
   * that asked eight -- counted at the scan, before any word had been clicked.
   */
  const launchLabel = (count) => `讀後快篩 ${count} 題`;

  /** Show, recount or remove the button, whichever the article's state calls for. */
  function showOffer() {
    const count = nextQuestions().length;
    if (!endSeen || root || !count) {
      launchHost?.remove();
      launchHost = null;
      return;
    }
    if (!launchHost) {
      launchHost = document.createElement("div");
      launchHost.id = "vk-screen-launch";
      const shadow = launchHost.attachShadow({ mode: "open" });
      shadow.innerHTML = `<style>${VK.THEME_CSS ?? ""}${CSS}</style><button class="launch"></button>`;
      shadow.querySelector(".launch").addEventListener("click", () => {
        launchHost?.remove();
        launchHost = null;
        VK.openScreen();
      });
      document.body.appendChild(launchHost);
    }
    launchHost.shadowRoot.querySelector(".launch").textContent = launchLabel(count);
  }

  /**
   * Called at the end of every scan. The first time, it waits for the end of
   * the article to come into view; once it has, a rescan only recounts, so
   * adding a word to Anki halfway up the page -- which rescans -- does not
   * make the button vanish until the reader scrolls back down.
   */
  VK.offerScreen = function offerScreen(article) {
    watcher?.disconnect();
    watcher = null;
    if (endSeen) {
      showOffer();
      return;
    }
    const last = article?.blocks?.[article.blocks.length - 1];
    if (!last || !nextQuestions(article).length) return;

    watcher = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      watcher.disconnect();
      watcher = null;
      endSeen = true;
      showOffer();
    });
    watcher.observe(last);
  };

  /**
   * Keep the button's number true: a word opened in a card while reading
   * (popup.js) is no longer a question. With none left the button goes.
   */
  VK.refreshScreenOffer = showOffer;

  /**
   * A different article (index.js calls this on navigation -- the Economist
   * swaps articles without a reload): its own questions, its own button, and
   * nothing it has dealt with carried over.
   */
  VK.resetScreen = function resetScreen() {
    questions = null;
    endSeen = false;
    VK.screened?.clear();
    watcher?.disconnect();
    watcher = null;
    launchHost?.remove();
    launchHost = null;
    // A panel left open over the old article goes with it; the next article's
    // scan draws whatever its answers need.
    if (root) close({ rescan: false });
  };

  document.addEventListener("keydown", onKeydown, true);
})();
