// Cloudflare Pages Function: /api/chat
//   Wajib header Authorization: Bearer <supabase_access_token>
//   GET  ?session_id=...        -> riwayat chat milik user yang sedang login (RLS Supabase)
//   POST { session_id, message } -> validasi JWT -> simpan pesan user -> coba Hermes Agent (InstaBox)
//                                   -> fallback otomatis ke Cloudflare AI Gateway (gemini-3.5-flash-lite)
//                                   + user_memories Supabase -> simpan balasan -> kembalikan { reply, engine, ... }

const HISTORY_LIMIT = 16;
const MAX_MESSAGE_LENGTH = 2000;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_HERMES_TIMEOUT_MS = 13500;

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

function cleanEnv(env, name) {
  return String(env[name] || "").trim();
}

function missingEnv(env, names) {
  return names.filter((n) => !cleanEnv(env, n));
}

function stripForSpeech(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`#>~|]+/g, "")
    .replace(/^\s*[-+]\s+/gm, "")
    .replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, " ")
    .trim();
}

function supabaseBaseUrl(env) {
  return cleanEnv(env, "SUPABASE_URL").replace(/\/+$/, "");
}

function supabaseAuthHeaders(env, accessToken, extra = {}) {
  // apikey selalu berisi publishable/anon key; Authorization berisi JWT user (bukan sb_publishable_).
  return {
    apikey: cleanEnv(env, "SUPABASE_ANON_KEY"),
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    ...extra,
  };
}

function extractBearerToken(request) {
  const auth = request.headers.get("Authorization") || "";
  if (!auth.toLowerCase().startsWith("bearer ")) return "";
  const token = auth.slice(7).trim();
  // Jangan pernah menerima sb_publishable_ sebagai access token user
  if (!token || token.startsWith("sb_publishable_")) return "";
  return token;
}

async function verifySupabaseUser(env, accessToken) {
  if (!accessToken) return null;
  const res = await fetch(`${supabaseBaseUrl(env)}/auth/v1/user`, {
    method: "GET",
    headers: {
      apikey: cleanEnv(env, "SUPABASE_ANON_KEY"),
      Authorization: `Bearer ${accessToken}`,
    },
  });
  if (!res.ok) return null;
  const user = await res.json().catch(() => null);
  if (!user?.id) return null;
  const email = String(user.email || "");
  const metaName = user.user_metadata?.full_name || user.user_metadata?.name || "";
  const displayName = String(metaName || email.split("@")[0] || "Teman").trim();
  return { id: String(user.id), email, displayName };
}

async function fetchHistory(env, accessToken, userId, sessionId, { limit } = {}) {
  const params = new URLSearchParams();
  params.set("user_id", `eq.${userId}`);
  if (sessionId) params.set("session_id", `eq.${sessionId}`);
  if (limit) {
    params.set("select", "role,content,created_at");
    params.set("order", "created_at.desc");
    params.set("limit", String(limit));
  } else {
    params.set("select", "id,role,content,created_at");
    params.set("order", "created_at.asc");
  }
  const url = `${supabaseBaseUrl(env)}/rest/v1/messages?${params.toString()}`;
  const res = await fetch(url, { headers: supabaseAuthHeaders(env, accessToken) });
  if (!res.ok) throw new Error(`Supabase GET gagal (${res.status}): ${await res.text()}`);
  const rows = await res.json();
  return limit ? rows.reverse() : rows;
}

async function saveMessage(env, accessToken, userId, sessionId, role, content) {
  const res = await fetch(`${supabaseBaseUrl(env)}/rest/v1/messages`, {
    method: "POST",
    headers: supabaseAuthHeaders(env, accessToken, { Prefer: "return=minimal" }),
    body: JSON.stringify({ session_id: sessionId, user_id: userId, role, content }),
  });
  if (!res.ok) throw new Error(`Supabase INSERT gagal (${res.status}): ${await res.text()}`);
}

async function fetchUserMemory(env, accessToken, userId) {
  try {
    const params = new URLSearchParams({
      user_id: `eq.${userId}`,
      select: "summary,facts,updated_at",
      limit: "1",
    });
    const res = await fetch(`${supabaseBaseUrl(env)}/rest/v1/user_memories?${params.toString()}`, {
      headers: supabaseAuthHeaders(env, accessToken),
    });
    if (!res.ok) {
      console.warn(`Supabase user_memories GET dilewati (${res.status})`);
      return { summary: "", facts: [] };
    }
    const rows = await res.json().catch(() => []);
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return { summary: "", facts: [] };
    return {
      summary: String(row.summary || "").trim(),
      facts: Array.isArray(row.facts) ? row.facts.map((f) => String(f || "").trim()).filter(Boolean).slice(0, 25) : [],
    };
  } catch (err) {
    console.warn("fetchUserMemory dilewati:", err?.message || err);
    return { summary: "", facts: [] };
  }
}

async function syncUserMemory(env, accessToken, userId, summary, facts) {
  const cleanSummary = String(summary || "").trim().slice(0, 1500);
  const cleanFacts = Array.isArray(facts)
    ? facts.map((f) => String(f || "").trim()).filter(Boolean).slice(0, 25)
    : [];
  if (!cleanSummary && !cleanFacts.length) return;

  try {
    const url = `${supabaseBaseUrl(env)}/rest/v1/user_memories?on_conflict=user_id`;
    const res = await fetch(url, {
      method: "POST",
      headers: supabaseAuthHeaders(env, accessToken, {
        Prefer: "resolution=merge-duplicates,return=minimal",
      }),
      body: JSON.stringify({
        user_id: userId,
        summary: cleanSummary,
        facts: cleanFacts,
      }),
    });
    if (!res.ok) console.warn(`Supabase user_memories UPSERT gagal (${res.status}):`, await res.text());
  } catch (err) {
    console.warn("syncUserMemory dilewati:", err?.message || err);
  }
}

// Bangun System Instruction yang diperkaya identitas & memori jangka panjang user (untuk fallback Gemini)
function buildFallbackSystemInstruction(user, memory) {
  const parts = [SYSTEM_INSTRUCTION];
  if (user.displayName) {
    parts.push(`Nama panggilan user yang sedang login adalah "${user.displayName}". Sapa secara natural jika sesuai, tanpa terkesan kaku.`);
  }
  const memLines = [];
  if (memory.summary) memLines.push(`Ringkasan percakapan lama:\n${memory.summary}`);
  if (memory.facts.length) memLines.push(`Fakta & preferensi user:\n- ${memory.facts.join("\n- ")}`);
  if (memLines.length) {
    parts.push(
      `Ingatan jangka panjang tentang user ini (gunakan secara halus dan natural bila relevan, jangan membacakan daftar):\n${memLines.join("\n\n")}`
    );
  }
  return parts.join("\n\n");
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

// Konfigurasi "thinking" berbeda per keluarga model. Matikan/minimalkan agar balasan cepat untuk obrolan suara.
function thinkingConfigFor(model) {
  if (/^gemini-2\.5/.test(model)) return { thinkingBudget: 0 };
  if (/^gemini-3/.test(model)) return { thinkingLevel: "minimal" };
  return null;
}

async function callGemini(env, model, systemInstruction, contents, thinkingConfig) {
  const url = `https://gateway.ai.cloudflare.com/v1/${cleanEnv(env, "CF_ACCOUNT_ID")}/${cleanEnv(env, "CF_GATEWAY_ID")}/google-ai-studio/v1/models/${model}:generateContent`;
  return fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "cf-aig-authorization": `Bearer ${cleanEnv(env, "CF_AIG_TOKEN")}`,
      "x-goog-api-key": cleanEnv(env, "GEMINI_API_KEY"),
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemInstruction }] },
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

async function askGeminiFallback(env, user, memory, history) {
  const missing = missingEnv(env, ["CF_ACCOUNT_ID", "CF_GATEWAY_ID", "CF_AIG_TOKEN", "GEMINI_API_KEY"]);
  if (missing.length) throw new Error(`Konfigurasi Cloudflare AI Gateway belum lengkap: ${missing.join(", ")}`);

  const model = cleanEnv(env, "GEMINI_MODEL") || DEFAULT_GEMINI_MODEL;
  const systemInstruction = buildFallbackSystemInstruction(user, memory);
  const contents = toGeminiContents(history);
  const thinking = thinkingConfigFor(model);

  let res = await callGemini(env, model, systemInstruction, contents, thinking);
  if (res.status === 400 && thinking) {
    console.warn(`Gemini 400 dengan thinkingConfig (${model}), mencoba ulang tanpa thinkingConfig`);
    res = await callGemini(env, model, systemInstruction, contents, null);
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

async function askHermes(env, user, sessionId, message, history, memory) {
  const baseUrl = cleanEnv(env, "HERMES_API_URL").replace(/\/+$/, "");
  if (!baseUrl) return { ok: false, reason: "not_configured" };

  const timeoutRaw = Number(env.HERMES_TIMEOUT_MS || DEFAULT_HERMES_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(timeoutRaw)
    ? Math.min(Math.max(timeoutRaw, 3000), 25000)
    : DEFAULT_HERMES_TIMEOUT_MS;

  const secret = cleanEnv(env, "HERMES_API_SECRET");
  const headers = { "Content-Type": "application/json" };
  if (secret) headers["X-Hermes-Secret"] = secret;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${baseUrl}/chat`, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        user_id: user.id,
        user_email: user.email,
        display_name: user.displayName,
        session_id: sessionId,
        message,
        system_prompt: SYSTEM_INSTRUCTION,
        recent_history: history,
        memory_snapshot: memory,
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      console.warn(`Hermes HTTP ${res.status}:`, errText.slice(0, 300));
      return { ok: false, reason: `http_${res.status}` };
    }

    const data = await res.json().catch(() => null);
    const reply = stripForSpeech(data?.reply || "");
    if (!reply) return { ok: false, reason: "empty_reply" };

    return {
      ok: true,
      reply,
      memorySummary: data?.memory_summary || "",
      facts: Array.isArray(data?.facts) ? data.facts : [],
    };
  } catch (err) {
    const isTimeout = err?.name === "AbortError";
    console.warn(`Hermes ${isTimeout ? "timeout" : "offline/error"}:`, err?.message || err);
    return { ok: false, reason: isTimeout ? "timeout" : "unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

export async function onRequestGet({ request, env }) {
  const missing = missingEnv(env, ["SUPABASE_URL", "SUPABASE_ANON_KEY"]);
  if (missing.length) return json({ error: `Konfigurasi belum lengkap: ${missing.join(", ")}` }, 500);

  const accessToken = extractBearerToken(request);
  const user = await verifySupabaseUser(env, accessToken);
  if (!user) return json({ error: "Sesi login tidak valid atau sudah berakhir. Silakan login kembali." }, 401);

  const sessionId = new URL(request.url).searchParams.get("session_id") || "";
  if (sessionId && !SESSION_ID_PATTERN.test(sessionId)) {
    return json({ error: "session_id tidak valid" }, 400);
  }

  try {
    const [messages, memory] = await Promise.all([
      fetchHistory(env, accessToken, user.id, sessionId),
      fetchUserMemory(env, accessToken, user.id),
    ]);
    return json({
      messages,
      user: { id: user.id, email: user.email, name: user.displayName },
      has_memory: Boolean(memory.summary || memory.facts.length),
      hermes_configured: Boolean(cleanEnv(env, "HERMES_API_URL")),
    });
  } catch (err) {
    console.error(err);
    return json({ error: "Gagal memuat riwayat obrolan" }, 502);
  }
}

export async function onRequestPost({ request, env }) {
  const missing = missingEnv(env, ["SUPABASE_URL", "SUPABASE_ANON_KEY"]);
  if (missing.length) return json({ error: `Konfigurasi belum lengkap: ${missing.join(", ")}` }, 500);

  const accessToken = extractBearerToken(request);
  const user = await verifySupabaseUser(env, accessToken);
  if (!user) return json({ error: "Sesi login tidak valid atau sudah berakhir. Silakan login kembali." }, 401);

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
    // 1. Simpan pesan user ke Supabase (dilindungi RLS auth.uid() = user_id)
    await saveMessage(env, accessToken, user.id, sessionId, "user", message);

    // 2. Ambil 16 pesan terakhir sesi ini + cadangan memori jangka panjang user
    const [history, memory] = await Promise.all([
      fetchHistory(env, accessToken, user.id, sessionId, { limit: HISTORY_LIMIT }),
      fetchUserMemory(env, accessToken, user.id),
    ]);

    // 3. Coba Hermes Agent terlebih dahulu bila HERMES_API_URL diisi
    let reply = "";
    let engine = "cloudflare-fallback";
    let fallbackReason = null;

    const hermesRes = await askHermes(env, user, sessionId, message, history, memory);
    if (hermesRes.ok) {
      reply = hermesRes.reply;
      engine = "hermes";
      // Sinkronkan memori terbaru dari Hermes ke tabel user_memories sebagai cadangan fallback
      await syncUserMemory(env, accessToken, user.id, hermesRes.memorySummary, hermesRes.facts);
    } else {
      fallbackReason = hermesRes.reason;
      reply = await askGeminiFallback(env, user, memory, history);
      engine = "cloudflare-fallback";
    }

    // 4. Simpan balasan Aira ke Supabase
    await saveMessage(env, accessToken, user.id, sessionId, "assistant", reply);

    return json({
      reply,
      role: "assistant",
      session_id: sessionId,
      engine,
      fallback_reason: fallbackReason,
    });
  } catch (err) {
    console.error(err);
    return json({ error: "Aira sedang kesulitan menjawab. Coba lagi sebentar ya." }, 502);
  }
}
