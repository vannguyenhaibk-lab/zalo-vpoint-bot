async function hoiGemini(prompt, systemInstruction = "") {
  const apiKey = (
    process.env.GEMINI_KEY ||
    process.env.GEMINI_API_KEY ||
    ""
  ).trim();

  if (!apiKey) {
    throw new Error("Thiếu GEMINI_KEY / GEMINI_API_KEY");
  }

  const model = "gemini-2.5-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

  const body = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    ...(systemInstruction
      ? { systemInstruction: { parts: [{ text: systemInstruction }] } }
      : {}),
  };

  const isBearer = apiKey.startsWith("AQ.");
  const headers = {
    "Content-Type": "application/json",
    ...(isBearer
      ? { Authorization: `Bearer ${apiKey}` }
      : { "x-goog-api-key": apiKey }),
  };

  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(
      `[Gemini] API generateContent trả lỗi HTTP. ${JSON.stringify({
        status: res.status,
        model,
        message: rawText,
      })}`
    );
  }

  const data = JSON.parse(rawText);
  return (
    data?.candidates?.[0]?.content?.parts
      ?.map((p) => p?.text || "")
      .join("")
      .trim() || ""
  );
}
