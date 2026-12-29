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
    '輸出格式必須為 JSON 物件 {"cards":[{"en":"單字原形或完整片語","cardType":"word 或 phrase","pos":"詞性","phonetic":"IPA 音標","zh":"繁體中文主要意思","ex":"英文例句<br>繁體中文翻譯","root":"中高階且有可靠形態／語源價值時，提供細緻拆解；基礎常見詞彙輸出空字串","mem":"單字卡：有助記的可靠字根聯想，否則必須是諧音記憶；片語卡：只根據自身字面組成推導的簡潔解釋，不用諧音","synonyms":["近義詞"],"antonyms":["反義詞"],"collocations":["常見搭配詞"]}]}。' +
    "所有欄位必須存在。ex 必須有內容：若來源是圖片，且圖片中有清楚、可確定與該單字／片語直接對應的英文原文例句，優先保留原句原貌（只可修正明顯 OCR 標點、空格錯誤），並附上準確繁體中文翻譯；若圖片沒有掃描到例句、例句不完整或無法確定對應關係，就自行撰寫原創、自然、文法正確且能凸顯該詞核心意思及常見搭配的英文例句，再附繁體中文翻譯。非圖片輸入一律自行生成例句。不可為了使用圖片文字而把其他單字的例句錯配過來。\n" +
    "root 拆解規則：每個單字都必須先檢查是否有能解釋詞義的可靠詞素拆解；只要存在有意義的字首、詞根或詞基，即使只拆得出一個部分，也必須列入 root，不能只因單字看起來基礎或拆解較麻煩就跳過。只有確實沒有任何可靠、能解釋詞義的拆解時，root 才留空。，清楚分出 prefix（字首）、root/base（核心詞根／詞基）、derivational suffix（派生字尾）；逐一解釋各部分的來源語言、原始核心義與在此字中的功能，並說明組合後如何形成整體詞義。若某部分只有語法功能、沒有可用來推論意思的語意，就直接標明其功能，不要把它偽裝成有意義的字根。區分真正的詞素與偶然的字母相似；不可把整個熟悉單字任意切成假字根，也不可編造詞源。遇到不確定的歷史來源，明確標示「詞源不確定」或只做可確認的現代構詞分析。基礎詞彙 root 留空。\n" +
    "mem 記憶法規則依卡片類型嚴格區分：單字卡記憶法必須遵守不可顛倒的順序：字根／詞素拆解永遠是第一順位，諧音是最後手段。只要 root 欄有任何可靠且能解釋詞義的拆解，mem 就必須沿用同一拆解設計記憶畫面，說明詞素原義如何組合成現代詞義；即使只有一個清楚有意義的字首或詞根，也必須優先採用字根聯想。不可因為諧音比較好編、拆解比較麻煩或不夠多層就放棄字根法。只有在確實找不到任何可靠、能解釋詞義的詞素拆解時，才可以使用諧音記憶：以英文發音或近音連結中文詞義，設計具體好想像的畫面，並標示為諧音助記而非正式詞源。輸出前逐張核對：root 非空→mem 必須是字根聯想；root 為空→mem 才使用諧音。片語卡完全不使用諧音，root 留空；只從該片語自身每個詞的字面意思、介系詞／副詞的空間或方向意象，推導整個片語的意思，寫成適中長度的一至兩句說明（約 25 至 55 個中文字）。片語解釋只能談這張卡自己的片語，不得拿其他片語作比較、舉例或混入其他片語的意思；遇到慣用義不可硬湊錯誤字面解釋，應簡述字面意象如何引申。";

  if (action === "vocabulary") {
    const words = String(body.words || "").trim();
    if (!words || words.length > 1200) throw new Error("請輸入單字；單次輸入最多 1,200 個字元。");
    const count = words.split(/[\s,，、;；]+/).filter(Boolean).length;
    if (count > 25) throw new Error("一次最多產生 25 個單字，請分批處理。");
    const instruction = String(body.instruction || "").slice(0, 1200);
    systemInstruction =
      "你是嚴謹的英語詞彙教學助理。請只處理使用者明確提供的英文單字，依標準字典用法製作學習卡。若輸入有拼字錯誤，請在對應卡片的 zh 欄位先簡短指出可能的拼字修正，不要默默改掉原字。每個單字都必須自行撰寫符合該詞核心詞義、詞性和自然搭配的原創英文例句，並附繁體中文翻譯。避免虛構字源、音標或搭配詞。每個單字都必須先檢查是否有能解釋詞義的可靠詞素拆解；只要存在有意義的字首、詞根或詞基，即使只拆得出一個部分，也要列入 root 並優先用它設計記憶聯想，不得因為拆解不夠多層或諧音比較好編就跳過。只有確實沒有任何可靠、能解釋詞義的拆解時，root 才留空，mem 才改用貼合英文讀音的諧音記憶。逐張核對 root 與 mem：root 非空就必須用該拆解作記憶法；root 為空才可用諧音。若輸入為片語，root 留空、mem 改為只分析該片語自身字面組成與語意引申的一至兩句解釋（約 25 至 55 個中文字），完全不使用諧音，也不可提及其他片語。" +
      cardSchemaText;
    parts.push({ text: "請為以下單字製作詞彙卡：\n" + words + "\n學習偏好：" + instruction });
  } else if (action === "extract") {
    const image = body.image || {};
    if (!image.data || typeof image.data !== "string") throw new Error("請先選擇課本或文章圖片。");
    if (image.data.length > 3400000) throw new Error("圖片仍太大，請裁切成較小範圍後再上傳。");
    const mimeType = ["image/jpeg", "image/png", "image/webp"].includes(image.mimeType) ? image.mimeType : "image/jpeg";
    const instruction = String(body.instruction || "").slice(0, 1200);
    systemInstruction =
      "你是英語教材詞彙整理助理。請閱讀圖片中的英文，只擷取清楚可辨識、適合製作學習卡的英文單字或片語。忽略人名、頁碼、無意義符號及無法辨識的字，不可猜測模糊文字。例句處理非常重要：先辨認圖片中是否存在清楚、完整且明確對應該詞彙的英文例句；有的話，將它原樣放入該卡片 ex（僅修正明顯 OCR 標點／空格錯誤），並附繁體中文翻譯。沒有例句、句子不完整，或無法確認是該詞的例句時，必須自行生成一個自然、文法正確、凸顯詞義與搭配的原創英文例句，並附繁體中文翻譯。絕不可把課文中不相關的句子當成例句。字根欄位只對中高階且有可靠形態／語源價值的詞彙提供細緻、多層次的拆解；說明字首、詞根／詞基、派生字尾各自的真實意義、語源和構詞邏輯，並說明整體詞義如何形成；基礎常見詞彙的 root 一律留空，不可硬拆。若擷取的是單字，必須先完整檢查是否有能解釋詞義的可靠詞素拆解；只要有意義的字首、詞根或詞基，就必須列入 root 並優先用它設計記憶聯想。只有確實找不到任何可靠拆解時，root 才留空，mem 才能使用貼合英文讀音的諧音。root 非空時禁止使用諧音；不要因為拆解較麻煩就跳過字根。若擷取的是片語，root 留空、mem 只分析該片語自身字面組成與語意引申，約 25 至 55 個中文字，不用諧音，也不可提及或比較其他片語。依使用者的篩選條件選字，最多 25 個；同一單字只保留一次。若圖片中沒有可用單字，回傳空 cards 陣列。" +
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
        "你是嚴謹的高中英語片語教師。請製作一組同詞族教學，提供 4 至 6 個共用同一核心動詞、且適合高中中高階閱讀的自然片語。優先選擇英文雜誌、新聞評論與正式文章常見的 phrasal verbs，排除國中以下及過度基礎的入門片語。\n" +
        "每個片語項目必須獨立解釋，只分析該片語本身，不得比較、提及或引用同組其他片語；不要提供 similarTo、difference、examPoint 或 context 等跨片語辨析欄位。meaning 用簡潔繁體中文說明實際詞義；literalExplanation 用適中篇幅（約 25 至 55 個中文字、一至兩句），拆解該片語自身的動詞與 particle 字面意象，再說明如何組合或引申成實際意思。例如 bring on 可從 bring「帶來」及 on「落到／加諸於某人身上」推導出「帶來某種結果或使某事發生」；但不可硬套不自然或錯誤的字面解釋。不可使用諧音或其他記憶法。每個項目的解釋絕不可混入其他片語。\n" +
        "輸出繁體中文 JSON：{mode:family,coreWord:共用核心詞,group:本組名稱,items:[{phrase:英文片語,meaning:繁體中文意思,literalExplanation:只分析本片語字面組成與語意引申的一至兩句解釋,example:自然英文例句<br>繁體中文翻譯,coreWord:本片語的核心動詞,group:詞族名稱,collocations:[只屬於本片語的常見受詞或搭配]}]}。所有欄位皆須存在；不可在任何單一項目中談到其他片語。";
      parts.push({ text: "請產生今日同詞族片語教學。程度：" + level + "。全組共用同一核心動詞，但每個片語的字面拆解與解釋必須完全獨立。" });
    } else {
      systemInstruction =
        "你是嚴謹的高中英語片語教師。請提供 6 至 8 個精選中高階英文片語，優先選擇英文雜誌、新聞、評論、科普文章與正式閱讀中常見且有辨識度的表達。片語需兼顧 phrasal verbs、固定搭配與慣用語，排除過度基礎或冷僻不自然的表達。\n" +
        "每個片語項目必須獨立解釋，只分析該片語本身，不得比較、提及或引用清單中的其他片語。meaning 用簡潔繁體中文說明實際詞義；literalExplanation 用適中篇幅（約 25 至 55 個中文字、一至兩句），拆解該片語自身各詞的字面意思，以及介系詞／副詞的空間、方向或狀態意象，再說明如何組合或引申成實際意思。例如 bring on 可從 bring「帶來」及 on「落到／加諸於某人身上」推導語意；遇到慣用義不可硬湊錯誤字面解釋。不可使用諧音或其他記憶法。每個項目的解釋絕不可混入其他片語。\n" +
        "輸出繁體中文 JSON：{mode:curated,coreWord:,group:精選片語,items:[{phrase:英文片語,meaning:繁體中文意思,literalExplanation:只分析本片語字面組成與語意引申的一至兩句解釋,example:自然英文例句<br>繁體中文翻譯,coreWord:核心詞或空字串,group:片語類型或空字串,collocations:[只屬於本片語的常見搭配]}]}。所有欄位皆須存在；不可在任何單一項目中談到其他片語。";
      parts.push({ text: "請產生今日精選片語清單。程度：" + level + "。共 6 至 8 個，每張卡只解釋自己的字面組成與語意，不可互相比較。" });
    }
    maxOutputTokens = 2600;
  } else if (action === "daily-root") {
    const level = String(body.level || "高中程度").slice(0, 80);
    systemInstruction =
      "你是重視語源正確性、擅長把複雜詞拆到可理解層次的英語構詞教師。請挑選一個適合高中中高階學習的真實詞根、字首或字尾，提供 4 至 7 個真正含有該詞素、且達中高階或具有明確形態學學習價值的單字。排除國中常見基礎詞彙；不得只憑拼字相似湊字。若存在歷史音變、字形變體或經由中間語言轉變，請說明。每個單字都要有完整而細緻的構詞分析：盡可能標出所有有意義的 prefix、root/base、derivational suffix，逐一解釋其來源語言、原始義、現代功能，以及詞素如何組合並演變成整體詞義；語法性字尾只說明其詞性功能，不可假稱它提供了詞義。注意區分現代可辨識構詞與歷史語源；無法可靠拆解的部分直接註明，不可杜撰。每個單字都必須提供自然英文例句及繁體中文翻譯。字根／詞素拆解是第一順位，諧音是最後手段：若此字有任何可靠且能解釋詞義的詞根／詞素，必須從其原義與語意演變推導具體聯想，說明如何連到現代詞義；只有確實沒有可用拆解時，才可使用貼合英文讀音的諧音記憶，設計具體易記的畫面，並標示為諧音助記而非正式詞源。不可因為拆解較麻煩或諧音較容易生成就略過字根。輸出前逐字核對：note 中能指出有意義詞素的單字，其 memory 必須使用該詞素聯想；只有 note 無可靠拆解時，memory 才能用諧音。不可只寫拆字公式。輸出繁體中文 JSON：{root:詞素本身,rootMeaning:核心意思,origin:來源語言或字源說明,explanation:詞根整體教學與語意發展,words:[{en:英文單字原形,pos:詞性,zh:繁體中文意思,example:英文例句<br>繁體中文翻譯,note:細緻構詞拆解（各詞素義、來源、功能及組合推理）,memory:有助記的可靠詞根聯想，否則必須清楚標示為諧音助記}]}。各欄位皆須存在；不得猜測字源或使用空泛的拆解。" ;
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
