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
// Áp dụng cho mọi nội dung gửi đi, kể cả khi Gemini viết sai.
export function enforcePronouns(text) {
  return String(text || "")
    .replace(/(?<!\p{L})(bạn|bác)(?!\p{L})/giu, (m) =>
      isUpperCase(m[0]) ? "Anh/Chị" : "anh/chị"
    )
    .replace(/(?<!\p{L})(mình|tôi)(?!\p{L})/giu, (m) =>
      isUpperCase(m[0]) ? "Em" : "em"
    );
}

// Cron chỉ chạy khi có CRON_SECRET và header khớp. Thiếu secret thì từ chối.
export function isAuthorizedCron(req) {
  const cronSecret = (process.env.CRON_SECRET || "").trim();
  if (!cronSecret) return false;

  const authHeader = getHeader(req, "authorization").trim();
  const customHeader = getHeader(req, "x-cron-secret").trim();
  return authHeader === `Bearer ${cronSecret}` || customHeader === cronSecret;
}

export async function sendZaloMessage(chatId, rawText) {
  const text = enforcePronouns(rawText);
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
