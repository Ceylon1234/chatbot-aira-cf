# Aira - Chatbot Empatik Multimodal (Teks, Suara, Auth & Memori Jangka Panjang)

Chatbot karakter anime "Aira" untuk Cloudflare Pages dengan:
- **Supabase Auth (Email + Password)** & isolasi data ketat per akun (RLS `auth.uid() = user_id`)
- **Hermes Agent (`hermes-server/`)** di InstaBox untuk memori jangka panjang persisten per user (`USER.md`, `MEMORY.md`, SQLite FTS5)
- **Fallback otomatis ke Cloudflare AI Gateway (`gemini-3.5-flash-lite`)** + cadangan tabel `public.user_memories` saat InstaBox offline/pause/timeout
- **Suara dua arah ElevenLabs TTS/STT**, Web Speech API jeda hening 3 detik, **auto-interrupt**, dan **lip-sync PNGTuber 3 ekspresi**

## Struktur Proyek

```text
public/                       index.html, style.css, app.js, avatar-idle|listen|talk.jpg
functions/api/
  ├── config.js               GET /api/config (konfigurasi publik Supabase Auth)
  ├── chat.js                 GET/POST /api/chat (validasi JWT -> Hermes -> fallback Gemini)
  ├── tts.js                  POST /api/tts (ElevenLabs eleven_multilingual_v2)
  └── stt.js                  POST /api/stt (ElevenLabs scribe_v2 cadangan)
supabase/
  ├── schema.sql              Skema lengkap (fresh install / idempotent)
  └── migration_auth_memories.sql   Migrasi aman tanpa menghapus data lama
hermes-server/                Server FastAPI + hermes-agent siap jalan di InstaBox (/data/aira-hermes/)
```

## 1. Siapkan Supabase (Auth + Skema + RLS)

1. Buka **Supabase Dashboard → SQL Editor** pada project sesuai `SUPABASE_URL`.
2. **Jika project sudah punya tabel `messages` lama (agar data lama tidak hilang):** jalankan seluruh isi [supabase/migration_auth_memories.sql](supabase/migration_auth_memories.sql).
   **Jika project baru:** jalankan seluruh isi [supabase/schema.sql](supabase/schema.sql).
3. Di **Supabase Dashboard → Authentication → Providers → Email**, pastikan provider Email aktif.
   *(Tips demo: jika tidak ingin repot verifikasi email saat uji coba, matikan sementara opsi **Confirm email** di Authentication → Sign In / Providers.)*

## 2. Siapkan Hermes Agent di InstaBox (Opsional / Memori Utama)

Lihat panduan lengkap di [hermes-server/README.md](hermes-server/README.md). Ringkasnya:

```bash
cd hermes-server
chmod +x setup_instabox.sh
./setup_instabox.sh
```

Jalankan server di `tmux`, lalu ekspos URL HTTPS (port publik InstaBox atau Cloudflare Tunnel).

## 3. Environment Variables (Lokal & Cloudflare Pages)

Salin `.dev.vars.example` menjadi `.dev.vars` untuk pengembangan lokal, atau masukkan seluruh variabel yang sama di **Cloudflare Pages → Settings → Variables and Secrets**:

| Variabel | Wajib | Keterangan |
| :--- | :---: | :--- |
| `SUPABASE_URL` | Ya | URL project Supabase (`https://xxx.supabase.co`) |
| `SUPABASE_ANON_KEY` | Ya | Publishable / anon key Supabase (hanya dipakai di header `apikey`) |
| `CF_ACCOUNT_ID` | Ya (fallback) | 32 karakter hex Account ID Cloudflare |
| `CF_GATEWAY_ID` | Ya (fallback) | Nama Cloudflare AI Gateway |
| `CF_AIG_TOKEN` | Ya (fallback) | Token autentikasi AI Gateway (Secret) |
| `GEMINI_API_KEY` | Ya (fallback) | API key Google AI Studio (Secret) |
| `GEMINI_MODEL` | Opsional | Default `gemini-3.5-flash-lite` |
| `ELEVENLABS_API_KEY` | Ya | API key ElevenLabs (Secret) |
| `ELEVENLABS_VOICE_ID` | Ya | Voice ID ElevenLabs |
| `HERMES_API_URL` | Opsional | URL HTTPS server Hermes di InstaBox (kosong = langsung fallback Cloudflare) |
| `HERMES_API_SECRET` | Opsional | Secret bersama `X-Hermes-Secret` (Secret, sama dengan di InstaBox) |
| `HERMES_TIMEOUT_MS` | Opsional | Timeout Hermes dalam ms (default `13500`, rentang `3000–25000`) |

## 4. Jalankan Lokal & Deploy

```bash
npm install
npm run dev      # http://127.0.0.1:8788
npm run deploy   # deploy ke Cloudflare Pages
```

## Catatan Demo

- Setiap balasan Aira menampilkan badge sumber mesin: **`Hermes`** (saat server Hermes aktif) atau **`Cloudflare Fallback`** (saat InstaBox offline/timeout/tidak dikonfigurasi).
- Tombol **Reset Obrolan** membuat `session_id` percakapan baru di akun user tersebut; riwayat lama tetap aman di database dan ingatan jangka panjang user tetap terbawa.
