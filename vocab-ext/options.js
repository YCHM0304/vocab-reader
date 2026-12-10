/**
 * Options page. Reads and writes through the service worker rather than
 * chrome.storage directly, so SETTINGS_DEFAULTS in background.js stays the one
 * place a setting is defined (spec §2).
 */

const $allowed = document.getElementById("allowed");
const $threshold = document.getElementById("threshold");
const $sync = document.getElementById("syncAfterAdds");
const $autoCal = document.getElementById("autoCalibrate");
const $calWindow = document.getElementById("calWindow");
const $calNow = document.getElementById("calNow");
const $calInfo = document.getElementById("calInfo");
const $calHistory = document.getElementById("calHistory");
const $calDry = document.getElementById("calDry");
const $calApply = document.getElementById("calApply");
const $llmEnabled = document.getElementById("llmEnabled");
const $llmEndpoint = document.getElementById("llmEndpoint");
const $llmModel = document.getElementById("llmModel");
const $llmInfo = document.getElementById("llmInfo");
const $llmSample = document.getElementById("llmSample");
const $groqKey = document.getElementById("groqApiKey");
const providerRadios = [...document.querySelectorAll('input[name="llmProvider"]')];
const provider = () => providerRadios.find((radio) => radio.checked)?.value ?? "ollama";
const $recall = document.getElementById("recallCard");
const $save = document.getElementById("save");
const $status = document.getElementById("status");

/**
 * The OLLAMA_ORIGINS command with this install's own id in it (§8.2).
 *
 * An unpacked extension's id comes from the folder it was loaded from, so a
 * command typed into the page by hand is right on one machine and wrong after
 * the folder moves -- and `*`, the version that always works, lets every other
 * extension in the browser use the reader's model as well. The id is known here
 * at runtime, so the page can show the tight version and keep it correct.
 */
function showOriginCommand() {
  const id = globalThis.chrome?.runtime?.id;
  if (!id) return;
  document.getElementById("originSet").textContent =
    `setx OLLAMA_ORIGINS "chrome-extension://${id}"`;
}

showOriginCommand();

async function send(type, payload) {
  const res = await chrome.runtime.sendMessage({ type, payload });
  if (!res?.ok) throw new Error(res?.error ?? "no response from background");
  return res.data;
}

function say(text, isError = false) {
  $status.textContent = text;
  $status.className = isError ? "show error" : "show";
  if (!isError) setTimeout(() => ($status.className = ""), 1600);
}

/** "https://www.example.com/a?b" and "Example.com " both become "example.com". */
function toHostname(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    return new URL(withScheme).hostname.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

const percent = (rate) => (rate == null ? "—" : `${Math.round(rate * 100)}%`);
const when = (ts) => new Date(ts).toLocaleString("sv").slice(0, 16);

/**
 * The rates as they stand, whether or not enough articles have gone by to act
 * on them. Seeing them early is the point: twenty articles is a long wait to
 * find out whether the feature works at all.
 */
async function loadCalibration() {
  const status = await send("CALIBRATION_STATUS");
  $calWindow.textContent = status.window;
  $autoCal.checked = status.autoCalibrate;

  const { miss, ignore, articles } = status.rates;
  $calNow.innerHTML =
    `目前門檻 <strong>${status.threshold}</strong>，最近 ${articles} 篇：` +
    `漏標 <strong>${percent(miss.rate)}</strong>（${miss.missed} / ${miss.missed + miss.caught}）、` +
    `忽略 <strong>${percent(ignore.rate)}</strong>（${ignore.ignored} / ${ignore.marked}）。` +
    `<br>距下次自動校準還要 ${Math.max(0, status.window - status.since)} 篇。`;

  $calHistory.innerHTML = status.history.length
    ? "<strong>校準紀錄</strong><br>" +
      status.history
        .slice(0, 8)
        .map(
          (h) =>
            `${when(h.at)} · ${h.from} → ${h.to}` +
            `（漏標 ${percent(h.miss_rate)}、忽略 ${percent(h.ignore_rate)}，${h.articles} 篇）` +
            `${h.applied ? "" : " · 未套用"}`
        )
        .join("<br>")
    : "還沒有校準紀錄。";
  return status;
}

/**
 * Whether the local model is answering, and what it has installed.
 *
 * The dropdown is filled from Ollama rather than typed by hand: a model name
 * has to match exactly, and a typo here would look identical to the model being
 * switched off. Probing is cheap -- /api/tags loads nothing.
 */
async function loadLlm(selected) {
  const status = await send("LLM_STATUS");
  const want = selected ?? status.model;

  $llmEnabled.checked = status.enabled;
  $llmEndpoint.value = status.endpoint;
  for (const radio of providerRadios) radio.checked = radio.value === status.provider;
  showProvider(status.provider);
  // The key never comes back to this page (constraint #6), only whether there
  // is one; the box stays empty and an empty box means "keep it".
  $groqKey.value = "";
  $groqKey.placeholder = status.groqKeySet ? "已設定（輸入新的金鑰會取代）" : "gsk_…";
  $llmModel.innerHTML = "";

  const names = status.installed.length
    ? status.installed
    : [want].filter(Boolean); // keep a stored model visible while Ollama is off
  for (const name of names) {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name;
    option.selected = name === want;
    $llmModel.append(option);
  }
  if (!names.length) {
    $llmModel.innerHTML = '<option value="">（沒有偵測到模型）</option>';
  }

  if (status.provider === "groq") {
    $llmInfo.textContent = status.unauthorized
      ? status.groqKeySet
        ? "Groq 不接受這個金鑰 —— 請重新輸入"
        : "還沒有設定 Groq 金鑰"
      : status.online
        ? `金鑰有效，${status.installed.length} 個可用的模型`
        : "連不上 Groq —— 網路斷了？";
  } else if (status.blocked) {
    $llmInfo.textContent = "Ollama 在跑，但擋下了擴充功能的來源 —— 見上面的 OLLAMA_ORIGINS";
  } else if (status.online) {
    $llmInfo.textContent = `連得上，${status.installed.length} 個模型`;
  } else {
    $llmInfo.textContent = "連不上 —— Ollama 沒有在跑？";
  }
  return status;
}

function showProvider(name) {
  document.getElementById("groqBox").hidden = name !== "groq";
  document.getElementById("ollamaBox").hidden = name !== "ollama";
}

/**
 * The model settings as the page shows them. The model dropdown belongs to
 * whichever provider is chosen, so it is written to that provider's own
 * setting; the key is sent only when one was typed.
 */
function llmPatch({ withModel = true } = {}) {
  const patch = {
    llmProvider: provider(),
    llmEndpoint: $llmEndpoint.value.trim() || "http://localhost:11434",
  };
  if (withModel && $llmModel.value) patch[provider() === "groq" ? "groqModel" : "llmModel"] = $llmModel.value;
  const key = $groqKey.value.trim();
  if (key) patch.groqApiKey = key;
  return patch;
}

async function load() {
  const { allowedSites, threshold, syncAfterAdds, recallCard } = await send("GET_SETTINGS");
  $allowed.value = allowedSites.join("\n");
  $threshold.value = threshold;
  $sync.checked = syncAfterAdds;
  $recall.checked = recallCard;
  await loadCalibration();
  await loadLlm();
}

async function save() {
  const seen = new Set();
  for (const line of $allowed.value.split("\n")) {
    const host = toHostname(line);
    if (host) seen.add(host);
  }
  const allowedSites = [...seen].sort();

  // An empty or out-of-range box would otherwise store NaN, and every
  // score computed against it would come out 0.
  const threshold = Number($threshold.value);
  if (!Number.isFinite(threshold) || threshold < 500 || threshold > 50000) {
    say("門檻要是 500 到 50000 之間的數字", true);
    return;
  }

  await send("SET_SETTINGS", {
    allowedSites,
    threshold,
    syncAfterAdds: $sync.checked,
    autoCalibrate: $autoCal.checked,
    recallCard: $recall.checked,
    llmEnabled: $llmEnabled.checked,
    ...llmPatch(),
  });
  await loadLlm();
  $allowed.value = allowedSites.join("\n");
  say(allowedSites.length ? "已儲存" : "已儲存——清單是空的，目前不會處理任何網站");
}

$save.addEventListener("click", () => {
  save()
    .then(loadCalibration)
    .catch((err) => say(err.message, true));
});

$calDry.addEventListener("click", () => {
  $calInfo.textContent = "試算中…";
  loadCalibration()
    .then((status) => {
      $calInfo.textContent = status.reason;
    })
    .catch((err) => {
      $calInfo.textContent = `試算失敗：${err.message}`;
    });
});

$calApply.addEventListener("click", () => {
  $calInfo.textContent = "套用中…";
  send("APPLY_CALIBRATION")
    .then(async (result) => {
      $threshold.value = result.threshold;
      await loadCalibration();
      $calInfo.textContent = result.changed ? result.reason : `沒有要調的：${result.reason}`;
    })
    .catch((err) => {
      $calInfo.textContent = `套用失敗：${err.message}`;
    });
});

document.getElementById("llmProbe").addEventListener("click", () => {
  $llmInfo.textContent = "偵測中…";
  // The endpoint in the box may not be the saved one yet, so save first --
  // otherwise "重新偵測" silently probes the old address.
  send("SET_SETTINGS", llmPatch({ withModel: false }))
    .then(() => loadLlm($llmModel.value))
    .catch((err) => {
      $llmInfo.textContent = `偵測失敗：${err.message}`;
    });
});

/**
 * One real word through the whole path, because everything else on this page
 * only says the model is reachable. Reachable and useful are different things:
 * a model that answers in Simplified Chinese, or takes eleven seconds, or
 * cannot keep to the JSON shape, all look identical until something is asked.
 */
document.getElementById("llmTry").addEventListener("click", async () => {
  const info = document.getElementById("llmTryInfo");
  info.textContent = "生成中…";
  $llmSample.innerHTML = "";
  try {
    await send("SET_SETTINGS", llmPatch());
    $groqKey.value = "";
    const result = await send("LLM_TRY");
    if (result.unavailable) {
      info.textContent = `失敗：${result.reason}（${result.ms} ms）`;
      return;
    }
    info.textContent = `${result.ms} ms`;

    // Built as nodes, not as a string. This is an extension page with the full
    // chrome API behind it, and every word below was written by a language
    // model -- the one source on this page that nobody has reviewed.
    const sample = document.createElement("div");
    sample.className = "sample";
    const line = (text, className) => {
      if (!text) return;
      const div = document.createElement("div");
      if (className) div.className = className;
      div.textContent = text;
      sample.append(div);
    };
    line(result.sense.zh, "zh");
    line(result.sense.en);
    if (result.collocations.length) {
      const row = document.createElement("div");
      for (const item of result.collocations) {
        const chip = document.createElement("span");
        chip.className = "chip";
        chip.textContent = item;
        row.append(chip);
      }
      sample.append(row);
    }
    // Card 2's parts (§7.2): the plain word the reader would have used, the
    // frame, and the alternatives with their notes.
    line(result.plain ? `基本字：${result.plain}` : "基本字：模型說這一句沒有可以直接換的字，卡 2 會挖空");
    if (result.usage?.pattern) line(`句型：${result.usage.pattern}`);
    for (const alt of result.usage?.alternatives ?? []) {
      line(alt.note ? `${alt.word}　${alt.note}` : alt.word);
    }
    $llmSample.replaceChildren(sample);
  } catch (err) {
    info.textContent = `失敗：${err.message}`;
  }
});

// Switching provider is saved at once and probed, so the dropdown always
// lists the models of the provider that is showing.
for (const radio of providerRadios) {
  radio.addEventListener("change", () => {
    showProvider(provider());
    $llmInfo.textContent = "偵測中…";
    send("SET_SETTINGS", llmPatch({ withModel: false }))
      .then(() => loadLlm())
      .catch((err) => {
        $llmInfo.textContent = `偵測失敗：${err.message}`;
      });
  });
}

document.getElementById("groqKeyClear").addEventListener("click", () => {
  send("SET_SETTINGS", { groqApiKey: "" })
    .then(() => loadLlm())
    .catch((err) => say(err.message, true));
});

load().catch((err) => say(err.message, true));

/**
 * Saves the events table as a file (Phase 1's completion definition).
 *
 * The download is built here rather than in the background because an options
 * page is an ordinary page: it can make an object URL and click a link, which
 * a service worker cannot.
 */
document.getElementById("export").addEventListener("click", async () => {
  const info = document.getElementById("exportInfo");
  info.textContent = "匯出中…";
  try {
    const data = await send("EXPORT_EVENTS");
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `vocabreader-events-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    URL.revokeObjectURL(url);
    info.textContent = `${data.count} 筆`;
  } catch (err) {
    info.textContent = `匯出失敗：${err.message}`;
  }
});

document.getElementById("flush").addEventListener("click", async () => {
  const info = document.getElementById("flushInfo");
  info.textContent = "送出中…";
  try {
    const { sent, left, cards, backfill } = await send("FLUSH_QUEUE");
    const queue = left
      ? `送出 ${sent} 筆，還有 ${left} 筆（Anki 沒開，或這次沒送完）`
      : sent
        ? `送出 ${sent} 筆，佇列已清空`
        : "佇列是空的";
    // What the cards still lack -- the model's part or the dictionary's --
    // filled in on the same press (§5.6, §8.2).
    const filling = !backfill
      ? ""
      : backfill.filled
        ? `；補寫 ${backfill.filled} 張卡${backfill.left ? `，還有 ${backfill.left} 個字在等` : ""}`
        : backfill.left
          ? `；${backfill.left} 個字在等補寫（${backfill.waiting ?? "下一輪"}）`
          : "";
    // What the card sync changed (§5.7): notes it had not seen, meanings it
    // filled in, cards whose note was deleted in Anki.
    const synced =
      cards && (cards.added || cards.filled || cards.removed)
        ? `；卡片同步：新記下 ${cards.added} 張、更新 ${cards.filled} 張的意思、拿掉 ${cards.removed} 張`
        : "";
    info.textContent = queue + synced + filling;
  } catch (err) {
    info.textContent = `送出失敗：${err.message}`;
  }
});
