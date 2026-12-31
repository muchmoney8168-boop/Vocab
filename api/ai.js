"use strict";

const MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";
const WINDOW_MS = 10 * 60 * 1000;
const MAX_REQUESTS_PER_WINDOW = 20;
const recentRequests = new Map();

function getSeenTermsInstruction(value) {
  const terms = Array.isArray(value) ? value.map((item) => String(item || "").trim().toLowerCase()).filter(Boolean).slice(0, 20000) : [];
  if (!terms.length) return "";
  return "\\n\\n以下詞彙／片語已在先前每日內容出現，這次嚴禁再次列出或只做大小寫、詞形變化後重複：" + terms.join(", ") + "。請優先挑選尚未出現的新項目。";
}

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
    '輸出格式必須為 JSON 物件 {"cards":[{"en":"單字原形或完整片語","cardType":"word 或 phrase","pos":"詞性","phonetic":"IPA 音標","zh":"繁體中文主要意思","ex":"英文例句<br>繁體中文翻譯","root":"有助理解詞義的可靠詞素拆解；無可靠拆解時留空","mem":"單字卡：能由有意義詞素推導時用字根聯想，否則用諧音情境；片語卡：不用諧音；必須拆解片語中真正有語意貢獻的部分，再組合推導整體意思","synonyms":["近義詞"],"antonyms":["反義詞"],"collocations":["常見搭配詞"]}]}。' +
    "所有欄位必須存在。ex 必須有內容：若來源是圖片，且圖片中有清楚、可確定與該單字／片語直接對應的英文原文例句，優先保留原句原貌（只可修正明顯 OCR 標點、空格錯誤），並附上準確繁體中文翻譯；若圖片沒有掃描到例句、例句不完整或無法確定對應關係，就自行撰寫原創、自然、文法正確且能凸顯該詞核心意思及常見搭配的英文例句，再附繁體中文翻譯。非圖片輸入一律自行生成例句。不可為了使用圖片文字而把其他單字的例句錯配過來。\\n" +
    "root 拆解規則：只拆解真實、可靠且對理解這個單字有價值的詞素，區分 prefix（字首）、root/base（核心詞根／詞基）、derivational suffix（派生字尾）；逐一說明可確認的來源、原始核心義與在此字中的功能，並說明有意義的部分如何共同形成現代詞義。不可只因字母相似就硬拆，也不可編造詞源。像 -ive、-ous、-al、-ful 等若在此字中主要只有詞性或語法功能，必須明確說它沒有可直接推導詞義的獨立語意；可以在構詞分析中交代功能，但不能把它冒充成有意義的字根。若歷史來源不確定，標示「詞源不確定」或只做可確認的現代構詞分析。沒有可靠且有助理解詞義的拆解時，root 留空；基礎常見詞彙也不必為了填欄位而硬拆。\\n" +
    "mem 單字記憶法：先問這份可靠拆解是否真的能幫助推論出這個單字的現代意思。若能，就以有意義的字首／詞根／詞基為核心，做出具體、好想像的畫面或小情境，並說清楚詞素原義如何自然連到現代詞義；不能只寫「某字根＝某意思 + -ive 是形容詞字尾，所以……」這種拆字公式，也不能只把 root 換句話說。只有在拆解雖然存在、但無法合理推導目標詞義，或根本沒有可靠拆解時，才改用諧音：依英文實際發音找自然的中文近音，編成具體、有畫面的情境，讓情境連到中文詞義，並清楚標示為諧音助記、不是正式詞源。注意：root 欄不為空，不代表記憶法必須硬用字根；判斷標準是字根能否真正幫助理解與記住該詞。每張卡都要獨立判斷，禁止為了統一格式而硬湊。\\n" +
    "mem 片語卡：完全不用諧音，也不必刻意拆字根或分析介系詞。像平常教英文一樣，用自然、好懂的方式說明這個片語實際表示什麼、語氣或使用情境；必要時可以補充字面意象，但不要硬湊。長度適中，約 20 至 40 個中文字，一至兩句即可。每張片語卡只解釋自己的片語，不得把其他片語的詞義、例句或說明混進來，也不要拿其他片語比較。";

  if (action === "vocabulary") {
    const words = String(body.words || "").trim();
    if (!words || words.length > 1200) throw new Error("請輸入單字；單次輸入最多 1,200 個字元。");
    const count = words.split(/[\s,，、;；]+/).filter(Boolean).length;
    if (count > 25) throw new Error("一次最多產生 25 個單字，請分批處理。");
    const instruction = String(body.instruction || "").slice(0, 1200);
    systemInstruction =
      "你是嚴謹的英語詞彙教學助理。請只處理使用者明確提供的英文單字，依標準字典用法製作學習卡。若輸入有拼字錯誤，請在對應卡片的 zh 欄位先簡短指出可能的拼字修正，不要默默改掉原字。每個單字都必須自行撰寫符合該詞核心詞義、詞性和自然搭配的原創英文例句，並附繁體中文翻譯。避免虛構字源、音標或搭配詞。root 只記錄真實、可靠且有助理解詞義的詞素拆解；詞性字尾若沒有獨立語意，只說明語法功能，不可當成能提示詞義的成分。mem 單字記憶法必須逐字獨立判斷：只有在可靠詞素的原義確實能讓人合理推論這個單字的現代意思時，才使用字根記憶法；必須設計具體、好想像的畫面或情境，並清楚講出「詞素原義 → 情境 → 現代詞義」的連結。不能只列出詞根與字尾，也不能只寫「某字根 + -ive／-ous 等詞性字尾」的拆字公式；若字尾只有詞性或語法功能，它不能被當成推導詞義的理由。若只能描述構詞形式、無法由有意義的詞素真正推導現代詞義，即使 root 欄有構詞資訊，也必須改用符合英文實際發音的中文諧音，搭配具體想像情境，並明確標示「諧音助記」，不可假裝是詞源。每張單字卡都要獨立判斷，不得為了統一格式硬套字根。若輸入為片語，root 留空、mem 不使用諧音；必須使用「拆解 → 組合 → 整體意思」方式：只拆解片語中確實有語意貢獻的核心動詞／名詞、介系詞、副詞或固定搭配等部分，先說明各部分在此片語中的基本意思，再說明它們如何組合成片語的實際意思；若是引申義或慣用義，交代合理的語意延伸，不可逐字硬翻或為拆解而拆解。篇幅適中，約 20 至 40 個中文字、一至兩句。每張片語卡只解釋自己的片語，不得混入、比較或介紹其他片語的詞義、例句或說明。" +
      cardSchemaText;
    parts.push({ text: "請為以下單字製作詞彙卡：\n" + words + "\n學習偏好：" + instruction });
  } else if (action === "extract") {
    const image = body.image || {};
    if (!image.data || typeof image.data !== "string") throw new Error("請先選擇課本或文章圖片。");
    if (image.data.length > 3400000) throw new Error("圖片仍太大，請裁切成較小範圍後再上傳。");
    const mimeType = ["image/jpeg", "image/png", "image/webp"].includes(image.mimeType) ? image.mimeType : "image/jpeg";
    const instruction = String(body.instruction || "").slice(0, 1200);
    systemInstruction =
      "你是英語教材詞彙整理助理。請閱讀圖片中的英文，只擷取清楚可辨識、適合製作學習卡的英文單字或片語。忽略人名、頁碼、無意義符號及無法辨識的字，不可猜測模糊文字。例句處理非常重要：先辨認圖片中是否存在清楚、完整且明確對應該詞彙的英文例句；有的話，將它原樣放入該卡片 ex（僅修正明顯 OCR 標點／空格錯誤），並附繁體中文翻譯。沒有例句、句子不完整，或無法確認是該詞的例句時，必須自行生成一個自然、文法正確、凸顯詞義與搭配的原創英文例句，並附繁體中文翻譯。絕不可把課文中不相關的句子當成例句。root 只提供真實、可靠且能幫助理解詞義的詞素拆解；字尾若只負責詞性或語法功能，須說清楚它沒有獨立詞義，不可硬說它能推導單字意思。mem 單字規則：若拆解能真正推導現代詞義，就以詞素原義設計具體畫面並說明連結；不可只寫「字根 + 形容詞字尾」公式。只有在可靠詞素的原義確實能讓人合理推論單字的現代意思時，才使用字根記憶法；必須設計具體、好想像的畫面或情境，並清楚講出「詞素原義 → 情境 → 現代詞義」的連結。不能只列出詞根與字尾，也不能只寫「某字根 + -ive／-ous 等詞性字尾」的拆字公式；若字尾只有詞性或語法功能，它不能被當成推導詞義的理由。若只能描述構詞形式、無法由有意義的詞素真正推導現代詞義，即使 root 欄有構詞資訊，也必須改用符合英文實際發音的中文諧音，搭配具體想像情境，並明確標示「諧音助記」，不可假裝是詞源。每張單字卡都要獨立判斷，不得為了統一格式硬套字根。若擷取的是片語，root 留空、mem 完全不用諧音；必須使用「拆解 → 組合 → 整體意思」方式：只拆解片語中確實有語意貢獻的核心動詞／名詞、介系詞、副詞或固定搭配等部分，先說明各部分在此片語中的基本意思，再說明它們如何組合成片語的實際意思；若是引申義或慣用義，交代合理的語意延伸，不可逐字硬翻或為拆解而拆解。篇幅適中，約 20 至 40 個中文字、一至兩句。每張片語卡只解釋自己的片語，不得混入、比較或介紹其他片語的詞義、例句或說明。依使用者的篩選條件選字，最多 25 個；同一單字只保留一次。若圖片中沒有可用單字，回傳空 cards 陣列。" +
      cardSchemaText;
    parts.push({ text: "請從這張教材圖片擷取詞彙並製作卡片。篩選條件：" + instruction });
    parts.push({ inlineData: { mimeType, data: image.data } });
  } else if (action === "translation-question") {
    const direction = body.direction === "en-zh" ? "en-zh" : "zh-en";
    const level = String(body.level || "高中程度").slice(0, 80);
    systemInstruction =
      "你是熟悉臺灣高中學測的英語翻譯教師。請產生一題單句翻譯，篇幅與學測正式考題中的單題相近，不要再出只有幾個字的短句。zh-en 題目使用繁體中文，約 45 至 65 個中文字，內容應是一個資訊完整、自然流暢且包含適當細節的複合句或較長單句；en-zh 題目使用英文，約 30 至 40 個英文單字，難度與上述中文題相當。句子應有足夠上下文與細節，但仍維持單題翻譯的長度，不要拆成多句或寫成短篇文章。題材取自高中生熟悉的生活、學習、科技、環境、文化或社會議題，考查常見但值得學習的字彙、搭配詞與句型；避免冷僻知識、過度艱深文法、語意含糊或不自然的句子。輸出 JSON：{question:字串, direction:字串, hint:字串, focus:字串}。不要附上答案。";
    parts.push({ text: "請產生一題每日學測程度翻譯練習。方向：" + direction + "；程度：" + level + "。篇幅必須接近正式學測單題，句意完整且有教學價值。" });
    maxOutputTokens = 512;
  } else if (action === "translation-grade") {
    const question = String(body.question || "").slice(0, 1200);
    const answer = String(body.answer || "").slice(0, 2000);
    const direction = body.direction === "en-zh" ? "en-zh" : "zh-en";
    const allowedModes = new Set(["revise", "model"]);
    const modes = Array.isArray(body.modes)
      ? [...new Set(body.modes.filter((mode) => allowedModes.has(mode)))]
      : ["revise"];
    if (!question) throw new Error("題目不可空白。");
    if (!modes.length) throw new Error("請至少選擇一種翻譯分析模式。");
    if (modes.includes("revise") && !answer.trim()) throw new Error("選擇翻譯批改模式時，請先輸入你的翻譯。");
    systemInstruction =
      "你是嚴謹、精確的高中英語翻譯教師。請使用繁體中文分析，並依照要求的 modes 只輸出對應欄位；未選擇的欄位必須設為 null。不可把華麗但不自然的句子當成高分，也不可為了追求簡潔而遺漏原文重要資訊。\\n" +
      "輸出必須是 JSON 物件，格式如下：{studentReview: null 或 {score:0到100整數, reference:忠實參考譯文, naturalVersion:修正後自然譯文, strengths:[優點], corrections:[{original:原句片段,suggestion:建議修改,reason:原因}], explanation:整體評語, grammarPoints:[文法重點]}, idealTranslation: null 或 {translation:最精簡、道地、忠實且能拿滿分的譯文, whyConcise:說明為何此寫法精煉自然且資訊完整, keyPhrases:[值得學習的關鍵表達]}}。陣列沒有內容時回傳空陣列，不可省略欄位。\\n" +
      "studentReview：只有 modes 包含 revise 時才評閱學生作答。公平評分語意、文法、用字與自然度；同義且正確的譯文應給高分，不可只因與參考答案不同就扣分。未選 revise 時 studentReview 必須是 null。\\n" +
      "idealTranslation：只有 modes 包含 model 時才提供。給出最簡潔、自然、忠實、文法正確且完整涵蓋原意的滿分版本；以清楚精準的常用字為優先，避免不必要的艱深字，並說明關鍵搭配與精煉之處。未選 model 時 idealTranslation 必須是 null。";
    parts.push({ text: "翻譯方向：" + direction + "\\n題目：" + question + "\\n學生作答：" + (answer || "（未作答；請勿進行學生作答批改）") + "\\n指定模式：" + modes.join(", ") + "\\n請只產生已選擇的分析，未選擇的欄位設為 null。" });
    maxOutputTokens = 4096;
  } else if (action === "daily-phrases") {
    const level = String(body.level || "高中程度").slice(0, 80);
    const mode = body.mode === "curated" ? "curated" : "family";
    const requestedCoreWord = String(body.coreWord || "").trim();
    const seenCoreWords = Array.isArray(body.seenCoreWords)
      ? body.seenCoreWords.map(value => String(value || "").trim().toLowerCase()).filter(Boolean).slice(0, 100)
      : [];
    if (mode === "family") {
      systemInstruction =
        "你是熟悉臺灣高中學測與英文雜誌用法的英語片語教師。請以指定的核心詞製作一組同詞族片語教學；若使用者有指定核心詞，必須使用該詞，不可自行換題，且 JSON 的 coreWord 欄位必須原樣回傳指定詞（例如指定 bring 就回傳 bring，不要加上其他說明）。若沒有指定，請自行挑選一個高產、常見、值得學習且尚未使用過的核心詞族。盡可能完整列出所有真實、自然、值得學習的相關片語，不設定固定數量；優先涵蓋英文雜誌、新聞評論與正式文章常見的用法，不可只挑少數代表例，也不可為了湊數列入不自然或幾乎不使用的組合。程度以高中學測為主，可延伸至雜誌常見字彙，排除國中入門片語。\n" +
        "最重要的是 explanation 的教學方式：請回到清楚、直觀的「拆解 → 組合 → 得到整體意思」方式。逐一說明該片語中核心動詞／名詞、介系詞、副詞或固定搭配各自帶出的基本意思，再解釋這些部分如何組合成整個片語的意思；若是引申義或慣用義，要說明合理的語意延伸，不可硬把每個小字翻成不正確的固定意思。explanation 約 20 至 40 個中文字，通常一至兩句，字數適中、講清楚就好。例：bring（帶來）＋ about（促成、導致）→ bring about（引起、造成）；這只是格式示意，請依每個片語實際語意重新分析。\n" +
        "同詞族模式下，每個 items[].coreWord 都必須與最外層 coreWord 完全相同。每個片語的 meaning、explanation、example、collocations、examPoint、context 都只能解釋該片語本身，不得混入同組其他片語的意思、例句或說明。不要在解釋中順便介紹別的片語，也不要硬做片語間比較；similarTo 與 difference 一律回傳空字串。每項都要有精確繁體中文意思、自然英文例句及中文翻譯、只屬於該片語的常見搭配、使用情境與必要的用法提醒。\n" +
        "輸出繁體中文 JSON，所有欄位皆須存在：{mode:family,coreWord:本組核心詞,group:本組名稱,items:[{phrase:英文片語,meaning:繁體中文意思,explanation:拆解各部分並說明如何組合成整體意思,example:自然英文例句<br>繁體中文翻譯,coreWord:此片語共用的核心詞,group:詞族名稱,similarTo:,difference:,collocations:[只屬於此片語的常見搭配],examPoint:只針對此片語的考點或用法提醒,context:此片語常見的文章語境}]}。";
      parts.push({ text: "請產生今日同詞族片語辨析組。程度：" + level + "。指定核心詞：" + (requestedCoreWord || "未指定，請自行挑選一個未出現過的高價值詞族") + "。以前用過的核心詞：" + (seenCoreWords.join(", ") || "無") + "。必須盡可能完整列出該詞族值得學習的片語。每個 explanation 都要用拆解各部分再組合的方式，且只能解釋該項本身；不要把其他片語混進來。排除已經出現過的片語。" + getSeenTermsInstruction(body.seenTerms) });
    } else {
      systemInstruction =
        "你是熟悉臺灣高中學測與英文雜誌用法的英語片語教師。請提供 6 至 8 個精選中高階英文片語，優先選擇英文雜誌、新聞、評論、科普文章與正式閱讀常見的實用表達。程度以高中學測為主，可延伸至雜誌常見字彙，排除國中入門片語與冷僻、不自然的表達。片語需兼顧 phrasal verbs、固定搭配與慣用語。\n" +
        "每個項目的 explanation 都要用清楚的「拆解 → 組合 → 得到整體意思」方式教學：說明片語中各個有意義部分的基本意思，再解釋如何組合成整個片語的意思；若是引申義或慣用義，說明合理的語意延伸，不可硬拆或誤解介系詞。每個 explanation 約 20 至 40 個中文字，字數適中，一至兩句即可。每個項目的 meaning、explanation、example、collocations、examPoint、context 只能說明該項自己的片語，不得混入清單中其他片語的意思、例句或說明；不要硬做片語間比較，similarTo 與 difference 一律回傳空字串。\n" +
        "輸出繁體中文 JSON，所有欄位皆須存在：{mode:curated,coreWord:,group:精選片語,items:[{phrase:英文片語,meaning:繁體中文意思,explanation:拆解各部分並說明如何組合成整體意思,example:自然英文例句<br>繁體中文翻譯,coreWord:主要詞或空字串,group:片語類型或空字串,similarTo:,difference:,collocations:[只屬於此片語的常見搭配],examPoint:只針對此片語的考點或用法提醒,context:此片語常見的文章語境}]}。";
      parts.push({ text: "請產生今日精選片語清單。程度：" + level + "。共 6 至 8 個，逐項拆解片語組成並說明組合後的意思，說明各自獨立，不得混用其他片語。" + getSeenTermsInstruction(body.seenTerms) });
    }
    maxOutputTokens = 16384;
  } else if (action === "daily-root") {
    const level = String(body.level || "高中程度").slice(0, 80);
    systemInstruction =
      "你是重視語源正確性、擅長把複雜詞拆到可理解層次的英語構詞教師。請挑選一個適合高中中高階學習的真實詞根、字首或字尾，不設定固定數量，盡最大能力完整列出所有真正含有該詞素、且達高中學測至英文雜誌程度或具有明確形態學學習價值的相關單字；不可在列出少數代表詞後就停止，也不可為了增加數量列入不相關或基礎詞。排除國中常見基礎詞彙；不得只憑拼字相似湊字。若存在歷史音變、字形變體或經由中間語言轉變，請說明。每個單字都要有完整而細緻的構詞分析：盡可能標出有意義的 prefix、root/base、derivational suffix，逐一解釋可確認的來源、原始義、現代功能，以及有意義的詞素如何共同形成整體詞義；只負責詞性的字尾要明確標示其語法功能，不可假稱它提供了詞義。注意區分現代可辨識構詞與歷史語源；無法可靠拆解的部分直接註明，不可杜撰。每個單字都必須提供自然英文例句及繁體中文翻譯。memory 逐字獨立判斷：若詞根原義確實能幫助推導該單字的現代意思，就用它設計具體、好想像的畫面，清楚說明語意如何連結；不可只寫「某字根＋某形容詞字尾」這種拆字公式。若詞素雖真實存在但不足以推導該字意思，就改用貼合英文發音的諧音，編成具體情境並標示為諧音助記。不要因為本組主題是字根，就強迫每個字都使用字根記憶法。輸出前逐字核對：每個 memory 都必須真的有助於記住該字，不得只是重複 note。輸出繁體中文 JSON：{root:詞素本身,rootMeaning:核心意思,origin:來源語言或字源說明,explanation:詞根整體教學與語意發展,words:[{en:英文單字原形,pos:詞性,zh:繁體中文意思,example:英文例句<br>繁體中文翻譯,note:細緻構詞拆解（各詞素義、來源、功能及組合推理）,memory:能推導詞義時採字根聯想，否則明確標示為諧音助記}]}。各欄位皆須存在；不得猜測字源或使用空泛的拆解。" ;
    parts.push({ text: "請產生今日中高階字根教學。程度：" + level + "。優先選擇對閱讀文章、理解學術字彙有幫助的詞素，嚴格排除過於基礎的衍生字；盡可能列出所有符合條件的相關衍生字，不要任意限制數量。排除已經出現過的單字。" + getSeenTermsInstruction(body.seenTerms) });
    maxOutputTokens = 16384;
  } else if (action === "daily-writing") {
    const level = String(body.level || "高中學測作文程度").slice(0, 80);
    systemInstruction =
      "你是熟悉臺灣高中學測英文作文的資深寫作教師。請每日創作一個完整、自然、可遷移到學測作文的英文句子，不是作文題目指示，也不是整段文章。句子篇幅約 20 至 32 個英文單字，複雜度與一題學測翻譯單句相近；內容有明確觀點或細節，避免陳腔濫調、空泛口號和不自然的艱深字。主題可從個人成長、學習、科技、環境、人際關係、文化、志工服務、社會觀察等高中常見寫作題材輪替。請附準確自然的繁體中文翻譯及適用情境。\\n" +
      "請把英文句子拆成 3 至 5 個真正值得學習的關鍵片段，part 必須是原句中連續且完全一致的原文片段；role 說明該片段的句法功能或表達作用，explanation 用繁體中文解釋它如何組成句意、為何值得學。不要逐字切碎，也不要把整句原樣重複。\\n" +
      "高分詞彙要分成兩種不同目標。precision（精準道地型）：提供原句中較普通的字或片語之自然升級選項，重點是更貼切、道地、精準、搭配更好；不必艱深，常用但更好的表達通常更值得推薦。enrichment（內容延伸型）：不是單純同義替換，而是提供能補入具體細節、原因、影響、態度、情境或更細緻意涵的詞語／片語，讓作文內容更充實。兩種類型都要清楚指出 original 在句中的原始表達，每種類型至少提供 2 組，且每組 options 至少 2 個選項；每個選項都要說明中文意思、語意或語氣差異，以及自然的英文例句。不要把冷僻字、長字或單純字數較多視為高分。\\n" +
      "再提供 2 至 3 個值得遷移到其他學測作文題目的句型，pattern 寫成可替換內容的結構，function 說明適用情境與表達效果，example 給自然例句。最後補充一則 usageNote，提醒常見誤用或如何依題意調整。\\n" +
      "輸出繁體中文 JSON，所有欄位都必須存在：{theme:主題標籤,sentence:完整英文句子,translation:繁體中文翻譯,context:適用情境,keyParts:[{part:原句連續片段,role:句法或表達功能,explanation:中文解說}],vocabulary:[{original:原句較普通或可深化的詞語,type:precision或enrichment,options:[{word:替換或延伸表達,meaning:繁體中文意思,nuance:語意語氣及使用差異,example:自然英文例句}]}],sentencePatterns:[{pattern:可遷移句型,function:功能與適用情境,example:自然英文例句}],usageNote:寫作提醒}。請確保英文例句文法正確、搭配自然，且所有替換都符合 original 所在語境。";
    parts.push({ text: "請生成今日一則學測英文作文句型教學。程度：" + level + "。依照規格提供一個完整英文句子、拆解、兩種不同取向的詞彙建議及可遷移句型。" });
    maxOutputTokens = 4096;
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
      studentReview: analysis.studentReview || null,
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
