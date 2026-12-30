// api/zalo-webhook.js
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";

function getHeader(req, name) {
  const target = name.toLowerCase();
  if (req.headers && typeof req.headers.get === "function") {
    return req.headers.get(target) || "";
  }
  const headers = req.headers || {};
  return headers[target] || headers[name] || "";
}

function parseJsonBody(req) {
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

function extractZaloMessage(payload) {
  const event = payload?.event_name || payload?.event || "";
  const messageObj = payload?.message || payload?.data?.message || payload?.data || {};
  const senderObj = payload?.sender || payload?.data?.sender || messageObj?.from || {};

  const text =
    messageObj?.text ||
    messageObj?.msg ||
    payload?.text ||
    "";

  const chatId =
    messageObj?.chat?.id ||
    senderObj?.id ||
    payload?.chat_id ||
    payload?.user_id ||
    "";

  return {
    event,
    text: String(text || "").trim(),
    chatId: String(chatId || "").trim(),
  };
}

async function callGemini(promptText) {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    throw new Error("Missing GEMINI_API_KEY");
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    GEMINI_MODEL
  )}:generateContent`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [{ text: promptText }],
        },
      ],
      generationConfig: {
        temperature: 0.4,
        maxOutputTokens: 600,
      },
    }),
  });

  const rawText = await response.text();
  let data = null;
  try {
    data = JSON.parse(rawText);
  } catch {
    data = null;
  }

  if (!response.ok) {
    console.error(
      "[Gemini] API generateContent trả lỗi HTTP.",
      JSON.stringify({
        status: response.status,
        model: GEMINI_MODEL,
        authMode: "x-goog-api-key",
        message: rawText,
      })
    );
    const err = new Error(`Gemini HTTP ${response.status}`);
    err.status = response.status;
    throw err;
  }

  const reply =
    data?.candidates?.[0]?.content?.parts
      ?.map((p) => p?.text || "")
      .join("")
      .trim() || "";

  return reply;
}

async function fetchBangGiaFallback() {
  const supabaseUrl = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const supabaseKey = (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    ""
  ).trim();

  if (!supabaseUrl || !supabaseKey) return "";

  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/bang_gia?select=*`, { headers: { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}`,
      },
    });
    if (!res.ok) return "";
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) return "";
    return rows
      .map((r) => `- ${r.ten \vert{}\vert{} r.loai \vert{}\vert{} "VPoint"}: ${r.gia ?? r.don_gia ?? ""}`)
      .join("\n");
  } catch (e) {
    console.error("[Supabase] bang_gia fetch failed:", e?.message || e);
    return "";
  }
}

async function sendZaloMessage(chatId, text) {
  const botToken = (process.env.ZALO_BOT_TOKEN || "").trim();
  if (!botToken || !chatId || !text) return;

  const url = `
