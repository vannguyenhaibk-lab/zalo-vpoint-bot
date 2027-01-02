// api/zalo-webhook.js
import {
  GREETING,
  TIMEOUT,
  enforcePronouns,
  fetchWithTimeout,
  forwardToAdmin,
  getHeader,
  getSupabaseConfig,
  logAndNotify,
  parseJsonBody,
  saveMessageLog,
  sendZaloMessage,
} from "../lib/core.js";
import { STAGE, freshState, isActive, isStale, loadState, saveState } from "../lib/state.js";

const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();
const ADMIN_SUPPORT_PHONE = (process.env.ADMIN_PHONE || "0888996866").trim();
const VPOINT_UNIT_VND =
  Number(process.env.VPOINT_UNIT_VND) > 0 ? Number(process.env.VPOINT_UNIT_VND) : 1;

const BUY_RATE_PCT = 97;
const LARGE_AMOUNT = 100000;
const PRICE_ASK_SELL_MIN = 50000;
const SELL_MIN_PCT = 50;
const SELL_MAX_PCT = 100;
const BUY_MIN_PCT = 80;
const MAX_UNKNOWN = 3;
const MAX_VPOINT = 10000000;

const PRONOUN_RULE =
  'Xưng "em" và gọi khách là "anh/chị". Tuyệt đối không dùng "bạn", "bác", "mình", "tôi".';
const FALLBACK_GENERAL = "Dạ em đã nhận tin nhắn, A Hải sẽ phản hồi anh/chị sớm nhất ạ.";
const ASK_SIDE = "Dạ anh/chị đang muốn mua hay bán VPoint ạ?";
const ASK_AMOUNT = "Dạ anh/chị đang có khoảng bao nhiêu VPoint ạ?";
const ASK_PURPOSE = "Dạ anh/chị đang cần mua VPoint để làm gì ạ, mua xe hay đóng học ạ?";
const ASK_AMOUNT_BUY = "Dạ anh/chị cần mua khoảng bao nhiêu VPoint để em hỏi giá anh Hải báo riêng cho mình nhé ạ?";
const ASK_SELL_PRICE = "Dạ anh/chị muốn bán ở mức giá nào ạ, để em ghi nhận cho anh Hải?";
const ASK_BUY_PRICE = "Dạ anh/chị muốn mua ở mức giá nào ạ, để em ghi nhận cho anh Hải?";
const ADMIN_LINE = `anh Hải số ${ADMIN_SUPPORT_PHONE}`;
const CONTACT_LINE = `Anh/chị cũng có thể liên hệ trực tiếp ${ADMIN_LINE} để chốt nhanh ạ.`;
const RESOLUTION_LINE =
  `Nếu anh/chị cần hỗ trợ thêm, anh/chị để lại số điện thoại để anh Hải gọi lại tư vấn, ` +
  `hoặc liên hệ trực tiếp ${ADMIN_LINE} ạ.`;

// Tin đã được báo anh Hải bằng tin riêng: không gửi thêm "[Bot báo cáo]" để tránh trùng.
const NOTIFY_HANDLED = new Set([
  "VPOINT_BANK_INFO",
  "VPOINT_SELL_PAYMENT",
  "VPOINT_CONTACT_ONLY",
  "VPOINT_HANDOFF",
  "VPOINT_HANDOFF_WAIT",
  "VPOINT_PRICE_ESCALATE",
  "VPOINT_BUY_PRICE_ESCALATE",
  "VPOINT_PRICE",
  "VPOINT_PRICE_ASK",
  "VPOINT_BUY_PRICE",
  "VOUCHER",
]);

const QUOTED_STAGES = new Set([STAGE.SELL_QUOTED, STAGE.SELL_PRICE_ASK]);
const BUY_PRICE_STAGES = new Set([STAGE.BUY_QUOTED, STAGE.BUY_ASK_AMOUNT, STAGE.BUY_PRICE_ASK]);

// ---------- Regex (đã bỏ dấu) ----------

const CANCEL_RE = /\b(thoi|de sau|huy|khoi|khong ban nua|khong mua nua|khong can nua)\b/;
const THANKS_RE = /\b(cam on|thanks|thank)\b/;
const YES_RE =
  /^(ok|oke|okie|okay|u|uh|vang|da|duoc|dong y|chot|ban|mua|yes|dung|dung roi|ung)( (ban|mua|luon|di|chot|dong y|em|anh|chi|nhe|nha|a)){0,3}$/;
const NO_RE = /\b(khong|chua|thoi|de sau|khong ban|khong mua|khong con)\b/;
const SIDE_SHORT_SELL = /^(toi |minh |em )?ban( luon| di| nhe| nha| a)?$/;
const SIDE_SHORT_BUY = /^(toi |minh |em )?mua( luon| di| nhe| nha| a)?$/;
const SELL_STRONG_RE =
  /\b(thu mua|ben em mua|mua khong|co mua|doi tien|thanh ly|muon ban|can ban|dinh ban|toi ban|minh ban|em ban)\b/g;
const SELL_WORD_RE = /(?<!co )\bban (?!khong\b|cho\b|sao\b)(\S+)/g;
const BUY_STRONG_RE =
  /\b(muon mua|can mua|dinh mua|dat mua|mua them|mua gap|co ban|ban khong|ban sao)\b/g;
const BUY_TO_ME_RE = /(?<!(toi|minh|em) )\bban cho (toi|minh|em)\b/g;
const BARE_MUA_RE = /(?<!thu |ben em |co )\bmua\b(?! khong)/g;
const BUY_WORD_RE = /\bmua\b/;
const CAR_RE = /\bxe\b|vinfast|\bvf\s*\d|\boto\b|\bo to\b/;
const SCHOOL_RE = /\bhoc\b|vinschool|truong|con em|hoc phi|dong hoc/;
const MONEY_RE = /bao nhieu|bao nhiu|\btien\b/;
const HOW_RE = /giao dich|quy trinh|cach|lam sao|the nao|hinh thuc|chuyen truoc|tra truoc|thanh toan/;
const OTHER_SERVICE_RE = /vinschool|hoc phi|dong hoc|vinfast|vinmec|voucher|e-?voucher|ma giam gia/;
const TRANSFER_RE = /(chuyen|gui|tang|sang ten)(?: (?:giup|cho|lai))* (\S+)/;
const LEAD_RE = /\bchot\b|can gap|0\d{8,10}/;
const SELL_COMPLAINT_RE =
  /\b(thap qua|thap wa|thap hon|it qua|cao hon duoc|cao hon chut|tang gia|nang gia|nang len|tot hon|gia nao tot|mac sao thap|thap the)\b/;
const BUY_COMPLAINT_RE =
  /\b(dat qua|dat wa|dat hon|re hon|re chut|giam gia|giam chut|giam duoc|chiet khau|cao qua)\b/;

const DIG = { mot: 1, hai: 2, ba: 3, bon: 4, tu: 4, nam: 5, lam: 5, sau: 6, bay: 7, tam: 8, chin: 9 };
const NUM_WORDS = new Set([...Object.keys(DIG), "muoi", "chuc", "tram", "nghin", "ngan", "trieu"]);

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
  { name: "LienVietPostBank", aliases: ["lienvietpostbank", "lpb"] },
  { name: "BacABank", aliases: ["bacabank"] },
  { name: "NamABank", aliases: ["namabank"] },
  { name: "PVcomBank", aliases: ["pvcombank"] },
  { name: "Kienlongbank", aliases: ["kienlongbank"] },
  { name: "SaigonBank", aliases: ["saigonbank"] },
  { name: "Woori", aliases: ["woori"] },
  { name: "Shinhan", aliases: ["shinhan"] },
  { name: "HSBC", aliases: ["hsbc"] },
  { name: "CIMB", aliases: ["cimb"] },
  { name: "Public Bank", aliases: ["public bank"] },
];

// Số điện thoại: (0 hoặc +84) + đầu số 3/5/7/8/9 + 8 số, cho phép khoảng trắng hoặc dấu chấm/gạch.
const PHONE_CAND_RE = /(?<!\d)(?:\+?84|0)\d(?:[\s.\-]?\d){8}(?!\d)/g;
// Số tài khoản: 8 đến 19 chữ số liền nhau.
const ACCOUNT_CAND_RE = /(?<!\d)\d{8,19}(?!\d)/g;
const PCT_RE = /(\d{2,3}(?:[.,]\d{1,2})?)\s*(?:%|phan\s*tram)/;
const PCT_REMOVE_RE = /\d{2,3}(?:[.,]\d{1,2})?\s*(?:%|phần\s*trăm|phan\s*tram)/gi;

// ---------- Tiện ích văn bản ----------

function fmt(n) {
  return Number(n).toLocaleString("vi-VN");
}

function clone(s) {
  return { ...s, collected: { ...(s.collected || {}) } };
}

function stripAccents(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d");
}

function normalizeText(s) {
  return stripAccents(s)
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\bvin\s+club\b/g, "vinclub")
    .replace(/\bv\s+(point|poin|poit|oint|pont|poi)\b/g, "vpoint")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------- Nhận diện tên & xưng hô anh / chị từ display_name ----------

const MALE_MIDDLE = new Set(["van", "duc", "huu", "quoc", "cong", "dinh", "trong", "manh", "khac", "tuan", "xuan", "viet", "ba", "tien", "ngoc", "huynh", "nhat", "quang", "the", "duy"]);
const FEMALE_MIDDLE = new Set(["thi", "thu", "thuy", "ngoc", "dieu", "my", "kieu", "phuong", "nhu", "kim", "bich", "cam", "tuong"]);

const STRONG_MALE_NAMES = new Set([
  "hai", "hung", "dung", "tuan", "nam", "cuong", "hoang", "long", "phong", "quan", "huy", "dat", "kien", "khang",
  "son", "tung", "trung", "vu", "viet", "tien", "thang", "hieu", "nghia", "duc", "quang", "tai", "duy",
  "khoa", "phuc", "loc", "phat", "vinh", "binh", "canh", "chien", "chinh", "chuong", "cong",
  "duong", "giap", "hao", "hiep", "hoan", "kiet", "lam", "loi", "manh", "nghiep", "nhan", "nhat",
  "phi", "phu", "phuoc", "quyet", "sang", "sy", "tan", "thai", "thien", "thinh", "tho", "thuan", "toan",
  "tri", "trieu", "uy", "vung", "dong", "bang", "bac",
]);

const STRONG_FEMALE_NAMES = new Set([
  "huong", "lan", "linh", "mai", "trang", "huyen", "thao", "nhung", "yen", "oanh", "quynh", "vy", "vi",
  "ngan", "tram", "tuyet", "dao", "diep", "nhi", "trinh", "thu", "hanh", "lien", "nga", "bich", "diem",
  "duyen", "hang", "loan", "ly", "nguyet", "truc", "uyen", "van", "thuy", "chi", "my",
  "nhu", "phung", "suong", "thoa", "tinh", "xuan", "cuc", "gam", "hien",
  "hue", "kieu", "kim", "le", "na", "nu", "sen", "tuoi",
]);

// Trả về "anh", "chị", hoặc null nếu không chắc chắn (giữ nguyên "anh/chị").
function detectHonorific(displayName) {
  const norm = normalizeText(displayName);
  if (!norm) return null;
  const parts = norm.split(" ").filter(Boolean);
  if (!parts.length) return null;

  if (parts.some((p) => p === "thi" || p === "me" || p === "co" || p === "chi" || p === "mrs" || p === "ms")) return "chị";
  if (parts.some((p) => p === "van" || p === "bo" || p === "chu" || p === "anh" || p === "mr")) return "anh";

  const last = parts[parts.length - 1];
  const middles = parts.slice(1, -1);

  const inMale = STRONG_MALE_NAMES.has(last);
  const inFemale = STRONG_FEMALE_NAMES.has(last);

  if (inMale && !inFemale) return "anh";
  if (inFemale && !inMale) return "chị";

  for (const mid of middles) {
    if (mid === "thi") return "chị";
    if (mid === "van" || mid === "duc" || mid === "huu" || mid === "quoc" || mid === "cong" || mid === "dinh") return "anh";
    if (FEMALE_MIDDLE.has(mid) && !MALE_MIDDLE.has(mid)) return "chị";
    if (MALE_MIDDLE.has(mid) && !FEMALE_MIDDLE.has(mid)) return "anh";
  }

  return null;
}

function getCustomerAddress(s, includeName = false) {
  const c = s?.collected || {};
  const honorific = c.honorific || null;
  const name = String(c.display_name || "").trim();
  const base = honorific || "anh/chị";
  if (includeName && name) return `${base} ${name}`;
  return base;
}

function applyHonorific(text, s) {
  const honorific = s?.collected?.honorific;
  if (!honorific) return text;
  const cap = honorific === "anh" ? "Anh" : "Chị";
  return String(text || "")
    .replace(/Anh\/chị/g, cap)
    .replace(/anh\/chị/g, honorific);
}

function customerLabel(s) {
  const c = s?.collected || {};
  const name = String(c.display_name || "").trim();
  if (name) return `${name} (chat_id: ${s.chat_id})`;
  return String(s.chat_id || "chưa rõ");
}

function squeeze(s) {
  return String(s || "").replace(/(.)\1+/g, "$1");
}

function editDistance(a, b) {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

// Từ có phải cách viết (đúng hoặc sai) của VPoint / VinClub / điểm không.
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

// Đọc số viết bằng chữ (đã bỏ dấu): "ba nghin", "nam chuc nghin", "ba tram muoi".
export function parseVietNumber(norm) {
  let total = 0;
  let cur = 0;
  let found = false;
  let afterTen = false;

  for (const t of String(norm || "").split(" ")) {
    if (Object.prototype.hasOwnProperty.call(DIG, t)) {
      found = true;
      if (afterTen) cur += DIG[t];
      else if (cur >= 100 && cur % 100 === 0) cur += DIG[t];
      else cur = DIG[t];
      afterTen = false;
    } else if (t === "muoi" || t === "chuc") {
      found = true;
      if (cur === 0) cur = 10;
      else if (cur < 10) cur *= 10;
      else cur += 10;
      afterTen = true;
    } else if (t === "tram") {
      found = true;
      cur = (cur || 1) * 100;
      afterTen = false;
    } else if (t === "nghin" || t === "ngan") {
      found = true;
      total += (cur || 1) * 1000;
      cur = 0;
      afterTen = false;
    } else if (t === "trieu") {
      found = true;
      total += (cur || 1) * 1000000;
      cur = 0;
      afterTen = false;
    } else {
      afterTen = false;
    }
  }
  total += cur;
  return found ? total : 0;
}

// Số lượng VPoint trong đoạn văn. small = true thì nhận cả số 3 chữ số và số viết bằng chữ.
// Chỉ đọc số tối đa 7 chữ số, nên số tài khoản (8 chữ số trở lên) không bị nhận nhầm.
export function extractAmount(text, small) {
  const t = String(text || "")
    .toLowerCase()
    .replace(/(\d)[.,](?=\d{3}\b)/g, "$1")
    .replace(/,/g, ".");

  const k = t.match(/(\d+(?:\.\d+)?)\s*(k|nghìn|ngàn|nghin|ngan)\b/);
  if (k) return Math.round(parseFloat(k[1]) * 1000);

  for (const raw of t.match(/\b\d{1,7}\b/g) || []) {
    const v = parseInt(raw, 10);
    if (raw.length === 4 && v >= 1900 && v <= 2100) continue;
    if (v > MAX_VPOINT) continue;
    if (v >= (small ? 100 : 1000)) return v;
  }

  if (small) {
    const w = parseVietNumber(normalizeText(t));
    if (w >= 10 && w <= MAX_VPOINT) return w;
  }
  return null;
}

// Mức giá khách nêu (ví dụ "95%", "95 phần trăm"). Trả về số nguyên hoặc null.
export function extractPercent(text) {
  const m = stripAccents(text).match(PCT_RE);
  if (!m) return null;
  return Math.round(parseFloat(m[1].replace(",", ".")));
}

// Bỏ phần mức giá khỏi tin, để không bị nhầm thành số lượng.
export function removePercent(text) {
  return String(text || "").replace(PCT_REMOVE_RE, " ");
}

function countDigits(text) {
  return String(text || "").replace(/\D/g, "").length;
}

function wordCount(norm) {
  return norm.split(" ").filter(Boolean).length;
}

// ---------- Số điện thoại, số tài khoản, ngân hàng ----------

function isValidPhone(d) {
  return /^(0[35789]\d{8}|84[35789]\d{8})$/.test(d);
}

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

export function extractContact(text, { excludeAmount = null, forceAccount = false } = {}) {
  const s = String(text || "");

  let phone = null;
  const stripped0 = s.replace(PHONE_CAND_RE, (m) => {
    const d = m.replace(/\D/g, "");
    if (isValidPhone(d)) {
      phone = d;
      return " ";
    }
    return m;
  });

  const bankName = detectBankName(s);
  const allowAccount = forceAccount || Boolean(phone) || Boolean(bankName);

  let account = null;
  let am = null;
  if (allowAccount) {
    for (const m of stripped0.matchAll(ACCOUNT_CAND_RE)) {
      if (excludeAmount !== null && m[0] === String(excludeAmount)) continue;
      account = m[0];
      am = m;
    }
  }

  const stripped = am
    ? stripped0.slice(0, am.index) + " " + stripped0.slice(am.index + am[0].length)
    : stripped0;

  return {
    phone,
    account,
    bankName,
    stripped,
    hasPhone: Boolean(phone),
    hasAccount: Boolean(account),
    hasBankName: Boolean(bankName),
    any: Boolean(phone || account || bankName),
  };
}

function mergeContact(s, c) {
  let changed = false;
  const set = (k, v) => {
    if (v && s.collected[k] !== v) {
      s.collected[k] = v;
      changed = true;
    }
  };
  set("phone", c.phone);
  set("bank_name", c.bankName);
  set("account", c.account);
  return changed;
}

// ---------- Mua / bán / mục đích ----------

function lastIndexOfRe(norm, re) {
  let idx = -1;
  for (const m of norm.matchAll(re)) idx = m.index;
  return idx;
}

function sellWordIndex(norm, loose) {
  let idx = -1;
  for (const m of norm.matchAll(SELL_WORD_RE)) {
    const tok = m[1];
    if (loose || isPointToken(tok) || /^\d/.test(tok) || NUM_WORDS.has(tok)) idx = m.index;
  }
  return idx;
}

function detectExplicitSide(norm, ctx) {
  if (SIDE_SHORT_SELL.test(norm)) return "SELL";
  if (SIDE_SHORT_BUY.test(norm)) return "BUY";

  const contextOK = ctx.pointWord || ctx.active || ctx.amount !== null || /\b(ban|mua)\b/.test(norm);
  if (!contextOK) return null;

  const loose = ctx.pointWord || ctx.active;
  const sellIdx = Math.max(lastIndexOfRe(norm, SELL_STRONG_RE), sellWordIndex(norm, loose));
  const buyIdx = Math.max(
    lastIndexOfRe(norm, BUY_STRONG_RE),
    lastIndexOfRe(norm, BUY_TO_ME_RE),
    lastIndexOfRe(norm, BARE_MUA_RE)
  );
  if (sellIdx < 0 && buyIdx < 0) return null;
  return buyIdx > sellIdx ? "BUY" : "SELL";
}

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

function isYes(norm) {
  return YES_RE.test(norm);
}

function sellRate(qty) {
  return qty >= 10000 ? 92 : 90;
}

function signalsOf(s, text, norm) {
  const pointWord = hasPointWord(norm);
  const active = isActive(s.stage);
  const contact = extractContact(text, {
    excludeAmount: s.quantity,
    forceAccount: s.stage === STAGE.SELL_COLLECT,
  });
  const amount = extractAmount(contact.stripped, pointWord || active || /\b(ban|mua)\b/.test(norm));
  const explicit = detectExplicitSide(norm, { pointWord, active, amount });
  return {
    pointWord,
    active,
    contact,
    amount,
    explicit,
    hasSignal: contact.any || amount !== null || explicit !== null || pointWord,
  };
}

function switchSide(s, side) {
  s.side = side === "SELL" ? "sell" : "buy";
  s.transaction_status = "open";
  if (s.side === "sell") {
    s.stage = s.quantity != null ? STAGE.SELL_QUOTED : STAGE.SELL_ASK_AMOUNT;
  } else {
    s.stage = s.quantity != null
      ? STAGE.BUY_QUOTED
      : s.collected.purpose
        ? STAGE.BUY_ASK_AMOUNT
        : STAGE.BUY_ASK_PURPOSE;
  }
  return s;
}

function isPointTransfer(norm) {
  const m = norm.match(TRANSFER_RE);
  return Boolean(m && isPointToken(m[2]));
}

// Báo giá bán: quyết định giai đoạn tiếp theo. Tự hỏi mức giá khi bán từ 50k đến 100k.
function markAwaitingPrice(s) {
  s.collected = s.collected || {};
  s.collected.short_code = s.collected.short_code || getShortCode(s.chat_id);
  s.collected.awaiting_price_quote = true;
  s.collected.price_requested_at = new Date().toISOString();
}

function sellQuoteIntent(s) {
  s.stage = STAGE.SELL_QUOTED;
  s.transaction_status = "quoted";
  markAwaitingPrice(s);
  if (
    s.quantity >= PRICE_ASK_SELL_MIN &&
    s.quantity <= LARGE_AMOUNT &&
    s.collected.price_wanted == null
  ) {
    s.stage = STAGE.SELL_PRICE_ASK;
    return "VPOINT_PRICE_ASK";
  }
  return "VPOINT_PRICE";
}

// ---------- Ghi chú gửi anh Hải ----------

function getVietnamDateStr(ts = Date.now()) {
  const vn = new Date(ts + 7 * 60 * 60 * 1000);
  return vn.toISOString().slice(0, 10);
}

function hasValidTodayQuote(s) {
  const col = s?.collected || {};
  if (col.custom_price_pct == null || col.custom_price_pct === "") return false;
  const today = getVietnamDateStr();
  const quotedDate =
    col.price_quoted_date ||
    (col.price_quoted_at && !Number.isNaN(Date.parse(col.price_quoted_at))
      ? getVietnamDateStr(Date.parse(col.price_quoted_at))
      : "");
  if (quotedDate !== today) return false;
  if (col.price_quoted_side && s?.side && col.price_quoted_side !== s.side) return false;
  if (s?.quantity != null && s.quantity > LARGE_AMOUNT) return false;
  return true;
}

function clearStoredQuote(s) {
  if (!s?.collected) return;
  delete s.collected.custom_price_pct;
  delete s.collected.custom_price_note;
  delete s.collected.price_timeout_sent;
  delete s.collected.price_quoted_date;
  delete s.collected.price_quoted_side;
}

function getShortCode(chatId) {
  const raw = String(chatId || "").replace(/[^a-zA-Z0-9]/g, "");
  return (raw.slice(-6) || "khach").toLowerCase();
}

function formatPriceLine(s) {
  const custom = s?.collected?.custom_price_pct;
  if (custom != null && custom !== "") return `${custom}%`;
  if (s.quantity == null) return "chờ anh Hải báo giá";
  return "chờ anh Hải báo giá";
}

function formatShortVnd(amount) {
  const n = Number(amount) || 0;
  if (n >= 1000000) {
    const tr = (n / 1000000).toFixed(n % 1000000 === 0 ? 0 : 1).replace(".", ",");
    return `${tr}tr`;
  }
  return `${fmt(Math.round(n))}đ`;
}

function priceRequestNote(s, reason = "khách hỏi giá") {
  const col = s?.collected || {};
  const code = col.short_code || getShortCode(s.chat_id);
  const name = getCustomerAddress(s, true);
  const sideLabel = s.side === "sell" ? "Bán" : s.side === "buy" ? "Mua" : "Chưa rõ";
  const qty = s.quantity;
  let dealLine = `${sideLabel} ${qty != null ? `${fmt(qty)} VP` : "(chưa rõ số lượng)"}`;

  if (qty != null && qty <= LARGE_AMOUNT) {
    const refPct = s.side === "buy" ? BUY_RATE_PCT : sellRate(qty);
    const est = Math.round(((qty * refPct) / 100) * VPOINT_UNIT_VND);
    dealLine += ` (mặc định ${refPct}% ≈ ${formatShortVnd(est)})`;
  } else if (qty != null && qty > LARGE_AMOUNT) {
    dealLine += " (đơn lớn >100k — báo giá riêng)";
  }

  const extras = [];
  if (col.price_wanted != null) extras.push(`mong muốn ${col.price_wanted}%`);
  if (col.phone) extras.push(`SĐT ${col.phone}`);

  const lines = [
    `Hỏi giá #${code} — ${name}`,
    dealLine + (extras.length ? ` · ${extras.join(" · ")}` : ""),
  ];
  if (reason && reason !== "khách hỏi giá bán" && reason !== "khách hỏi giá mua") {
    lines.push(`Ghi chú: ${reason}`);
  }
  lines.push(`Nhắn "${qty != null && qty <= LARGE_AMOUNT ? (s.side === "buy" ? BUY_RATE_PCT : sellRate(qty)) : "<số %>"}" (hoặc "#${code} <số %>") · 3 phút tự báo mặc định.`);
  return lines.join("\n");
}

function formatShortCustomer(s) {
  const name = String(s?.collected?.display_name || "").trim();
  return name || String(s?.chat_id || "chưa rõ");
}

function contactNote(chatId, s, c) {
  const col = s?.collected || {};
  const phone = c.phone || col.phone || "";
  const bank = c.bankName || col.bank_name || "";
  const account = c.account || col.account || "";
  const lines = [`Cập nhật từ ${getCustomerAddress(s, true)}:`];
  if (phone) lines.push(`• SĐT: ${phone}`);
  if (bank) lines.push(`• Ngân hàng: ${bank}`);
  if (account) lines.push(`• STK: ${account}`);
  if (s.quantity != null) lines.push(`• VPoint: ${fmt(s.quantity)} (${formatPriceLine(s)})`);

  const miss = [];
  if (!phone) miss.push("SĐT");
  if (!bank) miss.push("ngân hàng");
  if (!account) miss.push("STK");
  if (miss.length) lines.push(`Còn thiếu: ${miss.join(", ")}.`);
  return lines.join("\n");
}

function settlementReport(s) {
  const col = s?.collected || {};
  return [
    "[Khách gửi thông tin]",
    `• Khách: ${formatShortCustomer(s)}`,
    `• Số điện thoại: ${col.phone || ""}`,
    `• Số VPoint: ${s.quantity != null ? fmt(s.quantity) : ""}`,
    `• Giá: ${formatPriceLine(s)}`,
    `• Ngân hàng: ${col.bank_name || ""}`,
    `• Số tài khoản: ${col.account || ""}`,
    "",
    "Anh Hải lưu ý để chuẩn bị giao dịch.",
  ].join("\n");
}

function handoffNote(s, reason) {
  const col = s?.collected || {};
  const parts = [];
  if (s.side === "sell" || s.side === "buy") parts.push(s.side === "sell" ? "bán" : "mua");
  if (s.quantity != null) parts.push(`${fmt(s.quantity)} VP`);
  if (col.price_wanted != null) parts.push(`mong muốn ${col.price_wanted}%`);
  if (col.phone) parts.push(`SĐT ${col.phone}`);
  const lines = [`Cần anh Hải xem — ${getCustomerAddress(s, true)}`];
  if (parts.length) lines.push(parts.join(" · "));
  lines.push(reason);
  if (!col.phone) lines.push("(Chưa có SĐT khách)");
  return lines.join("\n");
}

async function summarizeNoteForAdmin(note, { state, text, history, intent }) {
  // Giữ nguyên phiếu hỏi giá gọn, phiếu cập nhật SĐT và phiếu tổng kết 6 dòng chuẩn.
  if (
    !note ||
    note.startsWith("Hỏi giá #") ||
    note.startsWith("[Khách gửi thông tin]") ||
    note.startsWith("Cập nhật từ ") ||
    note.startsWith("[Quá 3 phút")
  ) {
    return note;
  }
  if (!["VOUCHER", "VPOINT_HANDOFF", "VPOINT_HANDOFF_WAIT", "VPOINT_PRICE_ESCALATE", "VPOINT_BUY_PRICE_ESCALATE"].includes(intent)) {
    return note;
  }
  try {
    const recent = (history || [])
      .slice(-4)
      .map((r) => `Khách: ${r.user_text || ""}\nBot: ${r.reply_text || ""}`)
      .join("\n");
    const prompt = [
      "Bạn là trợ lý riêng của anh Hải (thu mua VPoint & dịch vụ Vingroup).",
      "Hãy tóm tắt ngắn gọn tình huống khách hàng để anh Hải đọc nhanh trong 3 giây trên điện thoại.",
      "Đúng 2 dòng ngắn, tiếng Việt tự nhiên, không mở bài, không bịa thông tin:",
      "- Dòng 1: Tên khách + khách đang muốn gì / vấn đề chính.",
      "- Dòng 2: Thông tin còn thiếu hoặc gợi ý ngắn việc anh Hải nên làm tiếp.",
      `Tên khách: ${getCustomerAddress(state, true)}`,
      `Trạng thái: side=${state?.side || "chưa rõ"}, qty=${state?.quantity ?? "chưa rõ"}, phone=${state?.collected?.phone || "chưa có"}, custom_pct=${state?.collected?.custom_price_pct ?? "chưa có"}`,
      recent ? `Lịch sử gần đây:\n${recent}` : "",
      `Tin khách vừa gửi: "${String(text || "").trim()}"`,
      `Ghi chú gốc: ${note}`,
    ].filter(Boolean).join("\n");
    const out = await callGemini(prompt, { temperature: 0.2, maxOutputTokens: 160, timeoutMs: 4000 });
    return out || note;
  } catch {
    return note;
  }
}

function looksLikeOffTopicQuestion(norm, rawText = "") {
  const t = String(rawText || "");
  if (t.includes("?")) return true;
  return /\b(bao lau|khi nao|luc nao|chua thay|chua nhan|sao roi|o dau|dia chi|tai sao|vi sao|co duoc khong|duoc khong|co nhan khong|co thu khong|co ho tro|chinh chu|hoa don|uy tin|an toan|lua dao|nhu nao|the nao|lam sao|cho hoi|hoi chut|hoi ti|doi ty|doi ti|ti nua|de em xem|de minh xem|chuyen tien truoc|ck truoc)\b/.test(norm);
}

// ---------- Bộ quyết định ----------

function result(intent, next, forward = []) {
  return { intent, next, forward };
}

function finish(intent, s, forward, unknownHit) {
  s.last_question = intent;
  if (unknownHit) {
    s.collected.unknown = (s.collected.unknown || 0) + 1;
    if (s.collected.unknown >= MAX_UNKNOWN) {
      s.collected.unknown = 0;
      s.stage = STAGE.HANDOFF;
      s.transaction_status = "handoff";
      return result("VPOINT_HANDOFF", s, [
        ...forward,
        handoffNote(s, "Bot chưa hiểu yêu cầu sau nhiều lần hỏi"),
      ]);
    }
  } else if (intent !== "GENERAL" && intent !== "GENERAL_THANKS") {
    s.collected.unknown = 0;
  }
  return result(intent, s, forward);
}

function escalateSell(s, reason) {
  s.stage = STAGE.HANDOFF;
  s.transaction_status = "handoff";
  return { intent: "VPOINT_PRICE_ESCALATE", forward: [handoffNote(s, reason)] };
}

function escalateBuy(s, want) {
  s.stage = STAGE.HANDOFF;
  s.transaction_status = "handoff";
  return {
    intent: "VPOINT_BUY_PRICE_ESCALATE",
    forward: [handoffNote(s, `khách muốn mua ${want}%, thấp hơn mức bot báo ${BUY_RATE_PCT}%`)],
  };
}

// Xử lý mức giá khách nêu và phàn nàn về giá. Trả về null nếu không liên quan đến giá.
function priceRoute(s, pct, norm, sig) {
  if (sig.contact.any) return null;

  if (s.side === "sell") {
    const pending = sig.amount !== null && s.collected.price_pending ? s.collected.price_pending : null;
    const want = pct ?? pending;

    if (want !== null && want >= SELL_MIN_PCT && want <= SELL_MAX_PCT) {
      if (sig.amount !== null) s.quantity = sig.amount;
      s.collected.price_wanted = want;
      s.price_interest = want;
      if (s.quantity == null) {
        // Khách nêu mức trước khi có số lượng: nhớ lại, đánh giá khi có số.
        s.collected.price_pending = want;
        return null;
      }
      delete s.collected.price_pending;
      if (s.quantity > LARGE_AMOUNT) return escalateSell(s, "số lượng trên 100k, cần anh Hải báo giá");

      const quoted = sellRate(s.quantity);
      if (want <= quoted) {
        s.stage = STAGE.SELL_COLLECT;
        s.transaction_status = "collecting";
        return { intent: "VPOINT_PRICE_ACCEPT", forward: [] };
      }
      return escalateSell(s, `khách muốn ${want}%, bot đang báo ${quoted}%`);
    }

    if (
      pct === null &&
      sig.amount === null &&
      s.quantity != null &&
      s.quantity <= LARGE_AMOUNT &&
      QUOTED_STAGES.has(s.stage) &&
      SELL_COMPLAINT_RE.test(norm)
    ) {
      s.stage = STAGE.SELL_PRICE_ASK;
      return { intent: "VPOINT_PRICE_COMPLAIN", forward: [] };
    }
    return null;
  }

  if (s.side === "buy") {
    const want = pct;
    if (want !== null && want >= BUY_MIN_PCT && want <= 100) {
      if (sig.amount !== null) s.quantity = sig.amount;
      s.collected.price_wanted = want;
      s.price_interest = want;
      if (want < BUY_RATE_PCT) return escalateBuy(s, want);
      s.transaction_status = "quoted";
      s.stage = s.quantity != null ? STAGE.BUY_QUOTED : STAGE.BUY_ASK_AMOUNT;
      return { intent: "VPOINT_BUY_PRICE_ACCEPT", forward: [] };
    }

    if (pct === null && sig.amount === null && BUY_COMPLAINT_RE.test(norm) && BUY_PRICE_STAGES.has(s.stage)) {
      s.stage = STAGE.BUY_PRICE_ASK;
      return { intent: "VPOINT_BUY_PRICE_ASK", forward: [] };
    }
    return null;
  }

  return null;
}

// Quyết định intent và trạng thái tiếp theo cho một tin nhắn. Không gọi DB, dễ kiểm thử.
export async function decide(st0, text, hasMedia, history = []) {
  const chatId = st0.chat_id;
  const pct = extractPercent(text);
  const body = pct !== null ? removePercent(text) : String(text || "");
  const norm0 = normalizeText(body);

  if (hasMedia && !text) return result("MEDIA_RECEIPT", clone(st0));

  let sig = signalsOf(st0, body, norm0);

  // 1. Khách quay lại sau hơn 7 ngày: hỏi xác nhận trước khi tiếp tục.
  if (isStale(st0) && isActive(st0.stage) && st0.stage !== STAGE.RESUME && !sig.hasSignal) {
    const next = clone(st0);
    next.collected.resume_stage = st0.stage;
    next.collected.resume_side = st0.side;
    next.stage = STAGE.RESUME;
    return result("VPOINT_RESUME_ASK", next);
  }

  let s = clone(st0);

  // 2. Trả lời câu hỏi xác nhận tiếp tục.
  if (s.stage === STAGE.RESUME) {
    if (NO_RE.test(norm0) && !sig.hasSignal) {
      s = freshState(chatId);
    } else {
      s.stage = s.collected.resume_stage || STAGE.NONE;
      s.side = s.collected.resume_side ?? s.side;
      delete s.collected.resume_stage;
      delete s.collected.resume_side;
    }
    sig = signalsOf(s, body, norm0);
  }

  // 3. Đã chuyển anh Hải:
  // - Nếu CHƯA có SĐT mà khách báo số VPoint khác hoặc đổi ý mua/bán -> thoát HANDOFF, quay lại báo giá theo logic thường.
  // - Các trường hợp còn lại -> ghi nhận thông tin & LUÔN nhắc anh Hải khi khách nhắn lại.
  if (s.stage === STAGE.HANDOFF) {
    const hasPhone = Boolean(s.collected && s.collected.phone);
    const isNewAmount = sig.amount !== null && sig.amount !== s.quantity;
    const isSideSwitch =
      sig.explicit !== null &&
      ((sig.explicit === "SELL" && s.side !== "sell") || (sig.explicit === "BUY" && s.side !== "buy"));

    if (!hasPhone && !sig.contact.any && (isNewAmount || isSideSwitch)) {
      delete s.collected.price_wanted;
      delete s.collected.price_pending;
      s.price_interest = null;
      s.collected.unknown = 0;
      s.transaction_status = "open";
      s.stage = STAGE.NONE;
      // Rơi xuống các bước 4-9 bên dưới để báo giá lại theo đúng logic thường.
    } else {
      const changed = sig.contact.any && mergeContact(s, sig.contact);
      const snippet = String(text || "").trim().slice(0, 200);
      const reason = changed
        ? `Khách bổ sung thông tin${snippet ? `: "${snippet}"` : ""}`
        : s.collected.phone
          ? `Khách nhắn lại khi đang chờ anh Hải liên hệ${snippet ? `: "${snippet}"` : ""}`
          : `Khách nhắn lại nhưng CHƯA có SĐT${snippet ? `: "${snippet}"` : ""}`;
      return finish(
        changed ? "VPOINT_HANDOFF" : "VPOINT_HANDOFF_WAIT",
        s,
        [handoffNote(s, reason)],
        false
      );
    }
  }

  // 4. Khách hủy hoặc thoát luồng.
  if (isActive(s.stage) && CANCEL_RE.test(norm0) && !sig.explicit && !sig.contact.any && sig.amount === null) {
    s.stage = STAGE.CLOSED;
    s.transaction_status = "closed";
    return finish("VPOINT_CLOSE", s, [], false);
  }

  if (TRANSFER_RE.test(norm0) && isPointTransfer(norm0)) return finish("VPOINT_TRANSFER", s, [], false);

  if (
    HOW_RE.test(norm0) &&
    !OTHER_SERVICE_RE.test(norm0) &&
    !MONEY_RE.test(norm0) &&
    !sig.contact.any &&
    sig.amount === null &&
    !sig.explicit &&
    countDigits(body) < 6
  ) {
    return finish("VPOINT_HOW_TO", s, [], false);
  }

  const svc = serviceIntent(norm0);
  if (svc && !sig.explicit && !sig.contact.any && sig.amount === null && !sig.pointWord) {
    return finish(svc, s, [], false);
  }

  // Khách nhắc đến voucher / e-voucher / mã giảm giá (không phải số VPoint):
  // không lặp lại báo giá VPoint mà hỏi rõ loại voucher & báo anh Hải.
  if (/\b(?:voucher|e-?voucher|ma giam gia)\b/.test(norm0) && sig.amount === null && !sig.pointWord) {
    const snippet = String(text || "").trim().slice(0, 200);
    return finish(
      "VOUCHER",
      s,
      [handoffNote(s, `Khách có voucher cần tư vấn: "${snippet}"`)],
      false
    );
  }

  if (THANKS_RE.test(norm0) && !sig.hasSignal) return finish("GENERAL_THANKS", s, [], false);

  // Đã kết thúc luồng cũ mà khách bắt đầu việc mới: làm mới trạng thái.
  if (s.stage === STAGE.CLOSED && (sig.explicit || sig.amount !== null || sig.pointWord)) {
    s = freshState(chatId);
    sig = signalsOf(s, body, norm0);
  }

  // 5. Mức giá khách nêu hoặc phàn nàn về giá.
  const pr = priceRoute(s, pct, norm0, sig);
  if (pr) return finish(pr.intent, s, pr.forward, false);

  // 6. Áp dụng tín hiệu: đổi phía, số lượng, thông tin liên hệ.
  const prevStage = s.stage;
  let switched = false;
  if (sig.explicit) {
    const side = sig.explicit === "SELL" ? "sell" : "buy";
    if (side !== s.side) {
      s = switchSide(s, sig.explicit);
      switched = true;
    }
  }

  const prevQty = s.quantity;
  const amountNow = sig.amount;
  const amountApplied = amountNow !== null;
  const isNewSellRound =
    (amountApplied && (amountNow !== prevQty || prevStage === STAGE.SELL_DONE)) || switched;
  if (amountApplied) s.quantity = amountNow;

  const contactChanged = sig.contact.any ? mergeContact(s, sig.contact) : false;
  const yes = isYes(norm0);
  const forward = [];
  let intent = null;
  let unknownHit = false;

  // 7. Khách bán.
  if (s.side === "sell") {
    if (s.quantity == null) {
      s.stage = STAGE.SELL_ASK_AMOUNT;
      if (sig.contact.any) {
        intent = "VPOINT_CONTACT_ONLY";
        if (contactChanged) forward.push(contactNote(chatId, s, sig.contact));
      } else {
        intent = "VPOINT_SELL_ASK_AMOUNT";
        unknownHit = prevStage === STAGE.SELL_ASK_AMOUNT && !sig.hasSignal;
      }
    } else if (sig.contact.any) {
      const c = s.collected;
      if (isNewSellRound) {
        const mustAskAdmin = s.quantity > LARGE_AMOUNT || !hasValidTodayQuote(s);
        if (mustAskAdmin) {
          clearStoredQuote(s);
          markAwaitingPrice(s);
          forward.push(
            priceRequestNote(
              s,
              s.quantity > LARGE_AMOUNT
                ? "khách bán trên 100k, cần anh Hải báo giá riêng"
                : prevStage === STAGE.SELL_DONE
                  ? "khách báo bán thêm điểm"
                  : "khách đổi số lượng VPoint cần bán"
            )
          );
        }
      }
      if (c.phone && c.bank_name && c.account) {
        const wasDone = prevStage === STAGE.SELL_DONE;
        s.stage = STAGE.SELL_DONE;
        s.transaction_status = "done";
        if (!wasDone || contactChanged) {
          intent = "VPOINT_BANK_INFO";
          forward.push(settlementReport(s));
        } else if (isNewSellRound) {
          intent = "VPOINT_PRICE";
          s.stage = STAGE.SELL_QUOTED;
          s.transaction_status = "quoted";
        } else {
          intent = "VPOINT_DONE_REPEAT";
        }
      } else {
        s.stage = STAGE.SELL_COLLECT;
        s.transaction_status = "collecting";
        intent = "VPOINT_SELL_PAYMENT";
        if (contactChanged) forward.push(contactNote(chatId, s, sig.contact));
      }
    } else if (amountApplied || switched) {
      const mustAskAdmin =
        switched || s.quantity > LARGE_AMOUNT || !hasValidTodayQuote(s);
      if (mustAskAdmin) {
        clearStoredQuote(s);
        intent = sellQuoteIntent(s);
        const reason =
          s.quantity > LARGE_AMOUNT
            ? "khách bán trên 100k, cần anh Hải báo giá riêng"
            : prevStage === STAGE.SELL_DONE
              ? "khách báo bán thêm điểm"
              : prevQty != null && amountNow !== prevQty
                ? "khách đổi số lượng VPoint cần bán"
                : "khách hỏi giá bán";
        forward.push(priceRequestNote(s, reason));
      } else {
        s.stage = STAGE.SELL_QUOTED;
        s.transaction_status = "quoted";
        s.collected.awaiting_price_quote = false;
        intent = "VPOINT_PRICE";
      }
    } else if (QUOTED_STAGES.has(prevStage)) {
      if (yes) {
        s.stage = STAGE.SELL_COLLECT;
        s.transaction_status = "collecting";
        intent = "VPOINT_SELL_PAYMENT";
      } else if (prevStage === STAGE.SELL_PRICE_ASK && !sig.hasSignal && /gia|%|cao|thap|bot|them/.test(norm0)) {
        intent = "VPOINT_PRICE_COMPLAIN";
        unknownHit = !sig.hasSignal;
      } else if (sig.hasSignal || /gia|bao nhieu|nhieu tien|muc nao|rate/.test(norm0)) {
        intent = "VPOINT_PRICE";
        if (s.collected.custom_price_pct == null && !s.collected.awaiting_price_quote) {
          markAwaitingPrice(s);
          forward.push(priceRequestNote(s, "khách hỏi giá bán"));
        }
        unknownHit = !sig.hasSignal;
      } else {
        // Khách hỏi câu ngoài kịch bản sau khi đã báo giá (không phải hỏi giá/đồng ý):
        // giao cho Gemini trả lời đúng câu hỏi thay vì lặp lại báo giá cũ!
        intent = "GENERAL";
        unknownHit = false;
      }
    } else if (prevStage === STAGE.SELL_COLLECT) {
      if (looksLikeOffTopicQuestion(norm0, text)) {
        intent = "GENERAL";
        unknownHit = false;
      } else {
        intent = "VPOINT_SELL_PAYMENT";
      }
    } else if (prevStage === STAGE.SELL_DONE) {
      if (sig.explicit === "SELL" || sig.pointWord || /them|nua|tiep/.test(norm0)) {
        if (!hasValidTodayQuote({ ...s, quantity: null })) {
          clearStoredQuote(s);
        }
        s.collected.awaiting_price_quote = false;
        s.quantity = null;
        s.stage = STAGE.SELL_ASK_AMOUNT;
        s.transaction_status = "open";
        intent = "VPOINT_SELL_ASK_AMOUNT";
      } else if (looksLikeOffTopicQuestion(norm0, text)) {
        intent = "GENERAL";
        unknownHit = false;
      } else {
        intent = "VPOINT_DONE_REPEAT";
      }
    } else {
      const mustAskAdmin = s.quantity > LARGE_AMOUNT || !hasValidTodayQuote(s);
      if (mustAskAdmin) {
        clearStoredQuote(s);
        intent = sellQuoteIntent(s);
        forward.push(
          priceRequestNote(
            s,
            s.quantity > LARGE_AMOUNT ? "khách bán trên 100k, cần anh Hải báo giá riêng" : "khách hỏi giá bán"
          )
        );
      } else {
        s.stage = STAGE.SELL_QUOTED;
        s.transaction_status = "quoted";
        s.collected.awaiting_price_quote = false;
        intent = "VPOINT_PRICE";
      }
    }

    // 8. Khách mua.
  } else if (s.side === "buy") {
    const purpose = detectBuyPurpose(norm0);
    if (purpose) s.collected.purpose = purpose === "VPOINT_BUY_CAR" ? "xe" : "đóng học";

    if (sig.contact.any) {
      intent = "VPOINT_CONTACT_ONLY";
      if (contactChanged) forward.push(contactNote(chatId, s, sig.contact));
    } else if (prevStage === STAGE.BUY_PRICE_ASK && amountNow === null && !purpose) {
      intent = "VPOINT_BUY_PRICE_ASK";
      unknownHit = !sig.hasSignal;
    } else if (
      prevStage === STAGE.BUY_QUOTED &&
      !amountApplied &&
      !switched &&
      !sig.explicit &&
      !yes &&
      !/\b(gia|bao nhieu|nhieu tien|muc nao|rate)\b/.test(norm0) &&
      (looksLikeOffTopicQuestion(norm0, text) || !sig.hasSignal)
    ) {
      intent = "GENERAL";
      unknownHit = false;
    } else if (s.quantity != null) {
      const mustAskAdmin = switched || s.quantity > LARGE_AMOUNT || !hasValidTodayQuote(s);
      s.stage = STAGE.BUY_QUOTED;
      s.transaction_status = "quoted";
      intent = "VPOINT_BUY_PRICE";
      if (mustAskAdmin) {
        clearStoredQuote(s);
        markAwaitingPrice(s);
        forward.push(
          priceRequestNote(
            s,
            s.quantity > LARGE_AMOUNT ? "khách mua trên 100k, cần anh Hải báo giá riêng" : "khách hỏi giá mua"
          )
        );
      } else {
        s.collected.awaiting_price_quote = false;
      }
    } else if (MONEY_RE.test(norm0)) {
      s.stage = STAGE.BUY_ASK_AMOUNT;
      intent = "VPOINT_BUY_ASK_AMOUNT";
    } else if (purpose) {
      s.stage = STAGE.BUY_ASK_AMOUNT;
      intent = purpose;
    } else if (prevStage === STAGE.BUY_ASK_PURPOSE) {
      s.stage = STAGE.BUY_ASK_AMOUNT;
      s.collected.purpose = s.collected.purpose || "khác";
      intent = "VPOINT_BUY_OTHER";
    } else if (prevStage === STAGE.BUY_ASK_AMOUNT) {
      if (looksLikeOffTopicQuestion(norm0, text)) {
        intent = "GENERAL";
        unknownHit = false;
      } else {
        intent = "VPOINT_BUY_ASK_AMOUNT";
        unknownHit = !sig.hasSignal;
      }
    } else {
      s.stage = STAGE.BUY_ASK_PURPOSE;
      intent = "VPOINT_BUY_ASK";
    }

    // 9. Chưa rõ mua hay bán.
  } else {
    if (sig.contact.any) {
      s.stage = STAGE.SIDE_ASK;
      intent = "VPOINT_CONTACT_ONLY";
      if (contactChanged) forward.push(contactNote(chatId, s, sig.contact));
    } else if (sig.pointWord || amountNow !== null) {
      s.stage = STAGE.SIDE_ASK;
      intent = "VPOINT_SIDE_ASK";
    } else if (svc) {
      intent = svc;
    } else if (LEAD_RE.test(norm0)) {
      intent = "LEAD";
    } else {
      const label = await classifyWithAI(text, history);
      if (label === "SELL") {
        s.side = "sell";
        if (s.quantity != null) {
          const mustAskAdmin = s.quantity > LARGE_AMOUNT || !hasValidTodayQuote(s);
          if (mustAskAdmin) {
            clearStoredQuote(s);
            intent = sellQuoteIntent(s);
            forward.push(
              priceRequestNote(
                s,
                s.quantity > LARGE_AMOUNT ? "khách bán trên 100k, cần anh Hải báo giá riêng" : "khách hỏi giá bán"
              )
            );
          } else {
            s.stage = STAGE.SELL_QUOTED;
            s.transaction_status = "quoted";
            s.collected.awaiting_price_quote = false;
            intent = "VPOINT_PRICE";
          }
        } else {
          s.stage = STAGE.SELL_ASK_AMOUNT;
          intent = "VPOINT_SELL_ASK_AMOUNT";
        }
      } else if (label === "BUY") {
        s.side = "buy";
        s.stage = STAGE.BUY_ASK_PURPOSE;
        intent = "VPOINT_BUY_ASK";
      } else if (label === "TRANSFER") {
        intent = "VPOINT_TRANSFER";
      } else if (label === "PRICE") {
        s.stage = STAGE.SIDE_ASK;
        intent = "VPOINT_SIDE_ASK";
      } else {
        intent = "GENERAL";
        unknownHit = prevStage === STAGE.SIDE_ASK;
      }
    }
  }

  return finish(intent, s, forward, unknownHit);
}

// ---------- Gọi AI (chỉ khi luật không khớp) ----------

async function classifyWithAI(text, history) {
  const recent = history
    .slice(-2)
    .map((r) => `Khách: ${r.user_text || ""} | Bot: ${r.reply_text || ""}`)
    .join("\n");

  const prompt =
    `Phân loại tin nhắn khách trong dịch vụ VPoint (VinClub) qua Zalo.\n` +
    `Khách có thể viết sai chính tả, viết không dấu hoặc viết tắt. Hãy hiểu theo ý nghĩa thực tế.\n` +
    `Chỉ trả về đúng một nhãn trong: SELL, BUY, TRANSFER, PRICE, OTHER.\n` +
    `- SELL: khách muốn bán/đổi VPoint cho shop.\n` +
    `- BUY: khách muốn mua VPoint từ shop.\n` +
    `- TRANSFER: khách muốn chuyển/tặng điểm cho người khác.\n` +
    `- PRICE: khách hỏi giá VPoint nhưng chưa rõ mua hay bán.\n` +
    `- OTHER: nội dung khác.\n` +
    (recent ? `Ngữ cảnh:\n${recent}\n` : "") +
    `Tin khách: "${text}"\nNhãn:`;

  try {
    const raw = await callGemini(prompt, { temperature: 0, maxOutputTokens: 120, timeoutMs: 4000 });
    const m = String(raw).toUpperCase().match(/\b(SELL|BUY|TRANSFER|PRICE|OTHER)\b/);
    return m ? m[1] : "OTHER";
  } catch {
    return "OTHER";
  }
}

async function callGemini(
  promptText,
  { temperature = 0.4, maxOutputTokens = 500, timeoutMs = TIMEOUT.gemini, useSearch = false } = {}
) {
  const apiKey = (process.env.GEMINI_API_KEY || process.env.GEMINI_KEY || "").trim();
  if (!apiKey) throw new Error("Missing GEMINI_API_KEY");

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    GEMINI_MODEL
  )}:generateContent`;

  const sendReq = async (withSearch) => {
    const body = {
      contents: [{ role: "user", parts: [{ text: promptText }] }],
      generationConfig: { temperature, maxOutputTokens },
    };
    if (withSearch) body.tools = [{ google_search: {} }];
    return fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(body),
      },
      timeoutMs
    );
  };

  let response = await sendReq(useSearch);
  if (!response.ok && useSearch) {
    // Fallback an toàn nếu model/gói API không hỗ trợ google_search grounding
    console.warn("[Gemini] Search grounding HTTP:", response.status, "- retrying without search");
    response = await sendReq(false);
  }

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

// ---------- Lịch sử và tin trùng ----------

async function isDuplicateMessage(messageId) {
  if (!messageId) return false;
  const { url, key } = getSupabaseConfig();
  if (!url || !key) return false;
  try {
    const res = await fetchWithTimeout(
      `${url}/rest/v1/zalo_messages?message_id=eq.${encodeURIComponent(messageId)}&select=id&limit=1`,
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
      `${url}/rest/v1/zalo_messages?chat_id=eq.${encodeURIComponent(chatId)}` +
        `&select=intent,user_text,reply_text,created_at&order=created_at.desc&limit=${limit}`,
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

// ---------- Nội dung trả lời ----------

function withResolution(reply) {
  const s = String(reply || "").trim();
  if (s.includes(ADMIN_SUPPORT_PHONE)) return s;
  return `${s}\n\n${RESOLUTION_LINE}`;
}

function sellQuoteLine(qty, state = null) {
  const custom = state?.collected?.custom_price_pct;
  if (custom != null && custom !== "") {
    return `Dạ với ${fmt(qty)} VPoint, anh Hải báo giá cho anh/chị là ${custom}% ạ.`;
  }
  return `Dạ với ${fmt(qty)} VPoint, bác đợi em xíu em báo lại.`;
}

function sellQuote(qty, state = null) {
  if (qty == null) return ASK_AMOUNT;
  const custom = state?.collected?.custom_price_pct;
  if (custom != null && custom !== "") {
    return `${sellQuoteLine(qty, state)} Anh/chị đồng ý bán thì cho em biết nhé ạ.`;
  }
  return `Dạ với ${fmt(qty)} VPoint, bác đợi em xíu em báo lại.`;
}

function buyQuote(qty, state = null) {
  if (qty == null) return ASK_AMOUNT_BUY;
  const custom = state?.collected?.custom_price_pct;
  if (custom != null && custom !== "") {
    const pay = Math.round(((qty * Number(custom)) / 100) * VPOINT_UNIT_VND);
    return (
      `Dạ với ${fmt(qty)} VPoint, anh Hải báo giá mua cho anh/chị là ${custom}%, ` +
      `tổng chuyển khoản khoảng ${fmt(pay)}đ ạ. Anh/chị đồng ý thì nhắn em nhé ạ.`
    );
  }
  return `Dạ với ${fmt(qty)} VPoint, bác đợi em xíu em báo lại.`;
}

function purposeAck(label) {
  const lead = label
    ? `Em ghi nhận anh/chị cần VPoint ${label} ạ.`
    : "Em ghi nhận anh/chị cần mua VPoint ạ.";
  return (
    `${lead} Anh/chị cho em biết khoảng bao nhiêu VPoint để em nhắn anh Hải báo giá riêng cho mình nhé ạ.`
  );
}

function nextQuestion(s) {
  if (s.side === "sell") {
    if (s.quantity == null) return ASK_AMOUNT;
    if (s.stage === STAGE.SELL_COLLECT) return "Anh/chị gửi giúp em thông tin còn thiếu nhé ạ.";
    return "Anh/chị đồng ý bán thì cho em biết nhé ạ.";
  }
  if (s.side === "buy") {
    if (s.stage === STAGE.BUY_ASK_PURPOSE) return ASK_PURPOSE;
    if (s.quantity == null) return ASK_AMOUNT_BUY;
    return "Anh/chị cần thêm gì cứ nhắn em nhé ạ.";
  }
  return ASK_SIDE;
}

function paymentAsk(s) {
  const c = s.collected;
  const got = [];
  if (c.phone) got.push("số điện thoại");
  if (c.bank_name) got.push(`ngân hàng ${c.bank_name}`);
  if (c.account) got.push("số tài khoản");

  const miss = [];
  if (!c.phone) miss.push("số điện thoại");
  if (!c.bank_name) miss.push("tên ngân hàng");
  if (!c.account) miss.push("số tài khoản");

  if (got.length === 0) {
    return (
      `Dạ anh/chị chốt bán thì gửi giúp em ${miss.join(", ")} (kèm tên chủ tài khoản) ` +
      `để em chuyển cho A Hải xử lý nhé ạ. ${CONTACT_LINE}`
    );
  }
  return (
    `Dạ em đã ghi nhận ${got.join(", ")} và gửi cho anh Hải rồi ạ. ` +
    `Anh/chị gửi thêm giúp em ${miss.join(", ")} nhé ạ. ${CONTACT_LINE}`
  );
}

// Chỉ hứa "anh Hải sẽ liên hệ" khi đã có số điện thoại của khách.
function handoffReply(s, asked) {
  const hasPhone = Boolean(s.collected && s.collected.phone);
  if (!hasPhone) {
    return (
      `Dạ để anh Hải liên hệ hỗ trợ trực tiếp, anh/chị cho em xin số điện thoại nhé ạ. ` +
      `Hoặc anh/chị có thể liên hệ trực tiếp ${ADMIN_LINE} để được hỗ trợ nhanh ạ.`
    );
  }
  if (asked) {
    return (
      `Dạ em đã ghi nhận số điện thoại của anh/chị và chuyển anh Hải hỗ trợ trực tiếp ạ. ` +
      `Anh/chị cũng có thể liên hệ trực tiếp ${ADMIN_LINE} nhé ạ.`
    );
  }
  return (
    `Dạ em đã có số điện thoại của anh/chị rồi ạ, em nhắc lại để anh Hải liên hệ anh/chị sớm nhất nhé ạ. ` +
    `Anh/chị cũng có thể liên hệ trực tiếp ${ADMIN_LINE} ạ.`
  );
}

function resumeAsk(s) {
  const side = s.side === "buy" ? "mua" : "bán";
  const qty = s.quantity != null ? ` khoảng ${fmt(s.quantity)} VPoint` : "";
  return `Dạ lâu rồi em chưa trao đổi với anh/chị. Anh/chị còn muốn ${side}${qty} không ạ?`;
}

const SEARCH_GROUNDED_INTENTS = new Set([
  "VOUCHER",
  "VINFAST",
  "VINSCHOOL",
  "VINMEC",
  "GENERAL",
]);

async function buildGeneralReply(text, history, isFirst, intent, state = null) {
  const recent = history
    .slice(-6)
    .map((r) => `Khách: ${r.user_text || ""}\nTrợ lý: ${r.reply_text || ""}`)
    .join("\n");

  const stateHint = state
    ? `Trạng thái hiện tại: nhu cầu=${state.side || "chưa rõ"}, số VPoint=${state.quantity ?? "chưa rõ"}, giai đoạn=${state.stage}, đã có SĐT=${Boolean(state.collected?.phone)}.`
    : "";

  const prompt = [
    "Bạn là trợ lý Zalo của A Hải, hỗ trợ khách về VPoint (VinClub) và các câu hỏi liên quan đến hệ sinh thái Vingroup.",
    "Các mảng phổ biến của Vingroup: VinClub/VPoint, VinFast (xe/voucher xe), Vinhomes, Vinpearl/VinWonders, Vinschool (học phí/voucher), Vinmec (gói khám/thẻ sức khỏe), Vincom, Xanh SM.",
    "Nếu khách hỏi về loại voucher hoặc chính sách Vingroup cụ thể, hãy giải thích ngắn gọn đúng kiến thức (hoặc kết quả tra cứu nếu có) và hỏi đúng thông tin còn thiếu (tên loại, mệnh giá, hạn sử dụng) để chuyển anh Hải kiểm tra.",
    "Khách có thể viết sai chính tả hoặc không dấu, hãy hiểu đúng ý.",
    "Nói chuyện tự nhiên, thân thiện, ngắn gọn (2-4 câu). Không ép khách bán điểm, tối đa một câu hỏi.",
    "Không tự đưa số điện thoại hay số tài khoản. Không bịa mức giá thu mua/bán (%), chính sách hay cam kết.",
    state && !state.collected?.phone
      ? "Chưa có SĐT khách: tuyệt đối không hứa 'anh Hải sẽ gọi lại/liên hệ sớm nhất'."
      : "",
    `Xưng "em" và gọi khách là "${getCustomerAddress(state, false)}"${state?.collected?.display_name ? ` (tên khách: ${state.collected.display_name})` : ""}. Tuyệt đối không dùng "bạn", "bác", "mình", "tôi".`,
    `Chủ đề: ${intent}.`,
    stateHint,
    isFirst ? `Mở đầu bằng đúng câu: "${GREETING}"` : "",
    recent ? `Ngữ cảnh gần đây:\n${recent}` : "",
    `Tin khách: "${text}"`,
  ]
    .filter(Boolean)
    .join("\n");

  const useSearch =
    String(process.env.GEMINI_SEARCH || "true").toLowerCase() !== "false" &&
    SEARCH_GROUNDED_INTENTS.has(intent);

  const fallback =
    intent === "VOUCHER"
      ? "Dạ bên em có nhận kiểm tra voucher trong hệ sinh thái Vingroup ạ. Anh/chị cho em xin tên loại voucher, mệnh giá và hạn sử dụng để em chuyển anh Hải báo giá chính xác nhé ạ."
      : FALLBACK_GENERAL;

  try {
    return (await callGemini(prompt, { useSearch, timeoutMs: 6500 })) || fallback;
  } catch {
    return fallback;
  }
}

async function buildReply(r, { text, history, isFirst }) {
  const s = r.next;
  const g = (x) => (isFirst ? `${s.collected?.display_name ? `Dạ em chào ${getCustomerAddress(s, true)} ạ!` : GREETING}\n\n${x}` : x);
  const wanted = s.collected.price_wanted;

  switch (r.intent) {
    case "MEDIA_RECEIPT":
      return "Dạ em đã nhận ảnh VinClub/tệp đính kèm. Anh/chị cho em biết số VPoint cụ thể để em báo giá nhé ạ.";

    case "VPOINT_SIDE_ASK":
      return g(ASK_SIDE);

    case "VPOINT_SELL_ASK_AMOUNT":
      return g(ASK_AMOUNT);

    case "VPOINT_PRICE":
      return g(sellQuote(s.quantity, s));

    case "VPOINT_PRICE_ASK":
      return g(`${sellQuoteLine(s.quantity, s)} ${ASK_SELL_PRICE}`);

    case "VPOINT_PRICE_COMPLAIN":
      return g(ASK_SELL_PRICE);

    case "VPOINT_PRICE_ACCEPT":
      return g(
        `Dạ mức bên em áp dụng là ${sellRate(s.quantity)}%, đáp ứng được mong muốn ${wanted}% của anh/chị ạ. ` +
          paymentAsk(s).replace(/^Dạ /, "")
      );

    case "VPOINT_PRICE_ESCALATE":
      return g(
        `Dạ em ghi nhận mong muốn ${wanted}% của anh/chị và chuyển anh Hải xem xét ạ. ` +
          `Anh/chị có thể liên hệ trực tiếp ${ADMIN_LINE} để chốt nhanh ạ.`
      );

    case "VPOINT_SELL_PAYMENT":
      return paymentAsk(s);

    case "VPOINT_BANK_INFO": {
      const col = s?.collected || {};
      const summaryLines = [
        "[Thông tin giao dịch]",
        `• Khách: ${formatShortCustomer(s)}`,
        `• Số điện thoại: ${col.phone || ""}`,
        `• Số VPoint: ${s.quantity != null ? fmt(s.quantity) : ""}`,
        `• Giá: ${formatPriceLine(s)}`,
        `• Ngân hàng: ${col.bank_name || ""}`,
        `• Số tài khoản: ${col.account || ""}`,
      ].join("\n");
      return (
        `Dạ em đã ghi nhận đầy đủ thông tin của anh/chị và chuyển cho anh Hải ạ:\n\n` +
        `${summaryLines}\n\n` +
        `Anh/chị kiểm tra lại giúp em nhé ạ. Anh Hải sẽ liên hệ anh/chị sớm nhất, hoặc anh/chị có thể liên hệ trực tiếp ${ADMIN_LINE} ạ.`
      );
    }

    case "VPOINT_DONE_REPEAT":
      return "Dạ em đã có đủ thông tin của anh/chị, A Hải sẽ liên hệ anh/chị sớm nhất ạ. Anh/chị cần thêm gì cứ nhắn em nhé.";

    case "VPOINT_CONTACT_ONLY": {
      const got = "Dạ em đã ghi nhận số điện thoại của anh/chị và gửi cho anh Hải rồi ạ. ";
      const next = s.side ? nextQuestion(s) : ASK_SIDE;
      return g(got + next.replace(/^Dạ /, ""));
    }

    case "VPOINT_BUY_ASK":
      return g(ASK_PURPOSE);

    case "VPOINT_BUY_CAR":
      return g(purposeAck("để mua xe"));

    case "VPOINT_BUY_SCHOOL":
      return g(purposeAck("để đóng học"));

    case "VPOINT_BUY_OTHER":
      return g(purposeAck(""));

    case "VPOINT_BUY_ASK_AMOUNT":
      return g(ASK_AMOUNT_BUY);

    case "VPOINT_BUY_PRICE":
      return g(buyQuote(s.quantity, s));

    case "VPOINT_BUY_PRICE_ASK":
      return g(ASK_BUY_PRICE);

    case "VPOINT_BUY_PRICE_ACCEPT":
      return g(
        `Dạ mức bên em áp dụng là ${BUY_RATE_PCT}%, đáp ứng được mong muốn ${wanted}% của anh/chị ạ. ` +
          (s.quantity != null ? buyQuote(s.quantity) : ASK_AMOUNT_BUY).replace(/^Dạ /, "")
      );

    case "VPOINT_BUY_PRICE_ESCALATE":
      return g(
        `Dạ em ghi nhận mong muốn ${wanted}% của anh/chị và chuyển anh Hải xem xét ạ. ` +
          `Anh/chị liên hệ trực tiếp ${ADMIN_LINE} để được báo giá chi tiết nhé ạ.`
      );

    case "VOUCHER":
      return withResolution(await buildGeneralReply(text, history, isFirst, "VOUCHER", s));

    case "VPOINT_HOW_TO":
      return `Dạ bên em hỗ trợ chuyển khoản trước ạ. ${nextQuestion(s)}`;

    case "VPOINT_TRANSFER":
      return (
        `Dạ, để chuyển điểm anh/chị vui lòng liên hệ số ${ADMIN_SUPPORT_PHONE} ` +
        "(số Anh Hải hỗ trợ giao dịch) để được hỗ trợ trực tiếp ạ."
      );

    case "VPOINT_CLOSE":
      return `Dạ vâng ạ, khi nào anh/chị cần thì nhắn em nhé. Nếu cần gấp, anh/chị liên hệ trực tiếp ${ADMIN_LINE} ạ.`;

    case "VPOINT_RESUME_ASK":
      return resumeAsk(s);

    case "VPOINT_HANDOFF":
      return g(handoffReply(s, true));

    case "VPOINT_HANDOFF_WAIT":
      return handoffReply(s, false);

    case "GENERAL_THANKS":
      return g("Dạ không có gì ạ. Anh/chị cần thêm gì cứ nhắn em nhé ạ.");

    default:
      return withResolution(await buildGeneralReply(text, history, isFirst, r.intent, s));
  }
}


// Các intent giữ nguyên phản hồi gốc (đã do Gemini tạo hoặc cần cố định ngắn gọn).
const SKIP_POLISH_INTENTS = new Set([
  "GENERAL",
  "ADMIN_HANDLING",
  "MEDIA_RECEIPT",
  "VPOINT_TRANSFER",
  "VPOINT_BANK_INFO",
  "VPOINT_PRICE",
  "VPOINT_PRICE_ASK",
  "VPOINT_BUY_PRICE",
  "VPOINT_BUY_CAR",
  "VPOINT_BUY_SCHOOL",
  "VPOINT_BUY_OTHER",
  "VOUCHER",
]);

function extractPctTokens(s) {
  const out = new Set();
  for (const m of String(s || "").matchAll(/\d{2,3}(?:[.,]\d{1,2})?\s*%/g)) {
    out.add(m[0].replace(/\s+/g, "").replace(",", "."));
  }
  return out;
}

// Dùng Gemini viết lại câu trả lời mẫu cho tự nhiên theo ngữ cảnh hội thoại
// nhưng khóa chặt số % giá, số điện thoại và quy tắc nghiệp vụ.
async function polishReplyWithGemini(draftReply, { text, history, state, intent, isFirst }) {
  if (!draftReply || SKIP_POLISH_INTENTS.has(intent)) return draftReply;
  if (String(process.env.GEMINI_POLISH || "true").toLowerCase() === "false") return draftReply;

  const recent = history
    .slice(-6)
    .map((r) => `Khách: ${r.user_text || ""}\nTrợ lý: ${r.reply_text || ""}`)
    .join("\n");

  const hasPhone = Boolean(state?.collected?.phone);
  const c = state?.collected || {};
  const prompt = [
    "Bạn là trợ lý Zalo thân thiện của anh Hải, chuyên hỗ trợ mua bán VPoint (VinClub).",
    "Nhiệm vụ: dựa vào lịch sử chat và tin khách vừa nhắn, viết lại 'Câu trả lời gốc' cho TỰ NHIÊN, ấm áp, đúng ngữ cảnh như người thật nhắn Zalo (2-4 câu ngắn, không máy móc, không lặp rập khuôn).",
    "QUY TẮC BẮT BUỘC:",
    `1. Xưng "em" và gọi khách là "${getCustomerAddress(state, false)}"${state?.collected?.display_name ? ` (tên khách: ${state.collected.display_name}; có thể gọi "${getCustomerAddress(state, true)}" tự nhiên ở câu mở đầu)` : ""}. Tuyệt đối không dùng "bạn", "bác", "mình", "tôi".`,
    "2. GIỮ NGUYÊN tuyệt đối mọi con số (số VPoint, mức %, số tiền VND) và số điện thoại có trong 'Câu trả lời gốc'. Không được tự bịa giá, không đổi mức %, không thêm số điện thoại hay số tài khoản lạ.",
    "3. Không dùng markdown (**bold**, gạch đầu dòng, ký hiệu #).",
    !hasPhone
      ? "4. Khách CHƯA để lại SĐT: tuyệt đối KHÔNG hứa 'anh Hải sẽ liên hệ/gọi lại sớm nhất'; phải mời khách để lại SĐT hoặc gọi trực tiếp số có trong 'Câu trả lời gốc'."
      : "4. Khách ĐÃ để lại SĐT: có thể xác nhận đã có SĐT và nhắc anh Hải sẽ liên hệ sớm.",
    isFirst ? `5. Đây là tin mở đầu, hãy giữ câu chào "${GREETING}".` : "",
    "",
    `Trạng thái đơn: nhu cầu=${state?.side || "chưa rõ"}, số VPoint=${state?.quantity ?? "chưa rõ"}, giai đoạn=${state?.stage || "NONE"}, SĐT=${c.phone ? "đã có" : "chưa có"}, ngân hàng=${c.bank_name || "chưa có"}, STK=${c.account ? "đã có" : "chưa có"}, intent=${intent}.`,
    recent ? `Lịch sử chat gần đây:\n${recent}` : "",
    `Khách vừa nhắn: "${text}"`,
    `Câu trả lời gốc (giữ đúng dữ kiện & ý chính):\n${draftReply}`,
    "",
    "Chỉ trả về đúng tin nhắn gửi cho khách (không giải thích thêm):",
  ]
    .filter(Boolean)
    .join("\n");

  try {
    const out = await callGemini(prompt, { temperature: 0.45, maxOutputTokens: 320, timeoutMs: 4500 });
    if (!out || out.length < 8) return draftReply;

    // Guard 1: Không cho Gemini tự bịa mức % khác mức có trong câu trả lời gốc.
    const allowedPct = extractPctTokens(draftReply);
    const actualPct = extractPctTokens(out);
    for (const p of actualPct) {
      if (!allowedPct.has(p)) {
        console.warn("[Gemini polish] Rejected unexpected %:", p);
        return draftReply;
      }
    }

    // Guard 2: Không cho Gemini tự đưa số điện thoại khác ngoài ADMIN_SUPPORT_PHONE.
    const phonesInOut = out.match(/0\d{8,10}/g) || [];
    for (const ph of phonesInOut) {
      if (ph !== ADMIN_SUPPORT_PHONE && ph !== c.phone) {
        console.warn("[Gemini polish] Rejected unexpected phone:", ph);
        return draftReply;
      }
    }

    // Guard 3: Nếu chưa có SĐT, không cho Gemini tự hứa anh Hải sẽ gọi/liên hệ.
    if (!hasPhone && /anh hải sẽ (liên hệ|gọi|nhắn)/i.test(out)) {
      console.warn("[Gemini polish] Rejected false callback promise without phone");
      return draftReply;
    }

    // Guard 4: Đảm bảo câu gốc có SĐT hỗ trợ thì bản viết lại không đánh mất SĐT.
    if (draftReply.includes(ADMIN_SUPPORT_PHONE) && !out.includes(ADMIN_SUPPORT_PHONE)) {
      return `${out.trim()}\nAnh/chị có thể liên hệ trực tiếp ${ADMIN_LINE} ạ.`;
    }

    return out.trim();
  } catch (e) {
    console.warn("[Gemini polish] fallback to draft:", e?.message || e);
    return draftReply;
  }
}


// ---------- Đọc ảnh (Gemini Vision) & trích SĐT từ danh thiếp Zalo ----------

function normalizePhoneCandidate(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.startsWith("84") && d.length === 11) d = "0" + d.slice(2);
  if (/^[35789]\d{8}$/.test(d)) d = "0" + d;
  return isValidPhone(d) ? d : null;
}

const SKIP_PHONE_KEYS = new Set([
  "chat_id",
  "user_id",
  "from_id",
  "to_id",
  "sender_id",
  "recipient_id",
  "message_id",
  "msg_id",
  "event_id",
  "oa_id",
  "bot_id",
  "app_id",
  "uid",
  "id",
  "timestamp",
  "date",
  "time",
  "created_at",
  "updated_at",
  "url",
  "thumbnail",
  "avatar",
  "photo",
  "image",
]);
const PHONE_KEY_RE = /(phone|mobile|tel|contact|vcard|sdt|number|num)/i;

function isContactEventPayload(payload, msgType) {
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
  const msg = data?.message || payload?.message || {};
  const sigStr = [
    msgType,
    payload?.event_name,
    data?.event_name,
    Object.keys(msg || {}).join(" "),
    Object.keys(data || {}).join(" "),
  ]
    .filter(Boolean)
    .join(" ");
  return /(contact|danh_thiep|vcard|share_card|shared_contact|user_send_contact|message\.unsupported\.received)/i.test(sigStr);
}

// Quét đệ quy toàn bộ payload (bỏ qua ID/timestamp/URL) để bắt SĐT dù Zalo đặt ở trường nào.
function findContactPhoneInPayload(payload) {
  let fallback9 = null;

  function scan(node, keyHint, depth) {
    if (node == null || depth > 7) return null;
    if (typeof node === "string" || typeof node === "number") {
      const s = String(node).trim();
      if (!s || /^https?:\/\//i.test(s)) return null;
      const isPhoneKey = PHONE_KEY_RE.test(keyHint || "");
      // Ưu tiên số có đủ đầu 0 / +84
      for (const m of s.matchAll(/(?<!\d)(?:\+?84|0)[35789](?:[\s.\-]?\d){8}(?!\d)/g)) {
        const p = normalizePhoneCandidate(m[0]);
        if (p) return p;
      }
      // Chấp nhận 9 số thiếu số 0 đầu (ví dụ "966 161 021") khi nằm trong trường liên quan phone/contact
      if (isPhoneKey) {
        const p9 = normalizePhoneCandidate(s);
        if (p9 && !fallback9) fallback9 = p9;
      }
      return null;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = scan(item, keyHint, depth + 1);
        if (hit) return hit;
      }
      return null;
    }
    if (typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        const lk = k.toLowerCase();
        if (SKIP_PHONE_KEYS.has(lk)) continue;
        // Bỏ qua object chat/sender/from/recipient để không lấy nhầm ID người dùng
        if (lk === "chat" || lk === "sender" || lk === "from" || lk === "recipient") continue;
        const hit = scan(v, PHONE_KEY_RE.test(lk) ? lk : keyHint, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  }

  return scan(payload, "", 0) || fallback9;
}

function findImageUrlInPayload(payload) {
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
  const msg = data?.message || payload?.message || {};
  const attachments = Array.isArray(msg?.attachments)
    ? msg.attachments
    : Array.isArray(data?.attachments)
      ? data.attachments
      : [];

  const direct =
    msg?.photo_url ||
    msg?.image_url ||
    msg?.photo ||
    msg?.image ||
    data?.photo_url ||
    data?.image_url;
  if (typeof direct === "string" && /^https?:\/\//i.test(direct)) return direct;

  for (const att of attachments) {
    const u = att?.payload?.url || att?.payload?.thumbnail || att?.url || att?.photo_url;
    if (typeof u === "string" && /^https?:\/\//i.test(u)) return u;
  }
  return null;
}

async function extractInfoFromImage(imageUrl) {
  if (!imageUrl) return null;
  const apiKey = (process.env.GEMINI_API_KEY || process.env.GEMINI_KEY || "").trim();
  if (!apiKey) return null;

  try {
    const imgRes = await fetchWithTimeout(imageUrl, {}, 5000);
    if (!imgRes.ok) {
      console.warn("[Vision] Download image failed:", imgRes.status);
      return null;
    }
    const mimeType = (imgRes.headers.get("content-type") || "image/jpeg").split(";")[0].trim();
    if (!mimeType.startsWith("image/")) return null;
    const ab = await imgRes.arrayBuffer();
    if (ab.byteLength > 4 * 1024 * 1024) {
      console.warn("[Vision] Image too large:", ab.byteLength);
      return null;
    }
    const base64 = Buffer.from(ab).toString("base64");

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      GEMINI_MODEL
    )}:generateContent`;

    const prompt =
      'Hãy đọc ảnh khách gửi qua Zalo trong dịch vụ mua bán VPoint (VinClub). ' +
      'Trả về DUY NHẤT một JSON hợp lệ (không markdown, không giải thích): ' +
      '{"type":"VPOINT_BALANCE|BANK_INFO|CONTACT_CARD|TRANSFER_RECEIPT|OTHER",' +
      '"vpoint_amount":null,"phone":null,"bank_name":null,"account_number":null,"summary":""}. ' +
      'Ghi chú: vpoint_amount là số nguyên nếu thấy số dư/số điểm VPoint; phone chuẩn hóa dạng 0xxxxxxxxx nếu thấy SĐT/danh thiếp.';

    const res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [
                { text: prompt },
                { inline_data: { mime_type: mimeType, data: base64 } },
              ],
            },
          ],
          generationConfig: { temperature: 0, maxOutputTokens: 250 },
        }),
      },
      7000
    );

    if (!res.ok) {
      console.warn("[Vision] Gemini HTTP:", res.status);
      return null;
    }
    const data = await res.json();
    const raw =
      data?.candidates?.[0]?.content?.parts
        ?.map((p) => p?.text || "")
        .join("")
        .trim() || "";
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;
    const parsed = JSON.parse(jsonMatch[0]);
    const parts = [];
    if (parsed.phone) {
      const p = normalizePhoneCandidate(parsed.phone);
      if (p) parts.push(p);
    }
    if (parsed.bank_name) parts.push(String(parsed.bank_name));
    if (parsed.account_number) parts.push(String(parsed.account_number));
    if (parsed.vpoint_amount && Number(parsed.vpoint_amount) > 0) {
      parts.push(`${Number(parsed.vpoint_amount)} vpoint`);
    }
    return {
      syntheticText: parts.join(" ").trim(),
      summary: String(parsed.summary || "").trim(),
      type: String(parsed.type || "OTHER"),
    };
  } catch (e) {
    console.warn("[Vision] failed:", e?.message || e);
    return null;
  }
}

// ---------- Xử lý tin ----------

async function handleMessage({ text, chatId, messageId, msgType, hasMedia, isContactEvent, contactPhone, imageUrl, displayName, rawPayload }) {
  const [isDuplicate, history, st0] = await Promise.all([
    isDuplicateMessage(messageId),
    fetchRecentChatHistory(chatId, 10),
    loadState(chatId),
  ]);

  if (isDuplicate) return { duplicate: true };

  // Lưu display_name & tự đoán xưng hô anh/chị (chỉ ghi đè khi Zalo gửi tên mới).
  if (displayName) {
    st0.collected = st0.collected || {};
    if (st0.collected.display_name !== displayName) {
      st0.collected.display_name = displayName;
      st0.collected.honorific = detectHonorific(displayName);
    } else if (st0.collected.honorific === undefined) {
      st0.collected.honorific = detectHonorific(displayName);
    }
  }

  // Khách đang được anh Hải tiếp quản: bot không tự trả lời.
  if (st0.handoff_human) {
    await saveMessageLog({
      message_id: messageId || null,
      chat_id: chatId,
      intent: "ADMIN_HANDLING",
      msg_type: msgType,
      user_text: text || "[MEDIA]",
      reply_text: "",
      sent: false,
    });
    return { intent: "ADMIN_HANDLING", sent: false };
  }

  let effectiveText = text || "";
  if (contactPhone && !effectiveText.includes(contactPhone)) {
    effectiveText = effectiveText ? `${effectiveText} ${contactPhone}` : contactPhone;
  }

  // Khách gửi danh thiếp Zalo nhưng payload không có số điện thoại đọc được:
  // Không im lặng — nhắc khách gõ thẳng SĐT và báo mẫu payload cho anh Hải/log.
  if (isContactEvent && !contactPhone && !effectiveText) {
    st0.collected = st0.collected || {};
    const cardCount = (Number(st0.collected.contact_card_count) || 0) + 1;
    st0.collected.contact_card_count = cardCount;
    const isUnsupported = /unsupported/i.test(String(rawPayload?.event_name || msgType || ""));
    const addr = getCustomerAddress(st0, true);
    const rawAsk =
      cardCount === 1
        ? `Dạ ${addr} ơi, hiện Zalo chưa hỗ trợ bot đọc số điện thoại dạng danh thiếp ạ. Khi anh/chị nhập số điện thoại vào ô chat sẽ xuất hiện thẻ danh thiếp ngay phía trên, anh/chị tích vào dấu "X" để không gửi dạng danh thiếp rồi gửi giúp em nhé ạ.`
        : isUnsupported
          ? `Dạ ${addr} ơi, hiện Zalo chưa hỗ trợ bot đọc trực tiếp danh thiếp (hoặc định dạng này). Anh/chị gõ giúp em số điện thoại bằng chữ (hoặc chụp ảnh màn hình gửi qua đây) để em ghi nhận nhanh nhé ạ, hoặc liên hệ trực tiếp ${ADMIN_LINE} ạ.`
          : `Dạ em đã nhận danh thiếp ${addr} gửi nhưng hệ thống chưa đọc được số bên trong. Anh/chị gõ giúp em số điện thoại bằng chữ nhé ạ, hoặc liên hệ trực tiếp ${ADMIN_LINE} ạ.`;
    const askText = applyHonorific(rawAsk, st0);
    const sent = await sendZaloMessage(chatId, askText);
    await saveMessageLog({
      message_id: messageId || null,
      chat_id: chatId,
      intent: "CONTACT_CARD_UNREAD",
      msg_type: msgType,
      user_text: "[DANH_THIEP]",
      reply_text: askText,
      sent,
    });
    await saveState({ ...st0, chat_id: chatId });
    return { intent: "CONTACT_CARD_UNREAD", sent };
  }

  let visionNote = "";
  if (hasMedia && imageUrl && (!effectiveText || !extractContact(effectiveText).any)) {
    const info = await extractInfoFromImage(imageUrl);
    if (info) {
      if (info.syntheticText) {
        effectiveText = effectiveText ? `${effectiveText} ${info.syntheticText}` : info.syntheticText;
      }
      if (info.summary) visionNote = `[Ảnh khách gửi - ${info.type}]: ${info.summary}`;
    }
  }

  const isFirst = !st0.exists && history.length === 0;
  const r = await decide(st0, effectiveText, hasMedia, history);
  if (visionNote && r.forward.length === 0) {
  }

  const draftReply = await buildReply(r, { text: effectiveText, history, isFirst });
  const naturalReply = await polishReplyWithGemini(draftReply, {
    text: effectiveText,
    history,
    state: r.next,
    intent: r.intent,
    isFirst,
  });
  const KEEP_BAC_QUOTE =
    (r.intent === "VPOINT_PRICE" || r.intent === "VPOINT_PRICE_ASK" || r.intent === "VPOINT_BUY_PRICE") &&
    r.next?.collected?.custom_price_pct == null;
  const replyText = KEEP_BAC_QUOTE
    ? naturalReply
    : applyHonorific(enforcePronouns(naturalReply), r.next);
  const sent = await sendZaloMessage(chatId, replyText);

  for (const note of r.forward) {
    const smartNote = await summarizeNoteForAdmin(note, {
      state: r.next,
      text: effectiveText,
      history,
      intent: r.intent,
    });
    await forwardToAdmin(smartNote);
  }
  await saveState({ ...r.next, chat_id: chatId });

  const record = {
    message_id: messageId || null,
    chat_id: chatId,
    intent: r.intent,
    msg_type: msgType,
    user_text: text || "[MEDIA]",
    reply_text: replyText,
    sent,
  };
  if (NOTIFY_HANDLED.has(r.intent)) await saveMessageLog(record);
  else await logAndNotify(record);

  return { intent: r.intent, sent };
}


// ---------- Anh Hải báo giá riêng từng khách ----------

export function parseAdminPriceCommand(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  const norm = stripAccents(raw).toLowerCase().trim();

  if (/^(cho gia|danh sach|ds|waiting|list)$/i.test(norm)) {
    return { type: "list" };
  }

  // Dạng có mã khách: "gia #4280b 90", "bao gia 4280b 91.5% ck ngay", "4280b 92"
  const mCode = raw.match(/^(?:(?:gi[aá]|b[aá]o\s*gi[aá]|bg)\s+)?#?([a-zA-Z0-9]{4,12})\s+(\d{2,3}(?:[.,]\d{1,2})?)\s*%?(?:\s+(.+))?$/i);
  if (mCode) {
    const pct = Number(mCode[2].replace(",", "."));
    if (pct >= 40 && pct <= 105) {
      return {
        type: "quote",
        code: mCode[1].toLowerCase(),
        pct,
        note: (mCode[3] || "").trim(),
      };
    }
  }

  // Dạng ngắn chỉ nhắn số %: "90" hoặc "90%" (dùng khi chỉ có 1 khách đang chờ báo giá)
  const mBare = raw.match(/^(\d{2,3}(?:[.,]\d{1,2})?)\s*%?(?:\s+(.+))?$/);
  if (mBare) {
    const pct = Number(mBare[1].replace(",", "."));
    if (pct >= 40 && pct <= 105) {
      return {
        type: "quote",
        code: null,
        pct,
        note: (mBare[2] || "").trim(),
      };
    }
  }

  return null;
}

async function fetchAwaitingPriceCustomers() {
  const { url, key } = getSupabaseConfig();
  if (!url || !key) return [];
  const res = await fetchWithTimeout(
    `${url}/rest/v1/zalo_conversations?select=chat_id,intent,quantity,collected,updated_at&order=updated_at.desc&limit=50`,
    {
      method: "GET",
      headers: { apikey: key, Authorization: `Bearer ${key}` },
    },
    TIMEOUT.SUPABASE
  );
  if (!res.ok) {
    console.warn("[AdminPrice] Supabase HTTP:", res.status);
    return [];
  }
  const rows = await res.json();
  if (!Array.isArray(rows)) return [];
  return rows.filter((r) => r?.collected?.awaiting_price_quote === true);
}

function formatWaitingList(list) {
  if (!list.length) return "Y";
  const lines = ["[Khách đang chờ báo giá]"];
  for (const r of list) {
    const col = r.collected || {};
    const code = col.short_code || getShortCode(r.chat_id);
    const name = col.display_name || r.chat_id;
    const side = r.intent === "sell" ? "bán" : r.intent === "buy" ? "mua" : "chưa rõ";
    const qty = r.quantity != null ? fmt(r.quantity) : "chưa rõ";
    lines.push(`• #${code} | ${name} | ${side} ${qty} VP`);
  }
  lines.push("", "Anh Hải trả lời: gia #<mã> <số %>");
  return lines.join("\n");
}

function buildAdminQuotedCustomerReply(st, pct, note) {
  const qtyText = st.quantity != null ? `cho ${fmt(st.quantity)} VPoint ` : "";
  const extra = note ? ` (${note})` : "";
  if (st.side === "buy") {
    const payLine =
      st.quantity != null
        ? `, tổng chuyển khoản khoảng ${fmt(Math.round(((st.quantity * pct) / 100) * VPOINT_UNIT_VND))}đ`
        : "";
    return applyHonorific(
      `Dạ anh Hải báo giá mua ${qtyText}là ${pct}%${payLine}${extra} ạ. Anh/chị đồng ý thì nhắn em nhé ạ, hoặc liên hệ trực tiếp ${ADMIN_LINE} ạ.`,
      st
    );
  }
  return applyHonorific(
    `Dạ anh Hải báo giá thu mua ${qtyText}là ${pct}%${extra} ạ. Anh/chị đồng ý bán thì gửi giúp em số điện thoại, tên ngân hàng và số tài khoản để em chuyển anh Hải xử lý nhé ạ.`,
    st
  );
}

async function handleAdminReply(parsed) {
  const adminId = parsed.chatId;
  const cmd = parseAdminPriceCommand(parsed.text);
  if (!cmd) {
    return { ok: true, ignored: true, reason: "admin_non_command" };
  }

  const waiting = await fetchAwaitingPriceCustomers();
  if (cmd.type === "list") {
    await sendZaloMessage(adminId, formatWaitingList(waiting));
    return { ok: true, admin_action: "list", count: waiting.length };
  }

  let target = null;
  if (cmd.code) {
    target = waiting.find(
      (r) =>
        String(r?.collected?.short_code || getShortCode(r.chat_id)).toLowerCase() === cmd.code ||
        String(r.chat_id).toLowerCase().endsWith(cmd.code)
    );
    if (!target) {
      await sendZaloMessage(
        adminId,
        `Không tìm thấy khách mã #${cmd.code} đang chờ báo giá.\n\n${formatWaitingList(waiting)}`
      );
      return { ok: true, admin_action: "not_found", code: cmd.code };
    }
  } else {
    if (waiting.length === 0) {
      await sendZaloMessage(adminId, "Y");
      return { ok: true, admin_action: "no_waiting" };
    }
    if (waiting.length > 1) {
      await sendZaloMessage(
        adminId,
        `Đang có ${waiting.length} khách chờ báo giá, anh Hải ghi kèm mã giúp em nhé:\n\n${formatWaitingList(waiting)}`
      );
      return { ok: true, admin_action: "ambiguous", count: waiting.length };
    }
    target = waiting[0];
  }

  const st = await loadState(target.chat_id);
  st.collected = st.collected || {};
  st.collected.custom_price_pct = cmd.pct;
  st.collected.custom_price_note = cmd.note || "";
  st.collected.awaiting_price_quote = false;
  st.collected.price_quoted_at = new Date().toISOString();
  st.collected.price_quoted_date = getVietnamDateStr();
  st.collected.price_quoted_side = st.side || "sell";
  if (st.side === "buy") {
    st.stage = STAGE.BUY_QUOTED;
  } else {
    st.stage = STAGE.SELL_QUOTED;
  }
  st.transaction_status = "quoted";

  const customerMsg = buildAdminQuotedCustomerReply(st, cmd.pct, cmd.note);
  const sent = await sendZaloMessage(target.chat_id, customerMsg);
  await saveState({ ...st, chat_id: target.chat_id });
  await saveMessageLog({
    message_id: parsed.messageId || null,
    chat_id: target.chat_id,
    intent: "ADMIN_PRICE_REPLY",
    msg_type: "text",
    user_text: `[ADMIN] ${parsed.text}`,
    reply_text: customerMsg,
    sent,
  });

  const code = st.collected.short_code || getShortCode(target.chat_id);
  await sendZaloMessage(
    adminId,
    `Đã gửi giá ${cmd.pct}% cho ${customerLabel(st)} (#${code})${sent ? "." : " (gửi Zalo lỗi, anh kiểm tra lại nhé)."}`
  );
  return { ok: true, admin_action: "quoted", target: target.chat_id, pct: cmd.pct, sent };
}


const PRICE_TIMEOUT_MS = 3 * 60 * 1000;

export async function flushTimedOutQuotes() {
  const waiting = await fetchAwaitingPriceCustomers();
  const now = Date.now();
  const processed = [];

  for (const row of waiting) {
    const col = row?.collected || {};
    const requestedAt = Date.parse(col.price_requested_at || "");
    if (!requestedAt || Number.isNaN(requestedAt)) continue;
    if (now - requestedAt < PRICE_TIMEOUT_MS) continue;

    const st = await loadState(row.chat_id);
    st.collected = st.collected || {};
    if (!st.collected.awaiting_price_quote) continue;

    const qty = st.quantity;
    const isBuy = st.side === "buy";
    let msg = "";
    let defaultPct = null;

    if (qty != null && qty > LARGE_AMOUNT) {
      msg = applyHonorific(
        `Dạ với ${fmt(qty)} VPoint (trên 100k), giá sẽ tùy số lượng ạ. Anh/chị liên hệ trực tiếp ${ADMIN_LINE} để được báo giá chi tiết nhé ạ.`,
        st
      );
      st.collected.custom_price_pct = null;
    } else if (isBuy) {
      defaultPct = BUY_RATE_PCT;
      const payLine =
        qty != null
          ? `, tổng chuyển khoản khoảng ${fmt(Math.round(((qty * defaultPct) / 100) * VPOINT_UNIT_VND))}đ`
          : "";
      const qtyText = qty != null ? `cho ${fmt(qty)} VPoint ` : "";
      msg = applyHonorific(
        `Dạ giá mua mặc định ${qtyText}hiện tại là ${defaultPct}%${payLine} ạ. Anh/chị đồng ý thì nhắn em nhé ạ, hoặc liên hệ trực tiếp ${ADMIN_LINE} ạ.`,
        st
      );
      st.collected.custom_price_pct = defaultPct;
    } else {
      defaultPct = sellRate(qty || 0);
      const qtyText = qty != null ? `cho ${fmt(qty)} VPoint ` : "";
      msg = applyHonorific(
        `Dạ mức giá thu mua mặc định ${qtyText}hiện tại là ${defaultPct}% ạ. Anh/chị đồng ý bán thì gửi giúp em số điện thoại, tên ngân hàng và số tài khoản để em chuyển anh Hải xử lý nhé ạ.`,
        st
      );
      st.collected.custom_price_pct = defaultPct;
    }

    st.collected.awaiting_price_quote = false;
    st.collected.price_timeout_sent = true;
    st.collected.price_quoted_at = new Date().toISOString();
    st.collected.price_quoted_date = getVietnamDateStr();
    st.collected.price_quoted_side = st.side || (isBuy ? "buy" : "sell");
    st.stage = isBuy ? STAGE.BUY_QUOTED : STAGE.SELL_QUOTED;
    st.transaction_status = "quoted";

    const sent = await sendZaloMessage(row.chat_id, msg);
    await saveState({ ...st, chat_id: row.chat_id });
    await saveMessageLog({
      message_id: null,
      chat_id: row.chat_id,
      intent: "PRICE_TIMEOUT_DEFAULT",
      msg_type: "system",
      user_text: "[AUTO_3MIN_TIMEOUT]",
      reply_text: msg,
      sent,
    });

    const code = st.collected.short_code || getShortCode(row.chat_id);
    const label = defaultPct != null ? `${defaultPct}% (mặc định)` : "liên hệ trực tiếp (trên 100k)";
    await forwardToAdmin(
      `[Quá 3 phút - bot đã báo giá mặc định]\n• Mã: #${code}\n• Khách: ${customerLabel(st)}\n• Đã báo: ${label}`
    );

    processed.push({ chat_id: row.chat_id, defaultPct, sent });
  }

  return processed;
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
    try {
      const adminRes = await handleAdminReply(parsed);
      return res.status(200).json(adminRes);
    } catch (e) {
      console.error("[Webhook] admin reply failed:", e?.message || e);
      return res.status(200).json({ ok: false, error: "admin_handler_failed" });
    }
  }

  if (!parsed.text && !parsed.hasMedia && !parsed.contactPhone && !parsed.isContactEvent) {
    console.log("[Webhook] Ignored payload without text/media/contact:", JSON.stringify(payload).slice(0, 600));
    return res.status(200).json({ ok: true, ignored: true });
  }

  try {
    const result = await handleMessage(parsed);
    return res.status(200).json({ ok: true, ...result });
  } catch (e) {
    // Lỗi nội bộ (ví dụ không đọc được trạng thái): vẫn trả lời khách, không đổi trạng thái.
    console.error("[Webhook] handler failed:", e?.message || e);
    try {
      await sendZaloMessage(parsed.chatId, FALLBACK_GENERAL);
    } catch {}
    return res.status(200).json({ ok: true, error: "internal" });
  }
}

function extractZaloMessage(payload) {
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
  const messageObj = data?.message || payload?.message || {};
  const senderObj = data?.sender || payload?.sender || messageObj?.from || {};

  const text =
    messageObj?.text ?? messageObj?.msg ?? messageObj?.caption ?? data?.text ?? payload?.text ?? "";

  const chatId =
    messageObj?.chat?.id ?? senderObj?.id ?? data?.chat_id ?? data?.user_id ?? payload?.chat_id ?? payload?.user_id ?? "";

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

  const displayName = String(
    messageObj?.from?.display_name ??
    senderObj?.display_name ??
    senderObj?.name ??
    data?.display_name ??
    payload?.display_name ??
    ""
  ).trim();

  const msgType = String(messageObj?.message_type || messageObj?.msg_type || data?.msg_type || payload?.event_name || "text").toLowerCase();
  const hasMedia = attachments.length > 0 || Boolean(messageObj?.photo_url) || /photo|image|sticker|file|media|audio|video|voice/.test(msgType);
  const isContactEvent = isContactEventPayload(payload, msgType);
  const contactPhone = findContactPhoneInPayload(payload);
  const imageUrl = findImageUrlInPayload(payload);

  if (!text && (hasMedia || isContactEvent || !contactPhone)) {
    console.log("[Webhook] non-text/contact payload:", JSON.stringify(payload).slice(0, 800));
  }

  return {
    text: String(text || "").trim(),
    chatId: String(chatId || "").trim(),
    messageId: String(messageId || "").trim(),
    msgType,
    hasMedia,
    isContactEvent,
    contactPhone,
    imageUrl,
    displayName,
    rawPayload: payload,
  };
}
