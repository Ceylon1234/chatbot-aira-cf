# Aira Hermes Server (InstaBox)

Layanan HTTP ringan berbasis **FastAPI + Hermes Agent (`nousresearch/hermes-agent`)** untuk memberikan **memori jangka panjang terisolasi per akun pengguna** pada Chatbot Aira.

Semua data disimpan di direktori persisten `/data/aira-hermes/` agar memori tidak hilang saat mesin InstaBox mengalami *pause* atau *restart*.

## Isolasi Memori per User

Setiap `user_id` dari Supabase Auth memiliki direktori `HERMES_HOME` terpisah:

```text
/data/aira-hermes/
├── app/                   # app.py, requirements.txt, .env
├── venv/                  # Python virtualenv
├── logs/
└── users/
    └── <user_id>/         # HERMES_HOME khusus 1 akun (tidak pernah tercampur)
        ├── .env           # Kunci API provider LLM
        ├── config.yaml    # Model & provider Hermes
        ├── SOUL.md        # Persona empatik Aira
        ├── memories/
        │   ├── USER.md    # Fakta, nama panggilan, & preferensi user
        │   └── MEMORY.md  # Catatan memori jangka panjang user
        ├── sessions/      # Transkrip JSONL dari hermes-agent
        ├── state.db       # SQLite FTS5 internal milik hermes-agent (session_search)
        └── aira_memory.db # Indeks FTS5 pendamping untuk recall cepat lintas sesi
```

Saat `/chat` selesai, `USER.md` & `MEMORY.md` diekstrak menjadi `memory_summary` + `facts` lalu dikirim kembali ke backend Cloudflare Pages untuk dicadangkan ke tabel `public.user_memories` di Supabase. Jadi ketika InstaBox sedang tidur/offline, jalur *fallback* Cloudflare AI Gateway (`gemini-3.5-flash-lite`) tetap mengingat fakta penting user.

## 1. Instalasi Otomatis di InstaBox

Unggah atau `git clone` folder `hermes-server/` ke InstaBox, lalu jalankan:

```bash
cd hermes-server
chmod +x setup_instabox.sh
./setup_instabox.sh
```

Setelah selesai, isi `GEMINI_API_KEY` (atau key provider pilihanmu) di `/data/aira-hermes/app/.env`:

```bash
nano /data/aira-hermes/app/.env
```

Salin nilai `HERMES_API_SECRET` yang otomatis dibuat untuk dipasang di Cloudflare Pages:

```bash
grep HERMES_API_SECRET /data/aira-hermes/app/.env
```

## 2. Menjalankan Server di `tmux`

Agar server tetap berjalan di latar belakang meski terminal ditutup:

```bash
tmux new -s aira-hermes
source /data/aira-hermes/venv/bin/activate
cd /data/aira-hermes/app
export PATH="$HOME/.local/bin:/root/.local/bin:$PATH"
uvicorn app:app --host 0.0.0.0 --port 8080
```

Tekan **`Ctrl + B`** lalu **`D`** untuk keluar (*detach*) tanpa mematikan server.

Untuk melihat kembali log server:

```bash
tmux attach -t aira-hermes
```

Uji dari terminal InstaBox:

```bash
curl http://127.0.0.1:8080/health
```

Pastikan `hermes_ready: true` dan `fts5_ready: true`.

## 3. Membuka Akses HTTPS Publik

Pilih salah satu:

### Opsi A: Public Port Bawaan InstaBox
1. Buka panel **Ports / Network** di dashboard InstaBox.
2. Ekspos port **`8080`** ke publik sehingga mendapatkan URL HTTPS (misal `https://aira-hermes-xxxx.instabox.app`).

### Opsi B: Cloudflare Quick Tunnel (tanpa domain)
Jalankan di sesi `tmux` kedua:

```bash
tmux new -s aira-tunnel
cloudflared tunnel --url http://127.0.0.1:8080
```

Salin URL `https://xxxx.trycloudflare.com` yang muncul. *(Untuk URL tetap permanen, gunakan Named Tunnel di Cloudflare Zero Trust.)*

## 4. Hubungkan ke Cloudflare Pages / Lokal

Tambahkan variabel berikut di `.dev.vars` (lokal) atau **Cloudflare Pages → Settings → Variables and Secrets**:

```env
HERMES_API_URL=https://url-https-instabox-atau-tunnel-kamu
HERMES_API_SECRET=nilai_sama_persis_dengan_di_instabox
```

Lalu tes endpoint `/chat`:

```bash
curl -X POST "$HERMES_API_URL/chat" \
  -H "Content-Type: application/json" \
  -H "X-Hermes-Secret: $HERMES_API_SECRET" \
  -d '{"user_id":"11111111-1111-4111-8111-111111111111","session_id":"testsession01","display_name":"Bayu","message":"Halo Aira, aku lagi nyiapin sidang nih."}'
```

## 5. Cara Menguji Fallback saat Demo

1. Saat `tmux` `aira-hermes` aktif → kirim pesan di web Aira → badge di gelembung balasan menampilkan **`Hermes`**.
2. Matikan/pause InstaBox (atau stop `uvicorn`) → kirim pesan lagi → dalam ±12–15 detik (atau langsung jika connection refused) Aira otomatis berpindah ke **`Cloudflare Fallback`** menggunakan `gemini-3.5-flash-lite` + ringkasan dari `user_memories` di Supabase.
