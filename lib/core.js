// lib/core.js
export const DEFAULT_ZALO_API_BASE = "https://bot-api.zaloplatforms.com";
export const FOLLOWUP_DELAY_MS = 30 * 60 * 1000;
export const FOLLOWUP_30D_MS = 30 * 24 * 60 * 60 * 1000;
export const MONTHLY_REMINDER_TEXT = "Em vẫn thu vpoint nhé. Có vpoint báo em";
export const GREETING =
  "Chào anh chị! Em là trợ lý VPoint của A Hải. Em có thể giúp gì cho anh chị?";

export const TIMEOUT = {
  supabase: 4000,
  gemini: 5000,
  zalo: 5000,
  followupQuery: 6000,
};

export function getHeader(req, name) {
  const target = name.toLowerCase();
  if (req.headers && typeof req.headers.get === "function") {
    return req.headers.get(target) || "";
  }
  const headers = req.headers || {};
  return headers[target] || headers[name] || "";
}

export function parseJsonBody(req) {
  if (!req.body) return {};
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return req.body;
}

export function getSupabaseConfig() {
  const url = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const key = (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    ""
  ).trim();
  return { url, key };
}

export async function fetchWithTimeout(url, options = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

const isUpperCase = (ch) => ch !== ch.toLowerCase();

// Quy định xưng hô: bot xưng "em", gọi khách là "anh/chị".
export function enforcePronouns(text) {
  return String(text || "")
    .replace(/(?<!\p{L})(bạn|bác)(?!\p{L})/giu, (m) =>
      isUpperCase(m[0]) ? "Anh/Chị" : "anh/chị"
    )
    .replace(/(?<!\p{L})(mình|tôi)(?!\p{L})/giu, (m) =>
      isUpperCase(m[0]) ? "Em" : "em"
    );
}

export function isAuthorizedCron(req) {
  const cronSecret = (process.env.CRON_SECRET || "").trim();
  if (!cronSecret) return false;

  const authHeader = getHeader(req, "authorization").trim();
  const customHeader = getHeader(req, "x-cron-secret").trim();
  return authHeader === `Bearer ${cronSecret}` || customHeader === cronSecret;
}

// Gửi tin nguyên văn, không đổi xưng hô (dùng cho admin).
export async function sendRawZaloMessage(chatId, text) {
  const botToken = (process.env.ZALO_BOT_TOKEN || process.env.ZALO_TOKEN || "").trim();
  const apiBase = (process.env.ZALO_BOT_API_BASE || DEFAULT_ZALO_API_BASE)
    .trim()
    .replace(/\/+$/, "");

  if (!botToken || !chatId || !text) {
    console.warn("[Zalo] Skip send:", {
      hasToken: Boolean(botToken),
      hasChatId: Boolean(chatId),
      hasText: Boolean(text),
    });
    return false;
  }

  const url = `${apiBase}/bot${encodeURIComponent(botToken)}/sendMessage`;

  try {
    const res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text }),
      },
      TIMEOUT.zalo
    );

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      console.error("[Zalo] sendMessage HTTP:", res.status, errBody.slice(0, 400));
      return false;
    }
    return true;
  } catch (e) {
    console.error(
      "[Zalo] sendMessage network error:",
      apiBase,
      e?.cause?.code || e?.message || e
    );
    return false;
  }
}

// Gửi tin cho khách, luôn qua enforcePronouns.
export async function sendZaloMessage(chatId, rawText) {
  return sendRawZaloMessage(chatId, enforcePronouns(rawText));
}

export async function saveMessageLog(record) {
  const { url, key } = getSupabaseConfig();
  if (!url || !key) return;

  try {
    const res = await fetchWithTimeout(
      `${url}/rest/v1/zalo_messages`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: key,
          Authorization: `Bearer ${key}`,
          Prefer: "return=minimal",
        },
        body: JSON.stringify(record),
      },
      TIMEOUT.supabase
    );
    if (!res.ok) {
      const err = await res.text().catch(() => "");
      console.error("[Supabase] saveMessageLog HTTP:", res.status, err.slice(0, 300));
    }
  } catch (e) {
    console.error("[Supabase] saveMessageLog failed:", e?.message || e);
  }
}

export async function fetchBangGiaRows() {
  const { url, key } = getSupabaseConfig();
  if (!url || !key) return [];

  try {
    const res = await fetchWithTimeout(
      `${url}/rest/v1/bang_gia?select=*`,
      { headers: { apikey: key, Authorization: `Bearer ${key}` } },
      TIMEOUT.supabase
    );
    if (!res.ok) {
      console.error("[Supabase] bang_gia HTTP:", res.status);
      return [];
    }
    const rows = await res.json();
    return Array.isArray(rows) ? rows : [];
  } catch (e) {
    console.error("[Supabase] bang_gia fetch failed:", e?.message || e);
    return [];
  }
}

export async function ensureConversation(chatId) {
  const { url, key } = getSupabaseConfig();
  if (!url || !key || !chatId) return;

  try {
    const res = await fetchWithTimeout(
      `${url}/rest/v1/zalo_conversations?on_conflict=chat_id`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: key,
          Authorization: `Bearer ${key}`,
          Prefer: "resolution=merge-duplicates,return=minimal",
        },
        body: JSON.stringify([{ chat_id: chatId }]),
      },
      TIMEOUT.supabase
    );
    if (!res.ok) {
      const err = await res.text().catch(() => "");
      console.error("[Supabase] ensureConversation HTTP:", res.status, err.slice(0, 300));
    }
  } catch (e) {
    console.error("[Supabase] ensureConversation failed:", e?.message || e);
  }
}

// ---------- Gửi cho admin ----------

function truncate(value, max) {
  const s = String(value || "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max) + "..." : s;
}

// Các intent cần báo admin. Gồm luồng bán, luồng mua, chuyển điểm và thông tin thanh toán.
const ADMIN_NOTIFY_INTENTS = new Set([
  "VPOINT_PRICE",
  "VPOINT_BUY_ASK",
  "VPOINT_BUY_CAR",
  "VPOINT_BUY_SCHOOL",
  "VPOINT_BUY_OTHER",
  "VPOINT_BUY_PRICE",
  "VPOINT_TRANSFER",
  "VPOINT_SELL_PAYMENT",
  "VPOINT_BANK_INFO",
]);

export function shouldNotifyAdmin(intent) {
  const s = String(intent || "");
  return ADMIN_NOTIFY_INTENTS.has(s) || s.startsWith("FOLLOWUP_");
}

// Gửi nội dung đầy đủ cho admin (ví dụ thông tin thanh toán của khách).
export async function forwardToAdmin(text) {
  const adminId = (process.env.ADMIN_CHAT_ID || "").trim();
  if (!adminId) {
    console.warn("[Admin] ADMIN_CHAT_ID chưa được đặt, không chuyển được thông tin");
    return false;
  }
  const ok = await sendRawZaloMessage(adminId, text);
  console.log("[Admin] forward gửi:", ok);
  return ok;
}

export async function notifyAdmin({ chatId, intent, userText, replyText, sent }) {
  const adminId = (process.env.ADMIN_CHAT_ID || "").trim();
  if (!adminId) {
    console.warn("[Admin] ADMIN_CHAT_ID chưa được đặt, bỏ qua báo cáo");
    return false;
  }
  if (!shouldNotifyAdmin(intent)) {
    console.log("[Admin] bỏ qua intent không cần báo cáo:", intent);
    return false;
  }
  if (String(chatId) === adminId) return false;

  const report = [
    "[Bot báo cáo]",
    `• Khách: ${chatId}`,
    `• Phân loại: ${intent}`,
    `• Khách hỏi: "${truncate(userText, 200)}"`,
    `• Bot đáp: "${truncate(replyText, 300)}"`,
    `• Trạng thái: ${sent ? "Đã gửi (sent: true)" : "Gửi lỗi (sent: false)"}`,
  ].join("\n");

  const ok = await sendRawZaloMessage(adminId, report);
  console.log("[Admin] báo cáo gửi:", ok, "intent:", intent);
  return ok;
}

// Lưu log, rồi báo admin nếu cần. Dùng thay cho saveMessageLog.
export async function logAndNotify(record) {
  await saveMessageLog(record);
  await notifyAdmin({
    chatId: record.chat_id,
    intent: record.intent,
    userText: record.user_text,
    replyText: record.reply_text,
    sent: record.sent,
  });
}
