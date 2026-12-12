# Aira - Chatbot Teman Ngobrol (Teks & Suara)

Chatbot karakter anime "Aira" untuk Cloudflare Pages. Frontend statis di `public/`, backend serverless di `functions/api/`.

## Struktur

```
public/            index.html, style.css, app.js, avatar-idle|listen|talk.jpg
functions/api/     chat.js (Supabase + Gemini), tts.js (ElevenLabs), stt.js (ElevenLabs Scribe)
```

## 1. Siapkan tabel Supabase

Jalankan seluruh isi [supabase/schema.sql](supabase/schema.sql) di SQL Editor Supabase (aman dijalankan berulang kali).
Hasil query terakhir di file itu harus menampilkan role `anon` dengan `INSERT` dan `SELECT`.

> Karena memakai anon/publishable key, siapa pun yang tahu `session_id` bisa membaca riwayatnya.
> Untuk produksi, pertimbangkan memakai service role key (secret di Cloudflare) dan menutup policy anon.

## 2. Jalankan lokal

```bash
npm install
cp .dev.vars.example .dev.vars   # isi semua nilainya
npm run dev
```

## 3. Deploy

```bash
npm run deploy
```

Lalu set semua variabel dari `.dev.vars.example` di Cloudflare Pages > Settings > Variables and Secrets.

## Catatan

- Web Speech API (`id-ID`) dipakai sebagai mode utama mikrofon (Chrome/Edge/Safari). Jika tidak tersedia, rekaman dikirim ke `/api/stt`.
- Tombol "Reset Obrolan" membuat `session_id` baru (riwayat lama tetap ada di database).
