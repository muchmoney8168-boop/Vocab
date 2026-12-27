# 單字日常｜Gemini AI 整合版

此分支在既有單字卡程式上新增 Gemini AI 學習中心。原本的核心 4,500 單字、All+ 題庫、熟練度、星號、智慧抽卡、時間紀錄與備份程式保留。

## AI 功能

- 文字單字卡：繁體中文解釋、詞性、音標、例句、字源／字根、記憶聯想、近義詞、反義詞與搭配詞。
- 教材圖片：辨識圖片中的英文詞彙，依篩選要求產生候選卡片，使用者勾選後再加入書庫。
- 每日翻譯：產生中翻英或英翻中的題目，提供評分、參考翻譯、修改建議與文法回饋。
- AI 單字收藏：新增卡片併入原本的自訂書本系統，沿用現有字卡、熟練度、星號、複習及備份流程；加入時檢查核心題庫與已載入的書本，避免重複。

## 部署方式

這個專案原本是靜態 HTML。AI 功能需要伺服器端 API，因此必須部署到支援 Vercel Functions 的 Vercel 專案；只放在 GitHub Pages 上不會執行 /api/ai。

1. 在 Vercel 匯入此 GitHub repository，部署分支選 chatgpt/gemini-ai-integration。
2. 在 Vercel 專案的 Environment Variables 設定：
   - GEMINI_API_KEY：Google AI Studio 建立的 API key。只放在 Vercel，不可貼進 HTML、GitHub 或聊天室。
   - AI_ACCESS_CODE：自行設定的 AI 使用代碼。這是 App 的使用門檻，不是 Gemini API key。
   - GEMINI_MODEL：選填，預設 gemini-3.8-flash。
3. 套用環境變數後重新部署。
4. 開啟 Vercel 網址，在「AI 學習中心」輸入 AI_ACCESS_CODE，即可呼叫後端。

API key 與任何付款／帳務設定應由家長或監護人協助管理。切勿把 API key 放在前端。

## 重要限制與資料

- AI 單字書和翻譯練習紀錄目前保存在瀏覽器 localStorage，並會納入現有自訂書本備份機制；換裝置不會自動同步。
- 跨裝置雲端同步尚未接上。要安全實作，還需要建立 Firebase 專案、登入方式、資料庫及存取規則；目前沒有假裝已同步，也不會把私人學習紀錄寫入公開 GitHub。
- API 的 IP 限流是 Serverless instance 內的盡力保護，不等同完整的全域用量控管。若公開給多人使用，仍應搭配部署平台的流量限制與監控。
- Gemini 可能產生不精確的詞源、音標或翻譯；字卡內容應在加入前檢查。
