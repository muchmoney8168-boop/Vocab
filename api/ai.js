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
    '輸出格式必須為 JSON 物件 {"cards":[{"en":"單字原形或完整片語","cardType":"word 或 phrase","pos":"詞性","phonetic":"IPA 音標","zh":"繁體中文主要意思","ex":"英文例句<br>繁體中文翻譯","root":"可靠的字根或字源；不確定時明確寫「無可靠字源資料」","mem":"準確、自然且有助記憶的聯想","synonyms":["近義詞"],"antonyms":["反義詞"],"collocations":["常見搭配詞"]}]}。' +
    "每個欄位都必須存在；沒有可靠資料的陣列請輸出空陣列。例句要自然、符合該詞性與常見用法，中文使用繁體中文。不可捏造字源或音標。";

  if (action === "vocabulary") {
    const words = String(body.words || "").trim();
    if (!words || words.length > 1200) throw new Error("請輸入單字；單次輸入最多 1,200 個字元。");
    const count = words.split(/[\s,，、;；]+/).filter(Boolean).length;
    if (count > 25) throw new Error("一次最多產生 25 個單字，請分批處理。");
    const instruction = String(body.instruction || "").slice(0, 1200);
    systemInstruction =
      "你是嚴謹的英語詞彙教學助理。請只處理使用者明確提供的英文單字，依標準字典用法製作學習卡。若輸入有拼字錯誤，請在對應卡片的 zh 欄位先簡短指出可能的拼字修正，不要默默改掉原字。避免虛構字源、音標或搭配詞。" +
      cardSchemaText;
    parts.push({ text: "請為以下單字製作詞彙卡：\n" + words + "\n學習偏好：" + instruction });
  } else if (action === "extract") {
    const image = body.image || {};
    if (!image.data || typeof image.data !== "string") throw new Error("請先選擇課本或文章圖片。");
    if (image.data.length > 3400000) throw new Error("圖片仍太大，請裁切成較小範圍後再上傳。");
    const mimeType = ["image/jpeg", "image/png", "image/webp"].includes(image.mimeType) ? image.mimeType : "image/jpeg";
    const instruction = String(body.instruction || "").slice(0, 1200);
    systemInstruction =
      "你是英語教材詞彙整理助理。請閱讀圖片中的英文，只擷取清楚可辨識、適合製作學習卡的英文單字或片語。忽略人名、頁碼、無意義符號及無法辨識的字，不可猜測模糊文字。依使用者的篩選條件選字，最多 25 個；同一單字只保留一次。若圖片中沒有可用單字，回傳空 cards 陣列。" +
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
    if (!question || !answer.trim()) throw new Error("題目或作答不可空白。");
    if (!modes.length) throw new Error("請至少選擇一種翻譯分析模式。");
    systemInstruction =
      "你是嚴謹、精確的高中英語翻譯與寫作教師。請使用繁體中文分析，並依照要求的 modes 只輸出對應欄位；未選擇的欄位必須設為 null。不可把華麗但不自然的句子當成高分，也不可為了追求簡潔而遺漏原文重要資訊。\n" +
      "輸出必須是 JSON 物件，格式如下：{studentReview: null 或 {score:0到100整數, reference:忠實參考譯文, naturalVersion:修正後自然譯文, strengths:[優點], corrections:[{original:原句片段,suggestion:建議修改,reason:原因}], explanation:整體評語, grammarPoints:[文法重點]}, idealTranslation: null 或 {translation:最精簡、道地、忠實且能拿滿分的譯文, whyConcise:說明為何此寫法精煉自然且資訊完整, keyPhrases:[值得學習的關鍵表達]}, highScoreWriting: null 或 {translation:較有層次、適合高中學測高分表達的譯文, explanation:整體寫法特色, vocabulary:[{item:用字或片語,meaning:中文意思,usage:此處使用理由}], sentencePatterns:[{pattern:句型,meaning:功能或語意,example:可套用的例句}], notes:使用時應注意的地方}}。陣列沒有內容時回傳空陣列，不可省略欄位。\n" +
      "studentReview：公平評分語意、文法、用字與自然度；同義且正確的譯文應給高分，不可只因與你的參考答案不同就扣分。\n" +
      "idealTranslation：提供最簡潔、自然、忠實、文法正確且完整涵蓋原意的滿分版本；避免不必要的艱深字。\n" +
      "highScoreWriting：提供較有層次的高分學測表達，解釋值得借用的高品質字詞、搭配詞與句型。若中翻英，著重能用於高中英文作文的表達；若英翻中，譯文仍須自然，並分析原英文值得學習的用字與句型，不要硬把中文譯文改成英文作文。";
    parts.push({ text: "翻譯方向：" + direction + "\n題目：" + question + "\n學生作答：" + answer + "\n指定模式：" + modes.join(", ") + "\n請只產生已選擇的分析，未選擇的欄位設為 null。" });
    maxOutputTokens = 2800;
  } else if (action === "daily-phrases") {
    const level = String(body.level || "高中程度").slice(0, 80);
    systemInstruction =
      "你是嚴謹的高中英語片語教師。請每天提供 5 至 6 個值得學習的英文片語，優先挑選外型相似、容易看錯或混淆的片語，最好形成 2 至 3 組比較；若找不到自然且可靠的相似組合，就改提供實用且常見的高中／學測片語。每個片語必須是真實、自然的英文用法，不可為湊數而捏造。使用繁體中文解釋差異。輸出 JSON：{items:[{phrase:英文片語,meaning:繁體中文意思,example:自然英文例句及中文翻譯以 <br> 分隔,similarTo:外型或用法相似的另一個片語或空字串,difference:兩者差異與辨析重點,group:比較組別名稱或空字串}]}。所有欄位皆須存在；無比較對象時 similarTo、difference、group 輸出空字串。";
    parts.push({ text: "請產生今日片語組合。程度：" + level + "。優先外型相近、可比較辨析的片語，總數 5 至 6 個。" });
    maxOutputTokens = 1800;
  } else if (action === "daily-root") {
    const level = String(body.level || "高中程度").slice(0, 80);
    systemInstruction =
      "你是重視語源正確性的英語字根教學教師。請挑選一個適合高中生的常見英文詞根、字首或字尾，並提供 5 至 7 個真正包含該詞素、且語源關係可靠的英文單字。不要把只有拼字相似、實際詞源無關的字硬湊在一起；若有歷史音變或字形變體，請明確說明。輸出繁體中文 JSON：{root:詞素本身,rootMeaning:核心意思,origin:來源語言或字源說明,explanation:如何從核心意思理解衍生字,words:[{en:英文單字原形,pos:詞性,zh:繁體中文意思,example:英文例句<br>繁體中文翻譯,note:此字如何承接該詞素的意思}]}。欄位皆須存在，沒有可靠資料時不可猜測。";
    parts.push({ text: "請產生今日字根教學。程度：" + level + "。挑選一個能連結多個常見單字、且詞源關係可靠的詞素。" });
    maxOutputTokens = 2200;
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
