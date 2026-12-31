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

// Nhãn Gemini trả về -> intent nội bộ
const AI_LABEL_TO_INTENT = {
  SELL: "VPOINT_PRICE",
  PRICE: "VPOINT_PRICE",
  BUY: "VPOINT_BUY_ASK",
  TRANSFER: "VPOINT_TRANSFER",
  OTHER: "GENERAL",
};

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

function countDigits(text) {
  return String(text || "").replace(/\D/g, "").length;
}

// Tách số lượng VPoint từ tin gốc. Hỗ trợ: "10k", "1.5k", "10,000", "10.000", "10000".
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

// ---------- Nhận diện ý định ----------

// Khách đang muốn chuyển điểm cho người khác.
function isTransfer(norm) {
  const m = norm.match(/(chuyen|gui|tang|sang ten)(?: (?:giup|cho|lai))* (\S+)/);
  return Boolean(m && isPointToken(m[2]));
}

const CANCEL_RE = /\b(thoi|khong ban|khong mua|de sau|huy|khoi)\b/;

// Xác nhận ngắn gọn sau khi bot đã báo giá (ok, chốt, đồng ý...).
function isConfirmation(norm) {
  if (norm.length > 60) return false;
  if (/\b(cam on|thanks|thank)\b/.test(norm)) return false;
  return /\b(dong y|chot|ban luon|ban di|ok|oke|okie|okay|vang|duoc|uh|ung|da)\b/.test(norm);
}

const CAR_RE = /\bxe\b|vinfast|\bvf\s*\d|\boto\b|\bo to\b/;
const SCHOOL_RE = /\bhoc\b|vinschool|truong|con em|hoc phi/;

// Mục đích mua: chỉ trả về khi chỉ nhắc đến một trong hai (xe hoặc đóng học).
function detectBuyPurpose(norm) {
  const car = CAR_RE.test(norm);
  const school = SCHOOL_RE.test(norm);
  if (car && !school) return "VPOINT_BUY_CAR";
  if (school && !car) return "VPOINT_BUY_SCHOOL";
  return null;
}

// Khách hỏi mua VPoint từ shop. Phải có từ liên quan đến điểm.
const BUY_PHRASE_RE =
  /\b(muon mua|can mua|dinh mua|dat mua|mua them|mua gap|mua khong|mua sao|co mua|co ban)\b/;
const BUY_ACCENT_RE = /(có bán|bán không|bán sao|bán cho|có mua|mua không)/;

function isBuyIntent(raw, norm, pointWord) {
  if (!pointWord) return false;
  if (BUY_PHRASE_RE.test(norm)) return true;
  if (BUY_ACCENT_RE.test(raw)) return true;
  // "mua" đứng riêng, không phải "thu mua" hay "bên em mua" (là khách bán).
  if (/(?<!thu )(?<!ben em )\bmua\b/.test(norm)) return true;
  return false;
}

// Khách muốn bán điểm cho shop.
const SELL_PHRASE_RE = /\b(thanh ly|doi tien|thu mua|ben em mua)\b/;

function isSellIntent(raw, norm, pointWord, amount) {
  if (SELL_PHRASE_RE.test(norm)) return true;
  // "bán" có dấu: là động từ bán khi có nhắc điểm hoặc số lượng.
  if (/bán/.test(raw) && (pointWord || amount !== null)) return true;
  // "ban" không dấu: chỉ là động từ bán khi theo sau là từ về điểm hoặc số.
  // Tránh nhầm với "bạn" (bạn đi, bạn có...).
  const m = norm.match(/\bban (\S+)/);
  if (m && (isPointToken(m[1]) || /^\d/.test(m[1]))) return true;
  return false;
}

// Luật từ khóa. Trả về intent nếu khớp, null nếu chưa chắc (để AI phân loại).
function detectIntentByRules(text, hasMedia, history) {
  if (hasMedia && !text) return "MEDIA_RECEIPT";

  const raw = String(text || "").toLowerCase();
  const norm = normalizeText(text);
  const last = history?.[history.length - 1];
  const lastIntent = last?.intent || "";
  const amount = extractVPointAmount(text);
  const pointWord = hasPointWord(norm);

  if (isTransfer(norm)) return "VPOINT_TRANSFER";

  // Đang chờ khách gửi thông tin thanh toán (khách bán điểm).
  if (lastIntent === "VPOINT_SELL_PAYMENT" && !CANCEL_RE.test(norm)) {
    return countDigits(text) >= 9 ? "VPOINT_BANK_INFO" : "VPOINT_SELL_PAYMENT";
  }

  // Đang chờ khách trả lời mục đích mua (xe hay đóng học).
  if (lastIntent === "VPOINT_BUY_ASK" && !CANCEL_RE.test(norm)) {
    const purpose = detectBuyPurpose(norm);
    if (purpose) return purpose;
  }

  // Khách hỏi mua: nếu đã nói mục đích thì trả lời luôn, chưa thì hỏi.
  if (isBuyIntent(raw, norm, pointWord)) {
    return detectBuyPurpose(norm) || "VPOINT_BUY_ASK";
  }

  // Bot vừa báo giá bán (có %), khách xác nhận -> xin thông tin thanh toán.
  const lastQuoted = lastIntent === "VPOINT_PRICE" && /%/.test(last?.reply_text || "");
  if (lastQuoted && amount === null && isConfirmation(norm)) return "VPOINT_SELL_PAYMENT";

  if (isSellIntent(raw, norm, pointWord, amount)) return "VPOINT_PRICE";

  if (pointWord) return "VPOINT_PRICE";

  if (/vinschool|hoc phi|dong hoc|bien lai/.test(norm)) return "VINSCHOOL";
  if (/vinfast|voucher xe|mua xe|\bvf\s*\d/.test(norm)) return "VINFAST";
  if (/vinmec|goi kham|kham benh|the suc khoe/.test(norm)) return "VINMEC";
  if (/uy tin|an toan|cach giao dich|quy trinh|chuyen khoan/.test(norm)) return "TRUST_PROCESS";
  if (/\bgia\b/.test(norm)) return "VPOINT_PRICE";
  if (/\bchot\b|\bmua\b|can gap|0\d{8,10}/.test(norm)) return "LEAD";

  // Khách đang trong luồng báo giá và vừa đưa số lượng.
  if ((lastIntent === "VPOINT_PRICE" || lastIntent === "FOLLOWUP_1") && amount !== null) {
    return "VPOINT_PRICE";
  }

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
    `Chỉ trả về đúng một nhãn trong: SELL, BUY, TRANSFER, PRICE, OTHER.\n` +
    `- SELL: khách có ý định bán/đổi VPoint cho shop (nói gián tiếp cũng tính).\n` +
    `- BUY: khách muốn mua VPoint từ shop.\n` +
    `- TRANSFER: khách muốn chuyển/tặng điểm cho người khác.\n` +
    `- PRICE: khách hỏi giá/tỷ giá nhưng chưa rõ mua hay bán.\n` +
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

async function buildPriceReply(text, history, isFirstMessage) {
  const amount = extractVPointAmount(text);
  const previousQuote = findPreviousPriceQuote(history);

  if (!amount) {
    const ask = "Dạ anh/chị đang có khoảng bao nhiêu VPoint ạ?";
    return isFirstMessage ? `${GREETING}\n\n${ask}` : ask;
  }

  if (amount > 100000) {
    return `Dạ với ${amount.toLocaleString(
      "vi-VN"
    )} VPoint (trên 100k), để em kiểm tra lại rồi báo anh/chị ngay ạ.`;
  }

  const rateLabel = amount >= 10000 ? "92%" : "90%";
  const quoteLine = `Với ${amount.toLocaleString("vi-VN")} VPoint, mức giá hiện tại là ${rateLabel} ạ.`;
  const tail = "Nếu anh/chị muốn bán thì cho em biết nhé ạ.";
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
    "Không tự đưa số điện thoại hay số tài khoản.",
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

async function buildReply(intent, { text, history, isFirstMessage }) {
  switch (intent) {
    case "MEDIA_RECEIPT":
      return "Dạ em đã nhận ảnh VinClub/tệp đính kèm. Anh/chị cho em biết số VPoint cụ thể để em báo giá nhé ạ.";

    case "VPOINT_PRICE":
      return buildPriceReply(text, history, isFirstMessage);

    case "VPOINT_BUY_ASK": {
      const ask = "Dạ anh/chị đang cần mua VPoint để làm gì ạ, mua xe hay đóng học ạ?";
      return isFirstMessage ? `${GREETING}\n\n${ask}` : ask;
    }

    case "VPOINT_BUY_CAR":
      return buildBuyAnswer("Em ghi nhận anh/chị cần VPoint để mua xe ạ.");

    case "VPOINT_BUY_SCHOOL":
      return buildBuyAnswer("Em ghi nhận anh/chị cần VPoint để đóng học ạ.");

    case "VPOINT_TRANSFER":
      return (
        `Dạ, để chuyển điểm anh/chị vui lòng liên hệ số ${ADMIN_SUPPORT_PHONE} ` +
        `(số Anh Hải hỗ trợ giao dịch) để được hỗ trợ trực tiếp ạ.`
      );

    case "VPOINT_SELL_PAYMENT":
      return (
        "Dạ vâng ạ. Anh/chị gửi giúp em số điện thoại và số tài khoản ngân hàng " +
        "(kèm tên chủ tài khoản) để em chuyển cho A Hải xử lý thanh toán nhé ạ."
      );

    case "VPOINT_BANK_INFO":
      return "Dạ em đã ghi nhận thông tin của anh/chị và chuyển cho A Hải ạ. A Hải sẽ liên hệ anh/chị để hoàn tất sớm nhất nhé.";

    default:
      return buildGeneralReply(text, history, isFirstMessage, intent);
  }
}

async function handleMessage({ text, chatId, messageId, msgType, hasMedia }) {
  const [isDuplicate, history] = await Promise.all([
    isDuplicateMessage(messageId),
    fetchRecentChatHistory(chatId, 10),
  ]);

  if (isDuplicate) return { duplicate: true };

  const isFirstMessage = history.length === 0;

  let intent = detectIntentByRules(text, hasMedia, history);
  if (!intent) {
    const label = text ? await classifyWithAI(text, history) : "OTHER";
    intent = AI_LABEL_TO_INTENT[label] || "GENERAL";
  }

  const replyText = enforcePronouns(
    await buildReply(intent, { text, history, isFirstMessage })
  );
  const sent = await sendZaloMessage(chatId, replyText);

  // Khách vừa gửi thông tin thanh toán: chuyển nguyên văn cho admin.
  if (intent === "VPOINT_BANK_INFO") {
    await forwardToAdmin(buildBankForwardText(chatId, text));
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
