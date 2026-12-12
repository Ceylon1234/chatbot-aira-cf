// Cloudflare Pages Function: POST /api/tts  { text } -> audio/mpeg (ElevenLabs)

const MAX_TTS_LENGTH = 1000;

function jsonError(message, status) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function cleanForSpeech(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1") // link/gambar markdown -> teks saja
    .replace(/[*_`#>~|]+/g, "")
    .replace(/^\s*[-+]\s+/gm, "")
    .replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, "")
    .replace(/\s*\n\s*/g, " ")
    .replace(/[ \t]+/g, " ")
    .trim();
}

export async function onRequestPost({ request, env }) {
  const apiKey = String(env.ELEVENLABS_API_KEY || "").trim();
  const voiceId = String(env.ELEVENLABS_VOICE_ID || "").trim();
  if (!apiKey || !voiceId) {
    return jsonError("Konfigurasi ElevenLabs belum lengkap", 500);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonError("Body harus berupa JSON", 400);
  }

  const text = cleanForSpeech(body?.text).slice(0, MAX_TTS_LENGTH);
  if (!text) return jsonError("Teks kosong", 400);

  const upstream = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`,
    {
      method: "POST",
      headers: {
        "xi-api-key": apiKey,
        "Content-Type": "application/json",
        Accept: "audio/mpeg",
      },
      body: JSON.stringify({
        text,
        model_id: "eleven_multilingual_v2",
        voice_settings: { stability: 0.45, similarity_boost: 0.78 },
      }),
    }
  );

  if (!upstream.ok) {
    const errBody = await upstream.text();
    console.error(`ElevenLabs TTS gagal (HTTP ${upstream.status}):`, errBody);
    return jsonError("Gagal membuat suara", 502);
  }

  return new Response(upstream.body, {
    status: 200,
    headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" },
  });
}
