import { ApiError, GoogleGenAI } from "@google/genai";
import { createClient } from "@supabase/supabase-js";

const FALLBACK = "Mình đã nhận thông tin, để anh Hải kiểm tra và phản hồi ngay nhé.";
const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";

export default async function handler(request) {
  const ok = new Response("OK", { status: 200 });
  if (request.method !== "POST") {
    return ok;
  }

  try {
    const body = JSON.parse((await request.text()) || "{}");
    const chatId = String(body?.message?.chat?.id || body?.chat_id || "").trim();
    const text = String(body?.message?.text || body?.text || "").trim();
    const name = body?.message?.from?.first_name || "Khách";

    if (!chatId) {
      return ok;
    }

    const supabase = taoSupabase();
    if (!supabase) {
      return ok;
    }

    await luuKhachHang(supabase, chatId, name);

    if (text) {
      const reply = await hoiGemini(supabase, text);
      if (reply) {
        await guiTinZalo(chatId, reply);
      }
    }
  } catch {
    console.error("[zalo-webhook] Không xử lý được webhook hoặc không gửi được tin Zalo.");
  }

  return ok;
}

function taoSupabase() {
  const url = process.env.SUPABASE_URL?.trim();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !serviceRoleKey) {
    console.error("[Supabase] Cần SUPABASE_URL và SUPABASE_SERVICE_ROLE_KEY để kết nối.");
    return null;
  }

  try {
    return createClient(url, serviceRoleKey);
  } catch {
    console.error("[Supabase] Không khởi tạo được kết nối.");
    return null;
  }
}

async function luuKhachHang(supabase, chatId, name) {
  try {
    const { error, status } = await supabase.from("khach_hang").upsert(
      { chat_id: chatId, ten: name, nhom: "chung", cap_nhat_luc: new Date().toISOString() },
      { onConflict: "chat_id", ignoreDuplicates: true }
    );
    if (error) {
      logLoiSupabase("Lỗi lưu khách vào khach_hang.", status, error);
    }
  } catch {
    console.error("[Supabase] Không nhận được kết quả khi lưu khách vào khach_hang.");
  }
}

async function docBangGia(supabase) {
  try {
    const { data, error, status } = await supabase
      .schema("public")
      .from("bang_gia")
      .select("hang_muc, chi_tiet");

    if (error || !Array.isArray(data)) {
      logLoiSupabase("Lỗi đọc hang_muc và chi_tiet từ public.bang_gia.", status, error);
      return null;
    }

    return data
      .map(({ hang_muc, chi_tiet }) =>
        [hang_muc, chi_tiet]
          .map((value) => String(value ?? "").trim())
          .filter(Boolean)
          .join(" - ")
      )
      .filter(Boolean)
      .join("\n");
  } catch {
    console.error("[Supabase] Không xử lý được kết quả truy vấn public.bang_gia.");
    return null;
  }
}

function logLoiSupabase(message, status, error) {
  const code = /^(?:PGRST\d{3}|[0-9A-Z]{5})$/.test(error?.code) ? error.code : undefined;
  console.error(`[Supabase] ${message}`, { status, code });
}

async function hoiGemini(supabase, cauHoiKhach) {
  const bangGia = await docBangGia(supabase);
  if (bangGia === null) {
    return FALLBACK;
  }
  if (!bangGia) {
    console.warn("[zalo-webhook] Gửi fallback vì public.bang_gia không có hang_muc hoặc chi_tiet có nội dung.");
    return FALLBACK;
  }

  const prompt = [
    "Bạn là Trợ lý VPoint - Nguyễn Văn Hải, tư vấn ngắn gọn, lịch sự bằng tiếng Việt.",
    "Chỉ dựa vào bảng giá và quy tắc sau (không tự bịa giá, tuyệt đối không hỏi mật khẩu hoặc mã OTP):",
    bangGia,
    `Khách hỏi: ${cauHoiKhach}`
  ].join("\n");

  const model = process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;

  let result;
  try {
    const apiKey =
      process.env.GEMINI_KEY?.trim() || process.env.GEMINI_API_KEY?.trim();
    const gemini = apiKey ? new GoogleGenAI({ apiKey }) : new GoogleGenAI();
    result = await gemini.models.generateContent({
      model,
      contents: prompt,
      config: { temperature: 0.2 }
    });
  } catch (error) {
    if (error instanceof ApiError) {
      console.error("[Gemini] API generateContent trả lỗi HTTP.", {
        status: error.status,
        model,
        message: error.message
      });
    } else {
      console.error("[Gemini] Không nhận được phản hồi generateContent hợp lệ.", {
        model,
        message: error instanceof Error ? error.message : String(error)
      });
    }
    return FALLBACK;
  }

  if (result?.promptFeedback?.blockReason) {
    console.error("[Gemini] Yêu cầu bị chặn.", { model });
    return FALLBACK;
  }
  if (!Array.isArray(result?.candidates)) {
    console.error("[Gemini] Phản hồi generateContent thiếu danh sách câu trả lời hợp lệ.", { model });
    return FALLBACK;
  }

  const [candidate] = result.candidates;
  if (candidate?.finishReason && candidate.finishReason !== "STOP") {
    console.error("[Gemini] Câu trả lời kết thúc bất thường.", { model });
    return FALLBACK;
  }
  const parts = candidate?.content?.parts ?? [];
  if (!Array.isArray(parts)) {
    console.error("[Gemini] Nội dung câu trả lời sai định dạng.", { model });
    return FALLBACK;
  }
  const reply = parts
    .filter((part) => !part?.thought && typeof part?.text === "string")
    .map((part) => part.text)
    .join("")
    .trim();
  if (!reply) {
    console.warn("[zalo-webhook] Gửi fallback vì Gemini trả thành công nhưng không có văn bản trả lời.");
    return FALLBACK;
  }

  return reply;
}

async function guiTinZalo(chatId, text) {
  const token = process.env.ZALO_TOKEN?.trim();
  if (!token) {
    console.error("[Zalo] Thiếu ZALO_TOKEN.");
    return;
  }
  const url = `https://bot-api.zaloplatforms.com/bot${token}/sendMessage`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: String(text) })
  });
  if (!res.ok) {
    console.error("[Zalo] Gửi tin nhắn thất bại.", { status: res.status });
  }
}
