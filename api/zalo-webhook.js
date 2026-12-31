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
// Giá trị đồng của 1 VPoint, dùng để tính số tiền chuyển khoản khi khách mua.
const VPOINT_UNIT_VND =
  Number(process.env.VPOINT_UNIT_VND) > 0 ? Number(process.env.VPOINT_UNIT_VND) : 1;
const BUY_RATE_PCT = 97;
const LARGE_AMOUNT = 100000;

const PRONOUN_RULE =
  'Xưng "em" và gọi khách là "anh/chị". Tuyệt đối không dùng "bạn", "bác", "mình", "tôi".';

const FALLBACK_GENERAL = "Dạ em đã nhận tin nhắn, A Hải sẽ phản hồi anh/chị sớm nhất ạ.";

const SIDE_ASK_TEXT = "Dạ anh/chị đang muốn mua hay bán VPoint ạ?";
const ASK_AMOUNT_TEXT = "Dạ anh/chị đang có khoảng bao nhiêu VPoint ạ?";
const ASK_PURPOSE_TEXT = "Dạ anh/chị đang cần mua VPoint để làm gì ạ, mua xe hay đóng học ạ?";

// Mọi cuộc hội thoại đều kết thúc bằng một hướng xử lý rõ ràng.
const RESOLUTION_LINE =
  `Nếu anh/chị cần hỗ trợ thêm, anh/chị để lại số điện thoại để anh Hải gọi lại tư vấn, ` +
  `hoặc liên hệ trực tiếp anh Hải số ${ADMIN_SUPPORT_PHONE} ạ.`;
const CONTACT_LINE = `Anh/chị cũng có thể liên hệ trực tiếp anh Hải số ${ADMIN_SUPPORT_PHONE} để chốt nhanh ạ.`;

// Trạng thái hội thoại chỉ có hiệu lực trong 2 giờ kể từ tin cuối.
const FLOW_TTL_MS = 2 * 60 * 60 * 1000;

// Các intent là trạng thái đang chờ khách trả lời trong luồng VPoint.
const POINT_FLOWS = new Set([
  "VPOINT_SIDE_ASK",
  "VPOINT_SELL_ASK_AMOUNT",
  "VPOINT_PRICE",
  "VPOINT_SELL_PAYMENT",
  "VPOINT_BUY_ASK",
  "VPOINT_BUY_CAR",
  "VPOINT_BUY_SCHOOL",
  "VPOINT_BUY_OTHER",
  "VPOINT_BUY_ASK_AMOUNT",
  "VPOINT_BUY_PRICE",
]);

// Trạng thái đang chờ khách đưa thông tin (số lượng, mục đích). Mọi tin trả lời đều được xử lý ngay.
const WAITING_FLOWS = new Set([
  "VPOINT_SELL_ASK_AMOUNT",
  "VPOINT_BUY_ASK",
  "VPOINT_BUY_ASK_AMOUNT",
  "VPOINT_BUY_CAR",
  "VPOINT_BUY_SCHOOL",
  "VPOINT_BUY_OTHER",
]);

// Trạng thái thuộc phía bán / phía mua (dùng để nhớ phương án khách đã chốt).
const SELL_STATE = new Set([
  "VPOINT_PRICE",
  "VPOINT_SELL_ASK_AMOUNT",
  "VPOINT_SELL_PAYMENT",
  "FOLLOWUP_1",
]);
const BUY_STATE = new Set([
  "VPOINT_BUY_ASK",
  "VPOINT_BUY_CAR",
  "VPOINT_BUY_SCHOOL",
  "VPOINT_BUY_OTHER",
  "VPOINT_BUY_ASK_AMOUNT",
  "VPOINT_BUY_PRICE",
]);
// Trạng thái đã trả lời mục đích mua.
const BUY_PURPOSE_STATE = new Set([
  "VPOINT_BUY_CAR",
  "VPOINT_BUY_SCHOOL",
  "VPOINT_BUY_OTHER",
  "VPOINT_BUY_ASK_AMOUNT",
  "VPOINT_BUY_PRICE",
]);
// Trạng thái kết thúc: không dùng lại thông tin trước đó.
const END_STATES = new Set(["VPOINT_CLOSE", "VPOINT_BANK_INFO", "FOLLOWUP_2", "FOLLOWUP_30D"]);

const AI_LABEL_HINT = "SELL, BUY, TRANSFER, PRICE, OTHER";

// ---------- Regex ----------

const CANCEL_RE = /\b(thoi|khong ban|khong mua|de sau|huy|khoi)\b/;
const THANKS_RE = /\b(cam on|thanks|thank)\b/;
const CONFIRM_RE =
  /^(ok|oke|okie|okay|vang|duoc|uh|ung|da|chot|chot luon|dong y|ban luon|ban di|ban nha|ban nhe|ban)$/;
const SIDE_SHORT_SELL = /^(toi |minh |em )?ban( luon| di| nhe| nha| a)?$/;
const SIDE_SHORT_BUY = /^(toi |minh |em )?mua( luon| di| nhe| nha| a)?$/;
const BUY_PHRASE_RE = /\b(muon mua|can mua|dinh mua|dat mua|mua them|mua gap|co ban|ban khong|ban sao)\b/;
const SELL_PHRASE_RE = /\b(thanh ly|doi tien|thu mua|ben em mua|muon ban|can ban|dinh ban|ban diem)\b/;
const SELL_CONTEXT_RE = /\b(co mua|mua khong)\b/;
const SELL_WORD_RE = /\bban (\S+)/;
const BARE_MUA_RE = /\bmua\b/;
const CAR_RE = /\bxe\b|vinfast|\bvf\s*\d|\boto\b|\bo to\b/;
const SCHOOL_RE = /\bhoc\b|vinschool|truong|con em|hoc phi|dong hoc/;
const MONEY_Q_RE = /bao nhieu|bao nhiu|\btien\b|chuyen khoan|\bck\b|tra tien|thanh toan/;
const HOWTO_RE = /giao dich|quy trinh|cach giao|chuyen khoan|thanh toan|tra tien|tien ve|\bck\b/;
const OTHER_SERVICE_RE = /vinschool|hoc phi|dong hoc|vinfast|vinmec/;
const TRANSFER_RE = /(chuyen|gui|tang|sang ten)(?: (?:giup|cho|lai))* (\S+)/;

// ---------- Chuẩn hóa và so khớp mờ (chịu sai chính tả, không dấu) ----------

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

// Khoảng cách chỉnh sửa (Levenshtein).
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

// Từ có phải cách viết (đúng hoặc sai) của VPoint / VinClub / điểm không.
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

// Tách số lượng VPoint. Hỗ trợ: "10k", "1.5k", "10,000", "10.000", "10000". Bỏ qua năm 1900-2100.
function extractVPointAmount(text) {
  let t = String(text || "").toLowerCase();

  t = t.replace(/(\d)[.,](?=\d{3}\b)/g, "$1");
  t = t.replace(/,/g, ".");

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

function isExpired(row) {
  const t = new Date(row?.created_at).getTime();
  return !Number.isNaN(t) && Date.now() - t > FLOW_TTL_MS;
}

// Trạng thái đang dở (bỏ qua câu hỏi phụ "giao dịch thế nào").
function activeFlow(history) {
  const rows = Array.isArray(history) ? history : [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (isExpired(r)) return null;
    const it = r?.intent || "";
    if (it === "VPOINT_HOW_TO") continue;
    if (it === "FOLLOWUP_1") return "VPOINT_SELL_ASK_AMOUNT";
    if (END_STATES.has(it)) return null;
    return POINT_FLOWS.has(it) ? it : null;
  }
  return null;
}

// Số lượng VPoint khách đã đưa trong luồng hiện tại (không hỏi lại nếu đã có).
function recentKnownAmount(history) {
  const rows = Array.isArray(history) ? history : [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (isExpired(r)) break;
    const it = r?.intent || "";
    if (END_STATES.has(it) || it === "VPOINT_SELL_PAYMENT") break;
    const amt = extractVPointAmount(r?.user_text || "");
    if (amt !== null) return amt;
  }
  return null;
}

// Phương án khách đã chốt (mua hoặc bán). Không hỏi lại khi đã có.
function confirmedSide(history) {
  const rows = Array.isArray(history) ? history : [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (isExpired(r)) return null;
    const it = r?.intent || "";
    if (END_STATES.has(it) || it === "VPOINT_SIDE_ASK") return null;
    if (SELL_STATE.has(it)) return "SELL";
    if (BUY_STATE.has(it)) return "BUY";
  }
  return null;
}

// Khách đã nói mục đích mua (xe, đóng học, khác) trong phiên hiện tại chưa.
function purposeKnown(history) {
  const rows = Array.isArray(history) ? history : [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (isExpired(r)) return false;
    const it = r?.intent || "";
    if (BUY_PURPOSE_STATE.has(it)) return true;
    if (SELL_STATE.has(it) || END_STATES.has(it) || it === "VPOINT_SIDE_ASK") return false;
  }
  return false;
}

// ---------- Thông tin thanh toán (số điện thoại, số tài khoản) ----------

function collectPaymentText(history, text) {
  const rows = Array.isArray(history) ? history : [];
  const parts = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r?.intent !== "VPOINT_SELL_PAYMENT") break;
    if (isExpired(r)) break;
    parts.unshift(r.user_text || "");
  }
  parts.push(text || "");
  return parts.join(" ");
}

// Số điện thoại (03/05/07/08/09, 10 số) và số tài khoản (6-19 số).
function parsePaymentInfo(text) {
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

function isTransfer(norm) {
  const m = norm.match(TRANSFER_RE);
  return Boolean(m && isPointToken(m[2]));
}

function isConfirmation(norm) {
  const s = norm.replace(/\s+(a|nha|nhe)$/, "").trim();
  return CONFIRM_RE.test(s);
}

// Mục đích mua: chỉ trả về khi chỉ nhắc đến một trong hai (xe hoặc đóng học).
function detectBuyPurpose(norm) {
  const car = CAR_RE.test(norm);
  const school = SCHOOL_RE.test(norm);
  if (car && !school) return "VPOINT_BUY_CAR";
  if (school && !car) return "VPOINT_BUY_SCHOOL";
  return null;
}

// Mua hay bán được nêu rõ trong tin hiện tại.
function explicitSide(ctx) {
  const { raw, norm, pointWord, amount, flow } = ctx;

  if (flow === "VPOINT_SIDE_ASK") {
    if (SIDE_SHORT_SELL.test(norm)) return "SELL";
    if (SIDE_SHORT_BUY.test(norm)) return "BUY";
  }

  const hasContext = pointWord || amount !== null || POINT_FLOWS.has(flow);

  if (hasContext && (BUY_PHRASE_RE.test(norm) || /(có bán|bán không|bán sao|bán cho)/.test(raw))) {
    return "BUY";
  }
  if (SELL_PHRASE_RE.test(norm)) return "SELL";
  if (hasContext && SELL_CONTEXT_RE.test(norm)) return "SELL";

  const m = norm.match(SELL_WORD_RE);
  if (m && (isPointToken(m[1]) || /^\d/.test(m[1]))) return "SELL";

  if (hasContext && BARE_MUA_RE.test(norm)) return "BUY";
  return null;
}

function buildCtx(text, history) {
  const norm = normalizeText(text);
  const amount = extractVPointAmount(text);
  const flow = activeFlow(history);
  return {
    text: String(text || ""),
    raw: String(text || "").toLowerCase(),
    norm,
    history,
    flow,
    amount,
    known: amount ?? recentKnownAmount(history),
    pointWord: hasPointWord(norm),
    cancel: CANCEL_RE.test(norm),
    asksMoney: MONEY_Q_RE.test(norm),
    shortMsg: norm.split(" ").filter(Boolean).length <= 4,
  };
}

// Chọn intent theo phương án mua/bán, dựa trên số lượng và trạng thái hiện có.
function routeBySide(side, ctx) {
  const { norm, known, flow, history, asksMoney } = ctx;

  if (side === "SELL") {
    if (flow === "VPOINT_PRICE" && isConfirmation(norm)) return "VPOINT_SELL_PAYMENT";
    return known !== null ? "VPOINT_PRICE" : "VPOINT_SELL_ASK_AMOUNT";
  }

  // Phía mua
  if (known !== null) return "VPOINT_BUY_PRICE";
  if (asksMoney) return "VPOINT_BUY_ASK_AMOUNT";
  if (flow === "VPOINT_BUY_ASK") {
    const purpose = detectBuyPurpose(norm);
    if (purpose) return purpose;
    if (BUY_PHRASE_RE.test(norm) || BARE_MUA_RE.test(norm)) return "VPOINT_BUY_ASK";
    return "VPOINT_BUY_OTHER";
  }
  if (purposeKnown(history)) return "VPOINT_BUY_ASK_AMOUNT";
  return "VPOINT_BUY_ASK";
}

// Luật từ khóa. Trả về intent nếu khớp, null nếu chưa chắc (để AI phân loại).
function detectIntentByRules(text, history) {
  const ctx = buildCtx(text, history);
  const { norm, flow, cancel, pointWord, amount, asksMoney, shortMsg } = ctx;

  // 1. Chuyển điểm cho người khác
  if (isTransfer(norm)) return "VPOINT_TRANSFER";

  // 2. Khách thoát luồng
  if (cancel && flow) return "VPOINT_CLOSE";

  // 3. Đang thu thông tin thanh toán (đã chốt bán)
  if (flow === "VPOINT_SELL_PAYMENT") {
    const info = parsePaymentInfo(collectPaymentText(history, text));
    return info.complete ? "VPOINT_BANK_INFO" : "VPOINT_SELL_PAYMENT";
  }

  // 4. Khách nói rõ mua hay bán trong tin này
  const explicit = explicitSide(ctx);
  if (explicit) return routeBySide(explicit, ctx);

  // 5. Phương án đã chốt từ trước
  const confirmed = confirmedSide(history);

  // 6. Khách mua hỏi chuyển khoản bao nhiêu (hoặc bán hỏi khi đã có số)
  if (confirmed && asksMoney && (confirmed === "BUY" || ctx.known !== null)) {
    return routeBySide(confirmed, ctx);
  }

  // 7. Hỏi giao dịch thế nào -> trả lời chuyển khoản trước
  if (HOWTO_RE.test(norm) && !OTHER_SERVICE_RE.test(norm) && (pointWord || flow || confirmed)) {
    return "VPOINT_HOW_TO";
  }

  // 8. Cảm ơn khi đang trong luồng -> kết thúc, vẫn cho số anh Hải
  if (flow && THANKS_RE.test(norm)) return "VPOINT_CLOSE";

  // 9. Đang chờ khách trả lời (số lượng, mục đích): xử lý ngay theo phương án đã chốt
  if (confirmed && flow && WAITING_FLOWS.has(flow)) return routeBySide(confirmed, ctx);

  // 10. Câu hỏi dịch vụ khác
  if (/vinschool|hoc phi|dong hoc|bien lai/.test(norm)) return "VINSCHOOL";
  if (/vinfast|voucher xe|mua xe|\bvf\s*\d/.test(norm)) return "VINFAST";
  if (/vinmec|goi kham|kham benh|the suc khoe/.test(norm)) return "VINMEC";
  if (/uy tin|an toan|cach giao dich|quy trinh|chuyen khoan/.test(norm)) return "TRUST_PROCESS";

  // 11. Lead (khách muốn mua, cần gấp, để lại số)
  if (/\bmua\b|can gap|0\d{8,10}/.test(norm)) return "LEAD";

  // 12. Đã chốt phương án và tin liên quan đến điểm, hoặc xác nhận trong luồng
  if (
    confirmed &&
    (pointWord || amount !== null || (flow && shortMsg && isConfirmation(norm)))
  ) {
    return routeBySide(confirmed, ctx);
  }

  // 13. Có nhắc đến điểm hoặc số lượng nhưng chưa rõ mua hay bán: hỏi trước khi báo giá
  if (pointWord || amount !== null) return "VPOINT_SIDE_ASK";

  return null;
}

// ---------- Gọi AI ----------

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

// Nhãn AI -> intent. Mua/bán được đưa vào cùng một luồng xử lý như luật từ khóa.
function intentFromAILabel(label, ctx) {
  if (label === "SELL" || label === "BUY") return routeBySide(label, ctx);
  if (label === "TRANSFER") return "VPOINT_TRANSFER";
  if (label === "PRICE") {
    const confirmed = confirmedSide(ctx.history);
    return confirmed ? routeBySide(confirmed, ctx) : "VPOINT_SIDE_ASK";
  }
  return "GENERAL";
}

async function determineIntent(text, hasMedia, history) {
  if (hasMedia && !text) return "MEDIA_RECEIPT";

  const ruleIntent = detectIntentByRules(text, history);
  if (ruleIntent) return ruleIntent;

  const ctx = buildCtx(text, history);
  const label = await classifyWithAI(text, history);
  return intentFromAILabel(label, ctx);
}

function isPriceReplyConsistent(geminiText, amount, rateLabel) {
  if (!geminiText || !amount) return false;
  if (!geminiText.includes(rateLabel)) return false;
  const numbers = (geminiText.match(/\d[\d.,]*/g) || []).map((n) => n.replace(/[.,]/g, ""));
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

function fmt(n) {
  return Number(n).toLocaleString("vi-VN");
}

// Báo giá bán. Số lượng lấy từ tin hiện tại hoặc từ luồng đang dở, không hỏi lại.
async function buildPriceReply(text, history, isFirstMessage, knownAmount) {
  const amount = extractVPointAmount(text) ?? knownAmount;
  const greeting = isFirstMessage ? `${GREETING}\n\n` : "";

  if (!amount) return greeting + ASK_AMOUNT_TEXT;

  if (amount > LARGE_AMOUNT) {
    return (
      greeting +
      `Dạ với ${fmt(amount)} VPoint (trên 100k), để em kiểm tra lại rồi báo anh/chị ngay ạ. ` +
      `Anh/chị để lại số điện thoại để anh Hải gọi báo giá chi tiết, hoặc liên hệ trực tiếp anh Hải ` +
      `số ${ADMIN_SUPPORT_PHONE} ạ.`
    );
  }

  const rateLabel = amount >= 10000 ? "92%" : "90%";
  const quoteLine = `Với ${fmt(amount)} VPoint, mức giá hiện tại là ${rateLabel} ạ.`;
  const previousQuote = findPreviousPriceQuote(history);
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
    const reply = out && isPriceReplyConsistent(out, amount, rateLabel) ? out : deterministic;
    return greeting + reply;
  } catch {
    return greeting + deterministic;
  }
}

// Báo giá mua: tính số tiền khách chuyển khoản theo giá mua.
function buildBuyQuote(amount) {
  if (amount > LARGE_AMOUNT) {
    return (
      `Dạ với ${fmt(amount)} VPoint (trên 100k), giá mua sẽ tùy số lượng. ` +
      `Anh/chị liên hệ trực tiếp anh Hải số ${ADMIN_SUPPORT_PHONE} để được báo giá chi tiết nhé ạ.`
    );
  }
  const pay = Math.round(((amount * BUY_RATE_PCT) / 100) * VPOINT_UNIT_VND);
  return (
    `Dạ với ${fmt(amount)} VPoint, giá mua hiện tại là ${BUY_RATE_PCT}%, ` +
    `anh/chị chuyển khoản khoảng ${fmt(pay)}đ ạ. Giá có thể thay đổi tùy thời điểm. ` +
    `Nếu cần giá chi tiết theo số lượng, anh/chị liên hệ trực tiếp anh Hải số ${ADMIN_SUPPORT_PHONE} luôn nhé ạ.`
  );
}

// Trả lời mục đích mua khi chưa có số lượng: xác nhận và hỏi số lượng.
function buyPurposeReply(label) {
  const lead = label
    ? `Em ghi nhận anh/chị cần VPoint ${label} ạ.`
    : "Em ghi nhận anh/chị cần mua VPoint ạ.";
  return (
    `${lead} Giá mua hiện tại là ${BUY_RATE_PCT}%. ` +
    "Anh/chị cho em biết khoảng bao nhiêu VPoint để em tính số tiền chuyển khoản nhé ạ."
  );
}

// Trả lời khi khách hỏi giao dịch thế nào. Câu hỏi tiếp theo phụ thuộc vào trạng thái đang dở.
function buildHowToReply(flow) {
  const base = "Dạ bên em hỗ trợ chuyển khoản trước ạ.";
  switch (flow) {
    case "VPOINT_SELL_ASK_AMOUNT":
      return `${base} Anh/chị cho em biết khoảng bao nhiêu VPoint để em báo giá nhé ạ.`;
    case "VPOINT_PRICE":
      return `${base} Anh/chị đồng ý bán thì cho em biết nhé ạ.`;
    case "VPOINT_SELL_PAYMENT":
      return `${base} Anh/chị gửi giúp em số điện thoại và số tài khoản ngân hàng nhé ạ. ${CONTACT_LINE}`;
    case "VPOINT_BUY_ASK":
      return `${base} Anh/chị cho em biết mua để làm gì (xe hay đóng học) nhé ạ.`;
    case "VPOINT_BUY_ASK_AMOUNT":
    case "VPOINT_BUY_CAR":
    case "VPOINT_BUY_SCHOOL":
    case "VPOINT_BUY_OTHER":
      return `${base} Anh/chị cho em biết khoảng bao nhiêu VPoint để em tính số tiền chuyển khoản nhé ạ.`;
    case "VPOINT_BUY_PRICE":
      return `${base} Anh/chị cho em biết số VPoint muốn mua để em tính số tiền chuyển khoản nhé ạ. ${CONTACT_LINE}`;
    default:
      return withResolution(`${base} ${SIDE_ASK_TEXT}`);
  }
}

// Hỏi phần thông tin thanh toán còn thiếu. Luôn kèm số anh Hải.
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

async function buildReply(intent, { text, history, isFirstMessage }) {
  const ctx = buildCtx(text, history);
  const withGreeting = (s) => (isFirstMessage ? `${GREETING}\n\n${s}` : s);

  switch (intent) {
    case "MEDIA_RECEIPT":
      return "Dạ em đã nhận ảnh VinClub/tệp đính kèm. Anh/chị cho em biết số VPoint cụ thể để em báo giá nhé ạ.";

    case "VPOINT_SIDE_ASK":
      return withGreeting(SIDE_ASK_TEXT);

    case "VPOINT_SELL_ASK_AMOUNT":
      return withGreeting(ASK_AMOUNT_TEXT);

    case "VPOINT_PRICE":
      return buildPriceReply(text, history, isFirstMessage, ctx.known);

    case "VPOINT_SELL_PAYMENT":
      return buildPaymentAsk(text, history);

    case "VPOINT_BANK_INFO":
      return (
        "Dạ em đã ghi nhận đầy đủ thông tin của anh/chị và chuyển cho A Hải ạ. " +
        `A Hải sẽ liên hệ anh/chị sớm nhất. Anh/chị cũng có thể liên hệ trực tiếp anh Hải số ${ADMIN_SUPPORT_PHONE} nhé ạ.`
      );

    case "VPOINT_BUY_ASK":
      return withGreeting(ASK_PURPOSE_TEXT);

    case "VPOINT_BUY_CAR":
      return buyPurposeReply("để mua xe");

    case "VPOINT_BUY_SCHOOL":
      return buyPurposeReply("để đóng học");

    case "VPOINT_BUY_OTHER":
      return buyPurposeReply("");

    case "VPOINT_BUY_ASK_AMOUNT":
      return ctx.asksMoney
        ? "Dạ anh/chị muốn chuyển khoản cho khoảng bao nhiêu VPoint để em tính số tiền theo giá mua nhé ạ?"
        : "Dạ anh/chị cho em biết khoảng bao nhiêu VPoint để em báo giá mua nhé ạ?";

    case "VPOINT_BUY_PRICE":
      return withGreeting(buildBuyQuote(ctx.known));

    case "VPOINT_HOW_TO":
      return buildHowToReply(ctx.flow);

    case "VPOINT_TRANSFER":
      return (
        `Dạ, để chuyển điểm anh/chị vui lòng liên hệ số ${ADMIN_SUPPORT_PHONE} ` +
        "(số Anh Hải hỗ trợ giao dịch) để được hỗ trợ trực tiếp ạ."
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
  const intent = await determineIntent(text, hasMedia, history);

  const replyText = enforcePronouns(
    await buildReply(intent, { text, history, isFirstMessage })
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
