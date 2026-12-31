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
  const messageObj = payload?.message || payload?.data?.message || payload?.data || {};
  const senderObj = payload?.sender || payload?.data?.sender || messageObj?.from || {};

  const text = messageObj?.text || messageObj?.msg || payload?.text || "";
  const chatId =
    messageObj?.chat?.id ||
    senderObj?.id ||
    payload?.chat_id ||
    payload?.user_id ||
    "";

  return {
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
    throw new Error(`Gemini HTTP ${response.status}`);
  }

  let data = null;
  try {
    data = JSON.parse(rawText);
  } catch {
    data = null;
  }

  return (
    data?.candidates?.[0]?.content?.parts
      ?.map((p) => p?.text || "")
      .join("")
      .trim() || ""
  );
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
    const res = await fetch(`${supabaseUrl}/rest/v1/bang_gia?select=*`, {
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`,
      },
    });
    if (!res.ok) return "";
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) return "";
    return rows
      .map((r) => `- ${r.ten || r.loai || "VPoint"}: ${r.gia ?? r.don_gia ?? ""}`)
      .join("\n");
  } catch (e) {
    console.error("[Supabase] bang_gia fetch failed:", e?.message || e);
    return "";
  }
}

async function sendZaloMessage(chatId, text) {
  const botToken = (process.env.ZALO_BOT_TOKEN || "").trim();
  if (!botToken || !chatId || !text) return;

  const url = `https://bot-api.zalo.me/bot${encodeURIComponent(botToken)}/sendMessage`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      chat_id: chatId,
      text,
    }),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    console.error("[Zalo] sendMessage lỗi HTTP:", res.status, errBody);
  }
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({ ok: true, service: "zalo-webhook" });
  }

  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  const expectedSecret = (process.env.ZALO_WEBHOOK_SECRET || "").trim();
  const receivedSecret = (
    getHeader(req, "x-bot-api-secret-token") ||
    getHeader(req, "x-zalo-webhook-secret") ||
    ""
  ).trim();

  if (expectedSecret && receivedSecret !== expectedSecret) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const payload = parseJsonBody(req);
  const { text, chatId } = extractZaloMessage(payload);

  if (!text) {
    return res.status(200).json({ ok: true, ignored: true });
  }

  const isPriceQuery = /vpoint|giá|bảng giá/i.test(text);
  let replyText = "";

  try {
    const prompt = isPriceQuery
      ? `Khách hỏi trên Zalo: "${text}". Hãy trả lời ngắn gọn, lịch sự bằng tiếng Việt về bảng giá VPoint (nếu thiếu số liệu cụ thể thì báo đang cập nhật).`
      : `Bạn là trợ lý VPoint của Nguyễn Văn Hải. Trả lời ngắn gọn, tự nhiên bằng tiếng Việt cho tin nhắn: "${text}"`;

    replyText = await callGemini(prompt);
  } catch {
    if (isPriceQuery) {
      const bangGia = await fetchBangGiaFallback();
      replyText = bangGia
        ? `Bảng giá VPoint hiện tại:\n${bangGia}`
        : "Hệ thống AI đang bận, mình đã ghi nhận yêu cầu báo giá VPoint và sẽ phản hồi sớm.";
    } else {
      replyText = "Mình đã nhận tin nhắn, hệ thống đang tạm gián đoạn nên sẽ phản hồi lại ngay.";
    }
  }

  try {
    await sendZaloMessage(chatId, replyText);
  } catch (e) {
    console.error("[Webhook] sendZaloMessage fetch failed:", e?.message || e);
  }

  return res.status(200).json({ ok: true });
}
