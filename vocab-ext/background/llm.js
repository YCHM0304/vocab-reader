/**
 * The LLM layer (spec §8.2): Ollama on this machine, or Groq online.
 *
 * Same shape as dict.js: everything about the model and its API lives behind
 * enrich(), and nothing outside this file knows that Ollama exists. §8.1 proved
 * the value of that boundary when the dictionary source had to be replaced
 * without any other file noticing; a local model is at least as likely to be
 * swapped.
 *
 * Local rather than a hosted API, decided before Phase 3 began. AnkiConnect had
 * already set the precedent of talking to localhost, there is no key to keep
 * (constraint #6 does not apply), there is no quota -- Wikimedia's 429s were
 * the most expensive thing in Phase 2 -- and what gets sent is the paragraph
 * the reader is reading, which is more revealing than a single word and is
 * better off not leaving the machine.
 *
 * Measured on Ollama 0.34.0 with qwen3:14b, 2026-09-13, in node (the extension
 * adds about 0.16s on top):
 *   sense only               0.44s  (30 tokens out)  what the popup asks for
 *   sense + collocations     0.89s  (67 tokens out)  what adding a word asked for
 *   sense + plain sentence   0.74s  (2026-09-18)     what adding a word asks for
 *   everything for card 2    2.1s   (155 tokens out) when the word is added
 *                                                    for the first time
 *   model unloaded, on disk  +2.3s of loading
 *   first load after a boot  ~41s, the 9GB file coming off the disk cold
 * So the timeout is generous enough to cover an unload but not a cold boot: a
 * request that gives up still leaves Ollama loading the model, which means the
 * next word the reader clicks answers normally. Waiting 40 seconds on the first
 * one buys nothing the second one does not deliver.
 */

const DEFAULT_ENDPOINT = "http://localhost:11434";
const TIMEOUT_MS = 30000;

/**
 * The hosted alternative: Groq's OpenAI-compatible API (2026-12, §8.2).
 *
 * Added beside Ollama, not instead of it, when the project moved to a 16 GB
 * Mac -- qwen3:14b is 9 GB of it -- and the course proposal had promised an
 * online model. Everything above the request is shared: the same three kinds,
 * the same schemas and rules, the same clean-up of the answer. Only ask() and
 * probe() know which one is behind them.
 *
 * Only models that take a STRICT json_schema are offered (Groq docs,
 * 2026-12-09): the others have JSON mode alone, which promises valid JSON but
 * not our shape -- exactly the malformed-answer path the schema exists to rule
 * out. Each entry is how that model's reasoning is held down. gpt-oss always
 * reasons and cannot hide it with reasoning_format; qwen can switch it off.
 */
const GROQ_ENDPOINT = "https://api.groq.com/openai/v1";
export const GROQ_DEFAULT_MODEL = "openai/gpt-oss-20b";
const GROQ_MODELS = {
  "openai/gpt-oss-20b": { reasoning_effort: "low", include_reasoning: false },
  "openai/gpt-oss-120b": { reasoning_effort: "low", include_reasoning: false },
  "qwen/qwen3.8-27b": { reasoning_effort: "none", reasoning_format: "hidden" },
};
/**
 * Reasoning tokens count against max_completion_tokens, so a reasoning model
 * given only TOKEN_CAP would spend it thinking and return cut-off JSON. The
 * caps still end a runaway answer; this is the thinking on top of them.
 */
const REASONING_ROOM = 1024;

/**
 * Which model to ask, from the settings (§8.2). The one place that reads the
 * provider, so the callers pass this along without knowing there are two.
 *
 * @returns {{ provider: "ollama" | "groq", endpoint: string, model: string, apiKey?: string }}
 */
export function llmTarget(settings) {
  if (settings?.llmProvider === "groq") {
    return {
      provider: "groq",
      endpoint: GROQ_ENDPOINT,
      model: settings.groqModel || GROQ_DEFAULT_MODEL,
      apiKey: settings.groqApiKey ?? "",
    };
  }
  return { provider: "ollama", endpoint: settings?.llmEndpoint || DEFAULT_ENDPOINT, model: settings?.llmModel ?? "" };
}
/**
 * Only the options page probes, and only when the reader is looking at it, so
 * this can be patient where anki.js's 800ms could not: nothing is waiting on a
 * hot path, and a machine busy loading a model should still get an answer.
 */
const PROBE_TIMEOUT_MS = 3000;
/**
 * How long Ollama keeps the model in memory after a request. A reading session
 * is a long series of short pauses, and the alternative is paying the load
 * again every time the reader stops to think.
 */
const KEEP_ALIVE = "30m";

/**
 * The most tokens a request may produce, per kind of request (see enrich). A
 * normal answer is about 30 tokens for the sense alone, 60 with the plain
 * sentence and 135-180 with everything card 2 needs; the caps are two or
 * three times that and exist for the answer that never ends -- SENSE_RULES
 * records a rule that was echoed back in a loop until the thirty-second
 * timeout. A capped answer is cut-off JSON, which fails to parse and falls
 * back to the dictionary.
 */
const TOKEN_CAP = { sense: 120, sentence: 200, full: 400 };

/** §8.2 caps. */
const MAX_COLLOCATIONS = 6;
const MAX_SENSE_LENGTH = 160;
/** §7.2 card 2: two or three alternatives, each with a short note. */
const MAX_ALTERNATIVES = 3;
const MAX_NOTE_LENGTH = 24;
const MAX_PATTERN_LENGTH = 60;

/**
 * The reply is constrained by a JSON schema rather than by asking for JSON in
 * the prompt: Ollama enforces the shape during decoding, so there is no
 * malformed-JSON path to handle and no chance of prose wrapped around it.
 *
 * The ORDER of the properties is part of the prompt. Decoding writes the fields
 * in schema order, so whatever comes first sits in front of the model while it
 * writes the rest. English first: writing the definition is where the model
 * reads the sentence and settles on a sense, and with the Chinese first it
 * stopped doing that -- SENSE_RULES has the numbers. A test pins the order.
 *
 * No examples. They were asked for until the popup was redesigned: the
 * dictionary's senses already carry examples, the note never had them, and two
 * generated sentences cost 0.38s on every word opened -- 1.27s with them
 * against 0.89s without, over the same ten requests.
 *
 * Three requests, one per kind (§8.2):
 *
 *   sense     what the popup waits for: the sense and nothing else (§8.4).
 *             Generation is paid per token produced, and this request is the
 *             popup's whole wait -- the sense alone measured 0.44s against
 *             0.89s with collocations, so everything else is left to the
 *             moment a word is actually added.
 *   sentence  the sense plus plain_word, the everyday word the reader would
 *             have used in this sentence. Both belong to the sentence, so an
 *             add whose word-bound parts are already stored asks for these two.
 *   full      all of it: collocations, and the pattern and alternatives that
 *             card 2 「換句話說」 puts on the back (§7.2). Generated once per
 *             word, on the first add.
 *
 * The sense properties come first in every kind, so the model settles on a
 * sense before it writes anything that depends on one.
 */
const SENSE_PROPERTIES = {
  sense_in_context: { type: "string" },
  sense_zh: { type: "string" },
};
const PLAIN_PROPERTY = { plain_sentence: { type: "string" } };
const COLLOCATIONS_PROPERTY = {
  collocations: { type: "array", items: { type: "string" }, minItems: 3, maxItems: 6 },
};
const USAGE_PROPERTIES = {
  usage_pattern: { type: "string" },
  // One more than the card shows, at both ends: the model keeps putting the
  // word itself or plain_word in the list however the rule is worded, and with
  // a minimum of two, 16 of 41 answers were down to one alternative once that
  // one was filtered out.
  alternatives: {
    type: "array",
    minItems: MAX_ALTERNATIVES,
    maxItems: MAX_ALTERNATIVES + 1,
    items: {
      type: "object",
      properties: { word: { type: "string" }, note_zh: { type: "string" } },
      required: ["word", "note_zh"],
    },
  },
};

/** Every property required: an optional one is an invitation to leave it out. */
function schemaOf(properties) {
  return { type: "object", properties, required: Object.keys(properties) };
}

const SCHEMAS = {
  sense: schemaOf(SENSE_PROPERTIES),
  sentence: schemaOf({ ...SENSE_PROPERTIES, ...PLAIN_PROPERTY }),
  full: schemaOf({
    ...SENSE_PROPERTIES,
    ...COLLOCATIONS_PROPERTY,
    ...PLAIN_PROPERTY,
    ...USAGE_PROPERTIES,
  }),
};

/**
 * Deliberately no dictionary definition in here (§8.2).
 *
 * Feeding one in made the answer worse, not better: `tortuous` in a sentence
 * about permits came back as "having many turns" -- Wiktionary's first sense,
 * copied -- and came back right when the definition was left out. It also keeps
 * this request independent of the dictionary's, so the two run side by side
 * instead of adding up.
 *
 * The instruction that every collocation must contain the word is the one that
 * earned its place by measurement. Without it, a third of them were partners of
 * a synonym instead: `bolster` produced "boost confidence", "support economy",
 * "strengthen position", none of which contain the word being learnt. With it,
 * 41 of 41 across eight words were real partners of the word itself.
 *
 * The two sense rules were rewritten after the reader found the Chinese reading
 * like a translation of the English: `advent` came back as 新事物的出現、引入 --
 * "the arrival or introduction of something new", word for word. Three rounds
 * on the same sentences settled what to change, and what to leave alone:
 *
 *   old rules, English first     Chinese 12.5 characters, 8/19 definition-style;
 *                                senses right 16/16
 *   new rules, Chinese first     Chinese 5.4 and natural (到來、出現; 決定論) --
 *                                but "The council voted to sanction the deal"
 *                                came back 制裁: senses right 15/16
 *   new rules, English first     Chinese 6.6, 1/18 definition-style; senses
 *                                right 16/16; English restated the sentence 0
 *
 * Writing the English definition first is where the model reads the sentence
 * and commits to a sense; asked for the Chinese straight away, it reached for
 * the commonest sense instead. So the order stays and the calques are fought in
 * the wording: the Chinese rule asks for a dictionary's list of equivalents and
 * names a translated definition as the thing not to write, and the English rule
 * asks for a short learner's-dictionary definition -- "one plain English
 * sentence" had also invited the sentence itself back (4 of 35 answers).
 *
 * The Chinese rule must not read like the lead-in to an answer. Phrased as
 * "這個字在這一句裡的中文譯詞，就像英漢辭典列出的那樣：", it was echoed back as
 * "brinkmanship 在這一句裡的中文譯詞是：" over and over until the request timed
 * out: the thirty-second failure on the live check. TOKEN_CAP now ends any loop
 * like that within a few seconds whatever the wording.
 *
 * The final wording, confirmed on 41 answers including words no earlier round
 * used: senses right 18/18, English restated the sentence 0, no failures, 417ms
 * on average for the sense alone. Still open: a word with no settled Chinese
 * rendering (`brinkmanship`) comes back as the English word itself.
 */
const SENSE_RULES = [
  "You help a Taiwanese reader of English journalism with one word at a time.",
  "You are given a word and the sentence it appeared in. Explain only the sense that word carries IN THAT SENTENCE.",
  "",
  "sense_in_context: an English learner's-dictionary definition of the sense this word has in the sentence, at most 15 words, for example bolster: 'to make something stronger or more likely to succeed'. Define the word itself; do not repeat, summarise or rewrite the sentence.",
  "sense_zh: 1 到 3 個中文譯詞，用頓號分隔，就像英漢辭典替這個義項列出的對應詞（例如 bolster 在 bolster confidence 裡是「提振、增強」）。只寫詞語本身。優先用中文裡本來就有的說法，不要把上面的英文解釋翻成中文：downturn 要寫「衰退、低迷」，而不是「經濟活動下降的時期」。沒有固定譯名的字，寫一個 12 字以內的簡短說法。繁體中文，絕對不要簡體字。",
];

const EXTRA_RULES = [
  "collocations: 3 to 6 phrases that THIS word appears in with THIS sense. Every one must contain the word itself or an inflected form of it. Phrasal verbs are welcome. Only ones you are confident are real English; returning three is better than inventing six.",
];

/**
 * What card 2 「換句話說」 is made of (§7.2). The reader's aim is variety in
 * their own writing: in a given situation they reach for the same few words.
 * So the front of the card shows the sentence with the word they WOULD have
 * used -- the plain word -- and the back gives the word they read, its frame,
 * and two or three neighbours with what tells them apart.
 *
 * Measured on the 41 sentences the sense rules were confirmed on, 2026-09-18,
 * four rounds to arrive at the wording below:
 *
 *   plain_word, told the lemma        base form for every inflected word
 *                                     (overlooked -> ignore); useless as-is
 *   plain_word, told the form too     base form for 5 of 8 inflected words
 *   plain_sentence, diffed            right form for all 8; 29 usable, 7 gave
 *                                     nothing, 5 wrong (hedge -> reduce,
 *                                     "went on protest", deterrent -> support)
 *   + "write it back unchanged"       29 usable, 10 gave nothing, 0 wrong --
 *                                     with hedge and strike named in the rule
 *                                     as the examples, which primed them
 *
 * Two more findings after the reader saw the preview (2026-09-19). The
 * examples in the rules primed the words they named: with 'sanctions against
 * sb' as the pattern example, the full request answered 制裁 for "voted to
 * sanction the deal" in 4 runs of 6, while the popup's request, which has no
 * such rule, answered 核准 in 6 of 6. The examples are now words outside the
 * measurement set, and the add-time request is told the sense the popup
 * showed (userMessage), after which that sentence came back 核准 in 6 of 6
 * either way. And without the primed examples the plain word's real error
 * rate shows: 3 or 4 of 41 substitutions are wrong -- court -> trying,
 * deterrent -> support, charge -> fee -- the diff cannot tell a wrong part of
 * speech from a right one, and a rule about keeping the same objects and
 * prepositions did not move it. Left as it is: about one card 2 in twelve
 * opens with a plain word the reader has to read past; the answer on the back
 * is unaffected, and the reader can edit the front in Anki.
 *
 * Nothing is the right answer for a fifth of words: "float on the exchange",
 * "went on strike" have no one-word everyday stand-in, and the card falls
 * back to a gap. Senses stayed 18/18 with the rules appended; the popup's
 * request is untouched (399ms). The full request runs 2.1s for about 155
 * tokens (up to 2.9s with the sense pinned), the sentence request 0.74s.
 *
 * Alternatives: asked for 2 or 3, the model kept listing the word itself or
 * the plain word, and 16 of 41 answers were down to one after filtering; asked
 * for 3 or 4, 21 answers keep three and 19 two. Of 102 alternatives, 93 are in
 * the frequency table and the other 9 (revamp, convoluted, ratify, penalize,
 * extol...) are real words, so nothing filters on the table.
 */
/*
 * The example words in the three rules below are deliberately not words in
 * the measurement set, and not polysemous. They were: `sanctions against sb`
 * stood as the pattern example while `sanction` was being measured, and the
 * full request answered 制裁 for "The council voted to sanction the deal" in
 * 4 runs of 6 -- the popup's request, without that rule, answered 核准 in 6
 * of 6. temper, stymie, hedge and strike were in the examples too, which made
 * their own measurements worthless. An example primes the word it names.
 */
const PLAIN_RULE =
  "plain_sentence: the sentence written out again, word for word, with only THIS word replaced by the everyday word a learner would reach for first -- more common and less precise, for example mitigate -> reduce, bolster -> support, thwart -> block. Change nothing else: every other word, the order and the punctuation stay exactly as they are, and the replacement takes the form the original word had (exacerbated -> worsened, dwindling -> shrinking). One word for one word: never a phrase, and never the word itself or a form of it. The replacement must be the same part of speech and take the same objects and prepositions as the original, so that the sentence stays grammatical and natural: not 'blamed of fraud' for 'accused of fraud', not 'trust on' for 'depend on'. If no single everyday word fits the slot without changing anything else (as in 'account for', 'took office'), write the sentence back unchanged instead of forcing one.";

const USAGE_RULES = [
  "usage_pattern: the grammatical frame this sense takes, in dictionary shorthand with sb/sth, at most 8 words, for example 'mitigate sth', 'insist on sth', 'a surge in sth'.",
  "alternatives: 3 or 4 words that could replace THIS word in THIS sentence with a close meaning, for a writer who wants variety. For each, note_zh says how it differs in nuance, usage or register, at most 12 characters, for example brisk: 輕快、有效率，多形容步伐或生意. Only words you are confident are real English; three is better than inventing a fourth. Never the word itself or the word used in plain_sentence. note_zh 一律繁體中文，絕對不要簡體字（寫「於」不寫「于」，寫「較」不寫「较」）。",
];

const SYSTEMS = {
  sense: SENSE_RULES.join("\n"),
  sentence: [...SENSE_RULES, PLAIN_RULE].join("\n"),
  full: [...SENSE_RULES, ...EXTRA_RULES, PLAIN_RULE, ...USAGE_RULES].join("\n"),
};

/**
 * qwen3 emits its reasoning before the answer unless told not to. `think: false`
 * turns that off, but a model that ignores the flag -- or a different model
 * behind the same endpoint -- would put the JSON after a <think> block, so it
 * comes off here too. Same class of problem as dict.js stripping <style> out of
 * Wiktionary's HTML: trust the format, but not blindly.
 */
function withoutThinking(text) {
  return String(text ?? "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
}

/**
 * Collocations that really are partners of this word (§8.2: 寧少勿造).
 *
 * The prompt asks for it and the model now complies, but a rule worth stating
 * is worth enforcing: a list of the synonym's collocations is worse than no
 * list, because the reader has no way to tell from the card that the phrases
 * never contained their word.
 *
 * Matched on the stem so that inflections count -- "overhauling the system"
 * belongs to `overhaul`, and `churn out` to `churn`.
 */
function partnersOf(list, lemma) {
  const stem = String(lemma).toLowerCase().replace(/e$/, "");
  const seen = new Set();
  const kept = [];
  for (const raw of list ?? []) {
    const item = String(raw ?? "").trim().replace(/\s+/g, " ");
    if (!item || !item.toLowerCase().includes(stem)) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(item);
    if (kept.length >= MAX_COLLOCATIONS) break;
  }
  return kept;
}

function trim(text, limit = MAX_SENSE_LENGTH) {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

const stemOf = (word) => String(word).toLowerCase().replace(/e$/, "");

/**
 * The Chinese gloss with the English taken out of it.
 *
 * Asked for Chinese equivalents, the model sometimes appends the word itself
 * (俯瞰、 overlook) or answers with it alone (brinkmanship, which has no
 * settled rendering). In the popup and on card 1 that is merely not Chinese;
 * on the front of card 2 it is the answer, written out beside the gap -- the
 * reader caught it on the preview. So every form of the word goes, and any
 * item left with no Chinese in it goes too: an English synonym is no more a
 * Chinese gloss than the word is. A gloss that ends up empty leaves the
 * English definition to stand alone.
 */
const CJK = /[㐀-鿿]/;
function chineseGloss(raw, lemma) {
  const stem = stemOf(lemma);
  return trim(raw)
    .split(/[、,，;；／/]+/)
    .map((item) =>
      item
        .replace(/[A-Za-z][A-Za-z'-]*/g, (word) => (word.toLowerCase().startsWith(stem) ? "" : word))
        .replace(/[（(]\s*[）)]/g, "")
        .replace(/\s+/g, " ")
        .trim()
    )
    .filter((item) => CJK.test(item))
    .join("、");
}

/**
 * Whether `word` is the word itself or a plain inflection of it. Only the
 * regular endings: the caller with the lemma tables makes the real decision,
 * this just stops "tempered" standing in for "temper" before it gets there.
 */
function isFormOf(word, lemma) {
  const w = String(word).toLowerCase();
  const stem = stemOf(lemma);
  if (w === lemma.toLowerCase() || w === stem) return true;
  return w.startsWith(stem) && /^(e|s|es|ed|d|ing|er|est|ly|ment|ness|ion)$/.test(w.slice(stem.length));
}

const tokensOf = (text) => String(text ?? "").trim().split(/\s+/).filter(Boolean);
/** A token without its case or the punctuation stuck to either end. */
const bare = (token) => token.toLowerCase().replace(/^[^a-z']+|[^a-z']+$/g, "");

/**
 * The plain word, read off the rewritten sentence, or nothing.
 *
 * It is asked for as a whole sentence and never used as one. Asked for the
 * word alone "in the form it has in the sentence", the model answered in the
 * base form for six of eight inflected words -- tabled -> submit, charged ->
 * accuse -- and a base form cannot be dropped into the sentence; asked to
 * write the sentence out with the one word swapped, it inflects as a matter
 * of course. The front of card 2 is then built from the ORIGINAL sentence
 * with that one token replaced, so all the rewrite has to do is differ from
 * the original in exactly that token: a phrase, a second change, a swap of
 * some other word, or the word itself again, and there is no plain word.
 */
function substituteOf(rewritten, { sentence, lemma, surface }) {
  const original = tokensOf(sentence);
  const replaced = tokensOf(rewritten);
  if (!original.length || original.length !== replaced.length) return "";

  const differing = [];
  for (let i = 0; i < original.length; i++) {
    if (bare(original[i]) !== bare(replaced[i])) differing.push(i);
  }
  if (differing.length !== 1) return "";

  const [at] = differing;
  const was = bare(original[at]);
  const target = String(surface ?? "").trim().toLowerCase();
  if (target ? was !== target : !was.startsWith(stemOf(lemma))) return "";

  const word = bare(replaced[at]);
  if (!/^[a-z][a-z'-]*$/.test(word) || isFormOf(word, lemma)) return "";
  return word;
}

/**
 * The characters the model still slips into a note in simplified form after
 * being told twice not to -- 較常用于 -- mapped to the traditional ones. Only
 * characters that are unambiguous in a usage note: 后 is 後 here, not 皇后.
 */
const TRADITIONAL = {
  于: "於", 较: "較", 后: "後", 说: "說", 为: "為", 这: "這", 与: "與", 义: "義", 体: "體",
  应: "應", 关: "關", 发: "發", 实: "實", 现: "現", 进: "進", 书: "書", 语: "語", 词: "詞",
  论: "論", 术: "術", 强: "強", 调: "調", 气: "氣", 时: "時", 会: "會", 对: "對", 无: "無",
  从: "從", 将: "將", 来: "來", 个: "個", 们: "們", 学: "學", 经: "經", 济: "濟", 见: "見",
  长: "長", 变: "變", 种: "種", 让: "讓", 认: "認", 该: "該", 过: "過", 还: "還", 动: "動",
  达: "達", 场: "場", 层: "層", 广: "廣", 义: "義", 态: "態", 质: "質", 优: "優", 点: "點",
};
const SIMPLIFIED = new RegExp(`[${Object.keys(TRADITIONAL).join("")}]`, "g");
const traditional = (text) => text.replace(SIMPLIFIED, (ch) => TRADITIONAL[ch]);

/**
 * The frame and the alternatives for card 2's back, or null when the answer
 * had neither. A pattern that does not contain the word is not its pattern;
 * an alternative that is the word, its plain stand-in, or a repeat is no
 * alternative.
 */
function usageOf(parsed, lemma, plain) {
  const pattern = trim(parsed?.usage_pattern, MAX_PATTERN_LENGTH);
  const seen = new Set([String(lemma).toLowerCase(), plain]);
  const alternatives = [];
  for (const item of Array.isArray(parsed?.alternatives) ? parsed.alternatives : []) {
    const word = trim(item?.word, 40).toLowerCase();
    if (!/^[a-z][a-z' -]*[a-z]$/.test(word) || seen.has(word) || isFormOf(word, lemma)) continue;
    seen.add(word);
    alternatives.push({ word, note: traditional(trim(item?.note_zh, MAX_NOTE_LENGTH)) });
    if (alternatives.length >= MAX_ALTERNATIVES) break;
  }
  const kept = pattern.toLowerCase().includes(stemOf(lemma)) ? pattern : "";
  if (!kept && !alternatives.length) return null;
  return { pattern: kept, alternatives };
}

/**
 * What is at the other end, and what it has installed.
 *
 * /api/tags rather than a generation: it answers without loading a model, so
 * asking costs nothing and a slow model cannot be mistaken for an absent one.
 *
 * `blocked` is its own answer because the fix is completely different. Ollama
 * checks the Origin header and refuses an extension by default -- measured: a
 * chrome-extension:// origin gets 403 where http://localhost:3000 gets 200 --
 * and reporting that as "not running" would send the reader off to start a
 * service that is already running.
 */
export async function probe(target = DEFAULT_ENDPOINT) {
  // A bare string is an Ollama endpoint, as every caller passed before Groq.
  const { provider, endpoint, apiKey } =
    typeof target === "string" ? { provider: "ollama", endpoint: target } : target;
  if (provider === "groq") return probeGroq(endpoint, apiKey);

  let response;
  try {
    response = await fetch(`${endpoint}/api/tags`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch {
    return { online: false, blocked: false, models: [] };
  }

  if (response.status === 403) return { online: true, blocked: true, models: [] };
  if (!response.ok) return { online: true, blocked: false, models: [], status: response.status };

  const body = await response.json().catch(() => null);
  return {
    online: true,
    blocked: false,
    models: (body?.models ?? []).map((model) => model.name).filter(Boolean),
  };
}

/**
 * Groq's side of probe(): whether the key works, and which of the models it
 * serves can be asked for our schema. /models costs no tokens. A bad key is
 * `unauthorized`, its own answer for the same reason `blocked` is: the fix is
 * on the options page, not in starting anything.
 */
async function probeGroq(endpoint, apiKey) {
  if (!apiKey) return { online: false, blocked: false, unauthorized: true, models: [] };
  let response;
  try {
    response = await fetch(`${endpoint}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch {
    return { online: false, blocked: false, models: [] };
  }
  if (response.status === 401) return { online: true, blocked: false, unauthorized: true, models: [] };
  if (!response.ok) return { online: true, blocked: false, models: [], status: response.status };

  const body = await response.json().catch(() => null);
  const served = new Set((body?.data ?? []).map((model) => model.id));
  return { online: true, blocked: false, models: Object.keys(GROQ_MODELS).filter((id) => served.has(id)) };
}

/**
 * One request at a time per word-and-sentence.
 *
 * Same reason as dict.js: the popup asks when it opens, and anything else that
 * wants the same answer -- a second click on the same word, the queue being
 * flushed -- should share the answer rather than start a second generation.
 * Generation is far more expensive than an HTTP request, so this matters more
 * here than it did there.
 */
const inFlight = new Map();

/**
 * What a word means in the sentence it was read in, and -- depending on `kind`
 * (see SCHEMAS) -- the plain word the reader would have used there, its
 * collocations, and the pattern and alternatives for card 2 (§8.2).
 *
 * @param {{ kind?: "sense" | "sentence" | "full", surface?: string,
 *           sense?: { zh?: string, en?: string } | null }} options
 *        `surface` is the form the word takes in the sentence ("overlooked"),
 *        for the kinds that ask for plain_word: told only the lemma, the model
 *        answered in the base form ("ignore") for every inflected word in the
 *        sample, and a base form cannot be dropped into the sentence.
 *        `sense` is the sense the popup already showed the reader, when there
 *        is one: the request that builds card 2 is told to keep to it, so the
 *        plain word and the alternatives explain the sense that is on the card
 *        and not whichever one the model settles on this time round.
 * @returns {Promise<
 *   { sense: { en, zh }, collocations: string[], plain: string,
 *     usage: { pattern: string, alternatives: { word, note }[] } | null, model } |
 *   { unavailable: true, reason: string }
 * >} Parts a kind does not ask for come back empty. Never throws: the card has
 *    to open whether or not a model is running, and every caller would
 *    otherwise have to write the same try/catch.
 */
export async function enrich({
  lemma,
  sentence,
  provider = "ollama",
  endpoint,
  model,
  apiKey,
  kind = "full",
  surface = null,
  sense = null,
}) {
  const pinned = kind !== "sense" && Boolean(sense?.zh || sense?.en);
  const key = `${provider}|${model ?? ""}|${kind}|${pinned ? "p" : "-"}|${lemma}|${sentence ?? ""}`;
  const running = inFlight.get(key);
  if (running) return running;

  const target = { provider, endpoint, apiKey };
  const request = generate({ lemma, sentence, target, model, kind, surface, sense: pinned ? sense : null })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, request);
  return request;
}

/**
 * The user turn. The popup's request is byte for byte what it was when the
 * sense rules were confirmed (§8.2): the form of the word and the sense to
 * keep to are mentioned only to the kinds that build the card.
 */
function userMessage({ lemma, sentence, kind, surface, sense }) {
  const form = String(surface ?? "").trim().toLowerCase();
  const inflected = kind !== "sense" && form && form !== String(lemma).toLowerCase();
  const known = sense ? [sense.zh, sense.en].map((part) => trim(part)).filter(Boolean).join(" -- ") : "";
  return (
    `Word: ${lemma}` +
    (inflected ? ` (in the sentence it appears as: ${form})` : "") +
    `\nSentence: ${sentence ?? "(no sentence available)"}` +
    (known ? `\nThe sense the word has here, already shown to the reader -- keep to it: ${known}` : "")
  );
}

async function generate({ lemma, sentence, target, model, kind, surface, sense }) {
  if (!lemma) return { unavailable: true, reason: "no word" };
  if (!model) return { unavailable: true, reason: "沒有選模型" };
  if (!SCHEMAS[kind]) return { unavailable: true, reason: `unknown request kind: ${kind}` };

  const messages = [
    { role: "system", content: SYSTEMS[kind] },
    { role: "user", content: userMessage({ lemma, sentence, kind, surface, sense }) },
  ];
  // Low, not zero: the collocations are better with a little room, and the
  // sense is pinned by the sentence either way.
  const temperature = 0.2;

  const asked =
    target.provider === "groq"
      ? await askGroq(target, { model, kind, messages, temperature })
      : await ask(target.endpoint || DEFAULT_ENDPOINT, {
          model,
          format: SCHEMAS[kind],
          options: { temperature, num_predict: TOKEN_CAP[kind] },
          messages,
        });
  if (asked.unavailable) return asked;
  const parsed = asked.parsed;
  // Only the measurement script reads these: which answers took Groq's retry.
  const retry = asked.retried ? { retried: true, failedGeneration: asked.failedGeneration } : {};

  const zh = chineseGloss(parsed?.sense_zh, lemma);
  const en = trim(parsed?.sense_in_context);
  // A reply with the shape but no sense in it is a failure, not an empty
  // success: saying so lets the caller try again rather than cache a blank.
  if (!zh && !en) return { unavailable: true, reason: "模型沒有給出語境意思" };

  const plain = substituteOf(parsed?.plain_sentence, { sentence, lemma, surface });
  return {
    sense: { zh, en },
    collocations: partnersOf(parsed?.collocations, lemma),
    plain,
    usage: usageOf(parsed, lemma, plain),
    model,
    ...retry,
  };
}

/**
 * One round trip to Ollama's chat endpoint, with the reply parsed: `{ parsed }`,
 * or `{ unavailable, reason }` for every way it can fail -- never an exception.
 */
async function ask(endpoint, request) {
  let response;
  try {
    response = await fetch(`${endpoint}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      body: JSON.stringify({ stream: false, think: false, keep_alive: KEEP_ALIVE, ...request }),
    });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    return {
      unavailable: true,
      reason: timedOut ? `${TIMEOUT_MS / 1000} 秒沒有回應` : (err?.message ?? "連不上本地模型"),
    };
  }

  if (response.status === 403) {
    // Ollama checks the Origin header and refuses anything not on its list, and
    // an extension is not on it by default -- measured: a chrome-extension://
    // origin gets 403 where http://localhost:3000 gets 200. Exactly AnkiConnect's
    // webCorsOriginList again, and just as invisible if the message only says
    // "403". Naming the fix here is the difference between a two-minute setup
    // and an afternoon.
    return {
      unavailable: true,
      reason: "Ollama 擋下了擴充功能的來源。照設定頁「本地 LLM」的指令設定 OLLAMA_ORIGINS 後重啟 Ollama",
    };
  }
  if (!response.ok) {
    return { unavailable: true, reason: `Ollama 回 ${response.status}` };
  }

  try {
    const body = await response.json();
    return { parsed: JSON.parse(withoutThinking(body?.message?.content)) };
  } catch (err) {
    return { unavailable: true, reason: `看不懂模型的回答：${err?.message ?? "parse failed"}` };
  }
}

/**
 * The schema as Groq's strict mode accepts it: every object closed with
 * `additionalProperties: false` (required there; Ollama never asked). Every
 * property is already required (schemaOf), which strict mode also insists on.
 *
 * `counts: false` also drops minItems/maxItems, for the one retry askGroq
 * makes after Groq rejects an answer as not matching the schema. The counts
 * stay on the first try because the minimum earned its place on Ollama (with
 * at least two alternatives asked for, 16 of 41 answers were down to one after
 * filtering); without them the prompt still asks for the same numbers and the
 * clean-up still caps them.
 */
function strictSchema(schema, { counts = true } = {}) {
  if (Array.isArray(schema)) return schema.map((item) => strictSchema(item, { counts }));
  if (!schema || typeof schema !== "object") return schema;
  const copy = {};
  for (const [key, value] of Object.entries(schema)) {
    if (!counts && (key === "minItems" || key === "maxItems")) continue;
    copy[key] = strictSchema(value, { counts });
  }
  if (copy.type === "object") copy.additionalProperties = false;
  return copy;
}

/** Groq's 400 for an answer that did not fit the schema, despite strict mode. */
const SCHEMA_MISMATCH = /does not match the expected schema|json_validate_failed/i;

/**
 * One answer from Groq, in the same shape as ask(): `{ parsed }` or
 * `{ unavailable, reason }`, never an exception.
 *
 * Groq's documentation says strict mode never produces JSON outside the
 * schema, but the first live measurement (2026-12-09, gpt-oss-20b) had one
 * full request in eleven come back 400 "Generated JSON does not match the
 * expected schema". The array counts are the likeliest constraint that is
 * checked after generation rather than enforced during it, so the one retry
 * leaves them out. `failedGeneration` keeps what the model wrote, for the
 * measurement script to show; `retried` says the answer is the second try's.
 */
async function askGroq(target, request) {
  if (!target.apiKey) return { unavailable: true, reason: "還沒有設定 Groq 金鑰" };
  if (!GROQ_MODELS[request.model]) {
    return { unavailable: true, reason: `${request.model} 不支援固定格式的回答，請在設定頁換一個模型` };
  }
  const first = await requestGroq(target, request, { counts: true });
  if (!first.schemaMismatch) return first;
  const second = await requestGroq(target, request, { counts: false });
  return { ...second, retried: true, failedGeneration: first.failedGeneration };
}

/**
 * One round trip to Groq. The failures a hosted API adds are each named,
 * because each has a different fix: a bad key (the options page), a rate limit
 * (wait -- the free tier is a few thousand tokens a minute, and a queue flush
 * can reach it), and an answer cut off at the cap. The key is never put in a
 * reason.
 */
async function requestGroq({ endpoint, apiKey }, { model, kind, messages, temperature }, { counts }) {
  let response;
  try {
    response = await fetch(`${endpoint}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      body: JSON.stringify({
        model,
        messages,
        temperature,
        max_completion_tokens: TOKEN_CAP[kind] + REASONING_ROOM,
        response_format: {
          type: "json_schema",
          json_schema: { name: `vocab_${kind}`, strict: true, schema: strictSchema(SCHEMAS[kind], { counts }) },
        },
        ...GROQ_MODELS[model],
      }),
    });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    return {
      unavailable: true,
      reason: timedOut ? `${TIMEOUT_MS / 1000} 秒沒有回應` : (err?.message ?? "連不上 Groq"),
    };
  }

  if (response.status === 401) return { unavailable: true, reason: "Groq 金鑰無效，請到設定頁重新輸入" };
  if (response.status === 429) {
    const wait = Number(response.headers?.get?.("retry-after"));
    return {
      unavailable: true,
      rateLimited: true,
      reason: `Groq 用量到上限${Number.isFinite(wait) && wait > 0 ? `，${Math.ceil(wait)} 秒後再試` : "，稍後再試"}`,
    };
  }
  if (!response.ok) {
    const error = await response.json().then((body) => body?.error ?? null).catch(() => null);
    const detail = String(error?.message ?? "");
    return {
      unavailable: true,
      reason: `Groq 回 ${response.status}${detail ? `：${trim(detail, 120)}` : ""}`,
      ...(response.status === 400 && SCHEMA_MISMATCH.test(`${detail} ${error?.code ?? ""}`)
        ? { schemaMismatch: true, failedGeneration: String(error?.failed_generation ?? "").slice(0, 2000) }
        : {}),
    };
  }

  try {
    const body = await response.json();
    const choice = body?.choices?.[0];
    if (choice?.finish_reason === "length") return { unavailable: true, reason: "回答超過長度上限被截斷" };
    return { parsed: JSON.parse(withoutThinking(choice?.message?.content)) };
  } catch (err) {
    return { unavailable: true, reason: `看不懂模型的回答：${err?.message ?? "parse failed"}` };
  }
}
