# VocabReader

讀英文文章時，自動標出你可能不熟的單字；點一下就看到這個字在**這一句**的意思，再一鍵做成 Anki 複習卡。
你每一次的互動（點字、按「我認識」、讀後快篩的答案）都會回饋到下一篇文章的標記。

這是一個 Chrome 擴充功能，語境意思由 Groq 上的 `gpt-oss-20b` 模型產生，字典釋義來自 Wiktionary。

## 功能

- **個人化生字標記**：依詞頻與你的學習紀錄標出可能不熟的字。琥珀實線是推測不熟，藍綠虛線是已經有 Anki 卡。
- **點字看語境意思**：模型依照這一句給出中文與英文的意思，多義字也分得開；模型沒回應時改顯示字典。
- **一鍵加入 Anki**：原句、語境意思、字典釋義、搭配詞、出處自動整理成卡片；一個意思一張卡，15 秒內可以復原。
  另有卡 2「換句話說」，把句子換成基本字，練習想出原本的字。
- **讀後快篩**：讀完文章回答幾個字「會／不會」，答不會的自動加入 Anki，標記門檻也會跟著校準。
- **查片語**：選取一段字後按 `Alt+Shift+A`（Mac 是 `Option+Shift+A`）。

## 安裝

1. 下載這個 repo（Code → Download ZIP 後解壓縮，或 `git clone`）。
2. Chrome 打開 `chrome://extensions`，開啟右上角的「開發人員模式」。
3. 按「載入未封裝項目」，選 `vocab-ext` 資料夾。

## 設定

擴充功能的設定頁（在擴充功能管理頁點「詳細資料」→「擴充功能選項」）：

1. **允許清單**：一行一個要處理的網站，預設只有 `economist.com`。填上層網域就涵蓋子網域，例如 `bbc.com`。
2. **語境模型**：來源選 Groq，貼上 [Groq 的 API 金鑰](https://console.groq.com/keys)，勾選「啟用語境模型」，按「儲存」。
   可以按「試一句」確認有回答。金鑰只存在這台電腦的瀏覽器裡。
3. 改完設定記得按頁面上的「儲存」，再重新整理文章頁面。

### 連接 Anki

1. 安裝桌面版 [Anki](https://apps.ankiweb.net/) 與外掛 [AnkiConnect](https://ankiweb.net/shared/info/2055492159)。
2. 在 Anki 的「工具 → 附加元件 → AnkiConnect → 設定」，把 `chrome-extension://<擴充功能 ID>`
   加進 `webCorsOriginList`，重新啟動 Anki。擴充功能 ID 顯示在 `chrome://extensions` 的 VocabReader 卡片上。
3. Mac 上建議關閉 Anki 的 App Nap，避免在背景時沒有回應。

Anki 沒開的時候照樣可以加入，卡片會先排隊，Anki 開啟後自動送出。

## 使用

1. 打開允許清單上的英文文章，可能不熟的字會畫上底線。
2. 點底線的字看語境意思；沒標的字可以按住 `Alt`（Mac 是 `Option`）再點。
3. 按「＋ 新卡片」加入 Anki，或按「我認識」讓它以後不再被標。
4. 讀完按左下角的按鈕做讀後快篩。

## 授權與資料來源

詞頻表與詞形還原表的來源與授權見 [`vocab-ext/lib/LICENSES.md`](vocab-ext/lib/LICENSES.md)。
