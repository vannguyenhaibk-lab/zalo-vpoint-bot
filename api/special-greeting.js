// api/special-greeting.js
// Gửi lời chúc dịp đặc biệt cho khách hàng đã tương tác với bot Zalo.
// Ngày lễ đặc thù theo ngành/đối tượng (20/11, 27/02, 13/10, 1/6, 8/3, 20/10...)
// CHỈ gửi cho khách đã xác nhận đúng nhóm trong cột JSON `collected`.
// Gọi mỗi ngày 1 lần lúc 08:30 sáng (giờ Việt Nam) qua cron-job.org miễn phí:
//   https://<domain>/api/special-greeting?secret=<CRON_SECRET_hoặc_ZALO_WEBHOOK_SECRET>
// Xem trước không gửi thật: thêm &dry_run=1
// Xem danh sách dịp & điều kiện lọc: thêm &list=1
// Gửi thử 1 dịp cụ thể: thêm &force_key=tet_am_2027
import {
  TIMEOUT,
  fetchWithTimeout,
  forwardToAdmin,
  getSupabaseConfig,
  sendZaloMessage,
} from "../lib/core.js";

const BATCH_LIMIT =
  Number(process.env.GREETING_BATCH_LIMIT) > 0 ? Number(process.env.GREETING_BATCH_LIMIT) : 100;
const SEND_DELAY_MS = 250;

// Các trường xác nhận trong `zalo_conversations.collected`:
// - honorific: "anh" | "chị" | null (tự nhận diện từ display_name)
// - is_teacher: true (khách xác nhận là thầy/cô giáo — dùng cho 20/11)
// - is_doctor: true (khách xác nhận ngành y/bác sĩ — dùng cho 27/02)
// - is_business_owner: true (khách xác nhận doanh nhân/chủ cơ sở — dùng cho 13/10)
// - has_kids: true (khách xác nhận có con nhỏ — dùng cho 1/6)
// - opt_out: true (khách từ chối nhận lời chúc/tin định kỳ)
export const SPECIAL_OCCASIONS = [
  {
    date: "2027-01-01",
    key: "tet_duong_2027",
    title: "Tết Dương lịch 2027",
    audience: "Tất cả khách hàng",
    isEligible: () => true,
    buildMessage: (addr) =>
      `Chúc mừng năm mới 2027! Anh Hải và đội ngũ VPoint kính chúc ${addr} cùng gia đình một năm mới mạnh khỏe, bình an, vạn sự hanh thông và tài lộc dồi dào ạ.`,
  },
  {
    date: "2027-02-05",
    key: "giao_thua_2027",
    title: "Tất niên / Giao thừa Đinh Mùi 2027",
    audience: "Tất cả khách hàng",
    isEligible: () => true,
    buildMessage: (addr) =>
      `Chúc ${addr} đón đêm Giao thừa (29 tháng Chạp) thật ấm áp bên gia đình! Sang năm mới Đinh Mùi 2027, kính chúc ${addr} an khang thịnh vượng và nhiều may mắn ạ.`,
  },
  {
    date: "2027-02-06",
    key: "tet_am_2027",
    title: "Mùng 1 Tết Nguyên Đán Đinh Mùi 2027",
    audience: "Tất cả khách hàng",
    isEligible: () => true,
    buildMessage: (addr) =>
      `Chúc mừng năm mới Đinh Mùi 2027! Anh Hải kính chúc ${addr} cùng gia đình năm mới An Khang – Thịnh Vượng – Vạn Sự Như Ý, sức khỏe dồi dào và ngập tràn niềm vui ạ.`,
  },
  {
    date: "2027-02-15",
    key: "via_than_tai_2027",
    title: "Ngày Vía Thần Tài 2027",
    audience: "Tất cả khách hàng",
    isEligible: () => true,
    buildMessage: (addr) =>
      `Nhân ngày Vía Thần Tài (mùng 10 tháng Giêng), anh Hải kính chúc ${addr} cả năm làm ăn phát đạt, tài lộc rủng rỉnh và mọi việc hanh thông ạ.`,
  },
  {
    date: "2027-02-20",
    key: "ram_thang_gieng_2027",
    title: "Rằm tháng Giêng (Tết Nguyên Tiêu) 2027",
    audience: "Tất cả khách hàng",
    isEligible: () => true,
    buildMessage: (addr) =>
      `Chúc ${addr} cùng gia đình ngày Rằm tháng Giêng bình an, ấm cúng, vạn sự cát tường và nhiều may mắn ạ.`,
  },
  {
    date: "2027-02-27",
    key: "doctors_day_2027",
    title: "Ngày Thầy thuốc Việt Nam 27/2",
    audience: "Chỉ gửi khách đã xác nhận ngành y (collected.is_doctor === true)",
    isEligible: (col) => col?.is_doctor === true,
    buildMessage: (addr) =>
      `Nhân ngày Thầy thuốc Việt Nam 27/2, anh Hải kính chúc ${addr} luôn dồi dào sức khỏe, vững tâm với nghề và thật nhiều niềm vui, hạnh phúc ạ.`,
  },
  {
    date: "2027-03-08",
    key: "womens_day_2027",
    title: "Quốc tế Phụ nữ 8/3",
    audience: "Chỉ gửi khách đã xác nhận là nữ (collected.honorific === 'chị')",
    isEligible: (col) => col?.honorific === "chị",
    buildMessage: (addr) =>
      `Chúc mừng ngày Quốc tế Phụ nữ 8/3! Kính chúc ${addr} luôn xinh đẹp, rạng rỡ, mạnh khỏe và ngập tràn niềm vui mỗi ngày ạ.`,
  },
  {
    date: "2027-04-16",
    key: "gio_to_2027",
    title: "Giỗ Tổ Hùng Vương 2027",
    audience: "Tất cả khách hàng",
    isEligible: () => true,
    buildMessage: (addr) =>
      `Nhân dịp nghỉ lễ Giỗ Tổ Hùng Vương (10/3 Âm lịch), kính chúc ${addr} cùng gia đình kỳ nghỉ thật vui vẻ, bình an và nhiều sức khỏe ạ.`,
  },
  {
    date: "2027-04-30",
    key: "holiday_30_4_2027",
    title: "Lễ 30/4 – 1/5",
    audience: "Tất cả khách hàng",
    isEligible: () => true,
    buildMessage: (addr) =>
      `Chúc mừng kỳ nghỉ lễ 30/4 – 1/5! Kính chúc ${addr} cùng gia đình có những ngày nghỉ thật thư giãn, vui vẻ và an toàn ạ.`,
  },
  {
    date: "2027-06-01",
    key: "childrens_day_2027",
    title: "Quốc tế Thiếu nhi 1/6",
    audience: "Chỉ gửi khách đã xác nhận có con nhỏ (collected.has_kids === true)",
    isEligible: (col) => col?.has_kids === true,
    buildMessage: (addr) =>
      `Nhân ngày Quốc tế Thiếu nhi 1/6, kính chúc gia đình ${addr} luôn tràn ngập tiếng cười và chúc các bé luôn chăm ngoan, khỏe mạnh, học giỏi ạ.`,
  },
  {
    date: "2027-09-02",
    key: "quoc_khanh_2027",
    title: "Quốc khánh 2/9",
    audience: "Tất cả khách hàng",
    isEligible: () => true,
    buildMessage: (addr) =>
      `Chúc mừng Quốc khánh 2/9! Anh Hải kính chúc ${addr} cùng gia đình kỳ nghỉ lễ vui vẻ, bình an và nhiều sức khỏe ạ.`,
  },
  {
    date: "2027-10-13",
    key: "business_day_2027",
    title: "Ngày Doanh nhân Việt Nam 13/10",
    audience: "Chỉ gửi khách đã xác nhận là doanh nhân/chủ cơ sở (collected.is_business_owner === true)",
    isEligible: (col) => col?.is_business_owner === true,
    buildMessage: (addr) =>
      `Nhân ngày Doanh nhân Việt Nam 13/10, anh Hải kính chúc ${addr} luôn bản lĩnh, kinh doanh hồng phát và gặt hái thật nhiều thành công ạ.`,
  },
  {
    date: "2027-10-20",
    key: "vn_women_2027",
    title: "Ngày Phụ nữ Việt Nam 20/10",
    audience: "Chỉ gửi khách đã xác nhận là nữ (collected.honorific === 'chị')",
    isEligible: (col) => col?.honorific === "chị",
    buildMessage: (addr) =>
      `Chúc mừng ngày Phụ nữ Việt Nam 20/10! Kính chúc ${addr} luôn tươi trẻ, thành công, bình an và tràn đầy niềm vui ạ.`,
  },
  {
    date: "2027-11-20",
    key: "teachers_day_2027",
    title: "Ngày Nhà giáo Việt Nam 20/11",
    audience: "Chỉ gửi khách đã xác nhận là thầy/cô giáo (collected.is_teacher === true)",
    isEligible: (col) => col?.is_teacher === true,
    buildMessage: (addr) =>
      `Nhân ngày Nhà giáo Việt Nam 20/11, anh Hải kính chúc ${addr} thật nhiều sức khỏe, luôn giữ trọn nhiệt huyết và nhiều niềm vui bên các học trò ạ.`,
  },
  {
    date: "2027-12-24",
    key: "christmas_2027",
    title: "Giáng sinh 2027",
    audience: "Tất cả khách hàng",
    isEligible: () => true,
    buildMessage: (addr) =>
      `Chúc mừng Giáng sinh an lành! Kính chúc ${addr} cùng gia đình một mùa Noel ấm áp, nhiều niềm vui và hạnh phúc ạ.`,
  },
];

function getVietnamDateStr(ts = Date.now()) {
  const vn = new Date(ts + 7 * 60 * 60 * 1000);
  return vn.toISOString().slice(0, 10);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatAddress(col) {
  const name = String(col?.display_name || "").trim();
  const h = col?.honorific === "anh" ? "anh" : col?.honorific === "chị" ? "chị" : "anh/chị";
  return name ? `${h} ${name}` : h;
}

export function findTodayOccasion(dateStr = getVietnamDateStr(), forceKey = "") {
  if (forceKey) {
    return SPECIAL_OCCASIONS.find((o) => o.key === forceKey) || null;
  }
  return SPECIAL_OCCASIONS.find((o) => o.date === dateStr) || null;
}

async function fetchCustomersForOccasion(occasion) {
  const { url, key } = getSupabaseConfig();
  if (!url || !key) throw new Error("Missing Supabase config");

  const res = await fetchWithTimeout(
    `${url}/rest/v1/zalo_conversations?select=chat_id,collected,updated_at&order=updated_at.desc&limit=500`,
    {
      method: "GET",
      headers: { apikey: key, Authorization: `Bearer ${key}` },
    },
    TIMEOUT.SUPABASE
  );
  if (!res.ok) throw new Error(`Supabase HTTP ${res.status}`);
  const rows = await res.json();
  if (!Array.isArray(rows)) return { eligible: [], skippedByAudience: 0 };

  const adminId = (process.env.ADMIN_CHAT_ID || "").trim();
  const eligible = [];
  let skippedByAudience = 0;

  for (const r of rows) {
    if (!r?.chat_id) continue;
    if (adminId && String(r.chat_id) === adminId) continue;
    const col = r.collected || {};
    if (col.opt_out === true) continue;
    if (col.last_greeting_key === occasion.key) continue;

    // Kiểm tra đúng đối tượng cho các ngày đặc thù theo ngành/nhóm
    if (typeof occasion.isEligible === "function" && !occasion.isEligible(col)) {
      skippedByAudience++;
      continue;
    }
    eligible.push(r);
  }

  return { eligible, skippedByAudience };
}

async function markGreetingSent(row, occasionKey) {
  const { url, key } = getSupabaseConfig();
  if (!url || !key) return;
  const nextCollected = {
    ...(row.collected || {}),
    last_greeting_key: occasionKey,
    last_greeting_at: new Date().toISOString(),
  };
  await fetchWithTimeout(
    `${url}/rest/v1/zalo_conversations?chat_id=eq.${encodeURIComponent(row.chat_id)}`,
    {
      method: "PATCH",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify({ collected: nextCollected }),
    },
    TIMEOUT.SUPABASE
  );
}

export default async function handler(req, res) {
  const expected = (process.env.CRON_SECRET || process.env.ZALO_WEBHOOK_SECRET || "").trim();
  const got = String(
    req.headers?.["x-cron-secret"] ||
      req.headers?.get?.("x-cron-secret") ||
      req.query?.secret ||
      ""
  ).trim();

  if (expected && got !== expected) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const dryRun = String(req.query?.dry_run || "") === "1";
  const forceKey = String(req.query?.force_key || "").trim();
  const listAll = String(req.query?.list || "") === "1";
  const today = getVietnamDateStr();

  if (listAll) {
    return res.status(200).json({
      ok: true,
      today,
      occasions: SPECIAL_OCCASIONS.map((o) => ({
        date: o.date,
        key: o.key,
        title: o.title,
        audience: o.audience,
      })),
    });
  }

  const occasion = findTodayOccasion(today, forceKey);
  if (!occasion) {
    return res.status(200).json({ ok: true, today, skipped: true, reason: "no_occasion_today" });
  }

  try {
    const { eligible, skippedByAudience } = await fetchCustomersForOccasion(occasion);
    const customers = eligible.slice(0, BATCH_LIMIT);

    if (dryRun) {
      return res.status(200).json({
        ok: true,
        dryRun: true,
        today,
        occasion: occasion.title,
        audience: occasion.audience,
        wouldSend: customers.length,
        skippedByAudience,
        preview: customers.slice(0, 3).map((r) => ({
          chat_id: r.chat_id,
          message: occasion.buildMessage(formatAddress(r.collected)),
        })),
      });
    }

    let sentOk = 0;
    let sentFail = 0;

    for (const row of customers) {
      const col = row.collected || {};
      const msg = occasion.buildMessage(formatAddress(col));
      const ok = await sendZaloMessage(row.chat_id, msg);
      if (ok) {
        sentOk++;
        try {
          await markGreetingSent(row, occasion.key);
        } catch (e) {
          console.warn("[Greeting] mark failed:", row.chat_id, e?.message || e);
        }
      } else {
        sentFail++;
      }
      await sleep(SEND_DELAY_MS);
    }

    if (sentOk + sentFail > 0 || skippedByAudience > 0) {
      await forwardToAdmin(
        `Lời chúc ${occasion.title}: gửi ${sentOk} khách` +
          (sentFail ? `, lỗi ${sentFail}` : "") +
          (skippedByAudience ? ` (bỏ qua ${skippedByAudience} khách chưa xác nhận đúng nhóm)` : "") +
          "."
      );
    }

    return res.status(200).json({
      ok: true,
      today,
      occasion: occasion.title,
      sentOk,
      sentFail,
      skippedByAudience,
    });
  } catch (e) {
    console.error("[Greeting] failed:", e?.message || e);
    return res.status(500).json({ ok: false, error: e?.message || "internal" });
  }
}
