"use strict";

const MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";
const WINDOW_MS = 10 * 60 * 1000;
const MAX_REQUESTS_PER_WINDOW = 20;
const recentRequests = new Map();

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length === b.length && require("node:crypto").timingSafeEqual(a, b);
}

function isRateLimited(ip) {
  const now = Date.now();
  const recent = (recentRequests.get(ip) || []).filter((stamp) => now - stamp < WINDOW_MS);
  if (recent.length >= MAX_REQUESTS_PER_WINDOW) {
    recentRequests.set(ip, recent);
    return true;
  }
  recent.push(now);
  recentRequests.set(ip, recent);
  return false;
}

function parseModelJson(text) {
  const cleaned = String(text || "")
    .trim()
    .replace(/^\x60{3}(?:json)?\s*/i, "")
    .replace(/\s*\x60{3}$/, "");
  return JSON.parse(cleaned);
}

function buildRequest(action, body) {
  const parts = [];
  let systemInstruction = "";
  let maxOutputTokens = 8192;

  const cardSchemaText =
    '輸出格式必須為 JSON 物件 {"cards":[{"en":"單字原形或完整片語","cardType":"word 或 phrase","pos":"詞性","phonetic":"IPA 音標","zh":"繁體中文主要意思","ex":"英文例句<br>繁體中文翻譯","root":"只有中高階且有真實形態或語源價值時才提供拆解；國中常見基礎詞彙一律輸出空字串，不可硬拆" ,"mem":"準確、自然且有助記憶的聯想","synonyms":["近義詞"],"antonyms":["反義詞"],"collocations":["常見搭配詞"]}]}。' +
    "每個欄位都必須存在；沒有可靠資料的陣列請輸出空陣列。例句要自然、符合該詞性與常見用法，中文使用繁體中文。不可捏造字源或音標。";

  if (action === "vocabulary") {
    const words = String(body.words || "").trim();
    if (!words || words.length > 1200) throw new Error("請輸入單字；單次輸入最多 1,200 個字元。");
    const count = words.split(/[\s,，、;；]+/).filter(Boolean).length;
    if (count > 25) throw new Error("一次最多產生 25 個單字，請分批處理。");
    const instruction = String(body.instruction || "").slice(0, 1200);
    systemInstruction =
      "你是嚴謹的英語詞彙教學助理。請只處理使用者明確提供的英文單字，依標準字典用法製作學習卡。若輸入有拼字錯誤，請在對應卡片的 zh 欄位先簡短指出可能的拼字修正，不要默默改掉原字。避免虛構字源、音標或搭配詞。國中常見或過於基礎的單字，root 必須輸出空字串；只有中高階、確實能幫助理解詞義的詞素或可靠語源才提供解析，不可為了填欄位而拆字。" +
      cardSchemaText;
    parts.push({ text: "請為以下單字製作詞彙卡：\n" + words + "\n學習偏好：" + instruction });
  } else if (action === "extract") {
    const image = body.image || {};
    if (!image.data || typeof image.data !== "string") throw new Error("請先選擇課本或文章圖片。");
    if (image.data.length > 3400000) throw new Error("圖片仍太大，請裁切成較小範圍後再上傳。");
    const mimeType = ["image/jpeg", "image/png", "image/webp"].includes(image.mimeType) ? image.mimeType : "image/jpeg";
    const instruction = String(body.instruction || "").slice(0, 1200);
    systemInstruction =
      "你是英語教材詞彙整理助理。請閱讀圖片中的英文，只擷取清楚可辨識、適合製作學習卡的英文單字或片語。忽略人名、頁碼、無意義符號及無法辨識的字，不可猜測模糊文字。字根欄位只對中高階且有可靠形態／語源價值的詞彙提供解析；基礎常見詞彙的 root 一律留空，不可硬拆。依使用者的篩選條件選字，最多 25 個；同一單字只保留一次。若圖片中沒有可用單字，回傳空 cards 陣列。" +
      cardSchemaText;
    parts.push({ text: "請從這張教材圖片擷取詞彙並製作卡片。篩選條件：" + instruction });
    parts.push({ inlineData: { mimeType, data: image.data } });
  } else if (action === "translation-question") {
    const direction = body.direction === "en-zh" ? "en-zh" : "zh-en";
    const level = String(body.level || "高中程度").slice(0, 80);
    systemInstruction =
      "你是英語翻譯練習教師。請產生一題有教學價值、沒有歧義的短句翻譯題，難度符合指定程度。避免冷僻知識。輸出 JSON：{question:字串, direction:字串, hint:字串, focus:字串}。zh-en 題目必須是繁體中文，en-zh 題目必須是英文。不要附上答案。";
    parts.push({ text: "請產生一題每日翻譯練習。方向：" + direction + "；程度：" + level + "。請自然且有挑戰性。" });
    maxOutputTokens = 512;
  } else if (action === "translation-grade") {
    const question = String(body.question || "").slice(0, 1200);
    const answer = String(body.answer || "").slice(0, 2000);
    const direction = body.direction === "en-zh" ? "en-zh" : "zh-en";
    const allowedModes = new Set(["revise", "model", "essay"]);
    const modes = Array.isArray(body.modes)
      ? [...new Set(body.modes.filter((mode) => allowedModes.has(mode)))]
      : ["revise"];
    if (!question) throw new Error("題目不可空白。");
    if (!modes.length) throw new Error("請至少選擇一種翻譯分析模式。");
    if (modes.includes("revise") && !answer.trim()) throw new Error("選擇翻譯批改模式時，請先輸入你的翻譯。");
    systemInstruction =
      "你是嚴謹、精確的高中英語翻譯與寫作教師。請使用繁體中文分析，並依照要求的 modes 只輸出對應欄位；未選擇的欄位必須設為 null。不可把華麗但不自然的句子當成高分，也不可為了追求簡潔而遺漏原文重要資訊。\\n" +
      "輸出必須是 JSON 物件，格式如下：{studentReview: null 或 {score:0到100整數, reference:忠實參考譯文, naturalVersion:修正後自然譯文, strengths:[優點], corrections:[{original:原句片段,suggestion:建議修改,reason:原因}], explanation:整體評語, grammarPoints:[文法重點]}, idealTranslation: null 或 {translation:最精簡、道地、忠實且能拿滿分的譯文, whyConcise:說明為何此寫法精煉自然且資訊完整, keyPhrases:[值得學習的關鍵表達]}, highScoreWriting: null 或 {translation:較有層次、適合高中學測高分表達的譯文, explanation:整體寫法特色, vocabulary:[{item:可替換的高分單字或片語,meaning:中文意思,usage:此處使用理由與搭配／語氣差異}], sentencePatterns:[{pattern:句型,meaning:功能或語意,example:可套用的例句}], notes:使用時應注意的地方}}。陣列沒有內容時回傳空陣列，不可省略欄位。\\n" +
      "studentReview：只有 modes 包含 revise 時才評閱學生作答。公平評分語意、文法、用字與自然度；同義且正確的譯文應給高分，不可只因與參考答案不同就扣分。未選 revise 時 studentReview 必須是 null。\\n" +
      "idealTranslation：提供最簡潔、自然、忠實、文法正確且完整涵蓋原意的滿分版本；以清楚精準的常用字為優先，避免不必要的艱深字。\\n" +
      "highScoreWriting：提供較有層次的高分學測表達。請認真拆解，不可只給一個華麗版本；vocabulary 至少提供 4 至 6 個在本句語境中可用的高品質替換字或片語，說明中文意思、搭配方式、語氣／正式程度，以及為何適合此處。若某個詞有多種替換選項，請分別列出並指出細微差異；所有替換都必須自然、精確，不能為了艱深而犧牲道地程度。sentencePatterns 提供 2 至 4 個值得學習且可遷移使用的句型，並給自然例句。\\n" +
      "若中翻英，著重能用於高中英文作文的表達；若英翻中，譯文仍須自然，並分析原英文值得學習的用字與句型，不要硬把中文譯文改成英文作文。";
    parts.push({ text: "翻譯方向：" + direction + "\\n題目：" + question + "\\n學生作答：" + (answer || "（未作答；請勿進行學生作答批改）") + "\\n指定模式：" + modes.join(", ") + "\\n請只產生已選擇的分析，未選擇的欄位設為 null。" });
    maxOutputTokens = 4096;
  } else if (action === "daily-phrases") {
    const level = String(body.level || "高中程度").slice(0, 80);
    const mode = body.mode === "curated" ? "curated" : "family";
    if (mode === "family") {
      systemInstruction =
        "你是嚴謹的高中英語片語教師。請製作一組同詞族辨析教學，提供 4 至 6 個結構高度相似、共用同一核心動詞或詞根的中高階片語，優先選擇英文雜誌、新聞評論與正式文章常見的 phrasal verbs（例如 bring in / bring about / bring out 這類同核心詞、不同 particle 的組合）。片語應達高中中高階程度，排除國中以下、過度基礎的 give up、look at、get up 等入門片語。每個片語都必須真實自然、語意清楚，並說明 particle 如何改變整體意思、常見受詞／搭配、使用語境與易混考點。不要為了湊數混入不同核心詞的片語。輸出繁體中文 JSON：{mode:family,coreWord:共用核心詞,group:本組名稱,items:[{phrase:英文片語,meaning:繁體中文意思,example:自然英文例句<br>繁體中文翻譯,coreWord:此片語共用的核心詞,group:詞族名稱,similarTo:本組中最容易混淆的片語,difference:與 similarTo 的明確差異及 particle 語意說明,collocations:[常見受詞或搭配],examPoint:常見考點、介系詞／副詞辨析或語境提醒,context:常見文章語境}]}。各欄位皆須存在；無適合比較對象時 similarTo、difference 輸出空字串。";
      parts.push({ text: "請產生今日同詞族片語辨析組。程度：" + level + "。全組必須共用同一核心詞，並且每個片語的差異值得比較。" });
    } else {
      systemInstruction =
        "你是嚴謹的高中英語片語教師。請提供 6 至 8 個精選中高階英文片語，優先選擇英文雜誌、新聞、評論、科普文章與正式閱讀中常見且有辨識度的表達。排除國中以下及過度基礎的片語（如 get up、look at、go to school 等）。片語需兼顧 phrasal verbs、固定搭配與慣用語，避免冷僻或不自然表達。每個片語都要提供精確繁體中文解釋、自然英文例句及中文翻譯、常見考點／容易誤用之處，以及典型語境和重要搭配。輸出繁體中文 JSON：{mode:curated,coreWord:,group:精選片語,items:[{phrase:英文片語,meaning:繁體中文意思,example:自然英文例句<br>繁體中文翻譯,coreWord:主要詞或空字串,group:片語類型或空字串,similarTo:容易混淆的片語或空字串,difference:差異或空字串,collocations:[常見搭配],examPoint:常見考點或易誤用之處,context:常見文章語境}]}。欄位皆須存在，沒有可靠比較對象時相關欄位輸出空字串。";
      parts.push({ text: "請產生今日精選片語清單。程度：" + level + "。共 6 至 8 個，選字精準且避免基礎片語。" });
    }
    maxOutputTokens = 2600;
  } else if (action === "daily-root") {
    const level = String(body.level || "高中程度").slice(0, 80);
    systemInstruction =
      "你是重視語源正確性的英語字根教學教師。請挑選一個適合高中中高階學習、常見於學術文章或英文雜誌的詞根、字首或字尾，並提供 4 至 7 個真正包含該詞素、且至少中高階或具有明確形態學學習價值的英文單字。排除國中常見基礎詞彙及日常入門字；例如一般學生早已熟悉的簡單動詞、顏色、家庭、食物、校園物品等，不應只為湊數而收錄。不要把只有拼字相似、實際詞源無關的字硬湊在一起；若有歷史音變或字形變體，請明確說明。若可靠且有價值的衍生字不足 4 個，寧可少給，不可混入基礎字。輸出繁體中文 JSON：{root:詞素本身,rootMeaning:核心意思,origin:來源語言或字源說明,explanation:如何從核心意思理解衍生字,words:[{en:英文單字原形,pos:詞性,zh:繁體中文意思,example:英文例句<br>繁體中文翻譯,note:此字如何承接該詞素的意思}]}。欄位皆須存在，沒有可靠資料時不可猜測。";
    parts.push({ text: "請產生今日中高階字根教學。程度：" + level + "。優先選擇對閱讀文章、理解學術字彙有幫助的詞素，嚴格排除過於基礎的衍生字。" });
    maxOutputTokens = 2600;
  } else if (action === "translation-discussion") {
    const question = String(body.question || "").slice(0, 1200);
    const direction = body.direction === "en-zh" ? "en-zh" : "zh-en";
    const answer = String(body.answer || "").slice(0, 2000);
    const analysis = body.analysis && typeof body.analysis === "object" ? body.analysis : {};
    const rawMessages = Array.isArray(body.messages) ? body.messages : [];
    const messages = rawMessages.slice(-14).map((message) => ({
      role: message?.role === "assistant" ? "assistant" : "user",
      content: String(message?.content || "").slice(0, 1800)
    })).filter((message) => message.content);
    if (!question) throw new Error("目前題目不可空白。");
    if (!messages.length || messages[messages.length - 1].role !== "user") throw new Error("請先輸入想討論的問題。");
    const context = {
      direction,
      originalQuestion: question,
      studentAttempt: answer,
      conciseFullCreditVersion: analysis.idealTranslation?.translation || "",
      highScoreWritingVersion: analysis.highScoreWriting?.translation || "",
      highScoreVocabulary: analysis.highScoreWriting?.vocabulary || [],
      sentencePatterns: analysis.highScoreWriting?.sentencePatterns || [],
      previousAnalysis: analysis,
      discussion: messages
    };
    systemInstruction =
      "你是耐心、精確的高中英語翻譯與寫作討論教師。請以繁體中文持續回答學生的追問，使用提供的題目、原文、學生作答、最簡潔版本、高分寫作版本、詞彙句型分析及既有對話作為完整上下文。學生可能要求替換某個字、改寫句型、比較語氣、解釋文法或提供多種自然版本；請直接針對指定片段給出具體答案，必要時提供 2 至 4 種替換並比較細微差異。所有英文表達必須道地、文法正確且符合原意，不可只為了艱深而推薦不自然的用字。若原文是英翻中，請注意不要把翻譯討論誤當成中翻英作文。若上下文沒有提供某個版本，請坦白說明並根據原文分析，不可假裝它存在。輸出 JSON：{reply:完整繁體中文回覆}。";
    parts.push({ text: "以下是目前題目及先前討論的完整 context，請回答最後一則 user 訊息：\\n" + JSON.stringify(context) });
    maxOutputTokens = 1800;
  } else {
    throw new Error("不支援的 AI 功能。");
  }

  return {
    systemInstruction: { parts: [{ text: systemInstruction }] },
    contents: [{ role: "user", parts }],
    generationConfig: {
      temperature: action === "translation-grade" || action === "daily-root" ? 0.2 : 0.35,
      maxOutputTokens,
      responseMimeType: "application/json"
    }
  };
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "只接受 POST 請求。" });
  }

  const expectedCode = process.env.AI_ACCESS_CODE;
  const apiKey = process.env.GEMINI_API_KEY;
  if (!expectedCode) return res.status(503).json({ error: "伺服器尚未設定 AI_ACCESS_CODE。" });
  if (!apiKey) return res.status(503).json({ error: "伺服器尚未設定 GEMINI_API_KEY。" });

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { body = null; }
  }
  if (!body || typeof body !== "object") return res.status(400).json({ error: "請求格式錯誤。" });
  if (!safeEqual(body.accessCode, expectedCode)) return res.status(401).json({ error: "AI 使用代碼不正確。" });

  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown").split(",")[0].trim();
  if (isRateLimited(ip)) return res.status(429).json({ error: "請求次數過多，請稍後再試。" });

  try {
    const requestBody = buildRequest(String(body.action || ""), body);
    const response = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(MODEL) + ":generateContent",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(25000)
      }
    );

    const providerData = await response.json().catch(() => ({}));
    if (!response.ok) {
      const providerMessage = providerData?.error?.message || "Gemini API 回應失敗。";
      const message = response.status === 429
        ? "Gemini 使用量已達限制，請稍後再試。"
        : response.status === 400
          ? "Gemini 無法處理這次輸入，請檢查圖片或文字後重試。"
          : "Gemini API 暫時無法使用：" + String(providerMessage).slice(0, 180);
      return res.status(502).json({ error: message });
    }

    const outputText = (providerData?.candidates?.[0]?.content?.parts || [])
      .map((part) => part.text || "")
      .join("\n");
    if (!outputText) return res.status(502).json({ error: "AI 沒有產生可讀取的結果，請重試。" });

    const result = parseModelJson(outputText);
    return res.status(200).json({
      result,
      model: MODEL,
      usage: providerData.usageMetadata || null
    });
  } catch (error) {
    const message = error?.message || "伺服器發生未知錯誤。";
    const status = message.includes("請") || message.includes("不支援") ? 400 : 500;
    return res.status(status).json({ error: message.slice(0, 240) });
  }
};

module.exports.config = {
  api: { bodyParser: { sizeLimit: "4mb" } }
};
