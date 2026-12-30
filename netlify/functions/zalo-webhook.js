import { createClient } from "@supabase/supabase-js";

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

export async function handler(event) {
  if (event.httpMethod !== "POST") {
    return { statusCode: 200, body: "OK" };
  }

  try {
    const body = JSON.parse(event.body || "{}");
    const chatId = String(body?.message?.chat?.id || body?.chat_id || "").trim();
    const text = String(body?.message?.text || body?.text || "").trim();
    const name = body?.message?.from?.first_name || "Khách";

    if (!chatId) {
      return { statusCode: 200, body: "OK" };
    }

    // Lưu chat_id nếu chưa tồn tại
    await supabase
      .from("khach_hang")
      .upsert(
        { chat_id: chatId, ten: name, nhom: "chung", cap_nhat_luc: new Date().toISOString() },
        { onConflict: "chat_id", ignoreDuplicates: true }
      );

    if (text) {
      const reply = await hoiGemini(text);
      await guiTinZalo(chatId, reply);
    }
  } catch (err) {
    console.error("Webhook error:", err);
  }

  return { statusCode: 200, body: "OK" };
}

async function hoiGemini(cauHoiKhach) {
  const { data: bangGia } = await supabase
    .from("bang_gia")
    .select("hang_muc, chi_tiet");

  const context = (bangGia || [])
    .map((row) => `${row.hang_muc} - ${row.chi_tiet}`)
    .join("\n");

  const prompt = [
    "Bạn là Trợ lý VPoint - Nguyễn Văn Hải, tư vấn ngắn gọn, lịch sự bằng tiếng Việt.",
    "Chỉ dựa vào bảng giá và quy tắc sau (không tự bịa giá, tuyệt đối không hỏi mật khẩu hoặc mã OTP):",
    context,
    `Khách hỏi: ${cauHoiKhach}`
  ].join("\n");

  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(process.env.GEMINI_KEY)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.2 }
    })
  });

  const json = await res.json();
  return (
    json?.candidates?.[0]?.content?.parts?.[0]?.text ||
    "Mình đã nhận thông tin, để anh Hải kiểm tra và phản hồi ngay nhé."
  );
}

async function guiTinZalo(chatId, text) {
  const url = `https://bot-api.zaloplatforms.com/bot${process.env.ZALO_TOKEN}/sendMessage`;
  await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: String(text) })
  });
}
