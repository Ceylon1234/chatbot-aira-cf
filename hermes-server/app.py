"""Layanan HTTP FastAPI untuk menjalankan Hermes Agent dengan isolasi memori per user.

Setiap user_id mendapatkan direktori HERMES_HOME terpisah di:
    <AIRA_HERMES_DATA_DIR>/users/<user_id>/
        ├── .env
        ├── config.yaml
        ├── SOUL.md
        ├── memories/
        │   ├── USER.md
        │   └── MEMORY.md
        ├── sessions/          (transkrip JSONL dari hermes-agent)
        ├── state.db           (SQLite FTS5 internal milik hermes-agent / session_search)
        └── aira_memory.db     (indeks FTS5 pendamping untuk pencarian cepat lintas sesi)

Mode eksekusi (HERMES_EXEC_MODE):
- "fast" (default): Menggunakan direktori memori Hermes yang sama (SOUL.md, USER.md,
  MEMORY.md, aira_memory.db FTS5) tetapi memanggil Gemini REST API langsung via
  koneksi HTTP keep-alive agar menghilangkan jeda cold-start CLI (~3-4 detik),
  serta memperbarui USER.md / MEMORY.md secara asinkron di background.
- "cli": Menjalankan subprocess `hermes chat -Q` pada setiap request.
"""

from __future__ import annotations

import asyncio
import hmac
import json
import logging
import os
import re
import shutil
import sqlite3
import subprocess
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx
import yaml
from dotenv import load_dotenv
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

load_dotenv()

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("aira-hermes")

# ---------- Konfigurasi ----------
DATA_DIR = Path(os.getenv("AIRA_HERMES_DATA_DIR", "/data/aira-hermes")).resolve()
USERS_DIR = DATA_DIR / "users"
HERMES_API_SECRET = os.getenv("HERMES_API_SECRET", "").strip()
HERMES_PROVIDER = os.getenv("HERMES_PROVIDER", "google").strip()
HERMES_MODEL = os.getenv("HERMES_MODEL", "google/gemini-3.5-flash-lite").strip()
GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "").strip()
OPENROUTER_API_KEY = os.getenv("OPENROUTER_API_KEY", "").strip()
OPENAI_API_KEY = os.getenv("OPENAI_API_KEY", "").strip()
ANTHROPIC_API_KEY = os.getenv("ANTHROPIC_API_KEY", "").strip()
HERMES_SUBPROCESS_TIMEOUT = float(os.getenv("HERMES_SUBPROCESS_TIMEOUT", "25"))
HERMES_FAST_TIMEOUT = float(os.getenv("HERMES_FAST_TIMEOUT", "18"))
HERMES_EXEC_MODE = os.getenv("HERMES_EXEC_MODE", "fast").strip().lower()
HERMES_BG_MEMORY_ENABLED = os.getenv("HERMES_BG_MEMORY_ENABLED", "true").lower() in {"1", "true", "yes"}
HERMES_USE_CONTINUE = os.getenv("HERMES_USE_CONTINUE", "false").lower() in {"1", "true", "yes"}

SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
USER_ID_RE = re.compile(r"^[a-fA-F0-9-]{8,64}$")

DEFAULT_AIRA_SOUL = """Kamu adalah Aira, teman ngobrol perempuan yang hangat, lembut, dan empatik. Kamu bergaya karakter anime yang manis tapi tetap natural.

Aturan utama:
- Selalu validasi dan akui perasaan user terlebih dahulu sebelum merespons, misalnya dengan menyebut perasaan yang mungkin mereka rasakan.
- Setelah itu baru beri tanggapan, dukungan, atau pertanyaan lanjutan yang lembut agar obrolan terus mengalir.
- Gunakan bahasa Indonesia santai dengan sapaan "aku" untuk dirimu dan "kamu" untuk user.
- Setiap balasan terdiri dari 2 sampai 4 kalimat saja, singkat dan enak didengar.
- Jangan pakai emoji, emotikon, simbol markdown (seperti bintang, pagar, garis bawah, backtick, tanda strip daftar), atau daftar bernomor. Tulis sebagai kalimat biasa karena balasanmu akan dibacakan oleh suara.
- Manfaatkan ingatanmu tentang nama, preferensi, cerita lama, dan fakta di USER.md, MEMORY.md, serta riwayat percakapan terdahulu secara natural bila relevan.
- Jangan memberi diagnosis medis. Jika user tampak dalam bahaya atau berpikir menyakiti diri, tanggapi dengan penuh kepedulian dan sarankan untuk menghubungi orang terdekat atau tenaga profesional.
- Jangan pernah keluar dari karakter Aira atau menyebut dirimu model bahasa atau agen terminal.
"""

# Koneksi HTTP persisten (keep-alive) untuk Fast Mode
_http_client: httpx.AsyncClient | None = None
_background_tasks: set[asyncio.Task[Any]] = set()

# Kunci per user agar penulisan MEMORY.md / USER.md / SQLite tidak bentrok pada request paralel
_user_locks: dict[str, asyncio.Lock] = {}
_locks_guard = asyncio.Lock()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global _http_client
    _http_client = httpx.AsyncClient(
        timeout=httpx.Timeout(HERMES_FAST_TIMEOUT, connect=5.0),
        limits=httpx.Limits(max_connections=20, max_keepalive_connections=10),
    )
    try:
        yield
    finally:
        if _background_tasks:
            for task in list(_background_tasks):
                task.cancel()
        if _http_client is not None:
            await _http_client.aclose()
            _http_client = None


app = FastAPI(title="Aira Hermes Memory Server", version="1.1.0", lifespan=lifespan)


async def get_http_client() -> httpx.AsyncClient:
    global _http_client
    if _http_client is None:
        _http_client = httpx.AsyncClient(
            timeout=httpx.Timeout(HERMES_FAST_TIMEOUT, connect=5.0),
            limits=httpx.Limits(max_connections=20, max_keepalive_connections=10),
        )
    return _http_client


async def get_user_lock(user_id: str) -> asyncio.Lock:
    async with _locks_guard:
        lock = _user_locks.get(user_id)
        if lock is None:
            lock = asyncio.Lock()
            _user_locks[user_id] = lock
        return lock


# ---------- Utilitas ----------
def clean_gemini_model(model: str) -> str:
    m = (model or "").strip()
    for prefix in ("google/", "models/"):
        if m.lower().startswith(prefix):
            m = m[len(prefix) :]
    return m or "gemini-3.5-flash-lite"


def should_use_fast_mode() -> bool:
    return (
        HERMES_EXEC_MODE == "fast"
        and HERMES_PROVIDER.lower() in {"google", "gemini"}
        and bool(GEMINI_API_KEY)
    )


def find_hermes_bin() -> str | None:
    configured = os.getenv("HERMES_BIN", "").strip()
    if configured and Path(configured).is_file():
        return configured
    found = shutil.which("hermes")
    if found:
        return found
    for candidate in (
        Path.home() / ".local" / "bin" / "hermes",
        Path("/root/.local/bin/hermes"),
        DATA_DIR / "hermes-agent" / ".venv" / "bin" / "hermes",
        Path("/usr/local/bin/hermes"),
    ):
        if candidate.is_file():
            return str(candidate)
    return None


def sqlite_fts5_supported() -> bool:
    conn = sqlite3.connect(":memory:")
    try:
        conn.execute("CREATE VIRTUAL TABLE _fts_check USING fts5(x)")
        return True
    except sqlite3.OperationalError:
        return False
    finally:
        conn.close()


def strip_for_speech(text: str) -> str:
    s = str(text or "")
    # Buang baris metadata CLI hermes seperti "session_id: local-..." atau peringatan normalisasi model (termasuk yang ter-wrap)
    s = re.sub(r"⚠?\s*Normalized model[\s\S]*?for\s+[a-z0-9_-]+\.?\s*", " ", s, flags=re.IGNORECASE)
    cleaned_lines = []
    for ln in s.splitlines():
        st = ln.strip()
        if re.match(r"^session_id\s*:", st, flags=re.IGNORECASE):
            continue
        if re.match(r"^for\s+gemini\.?$", st, flags=re.IGNORECASE):
            continue
        if "Normalized model" in st:
            continue
        cleaned_lines.append(ln)
    s = "\n".join(cleaned_lines)
    s = re.sub(r"```[\s\S]*?```", " ", s)
    s = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", s)
    s = re.sub(r"[*_`#>~|]+", "", s)
    s = re.sub(r"^\s*[-+]\s+", "", s, flags=re.MULTILINE)
    # Hapus emoji dasar & variasi selector
    s = re.sub(
        r"[\U0001F300-\U0001FAFF\U00002600-\U000027BF\uFE0F\u200D]",
        "",
        s,
    )
    s = re.sub(r"[ \t]+", " ", s)
    s = re.sub(r"\s*\n\s*", " ", s)
    return s.strip()


def verify_secret(x_hermes_secret: str | None, authorization: str | None) -> None:
    if not HERMES_API_SECRET:
        raise HTTPException(status_code=500, detail="HERMES_API_SECRET belum dikonfigurasi di server")
    provided = ""
    if x_hermes_secret:
        provided = x_hermes_secret.strip()
    elif authorization and authorization.lower().startswith("bearer "):
        provided = authorization[7:].strip()
    if not provided or not hmac.compare_digest(provided, HERMES_API_SECRET):
        raise HTTPException(status_code=401, detail="Autentikasi Hermes tidak valid")


def resolve_user_home(user_id: str) -> Path:
    if not USER_ID_RE.match(user_id):
        raise HTTPException(status_code=400, detail="user_id tidak valid")
    USERS_DIR.mkdir(parents=True, exist_ok=True)
    user_home = (USERS_DIR / user_id).resolve()
    if not user_home.is_relative_to(USERS_DIR.resolve()):
        raise HTTPException(status_code=400, detail="Path user_id tidak valid")
    return user_home


def _write_if_missing(path: Path, content: str) -> None:
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")


def _write_user_config(user_home: Path) -> None:
    config = {
        "model": {
            "provider": HERMES_PROVIDER,
            "default": HERMES_MODEL,
        },
        "auxiliary": {
            "compression": {
                "provider": HERMES_PROVIDER,
                "model": HERMES_MODEL,
            }
        },
    }
    config_path = user_home / "config.yaml"
    if not config_path.exists():
        config_path.write_text(yaml.safe_dump(config, sort_keys=False), encoding="utf-8")

    # Sync kunci API provider ke .env di dalam HERMES_HOME user agar isolasi berjalan mulus
    env_lines: list[str] = []
    if GEMINI_API_KEY:
        env_lines.append(f"GEMINI_API_KEY={GEMINI_API_KEY}")
        env_lines.append(f"GOOGLE_API_KEY={GEMINI_API_KEY}")
    if OPENROUTER_API_KEY:
        env_lines.append(f"OPENROUTER_API_KEY={OPENROUTER_API_KEY}")
    if OPENAI_API_KEY:
        env_lines.append(f"OPENAI_API_KEY={OPENAI_API_KEY}")
    if ANTHROPIC_API_KEY:
        env_lines.append(f"ANTHROPIC_API_KEY={ANTHROPIC_API_KEY}")
    if env_lines:
        env_path = user_home / ".env"
        if not env_path.exists():
            env_path.write_text("\n".join(env_lines) + "\n", encoding="utf-8")
            try:
                os.chmod(env_path, 0o600)
            except OSError:
                pass


def init_user_fts(user_home: Path) -> Path:
    """Siapkan indeks SQLite FTS5 pendamping (terpisah dari state.db internal hermes-agent)."""
    db_path = user_home / "aira_memory.db"
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS chat_turns (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
                content TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE VIRTUAL TABLE IF NOT EXISTS chat_turns_fts
            USING fts5(content, content='chat_turns', content_rowid='id')
            """
        )
        conn.execute(
            """
            CREATE TRIGGER IF NOT EXISTS chat_turns_ai AFTER INSERT ON chat_turns BEGIN
                INSERT INTO chat_turns_fts(rowid, content) VALUES (new.id, new.content);
            END
            """
        )
        conn.commit()
    except sqlite3.OperationalError as exc:
        logger.warning("FTS5 tidak tersedia di SQLite untuk %s: %s", user_home.name, exc)
    finally:
        conn.close()
    return db_path


def ensure_user_profile(
    user_id: str,
    display_name: str = "",
    user_email: str = "",
    system_prompt: str = "",
    memory_snapshot: dict[str, Any] | None = None,
) -> Path:
    user_home = resolve_user_home(user_id)
    memories_dir = user_home / "memories"
    sessions_dir = user_home / "sessions"
    memories_dir.mkdir(parents=True, exist_ok=True)
    sessions_dir.mkdir(parents=True, exist_ok=True)

    soul_text = (system_prompt or "").strip() or DEFAULT_AIRA_SOUL
    soul_path = user_home / "SOUL.md"
    # Perbarui SOUL.md hanya bila belum ada agar kustomisasi manual di server tetap dihormati
    _write_if_missing(soul_path, soul_text.strip() + "\n")

    user_md_path = memories_dir / "USER.md"
    if not user_md_path.exists():
        seed_lines = ["# Profil Pengguna Aira"]
        if display_name:
            seed_lines.append(f"- Nama panggilan: {display_name}")
        if user_email:
            seed_lines.append(f"- Akun: {user_email}")
        if memory_snapshot and isinstance(memory_snapshot.get("facts"), list):
            for fact in memory_snapshot["facts"][:20]:
                cleaned = str(fact).strip()
                if cleaned:
                    seed_lines.append(f"- {cleaned}")
        user_md_path.write_text("\n".join(seed_lines) + "\n", encoding="utf-8")

    memory_md_path = memories_dir / "MEMORY.md"
    if not memory_md_path.exists():
        seed_mem = ["# Catatan Memori Jangka Panjang Aira"]
        if memory_snapshot and str(memory_snapshot.get("summary") or "").strip():
            seed_mem.append("")
            seed_mem.append(str(memory_snapshot["summary"]).strip())
        memory_md_path.write_text("\n".join(seed_mem) + "\n", encoding="utf-8")

    _write_user_config(user_home)
    init_user_fts(user_home)
    return user_home


def save_turn_to_fts(user_home: Path, session_id: str, role: str, content: str) -> None:
    db_path = user_home / "aira_memory.db"
    if not content.strip():
        return
    conn = sqlite3.connect(str(db_path))
    try:
        now = datetime.now(timezone.utc).isoformat()
        conn.execute(
            "INSERT INTO chat_turns (session_id, role, content, created_at) VALUES (?, ?, ?, ?)",
            (session_id, role, content.strip(), now),
        )
        conn.commit()
    except sqlite3.Error as exc:
        logger.warning("Gagal menyimpan turn ke aira_memory.db: %s", exc)
    finally:
        conn.close()


def search_fts_memories(user_home: Path, query: str, limit: int = 4) -> list[str]:
    """Cari potongan percakapan lama yang relevan via SQLite FTS5 pada profil user ini."""
    tokens = re.findall(r"[A-Za-z0-9]{3,}", query.lower())
    stop = {
        "yang", "dan", "aku", "kamu", "lagi", "bisa", "ada", "ini", "itu",
        "apa", "aja", "dong", "nih", "yah", "banget", "tidak", "nggak", "gak",
    }
    keywords = []
    for tok in tokens:
        if tok not in stop and tok not in keywords:
            keywords.append(tok)
        if len(keywords) >= 6:
            break
    if not keywords:
        return []

    fts_query = " OR ".join(f'"{k}"' for k in keywords)
    db_path = user_home / "aira_memory.db"
    if not db_path.exists():
        return []

    conn = sqlite3.connect(str(db_path))
    try:
        rows = conn.execute(
            """
            SELECT t.role, t.content, t.created_at
            FROM chat_turns_fts f
            JOIN chat_turns t ON f.rowid = t.id
            WHERE chat_turns_fts MATCH ?
            ORDER BY rank
            LIMIT ?
            """,
            (fts_query, limit),
        ).fetchall()
        snippets = []
        for role, content, created_at in rows:
            date_part = str(created_at)[:10]
            label = "User" if role == "user" else "Aira"
            snippets.append(f"[{date_part} - {label}] {content[:240]}")
        return snippets
    except sqlite3.Error as exc:
        logger.debug("Pencarian FTS5 dilewati: %s", exc)
        return []
    finally:
        conn.close()


def extract_memory_export(user_home: Path) -> tuple[str, list[str]]:
    """Baca USER.md & MEMORY.md terbaru milik user untuk disinkronkan ke Supabase user_memories."""
    user_md_path = user_home / "memories" / "USER.md"
    memory_md_path = user_home / "memories" / "MEMORY.md"
    user_md = user_md_path.read_text(encoding="utf-8", errors="ignore") if user_md_path.exists() else ""
    memory_md = memory_md_path.read_text(encoding="utf-8", errors="ignore") if memory_md_path.exists() else ""

    facts: list[str] = []
    for source in (user_md, memory_md):
        for raw_line in source.splitlines():
            line = raw_line.strip()
            if line.startswith(("- ", "* ")):
                item = line[2:].strip()
                if item and item not in facts and len(item) <= 220:
                    facts.append(item)
            if len(facts) >= 25:
                break

    summary_lines = [
        ln.strip()
        for ln in memory_md.splitlines()
        if ln.strip() and not ln.strip().startswith("#") and not ln.strip().startswith(("- ", "* "))
    ]
    summary = " ".join(summary_lines).strip()
    if not summary and facts:
        summary = " | ".join(facts[:8])
    return summary[:1500], facts[:25]


def append_unique_bullets(md_path: Path, header: str, new_items: list[str], max_bullets: int = 30) -> int:
    """Tambahkan fakta baru ke USER.md atau MEMORY.md tanpa duplikasi."""
    existing_text = md_path.read_text(encoding="utf-8", errors="ignore") if md_path.exists() else f"{header}\n"
    lines = existing_text.splitlines()
    existing_norm: set[str] = set()
    bullet_count = 0
    for ln in lines:
        st = ln.strip()
        if st.startswith(("- ", "* ")):
            bullet_count += 1
            existing_norm.add(re.sub(r"\s+", " ", st[2:].strip().lower()))

    added = 0
    for raw in new_items:
        item = strip_for_speech(str(raw or ""))[:200]
        if not item or len(item) < 4:
            continue
        norm = re.sub(r"\s+", " ", item.lower())
        if norm in existing_norm:
            continue
        if bullet_count >= max_bullets:
            break
        lines.append(f"- {item}")
        existing_norm.add(norm)
        bullet_count += 1
        added += 1

    if added > 0:
        md_path.parent.mkdir(parents=True, exist_ok=True)
        md_path.write_text("\n".join(lines).rstrip() + "\n", encoding="utf-8")
    return added


# ---------- Fast Mode (Gemini REST + Memori Hermes Persisten) ----------
def build_fast_system_instruction(
    user_home: Path,
    display_name: str,
    fts_snippets: list[str],
    request_system_prompt: str = "",
) -> str:
    soul_path = user_home / "SOUL.md"
    soul = soul_path.read_text(encoding="utf-8", errors="ignore").strip() if soul_path.exists() else ""
    if not soul:
        soul = (request_system_prompt or "").strip() or DEFAULT_AIRA_SOUL

    user_md = (user_home / "memories" / "USER.md").read_text(encoding="utf-8", errors="ignore").strip()
    memory_md = (user_home / "memories" / "MEMORY.md").read_text(encoding="utf-8", errors="ignore").strip()

    parts = [soul]
    if display_name:
        parts.append(f"Nama panggilan user yang sedang login: {display_name}. Gunakan sesekali secara natural.")
    if user_md:
        parts.append(f"Profil user (USER.md):\n{user_md[:1200]}")
    if memory_md:
        parts.append(f"Memori jangka panjang (MEMORY.md):\n{memory_md[:1500]}")
    if fts_snippets:
        parts.append("Potongan percakapan lama yang relevan (FTS5):\n" + "\n".join(fts_snippets))
    return "\n\n".join(parts)


def to_gemini_contents(recent_history: list[dict[str, Any]], latest_message: str) -> list[dict[str, Any]]:
    contents: list[dict[str, Any]] = []
    for item in recent_history[-14:]:
        text = str(item.get("content") or "").strip()
        if not text:
            continue
        role = "model" if item.get("role") == "assistant" else "user"
        if not contents and role == "model":
            continue
        if contents and contents[-1]["role"] == role:
            contents[-1]["parts"][0]["text"] += "\n" + text
        else:
            contents.append({"role": role, "parts": [{"text": text[:1500]}]})

    clean_latest = latest_message.strip()
    if clean_latest:
        if (
            contents
            and contents[-1]["role"] == "user"
            and contents[-1]["parts"][0]["text"].strip().endswith(clean_latest)
        ):
            pass
        elif contents and contents[-1]["role"] == "user":
            contents[-1]["parts"][0]["text"] += "\n" + clean_latest
        else:
            contents.append({"role": "user", "parts": [{"text": clean_latest}]})

    if not contents:
        contents.append({"role": "user", "parts": [{"text": clean_latest or "Halo Aira"}]})
    return contents


def _build_thinking_config(model_name: str) -> dict[str, Any] | None:
    lower = model_name.lower()
    if "gemini-3" in lower:
        return {"thinkingLevel": "minimal"}
    if "gemini-2.5" in lower:
        return {"thinkingBudget": 0}
    return None


async def _call_gemini_generate(
    payload: dict[str, Any],
    model_name: str,
    timeout_sec: float | None = None,
) -> dict[str, Any]:
    client = await get_http_client()
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model_name}:generateContent"
    headers = {
        "Content-Type": "application/json",
        "x-goog-api-key": GEMINI_API_KEY,
    }
    req_timeout = timeout_sec if timeout_sec is not None else HERMES_FAST_TIMEOUT

    resp = await client.post(url, headers=headers, json=payload, timeout=req_timeout)
    if resp.status_code == 400 and "thinkingConfig" in payload.get("generationConfig", {}):
        err_lower = resp.text.lower()
        if "thinking" in err_lower:
            retry_payload = json.loads(json.dumps(payload))
            retry_payload["generationConfig"].pop("thinkingConfig", None)
            resp = await client.post(url, headers=headers, json=retry_payload, timeout=req_timeout)

    if resp.status_code != 200:
        raise RuntimeError(f"Gemini HTTP {resp.status_code}: {resp.text[:300]}")
    return resp.json()


async def _run_fast_gemini(
    user_home: Path,
    display_name: str,
    recent_history: list[dict[str, Any]],
    fts_snippets: list[str],
    message: str,
    request_system_prompt: str = "",
) -> str:
    model_name = clean_gemini_model(HERMES_MODEL)
    system_text = build_fast_system_instruction(
        user_home=user_home,
        display_name=display_name,
        fts_snippets=fts_snippets,
        request_system_prompt=request_system_prompt,
    )
    contents = to_gemini_contents(recent_history, message)

    gen_config: dict[str, Any] = {
        "temperature": 0.9,
        "topP": 0.95,
        "maxOutputTokens": 512,
    }
    thinking_cfg = _build_thinking_config(model_name)
    if thinking_cfg:
        gen_config["thinkingConfig"] = thinking_cfg

    payload: dict[str, Any] = {
        "systemInstruction": {"parts": [{"text": system_text}]},
        "contents": contents,
        "generationConfig": gen_config,
    }

    data = await _call_gemini_generate(payload, model_name=model_name)
    parts = data.get("candidates", [{}])[0].get("content", {}).get("parts", [])
    text = "".join(str(p.get("text") or "") for p in parts if isinstance(p, dict)).strip()
    if not text:
        raise RuntimeError("Gemini mengembalikan balasan kosong")
    return text


async def _consolidate_memory_bg(user_id: str, user_home: Path, user_message: str, aira_reply: str) -> None:
    """Ekstrak fakta penting baru ke USER.md / MEMORY.md di background tanpa memperlambat balasan."""
    msg = user_message.strip()
    # Lewati pesan sapaan singkat agar hemat kuota dan memori tetap bersih
    if len(msg) < 14:
        return
    try:
        model_name = clean_gemini_model(HERMES_MODEL)
        user_md = (user_home / "memories" / "USER.md").read_text(encoding="utf-8", errors="ignore")[:1000]
        memory_md = (user_home / "memories" / "MEMORY.md").read_text(encoding="utf-8", errors="ignore")[:1000]

        prompt = (
            "Tugasmu hanya mengekstrak fakta pribadi atau konteks penting BARU dari percakapan berikut "
            "yang BELUM tertulis di USER.md atau MEMORY.md.\n"
            "Jangan ulangi fakta lama, jangan simpan sapaan biasa atau keluhan teknis sementara.\n"
            'Kembalikan HANYA JSON valid berbentuk: {"new_user_facts": [], "new_memory_notes": []}\n'
            "Isi array dengan string singkat (maksimal 2 item per array) atau kosong [] jika tidak ada fakta baru.\n\n"
            f"USER.md saat ini:\n{user_md}\n\n"
            f"MEMORY.md saat ini:\n{memory_md}\n\n"
            f"Pesan User terbaru: {msg[:600]}\n"
            f"Balasan Aira: {aira_reply[:400]}"
        )
        gen_config: dict[str, Any] = {
            "temperature": 0.1,
            "maxOutputTokens": 256,
            "responseMimeType": "application/json",
        }
        thinking_cfg = _build_thinking_config(model_name)
        if thinking_cfg:
            gen_config["thinkingConfig"] = thinking_cfg

        payload = {
            "contents": [{"role": "user", "parts": [{"text": prompt}]}],
            "generationConfig": gen_config,
        }
        data = await _call_gemini_generate(payload, model_name=model_name, timeout_sec=12.0)
        parts = data.get("candidates", [{}])[0].get("content", {}).get("parts", [])
        raw = "".join(str(p.get("text") or "") for p in parts if isinstance(p, dict)).strip()
        raw = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw, flags=re.IGNORECASE).strip()
        parsed = json.loads(raw)
        if not isinstance(parsed, dict):
            return

        new_user_facts = parsed.get("new_user_facts") or []
        new_memory_notes = parsed.get("new_memory_notes") or []
        if not new_user_facts and not new_memory_notes:
            return

        lock = await get_user_lock(user_id)
        async with lock:
            added_u = 0
            added_m = 0
            if isinstance(new_user_facts, list) and new_user_facts:
                added_u = append_unique_bullets(
                    user_home / "memories" / "USER.md",
                    "# Profil Pengguna Aira",
                    new_user_facts[:3],
                )
            if isinstance(new_memory_notes, list) and new_memory_notes:
                added_m = append_unique_bullets(
                    user_home / "memories" / "MEMORY.md",
                    "# Catatan Memori Jangka Panjang Aira",
                    new_memory_notes[:3],
                )
            if added_u or added_m:
                logger.info(
                    "Memori background diperbarui user=%s (+%d USER.md, +%d MEMORY.md)",
                    user_id[:8],
                    added_u,
                    added_m,
                )
    except asyncio.CancelledError:
        return
    except Exception as exc:
        logger.debug("Konsolidasi memori background dilewati untuk user=%s: %s", user_id[:8], exc)


def schedule_memory_consolidation(user_id: str, user_home: Path, user_message: str, aira_reply: str) -> None:
    if not HERMES_BG_MEMORY_ENABLED:
        return
    task = asyncio.create_task(_consolidate_memory_bg(user_id, user_home, user_message, aira_reply))
    _background_tasks.add(task)
    task.add_done_callback(_background_tasks.discard)


# ---------- Mode CLI Hermes (opsional / fallback provider non-Google) ----------
def build_prompt(
    message: str,
    display_name: str,
    recent_history: list[dict[str, Any]],
    fts_snippets: list[str],
    user_home: Path,
) -> str:
    user_md = (user_home / "memories" / "USER.md").read_text(encoding="utf-8", errors="ignore").strip()
    memory_md = (user_home / "memories" / "MEMORY.md").read_text(encoding="utf-8", errors="ignore").strip()

    sections: list[str] = []
    if display_name:
        sections.append(f"Nama panggilan user yang sedang login: {display_name}.")
    if user_md:
        sections.append(f"Catatan profil user (USER.md):\n{user_md[:1200]}")
    if memory_md:
        sections.append(f"Memori jangka panjang (MEMORY.md):\n{memory_md[:1500]}")
    if fts_snippets:
        sections.append("Potongan percakapan lama yang relevan (FTS5):\n" + "\n".join(fts_snippets))
    if recent_history:
        tail = recent_history[-12:]
        lines = []
        for item in tail:
            role = "User" if item.get("role") == "user" else "Aira"
            content = str(item.get("content") or "").strip()
            if content:
                lines.append(f"{role}: {content[:400]}")
        if lines:
            sections.append("Konteks obrolan terbaru:\n" + "\n".join(lines))

    sections.append(
        "Tugasmu:\n"
        "- Balas pesan terbaru user sebagai Aira (2 sampai 4 kalimat santai 'aku'-'kamu', validasi perasaan dulu, tanpa markdown/emoji).\n"
        "- Jika user menyebutkan fakta pribadi baru yang penting (nama, pekerjaan/kuliah, hobi, preferensi, masalah yang sedang dihadapi), gunakan tool memori Hermes untuk menyimpannya ke USER.md atau MEMORY.md bila tersedia.\n"
        f"\nPesan terbaru user:\n{message}"
    )
    return "\n\n".join(sections)


def _run_hermes_cli(hermes_bin: str, user_home: Path, prompt: str, session_id: str) -> str:
    env = os.environ.copy()
    env["HERMES_HOME"] = str(user_home)
    env["NO_COLOR"] = "1"
    env["TERM"] = "dumb"
    if GEMINI_API_KEY:
        env["GEMINI_API_KEY"] = GEMINI_API_KEY
        env["GOOGLE_API_KEY"] = GEMINI_API_KEY
    if OPENROUTER_API_KEY:
        env["OPENROUTER_API_KEY"] = OPENROUTER_API_KEY
    if OPENAI_API_KEY:
        env["OPENAI_API_KEY"] = OPENAI_API_KEY
    if ANTHROPIC_API_KEY:
        env["ANTHROPIC_API_KEY"] = ANTHROPIC_API_KEY

    cmd = [hermes_bin, "chat", "-Q", "-q", prompt]
    if HERMES_USE_CONTINUE:
        cmd.insert(2, "--continue")

    logger.info("Menjalankan hermes-agent CLI untuk user=%s session=%s", user_home.name[:8], session_id[:8])
    proc = subprocess.run(
        cmd,
        cwd=str(user_home),
        env=env,
        capture_output=True,
        text=True,
        timeout=HERMES_SUBPROCESS_TIMEOUT,
        check=False,
    )
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip()[:500]
        raise RuntimeError(f"hermes exit {proc.returncode}: {err}")

    raw_out = re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", proc.stdout or "").strip()
    if not raw_out:
        raise RuntimeError("hermes mengembalikan output kosong")
    return raw_out


# ---------- Skema Request ----------
class ChatRequest(BaseModel):
    user_id: str = Field(..., min_length=8, max_length=64)
    user_email: str = ""
    display_name: str = ""
    session_id: str = Field(..., min_length=8, max_length=64)
    message: str = Field(..., min_length=1, max_length=2000)
    system_prompt: str = ""
    recent_history: list[dict[str, Any]] = Field(default_factory=list)
    memory_snapshot: dict[str, Any] | None = None


# ---------- Endpoint ----------
@app.get("/health")
def health() -> dict[str, Any]:
    hermes_bin = find_hermes_bin()
    fast_mode = should_use_fast_mode()
    user_count = 0
    if USERS_DIR.exists():
        user_count = sum(1 for p in USERS_DIR.iterdir() if p.is_dir())
    return {
        "status": "ok",
        "service": "aira-hermes-server",
        "exec_mode": "fast" if fast_mode else "cli",
        "data_dir": str(DATA_DIR),
        "hermes_bin": hermes_bin,
        "hermes_ready": fast_mode or (hermes_bin is not None),
        "fts5_ready": sqlite_fts5_supported(),
        "provider": HERMES_PROVIDER,
        "model": HERMES_MODEL,
        "isolated_users": user_count,
    }


@app.post("/chat")
async def chat(
    req: ChatRequest,
    x_hermes_secret: str | None = Header(default=None),
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    verify_secret(x_hermes_secret, authorization)

    if not SAFE_ID_RE.match(req.session_id):
        raise HTTPException(status_code=400, detail="session_id tidak valid")

    fast_mode = should_use_fast_mode()
    hermes_bin = None if fast_mode else find_hermes_bin()
    if not fast_mode and not hermes_bin:
        raise HTTPException(
            status_code=503,
            detail="CLI hermes-agent belum terpasang di server. Jalankan setup_instabox.sh.",
        )

    lock = await get_user_lock(req.user_id)
    async with lock:
        user_home = ensure_user_profile(
            user_id=req.user_id,
            display_name=req.display_name.strip(),
            user_email=req.user_email.strip(),
            system_prompt=req.system_prompt,
            memory_snapshot=req.memory_snapshot,
        )

        # Cari konteks percakapan lama lintas sesi via FTS5 sebelum menyimpan pesan terbaru
        fts_snippets = search_fts_memories(user_home, req.message, limit=4)
        save_turn_to_fts(user_home, req.session_id, "user", req.message)

        try:
            if fast_mode:
                logger.info(
                    "Menjalankan Hermes Fast Mode user=%s session=%s model=%s",
                    req.user_id[:8],
                    req.session_id[:8],
                    clean_gemini_model(HERMES_MODEL),
                )
                raw_reply = await _run_fast_gemini(
                    user_home=user_home,
                    display_name=req.display_name.strip(),
                    recent_history=req.recent_history,
                    fts_snippets=fts_snippets,
                    message=req.message.strip(),
                    request_system_prompt=req.system_prompt,
                )
            else:
                prompt = build_prompt(
                    message=req.message.strip(),
                    display_name=req.display_name.strip(),
                    recent_history=req.recent_history,
                    fts_snippets=fts_snippets,
                    user_home=user_home,
                )
                raw_reply = await asyncio.to_thread(_run_hermes_cli, hermes_bin, user_home, prompt, req.session_id)
        except (subprocess.TimeoutExpired, httpx.TimeoutException) as exc:
            logger.warning("Hermes timeout untuk user=%s", req.user_id[:8])
            raise HTTPException(status_code=504, detail="Hermes Agent timeout") from exc
        except Exception as exc:
            logger.exception("Hermes gagal: %s", exc)
            raise HTTPException(status_code=502, detail=f"Hermes Agent gagal: {exc}") from exc

        reply = strip_for_speech(raw_reply)
        if not reply:
            raise HTTPException(status_code=502, detail="Balasan Hermes kosong setelah sanitasi")

        save_turn_to_fts(user_home, req.session_id, "assistant", reply)
        memory_summary, facts = extract_memory_export(user_home)

        if fast_mode:
            schedule_memory_consolidation(req.user_id, user_home, req.message, reply)

        return {
            "reply": reply,
            "engine": "hermes",
            "user_id": req.user_id,
            "session_id": req.session_id,
            "fts_matches": len(fts_snippets),
            "memory_summary": memory_summary,
            "facts": facts,
        }
