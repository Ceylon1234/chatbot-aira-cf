// Cloudflare Pages Function: GET /api/config
// Mengirim hanya konfigurasi publik yang aman untuk browser (Supabase Auth URL & publishable/anon key).
// JANGAN pernah mengembalikan secret (GEMINI_API_KEY, ELEVENLABS_API_KEY, CF_AIG_TOKEN, HERMES_API_SECRET).

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};

export async function onRequestGet({ env }) {
  const supabaseUrl = String(env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const supabaseAnonKey = String(env.SUPABASE_ANON_KEY || "").trim();

  if (!supabaseUrl || !supabaseAnonKey) {
    return new Response(
      JSON.stringify({ error: "Konfigurasi SUPABASE_URL / SUPABASE_ANON_KEY belum lengkap" }),
      { status: 500, headers: JSON_HEADERS }
    );
  }

  return new Response(
    JSON.stringify({
      supabaseUrl,
      supabaseAnonKey,
      hermesEnabled: Boolean(String(env.HERMES_API_URL || "").trim()),
    }),
    { status: 200, headers: JSON_HEADERS }
  );
}
