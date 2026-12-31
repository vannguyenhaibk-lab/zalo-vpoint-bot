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
// Giá trị đồng của 1 VPoint, dùng để tính số tiền chuyển khoản.
const VPOINT_UNIT_VND =
  Number(process.env.VPOINT_UNIT_VND) > 0 ? Number(process.env.VPOINT_UNIT_VND) : 1;
const BUY_RATE_PCT = 97;
const LARGE_AMOUNT = 100000;
const FLOW_TTL_MS = 2 * 60 * 60 * 1000;

const PRONOUN_RULE =
  'Xưng "em" và gọi khách là "anh/chị". Tuyệt đối không dùng "bạn", "bác", "mình", "tôi".';

const FALLBACK_GENERAL = "Dạ em đã nhận tin nhắn, A Hải sẽ phản hồi anh/chị sớm nhất ạ.";

const SIDE_ASK_TEXT = "Dạ anh/chị đang muốn mua hay bán VPoint ạ?";
const ASK_AMOUNT_TEXT = "Dạ anh/chị đang có khoảng bao nhiêu VPoint ạ?";
const ASK_PURPOSE_TEXT = "Dạ anh/chị đang cần mua VPoint để làm gì ạ, mua xe hay đóng học ạ?";
const CONTACT_LINE = `Anh/chị cũng có thể liên hệ trực tiếp anh Hải số ${ADMIN_SUPPORT_PHONE} để chốt nhanh ạ.`;
const RESOLUTION_LINE =
  `Nếu anh/chị cần hỗ trợ thêm, anh/chị để lại số điện thoại để anh Hải gọi lại tư vấn, ` +
  `hoặc liên hệ trực tiếp anh Hải số ${ADMIN_SUPPORT_PHONE} ạ.`;

// Trạng thái hội thoại suy ra từ intent đã lưu của bot: [stage, phía giao dịch].
const STAGE_OF = {
  VPOINT_SIDE_ASK: ["SIDE_ASK", null],
  VPOINT_SELL_ASK_AMOUNT: ["SELL_ASK_AMOUNT", "SELL"],
  FOLLOWUP_1: ["SELL_ASK_AMOUNT", "SELL"],
  VPOINT_PRICE: ["SELL_QUOTE", "SELL"],
  VPOINT_SELL_PAYMENT: ["SELL_PAYMENT", "SELL"],
  VPOINT_BUY_ASK: ["BUY_ASK", "BUY"],
  VPOINT_BUY_CAR: ["BUY_PURPOSE", "BUY"],
  VPOINT_BUY_SCHOOL: ["BUY_PURPOSE", "BUY"],
  VPOINT_BUY_OTHER: ["BUY_PURPOSE", "BUY"],
  VPOINT_BUY_ASK_AMOUNT: ["BUY_ASK_AMOUNT", "BUY"],
  VPOINT_BUY_PRICE: ["BUY_QUOTE", "BUY"],
};

// Các intent kết thúc luồng.
const END_INTENTS = new Set(["VPOINT_CLOSE", "VPOINT_BANK_INFO", "FOLLOWUP_2", "FOLLOWUP_30D"]);

// Các intent thuộc cùng một luồng bán, dùng để gom số điện thoại, tài khoản đã gửi trước đó.
const PAYMENT_WINDOW = new Set([
  "VPOINT_SELL_PAYMENT",
  "VPOINT_PRICE",
  "VPOINT_SELL_ASK_AMOUNT",
  "VPOINT_SIDE_ASK",
  "VPOINT_HOW_TO",
  "VPOINT_CONTACT_ONLY",
  "FOLLOWUP_1",
]);

const AI_LABEL_HINT = "SELL, BUY, TRANSFER, PRICE, OTHER";

// Số điện thoại: (+84 hoặc 0) + 9 số, cho phép khoảng trắng, dấu chấm, gạch giữa các số.
const PHONE_CAND_RE = /(?<!\d)(?:\+?84|0)\d(?:[\s.\-]?\d){8}(?!\d)/g;
// Số tài khoản: dãy số liền nhau từ 6 đến 19 chữ số.
const ACCOUNT_CAND_RE = /(?<!\d)\d{6,19}(?!\d)/g;

// Danh sách ngân hàng (đã bỏ dấu, chữ thường). Mỗi ngân hàng có các cách viết phổ biến.
const BANKS = [
  { name: "Vietcombank", aliases: ["vietcombank", "vcb"] },
  { name: "VietinBank", aliases: ["vietinbank", "viettinbank", "ctg"] },
  { name: "BIDV", aliases: ["bidv"] },
  { name: "Agribank", aliases: ["agribank", "agri bank"] },
  { name: "Techcombank", aliases: ["techcombank", "techcom", "tcb"] },
  { name: "MB Bank", aliases: ["mb bank", "mbbank", "quan doi"] },
  { name: "ACB", aliases: ["acb"] },
  { name: "VPBank", aliases: ["vpbank", "vp bank"] },
  { name: "TPBank", aliases: ["tpbank", "tp bank"] },
  { name: "Sacombank", aliases: ["sacombank", "stb"] },
  { name: "VIB", aliases: ["vib"] },
  { name: "SHB", aliases: ["shb"] },
  { name: "HDBank", aliases: ["hdbank"] },
  { name: "OCB", aliases: ["ocb"] },
  { name: "MSB", aliases: ["msb", "maritime bank"] },
  { name: "SeABank", aliases: ["seabank"] },
  { name: "Eximbank", aliases: ["eximbank", "eib"] },
  { name: "LienVietPostBank", aliases: ["lienvietpostbank", "lienviet post bank", "lpb"] },
  { name: "BacABank", aliases: ["bacabank", "bac a bank"] },
  { name: "NamABank", aliases: ["namabank", "nam a bank"] },
  { name: "PVcomBank", aliases: ["pvcombank", "pvcom bank"] },
  { name: "Kienlongbank", aliases: ["kienlongbank", "kienlong bank"] },
  { name: "SaigonBank", aliases: ["saigonbank"] },
  { name: "Woori", aliases: ["woori"] },
  { name: "Shinhan", aliases: ["shinhan"] },
  { name: "HSBC", aliases: ["hsbc"] },
  { name: "CIMB", aliases: ["cimb"] },
  { name: "Public Bank", aliases: ["public bank"] },
];

// ---------- Regex (đã bỏ dấu) ----------

const CANCEL_RE = /\b(thoi|de sau|huy|khoi|khong ban nua|khong mua nua)\b/;
const THANKS_RE = /\b(cam on|thanks|thank)\b/;
const CONFIRM_RE =
  /\b(ok|oke|okie|okay|vang|duoc|uh|ung|dong y|chot|chot luon|ban luon|ban di|ban nha|ban nhe|yes)\b|^ban$/;
const NEG_RE = /\b(khong|chua)\b/;

// Khách bán: các cách nói rõ ràng.
const SELL_STRONG_RE =
  /\b(thu mua|ben em mua|mua khong|co mua|doi tien|thanh ly|muon ban|can ban|dinh ban|toi ban|minh ban|em ban)\b/g;
// "ban diem", "ban 15k": động từ bán đi kèm điểm hoặc số (không tính "co ban").
const SELL_WORD_RE = /(?<!co )\bban (\S+)/g;

// Khách mua: các cách nói rõ ràng.
const BUY_STRONG_RE =
  /\b(muon mua|can mua|dinh mua|dat mua|mua them|mua gap|co ban|ban khong|ban sao)\b/g;
// "ban cho toi": shop bán cho khách (khách mua).
const BUY_TO_ME_RE = /(?<!(toi|minh|em) )\bban cho (toi|minh|em)\b/g;
// "mua" đứng riêng, không phải "thu mua", "bên em mua", "mua không", "có mua".
const BARE_MUA_RE = /(?<!thu |ben em |co )\bmua\b(?! khong)/g;

const SIDE_SHORT_SELL = /^(toi |minh |em )?ban( luon| di| nhe| nha| a)?$/;
const SIDE_SHORT_BUY = /^(toi |minh |em )?mua( luon| di| nhe| nha| a)?$/;

const BUY_WORD_RE = /\bmua\b/;
const CAR_RE = /\bxe\b|vinfast|\bvf\s*\d|\boto\b|\bo to\b/;
const SCHOOL_RE = /\bhoc\b|vinschool|truong|con em|hoc phi|dong hoc/;
const MONEY_Q_RE = /bao nhieu|bao nhiu|\btien\b/;
const HOW_RE = /giao dich|quy trinh|cach|lam sao|the nao|hinh thuc|chuyen truoc|tra truoc|thanh toan/;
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

function countDigits(text) {
  return String(text || "").replace(/\D/g, "").length;
}

function wordCount(norm) {
  return norm.split(" ").filter(Boolean).length;
}

function fmt(n) {
  return Number(n).toLocaleString("vi-VN");
}

// ---------- Số điện thoại, số tài khoản, tên ngân hàng ----------

function isValidPhone(d) {
  return /^(0[35789]\d{8}|84[35789]\d{8})$/.test(d);
}

// Tìm tên ngân hàng trong đoạn văn (không phân biệt hoa thường, có dấu hay không).
function detectBankName(text) {
  const norm = normalizeText(text);
  if (!norm) return null;
  const padded = ` ${norm} `;
  for (const bank of BANKS) {
    for (const alias of bank.aliases) {
      if (padded.includes(` ${alias} `)) return bank.name;
    }
  }
  return null;
}

// Tách số điện thoại, số tài khoản và tên ngân hàng từ một đoạn văn.
// - Số điện thoại: lấy số hợp lệ cuối cùng (khách có thể gửi lại số mới).
// - Số tài khoản: lấy dãy số 6-19 chữ số cuối cùng, bỏ qua số trùng số VPoint.
// - forceAccount: luôn tìm số tài khoản (dùng trong bước thu thông tin thanh toán).
function extractContact(text, { excludeAmount = null, forceAccount = false } = {}) {
  const s = String(text || "");

  let phone = null;
  for (const m of s.matchAll(PHONE_CAND_RE)) {
    const d = m[0].replace(/\D/g, "");
    if (isValidPhone(d)) phone = d;
  }

  // Bỏ các số điện thoại hợp lệ khỏi đoạn văn để không nhầm thành số tài khoản hay số VPoint.
  const stripped0 = s.replace(PHONE_CAND_RE, (m) =>
    isValidPhone(m.replace(/\D/g, "")) ? " " : m
  );

  const bankName = detectBankName(s);
  const allowAccount = forceAccount || Boolean(phone) || Boolean(bankName);

  let account = null;
  let accountMatch = null;
  if (allowAccount) {
    for (const m of stripped0.matchAll(ACCOUNT_CAND_RE)) {
      const d = m[0];
      if (excludeAmount !== null && d === String(excludeAmount)) continue;
      account = d;
      accountMatch = m;
    }
  }

  const stripped = accountMatch
    ? stripped0.slice(0, accountMatch.index) + " " + stripped0.slice(accountMatch.index + accountMatch[0].length)
    : stripped0;

  return {
    phone,
    account,
    bankName,
    stripped,
    hasPhone: Boolean(phone),
    hasAccount: Boolean(account),
    hasBankName: Boolean(bankName),
    complete: Boolean(phone && account && bankName),
  };
}

// ---------- Trạng thái hội thoại ----------

function isExpired(row) {
  const t = new Date(row?.created_at).getTime();
  return !Number.isNaN(t) && Date.now() - t > FLOW_TTL_MS;
}

// Suy ra trạng thái từ các tin bot đã gửi trong 2 giờ gần nhất.
function deriveState(history) {
  const rows = Array.isArray(history) ? history : [];
  const st = { active: false, stage: null, side: null, amount: null, purposeKnown: false };
  let sideSet = false;

  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (isExpired(r)) break;
    const it = r?.intent || "";
    if (END_INTENTS.has(it)) break;

    const map = STAGE_OF[it];
    if (!map) continue;

    if (!st.active) {
      st.active = true;
      st.stage = map[0];
    }
    if (!sideSet && map[1]) {
      st.side = map[1];
      sideSet = true;
    }
    if (map[0] === "BUY_PURPOSE") st.purposeKnown = true;

    // Không lấy số từ tin thanh toán (số tài khoản, số điện thoại).
    if (st.amount === null && it !== "VPOINT_SELL_PAYMENT") {
      const a = extractVPointAmount(r.user_text || "");
      if (a !== null) st.amount = a;
    }
  }
  return st;
}

// Gom các tin khách trong cùng luồng bán (kể cả tin số điện thoại gửi sớm), cộng tin hiện tại.
function collectPaymentText(history, text) {
  const rows = Array.isArray(history) ? history : [];
  const parts = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (isExpired(r)) break;
    if (!PAYMENT_WINDOW.has(r?.intent || "")) break;
    parts.unshift(r.user_text || "");
  }
  parts.push(text || "");
  return parts.join(" ");
}

// Thông tin thanh toán đã có trong cả luồng (kể cả tin trước đó và tin hiện tại).
function contactFrom(history, text, amount) {
  return extractContact(collectPaymentText(history, text), {
    excludeAmount: amount,
    forceAccount: true,
  });
}

// Giá bán áp dụng cho số VPoint (92% từ 10k, 90% dưới 10k).
function sellRatePct(amount) {
  return amount >= 10000 ? 92 : 90;
}

// ---------- Xác định mua / bán ----------

function lastIndexOfRe(norm, re) {
  let idx = -1;
  for (const m of norm.matchAll(re)) idx = m.index;
  return idx;
}

function sellWordIndex(norm) {
  let idx = -1;
  for (const m of norm.matchAll(SELL_WORD_RE)) {
    const tok = m[1];
    if (isPointToken(tok) || /^\d/.test(tok)) idx = m.index;
  }
  return idx;
}

// Mua hay bán được nêu rõ trong tin hiện tại. Nếu có cả hai, lấy cách nói sau cùng (đổi ý).
function detectExplicitSide(norm, contextOK, stage) {
  if (stage === "SIDE_ASK") {
    if (SIDE_SHORT_SELL.test(norm)) return "SELL";
    if (SIDE_SHORT_BUY.test(norm)) return "BUY";
  }
  if (!contextOK) return null;

  const sellIdx = Math.max(lastIndexOfRe(norm, SELL_STRONG_RE), sellWordIndex(norm));
  const buyIdx = Math.max(
    lastIndexOfRe(norm, BUY_STRONG_RE),
    lastIndexOfRe(norm, BUY_TO_ME_RE),
    lastIndexOfRe(norm, BARE_MUA_RE)
  );
  if (sellIdx < 0 && buyIdx < 0) return null;
  return buyIdx > sellIdx ? "BUY" : "SELL";
}

function isConfirm(norm) {
  return CONFIRM_RE.test(norm) && !NEG_RE.test(norm);
}

// Mục đích mua: chỉ nhận khi chỉ nhắc đến một trong hai (xe hoặc đóng học).
function detectBuyPurpose(norm) {
  const car = CAR_RE.test(norm);
  const school = SCHOOL_RE.test(norm);
  if (car && !school) return "VPOINT_BUY_CAR";
  if (school && !car) return "VPOINT_BUY_SCHOOL";
  return null;
}

function serviceIntent(norm) {
  if (/vinschool|hoc phi|bien lai/.test(norm)) return "VINSCHOOL";
  if (/vinfast|voucher xe|\bvf\s*\d/.test(norm)) return "VINFAST";
  if (/vinmec|goi kham|kham benh|the suc khoe/.test(norm)) return "VINMEC";
  if (/uy tin|an toan|cach giao dich/.test(norm)) return "TRUST_PROCESS";
  return null;
}

// Chọn intent theo phía giao dịch (mua/bán), số lượng và bước đang dở.
function routeSide(side, c) {
  if (side === "SELL") {
    if (c.known === null) return "VPOINT_SELL_ASK_AMOUNT";
    if (c.stage === "SELL_QUOTE" && c.amountNow === null && isConfirm(c.norm)) {
      return "VPOINT_SELL_PAYMENT";
    }
    return "VPOINT_PRICE";
  }

  // Phía mua
  if (c.known !== null) return "VPOINT_BUY_PRICE";
  if (c.asksMoney) return "VPOINT_BUY_ASK_AMOUNT";

  const purpose = detectBuyPurpose(c.norm);
  if (purpose) return purpose;

  if (c.stage === "BUY_ASK") {
    return !BUY_WORD_RE.test(c.norm) && wordCount(c.norm) <= 8
      ? "VPOINT_BUY_OTHER"
      : "VPOINT_BUY_ASK";
  }
  if (c.purposeKnown || c.stage === "BUY_PURPOSE") return "VPOINT_BUY_ASK_AMOUNT";
  return "VPOINT_BUY_ASK";
}

function isTransfer(norm) {
  const m = norm.match(TRANSFER_RE);
  return Boolean(m && isPointToken(m[2]));
}

// Quyết định intent cho tin hiện tại.
async function determineIntent(text, hasMedia, history) {
  if (hasMedia && !text) return { intent: "MEDIA_RECEIPT", side: null, stage: null, known: null };

  const st = deriveState(history);
  const norm = normalizeText(text);
  const sellPaymentStage = st.active && st.stage === "SELL_PAYMENT";

  // Tách số điện thoại / tài khoản / ngân hàng trước, để không nhầm với số VPoint.
  const contact = extractContact(text, {
    excludeAmount: st.amount,
    forceAccount: sellPaymentStage,
  });
  const contactNow = contact.hasPhone || contact.hasAccount || contact.hasBankName;
  const amountNow = extractVPointAmount(contact.stripped);

  const known = amountNow ?? st.amount;
  const pointWord = hasPointWord(norm);
  const contextOK = pointWord || amountNow !== null || st.active;
  const explicit = detectExplicitSide(norm, contextOK, st.stage);
  const sideNow = explicit ?? (st.active ? st.side : null);
  const sameSide = Boolean(sideNow) && sideNow === st.side;
  const stage = sameSide ? st.stage : null;
  const purposeKnown = sameSide && st.purposeKnown;
  const asksMoney = MONEY_Q_RE.test(norm);

  const out = (intent, side = sideNow) => ({
    intent,
    side,
    stage: st.stage,
    known,
    asksMoney,
  });

  if (isTransfer(norm)) return out("VPOINT_TRANSFER");

  if (st.active && !explicit && CANCEL_RE.test(norm)) return out("VPOINT_CLOSE");
  if (
    st.active &&
    !explicit &&
    !pointWord &&
    amountNow === null &&
    !contactNow &&
    THANKS_RE.test(norm)
  ) {
    return out("VPOINT_CLOSE");
  }

  if (HOW_RE.test(norm) && !asksMoney && countDigits(text) < 6 && !OTHER_SERVICE_RE.test(norm)) {
    return out("VPOINT_HOW_TO");
  }

  // Khách gửi số điện thoại / tài khoản / tên ngân hàng trong luồng bán:
  // ghi nhận ngay (kể cả khi chưa nói "ok"), sau đó hỏi phần còn thiếu.
  if (contactNow && sideNow === "SELL") {
    const info = contactFrom(history, text, known);
    const complete = info.complete && known !== null;
    return out(complete ? "VPOINT_BANK_INFO" : "VPOINT_SELL_PAYMENT");
  }

  // Khách chỉ gửi số điện thoại, chưa rõ mua hay bán: ghi nhận và hỏi mua hay bán.
  if (contactNow && !sideNow && contact.hasPhone) return out("VPOINT_CONTACT_ONLY", null);

  // Đang thu thông tin thanh toán và khách đưa số VPoint mới: báo giá lại.
  if (sellPaymentStage && sideNow === "SELL" && amountNow !== null && amountNow !== st.amount) {
    return out("VPOINT_PRICE");
  }

  // Đang thu thông tin thanh toán nhưng tin không có thông tin mới: nhắc phần còn thiếu.
  if (sellPaymentStage && sideNow === "SELL" && amountNow === null) {
    return out("VPOINT_SELL_PAYMENT");
  }

  if (sideNow) {
    if (!explicit && !pointWord && amountNow === null && st.stage !== "BUY_ASK") {
      const svc = serviceIntent(norm);
      if (svc) return out(svc);
    }
    const c = { norm, known, amountNow, stage, purposeKnown, asksMoney };
    return out(routeSide(sideNow, c));
  }

  // Chưa rõ mua hay bán.
  if (pointWord || amountNow !== null) return out("VPOINT_SIDE_ASK", null);

  const svc = serviceIntent(norm);
  if (svc) return out(svc, null);

  if (/\bchot\b|can gap/.test(norm)) return out("LEAD", null);

  // Luật không khớp: nhờ AI phân loại.
  const label = await classifyWithAI(text, history);
  if (label === "SELL" || label === "BUY") {
    const c = { norm, known, amountNow, stage: null, purposeKnown: false, asksMoney };
    return out(routeSide(label, c), label);
  }
  if (label === "TRANSFER") return out("VPOINT_TRANSFER", null);
  if (label === "PRICE") return out("VPOINT_SIDE_ASK", null);
  return out("GENERAL", null);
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

// ---------- Báo cáo cho anh Hải ----------

// Khi khách gửi thêm thông tin (số điện thoại, tên ngân hàng, số tài khoản): gửi ngay phần mới.
function buildNewContactNotes(chatId, history, text, amount, intent) {
  const prev = extractContact(collectPaymentText(history, ""), {
    excludeAmount: amount,
    forceAccount: true,
  });
  const cur = extractContact(collectPaymentText(history, text), {
    excludeAmount: amount,
    forceAccount: true,
  });

  const fields = [];
  if (cur.hasPhone && cur.phone !== prev.phone) fields.push(`• Số điện thoại: ${cur.phone}`);
  if (cur.hasBankName && cur.bankName !== prev.bankName) {
    fields.push(`• Ngân hàng: ${cur.bankName}`);
  }
  if (cur.hasAccount && cur.account !== prev.account) {
    fields.push(`• Số tài khoản: ${cur.account}`);
  }
  if (fields.length === 0) return [];

  const title =
    intent === "VPOINT_CONTACT_ONLY"
      ? "[Khách gửi số điện thoại]"
      : "[Khách gửi thông tin thanh toán]";

  return [
    [
      title,
      `• Khách (chat_id): ${chatId}`,
      amount ? `• Số VPoint đang bán: ${fmt(amount)}` : "• Số VPoint: chưa rõ",
      ...fields,
      "Anh Hải lưu ý để chuẩn bị giao dịch.",
    ].join("\n"),
  ];
}

// Báo cáo tổng kết khi khách đã đủ số điện thoại, tên ngân hàng, số tài khoản và số VPoint.
function buildSettlementReport(chatId, history, text, amount) {
  const all = collectPaymentText(history, text);
  const info = contactFrom(history, text, amount);
  const hasAmount = amount !== null && amount !== undefined;
  const big = hasAmount && amount > LARGE_AMOUNT;
  const rate = hasAmount && !big ? sellRatePct(amount) : null;
  const payout = rate ? Math.round(((amount * rate) / 100) * VPOINT_UNIT_VND) : null;

  return [
    "[Báo cáo giao dịch BÁN VPoint]",
    `• Khách (chat_id): ${chatId}`,
    `• Số điện thoại: ${info.phone || "chưa có"}`,
    `• Ngân hàng: ${info.bankName || "chưa có"}`,
    `• Số tài khoản: ${info.account || "chưa có"}`,
    `• Số VPoint: ${hasAmount ? fmt(amount) : "chưa rõ, cần xác nhận lại"}`,
    `• Giá bán: ${rate ? `${rate}%` : big ? "trên 100k, anh Hải báo giá riêng" : "chưa rõ"}`,
    `• Số tiền dự kiến chuyển: ${payout !== null ? `${fmt(payout)}đ` : "anh Hải báo giá"}`,
    "• Nội dung khách gửi:",
    all.slice(0, 500),
    "",
    "Anh Hải kiểm tra và tiến hành chuyển tiền cho khách.",
  ].join("\n");
}

// ---------- Nội dung trả lời ----------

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

// Báo giá bán (câu cố định, không đổi số).
function sellQuote(amount, history) {
  if (!amount) return ASK_AMOUNT_TEXT;
  if (amount > LARGE_AMOUNT) {
    return (
      `Dạ với ${fmt(amount)} VPoint (trên 100k), để em kiểm tra lại rồi báo anh/chị ngay ạ. ` +
      `Anh/chị để lại số điện thoại để anh Hải gọi báo giá chi tiết, hoặc liên hệ trực tiếp anh Hải ` +
      `số ${ADMIN_SUPPORT_PHONE} ạ.`
    );
  }
  const quote = `Với ${fmt(amount)} VPoint, mức giá hiện tại là ${sellRatePct(amount)}% ạ.`;
  const prefix = findPreviousPriceQuote(history) ? "Dạ giá vẫn chưa thay đổi gì ạ. " : "Dạ ";
  return `${prefix}${quote} Anh/chị đồng ý bán thì cho em biết nhé ạ.`;
}

// Báo giá mua: số tiền khách chuyển khoản theo giá mua.
function buyQuote(amount) {
  if (!amount) return ASK_AMOUNT_TEXT;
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

// Xác nhận mục đích mua và hỏi số lượng (chưa có số).
function purposeAck(label) {
  const lead = label
    ? `Em ghi nhận anh/chị cần VPoint ${label} ạ.`
    : "Em ghi nhận anh/chị cần mua VPoint ạ.";
  return (
    `${lead} Giá mua hiện tại là ${BUY_RATE_PCT}%. ` +
    "Anh/chị cho em biết khoảng bao nhiêu VPoint để em tính số tiền chuyển khoản nhé ạ."
  );
}

function buyAmountAsk(asksMoney) {
  return asksMoney
    ? `Dạ anh/chị cho em biết khoảng bao nhiêu VPoint để em tính số tiền chuyển khoản theo giá mua ${BUY_RATE_PCT}% nhé ạ?`
    : "Dạ anh/chị cho em biết khoảng bao nhiêu VPoint để em báo giá mua nhé ạ?";
}

// Câu hỏi tiếp theo còn thiếu, theo phía và bước đang dở.
function nextQuestion(side, stage, known) {
  if (!side) return SIDE_ASK_TEXT;
  if (side === "SELL") {
    if (known === null) return ASK_AMOUNT_TEXT;
    if (stage === "SELL_PAYMENT") {
      return `Anh/chị gửi giúp em số điện thoại, tên ngân hàng và số tài khoản nhé ạ. ${CONTACT_LINE}`;
    }
    return "Anh/chị đồng ý bán thì cho em biết nhé ạ.";
  }
  if (stage === "BUY_ASK") return ASK_PURPOSE_TEXT;
  if (known === null) {
    return "Anh/chị cho em biết khoảng bao nhiêu VPoint để em tính số tiền chuyển khoản nhé ạ.";
  }
  return "Anh/chị cần thêm gì cứ nhắn em nhé ạ.";
}

// Hỏi phần thông tin thanh toán còn thiếu (số VPoint, số điện thoại, tên ngân hàng, số tài khoản).
function paymentAsk(text, history, known) {
  const info = contactFrom(history, text, known);

  const received = [];
  if (info.hasPhone) received.push("số điện thoại");
  if (info.hasBankName) received.push(`tên ngân hàng ${info.bankName}`);
  if (info.hasAccount) received.push("số tài khoản");

  const missing = [];
  if (known === null) missing.push("số VPoint muốn bán");
  if (!info.hasPhone) missing.push("số điện thoại");
  if (!info.hasBankName) missing.push("tên ngân hàng");
  if (!info.hasAccount) missing.push("số tài khoản");

  if (received.length === 0) {
    return (
      `Dạ anh/chị chốt bán thì gửi giúp em ${missing.join(", ")} ` +
      `(kèm tên chủ tài khoản) để em chuyển cho A Hải xử lý nhé ạ. ${CONTACT_LINE}`
    );
  }

  return (
    `Dạ em đã nhận ${received.join(", ")} và gửi cho anh Hải rồi ạ. ` +
    `Anh/chị gửi thêm giúp em ${missing.join(", ")} nhé ạ. ${CONTACT_LINE}`
  );
}

async function buildGeneralReply(text, history, isFirst, intent) {
  const recent = history
    .slice(-4)
    .map((r) => `Khách: ${r.user_text || ""}\nTrợ lý: ${r.reply_text || ""}`)
    .join("\n");

  const prompt = [
    "Bạn là trợ lý Zalo của A Hải, hỗ trợ khách về VPoint.",
    "Khách có thể viết sai chính tả hoặc không dấu, hãy hiểu đúng ý.",
    "Nói chuyện tự nhiên, thân thiện, ngắn gọn. Không ép khách bán điểm, tối đa một câu hỏi.",
    "Không tự đưa số điện thoại hay số tài khoản.",
    PRONOUN_RULE,
    `Chủ đề: ${intent}.`,
    isFirst ? `Mở đầu bằng đúng câu: "${GREETING}"` : "",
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

async function buildReply(r, { text, history, isFirst }) {
  const g = (s) => (isFirst ? `${GREETING}\n\n${s}` : s);

  switch (r.intent) {
    case "MEDIA_RECEIPT":
      return "Dạ em đã nhận ảnh VinClub/tệp đính kèm. Anh/chị cho em biết số VPoint cụ thể để em báo giá nhé ạ.";

    case "VPOINT_CONTACT_ONLY":
      return g(
        "Dạ em đã ghi nhận số điện thoại của anh/chị và gửi cho anh Hải rồi ạ. " +
          "Anh/chị đang muốn mua hay bán VPoint ạ?"
      );

    case "VPOINT_SIDE_ASK":
      return g(SIDE_ASK_TEXT);

    case "VPOINT_SELL_ASK_AMOUNT":
      return g(ASK_AMOUNT_TEXT);

    case "VPOINT_PRICE":
      return g(sellQuote(r.known, history));

    case "VPOINT_SELL_PAYMENT":
      return paymentAsk(text, history, r.known);

    case "VPOINT_BANK_INFO":
      return (
        "Dạ em đã ghi nhận đầy đủ thông tin của anh/chị và chuyển cho A Hải ạ. " +
        `A Hải sẽ liên hệ anh/chị sớm nhất. Anh/chị cũng có thể liên hệ trực tiếp anh Hải số ${ADMIN_SUPPORT_PHONE} nhé ạ.`
      );

    case "VPOINT_BUY_ASK":
      return g(ASK_PURPOSE_TEXT);

    case "VPOINT_BUY_CAR":
      return purposeAck("để mua xe");

    case "VPOINT_BUY_SCHOOL":
      return purposeAck("để đóng học");

    case "VPOINT_BUY_OTHER":
      return purposeAck("");

    case "VPOINT_BUY_ASK_AMOUNT":
      return buyAmountAsk(r.asksMoney);

    case "VPOINT_BUY_PRICE":
      return g(buyQuote(r.known));

    case "VPOINT_HOW_TO":
      return `Dạ bên em hỗ trợ chuyển khoản trước ạ. ${nextQuestion(r.side, r.stage, r.known)}`;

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
      return withResolution(await buildGeneralReply(text, history, isFirst, r.intent));
  }
}

// ---------- Xử lý tin ----------

async function handleMessage({ text, chatId, messageId, msgType, hasMedia }) {
  const [isDuplicate, history] = await Promise.all([
    isDuplicateMessage(messageId),
    fetchRecentChatHistory(chatId, 10),
  ]);

  if (isDuplicate) return { duplicate: true };

  const isFirst = history.length === 0;
  const r = await determineIntent(text, hasMedia, history);

  const replyText = enforcePronouns(await buildReply(r, { text, history, isFirst }));
  const sent = await sendZaloMessage(chatId, replyText);

  // Gửi cho anh Hải.
  if (r.intent === "VPOINT_BANK_INFO") {
    // Đủ số điện thoại, tên ngân hàng, số tài khoản và số VPoint: báo cáo tổng kết.
    await forwardToAdmin(buildSettlementReport(chatId, history, text, r.known));
  } else if (r.intent === "VPOINT_SELL_PAYMENT" || r.intent === "VPOINT_CONTACT_ONLY") {
    // Thông tin mới: gửi ngay phần vừa nhận được.
    for (const note of buildNewContactNotes(chatId, history, text, r.known, r.intent)) {
      await forwardToAdmin(note);
    }
  }

  await ensureConversation(chatId);
  await logAndNotify({
    message_id: messageId || null,
    chat_id: chatId,
    intent: r.intent,
    msg_type: msgType,
    user_text: text || "[MEDIA]",
    reply_text: replyText,
    sent,
  });

  return { intent: r.intent, sent };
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
