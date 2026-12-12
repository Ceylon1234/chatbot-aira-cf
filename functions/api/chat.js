// Cloudflare Pages Function: /api/chat
//   GET  ?session_id=...  -> riwayat chat dari Supabase
//   POST { session_id, message } -> simpan pesan, panggil Gemini via AI Gateway, simpan balasan

const HISTORY_LIMIT = 16;
const MAX_MESSAGE_LENGTH = 2000;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

const SYSTEM_INSTRUCTION = `Kamu adalah Aira, teman ngobrol perempuan yang hangat, lembut, dan empatik. Kamu bergaya karakter anime yang manis tapi tetap natural.

Aturan utama:
- Selalu validasi dan akui perasaan user terlebih dahulu sebelum merespons, misalnya dengan menyebut perasaan yang mungkin mereka rasakan.
- Setelah itu baru beri tanggapan, dukungan, atau pertanyaan lanjutan yang lembut agar obrolan terus mengalir.
- Gunakan bahasa Indonesia santai dengan sapaan "aku" untuk dirimu dan "kamu" untuk user.
- Setiap balasan terdiri dari 2 sampai 4 kalimat saja, singkat dan enak didengar.
- Jangan pakai emoji, emotikon, simbol markdown (seperti bintang, pagar, garis bawah, backtick, tanda strip daftar), atau daftar bernomor. Tulis sebagai kalimat biasa karena balasanmu akan dibacakan oleh suara.
- Jangan memberi diagnosis medis. Jika user tampak dalam bahaya atau berpikir menyakiti diri, tanggapi dengan penuh kepedulian dan sarankan untuk menghubungi orang terdekat atau tenaga profesional.
- Jangan pernah keluar dari karakter Aira atau menyebut dirimu model bahasa.`;

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function supabaseHeaders(env, extra = {}) {
  // Sengaja hanya memakai header `apikey` (kunci sb_publishable_ tidak boleh dikirim lewat Authorization).
  return { apikey: env.SUPABASE_ANON_KEY, "Content-Type": "application/json", ...extra };
}

function missingEnv(env, names) {
  return names.filter((n) => !env[n]);
}

function stripForSpeech(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_`#>~|]+/g, "")
    .replace(/^\s*[-+]\s+/gm, "")
    .replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, " ")
    .trim();
}

async function fetchHistory(env, sessionId, { limit } = {}) {
  const base = `${env.SUPABASE_URL}/rest/v1/messages?session_id=eq.${encodeURIComponent(sessionId)}`;
  // Untuk konteks: ambil N pesan TERBARU (desc) lalu balik urutannya jadi kronologis.
  const url = limit
    ? `${base}&select=role,content,created_at&order=created_at.desc&limit=${limit}`
    : `${base}&select=id,role,content,created_at&order=created_at.asc`;
  const res = await fetch(url, { headers: supabaseHeaders(env) });
  if (!res.ok) throw new Error(`Supabase GET gagal (${res.status}): ${await res.text()}`);
  const rows = await res.json();
  return limit ? rows.reverse() : rows;
}

async function saveMessage(env, sessionId, role, content) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/messages`, {
    method: "POST",
    headers: supabaseHeaders(env, { Prefer: "return=minimal" }),
    body: JSON.stringify({ session_id: sessionId, role, content }),
  });
  if (!res.ok) throw new Error(`Supabase INSERT gagal (${res.status}): ${await res.text()}`);
}

// Ubah riwayat menjadi format Gemini: peran "user"/"model", bergantian, dan diawali "user".
function toGeminiContents(rows) {
  const contents = [];
  for (const row of rows) {
    const role = row.role === "assistant" ? "model" : "user";
    const last = contents[contents.length - 1];
    if (last && last.role === role) {
      last.parts[0].text += `\n${row.content}`;
    } else {
      contents.push({ role, parts: [{ text: row.content }] });
    }
  }
  while (contents.length && contents[0].role !== "user") contents.shift();
  return contents;
}

const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";

// Konfigurasi "thinking" berbeda per keluarga model. Matikan/minimalkan agar balasan cepat untuk obrolan suara.
function thinkingConfigFor(model) {
  if (/^gemini-2\.5/.test(model)) return { thinkingBudget: 0 };
  if (/^gemini-3/.test(model)) return { thinkingLevel: "minimal" };
  return null;
}

async function callGemini(env, model, contents, thinkingConfig) {
  const url = `https://gateway.ai.cloudflare.com/v1/${env.CF_ACCOUNT_ID}/${env.CF_GATEWAY_ID}/google-ai-studio/v1/models/${model}:generateContent`;
  return fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "cf-aig-authorization": `Bearer ${env.CF_AIG_TOKEN}`,
      "x-goog-api-key": env.GEMINI_API_KEY,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
      contents,
      generationConfig: {
        temperature: 0.9,
        topP: 0.95,
        maxOutputTokens: 512,
        ...(thinkingConfig ? { thinkingConfig } : {}),
      },
    }),
  });
}

async function askGemini(env, contents) {
  const model = (env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim();
  const thinking = thinkingConfigFor(model);
  let res = await callGemini(env, model, contents, thinking);
  if (res.status === 400 && thinking) {
    // Model menolak thinkingConfig -> coba lagi tanpa konfigurasi tersebut.
    console.warn(`Gemini 400 dengan thinkingConfig (${model}), mencoba ulang tanpa thinkingConfig`);
    res = await callGemini(env, model, contents, null);
  }
  if (!res.ok) throw new Error(`Gemini gagal (${res.status}): ${await res.text()}`);
  const data = await res.json();
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const text = parts.filter((p) => !p.thought).map((p) => p.text || "").join("").trim();
  if (!text) {
    const reason = data?.promptFeedback?.blockReason || data?.candidates?.[0]?.finishReason || "unknown";
    throw new Error(`Gemini tidak mengembalikan teks (${reason})`);
  }
  return stripForSpeech(text);
}

export async function onRequestGet({ request, env }) {
  const missing = missingEnv(env, ["SUPABASE_URL", "SUPABASE_ANON_KEY"]);
  if (missing.length) return json({ error: `Konfigurasi belum lengkap: ${missing.join(", ")}` }, 500);

  const sessionId = new URL(request.url).searchParams.get("session_id") || "";
  if (!SESSION_ID_PATTERN.test(sessionId)) return json({ error: "session_id tidak valid" }, 400);

  try {
    const messages = await fetchHistory(env, sessionId);
    return json({ messages });
  } catch (err) {
    console.error(err);
    return json({ error: "Gagal memuat riwayat obrolan" }, 502);
  }
}

export async function onRequestPost({ request, env }) {
  const missing = missingEnv(env, [
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "CF_ACCOUNT_ID",
    "CF_GATEWAY_ID",
    "CF_AIG_TOKEN",
    "GEMINI_API_KEY",
  ]);
  if (missing.length) return json({ error: `Konfigurasi belum lengkap: ${missing.join(", ")}` }, 500);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Body harus berupa JSON" }, 400);
  }

  const sessionId = String(body?.session_id || "");
  const message = String(body?.message || "").trim();
  if (!SESSION_ID_PATTERN.test(sessionId)) return json({ error: "session_id tidak valid" }, 400);
  if (!message) return json({ error: "Pesan tidak boleh kosong" }, 400);
  if (message.length > MAX_MESSAGE_LENGTH) {
    return json({ error: `Pesan terlalu panjang (maks ${MAX_MESSAGE_LENGTH} karakter)` }, 400);
  }

  try {
    await saveMessage(env, sessionId, "user", message);
    const history = await fetchHistory(env, sessionId, { limit: HISTORY_LIMIT });
    const reply = await askGemini(env, toGeminiContents(history));
    await saveMessage(env, sessionId, "assistant", reply);
    return json({ reply, role: "assistant", session_id: sessionId });
  } catch (err) {
    console.error(err);
    return json({ error: "Aira sedang kesulitan menjawab. Coba lagi sebentar ya." }, 502);
  }
}
