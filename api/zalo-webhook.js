// api/zalo-webhook.js
import {
  GREETING,
  TIMEOUT,
  enforcePronouns,
  ensureConversation,
  fetchWithTimeout,
  forwardToAdmin,
  getHeader,
  getSupabaseConfig,
  logAndNotify,
  parseJsonBody,
  sendZaloMessage,
} from "../lib/core.js";

const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();
const ADMIN_SUPPORT_PHONE = (process.env.ADMIN_PHONE || "0888996866").trim();

const PRONOUN_RULE =
  'Xưng "em" và gọi khách là "anh/chị". Tuyệt đối không dùng "bạn", "bác", "mình", "tôi".';

const FALLBACK_GENERAL = "Dạ em đã nhận tin nhắn, A Hải sẽ phản hồi anh/chị sớm nhất ạ.";

const SIDE_ASK_TEXT = "Dạ anh/chị đang muốn mua hay bán VPoint ạ?";
const ASK_AMOUNT_TEXT = "Dạ anh/chị đang có khoảng bao nhiêu VPoint ạ?";
const ASK_PURPOSE_TEXT = "Dạ anh/chị đang cần mua VPoint để làm gì ạ, mua xe hay đóng học ạ?";

// Mọi cuộc hội thoại đều phải kết thúc bằng một hướng xử lý rõ ràng.
const RESOLUTION_LINE =
  `Nếu anh/chị cần hỗ trợ thêm, anh/chị để lại số điện thoại để anh Hải gọi lại tư vấn, ` +
  `hoặc liên hệ trực tiếp anh Hải số ${ADMIN_SUPPORT_PHONE} ạ.`;

const CONTACT_LINE = `Anh/chị cũng có thể liên hệ trực tiếp anh Hải số ${ADMIN_SUPPORT_PHONE} để chốt nhanh ạ.`;

// Trạng thái hội thoại chỉ có hiệu lực trong 2 giờ kể từ tin cuối.
const FLOW_TTL_MS = 2 * 60 * 60 * 1000;

// Các intent thuộc luồng VPoint đang chờ khách trả lời.
const POINT_FLOWS = new Set([
  "VPOINT_SIDE_ASK",
  "VPOINT_SELL_ASK_AMOUNT",
  "VPOINT_PRICE",
  "VPOINT_BUY_ASK",
  "VPOINT_BUY_CAR",
  "VPOINT_BUY_SCHOOL",
  "VPOINT_BUY_OTHER",
]);

// Nhãn Gemini trả về (khi luật từ khóa không khớp).
const AI_LABEL_HINT = "SELL, BUY, TRANSFER, PRICE, OTHER";

// ---------- Chuẩn hóa và so khớp mờ (chịu sai chính tả, không dấu) ----------

// Bỏ dấu, đổi đ -> d, bỏ ký tự đặc biệt, gộp các cụm viết tắt phổ biến.
function normalizeText(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\bvin\s+club\b/g, "vinclub")
    .replace(/\bv\s+(point|poin|poit|oint|pont|poi)\b/g, "vpoint")
    .replace(/\s+/g, " ")
    .trim();
}

// Gộp chữ cái lặp: "vpooint" -> "vpoint", "diemm" -> "diem".
function squeeze(s) {
  return String(s || "").replace(/(.)\1+/g, "$1");
}

// Khoảng cách chỉnh sửa (Levenshtein) giữa hai chuỗi.
function editDistance(a, b) {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;

  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    prev = cur;
  }
  return prev[n];
}

// Một từ có phải là cách viết (đúng hoặc sai) của VPoint / VinClub / điểm không.
// "diem" chỉ khớp chính xác để tránh nhầm với "điện" (điện thoại).
function isPointToken(tok) {
  const s = squeeze(tok);
  if (s === "diem") return true;
  if (s.length >= 5 && editDistance(s, "vpoint") <= 2) return true;
  if (s.length >= 5 && editDistance(s, "vincub") <= 1) return true;
  return false;
}

function hasPointWord(norm) {
  return norm.split(" ").some(isPointToken);
}

// Tách số lượng VPoint. Hỗ trợ: "10k", "1.5k", "10,000", "10.000", "10000".
// Bỏ qua năm 1900-2100.
function extractVPointAmount(text) {
  let t = String(text || "").toLowerCase();

  t = t.replace(/(\d)[.,](?=\d{3}\b)/g, "$1"); // "10,000" / "10.000" -> "10000"
  t = t.replace(/,/g, "."); // "1,5k" -> "1.5k"

  const kMatch = t.match(/(\d+(?:\.\d+)?)\s*(k|nghìn|ngàn|nghin|ngan)\b/);
  if (kMatch) return Math.round(parseFloat(kMatch[1]) * 1000);

  const numMatches = t.match(/\b\d{3,7}\b/g) || [];
  for (const raw of numMatches) {
    const val = parseInt(raw, 10);
    const isYear = raw.length === 4 && val >= 1900 && val <= 2100;
    if (isYear) continue;
    if (val >= 1000) return val;
  }
  return null;
}

// ---------- Trạng thái hội thoại ----------

// Luồng đang dở dang, lấy từ tin cuối của bot (bỏ qua tin giao dịch thế nào).
function activeFlow(history) {
  const rows = Array.isArray(history) ? history : [];
  const last = rows[rows.length - 1];
  if (!last) return null;

  const t = new Date(last.created_at).getTime();
  if (!Number.isNaN(t) && Date.now() - t > FLOW_TTL_MS) return null;

  for (let i = rows.length - 1; i >= 0; i--) {
    const intent = rows[i]?.intent || "";
    if (intent === "VPOINT_HOW_TO") continue; // trả lời câu hỏi phụ, không đổi luồng
    if (intent === "VPOINT_CLOSE") return null; // khách đã thoát luồng
    if (intent === "FOLLOWUP_1") return "VPOINT_SELL_ASK_AMOUNT";
    if (intent === "FOLLOWUP_2" || intent === "FOLLOWUP_30D") return null;
    return intent || null;
  }
  return null;
}

// Số lượng VPoint khách đã đưa trong luồng hiện tại (không hỏi lại nếu đã có).
function recentKnownAmount(history) {
  const rows = Array.isArray(history) ? history : [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    const t = new Date(r?.created_at).getTime();
    if (!Number.isNaN(t) && Date.now() - t > FLOW_TTL_MS) break;

    const intent = r?.intent || "";
    // Gặp giao dịch đã hoàn tất, đã thoát luồng hoặc đang thu thông tin thì dừng.
    if (
      intent === "VPOINT_SELL_PAYMENT" ||
      intent === "VPOINT_BANK_INFO" ||
      intent === "VPOINT_TRANSFER" ||
      intent === "VPOINT_CLOSE"
    ) {
      break;
    }

    const amt = extractVPointAmount(r?.user_text || "");
    if (amt !== null) return amt;
  }
  return null;
}

// ---------- Thông tin thanh toán (số điện thoại, số tài khoản) ----------

// Gom các tin khách đã gửi trong bước thu thông tin thanh toán, cộng tin hiện tại.
function collectPaymentText(history, text) {
  const rows = Array.isArray(history) ? history : [];
  const parts = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r?.intent !== "VPOINT_SELL_PAYMENT") break;
    const t = new Date(r?.created_at).getTime();
    if (!Number.isNaN(t) && Date.now() - t > FLOW_TTL_MS) break;
    parts.unshift(r.user_text || "");
  }
  parts.push(text || "");
  return parts.join(" ");
}

// Nhận diện số điện thoại (03/05/07/08/09, 10 số) và số tài khoản (6-19 số).
function parsePaymentInfo(text) {
  // Gộp số bị tách bởi khoảng trắng hoặc dấu gạch: "090 123 4567" -> "0901234567".
  const compact = String(text || "").replace(/(?<=\d)[\s.\-]+(?=\d)/g, "");
  const runs = compact.match(/\d{6,19}/g) || [];

  const phone = runs.find((r) => /^(0[35789]\d{8}|84[35789]\d{8})$/.test(r)) || null;
  const bank = runs.find((r) => r !== phone) || null;

  return {
    phone: Boolean(phone),
    bank: Boolean(bank),
    complete: Boolean(phone && bank),
  };
}

// ---------- Nhận diện ý định ----------

// Khách đang muốn chuyển điểm cho người khác.
function isTransfer(norm) {
  const m = norm.match(/(chuyen|gui|tang|sang ten)(?: (?:giup|cho|lai))* (\S+)/);
  return Boolean(m && isPointToken(m[2]));
}

const CANCEL_RE = /\b(thoi|khong ban|khong mua|de sau|huy|khoi)\b/;
const THANKS_RE = /\b(cam on|thanks|thank)\b/;

// Xác nhận ngắn gọn sau khi bot đã báo giá bán (ok, chốt, đồng ý...).
const CONFIRM_RE =
  /^(ok|oke|okie|okay|vang|duoc|uh|ung|da|chot|chot luon|dong y|ban luon|ban di|ban nha|ban nhe|ban)$/;
function isConfirmation(norm) {
  const s = norm.replace(/\s+(a|nha|nhe)$/, "").trim();
  return CONFIRM_RE.test(s);
}

const CAR_RE = /\bxe\b|vinfast|\bvf\s*\d|\boto\b|\bo to\b/;
const SCHOOL_RE = /\bhoc\b|vinschool|truong|con em|hoc phi|dong hoc/;

// Mục đích mua: chỉ trả về khi chỉ nhắc đến một trong hai (xe hoặc đóng học).
function detectBuyPurpose(norm) {
  const car = CAR_RE.test(norm);
  const school = SCHOOL_RE.test(norm);
  if (car && !school) return "VPOINT_BUY_CAR";
  if (school && !car) return "VPOINT_BUY_SCHOOL";
  return null;
}

// Khách muốn mua VPoint từ shop.
const BUY_PHRASE_RE = /\b(muon mua|can mua|dinh mua|dat mua|co ban|mua them|mua gap)\b/;

// Khách muốn bán điểm cho shop.
const SELL_PHRASE_RE =
  /\b(thanh ly|doi tien|thu mua|ben em mua|co mua|mua khong|muon ban|can ban|dinh ban|toi ban|minh ban|ban diem)\b/;

// "ban diem", "ban vpoint", "ban 15k": động từ bán đi kèm điểm hoặc số lượng.
const SELL_WORD_RE = /\bban (\S+)/;

const BARE_MUA_RE = /\bmua\b/;

// Trả về "BUY", "SELL" hoặc null.
function detectSide(raw, norm, pointWord, amount, flow) {
  const hasContext = pointWord || amount !== null || POINT_FLOWS.has(flow);

  // Đang chờ mua/bán: khách trả lời ngắn "bán", "mua", "bán luôn"...
  if (flow === "VPOINT_SIDE_ASK") {
    if (/^(toi |minh |em )?ban( luon| di| nhe| nha)?$/.test(norm)) return "SELL";
    if (/^(toi |minh |em )?mua( luon| di| nhe| nha)?$/.test(norm)) return "BUY";
  }

  if (hasContext && (BUY_PHRASE_RE.test(norm) || /(có bán|bán không|bán sao|bán cho)/.test(raw))) {
    return "BUY";
  }
  if (SELL_PHRASE_RE.test(norm)) return "SELL";

  const m = norm.match(SELL_WORD_RE);
  if (m && (isPointToken(m[1]) || /^\d/.test(m[1]))) return "SELL";

  if (hasContext && BARE_MUA_RE.test(norm)) return "BUY";
  return null;
}

// Luật từ khóa. Trả về intent nếu khớp, null nếu chưa chắc (để AI phân loại).
function detectIntentByRules(text, hasMedia, history) {
  if (hasMedia && !text) return "MEDIA_RECEIPT";

  const raw = String(text || "").toLowerCase();
  const norm = normalizeText(text);
  const flow = activeFlow(history);
  const amount = extractVPointAmount(text); // số có trong tin này
  const known = amount ?? recentKnownAmount(history); // số đã có trong luồng
  const pointWord = hasPointWord(norm);
  const cancel = CANCEL_RE.test(norm);
  const inPointFlow = POINT_FLOWS.has(flow) || flow === "VPOINT_SELL_PAYMENT";

  if (isTransfer(norm)) return "VPOINT_TRANSFER";

  // Khách hủy hoặc thoát luồng: vẫn cho số anh Hải để liên hệ khi cần.
  if (cancel && inPointFlow) return "VPOINT_CLOSE";

  // Đang thu thông tin thanh toán: gom các tin để biết còn thiếu gì.
  if (flow === "VPOINT_SELL_PAYMENT") {
    const info = parsePaymentInfo(collectPaymentText(history, text));
    return info.complete ? "VPOINT_BANK_INFO" : "VPOINT_SELL_PAYMENT";
  }

  // Hỏi giao dịch thế nào -> trả lời chuyển khoản trước.
  const otherService = /vinschool|hoc phi|dong hoc|vinfast|vinmec/.test(norm);
  const howToWord = /\b(giao dich|quy trinh|chuyen khoan|thanh toan|tra tien|tien ve|ck|cach giao)\b/;
  if (
    howToWord.test(norm) &&
    !otherService &&
    (pointWord || inPointFlow || /\b(giao dich|quy trinh)\b/.test(norm))
  ) {
    return "VPOINT_HOW_TO";
  }

  // Đã hỏi số lượng để bán, khách vừa đưa số -> báo giá luôn.
  if (flow === "VPOINT_SELL_ASK_AMOUNT" && amount !== null) return "VPOINT_PRICE";

  // Đã báo giá bán: số mới thì báo lại, đồng ý (chốt) thì sang bước thu thông tin.
  if (flow === "VPOINT_PRICE") {
    if (amount !== null) return "VPOINT_PRICE";
    if (isConfirmation(norm)) return "VPOINT_SELL_PAYMENT";
  }

  const side = detectSide(raw, norm, pointWord, amount, flow);

  // Đã hỏi mục đích mua: mọi trả lời (xe, đóng học, cả hai, hoặc khác) đều được coi là đã trả lời.
  // Không hỏi lại mục đích. Chỉ bỏ qua khi khách chuyển sang bán, hoặc chỉ cảm ơn.
  if (flow === "VPOINT_BUY_ASK" && side !== "SELL") {
    if (THANKS_RE.test(norm)) return "GENERAL";
    return detectBuyPurpose(norm) || "VPOINT_BUY_OTHER";
  }

  if (side === "BUY") return detectBuyPurpose(norm) || "VPOINT_BUY_ASK";

  // Bán: nếu đã có số lượng thì báo giá luôn, không hỏi lại.
  if (side === "SELL") return known !== null ? "VPOINT_PRICE" : "VPOINT_SELL_ASK_AMOUNT";

  // Có nhắc đến điểm nhưng chưa rõ mua hay bán: hỏi trước khi báo giá.
  if (flow === "VPOINT_SIDE_ASK" && (pointWord || amount !== null)) return "VPOINT_SIDE_ASK";
  if (pointWord) return "VPOINT_SIDE_ASK";

  if (/vinschool|hoc phi|dong hoc|bien lai/.test(norm)) return "VINSCHOOL";
  if (/vinfast|voucher xe|mua xe|\bvf\s*\d/.test(norm)) return "VINFAST";
  if (/vinmec|goi kham|kham benh|the suc khoe/.test(norm)) return "VINMEC";
  if (/uy tin|an toan|cach giao dich|quy trinh|chuyen khoan/.test(norm)) return "TRUST_PROCESS";
  if (/\bchot\b|\bmua\b|can gap|0\d{8,10}/.test(norm)) return "LEAD";

  return null;
}

// ---------- Gọi AI ----------

// Gemini phân loại khi luật không khớp. Lỗi thì coi như OTHER.
async function classifyWithAI(text, history) {
  const recent = history
    .slice(-2)
    .map((r) => `Khách: ${r.user_text || ""} | Bot: ${r.reply_text || ""}`)
    .join("\n");

  const prompt =
    `Phân loại tin nhắn khách trong dịch vụ VPoint (VinClub) qua Zalo.\n` +
    `Khách có thể viết sai chính tả, viết không dấu hoặc viết tắt (ví dụ: vpoin, vpiont, vpont, ` +
    `diem, ban, mua, ck). Hãy hiểu theo ý nghĩa thực tế.\n` +
    `Chỉ trả về đúng một nhãn trong: ${AI_LABEL_HINT}.\n` +
    `- SELL: khách có ý định bán/đổi VPoint cho shop (nói gián tiếp cũng tính).\n` +
    `- BUY: khách muốn mua VPoint từ shop.\n` +
    `- TRANSFER: khách muốn chuyển/tặng điểm cho người khác.\n` +
    `- PRICE: khách hỏi giá/tỷ giá VPoint nhưng chưa rõ mua hay bán.\n` +
    `- OTHER: nội dung khác (không liên quan đến VPoint).\n` +
    (recent ? `Ngữ cảnh:\n${recent}\n` : "") +
    `Tin khách: "${text}"\nNhãn:`;

  try {
    const raw = await callGemini(prompt, {
      temperature: 0,
      maxOutputTokens: 30,
      timeoutMs: 4000,
    });
    const m = String(raw).toUpperCase().match(/\b(SELL|BUY|TRANSFER|PRICE|OTHER)\b/);
    return m ? m[1] : "OTHER";
  } catch {
    return "OTHER";
  }
}

// Đổi nhãn AI thành intent nội bộ, có tính đến số lượng đã có hay chưa.
function intentFromAILabel(label, knownAmount) {
  switch (label) {
    case "SELL":
      return knownAmount !== null ? "VPOINT_PRICE" : "VPOINT_SELL_ASK_AMOUNT";
    case "BUY":
      return "VPOINT_BUY_ASK";
    case "TRANSFER":
      return "VPOINT_TRANSFER";
    case "PRICE":
      return "VPOINT_SIDE_ASK";
    default:
      return "GENERAL";
  }
}

function isPriceReplyConsistent(geminiText, amount, rateLabel) {
  if (!geminiText || !amount) return false;
  if (!geminiText.includes(rateLabel)) return false;
  const numbers = (geminiText.match(/\d[\d.,]*/g) || []).map((n) =>
    n.replace(/[.,]/g, "")
  );
  return numbers.includes(String(amount));
}

async function callGemini(
  promptText,
  { temperature = 0.4, maxOutputTokens = 500, timeoutMs = TIMEOUT.gemini } = {}
) {
  const apiKey = (process.env.GEMINI_API_KEY || process.env.GEMINI_KEY || "").trim();
  if (!apiKey) throw new Error("Missing GEMINI_API_KEY");

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    GEMINI_MODEL
  )}:generateContent`;

  const response = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: promptText }] }],
        generationConfig: { temperature, maxOutputTokens },
      }),
    },
    timeoutMs
  );

  const rawText = await response.text();
  if (!response.ok) {
    console.error("[Gemini] HTTP error:", response.status, rawText.slice(0, 400));
    throw new Error(`Gemini HTTP ${response.status}`);
  }

  let data = null;
  try {
    data = JSON.parse(rawText);
  } catch {
    data = null;
  }

  const candidate = data?.candidates?.[0];
  if (candidate?.finishReason && candidate.finishReason !== "STOP") {
    console.warn("[Gemini] finishReason:", candidate.finishReason);
    return "";
  }

  return (
    candidate?.content?.parts
      ?.map((p) => p?.text || "")
      .join("")
      .trim() || ""
  );
}

// ---------- Lịch sử ----------

async function isDuplicateMessage(messageId) {
  if (!messageId) return false;
  const { url, key } = getSupabaseConfig();
  if (!url || !key) return false;

  try {
    const res = await fetchWithTimeout(
      `${url}/rest/v1/zalo_messages?message_id=eq.${encodeURIComponent(
        messageId
      )}&select=id&limit=1`,
      { headers: { apikey: key, Authorization: `Bearer ${key}` } },
      TIMEOUT.supabase
    );
    if (!res.ok) return false;
    const rows = await res.json();
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return false;
  }
}

async function fetchRecentChatHistory(chatId, limit = 10) {
  if (!chatId) return [];
  const { url, key } = getSupabaseConfig();
  if (!url || !key) return [];

  try {
    const res = await fetchWithTimeout(
      `${url}/rest/v1/zalo_messages?chat_id=eq.${encodeURIComponent(
        chatId
      )}&select=intent,user_text,reply_text,created_at&order=created_at.desc&limit=${limit}`,
      { headers: { apikey: key, Authorization: `Bearer ${key}` } },
      TIMEOUT.supabase
    );
    if (!res.ok) return [];
    const rows = await res.json();
    return Array.isArray(rows) ? rows.reverse() : [];
  } catch {
    return [];
  }
}

function findPreviousPriceQuote(history) {
  if (!Array.isArray(history) || history.length === 0) return null;
  for (let i = history.length - 1; i >= 0; i--) {
    const row = history[i];
    if (
      row?.intent === "VPOINT_PRICE" &&
      row?.reply_text &&
      /90%|92%|93%|kiểm tra lại/i.test(row.reply_text)
    ) {
      return row.reply_text;
    }
  }
  return null;
}

// ---------- Trả lời ----------

function extractZaloMessage(payload) {
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
  const messageObj = data?.message || payload?.message || {};
  const senderObj = data?.sender || payload?.sender || messageObj?.from || {};

  const text =
    messageObj?.text ??
    messageObj?.msg ??
    messageObj?.caption ??
    data?.text ??
    payload?.text ??
    "";

  const chatId =
    messageObj?.chat?.id ??
    senderObj?.id ??
    data?.chat_id ??
    data?.user_id ??
    payload?.chat_id ??
    payload?.user_id ??
    "";

  const messageId =
    messageObj?.message_id ??
    messageObj?.id ??
    data?.message_id ??
    data?.id ??
    payload?.message_id ??
    payload?.event_id ??
    "";

  const attachments = Array.isArray(messageObj?.attachments)
    ? messageObj.attachments
    : Array.isArray(data?.attachments)
      ? data.attachments
      : [];

  const msgType = String(
    messageObj?.msg_type || data?.msg_type || payload?.event_name || "text"
  ).toLowerCase();

  const hasMedia =
    attachments.length > 0 || /photo|image|sticker|file|media|audio|video/.test(msgType);

  return {
    text: String(text || "").trim(),
    chatId: String(chatId || "").trim(),
    messageId: String(messageId || "").trim(),
    msgType,
    hasMedia,
  };
}

// Gắn hướng xử lý cuối câu trả lời, trừ khi câu đã có số anh Hải.
function withResolution(reply) {
  const s = String(reply || "").trim();
  if (s.includes(ADMIN_SUPPORT_PHONE)) return s;
  return `${s}\n\n${RESOLUTION_LINE}`;
}

// Báo giá bán. Số lượng lấy từ tin hiện tại hoặc từ luồng đang dở, không hỏi lại.
async function buildPriceReply(text, history, isFirstMessage, knownAmount) {
  const amount = extractVPointAmount(text) ?? knownAmount;
  const previousQuote = findPreviousPriceQuote(history);

  if (!amount) {
    const ask = ASK_AMOUNT_TEXT;
    return isFirstMessage ? `${GREETING}\n\n${ask}` : ask;
  }

  if (amount > 100000) {
    return (
      `Dạ với ${amount.toLocaleString("vi-VN")} VPoint (trên 100k), để em kiểm tra lại rồi báo anh/chị ngay ạ. ` +
      `Anh/chị để lại số điện thoại để anh Hải gọi báo giá chi tiết, hoặc liên hệ trực tiếp anh Hải ` +
      `số ${ADMIN_SUPPORT_PHONE} ạ.`
    );
  }

  const rateLabel = amount >= 10000 ? "92%" : "90%";
  const quoteLine = `Với ${amount.toLocaleString("vi-VN")} VPoint, mức giá hiện tại là ${rateLabel} ạ.`;
  const tail = "Anh/chị đồng ý bán thì cho em biết nhé ạ.";
  const base = previousQuote ? `Dạ giá vẫn chưa thay đổi gì ạ. ${quoteLine}` : quoteLine;
  const deterministic = `${base} ${tail}`;

  try {
    const prompt =
      `Diễn đạt lại ngắn gọn, tự nhiên, lịch sự bằng tiếng Việt đúng nội dung sau. ` +
      `${PRONOUN_RULE} Giữ nguyên số lượng và phần trăm, không thêm số nào khác, không ép khách bán.\n` +
      `${deterministic}\n` +
      `Tin khách: "${text}"`;
    const out = await callGemini(prompt);
    return out && isPriceReplyConsistent(out, amount, rateLabel) ? out : deterministic;
  } catch {
    return deterministic;
  }
}

function buildBuyAnswer(purposeLine) {
  return (
    `${purposeLine} Hiện giá mua VPoint thường là 97%, có thể thay đổi tùy thời điểm ạ. ` +
    `Nếu anh/chị cần thông tin chi tiết giá theo số lượng thì liên hệ trực tiếp anh Hải ` +
    `số ${ADMIN_SUPPORT_PHONE} luôn nhé ạ.`
  );
}

// Trả lời khi khách hỏi giao dịch thế nào. Câu hỏi tiếp theo phụ thuộc vào luồng đang dở.
function buildHowToReply(flow) {
  const base = "Dạ bên em hỗ trợ chuyển khoản trước ạ.";
  if (flow === "VPOINT_SELL_ASK_AMOUNT") {
    return `${base} Anh/chị cho em biết khoảng bao nhiêu VPoint để em báo giá nhé ạ.`;
  }
  if (flow === "VPOINT_PRICE") {
    return `${base} Anh/chị đồng ý bán thì cho em biết nhé ạ.`;
  }
  if (flow === "VPOINT_SELL_PAYMENT") {
    return `${base} Anh/chị gửi giúp em số điện thoại và số tài khoản ngân hàng nhé ạ. ${CONTACT_LINE}`;
  }
  if (flow === "VPOINT_BUY_ASK") {
    return `${base} Anh/chị cho em biết mua để làm gì (xe hay đóng học) nhé ạ.`;
  }
  return withResolution(`${base} ${SIDE_ASK_TEXT}`);
}

// Hỏi phần thông tin thanh toán còn thiếu. Luôn kèm số anh Hải để khách chốt nhanh.
function buildPaymentAsk(text, history) {
  const info = parsePaymentInfo(collectPaymentText(history, text));
  if (info.phone && !info.bank) {
    return (
      "Dạ em đã nhận số điện thoại của anh/chị. Anh/chị gửi thêm giúp em số tài khoản ngân hàng " +
      `và tên chủ tài khoản nhé ạ. ${CONTACT_LINE}`
    );
  }
  if (info.bank && !info.phone) {
    return (
      "Dạ em đã nhận số tài khoản của anh/chị. Anh/chị gửi thêm giúp em số điện thoại nhé ạ. " +
      CONTACT_LINE
    );
  }
  return (
    "Dạ anh/chị chốt bán thì gửi giúp em số điện thoại và số tài khoản ngân hàng " +
    `(kèm tên chủ tài khoản) để em chuyển cho A Hải xử lý nhé ạ. ${CONTACT_LINE}`
  );
}

async function buildGeneralReply(text, history, isFirstMessage, intent) {
  const recent = history
    .slice(-4)
    .map((r) => `Khách: ${r.user_text || ""}\nTrợ lý: ${r.reply_text || ""}`)
    .join("\n");

  const prompt = [
    "Bạn là trợ lý Zalo của A Hải, hỗ trợ khách về VPoint.",
    "Khách có thể viết sai chính tả hoặc không dấu, hãy hiểu đúng ý.",
    "Nói chuyện tự nhiên, thân thiện, ngắn gọn như người thật.",
    "Không ép khách bán điểm, không hỏi dồn dập (tối đa một câu hỏi).",
    "Không tự đưa số điện thoại hay số tài khoản. Không cần hỏi số điện thoại, hệ thống sẽ tự thêm hướng liên hệ ở cuối.",
    PRONOUN_RULE,
    `Ngữ cảnh chủ đề: ${intent} (không nhắc lại nhãn này trong câu trả lời).`,
    isFirstMessage ? `Đây là tin đầu tiên, mở đầu bằng đúng câu: "${GREETING}"` : "",
    recent ? `Ngữ cảnh gần đây:\n${recent}` : "",
    `Tin khách: "${text}"`,
  ]
    .filter(Boolean)
    .join("\n");

  try {
    return (await callGemini(prompt)) || FALLBACK_GENERAL;
  } catch {
    return FALLBACK_GENERAL;
  }
}

function buildBankForwardText(chatId, text) {
  return [
    "[Khách gửi thông tin thanh toán]",
    `• Khách (chat_id): ${chatId}`,
    "• Nội dung khách gửi:",
    String(text || "").slice(0, 1000),
    "",
    "Anh Hải kiểm tra và tiến hành chuyển tiền cho khách.",
  ].join("\n");
}

async function buildReply(intent, { text, history, isFirstMessage, flow, knownAmount }) {
  const withGreeting = (ask) => (isFirstMessage ? `${GREETING}\n\n${ask}` : ask);

  switch (intent) {
    case "MEDIA_RECEIPT":
      return "Dạ em đã nhận ảnh VinClub/tệp đính kèm. Anh/chị cho em biết số VPoint cụ thể để em báo giá nhé ạ.";

    case "VPOINT_SIDE_ASK":
      return withGreeting(SIDE_ASK_TEXT);

    case "VPOINT_SELL_ASK_AMOUNT":
      return withGreeting(ASK_AMOUNT_TEXT);

    case "VPOINT_PRICE":
      return buildPriceReply(text, history, isFirstMessage, knownAmount);

    case "VPOINT_BUY_ASK":
      return withGreeting(ASK_PURPOSE_TEXT);

    case "VPOINT_BUY_CAR":
      return buildBuyAnswer("Em ghi nhận anh/chị cần VPoint để mua xe ạ.");

    case "VPOINT_BUY_SCHOOL":
      return buildBuyAnswer("Em ghi nhận anh/chị cần VPoint để đóng học ạ.");

    case "VPOINT_BUY_OTHER":
      return buildBuyAnswer("Em ghi nhận anh/chị cần mua VPoint ạ.");

    case "VPOINT_HOW_TO":
      return buildHowToReply(flow);

    case "VPOINT_TRANSFER":
      return (
        `Dạ, để chuyển điểm anh/chị vui lòng liên hệ số ${ADMIN_SUPPORT_PHONE} ` +
        `(số Anh Hải hỗ trợ giao dịch) để được hỗ trợ trực tiếp ạ.`
      );

    case "VPOINT_SELL_PAYMENT":
      return buildPaymentAsk(text, history);

    case "VPOINT_BANK_INFO":
      return (
        "Dạ em đã ghi nhận đầy đủ thông tin của anh/chị và chuyển cho A Hải ạ. " +
        `A Hải sẽ liên hệ anh/chị sớm nhất. Anh/chị cũng có thể liên hệ trực tiếp anh Hải số ${ADMIN_SUPPORT_PHONE} nhé ạ.`
      );

    case "VPOINT_CLOSE":
      return (
        "Dạ vâng ạ, khi nào anh/chị cần thì nhắn em nhé. " +
        `Nếu cần gấp, anh/chị liên hệ trực tiếp anh Hải số ${ADMIN_SUPPORT_PHONE} ạ.`
      );

    default:
      return withResolution(await buildGeneralReply(text, history, isFirstMessage, intent));
  }
}

async function handleMessage({ text, chatId, messageId, msgType, hasMedia }) {
  const [isDuplicate, history] = await Promise.all([
    isDuplicateMessage(messageId),
    fetchRecentChatHistory(chatId, 10),
  ]);

  if (isDuplicate) return { duplicate: true };

  const isFirstMessage = history.length === 0;
  const flow = activeFlow(history);
  const knownAmount = extractVPointAmount(text) ?? recentKnownAmount(history);

  let intent = detectIntentByRules(text, hasMedia, history);
  if (!intent) {
    const label = text ? await classifyWithAI(text, history) : "OTHER";
    intent = intentFromAILabel(label, knownAmount);
  }

  const replyText = enforcePronouns(
    await buildReply(intent, { text, history, isFirstMessage, flow, knownAmount })
  );
  const sent = await sendZaloMessage(chatId, replyText);

  // Đã đủ thông tin thanh toán: chuyển toàn bộ thông tin khách đã gửi cho admin.
  if (intent === "VPOINT_BANK_INFO") {
    await forwardToAdmin(buildBankForwardText(chatId, collectPaymentText(history, text)));
  }

  await ensureConversation(chatId);
  await logAndNotify({
    message_id: messageId || null,
    chat_id: chatId,
    intent,
    msg_type: msgType,
    user_text: text || "[MEDIA]",
    reply_text: replyText,
    sent,
  });

  return { intent, sent };
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({ ok: true, service: "zalo-webhook" });
  }

  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  const expectedSecret = (process.env.ZALO_WEBHOOK_SECRET || "").trim();
  if (!expectedSecret) {
    console.error("[Webhook] ZALO_WEBHOOK_SECRET not configured");
    return res.status(500).json({ ok: false, error: "Webhook secret not configured" });
  }

  const receivedSecret = (
    getHeader(req, "x-bot-api-secret-token") ||
    getHeader(req, "x-zalo-webhook-secret") ||
    ""
  ).trim();

  if (receivedSecret !== expectedSecret) {
    console.warn("[Webhook] Secret mismatch");
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const payload = parseJsonBody(req);
  const parsed = extractZaloMessage(payload);

  if (!parsed.chatId) {
    console.log("[Webhook] Ignored payload without chatId, keys:", Object.keys(payload || {}));
    return res.status(200).json({ ok: true, ignored: true, reason: "missing_chat_id" });
  }

  console.log("[Webhook] incoming chatId:", parsed.chatId);

  const adminId = (process.env.ADMIN_CHAT_ID || "").trim();
  if (adminId && parsed.chatId === adminId) {
    return res.status(200).json({ ok: true, ignored: true, reason: "admin" });
  }

  if (!parsed.text && !parsed.hasMedia) {
    console.log("[Webhook] Ignored payload without text/media");
    return res.status(200).json({ ok: true, ignored: true });
  }

  try {
    const result = await handleMessage(parsed);
    return res.status(200).json({ ok: true, ...result });
  } catch (e) {
    // Trả 200 để Zalo không gửi lại liên tục khi lỗi nội bộ. Lỗi đã được ghi log.
    console.error("[Webhook] handler failed:", e?.message || e);
    return res.status(200).json({ ok: true, error: "internal" });
  }
}
