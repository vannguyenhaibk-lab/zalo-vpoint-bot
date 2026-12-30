const GEMINI_MODEL = "gemini-2.5-flash";

function getEnv(names, fallback = "") {
  for (const name of names) {
    const val = process.env[name];
    if (typeof val === "string" && val.trim() !== "") {
      return val.trim();
    }
  }
  return fallback;
}

function jsonResponse(statusCode, payload) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
  };
}

function verifyZaloSecret(headers = {}) {
  const expected = getEnv(["ZALO_WEBHOOK_SECRET", "ZALO_SECRET_TOKEN"]);
  if (!expected) return true;

  const normalized = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
  );
  const received =
    normalized["x-zalo-bot-secret-token"] ||
    normalized["x-bot-api-secret-token"] ||
    normalized["x-webhook-secret"] ||
    "";

  return String(received).trim() === expected;
}

async function fetchBangGia() {
  const supabaseUrl = getEnv(["SUPABASE_URL"]).replace(/\/+$/, "");
  const serviceKey = getEnv([
    "SUPABASE_SERVICE_ROLE_KEY",
    "SUPABASE_ANON_KEY",
  ]);

  if (!supabaseUrl || !serviceKey) {
    throw new Error("Thiếu SUPABASE_URL hoặc SUPABASE_SERVICE_ROLE_KEY");
  }

  const endpoint = `${supabaseUrl}/rest/v1/bang_gia?select=*`;
  const res = await fetch(endpoint, {
    method: "GET",
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      Accept: "application/json",
    },
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      `[Supabase] Lỗi truy vấn public.bang_gia (${res.status}): ${text}`
    );
  }

  const rows = JSON.parse(text);
  return Array.isArray(rows) ? rows : [];
}

function formatBangGiaFallback(rows) {
  if (!rows.length) {
    return "Hiện chưa có dữ liệu bảng giá VPoint trên hệ thống. Vui lòng liên hệ hỗ trợ trực tiếp.";
  }

  const lines = rows.map((row, idx) => {
    const ten =
      row.ten_goi || row.goi || row.dich_vu || row.name || row.title || `Mục ${idx + 1}`;
    const gia =
      row.gia || row.don_gia || row.price || row.muc_gia || row.ghi_chu || "";
    const note = row.mo_ta || row.ghi_chu || "";
    return `- ${ten}${gia ? `: ${gia}` : ""}${note && note !== gia ? ` (${note})` : ""}`;
  });

  return `Bảng giá VPoint hiện tại:\n${lines.join("\n")}`;
}

async function hoiGemini(prompt, systemInstruction = "") {
  const apiKey = getEnv(["GEMINI_KEY", "GEMINI_API_KEY"]);
  if (!apiKey) {
    throw new Error("Thiếu GEMINI_KEY / GEMINI_API_KEY");
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

  const body = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    ...(systemInstruction
      ? { systemInstruction: { parts: [{ text: systemInstruction }] } }
      : {}),
    generationConfig: {
      temperature: 0.3,
      maxOutputTokens: 800,
    },
  };

  const isBearer = apiKey.startsWith("AQ.");
  const headers = {
    "Content-Type": "application/json",
    ...(isBearer
      ? { Authorization: `Bearer ${apiKey}` }
      : { "x-goog-api-key": apiKey }),
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);

  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(
        `[Gemini] API generateContent trả lỗi HTTP. ${JSON.stringify({
          status: res.status,
          model: GEMINI_MODEL,
          authMode: isBearer ? "Bearer" : "x-goog-api-key",
          message: rawText,
        })}`
      );
    }

    const data = JSON.parse(rawText);
    const reply =
      data?.candidates?.[0]?.content?.parts
        ?.map((p) => p?.text || "")
        .join("")
        .trim() || "";

    if (!reply) {
      throw new Error("[Gemini] Phản hồi rỗng từ generateContent");
    }

    return reply;
  } finally {
    clearTimeout(timeout);
  }
}

async function sendZaloMessage(chatId, text) {
  const zaloToken = getEnv(["ZALO_TOKEN", "ZALO_BOT_TOKEN"]);
  if (!zaloToken) {
    throw new Error("Thiếu ZALO_TOKEN");
  }

  const endpoint = `https://bot-api.zalo.me/bot${zaloToken}/sendMessage`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
    }),
  });

  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(`[Zalo] sendMessage lỗi HTTP ${res.status}: ${rawText}`);
  }
  return rawText;
}

function extractIncomingMessage(body) {
  const message = body?.message || body?.data?.message || body?.event?.message || {};
  const chatId =
    message?.chat?.id ||
    body?.message?.chat?.id ||
    body?.sender?.id ||
    body?.user_id ||
    "";
  const text =
    typeof message?.text === "string"
      ? message.text.trim()
      : typeof body?.text === "string"
      ? body.text.trim()
      : "";

  return { chatId: String(chatId || ""), text };
}

export const handler = async (event) => {
  if (event.httpMethod === "GET") {
    return jsonResponse(200, { ok: true, service: "zalo-webhook" });
  }

  if (event.httpMethod !== "POST") {
    return jsonResponse(405, { ok: false, error: "Method not allowed" });
  }

  if (!verifyZaloSecret(event.headers || {})) {
    return jsonResponse(401, { ok: false, error: "Invalid webhook secret" });
  }

  let body = {};
  try {
    body = event.body ? JSON.parse(event.body) : {};
  } catch (err) {
    console.error("[Webhook] JSON parse lỗi:", err?.message || err);
    return jsonResponse(400, { ok: false, error: "Invalid JSON" });
  }

  const { chatId, text } = extractIncomingMessage(body);
  if (!chatId || !text) {
    return jsonResponse(200, { ok: true, ignored: true });
  }

  let bangGiaRows = [];
  try {
    bangGiaRows = await fetchBangGia();
  } catch (err) {
    console.error(err?.message || err);
  }

  const bangGiaContext = JSON.stringify(bangGiaRows, null, 2);
  const systemInstruction = [
    "Bạn là Trợ lý VPoint của Nguyễn Văn Hải.",
    "Trả lời ngắn gọn, rõ ràng, lịch sự bằng tiếng Việt.",
    "Chỉ báo giá và điều kiện dựa trên dữ liệu bảng giá được cung cấp; nếu thiếu thông tin thì nói rõ và hướng dẫn liên hệ hỗ trợ.",
  ].join(" ");

  const prompt = [
    `Tin nhắn khách hàng: "${text}"`,
    `Dữ liệu bảng giá (public.bang_gia):`,
    bangGiaContext,
  ].join("\n\n");

  let replyText = "";
  try {
    replyText = await hoiGemini(prompt, systemInstruction);
  } catch (err) {
    console.error(err?.message || err);
    replyText = formatBangGiaFallback(bangGiaRows);
  }

  try {
    await sendZaloMessage(chatId, replyText);
  } catch (err) {
    console.error(err?.message || err);
    return jsonResponse(500, { ok: false, error: "Failed to send Zalo message" });
  }

  return jsonResponse(200, { ok: true });
};
