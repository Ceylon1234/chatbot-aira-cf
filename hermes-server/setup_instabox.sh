#!/usr/bin/env bash
set -euo pipefail

# Instalasi otomatis Aira Hermes Server di InstaBox (Linux)
# Semua file & memori persisten disimpan di /data/aira-hermes/ agar aman saat mesin pause/restart.

DATA_DIR="${AIRA_HERMES_DATA_DIR:-/data/aira-hermes}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${DATA_DIR}/app"
VENV_DIR="${DATA_DIR}/venv"
USERS_DIR="${DATA_DIR}/users"
LOGS_DIR="${DATA_DIR}/logs"

echo "==> [1/6] Menyiapkan direktori persisten di ${DATA_DIR}..."
mkdir -p "${APP_DIR}" "${VENV_DIR}" "${USERS_DIR}" "${LOGS_DIR}"

echo "==> [2/6] Memeriksa Python 3 & dukungan SQLite FTS5..."
if ! command -v python3 >/dev/null 2>&1; then
  echo "Python 3 belum terpasang. Memasang python3, python3-venv, curl, tmux..."
  if command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update -y && sudo apt-get install -y python3 python3-venv python3-pip curl tmux openssl
  else
    echo "ERROR: Install python3, python3-venv, curl, dan tmux secara manual."
    exit 1
  fi
fi

python3 - <<'PY'
import sqlite3, sys
print(f"Python: {sys.version.split()[0]}")
c = sqlite3.connect(":memory:")
c.execute("CREATE VIRTUAL TABLE t USING fts5(x)")
print("SQLite FTS5: OK")
PY

echo "==> [3/6] Memeriksa & memasang hermes-agent (Nous Research)..."
export PATH="$HOME/.local/bin:/root/.local/bin:$PATH"
if ! command -v hermes >/dev/null 2>&1; then
  echo "Memasang hermes-agent dari script resmi..."
  curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash
  export PATH="$HOME/.local/bin:/root/.local/bin:$PATH"
else
  echo "hermes-agent sudah terpasang di: $(command -v hermes)"
fi

echo "==> [4/6] Menyalin file server ke ${APP_DIR}..."
if [ "${SCRIPT_DIR}" != "${APP_DIR}" ]; then
  cp -f "${SCRIPT_DIR}/app.py" "${APP_DIR}/app.py"
  cp -f "${SCRIPT_DIR}/requirements.txt" "${APP_DIR}/requirements.txt"
  cp -f "${SCRIPT_DIR}/.env.example" "${APP_DIR}/.env.example"
fi

echo "==> [5/6] Membuat virtualenv & memasang dependensi Python..."
python3 -m venv "${VENV_DIR}"
"${VENV_DIR}/bin/pip" install --upgrade pip
"${VENV_DIR}/bin/pip" install -r "${APP_DIR}/requirements.txt"

echo "==> [6/6] Menyiapkan file konfigurasi ${APP_DIR}/.env..."
if [ ! -f "${APP_DIR}/.env" ]; then
  cp "${APP_DIR}/.env.example" "${APP_DIR}/.env"
  RANDOM_SECRET="$(openssl rand -hex 32 2>/dev/null || python3 -c 'import secrets; print(secrets.token_hex(32))')"
  sed -i "s|^HERMES_API_SECRET=.*|HERMES_API_SECRET=${RANDOM_SECRET}|" "${APP_DIR}/.env"
  sed -i "s|^AIRA_HERMES_DATA_DIR=.*|AIRA_HERMES_DATA_DIR=${DATA_DIR}|" "${APP_DIR}/.env"
  chmod 600 "${APP_DIR}/.env"
  echo ""
  echo "File .env baru dibuat dengan HERMES_API_SECRET acak:"
  echo "  ${APP_DIR}/.env"
else
  echo "File ${APP_DIR}/.env sudah ada (tidak ditimpa)."
fi

cat <<EOF

====================================================================
Instalasi selesai! Langkah berikutnya:

1. Edit konfigurasi & masukkan GEMINI_API_KEY kamu:
   nano ${APP_DIR}/.env

2. Catat nilai HERMES_API_SECRET untuk dipasang di Cloudflare Pages:
   grep HERMES_API_SECRET ${APP_DIR}/.env

3. Jalankan server di dalam tmux (tetap hidup di background):
   tmux new -s aira-hermes
   source ${VENV_DIR}/bin/activate
   cd ${APP_DIR}
   export PATH="\$HOME/.local/bin:/root/.local/bin:\$PATH"
   uvicorn app:app --host 0.0.0.0 --port 8080

   (Tekan Ctrl+B lalu D untuk detach tanpa mematikan server.)

4. Cek kesehatan server:
   curl http://127.0.0.1:8080/health

5. Buka akses HTTPS publik memakai port publik InstaBox atau Cloudflare Tunnel:
   cloudflared tunnel --url http://127.0.0.1:8080
====================================================================
EOF
