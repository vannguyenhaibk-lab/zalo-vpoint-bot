const ZALO_BOT_API_BASE = "https://bot-api.zaloplatforms.com";

function getEnv(name) {
  return process.env[name] || "";
}

function getSupabaseConfig() {
  return {
    url: getEnv("SUPABASE_URL").replace(/\/+$/, ""),
    key: getEnv("SUPABASE_SERVICE_ROLE_KEY") || getEnv("SUPABASE_ANON_KEY"),
  };
}

function extractIncomingPayload(body) {
  const data = body?.data || body?.message || body || {};
  const sender = data.from || data.sender || body?.sender || {};
  const chat = data.chat || body?.chat || {};

  const chatId = String(
    chat.id ||
      data.chat_id ||
      sender.id ||
      body?.chat_id ||
      body?.sender_id ||
      ""
  ).trim();

  const messageId = String(
    data.message_id ||
      data.id ||
      body?.message_id ||
      body?.event_id ||
      ""
  ).trim();

  const msgType = String(
    data.msg_type || data.type || body?.event_name || "text"
  ).toLowerCase();

  const text = String(
    data.text ||
      data.message ||
      data.caption ||
      body?.text ||
      ""
  ).trim();

  const attachments = Array.isArray(data.attachments)
    ? data.attachments
    : Array.isArray(body?.attachments)
      ? body.attachments
      : [];

  const hasMedia =
    attachments.length > 0 ||
    /photo|image|sticker|file|media|audio|video/.test(msgType);

  return { chatId, messageId, msgType, text, hasMedia };
}

async function isDuplicateMessage(messageId) {
  if (!messageId) return false;
  const { url, key } = getSupabaseConfig();
  if (!url || !key) return false;

  try {
    const res = await fetch(
      `${url}/rest/v1/zalo_messages?message_id=eq.${encodeURIComponent(
        messageId
      )}&select=id&limit=1`,
      {
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
        },
      }
    );
    if (!res.ok) return false;
    const rows = await res.json();
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return false;
  }
}

async function fetchRecentChatHistory(chatId, limit = 6) {
  if (!chatId) return [];
  const { url, key } = getSupabaseConfig();
  if (!url || !key) return [];

  try {
    const res = await fetch(
      `${url}/rest/v1/zalo_messages?chat_id=eq.${encodeURIComponent(
        chatId
      )}&select=intent,user_text,reply_text,created_at&order=created_at.desc&limit=${limit}`,
      {
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
        },
      }
    );
    if (!res.ok) return [];
    const rows = await res.json();
    return Array.isArray(rows) ? rows.reverse() : [];
  } catch {
    return [];
  }
}

async function fetchBangGiaFallback() {
  const { url, key } = getSupabaseConfig();
  if (!url || !key) return "";

  try {
    const res = await fetch(
      `${url}/rest/v1/bang_gia?select=hang_muc,chi_tiet&order=id.asc`,
      {
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
        },
      }
    );
    if (!res.ok) return "";
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) return "";
    return rows
      .map((r) => `- ${r.hang_muc || r.ten || r.loai || "Mục"}: ${r.chi_tiet ?? r.gia ?? r.don_gia ?? ""}`)
      .join("\n");
  } catch {
    return "";
  }
}

function findPreviousPriceQuote(history) {
  if (!Array.isArray(history) || history.length === 0) return null;
  for (let i = history.length - 1; i >= 0; i--) {
    const row = history[i];
    if (
      row?.intent === "VPOINT_PRICE" &&
      row?.reply_text &&
      /(90%|92%|93%|kiểm tra lại|báo giá)/i.test(row.reply_text)
    ) {
      return row.reply_text;
    }
  }
  return null;
}

function extractVPointAmount(text) {
  const t = String(text || "").toLowerCase().replace(/,/g, ".");
  const kMatch = t.match(/(\d+(?:\.\d+)?)\s*(k|nghìn|ngàn)\b/);
  if (kMatch) return Math.round(parseFloat(kMatch[1]) * 1000);

  const numMatch = t.match(/\b(\d{3,7})\b/);
  if (numMatch) {
    const val = parseInt(numMatch[1], 10);
    return val >= 1000 ? val : null;
  }
  return null;
}

function detectIntentWithHistory(text, hasMedia, history) {
  if (hasMedia && !text) return "MEDIA_RECEIPT";
  const t = String(text || "").toLowerCase();

  if (/vpoint|điểm vin|tỷ giá|bảng giá|thu mua|vinclub/.test(t)) return "VPOINT_PRICE";
  if (/vinschool|học phí|đóng học|biên lai/.test(t)) return "VINSCHOOL";
  if (/vinfast|voucher xe|mua xe|vf\s*\d/.test(t)) return "VINFAST";
  if (/vinmec|gói khám|khám bệnh|thẻ sức khỏe/.test(t)) return "VINMEC";
  if (/uy tín|an toàn|cách giao dịch|quy trình|chuyển khoản/.test(t)) return "TRUST_PROCESS";
  if (/chốt|bán|mua|cần gấp|0\d{8,10}/.test(t)) return "LEAD";

  const lastRow = history?.[history.length - 1];
  const lastWasAskVPoint =
    lastRow?.intent === "VPOINT_PRICE" &&
    /bao nhiêu vpoint|vinclub/i.test(lastRow?.reply_text || "");

  if (lastWasAskVPoint && extractVPointAmount(t) !== null) {
    return "VPOINT_PRICE";
  }

  return "GENERAL";
}

function buildDeterministicVPointReply(text, history, bangGiaDb) {
  const amount = extractVPointAmount(text);
  const previousQuote = findPreviousPriceQuote(history);

  if (!amount) {
    return (
      "Dạ bạn đang có bao nhiêu VPoint ạ? Nếu được bạn chụp giúp mình ảnh màn hình VinClub để dễ đối chiếu nhé." +
      (bangGiaDb ? `\nBảng giá tham khảo hiện tại:\n${bangGiaDb}` : "\n(Từ 10k trở lên giá 92%, dưới 10k giá 90%.)")
    );
  }

  if (amount > 100000) {
    return `Dạ với số lượng ${amount.toLocaleString("vi-VN")} VPoint (trên 100k), để em kiểm tra lại rồi em báo ngay cho anh/chị ạ.`;
  }

  const rateLabel = amount >= 10000 ? "92%" : "90%";
  const currentQuoteLine = `Với ${amount.toLocaleString("vi-VN")} VPoint, mức giá hiện tại là ${rateLabel} ạ.`;

  if (previousQuote) {
    const compactOld = previousQuote.replace(/\s+/g, " ").trim().slice(0, 220);
    return (
      `Dạ giá vẫn chưa thay đổi gì ạ. Báo giá cũ của anh/chị trước đó: "${compactOld}".\n` +
      `${currentQuoteLine} Anh/chị gửi thêm ảnh VinClub (nếu có) để chốt giao dịch nhé.`
    );
  }

  return `${currentQuoteLine} Anh/chị chụp giúp mình ảnh VinClub để xác nhận thêm nhé.`;
}

function buildPromptByIntent(intent, text) {
  const base =
    "Bạn là trợ lý Zalo của Hải. Trả lời ngắn gọn, lịch sự, rõ ràng bằng tiếng Việt, không bịa số liệu.";
  switch (intent) {
    case "VINSCHOOL":
      return `${base} Khách hỏi về đóng học phí Vinschool: "${text}". Hỏi mã học sinh/hóa đơn hoặc số tiền cần đóng.`;
    case "VINFAST":
      return `${base} Khách hỏi về voucher VinFast: "${text}". Hỏi mệnh giá, hạn dùng và dòng xe.`;
    case "VINMEC":
      return `${base} Khách hỏi về voucher Vinmec: "${text}". Hỏi loại gói/mệnh giá và hạn dùng.`;
    case "TRUST_PROCESS":
      return `${base} Khách hỏi về uy tín/quy trình giao dịch: "${text}". Giải thích ngắn gọn, minh bạch.`;
    case "LEAD":
      return `${base} Khách có nhu cầu chốt giao dịch: "${text}". Xác nhận đã ghi nhận và hỏi thông tin liên hệ/số lượng.`;
    default:
      return `${base} Khách nhắn: "${text}". Giới thiệu ngắn 4 mảng hỗ trợ (VPoint, Vinschool, VinFast, Vinmec) và hỏi khách cần mục nào.`;
  }
}

async function callGemini(prompt) {
  const apiKey = getEnv("GEMINI_API_KEY");
  const model = getEnv("GEMINI_MODEL") || "gemini-2.5-flash";
  if (!apiKey) throw new Error("Missing GEMINI_API_KEY");

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
      }),
    }
  );

  if (!res.ok) {
    throw new Error(`Gemini HTTP ${res.status}`);
  }
  const data = await res.json();
  return (
    data?.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || "")
      .join("")
      .trim() || ""
  );
}

async function sendZaloMessage(chatId, text) {
  const token = getEnv("ZALO_BOT_TOKEN");
  if (!token || !chatId || !text) return false;

  const res = await fetch(`${ZALO_BOT_API_BASE}/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
    }),
  });
  return res.ok;
}

async function saveMessageLog(payload) {
  const { url, key } = getSupabaseConfig();
  if (!url || !key) return;

  try {
    await fetch(`${url}/rest/v1/zalo_messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: key,
        Authorization: `Bearer ${key}`,
        Prefer: "return=minimal",
      },
      body: JSON.stringify(payload),
    });
  } catch {
    // Bỏ qua lỗi ghi log để không chặn phản hồi webhook
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(200).json({ ok: true, service: "zalo-vpoint-bot" });
  }

  const body = req.body || {};
  const { chatId, messageId, msgType, text, hasMedia } = extractIncomingPayload(body);

  if (!chatId) {
    return res.status(200).json({ ok: true, skipped: "missing_chat_id" });
  }

  if (await isDuplicateMessage(messageId)) {
    return res.status(200).json({ ok: true, duplicate: true });
  }

  const history = await fetchRecentChatHistory(chatId, 6);
  const intent = detectIntentWithHistory(text, hasMedia, history);
  let replyText = "";

  if (intent === "MEDIA_RECEIPT") {
    replyText =
      "Mình đã nhận ảnh VinClub/tệp đính kèm. Bạn nhắn giúp mình số lượng VPoint cụ thể để mình báo giá chuẩn ngay nhé!";
  } else if (intent === "VPOINT_PRICE") {
    const bangGia = await fetchBangGiaFallback();
    const deterministicReply = buildDeterministicVPointReply(text, history, bangGia);
    try {
      const prompt =
        `Bạn là trợ lý Zalo của Hải. Hãy diễn đạt lại ngắn gọn, tự nhiên, lịch sự bằng tiếng Việt đúng nội dung sau (không tự ý đổi phần trăm giá hay số lượng):\n` +
        `${deterministicReply}\n` +
        `Tin nhắn khách: "${text}"`;
      const aiText = await callGemini(prompt);
      replyText = aiText || deterministicReply;
    } catch {
      replyText = deterministicReply;
    }
  } else {
    try {
      replyText = await callGemini(buildPromptByIntent(intent, text));
    } catch {
      if (intent === "VINSCHOOL") {
        replyText =
          "Hải hỗ trợ đóng học phí Vinschool toàn quốc. Bạn gửi mã học sinh/hóa đơn hoặc số tiền cần đóng để báo chiết khấu nhé.";
      } else if (intent === "VINFAST") {
        replyText =
          "Mình nhận thu mua/bán voucher VinFast. Bạn gửi mệnh giá, hạn dùng và dòng xe áp dụng để báo giá sát nhất nhé.";
      } else if (intent === "VINMEC") {
        replyText =
          "Mình nhận thu mua/bán voucher Vinmec. Bạn gửi loại gói/mệnh giá và hạn dùng để kiểm tra nhé.";
      } else if (intent === "LEAD") {
        replyText = "Mình đã ghi nhận thông tin của bạn. Hải sẽ liên hệ lại trực tiếp ngay nhé.";
      } else {
        replyText =
          "Chào bạn, Hải hỗ trợ:\n1. Thu mua/bán VPoint\n2. Đóng học phí Vinschool\n3. Voucher VinFast\n4. Voucher Vinmec\nBạn cần mục nào nhắn mình nhé!";
      }
    }
  }

  const sent = await sendZaloMessage(chatId, replyText);

  await saveMessageLog({
    message_id: messageId || null,
    chat_id: chatId,
    intent,
    msg_type: msgType,
    user_text: text || (hasMedia ? "[MEDIA]" : ""),
    reply_text: replyText,
    sent,
  });

  return res.status(200).json({ ok: true, intent, sent });
}
