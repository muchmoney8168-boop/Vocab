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
    '輸出格式必須為 JSON 物件 {"cards":[{"en":"單字原形或完整片語","cardType":"word 或 phrase","pos":"詞性","phonetic":"IPA 音標","zh":"繁體中文主要意思","ex":"英文例句<br>繁體中文翻譯","root":"有助理解詞義的可靠詞素拆解；無可靠拆解時留空","mem":"單字卡：能由有意義詞素推導時用字根聯想，否則用諧音情境；片語卡：用自然方式說明本片語的意思、語感或用法，不用諧音","synonyms":["近義詞"],"antonyms":["反義詞"],"collocations":["常見搭配詞"]}]}。' +
    "所有欄位必須存在。ex 必須有內容：若來源是圖片，且圖片中有清楚、可確定與該單字／片語直接對應的英文原文例句，優先保留原句原貌（只可修正明顯 OCR 標點、空格錯誤），並附上準確繁體中文翻譯；若圖片沒有掃描到例句、例句不完整或無法確定對應關係，就自行撰寫原創、自然、文法正確且能凸顯該詞核心意思及常見搭配的英文例句，再附繁體中文翻譯。非圖片輸入一律自行生成例句。不可為了使用圖片文字而把其他單字的例句錯配過來。\\n" +
    "root 拆解規則：只拆解真實、可靠且對理解這個單字有價值的詞素，區分 prefix（字首）、root/base（核心詞根／詞基）、derivational suffix（派生字尾）；逐一說明可確認的來源、原始核心義與在此字中的功能，並說明有意義的部分如何共同形成現代詞義。不可只因字母相似就硬拆，也不可編造詞源。像 -ive、-ous、-al、-ful 等若在此字中主要只有詞性或語法功能，必須明確說它沒有可直接推導詞義的獨立語意；可以在構詞分析中交代功能，但不能把它冒充成有意義的字根。若歷史來源不確定，標示「詞源不確定」或只做可確認的現代構詞分析。沒有可靠且有助理解詞義的拆解時，root 留空；基礎常見詞彙也不必為了填欄位而硬拆。\\n" +
    "mem 單字記憶法：先問這份可靠拆解是否真的能幫助推論出這個單字的現代意思。若能，就以有意義的字首／詞根／詞基為核心，做出具體、好想像的畫面或小情境，並說清楚詞素原義如何自然連到現代詞義；不能只寫「某字根＝某意思 + -ive 是形容詞字尾，所以……」這種拆字公式，也不能只把 root 換句話說。只有在拆解雖然存在、但無法合理推導目標詞義，或根本沒有可靠拆解時，才改用諧音：依英文實際發音找自然的中文近音，編成具體、有畫面的情境，讓情境連到中文詞義，並清楚標示為諧音助記、不是正式詞源。注意：root 欄不為空，不代表記憶法必須硬用字根；判斷標準是字根能否真正幫助理解與記住該詞。每張卡都要獨立判斷，禁止為了統一格式而硬湊。\\n" +
    "mem 片語卡：完全不用諧音。請用「拆解 → 組合 → 推導」的方式解釋：先拆出片語中各個詞本身的常見字面意思；若含介系詞或副詞 particle，補充它在此處帶出的方向、位置、狀態或作用意象；再說明這些部分組合起來，如何形成現在的片語意思。不要只逐字翻譯，也不要硬湊不成立的解釋。篇幅適中，約 25 至 50 個中文字，通常一至兩句即可。每張片語卡只解釋自己的片語，不得混入其他片語的詞義、例句或說明，也不要拿其他片語比較。";

  if (action === "vocabulary") {
    const words = String(body.words || "").trim();
    if (!words || words.length > 1200) throw new Error("請輸入單字；單次輸入最多 1,200 個字元。");
    const count = words.split(/[\s,，、;；]+/).filter(Boolean).length;
    if (count > 25) throw new Error("一次最多產生 25 個單字，請分批處理。");
    const instruction = String(body.instruction || "").slice(0, 1200);
    systemInstruction =
      "你是嚴謹的英語詞彙教學助理。請只處理使用者明確提供的英文單字，依標準字典用法製作學習卡。若輸入有拼字錯誤，請在對應卡片的 zh 欄位先簡短指出可能的拼字修正，不要默默改掉原字。每個單字都必須自行撰寫符合該詞核心詞義、詞性和自然搭配的原創英文例句，並附繁體中文翻譯。避免虛構字源、音標或搭配詞。root 只記錄真實、可靠且有助理解詞義的詞素拆解；詞性字尾若沒有獨立語意，只說明語法功能，不可當成能提示詞義的成分。mem 必須逐字判斷：若拆解真的能推導現代詞義，就用詞素原義設計具體畫面並說明語意連結；不可只寫「字根 + 形容詞字尾」的拆字公式。若拆解不能合理推導該字意思，即使 root 欄有構詞資訊，也改用英文發音諧音編成具體情境，並標示為諧音助記。若輸入為片語，root 留空、mem 不使用諧音；請先拆解片語中各詞的常見字面義，必要時說明介系詞／副詞帶出的方向、位置或狀態意象，再把各部分組合起來，推導整個片語的實際意思。不要只逐字翻譯，也不可硬湊不成立的解釋。長度約 25 至 50 個中文字、一至兩句即可。每張卡只解釋自己的片語，不得混入其他片語的詞義、例句或說明。" +
      cardSchemaText;
    parts.push({ text: "請為以下單字製作詞彙卡：\n" + words + "\n學習偏好：" + instruction });
  } else if (action === "extract") {
    const image = body.image || {};
    if (!image.data || typeof image.data !== "string") throw new Error("請先選擇課本或文章圖片。");
    if (image.data.length > 3400000) throw new Error("圖片仍太大，請裁切成較小範圍後再上傳。");
    const mimeType = ["image/jpeg", "image/png", "image/webp"].includes(image.mimeType) ? image.mimeType : "image/jpeg";
    const instruction = String(body.instruction || "").slice(0, 1200);
    systemInstruction =
      "你是英語教材詞彙整理助理。請閱讀圖片中的英文，只擷取清楚可辨識、適合製作學習卡的英文單字或片語。忽略人名、頁碼、無意義符號及無法辨識的字，不可猜測模糊文字。例句處理非常重要：先辨認圖片中是否存在清楚、完整且明確對應該詞彙的英文例句；有的話，將它原樣放入該卡片 ex（僅修正明顯 OCR 標點／空格錯誤），並附繁體中文翻譯。沒有例句、句子不完整，或無法確認是該詞的例句時，必須自行生成一個自然、文法正確、凸顯詞義與搭配的原創英文例句，並附繁體中文翻譯。絕不可把課文中不相關的句子當成例句。root 只提供真實、可靠且能幫助理解詞義的詞素拆解；字尾若只負責詞性或語法功能，須說清楚它沒有獨立詞義，不可硬說它能推導單字意思。mem 單字規則：若拆解能真正推導現代詞義，就以詞素原義設計具體畫面並說明連結；不可只寫「字根 + 形容詞字尾」公式。若拆解不能合理推出詞義，即使 root 欄記錄了構詞資訊，也改用英文發音諧音編成具體情境，並標示為諧音助記；不得虛構詞源。若擷取的是片語，root 留空、mem 完全不用諧音；請先拆解片語自身各詞的常見字面義，必要時說明介系詞／副詞帶出的方向、位置或狀態意象，再把各部分組合起來，推導整個片語的實際意思。不要只逐字翻譯，也不可硬湊不成立的解釋。長度約 25 至 50 個中文字、一至兩句即可。每張卡只解釋自己的片語，不得混入其他片語的詞義、例句或說明。依使用者的篩選條件選字，最多 25 個；同一單字只保留一次。若圖片中沒有可用單字，回傳空 cards 陣列。" +
      cardSchemaText;
    parts.push({ text: "請從這張教材圖片擷取詞彙並製作卡片。篩選條件：" + instruction });
    parts.push({ inlineData: { mimeType, data: image.data } });
  } else if (action === "translation-question") {
    const direction = body.direction === "en-zh" ? "en-zh" : "zh-en";
    const level = String(body.level || "高中程度").slice(0, 80);
    systemInstruction =
      "你是英語翻譯練習教師。請產生一題有完整語意脈絡、沒有歧義、接近臺灣高中學測翻譯題長度的句子，不要再出只有幾個字的短句。zh-en 題目約 30 至 45 個繁體中文字；en-zh 題目約 20 至 32 個英文單字。題目應是一個自然完整的長句，或由語意緊密相連的兩個分句構成，難度符合高中學測中上程度，能測到高中常見核心字彙、自然搭配與一至兩個重要句構（例如關係子句、分詞構句、讓步／條件／原因子句、對比或抽象概念），但不可刻意堆疊艱深字詞或冷僻知識。內容應貼近日常、教育、科技、環境、社會或文化議題，並確保翻譯方向正確。輸出 JSON：{question:字串, direction:字串, hint:字串, focus:字串}。zh-en 題目必須是繁體中文，en-zh 題目必須是英文。不要附上答案。";
    parts.push({ text: "請產生一題每日翻譯練習。方向：" + direction + "；程度：" + level + "。句子長度務必符合學測單題的實際長度，不要縮成短句。" });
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
    const seenItems = Array.isArray(body.seenItems) ? [...new Set(body.seenItems.map(value => String(value || "").trim().toLowerCase()).filter(Boolean))].slice(-12000) : [];
    const exclusionText = seenItems.length ? "\\n\\n以下英文片語／單字曾在先前每日內容出現，這次絕對不可再次列出或以大小寫、連字號、空格變化規避： " + seenItems.join(", ") + "。請選擇完全不同、仍符合程度的項目。" : "";
    if (mode === "family") {
      systemInstruction =
        "你是嚴謹的高中英語片語教師。請以一個明確的核心動詞或詞根為主題，完整整理同詞族中所有你能可靠想到、且值得高中生學習與辨析的中高階英文片語。不得設定 4 至 6 個或任何固定數量上限；只要是真實、自然、常見於高中學測閱讀、英文雜誌、新聞評論、科普文章或正式文章，且確實具有學習價值的相關片語，都應列出。優先涵蓋不同 particle、常見語意延伸與值得辨析的用法，並盡量列全；但不可為了湊數納入不自然、極冷僻、只有字面巧合或與核心詞族無關的片語。片語必須真實自然，且彼此確實值得辨析；排除國中以下及過度基礎的入門片語。每個片語都要提供精確的繁體中文意思、自然英文例句與中文翻譯、常見搭配、使用語境及值得注意的用法。\n" +
        "每個項目的 explanation 都採用「拆解 → 組合 → 推導詞義」的方式：先說明這個片語中各組成詞本身的常見字面義；若有介系詞／副詞 particle，補充它在此處的方向、位置、狀態或作用意象；再說明這些部分合起來，如何自然引申成片語現在的意思。不要只逐字翻譯，也不要把字面解釋硬套到不成立的慣用義上。篇幅適中，約 25 至 50 個中文字、通常一至兩句。最重要的是每個 explanation 只能拆解和解釋該項自己的片語，不得在解釋中提及、比較或混入同組其他片語、其他片語的例句或意思。若確實有辨析價值，才可另外填 similarTo 與 difference；這兩欄與 explanation 分開，不可把比較內容混入 explanation。\\n" +
        "輸出繁體中文 JSON：{mode:family,coreWord:共用核心詞,group:本組名稱,items:[{phrase:英文片語,meaning:繁體中文意思,explanation:自然且適中的單獨解釋,example:自然英文例句<br>繁體中文翻譯,coreWord:此片語共用的核心詞,group:詞族名稱,similarTo:本組中真正容易混淆的片語或空字串,difference:與 similarTo 的明確差異或空字串,collocations:[只屬於此片語的常見搭配],examPoint:只針對此片語的考點或用法提醒,context:此片語常見的文章語境}]}。所有欄位皆須存在。";
      parts.push({ text: "請產生今日同詞族片語辨析組。程度：" + level + "。全組共用同一核心詞，務必盡量完整列出所有合乎程度且有實用價值的相關片語，不設個數上限；各片語的解釋與例句必須各自獨立。" + exclusionText });
    } else {
      systemInstruction =
        "你是嚴謹的高中英語片語教師。請提供 6 至 8 個精選中高階英文片語，優先選擇英文雜誌、新聞、評論、科普文章與正式閱讀中常見且有辨識度的表達。排除國中以下及過度基礎的片語。片語需兼顧 phrasal verbs、固定搭配與慣用語，避免冷僻或不自然表達。每個片語都要提供精確的繁體中文意思、自然英文例句與中文翻譯、常見搭配、值得注意的用法及典型語境。\n" +
        "每個項目的 explanation 都採用「拆解 → 組合 → 推導詞義」的方式：先說明這個片語中各組成詞本身的常見字面義；若有介系詞／副詞 particle，補充它在此處的方向、位置、狀態或作用意象；再說明這些部分合起來，如何自然引申成片語現在的意思。不要只逐字翻譯，也不要把字面解釋硬套到不成立的慣用義上。篇幅適中，約 25 至 50 個中文字、通常一至兩句。每個 explanation 只能解釋該項自己的片語，不得在 explanation 中提及、比較或混入清單中其他片語、其他片語的例句或意思。只有在確實有辨析價值時才填 similarTo 與 difference，並與 explanation 分開。\\n" +
        "輸出繁體中文 JSON：{mode:curated,coreWord:,group:精選片語,items:[{phrase:英文片語,meaning:繁體中文意思,explanation:自然且適中的單獨解釋,example:自然英文例句<br>繁體中文翻譯,coreWord:主要詞或空字串,group:片語類型或空字串,similarTo:容易混淆的片語或空字串,difference:差異或空字串,collocations:[只屬於此片語的常見搭配],examPoint:只針對此片語的考點或用法提醒,context:此片語常見的文章語境}]}。所有欄位皆須存在。";
      parts.push({ text: "請產生今日精選片語清單。程度：" + level + "。共 6 至 8 個，選字精準、說明自然且每個項目各自獨立。" + exclusionText });
    }
    maxOutputTokens = mode === "family" ? 8192 : 3000;
  } else if (action === "daily-root") {
    const level = String(body.level || "高中程度").slice(0, 80);
    const seenItems = Array.isArray(body.seenItems) ? [...new Set(body.seenItems.map(value => String(value || "").trim().toLowerCase()).filter(Boolean))].slice(-12000) : [];
    const exclusionText = seenItems.length ? "\\n\\n以下詞根與衍生單字已在過去每日字根內容出現，這次不可再次選用或以詞形變化、大小寫變化重複： " + seenItems.join(", ") + "。請改選從未出現過的詞素與相關單字。" : "";
    systemInstruction =
      "你是重視語源正確性、擅長把複雜詞拆到可理解層次的英語構詞教師。請挑選一個適合高中學測、英文雜誌與學術閱讀的真實詞根、字首或字尾，並盡可能完整列出所有你能可靠確認、真正含有該詞素且達高中學測中高階、雜誌常見程度或具有明確形態學學習價值的實際單字。不得設定 4 至 7 個或其他固定數量上限；以完整整理為優先，但不可納入國中常見基礎詞、僅拼字相似的字或不可靠的詞源猜測。排除國中常見基礎詞彙；不得只憑拼字相似湊字。若存在歷史音變、字形變體或經由中間語言轉變，請說明。每個單字都要有完整而細緻的構詞分析：盡可能標出有意義的 prefix、root/base、derivational suffix，逐一解釋可確認的來源、原始義、現代功能，以及有意義的詞素如何共同形成整體詞義；只負責詞性的字尾要明確標示其語法功能，不可假稱它提供了詞義。注意區分現代可辨識構詞與歷史語源；無法可靠拆解的部分直接註明，不可杜撰。每個單字都必須提供自然英文例句及繁體中文翻譯。memory 逐字獨立判斷：若詞根原義確實能幫助推導該單字的現代意思，就用它設計具體、好想像的畫面，清楚說明語意如何連結；不可只寫「某字根＋某形容詞字尾」這種拆字公式。若詞素雖真實存在但不足以推導該字意思，就改用貼合英文發音的諧音，編成具體情境並標示為諧音助記。不要因為本組主題是字根，就強迫每個字都使用字根記憶法。輸出前逐字核對：每個 memory 都必須真的有助於記住該字，不得只是重複 note。輸出繁體中文 JSON：{root:詞素本身,rootMeaning:核心意思,origin:來源語言或字源說明,explanation:詞根整體教學與語意發展,words:[{en:英文單字原形,pos:詞性,zh:繁體中文意思,example:英文例句<br>繁體中文翻譯,note:細緻構詞拆解（各詞素義、來源、功能及組合推理）,memory:能推導詞義時採字根聯想，否則明確標示為諧音助記}]}。各欄位皆須存在；不得猜測字源或使用空泛的拆解。" ;
    parts.push({ text: "請產生今日中高階字根教學。程度：" + level + "。優先選擇對高中學測閱讀、英文雜誌與學術文章有幫助的詞素，不設相關字數上限；請完整列出所有符合程度且可靠的衍生字。" + exclusionText });
    maxOutputTokens = 8192;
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
