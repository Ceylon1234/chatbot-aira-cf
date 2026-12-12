// Cloudflare Pages Function: POST /api/stt (FormData: file) -> { text } (ElevenLabs Scribe)

const MAX_AUDIO_BYTES = 10 * 1024 * 1024;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export async function onRequestPost({ request, env }) {
  if (!env.ELEVENLABS_API_KEY) return json({ error: "ELEVENLABS_API_KEY belum diatur" }, 500);

  let incoming;
  try {
    incoming = await request.formData();
  } catch {
    return json({ error: "Body harus berupa FormData" }, 400);
  }

  const audio = incoming.get("file") || incoming.get("audio");
  if (!audio || typeof audio === "string") return json({ error: "File audio tidak ditemukan" }, 400);
  if (audio.size === 0) return json({ error: "File audio kosong" }, 400);
  if (audio.size > MAX_AUDIO_BYTES) return json({ error: "File audio terlalu besar (maks 10 MB)" }, 413);

  const form = new FormData();
  form.append("model_id", "scribe_v2");
  form.append("language_code", "ind");
  form.append("file", audio, audio.name || "rekaman.webm");

  const upstream = await fetch("https://api.elevenlabs.io/v1/speech-to-text", {
    method: "POST",
    headers: { "xi-api-key": env.ELEVENLABS_API_KEY }, // Content-Type multipart diatur otomatis oleh fetch
    body: form,
  });

  if (!upstream.ok) {
    console.error("ElevenLabs STT gagal", upstream.status, await upstream.text());
    return json({ error: "Gagal mengenali suara" }, 502);
  }

  const data = await upstream.json();
  return json({ text: String(data?.text || "").trim() });
}
