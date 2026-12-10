# 資料來源與授權

`freq.json` 與 `lemma.json` 都是由 `scripts/` 下的腳本從第三方資料轉出的衍生檔，
原始檔放在 `data/raw/`（不進版控）。兩份原始資料的授權條件不同，見下。

---

## `lib/freq.json` — 詞頻排名

| | |
|---|---|
| 來源 | [hermitdave/FrequencyWords](https://github.com/hermitdave/FrequencyWords)，`content/2018/en/en_50k.txt` |
| 下載 | `https://raw.githubusercontent.com/hermitdave/FrequencyWords/master/content/2018/en/en_50k.txt` |
| 原始語料 | OpenSubtitles2018（透過 [OPUS](https://opus.nlpl.eu/) 專案） |
| 授權 | 儲存庫聲明：**"MIT License for code. CC-by-sa-4.0 for content."** 詞頻清單屬 content，適用 CC BY-SA 4.0 |
| 可再發布 | **可以**，條件是標示出處，且衍生物以相同授權釋出 |
| 重建 | `py scripts/build-freq.py` |

需要注意的兩點：

- `freq.json` 是 CC BY-SA 4.0 的衍生物，share-alike 條款跟著它走。純資料檔與擴充功能程式碼
  分開標示授權通常足夠，但若日後要公開上架，值得再確認整包是否會被視為 adapted material。
- 語料是**電影字幕**，屬口語語域。用來讀經濟學人時，學術／新聞用字的排名會偏低估
  （`economist` 排在 27124），這是選這份表的已知代價。規格 §10 把「詞頻表來源」列為待決事項，
  若之後換成 COCA 或 SUBTLEX，只需要改 `build-freq.py` 的輸入解析。

---

## `lib/lemma.json` — 詞形還原對照表

| | |
|---|---|
| 來源 | [michmech/lemmatization-lists](https://github.com/michmech/lemmatization-lists) 的 `lemmatization-en.txt` |
| 下載 | `https://raw.githubusercontent.com/michmech/lemmatization-lists/master/lemmatization-en.txt` |
| 規模 | 原始檔 41,758 對；篩選後 38,575 個可用詞形，實際收錄 21,247 筆 |
| 授權 | **[Open Database License (ODbL)](http://opendatacommons.org/licenses/odbl/summary/)** |
| 可再發布 | **可以**，條件是標示出處並以相同授權釋出衍生資料庫 |
| 重建 | `py scripts/build-lemma.py`（需要先有 `lib/freq.json`） |

`lemma.json` 是這個資料庫的衍生物，share-alike 條款跟著它走。純資料檔與擴充功能
程式碼分開標示授權通常足夠，公開上架前值得再確認。

### 為什麼從 Someya 的 e_lemma.txt 換過來

原本用的是 Yasumasa Someya 1998 年的 `e_lemma.txt`。它的授權原文只寫
*"free to use for any research and/or educational purposes"*——授予的是使用，
**沒有寫明可以再發布**，也沒提商業用途。個人使用落在範圍內，但把它打包進擴充功能
等同再發布，這份授權撐不住。T0 的驗收條件寫的是「授權條款已確認可再發布」，
那一條當時就沒有真正通過。

換過來之後品質也提升了，不只是授權問題：

- 收錄的詞形從 24,758 增加到 38,575（可用數），不重複的 lemma 從 14,156 到 24,253
- `localising` 與 `localised` 現在都還原成 `localise`（先前各自獨立，同一個字會建成
  兩張 Anki 卡）；`centralised → centralise`、`retrofitting → retrofit`、
  `policymakers → policymaker` 同理
- Someya 檔案第 2742 行的損壞條目（`conjurer -> conjurers,also,spelled`，把編輯註記
  當成詞形）不再需要手動修正——新來源沒有這個缺陷。但 `tests/lemma.test.mjs` 保留了
  那條哨兵檢查，因為任何來源都可能有同類汙染

### 為什麼實際收錄的比可用的少

38,575 個可用詞形裡只存 21,247 筆。被略過的是**退尾規則本來就算得出來**的條目
（`abated → abate`、`aardvarks → aardvark`），存了也只是佔空間。表的價值在不規則
變化（`went → go`、`worse → bad`）與規則到不了的衍生（`criticising → criticise`）。

這讓轉檔腳本與 `background/lemma.js` 的規則產生耦合：改了那些規則，這裡略過的條目
可能就不再算得出來。`build-lemma.py` 因此在寫檔前會驗證原始清單裡的每一個對映都仍
可還原，不成立就讓建置失敗。

---
---|
| 來源 | `e_lemma.txt` (Ver.1)，編者 Yasumasa Someya，1998-09-01 |
| 下載 | `https://www.laurenceanthony.net/resources/wordlists/e_lemma.zip` |
| 規模 | 原始檔 14,762 個 lemma 群組／40,569 個詞形 |
| 授權 | 檔頭原文：*"This lemma list is provided "as is" and is free to use for any research and/or educational purposes."* |
| 可再發布 | **未明確授權，見下** |
| 重建 | `py scripts/build-lemma.py` |

授權原文只授予 research / educational 用途的「使用」（free to use），**沒有寫明可以再發布**，
也沒有提到商業用途。因此：

- **個人閱讀與學習用途**（本專案目前的定位）落在授權涵蓋範圍內。
- **若要公開發布到 Edge Add-ons**，把 `lemma.json` 打包進去等同再發布，這份授權不足以支撐。

真要公開發布時的替代來源：[michmech/lemmatization-lists](https://github.com/michmech/lemmatization-lists)
的 `lemmatization-en.txt`（41,760 對，789 KB），授權是
[Open Database License](http://opendatacommons.org/licenses/odbl/summary/)，明確允許再發布
（條件為標示出處＋share-alike）。其英文資料同樣衍生自 Someya 的 e_lemma.txt 加上 Hunspell 字典，
內容高度重疊，格式是 `lemma<TAB>token`，改 `build-lemma.py` 的解析即可切換。

---

## `lib/readability.js` — 正文抽取

| | |
|---|---|
| 來源 | [@mozilla/readability](https://github.com/mozilla/readability) v0.6.0，原始檔 `Readability.js` |
| 下載 | `https://cdn.jsdelivr.net/npm/@mozilla/readability@0.6.0/Readability.js` |
| 授權 | **Apache License 2.0**（Copyright (c) 2010 Arc90 Inc，檔頭已含完整標頭） |
| 可再發布 | **可以**，保留授權標頭即可 |
| 更新 | 重新下載同一個 URL 換版號；改版後要重驗 `serializer` 選項與 `data-*` 屬性是否仍保留 |

未經修改整檔納入。`content/extract.js` 依賴它兩個性質，換版時要一併確認：

- `serializer` 選項可傳 `(el) => el`，讓 `parse()` 回傳元素而不是 innerHTML 字串
- 它只移除 `class` 與排版屬性（align、width、style…），不動 `data-*`，
  所以蓋在真實 DOM 上的 `data-vk-node` 能在 clone 的輸出裡存活並映射回來

---

## `lib/idb.js` — IndexedDB 封裝

| | |
|---|---|
| 來源 | [idb](https://github.com/jakearchibald/idb) v8.0.3（Jake Archibald），`build/index.js` |
| 下載 | `https://cdn.jsdelivr.net/npm/idb@8.0.3/build/index.js` |
| 授權 | **ISC** |
| 可再發布 | **可以**，保留授權聲明即可 |

未經修改整檔納入。ESM 格式、無外部相依，由 module 型 service worker 直接 `import`。

---

## 字典內容 — Wiktionary REST API

| | |
|---|---|
| 來源 | `https://en.wiktionary.org/api/rest_v1/page/definition/{word}` 與 `.../media-list/{word}` |
| 發音檔 | `https://commons.wikimedia.org/wiki/Special:FilePath/{file}`（Wikimedia Commons） |
| 授權 | 條目文字 **CC BY-SA 4.0**（部分並行 GFDL）；音檔各自標示，多為 CC BY-SA 或 CC0 |
| 打包進擴充功能 | 沒有。內容是查詢時取得，只存在記憶體快取與使用者自己的 Anki 卡片裡 |

不是打包發布，所以擴充功能本身不受 share-alike 影響。但**釋義會被寫進 Anki 卡片**，
那些卡片如果要公開分享（例如上傳共享牌組），就需要標示 Wiktionary 出處並以相同授權
釋出。個人複習不受影響。

### 為什麼從 dictionaryapi.dev 換過來

原本用的是 `api.dictionaryapi.dev`（規格 §8.1 的第一層）。實測它先是回應要 20 秒、
對確實收錄的字回 522，最後完全無回應（12 秒逾時、零位元組）。§8.1 早就把「API 不穩」
列為切換條件，這次就是它。

Wiktionary 是同一個內容源頭——dictionaryapi.dev 本身就是 Wiktionary 的抓取結果——
但由 Wikimedia 提供，回應約 0.3–0.6 秒。換掉之後多了片語條目（`phase out` 有完整
釋義，舊來源沒有），少了 IPA（REST 端點不提供）。
