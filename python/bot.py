import sys
import requests
from collections import defaultdict, deque
from datetime import datetime
from zoneinfo import ZoneInfo
import html
import io
import json
import logging
import os
import re
import signal
import subprocess
import tempfile
import threading
import time
import urllib.request
import zipfile
import qrcode
from pathlib import Path

from docx import Document
from docx.shared import Pt
from google import genai
from google.genai import types
from neonize.client import NewClient
from neonize.events import ConnectedEv, GroupInfoEv, MessageEv
from neonize.proto.waE2E.WAWebProtobufsE2E_pb2 import Message, StickerMessage
from neonize.utils.jid import build_jid
from openpyxl import Workbook, load_workbook
from pdf2docx import Converter
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps
from pypdf import PdfReader
import mysql.connector
from dotenv import load_dotenv

load_dotenv(Path(__file__).with_name(".env"))


ACTIVE_CHATS_FILE = Path(__file__).with_name("active_chats.json")
MAX_DOC_BYTES = 20 * 1024 * 1024

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("sigma_bot")


raw_keys = os.environ.get("GEMINI_API_KEYS") or os.environ.get("GEMINI_API_KEY", "")
GEMINI_KEYS = [k.strip() for k in raw_keys.split(",") if k.strip()]

if not GEMINI_KEYS:
    ai_clients = []

ai_clients = [genai.Client(api_key=key) for key in GEMINI_KEYS]
logger.info("Memuat %d Gemini API key untuk rotasi otomatis.", len(ai_clients))
client = NewClient("sesi_wa_qwen.sqlite3")


def get_db():
    return mysql.connector.connect(
        host=os.environ.get("DB_HOST", "localhost"),
        user=os.environ.get("DB_USER", "sigma_user"),
        password=os.environ.get("DB_PASS", "SigmaBot2026!Secure"),
        database=os.environ.get("DB_NAME", "sigma_bot"),
    )


def muat_chat_aktif() -> set[str]:
    try:
        conn = get_db()
        cur = conn.cursor()
        cur.execute("SELECT chat_jid FROM active_chats")
        rows = {row[0] for row in cur.fetchall()}
        cur.close()
        conn.close()
        return rows
    except Exception as err:
        logger.warning("Gagal memuat chat aktif dari MySQL: %s", err)
        return set()


def simpan_chat_aktif(chat_ids: set[str]) -> None:
    try:
        conn = get_db()
        cur = conn.cursor()
        cur.execute("DELETE FROM active_chats")
        if chat_ids:
            cur.executemany(
                "INSERT INTO active_chats (chat_jid) VALUES (%s)",
                [(cid,) for cid in sorted(chat_ids)],
            )
        conn.commit()
        cur.close()
        conn.close()
    except Exception as err:
        logger.warning("Gagal menyimpan chat aktif ke MySQL: %s", err)


active_chat_ids: set[str] = muat_chat_aktif()
active_chats: dict[str, object] = {}
chat_history: dict[str, deque[str]] = defaultdict(lambda: deque(maxlen=50))
AI_MEMORY_FILE = Path("/root/sigma-bot/ai_memory.json")
OWNER_LIDS = {"95791309975570"} | set(globals().get("OWNER_NUMBERS", set()))


def _muat_ai_memory() -> dict[str, deque[str]]:
    mem: dict[str, deque[str]] = defaultdict(lambda: deque(maxlen=30))
    if AI_MEMORY_FILE.exists():
        try:
            raw = json.loads(AI_MEMORY_FILE.read_text(encoding="utf-8"))
            for k, v in raw.items():
                mem[k] = deque(v[-30:], maxlen=30)
        except Exception:
            pass
    return mem


def _simpan_ai_memory() -> None:
    try:
        serializable = {k: list(v) for k, v in ai_chat_memory.items()}
        AI_MEMORY_FILE.write_text(json.dumps(serializable, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception as err:
        logger.warning("Gagal menyimpan ai_memory.json: %s", err)


ai_chat_memory: dict[str, deque[str]] = _muat_ai_memory()
last_ai_media: dict[str, tuple[bytes, str]] = {}
last_sa_image: dict[str, bytes] = {}
last_sa_audio: dict[str, bytes] = {}
chats_lock = threading.Lock()
is_shutting_down = False
maintenance_mode = False

OWNER_NUMBERS = {"6281234567890"}

MAINTENANCE_TEXT = (
    "*SIGMA BOT — MAINTENANCE*\n\n"
    "Bot sedang dimatikan sementara."
)

SYSTEM_PROMPT = (
    "Kamu adalah SIGMA BOT, asisten AI berbahasa Indonesia dan yang bisa berbahasa apapun, santai, "
    "ringkas, akurat, dan jelas.\n"
    "ATURAN FORMAT WHATSAPP (WAJIB):\n"
    "1. JANGAN PERNAH menggunakan format LaTeX atau tanda dolar seperti $, $$, \\frac, \\times, \\sqrt, atau simbol backslash lainnya.\n"
    "2. Tulis semua rumus dan perhitungan matematika dengan teks biasa yang mudah dibaca di WhatsApp "
    "(contoh: tulis '12! / (7! × 5!)' atau '(12 × 11 × 10 × 9 × 8) / 120 = 792', gunakan simbol ×, ÷, =, √, ^ atau pangkat biasa).\n"
    "3. Gunakan format WhatsApp asli: satu tanda bintang (*teks*) untuk huruf tebal, bukan dua tanda bintang (**teks**), dan hindari header ### atau garis ---.\n"
    "4. Jika ada yang bertanya Siapakah penciptamu? jawablah Muhammad Sabilillah Ramadhan. ingat jika ada yang menanyakan nya saja!"
)

MENU_TEXT = """*SIGMA BOT*

*Daftar Perintah:*
- `.menu` — Menampilkan daftar perintah
- `.ai <pertanyaan>` — Tanya AI (teks, gambar, video, PDF, atau reply VN)
- `.roast` — Roasting foto, stiker, atau chat yang di-reply
- `.ringkas` — Rangkum 50 pesan terakhir di chat/grup
- `.dl <link>` — Download video TikTok, IG Reels, atau YT Shorts
- `.play` / `.ytmp3 <judul/link>` — Cari & download lagu MP3 dari YouTube
- `.spotify` / `.sp <link>` — Download lagu MP3 dari link Spotify
- `.stiker` / `.s` — Ubah gambar atau video menjadi stiker
- `.sa` / `.stikeraudio` — Pasangkan stiker animasi/gambar dengan audio atau VN (video maks. 6 detik, audio maks. 30 detik)
- `.jpg` / `.toimg` — Ubah stiker yang di-reply menjadi gambar JPG
- `.gif` — Ubah video menjadi GIF tanpa suara
- `.mp3` — Ekstrak audio MP3 dari video yang di-reply
- `.bkp` — video bkp pirall
- `.qr <teks/link>` — Buat gambar QR Code (atau `.qr wifi NamaWiFi | Password`)
- `.scanqr` / `.readqr` — Baca isi QR Code dari gambar atau stiker yang di-reply
- *Kirim video langsung* — Otomatis ekstrak menjadi file audio (MP3)

*Converter & ZIP Dokumen (Maks. 20 MB):*
- `.topdf` / `.conv pdf` — Ubah dokumen (Word/Excel/dll.) ke PDF
- `.toword` / `.conv docx` — Ubah PDF atau ZIP ke Word (.docx)
- `.toexcel` / `.toxlsx` / `.conv xlsx` — Ubah PDF atau ZIP ke Excel (.xlsx)
- `.zippdf` / `.komprespdf` — Kompres/bungkus PDF menjadi file .zip
- `.conv zip` — Ekstrak/konversi isi file .zip ke Excel, Word, atau PDF"""


class MediaProcessError(Exception):
    """Kesalahan yang aman ditampilkan kepada pengguna."""


def get_chat_key(chat) -> str:
    user = getattr(chat, "User", "")
    server = getattr(chat, "Server", "")
    return f"{user}@{server}" if user and server else str(chat)


def catat_chat_aktif(chat) -> None:
    """Mencatat JID grup atau nomor yang mengakses bot."""
    key = get_chat_key(chat)
    with chats_lock:
        active_chats[key] = chat
        if key not in active_chat_ids:
            active_chat_ids.add(key)
            simpan_chat_aktif(active_chat_ids)


def broadcast_maintenance() -> None:
    """Mengirim info maintenance ke semua chat aktif tanpa mematikan proses bot."""
    with chats_lock:
        targets: dict[str, object] = dict(active_chats)
        for key in active_chat_ids:
            if key not in targets and "@" in key:
                user, server = key.split("@", 1)
                targets[key] = build_jid(user, server)

    if targets:
        logger.info("Menyiarkan mode maintenance ke %d chat/grup...", len(targets))
        for key, chat_jid in targets.items():
            try:
                client.send_message(chat_jid, MAINTENANCE_TEXT)
                logger.info("Info maintenance terkirim ke: %s", key)
                time.sleep(0.7)
            except Exception as err:
                logger.warning("Gagal kirim info maintenance ke %s: %s", key, err)


def kirim_pesan_maintenance_dan_keluar() -> None:
    """Mengirim info maintenance ke semua chat yang tercatat lalu mematikan bot."""
    global is_shutting_down
    if is_shutting_down:
        return
    is_shutting_down = True

    with chats_lock:
        targets: dict[str, object] = dict(active_chats)
        for key in active_chat_ids:
            if key not in targets and "@" in key:
                user, server = key.split("@", 1)
                targets[key] = build_jid(user, server)
        active_chats.clear()
        active_chat_ids.clear()
        simpan_chat_aktif(active_chat_ids)

    if targets:
        logger.info("Mengirim info maintenance ke %d chat/grup...", len(targets))
        for key, chat_jid in targets.items():
            try:
                client.send_message(chat_jid, MAINTENANCE_TEXT)
                logger.info("Info maintenance terkirim ke: %s", key)
                time.sleep(0.7)
            except Exception as err:
                logger.warning("Gagal kirim info maintenance ke %s: %s", key, err)
    else:
        logger.info("Tidak ada chat/grup yang mengakses bot pada sesi ini.")

    logger.info("Memutuskan koneksi WhatsApp dan mematikan SIGMA BOT...")
    try:
        client.disconnect()
    except Exception:
        pass
    os._exit(0)


def handle_shutdown_signal(signum, _frame) -> None:
    """Menangkap sinyal berhenti untuk mengirim pesan sebelum mati."""
    logger.info("Sinyal berhenti diterima (%s). Menjalankan prosedur maintenance...", signum)
    t = threading.Thread(target=kirim_pesan_maintenance_dan_keluar, daemon=False)
    t.start()
    t.join(timeout=15)


def run_command(
    command: list[str],
    timeout: int | None = None,
) -> subprocess.CompletedProcess[str]:
    """Menjalankan perintah dan mengembalikan hasilnya."""
    try:
        return subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as err:
        raise MediaProcessError("Proses melebihi batas waktu eksekusi.") from err


def _tanya_openrouter(prompt: str, sys_prompt: str) -> tuple[str | None, str]:
    """Menggunakan OpenRouter API dengan rotasi otomatis antar model :free."""
    or_key = os.environ.get("OPENROUTER_API_KEY", "").strip().strip('"').strip("'")
    if not or_key:
        return None, "OPENROUTER_API_KEY kosong/tidak terbaca di .env"

    free_models = [
        "openrouter/free",
        "meta-llama/llama-3.3-70b-instruct:free",
        "deepseek/deepseek-chat-v3-0324:free",
        "google/gemma-3-27b-it:free",
        "openrouter/free",
    ]

    last_or_err = ""
    for model_name in free_models:
        payload = json.dumps({
            "model": model_name,
            "messages": [
                {"role": "system", "content": sys_prompt},
                {"role": "user", "content": prompt},
            ],
            "temperature": 0.5,
        }).encode("utf-8")

        req = urllib.request.Request(
            "https://openrouter.ai/api/v1/chat/completions",
            data=payload,
            headers={
                "Authorization": f"Bearer {or_key}",
                "Content-Type": "application/json",
                "HTTP-Referer": "https://github.com/N0CT1C-S",
                "X-Title": "SIGMA BOT",
                "User-Agent": "Mozilla/5.0",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                data = json.loads(resp.read().decode("utf-8", errors="ignore"))
                text = data["choices"][0]["message"]["content"].strip()
                if text:
                    logger.info("Berhasil dijawab oleh OpenRouter (%s)", model_name)
                    return text, ""
        except urllib.error.HTTPError as http_err:
            body = http_err.read().decode("utf-8", errors="ignore")
            last_or_err = f"HTTP {http_err.code}: {body[:200]}"
            logger.warning("OpenRouter (%s) gagal: %s", model_name, last_or_err)
            if http_err.code == 401:
                break
        except Exception as err:
            last_or_err = str(err)
            logger.warning("OpenRouter (%s) error: %s", model_name, last_or_err)

    return None, last_or_err


def tanya_groq(prompt_text: str, sys_msg: str = SYSTEM_PROMPT) -> str:
    groq_key = os.getenv("GROQ_API_KEY", "").strip()
    if not groq_key:
        raise RuntimeError("GROQ_API_KEY kosong di .env")
    resp = requests.post(
        "https://api.groq.com/openai/v1/chat/completions",
        headers={
            "Authorization": f"Bearer {groq_key}",
            "Content-Type": "application/json",
        },
        json={
            "model": "openai/gpt-oss-20b",
            "messages": [
                {"role": "system", "content": sys_msg},
                {"role": "user", "content": prompt_text},
            ],
            "temperature": 0.7,
        },
        timeout=30,
    )
    if resp.status_code != 200:
        raise RuntimeError(f"Groq HTTP {resp.status_code}: {resp.text[:200]}")
    data = resp.json()
    return data["choices"][0]["message"]["content"].strip()


def tanya_ai(
    prompt: str,
    media_bytes: bytes | None = None,
    mime_type: str | None = None,
) -> str:
    """Memakai OpenRouter (:free) untuk teks + rotasi Gemini 3.5 untuk media/PDF & fallback."""
    preferred_models = [
        "gemini-3.5-flash-lite",
        "gemini-3.1-flash-lite",
    ]

    wib_now = datetime.now(ZoneInfo("Asia/Jakarta"))
    sekarang = wib_now.strftime("%A, %d %B %Y %H:%M WIB")
    sys_prompt_live = (
        f"{SYSTEM_PROMPT}\n\n"
        f"INFORMASI WAKTU REAL-TIME: Saat ini adalah {sekarang} (Tahun {wib_now.year}). "
        f"Gunakan informasi tahun dan tanggal ini sebagai patokan 'sekarang/hari ini'. "
        f"IDENTITAS MUTLAK: Nama kamu adalah SIGMA BOT (asisten AI WhatsApp buatan Muhammad Sabilillah Ramadhan). Kamu BUKAN Muhammad Sabilillah Ramadhan, melainkan bot asistennya. PROFIL OWNER: Muhammad Sabilillah Ramadhan (panggilan: Sabil), lahir tahun 2010, saat ini pelajar SMK jurusan Teknik Komputer dan Jaringan (TKJ) di SMK As-Salafiyah Plumbon, Cirebon. ATURAN KETAT: Jangan pernah mengarang tahun lahir, status kuliah, atau biodata palsu di luar data ini."
    )

    or_err = ""
    if media_bytes is None:
        try:
            return tanya_groq(prompt, sys_prompt_live)
        except Exception as e_groq:
            logger.warning("Groq fallback ke OpenRouter: %s", e_groq)
        hasil_or, or_err = _tanya_openrouter(prompt, sys_prompt_live)
        if hasil_or:
            return hasil_or

    contents: list | str
    if media_bytes and mime_type:
        contents = [
            types.Part.from_bytes(data=media_bytes, mime_type=mime_type),
            prompt,
        ]
    else:
        contents = prompt

    last_error = ""

    for key_idx, active_client in enumerate(ai_clients, start=1):
        for model_name in preferred_models:
            try:
                logger.info("Mencoba Gemini Key #%d | Model: %s", key_idx, model_name)
                response = active_client.models.generate_content(
                    model=model_name,
                    contents=contents,
                    config=types.GenerateContentConfig(
                        system_instruction=sys_prompt_live,
                        temperature=0.5,
                    ),
                )
                if response.text:
                    return response.text.strip()

                return "AI tidak memberikan jawaban."

            except Exception as error:
                last_error = str(error)
                logger.warning("Gemini Key #%d (%s) gagal: %s", key_idx, model_name, error)

                if any(
                    code in last_error.lower()
                    for code in ("400", "api_key_invalid", "api key not valid")
                ):
                    break

                if not any(
                    code in last_error.lower()
                    for code in ("404", "429", "503", "timeout", "not found", "quota")
                ):
                    return f"Gagal terhubung ke AI API: {last_error}"

    if or_err:
        return f"OpenRouter gagal ({or_err}) & Gemini fallback penuh ({last_error})"
    return f"Semua kuota API sedang penuh: {last_error}"


def download_video_sosmed(url: str) -> bytes:
    """Mengunduh video TikTok/IG/Shorts dan mengonversinya hingga batas maksimal WA (63 MB)."""
    max_wa_bytes = 63 * 1024 * 1024

    with tempfile.TemporaryDirectory() as tmp_dir:
        raw_template = os.path.join(tmp_dir, "raw.%(ext)s")
        final_mp4 = os.path.join(tmp_dir, "final.mp4")
        compact_mp4 = os.path.join(tmp_dir, "compact.mp4")

        clean_url = url.split("?")[0] if "tiktok.com" in url.lower() else url
        result = run_command(
            [
                sys.executable,
                "-m",
                "yt_dlp",
                "--js-runtimes",
                "node",
                *(["--cookies", "/root/sigma-bot/cookies.txt"] if os.path.exists("/root/sigma-bot/cookies.txt") else []),
                "--no-playlist",
                "--max-filesize",
                "200M",
                "-f",
                "bv*+ba/b",
                "--merge-output-format",
                "mp4",
                "-o",
                raw_template,
                clean_url,
            ]
        )

        if not list(Path(tmp_dir).glob("raw.*")) and "tiktok.com" in url.lower():
            try:
                import json, urllib.parse, urllib.request
                api_url = "https://www.tikwm.com/api/?url=" + urllib.parse.quote(clean_url, safe="")
                req = urllib.request.Request(api_url, headers={"User-Agent": "Mozilla/5.0"})
                with urllib.request.urlopen(req, timeout=20) as resp:
                    payload = json.loads(resp.read().decode("utf-8"))
                play_url = (payload.get("data") or {}).get("play")
                if play_url:
                    if play_url.startswith("/"):
                        play_url = "https://www.tikwm.com" + play_url
                    dl_req = urllib.request.Request(play_url, headers={"User-Agent": "Mozilla/5.0"})
                    with urllib.request.urlopen(dl_req, timeout=30) as vresp:
                        Path(os.path.join(tmp_dir, "raw.mp4")).write_bytes(vresp.read())
            except Exception:
                pass

        files = list(Path(tmp_dir).glob("raw.*"))
        if result.returncode != 0 or not files:
            err_msg = (result.stderr or result.stdout or "").strip()
            if "File is larger than max-filesize" in err_msg:
                raise MediaProcessError("Ukuran video mentah melebihi batas 200 MB.")
            raise MediaProcessError(
                "Gagal mengunduh video. Pastikan link valid dan bersifat publik."
            )

        raw_file = str(files[0])

        conv = run_command(
            [
                "ffmpeg",
                "-y",
                "-i",
                raw_file,
                "-map",
                "0:v:0",
                "-map",
                "0:a?",
                "-vf",
                "scale='min(720,iw)':-2",
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-crf",
                "25",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                "-movflags",
                "+faststart",
                final_mp4,
            ]
        )

        if conv.returncode != 0 or not os.path.exists(final_mp4):
            raise MediaProcessError(
                "Link ini tidak memiliki track video (kemungkinan postingan slide foto/audio saja)."
            )

        data = Path(final_mp4).read_bytes()
        if len(data) <= max_wa_bytes:
            return data

        conv_compact = run_command(
            [
                "ffmpeg",
                "-y",
                "-i",
                raw_file,
                "-map",
                "0:v:0",
                "-map",
                "0:a?",
                "-vf",
                "scale='min(480,iw)':-2",
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-crf",
                "30",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-b:a",
                "96k",
                "-movflags",
                "+faststart",
                compact_mp4,
            ]
        )

        if conv_compact.returncode == 0 and os.path.exists(compact_mp4):
            compact_data = Path(compact_mp4).read_bytes()
            if len(compact_data) <= max_wa_bytes:
                return compact_data

        raise MediaProcessError(
            "Durasi/ukuran video terlalu besar untuk batas maksimal WhatsApp (63 MB)."
        )


import urllib.parse

def resolve_spotify_query(track_url: str) -> str:
    clean_url = track_url.split("?")[0].strip()
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9,id;q=0.8",
    }

    # 1. Coba endpoint oEmbed Spotify (lebih stabil dan mengembalikan judul + artis)
    try:
        oembed_url = "https://open.spotify.com/oembed?url=" + urllib.parse.quote(clean_url, safe="")
        req = urllib.request.Request(oembed_url, headers=headers)
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
            title = (data.get("title") or "").strip()
            if title and title.lower() != "spotify":
                return f"{title} audio"
    except Exception:
        pass

    # 2. Fallback ambil meta og:title atau <title> halaman track
    try:
        req = urllib.request.Request(clean_url, headers=headers)
        with urllib.request.urlopen(req, timeout=10) as resp:
            page = resp.read().decode("utf-8", errors="ignore")

        og_match = re.search(
            r'<meta[^>]+property=["\x27]og:title["\x27][^>]+content=["\x27](.*?)["\x27]',
            page,
            re.IGNORECASE | re.DOTALL,
        )
        raw_title = html.unescape(og_match.group(1)).strip() if og_match else ""

        if not raw_title:
            title_match = re.search(r"<title>(.*?)</title>", page, re.IGNORECASE | re.DOTALL)
            if title_match:
                raw_title = html.unescape(title_match.group(1)).strip()

        clean_title = re.sub(r"\s*[\-|]\s*Spotify.*$", "", raw_title, flags=re.IGNORECASE)
        clean_title = re.sub(
            r"\s*-\s*song(?:\s+and\s+lyrics)?\s+by\s+",
            " - ",
            clean_title,
            flags=re.IGNORECASE,
        ).strip()

        if clean_title and clean_title.lower() != "spotify":
            return f"{clean_title} audio"
    except Exception:
        pass

    raise MediaProcessError("Gagal membaca judul lagu dari link Spotify tersebut.")
def download_audio_youtube(query_or_url: str) -> bytes:
    """Mencari judul lagu atau mengunduh audio dari link YouTube / Spotify menjadi MP3."""
    if "open.spotify.com/track/" in query_or_url:
        query_or_url = query_or_url.split("?")[0]
        judul_lagu = resolve_spotify_query(query_or_url)
        target = f"ytsearch1:{judul_lagu}"
    elif query_or_url.startswith(("http://", "https://")):
        target = query_or_url
    else:
        target = f"ytsearch1:{query_or_url}"

    with tempfile.TemporaryDirectory() as tmp_dir:
        output_template = os.path.join(tmp_dir, "lagu.%(ext)s")

        result = run_command(
            [
                sys.executable,
                "-m",
                "yt_dlp",
                "--extractor-args",
                "youtube:player_client=android,web_safari,mweb",
                "--no-playlist",
                "--max-filesize",
                "60M",
                "-x",
                "--audio-format",
                "mp3",
                "--audio-quality",
                "2",
                "-o",
                output_template,
                target,
            ]
        )

        mp3_files = list(Path(tmp_dir).glob("lagu*.mp3"))
        if result.returncode != 0 or not mp3_files:
            raise MediaProcessError(
                "Gagal mengunduh lagu. Coba kata kunci atau link lain."
            )

        mp3_file = mp3_files[0]
        if mp3_file.stat().st_size > 60 * 1024 * 1024:
            raise MediaProcessError("Ukuran file audio melebihi batas 60 MB.")

        return mp3_file.read_bytes()


def validasi_ukuran_20mb(data: bytes, label: str = "File") -> None:
    """Memastikan ukuran file tidak melebihi batas maksimal 20 MB."""
    if not data:
        raise MediaProcessError(f"{label} kosong atau gagal diunduh.")
    if len(data) > MAX_DOC_BYTES:
        raise MediaProcessError(f"Ukuran {label.lower()} melebihi batas maksimal 20 MB.")


def _bersihkan_judul_dokumen(nama_file: str) -> str:
    """Mengambil judul dokumen dari nama file asli."""
    judul = Path(nama_file).stem.strip()
    judul = re.sub(r"[_-]+", " ", judul)
    judul = re.sub(r"\s+", " ", judul).strip()
    return judul or "Dokumen"


def _libreoffice_convert_bytes(
    raw_bytes: bytes,
    input_ext: str,
    target_ext: str,
    timeout: int = 90,
) -> bytes:
    """Mengonversi dokumen menggunakan LibreOffice headless."""
    clean_in = input_ext if input_ext.startswith(".") else f".{input_ext}"
    clean_out = target_ext.lstrip(".").lower()

    with tempfile.TemporaryDirectory() as tmp_dir:
        in_path = Path(tmp_dir) / f"input{clean_in}"
        in_path.write_bytes(raw_bytes)

        result = run_command(
            [
                "libreoffice",
                "--headless",
                "--convert-to",
                clean_out,
                "--outdir",
                tmp_dir,
                str(in_path),
            ],
            timeout=timeout,
        )

        out_path = Path(tmp_dir) / f"input.{clean_out}"
        if not out_path.exists():
            matches = list(Path(tmp_dir).glob(f"*.{clean_out}"))
            if matches:
                out_path = matches[0]

        if result.returncode != 0 or not out_path.exists():
            raise MediaProcessError(
                f"Gagal mengonversi file ke format .{clean_out}."
            )

        out_bytes = out_path.read_bytes()
        validasi_ukuran_20mb(out_bytes, f"Hasil .{clean_out}")
        return out_bytes


def pdf_ke_docx_bytes(pdf_bytes: bytes, nama_asli: str = "dokumen.pdf") -> bytes:
    """Mengonversi file PDF (maks. 20 MB) ke Word (.docx) dengan judul sesuai nama file."""
    validasi_ukuran_20mb(pdf_bytes, "File PDF")
    judul_dokumen = _bersihkan_judul_dokumen(nama_asli)

    with tempfile.TemporaryDirectory() as tmp_dir:
        in_pdf = Path(tmp_dir) / "input.pdf"
        out_docx = Path(tmp_dir) / "hasil.docx"
        in_pdf.write_bytes(pdf_bytes)

        cv = Converter(str(in_pdf))
        try:
            cv.convert(str(out_docx))
        finally:
            cv.close()

        if not out_docx.exists():
            raise MediaProcessError("Gagal mengonversi PDF ke Word (.docx).")

        doc = Document(str(out_docx))
        doc.core_properties.title = judul_dokumen
        if doc.paragraphs:
            par_judul = doc.paragraphs[0].insert_paragraph_before()
        else:
            par_judul = doc.add_paragraph()

        run_judul = par_judul.add_run(judul_dokumen)
        run_judul.bold = True
        run_judul.font.size = Pt(16)
        doc.add_paragraph()

        buf = io.BytesIO()
        doc.save(buf)
        docx_bytes = buf.getvalue()
        validasi_ukuran_20mb(docx_bytes, "Hasil .docx")
        return docx_bytes


def pdf_ke_xlsx_bytes(pdf_bytes: bytes, nama_asli: str = "dokumen.pdf") -> bytes:
    """Mengekstrak isi teks/halaman PDF (maks. 20 MB) ke file Excel (.xlsx) dengan judul sesuai nama file."""
    validasi_ukuran_20mb(pdf_bytes, "File PDF")
    judul_dokumen = _bersihkan_judul_dokumen(nama_asli)
    reader = PdfReader(io.BytesIO(pdf_bytes))
    wb = Workbook()
    wb.properties.title = judul_dokumen
    ws = wb.active
    ws.title = "Isi PDF"
    ws.append([judul_dokumen])
    ws.append(["Halaman", "Baris / Konten"])

    ada_teks = False
    for idx, page in enumerate(reader.pages, start=1):
        teks = (page.extract_text() or "").strip()
        if not teks:
            ws.append([idx, "[Halaman tanpa teks / berupa gambar]"])
            continue
        ada_teks = True
        for baris in teks.splitlines():
            bersih = baris.strip()
            if bersih:
                ws.append([idx, bersih])

    if not ada_teks:
        ws.append([0, "Catatan: PDF tidak memiliki lapisan teks yang bisa diekstrak."])

    buf = io.BytesIO()
    wb.save(buf)
    xlsx_bytes = buf.getvalue()
    validasi_ukuran_20mb(xlsx_bytes, "Hasil .xlsx")
    return xlsx_bytes


def pdf_ke_zip_bytes(pdf_bytes: bytes, nama_asli: str = "dokumen.pdf") -> tuple[bytes, str]:
    """Mengompres/membungkus file PDF (maks. 20 MB) menjadi arsip .zip dengan nama file asli."""
    validasi_ukuran_20mb(pdf_bytes, "File PDF")
    stem = Path(nama_asli).stem.strip() or "dokumen"
    zip_name = f"{stem}_kompres.zip"
    pdf_name = f"{stem}.pdf"

    buf = io.BytesIO()
    with zipfile.ZipFile(
        buf,
        mode="w",
        compression=zipfile.ZIP_DEFLATED,
        compresslevel=9,
    ) as zf:
        zf.writestr(pdf_name, pdf_bytes)

    zip_bytes = buf.getvalue()
    validasi_ukuran_20mb(zip_bytes, "Hasil .zip")
    return zip_bytes, zip_name


def dokumen_ke_pdf_bytes(doc_bytes: bytes, ext: str = ".docx") -> bytes:
    """Mengonversi dokumen (Word/Excel/dokumen lain, maks. 20 MB) ke PDF."""
    validasi_ukuran_20mb(doc_bytes, "Dokumen")
    clean_ext = ext.lower() if ext.startswith(".") else f".{ext.lower()}"
    if clean_ext == ".pdf":
        return doc_bytes
    return _libreoffice_convert_bytes(doc_bytes, clean_ext, "pdf", timeout=90)


def konversi_dokumen_ke_target(
    raw_bytes: bytes,
    source_ext: str,
    target_format: str,
    nama_asli: str = "dokumen",
) -> bytes:
    """Mengonversi dokumen antarformat (.pdf, .docx, .xlsx) dengan batas 20 MB."""
    validasi_ukuran_20mb(raw_bytes, "Dokumen")
    src = source_ext.lower() if source_ext.startswith(".") else f".{source_ext.lower()}"
    tgt = target_format.lower().lstrip(".")

    if tgt in ("word", "doc"):
        tgt = "docx"
    elif tgt in ("excel", "xls"):
        tgt = "xlsx"

    if tgt == "pdf":
        return dokumen_ke_pdf_bytes(raw_bytes, src)

    if tgt == "docx":
        if src == ".pdf":
            return pdf_ke_docx_bytes(raw_bytes, nama_asli)
        if src == ".docx":
            return raw_bytes
        if src == ".xlsx":
            pdf_temp = _libreoffice_convert_bytes(raw_bytes, ".xlsx", "pdf", timeout=90)
            return pdf_ke_docx_bytes(pdf_temp, nama_asli)
        return _libreoffice_convert_bytes(raw_bytes, src, "docx", timeout=90)

    if tgt == "xlsx":
        if src == ".pdf":
            return pdf_ke_xlsx_bytes(raw_bytes, nama_asli)
        if src == ".xlsx":
            return raw_bytes
        if src == ".docx":
            pdf_temp = _libreoffice_convert_bytes(raw_bytes, ".docx", "pdf", timeout=90)
            return pdf_ke_xlsx_bytes(pdf_temp, nama_asli)
        return _libreoffice_convert_bytes(raw_bytes, src, "xlsx", timeout=90)

    raise MediaProcessError(
        "Format tujuan tidak didukung. Gunakan: pdf, docx/word, atau xlsx/excel."
    )


def _gabung_teks_xlsx_dari_zip(
    items: list[tuple[str, bytes]],
    nama_asli: str = "arsip.zip",
) -> bytes:
    """Menggabungkan isi file di dalam ZIP ke workbook Excel (.xlsx)."""
    judul_dokumen = _bersihkan_judul_dokumen(nama_asli)
    wb = Workbook()
    wb.properties.title = judul_dokumen
    default_sheet = wb.active
    sheet_index = 0

    for rel_name, content in items:
        lower_name = rel_name.lower()
        ext = Path(lower_name).suffix

        if ext == ".xlsx":
            try:
                src_wb = load_workbook(io.BytesIO(content), data_only=True)
                for s_name in src_wb.sheetnames:
                    sheet_index += 1
                    title = f"{sheet_index}_{s_name}"[:31]
                    ws = wb.create_sheet(title=title)
                    for row in src_wb[s_name].iter_rows(values_only=True):
                        if any(cell is not None for cell in row):
                            ws.append(["" if cell is None else cell for cell in row])
                continue
            except Exception:
                pass

        sheet_index += 1
        ws = wb.create_sheet(title=f"Item_{sheet_index}"[:31])
        ws.append(["Sumber File", "Baris / Konten"])

        if ext == ".pdf":
            reader = PdfReader(io.BytesIO(content))
            for idx, page in enumerate(reader.pages, start=1):
                teks = (page.extract_text() or "").strip()
                for baris in teks.splitlines():
                    if baris.strip():
                        ws.append([f"{rel_name} (Hal {idx})", baris.strip()])
        else:
            teks_decode = content.decode("utf-8", errors="ignore")
            for baris in teks_decode.splitlines():
                if baris.strip():
                    ws.append([rel_name, baris.strip()[:32000]])

    if sheet_index == 0:
        default_sheet.title = "Isi ZIP"
        default_sheet.append(["Info", "Tidak ada file yang bisa diekstrak dari ZIP."])
    elif "Sheet" in wb.sheetnames and len(wb.sheetnames) > 1:
        wb.remove(default_sheet)

    buf = io.BytesIO()
    wb.save(buf)
    xlsx_bytes = buf.getvalue()
    validasi_ukuran_20mb(xlsx_bytes, "Hasil .xlsx")
    return xlsx_bytes


def konversi_zip_ke_target(
    zip_bytes: bytes,
    target_format: str = "pdf",
    nama_asli: str = "arsip.zip",
) -> bytes:
    """Mengekstrak isi ZIP (maks. 20 MB) lalu mengonversinya ke Excel (.xlsx), Word (.docx), atau PDF."""
    validasi_ukuran_20mb(zip_bytes, "File ZIP")
    tgt = target_format.lower().lstrip(".")
    if tgt in ("word", "doc"):
        tgt = "docx"
    elif tgt in ("excel", "xls"):
        tgt = "xlsx"

    if tgt not in ("xlsx", "docx", "pdf"):
        raise MediaProcessError(
            "Target konversi ZIP tidak valid. Pilih: excel/xlsx, word/docx, atau pdf."
        )

    extracted_items: list[tuple[str, bytes]] = []
    total_unpacked = 0

    try:
        with zipfile.ZipFile(io.BytesIO(zip_bytes), mode="r") as zf:
            for info in zf.infolist():
                if info.is_dir():
                    continue
                total_unpacked += info.file_size
                if total_unpacked > 60 * 1024 * 1024:
                    raise MediaProcessError(
                        "Ukuran isi ZIP setelah diekstrak terlalu besar (maks. 60 MB)."
                    )
                extracted_items.append((info.filename, zf.read(info.filename)))
    except zipfile.BadZipFile as err:
        raise MediaProcessError("File .zip rusak atau tidak valid.") from err

    if not extracted_items:
        raise MediaProcessError("File .zip kosong.")

    if tgt == "xlsx":
        return _gabung_teks_xlsx_dari_zip(extracted_items, nama_asli=nama_asli)

    for fname, fbytes in extracted_items:
        ext = Path(fname.lower()).suffix
        item_title = Path(fname).stem.strip() or _bersihkan_judul_dokumen(nama_asli)
        if ext in (".pdf", ".docx", ".xlsx", ".doc", ".xls", ".odt", ".ods", ".txt", ".csv"):
            if tgt == "docx":
                if ext == ".docx":
                    validasi_ukuran_20mb(fbytes, "Hasil .docx")
                    return fbytes
                if ext == ".pdf":
                    return pdf_ke_docx_bytes(fbytes, item_title)
                if ext == ".xlsx":
                    pdf_tmp = _libreoffice_convert_bytes(fbytes, ".xlsx", "pdf", timeout=90)
                    return pdf_ke_docx_bytes(pdf_tmp, item_title)
            elif tgt == "pdf":
                if ext == ".pdf":
                    validasi_ukuran_20mb(fbytes, "Hasil .pdf")
                    return fbytes
                return dokumen_ke_pdf_bytes(fbytes, ext or ".txt")

    raise MediaProcessError(
        f"Tidak ada file di dalam ZIP yang cocok dikonversi ke .{tgt}."
    )


def kirim_dokumen_bytes(
    c: NewClient,
    chat,
    doc_bytes: bytes,
    file_name: str,
    event: MessageEv,
    caption: str = "",
) -> None:
    """Mengirim bytes dokumen/ZIP ke chat WhatsApp menggunakan file sementara."""
    validasi_ukuran_20mb(doc_bytes, f"File {file_name}")
    suffix = Path(file_name).suffix or ".bin"
    doc_tmp = None

    try:
        with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as f:
            f.write(doc_bytes)
            doc_tmp = f.name

        try:
            c.send_document(
                chat,
                doc_tmp,
                file_name=file_name,
                caption=caption,
                quoted=event,
            )
        except TypeError:
            c.send_document(chat, doc_tmp, quoted=event)
    finally:
        if doc_tmp and os.path.exists(doc_tmp):
            try:
                os.remove(doc_tmp)
            except OSError:
                pass


def gambar_ke_webp(raw_bytes: bytes) -> bytes:
    try:
        image = Image.open(io.BytesIO(raw_bytes)).convert("RGBA")
        scale = 512 / max(image.width, image.height)
        new_size = (max(1, int(round(image.width * scale))), max(1, int(round(image.height * scale))))
        image = image.resize(new_size, Image.Resampling.LANCZOS)

        canvas = Image.new("RGBA", (512, 512), (0, 0, 0, 0))
        position = ((512 - image.width) // 2, (512 - image.height) // 2)
        canvas.paste(image, position, image)

        output = io.BytesIO()
        canvas.save(output, format="WEBP", quality=90)
        return output.getvalue()

    except Exception as error:
        raise MediaProcessError(f"Gagal memproses gambar: {error}") from error


def stiker_ke_jpg(raw_bytes: bytes) -> bytes:
    """Mengubah stiker WebP menjadi gambar JPG dengan latar putih."""
    try:
        image = Image.open(io.BytesIO(raw_bytes)).convert("RGBA")
        background = Image.new("RGB", image.size, (255, 255, 255))
        background.paste(image, mask=image.split()[3])

        output = io.BytesIO()
        background.save(output, format="JPEG", quality=95)
        return output.getvalue()
    except Exception as error:
        raise MediaProcessError(f"Gagal mengubah stiker ke JPG: {error}") from error


def upload_media_ke_url(raw_bytes: bytes, ext: str = ".jpg") -> str:
    """Mengunggah gambar atau video MP4 ke hosting publik untuk dijadikan link QR Code."""
    if len(raw_bytes) > 50 * 1024 * 1024:
        raise MediaProcessError("Ukuran media maksimal 50 MB untuk dijadikan QR Code.")

    clean_ext = ext if ext.startswith(".") else f".{ext}"
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(suffix=clean_ext, delete=False) as f:
            f.write(raw_bytes)
            tmp_path = f.name

        res_uguu = run_command(
            ["curl", "-sS", "--max-time", "45", "-F", f"files[]=@{tmp_path}", "https://uguu.se/upload?output=text"]
        )
        url_uguu = (res_uguu.stdout or "").strip()
        if res_uguu.returncode == 0 and url_uguu.startswith("http"):
            return url_uguu

        res_tmp = run_command(
            ["curl", "-sS", "--max-time", "45", "-F", f"file=@{tmp_path}", "https://tmpfiles.org/api/v1/upload"]
        )
        if res_tmp.returncode == 0 and res_tmp.stdout:
            data = json.loads(res_tmp.stdout)
            raw_url = data.get("data", {}).get("url", "")
            if raw_url.startswith("http"):
                return raw_url.replace("tmpfiles.org/", "tmpfiles.org/dl/", 1)

        raise MediaProcessError("Semua server hosting sedang tidak merespons.")
    except MediaProcessError:
        raise
    except Exception as err:
        raise MediaProcessError(f"Gagal mengunggah media ke link QR: {err}") from err
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass


def buat_qr_png(teks: str, logo_bytes: bytes | None = None) -> bytes:
    """Mengubah teks, link, atau format Wi-Fi menjadi gambar QR Code PNG (opsional logo tengah)."""
    if teks.lower().startswith("wifi "):
        bagian = teks[5:].strip()
        if "|" in bagian:
            ssid, password = [x.strip() for x in bagian.split("|", 1)]
            isi_qr = f"WIFI:T:WPA;S:{ssid};P:{password};;"
        else:
            isi_qr = f"WIFI:T:nopass;S:{bagian};;"
    else:
        isi_qr = teks

    err_corr = (
        qrcode.constants.ERROR_CORRECT_H
        if logo_bytes
        else qrcode.constants.ERROR_CORRECT_M
    )
    qr = qrcode.QRCode(
        version=None,
        error_correction=err_corr,
        box_size=12,
        border=4,
    )
    qr.add_data(isi_qr)
    qr.make(fit=True)

    img = qr.make_image(fill_color="black", back_color="white").convert("RGBA")

    if logo_bytes:
        try:
            logo = Image.open(io.BytesIO(logo_bytes)).convert("RGBA")
            qr_w, qr_h = img.size
            logo_size = int(qr_w * 0.22)
            logo = ImageOps.fit(logo, (logo_size, logo_size), Image.Resampling.LANCZOS)

            pad = 8
            bg_logo = Image.new("RGBA", (logo_size + pad * 2, logo_size + pad * 2), (255, 255, 255, 255))
            pos_bg = ((qr_w - bg_logo.width) // 2, (qr_h - bg_logo.height) // 2)
            pos_logo = ((qr_w - logo_size) // 2, (qr_h - logo_size) // 2)

            img.paste(bg_logo, pos_bg)
            img.paste(logo, pos_logo, logo)
        except Exception:
            pass

    output = io.BytesIO()
    img.convert("RGB").save(output, format="PNG")
    return output.getvalue()


def baca_qr_gambar(raw_bytes: bytes) -> str:
    """Membaca isi teks/link dari gambar QR Code menggunakan zbarimg."""
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".jpg", delete=False) as f:
            f.write(raw_bytes)
            tmp_path = f.name

        result = run_command(["zbarimg", "--raw", "-q", tmp_path])
        hasil = (result.stdout or "").strip()

        if result.returncode != 0 or not hasil:
            raise MediaProcessError(
                "QR Code tidak terbaca atau tidak ditemukan pada gambar tersebut."
            )

        return hasil
    except FileNotFoundError as err:
        raise MediaProcessError(
            "Paket `zbar-tools` belum terpasang di sistem."
        ) from err
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass


def load_font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    """Mencari font sistem di Linux/Ubuntu dengan fallback aman."""
    kandidat = (
        [
            "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
        ]
        if bold
        else [
            "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
        ]
    )
    for path in kandidat:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                pass
    return ImageFont.load_default()


def buat_kartu_welcome(
    nama_grup: str,
    jumlah_member: int,
    judul_atas: str = "1 member baru",
    avatar_bytes: bytes | None = None,
    label_atas: str = "WELCOME",
) -> bytes:
    """Membuat gambar Welcome / Goodbye Card 1000x460px."""
    width, height = 1000, 460
    bg_name = "goodbye_bg.jpg" if label_atas == "GOODBYE" else "welcome_bg.jpg"
    bg_custom = Path(__file__).with_name(bg_name)
    if not bg_custom.exists():
        bg_custom = Path(__file__).with_name("welcome_bg.jpg")

    if bg_custom.exists():
        bg = Image.open(bg_custom).convert("RGB").resize((width, height), Image.Resampling.LANCZOS)
        bg = bg.filter(ImageFilter.GaussianBlur(radius=3))
    else:
        bg = Image.new("RGB", (width, height))
        draw_bg = ImageDraw.Draw(bg)
        for x in range(width):
            if label_atas == "GOODBYE":
                r = int(195 - (30 * x / width))
                g = int(155 + (25 * x / width))
                b = int(175 + (35 * x / width))
            else:
                r = int(165 + (60 * x / width))
                g = int(185 + (45 * x / width))
                b = int(215 - (35 * x / width))
            draw_bg.line([(x, 0), (x, height)], fill=(r, g, b))

    overlay = Image.new("RGBA", (width, height), (15, 20, 30, 65))
    canvas = Image.alpha_composite(bg.convert("RGBA"), overlay)
    draw = ImageDraw.Draw(canvas)

    card_box = (36, 32, 540, height - 32)
    draw.rounded_rectangle(card_box, radius=28, fill=(22, 24, 32, 205))

    font_tag = load_font(22, bold=True)
    font_title = load_font(32, bold=True)
    font_group = load_font(28, bold=False)
    font_badge = load_font(22, bold=True)

    tag_color = (235, 145, 155, 255) if label_atas == "GOODBYE" else (160, 175, 200, 255)
    draw.text((72, 74), label_atas, font=font_tag, fill=tag_color)

    judul_potong = judul_atas if len(judul_atas) <= 28 else f"{judul_atas[:27]}..."
    draw.text((72, 122), judul_potong, font=font_title, fill=(255, 255, 255, 255))

    grup_potong = nama_grup if len(nama_grup) <= 26 else f"{nama_grup[:25]}..."
    draw.text((72, 205), grup_potong, font=font_group, fill=(220, 225, 235, 255))

    badge_box = (72, 332, 265, 384)
    draw.rounded_rectangle(badge_box, radius=24, fill=(45, 50, 65, 230), outline=(110, 120, 145, 180), width=2)
    draw.text((94, 344), f"{jumlah_member} members", font=font_badge, fill=(240, 244, 255, 255))

    avatar_size = 270
    avatar_pos = (645, (height - avatar_size) // 2)

    mask = Image.new("L", (avatar_size, avatar_size), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, avatar_size, avatar_size), fill=255)

    if avatar_bytes:
        try:
            av_img = Image.open(io.BytesIO(avatar_bytes)).convert("RGBA")
            av_img = ImageOps.fit(av_img, (avatar_size, avatar_size), Image.Resampling.LANCZOS)
        except Exception:
            av_img = None
    else:
        av_img = None

    if av_img is None:
        av_img = Image.new("RGBA", (avatar_size, avatar_size), (149, 165, 172, 255))
        d_av = ImageDraw.Draw(av_img)
        d_av.ellipse((92, 52, 178, 138), fill=(215, 223, 226, 255))
        d_av.ellipse((45, 155, 225, 310), fill=(215, 223, 226, 255))

    ring_pad = 6
    ring_box = (
        avatar_pos[0] - ring_pad,
        avatar_pos[1] - ring_pad,
        avatar_pos[0] + avatar_size + ring_pad,
        avatar_pos[1] + avatar_size + ring_pad,
    )
    draw.ellipse(ring_box, fill=(255, 255, 255, 140))
    canvas.paste(av_img, avatar_pos, mask)

    output = io.BytesIO()
    canvas.convert("RGB").save(output, format="JPEG", quality=92)
    return output.getvalue()


def render_animated_webp(
    video_path: str,
    output_path: str,
    max_duration: int = 6,
) -> bytes:
    result = run_command(
        [
            "ffmpeg",
            "-y",
            "-i",
            video_path,
            "-t",
            str(max_duration),
            "-map",
            "0:v:0",
            "-an",
            "-vcodec",
            "libwebp",
            "-vf",
            (
                "fps=12,scale=320:320:force_original_aspect_ratio=decrease,"
                "pad=320:320:(ow-iw)/2:(oh-ih)/2:color=0x00000000"
            ),
            "-lossless",
            "0",
            "-compression_level",
            "6",
            "-q:v",
            "40",
            "-loop",
            "0",
            "-preset",
            "default",
            output_path,
        ]
    )

    if result.returncode != 0 or not os.path.exists(output_path):
        logger.error("FFmpeg WebP error: %s", result.stderr)
        raise MediaProcessError("FFmpeg gagal mengubah video menjadi stiker.")

    data = Path(output_path).read_bytes()

    if len(data) > 499 * 1024:
        raise MediaProcessError(
            "Ukuran stiker melebihi batas maksimal WhatsApp (500 KB). Gunakan video lebih pendek."
        )

    return data


def video_ke_webp_animasi(raw_bytes: bytes) -> bytes:
    temporary_files: list[str] = []

    try:
        if raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WEBP":
            im = Image.open(io.BytesIO(raw_bytes))
            frames = []
            durations = []
            try:
                for i in range(getattr(im, "n_frames", 1)):
                    im.seek(i)
                    frame = im.convert("RGBA")
                    frame.thumbnail((320, 320), Image.Resampling.LANCZOS)
                    canvas = Image.new("RGBA", (320, 320), (0, 0, 0, 0))
                    pos = ((320 - frame.width) // 2, (320 - frame.height) // 2)
                    canvas.paste(frame, pos, frame)
                    frames.append(canvas)
                    durations.append(im.info.get("duration", 80))
            except EOFError:
                pass

            out_buf = io.BytesIO()
            if len(frames) > 1:
                frames[0].save(
                    out_buf,
                    format="WEBP",
                    save_all=True,
                    append_images=frames[1:],
                    duration=durations,
                    loop=0,
                    quality=60,
                )
            else:
                frames[0].save(out_buf, format="WEBP", quality=80)
            return out_buf.getvalue()

        with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False) as file:
            file.write(raw_bytes)
            input_path = file.name

        output_path = f"{input_path}.webp"
        temporary_files.extend([input_path, output_path])
        return render_animated_webp(input_path, output_path, 6)

    finally:
        for path in temporary_files:
            try:
                os.remove(path)
            except OSError:
                pass


def video_ke_gif_wa(raw_bytes: bytes) -> bytes:
    temporary_files: list[str] = []

    try:
        with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False) as file:
            file.write(raw_bytes)
            input_path = file.name

        output_path = f"{input_path}_gif.mp4"
        temporary_files.extend([input_path, output_path])

        result = run_command(
            [
                "ffmpeg",
                "-y",
                "-i",
                input_path,
                "-t",
                "8",
                "-an",
                "-vf",
                (
                    "fps=15,scale=480:480:force_original_aspect_ratio=decrease,"
                    "pad=480:480:(ow-iw)/2:(oh-ih)/2:color=black"
                ),
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-movflags",
                "+faststart",
                output_path,
            ]
        )

        if result.returncode != 0:
            raise MediaProcessError(f"FFmpeg GIF gagal: {result.stderr}")

        return Path(output_path).read_bytes()

    finally:
        for path in temporary_files:
            try:
                os.remove(path)
            except OSError:
                pass


def video_ke_mp3(raw_bytes: bytes) -> bytes:
    """Mengekstrak seluruh audio dari video ke format MP3 kualitas tinggi."""
    temporary_files: list[str] = []

    try:
        with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False) as file:
            file.write(raw_bytes)
            input_path = file.name

        output_path = f"{input_path}.mp3"
        temporary_files.extend([input_path, output_path])

        result = run_command(
            [
                "ffmpeg",
                "-y",
                "-i",
                input_path,
                "-vn",
                "-acodec",
                "libmp3lame",
                "-q:a",
                "2",
                output_path,
            ]
        )

        if result.returncode != 0 or not os.path.exists(output_path):
            raise MediaProcessError("Video ini tidak memiliki audio atau gagal diekstrak.")

        return Path(output_path).read_bytes()

    finally:
        for path in temporary_files:
            try:
                os.remove(path)
            except OSError:
                pass

def info_media_ffprobe(raw_bytes: bytes, suffix: str = ".media") -> dict:
    """Membaca durasi dan jenis stream media menggunakan ffprobe."""
    temp_path = None
    try:
        with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as file:
            file.write(raw_bytes)
            temp_path = file.name

        result = run_command([
            "ffprobe", "-v", "error", "-show_entries",
            "format=duration:stream=codec_type", "-of", "json", temp_path,
        ])
        if result.returncode != 0:
            raise MediaProcessError(
                "Format media tidak didukung atau file rusak. Gunakan MP4 untuk video "
                "atau MP3/OGG/M4A/WAV untuk audio."
            )

        data = json.loads(result.stdout or "{}")
        duration = float(data.get("format", {}).get("duration") or 0)
        stream_types = {item.get("codec_type") for item in data.get("streams", [])}
        if duration <= 0:
            raise MediaProcessError("Durasi media tidak terbaca atau file kosong.")
        return {"duration": duration, "has_audio": "audio" in stream_types,
                "has_video": "video" in stream_types}
    except FileNotFoundError as error:
        raise MediaProcessError("ffprobe belum terpasang di server. Instal paket ffmpeg.") from error
    except (ValueError, json.JSONDecodeError) as error:
        raise MediaProcessError("Informasi durasi media tidak dapat dibaca.") from error
    finally:
        if temp_path and os.path.exists(temp_path):
            try:
                os.remove(temp_path)
            except OSError:
                pass


def audio_ke_ogg_opus(raw_bytes: bytes) -> bytes:
    """Mengubah audio, VN, atau video menjadi OGG Opus."""
    temporary_files: list[str] = []

    try:
        with tempfile.NamedTemporaryFile(
            suffix=".media",
            delete=False,
        ) as file:
            file.write(raw_bytes)
            input_path = file.name

        output_path = f"{input_path}.ogg"
        temporary_files.extend([input_path, output_path])

        result = run_command(
            [
                "ffmpeg",
                "-y",
                "-i",
                input_path,
                "-map",
                "0:a:0",
                "-vn",
                "-ac",
                "1",
                "-ar",
                "48000",
                "-c:a",
                "libopus",
                "-b:a",
                "64k",
                "-application",
                "audio",
                "-f",
                "ogg",
                output_path,
            ]
        )

        if result.returncode != 0 or not os.path.exists(output_path):
            logger.error("FFmpeg audio error: %s", result.stderr)
            raise MediaProcessError(
                "Video/audio tidak memiliki suara atau gagal dikonversi."
            )

        hasil = Path(output_path).read_bytes()

        if not hasil:
            raise MediaProcessError("File audio hasil konversi kosong.")

        logger.info("Konversi OGG berhasil: %d byte", len(hasil))
        return hasil

    finally:
        for path in temporary_files:
            try:
                os.remove(path)
            except OSError:
                pass


def kirim_audio_bytes(
    c: NewClient,
    chat,
    audio_bytes: bytes,
    suffix: str,
    ptt: bool,
    event: MessageEv,
    use_quote: bool = True,
) -> None:
    """Mengirim audio atau voice note ke WhatsApp."""
    audio_tmp = None

    try:
        if not audio_bytes:
            raise ValueError("Data audio kosong.")

        with tempfile.NamedTemporaryFile(suffix=".ogg", delete=False) as file:
            file.write(audio_bytes)
            audio_tmp = file.name

        logger.info(
            "Mengirim audio: %d bytes, PTT=%s",
            len(audio_bytes),
            ptt,
        )

        response = c.send_audio(
            chat,
            audio_tmp,
            ptt=ptt,
            quoted=event if use_quote else None,
        )

        audio_message = getattr(getattr(response, "Message", None), "audioMessage", None)
        logger.info(
            "Permintaan audio diterima Neonize: ID=%s, PTT=%s, durasi=%s detik",
            getattr(response, "ID", "tidak tersedia"),
            getattr(audio_message, "PTT", ptt),
            getattr(audio_message, "seconds", "tidak tersedia"),
        )

    except Exception as error:
        logger.exception("Pengiriman audio gagal")
        raise RuntimeError(
            f"Gagal mengirim audio: {type(error).__name__}: {error}"
        ) from error

    finally:
        if audio_tmp and os.path.exists(audio_tmp):
            try:
                os.remove(audio_tmp)
            except OSError:
                logger.warning("Gagal menghapus file audio sementara.")


def kirim_stiker_bytes(
    c: NewClient,
    chat,
    webp_bytes: bytes,
    event: MessageEv,
    is_animated: bool = True,
    use_quote: bool = True,
) -> None:
    stiker_tmp = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".webp", delete=False) as f:
            f.write(webp_bytes)
            stiker_tmp = f.name

        c.send_sticker(
            chat,
            stiker_tmp,
            quoted=event if use_quote else None,
            name="SIGMA BOT",
            packname="SIGMA STICKER",
            animated_gif=is_animated,
            passthrough=is_animated,
        )
    finally:
        if stiker_tmp and os.path.exists(stiker_tmp):
            try:
                os.remove(stiker_tmp)
            except OSError:
                pass


def ambil_target_media(message):
    if (
        message.HasField("extendedTextMessage")
        and message.extendedTextMessage.contextInfo.HasField("quotedMessage")
    ):
        return message.extendedTextMessage.contextInfo.quotedMessage
    return message


def ekstrak_teks_pesan(msg) -> str:
    return (
        msg.conversation
        or msg.extendedTextMessage.text
        or msg.imageMessage.caption
        or msg.videoMessage.caption
        or msg.documentMessage.caption
        or ""
    ).strip()


def _deteksi_ekstensi_dokumen(target) -> str:
    """Mengambil ekstensi file dari documentMessage."""
    file_name = (getattr(target.documentMessage, "fileName", "") or "").lower().strip()
    mime = (getattr(target.documentMessage, "mimetype", "") or "").lower().strip()
    ext = Path(file_name).suffix if file_name else ""

    if ext:
        return ext
    if "pdf" in mime:
        return ".pdf"
    if "zip" in mime:
        return ".zip"
    if "wordprocessingml.document" in mime or "msword" in mime:
        return ".docx"
    if "spreadsheetml.sheet" in mime or "msexcel" in mime:
        return ".xlsx"
    return ""


@client.event(ConnectedEv)
def on_connected(c: NewClient, _: ConnectedEv):
    try:
        c.set_profile_name("SIGMA BOT")
    except Exception:
        pass
    logger.info("SIGMA BOT berhasil terhubung dan siap menerima perintah.")


@client.event(MessageEv)
def on_message(c: NewClient, event: MessageEv):
    threading.Thread(
        target=handle_message,
        args=(c, event),
        daemon=True,
    ).start()


@client.event(GroupInfoEv)
def on_group_info(c: NewClient, event: GroupInfoEv):
    if maintenance_mode or is_shutting_down:
        return

    joined_users = list(getattr(event, "Join", []) or [])
    left_users = list(getattr(event, "Leave", []) or [])

    if not joined_users and not left_users:
        return

    group_jid = event.JID
    catat_chat_aktif(group_jid)

    lid_ke_nomor: dict[str, str] = {}
    try:
        info = c.get_group_info(group_jid)
        nama_grup = getattr(info.GroupName, "Name", "Grup WhatsApp")
        total_member = len(getattr(info, "Participants", [])) or 1

        for p in getattr(info, "Participants", []):
            pn_user = getattr(getattr(p, "PhoneNumber", None), "User", "")
            jid_user = getattr(getattr(p, "JID", None), "User", "")
            lid_user = getattr(getattr(p, "LID", None), "User", "")
            if pn_user:
                if jid_user:
                    lid_ke_nomor[jid_user] = pn_user
                if lid_user:
                    lid_ke_nomor[lid_user] = pn_user
    except Exception:
        nama_grup = "Grup WhatsApp"
        total_member = 1

    def format_mentions(users: list) -> str:
        daftar = []
        for u in users:
            raw_user = getattr(u, "User", "")
            server = getattr(u, "Server", "")
            if not raw_user:
                continue
            if server == "s.whatsapp.net":
                nomor_asli = raw_user
            elif raw_user in lid_ke_nomor:
                nomor_asli = lid_ke_nomor[raw_user]
            else:
                try:
                    pn_jid = c.get_pn_from_lid(u)
                    nomor_asli = getattr(pn_jid, "User", "") or raw_user
                except Exception:
                    nomor_asli = raw_user
            daftar.append(f"@{nomor_asli}")
        return " ".join(daftar)

    def ambil_avatar(user_jid) -> bytes | None:
        try:
            pp_info = c.get_profile_picture(user_jid)
            pp_url = getattr(pp_info, "URL", "")
            if pp_url:
                with urllib.request.urlopen(pp_url, timeout=8) as resp:
                    return resp.read()
        except Exception:
            pass
        return None

    if joined_users:
        judul_welcome = (
            "1 member ditambahkan"
            if len(joined_users) == 1
            else f"{len(joined_users)} member baru loh ya 😹😹😹"
        )
        kartu_welcome = buat_kartu_welcome(
            nama_grup=nama_grup,
            jumlah_member=total_member,
            judul_atas=judul_welcome,
            avatar_bytes=ambil_avatar(joined_users[0]),
            label_atas="WELCOME",
        )
        mentions_str = format_mentions(joined_users)
        caption_welcome = (
            f"*Welcome to {nama_grup}*\n"
            f"Selamat datang {mentions_str} di grup *{nama_grup}*!\n\n"
            f"_Ditenagai oleh SIGMA BOT_"
        )
        try:
            c.send_image(group_jid, kartu_welcome, caption=caption_welcome)
        except Exception as err:
            logger.warning("Gagal mengirim kartu welcome grup: %s", err)

    if left_users:
        judul_goodbye = (
            "1 member keluar"
            if len(left_users) == 1
            else f"{len(left_users)} member keluar"
        )
        kartu_goodbye = buat_kartu_welcome(
            nama_grup=nama_grup,
            jumlah_member=total_member,
            judul_atas=judul_goodbye,
            avatar_bytes=ambil_avatar(left_users[0]),
            label_atas="GOODBYE",
        )
        mentions_str = format_mentions(left_users)
        caption_goodbye = (
            f"*Goodbye from {nama_grup}*\n"
            f"Selamat tinggal {mentions_str}, semoga tenang di alam sana 👋\n\n"
            f"_Ditenagai oleh SIGMA BOT_"
        )
        try:
            c.send_image(group_jid, kartu_goodbye, caption=caption_goodbye)
        except Exception as err:
            logger.warning("Gagal mengirim kartu goodbye grup: %s", err)


def handle_message(c: NewClient, event: MessageEv):
    global maintenance_mode

    if is_shutting_down:
        return

    message = event.Message
    chat = event.Info.MessageSource.Chat
    chat_key = get_chat_key(chat)
    sender_cache_key = f"{chat_key}:{getattr(event.Info.MessageSource.Sender, 'User', '')}"

    text = ekstrak_teks_pesan(message)

    if not text:
        if maintenance_mode:
            if message.HasField("videoMessage"):
                c.reply_message(MAINTENANCE_TEXT, event)
            return

        if message.HasField("imageMessage"):
            try:
                img_data = c.download_any(message)
                if len(img_data) <= 20 * 1024 * 1024:
                    with chats_lock:
                        last_sa_image[sender_cache_key] = img_data
            except Exception:
                pass
            return

        if message.HasField("audioMessage"):
            try:
                aud_data = c.download_any(message)
                if len(aud_data) <= 20 * 1024 * 1024:
                    with chats_lock:
                        last_sa_audio[sender_cache_key] = aud_data
            except Exception:
                logger.exception("Gagal menyimpan audio/VN untuk .sa")
            return

        if message.HasField("documentMessage"):
            try:
                mime = (message.documentMessage.mimetype or "").lower()
                filename = (message.documentMessage.fileName or "").lower()
                audio_exts = (".mp3", ".ogg", ".opus", ".m4a", ".aac", ".wav", ".flac")
                if mime.startswith("audio/") or filename.endswith(audio_exts):
                    aud_data = c.download_any(message)
                    if aud_data and len(aud_data) <= 20 * 1024 * 1024:
                        with chats_lock:
                            last_sa_audio[sender_cache_key] = aud_data
            except Exception:
                logger.exception("Gagal menyimpan dokumen audio untuk .sa")
            return

        if message.HasField("videoMessage"):
            catat_chat_aktif(chat)
            try:
                mp3_bytes = video_ke_mp3(c.download_any(message))
                kirim_audio_bytes(c, chat, mp3_bytes, ".mp3", False, event)
            except Exception as error:
                logger.exception("Gagal mengekstrak audio video")
                c.reply_message(f"Gagal mengekstrak suara: {error}", event)
        return

    command = text.lower()

    if not command.startswith((".", "!")) and command != "menu":
        sender_name = (
            getattr(event.Info, "PushName", "")
            or getattr(event.Info.MessageSource.Sender, "User", "Anggota")
        )
        with chats_lock:
            chat_history[chat_key].append(f"{sender_name}: {text}")

    sender_user = getattr(event.Info.MessageSource.Sender, "User", "")
    sender_alt = getattr(event.Info.MessageSource.SenderAlt, "User", "")
    is_owner = (
        bool(getattr(event.Info.MessageSource, "IsFromMe", False))
        or sender_user in OWNER_NUMBERS
        or sender_alt in OWNER_NUMBERS
        or sender_user in OWNER_LIDS
        or sender_alt in OWNER_LIDS
    )

    if is_owner:
        if command in (".mt", "!mt"):
            catat_chat_aktif(chat)
            maintenance_mode = True
            broadcast_maintenance()
            return

        if command in (".on", "!on"):
            catat_chat_aktif(chat)
            maintenance_mode = False
            c.reply_message("*SIGMA BOT* kembali aktif dan siap digunakan!", event)
            return

        if command in (".off", ".matikan", "!off"):
            catat_chat_aktif(chat)
            kirim_pesan_maintenance_dan_keluar()
            return

    if maintenance_mode:
        if command.startswith((".", "!")) or command == "menu":
            c.reply_message(MAINTENANCE_TEXT, event)
        return

    if command in (".menu", "!menu", "menu"):
        catat_chat_aktif(chat)
        c.reply_message(MENU_TEXT, event)
        return

    if command in (".ringkas", "!ringkas", ".rangkum", "!rangkum"):
        catat_chat_aktif(chat)
        with chats_lock:
            riwayat = list(chat_history[chat_key])

        if len(riwayat) < 3:
            c.reply_message(
                "Belum cukup obrolan yang terekam sejak bot menyala (minimal 3 pesan).",
                event,
            )
            return

        log_obrolan = "\n".join(riwayat)
        prompt_ringkas = (
            "Berikut adalah log obrolan terakhir di chat/grup WhatsApp:\n\n"
            f"{log_obrolan}\n\n"
            "Rangkum topik utama dan poin penting yang dibahas dalam obrolan di atas menjadi "
            "daftar poin singkat (- poin) dalam bahasa Indonesia yang santai, jelas, dan padat."
        )
        try:
            c.reply_message(tanya_ai(prompt_ringkas), event)
        except Exception as error:
            logger.exception("Gagal merangkum obrolan")
            c.reply_message(f"Gagal merangkum obrolan: {error}", event)
        return

    if command in (".roast", "!roast") or command.startswith((".roast ", "!roast ")):
        catat_chat_aktif(chat)
        extra_note = text[6:].strip()
        target = ambil_target_media(message)
        roast_instruction = (
            "Berikan roasting (komentar receh, lucu, tajam, dan sarkas ala tongkrongan Indonesia) "
            "terhadap konten ini dalam 2–4 kalimat singkat. Jangan kaku dan jangan bawa SARA berat."
        )
        if extra_note:
            roast_instruction += f" Konteks tambahan: {extra_note}"

        try:
            if target.HasField("imageMessage"):
                media_bytes = c.download_any(target)
                if len(media_bytes) > 20 * 1024 * 1024:
                    c.reply_message("Ukuran gambar melebihi batas maksimal 20 MB.", event)
                    return
                mime = target.imageMessage.mimetype or "image/jpeg"
                c.reply_message(
                    tanya_ai(roast_instruction, media_bytes=media_bytes, mime_type=mime),
                    event,
                )
                return

            if target.HasField("stickerMessage"):
                jpg_bytes = stiker_ke_jpg(c.download_any(target))
                c.reply_message(
                    tanya_ai(roast_instruction, media_bytes=jpg_bytes, mime_type="image/jpeg"),
                    event,
                )
                return

            is_reply = (
                message.HasField("extendedTextMessage")
                and message.extendedTextMessage.contextInfo.HasField("quotedMessage")
            )
            quoted_text = ekstrak_teks_pesan(target) if is_reply else ""
            teks_target = quoted_text or extra_note

            if not teks_target:
                c.reply_message(
                    "Reply foto, stiker, atau pesan teman dengan `.roast` (atau ketik `.roast <teks>`).",
                    event,
                )
                return

            prompt_roast = f'{roast_instruction}\n\nPesan yang di-roast:\n"{teks_target}"'
            c.reply_message(tanya_ai(prompt_roast), event)
        except Exception as error:
            logger.exception("Gagal menjalankan perintah .roast")
            c.reply_message(f"Gagal melakukan roasting: {error}", event)
        return

    if command == ".bkp" or command.startswith((".bkp ", "!bkp ", ".bokep")):
        catat_chat_aktif(chat)
        vid_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "prank.mp4")
        try:
            if os.path.exists(vid_path):
                c.send_video(
                    chat,
                    vid_path,
                    caption="bkp pirall 4dtk",
                    quoted=event,
                )
            else:
                c.reply_message("File prank.mp4 belum ada di folder bot!", event)
        except Exception as e:
            c.reply_message(f"Gagal kirim video prank: {e}", event)
        return

    if command in (".dl", "!dl") or command.startswith((".dl ", "!dl ")):
        catat_chat_aktif(chat)
        url = text[3:].strip()
        if not url.startswith(("http://", "https://")):
            c.reply_message(
                "Contoh: `.dl https://vt.tiktok.com/...` atau link IG Reels / YT Shorts.",
                event,
            )
            return

        try:
            c.reply_message("Sedang mengunduh dan memproses video...", event)
            video_bytes = download_video_sosmed(url)
            c.send_video(chat, video_bytes, gifplayback=False, quoted=event)
        except Exception as error:
            logger.exception("Gagal download video sosmed")
            c.reply_message(f"{error}", event)
        return

    if command in (
        ".play",
        "!play",
        ".ytmp3",
        "!ytmp3",
        ".spotify",
        "!spotify",
        ".sp",
        "!sp",
    ) or command.startswith(
        (".play ", "!play ", ".ytmp3 ", "!ytmp3 ", ".spotify ", "!spotify ", ".sp ", "!sp ")
    ):
        catat_chat_aktif(chat)
        query = text.split(maxsplit=1)[1].strip() if len(text.split(maxsplit=1)) > 1 else ""
        if not query:
            c.reply_message(
                "Contoh:\n"
                "- `.play judul lagu`\n"
                "- `.ytmp3 https://youtu.be/...`\n"
                "- `.sp https://open.spotify.com/track/...`",
                event,
            )
            return

        try:
            c.reply_message("Sedang mencari dan mengunduh lagu...", event)
            mp3_bytes = download_audio_youtube(query)
            kirim_audio_bytes(c, chat, mp3_bytes, ".mp3", False, event)
        except Exception as error:
            logger.exception("Gagal download audio")
            c.reply_message(f"{error}", event)
        return

    if command in (".zippdf", "!zippdf", ".komprespdf", "!komprespdf"):
        catat_chat_aktif(chat)
        target = ambil_target_media(message)
        if not target.HasField("documentMessage"):
            c.reply_message(
                "Kirim atau reply file *PDF* (maks. 20 MB) dengan `.zippdf` untuk mengompresnya menjadi `.zip`.",
                event,
            )
            return

        ext = _deteksi_ekstensi_dokumen(target)
        if ext != ".pdf":
            c.reply_message("Perintah `.zippdf` khusus untuk file berformat *PDF*.", event)
            return

        try:
            c.reply_message("Sedang mengompres PDF menjadi file .zip...", event)
            raw_pdf = c.download_any(target)
            validasi_ukuran_20mb(raw_pdf, "File PDF")
            nama_asli = getattr(target.documentMessage, "fileName", "") or "dokumen.pdf"
            zip_bytes, zip_name = pdf_ke_zip_bytes(raw_pdf, nama_asli)
            kirim_dokumen_bytes(c, chat, zip_bytes, zip_name, event)
        except Exception as error:
            logger.exception("Gagal kompres PDF ke ZIP")
            c.reply_message(f"Gagal kompres PDF: {error}", event)
        return

    if command in (".topdf", "!topdf") or command.startswith((".topdf ", "!topdf ")):
        catat_chat_aktif(chat)
        target = ambil_target_media(message)
        if not target.HasField("documentMessage"):
            c.reply_message(
                "Kirim atau reply dokumen (maks. 20 MB) dengan `.topdf` untuk mengubahnya ke *PDF*.",
                event,
            )
            return

        ext = _deteksi_ekstensi_dokumen(target)
        if not ext:
            c.reply_message("Ekstensi dokumen tidak dikenali.", event)
            return

        try:
            c.reply_message("Sedang mengonversi dokumen ke PDF...", event)
            raw_doc = c.download_any(target)
            validasi_ukuran_20mb(raw_doc, "Dokumen")
            nama_asli = getattr(target.documentMessage, "fileName", "") or "hasil.pdf"
            stem = Path(nama_asli).stem.strip() or "hasil"
            if ext == ".zip":
                pdf_bytes = konversi_zip_ke_target(raw_doc, "pdf", nama_asli=nama_asli)
            else:
                pdf_bytes = dokumen_ke_pdf_bytes(raw_doc, ext)
            kirim_dokumen_bytes(c, chat, pdf_bytes, f"{stem}.pdf", event)
        except Exception as error:
            logger.exception("Gagal konversi ke PDF")
            c.reply_message(f"Gagal konversi ke PDF: {error}", event)
        return

    if command in (".toword", "!toword", ".todocx", "!todocx") or command.startswith(
        (".toword ", "!toword ", ".todocx ", "!todocx ")
    ):
        catat_chat_aktif(chat)
        target = ambil_target_media(message)
        if not target.HasField("documentMessage"):
            c.reply_message(
                "Kirim atau reply file *PDF* atau *ZIP* (maks. 20 MB) dengan `.toword`.",
                event,
            )
            return

        ext = _deteksi_ekstensi_dokumen(target)
        if not ext:
            c.reply_message("Ekstensi file tidak dikenali.", event)
            return

        try:
            c.reply_message("Sedang mengonversi ke Word (.docx)...", event)
            raw_doc = c.download_any(target)
            validasi_ukuran_20mb(raw_doc, "File")
            nama_asli = getattr(target.documentMessage, "fileName", "") or "hasil.docx"
            stem = Path(nama_asli).stem.strip() or "hasil"
            if ext == ".zip":
                docx_bytes = konversi_zip_ke_target(raw_doc, "docx", nama_asli=nama_asli)
            else:
                docx_bytes = konversi_dokumen_ke_target(raw_doc, ext, "docx", nama_asli=nama_asli)
            kirim_dokumen_bytes(c, chat, docx_bytes, f"{stem}.docx", event)
        except Exception as error:
            logger.exception("Gagal konversi ke Word")
            c.reply_message(f"Gagal konversi ke Word: {error}", event)
        return

    if command in (".toexcel", "!toexcel", ".toxlsx", "!toxlsx") or command.startswith(
        (".toexcel ", "!toexcel ", ".toxlsx ", "!toxlsx ")
    ):
        catat_chat_aktif(chat)
        target = ambil_target_media(message)
        if not target.HasField("documentMessage"):
            c.reply_message(
                "Kirim atau reply file *PDF* atau *ZIP* (maks. 20 MB) dengan `.toexcel`.",
                event,
            )
            return

        ext = _deteksi_ekstensi_dokumen(target)
        if not ext:
            c.reply_message("Ekstensi file tidak dikenali.", event)
            return

        try:
            c.reply_message("Sedang mengonversi ke Excel (.xlsx)...", event)
            raw_doc = c.download_any(target)
            validasi_ukuran_20mb(raw_doc, "File")
            nama_asli = getattr(target.documentMessage, "fileName", "") or "hasil.xlsx"
            stem = Path(nama_asli).stem.strip() or "hasil"
            if ext == ".zip":
                xlsx_bytes = konversi_zip_ke_target(raw_doc, "xlsx", nama_asli=nama_asli)
            else:
                xlsx_bytes = konversi_dokumen_ke_target(raw_doc, ext, "xlsx", nama_asli=nama_asli)
            kirim_dokumen_bytes(c, chat, xlsx_bytes, f"{stem}.xlsx", event)
        except Exception as error:
            logger.exception("Gagal konversi ke Excel")
            c.reply_message(f"Gagal konversi ke Excel: {error}", event)
        return

    if command in (".conv", "!conv") or command.startswith((".conv ", "!conv ")):
        catat_chat_aktif(chat)
        parts = text.split(maxsplit=1)
        arg_target = parts[1].strip().lower() if len(parts) > 1 else ""
        target = ambil_target_media(message)

        if not target.HasField("documentMessage"):
            c.reply_message(
                "Kirim atau reply file (maks. 20 MB) lalu ketik:\n"
                "- `.conv pdf` (ke PDF)\n"
                "- `.conv docx` / `.conv word` (ke Word)\n"
                "- `.conv xlsx` / `.conv excel` (ke Excel)\n"
                "- `.conv zip` (kompres PDF ke ZIP atau ekstrak/konversi isi ZIP ke PDF)",
                event,
            )
            return

        if not arg_target:
            c.reply_message(
                "Sebutkan format tujuan. Contoh: `.conv pdf`, `.conv docx`, `.conv xlsx`, atau `.conv zip`.",
                event,
            )
            return

        ext = _deteksi_ekstensi_dokumen(target)
        if not ext:
            c.reply_message("Ekstensi file tidak dikenali.", event)
            return

        try:
            raw_doc = c.download_any(target)
            validasi_ukuran_20mb(raw_doc, "File")
            nama_asli = getattr(target.documentMessage, "fileName", "") or "hasil"
            stem = Path(nama_asli).stem.strip() or "hasil"

            if arg_target == "zip":
                if ext == ".pdf":
                    zip_bytes, zip_name = pdf_ke_zip_bytes(
                        raw_doc,
                        nama_asli,
                    )
                    kirim_dokumen_bytes(c, chat, zip_bytes, zip_name, event)
                    return
                if ext == ".zip":
                    pdf_bytes = konversi_zip_ke_target(raw_doc, "pdf", nama_asli=nama_asli)
                    kirim_dokumen_bytes(c, chat, pdf_bytes, f"{stem}.pdf", event)
                    return
                raise MediaProcessError("Gunakan `.conv zip` pada file .pdf atau .zip.")

            c.reply_message(f"Sedang mengonversi file ke {arg_target}...", event)
            if ext == ".zip":
                out_bytes = konversi_zip_ke_target(raw_doc, arg_target, nama_asli=nama_asli)
            else:
                out_bytes = konversi_dokumen_ke_target(
                    raw_doc,
                    ext,
                    arg_target,
                    nama_asli=nama_asli,
                )

            out_ext = "docx" if arg_target in ("word", "doc", "docx") else (
                "xlsx" if arg_target in ("excel", "xls", "xlsx") else "pdf"
            )
            kirim_dokumen_bytes(c, chat, out_bytes, f"{stem}.{out_ext}", event)
        except Exception as error:
            logger.exception("Gagal menjalankan .conv")
            c.reply_message(f"Gagal konversi: {error}", event)
        return

    if command in (".ai", "!ai") or command.startswith((".ai ", "!ai ")):
        catat_chat_aktif(chat)
        question = text[3:].strip()
        target = ambil_target_media(message)
        is_reply = (
            message.HasField("extendedTextMessage")
            and message.extendedTextMessage.contextInfo.HasField("quotedMessage")
        )
        quoted_text = ekstrak_teks_pesan(target) if is_reply else ""

        s_user = getattr(getattr(event.Info.MessageSource, "Sender", None), "User", "") or ""
        s_alt = getattr(getattr(event.Info.MessageSource, "SenderAlt", None), "User", "") or ""
        is_owner = (
            bool(getattr(event.Info.MessageSource, "IsFromMe", False))
            or (s_user in OWNER_LIDS)
            or (s_alt in OWNER_LIDS)
            or (s_user in globals().get("OWNER_NUMBERS", set()))
            or (s_alt in globals().get("OWNER_NUMBERS", set()))
        )
        raw_push = (getattr(event.Info, "PushName", "") or "").strip()
        if is_owner:
            sender_name = "Sabil (Muhammad Sabilillah Ramadhan - Owner & Pembuat SIGMA BOT)"
        elif raw_push:
            sender_name = raw_push
        else:
            sender_name = "Teman Grup"

        def kirim_dan_simpan_ai(prompt_final: str, m_bytes: bytes | None = None, m_mime: str | None = None):
            if m_bytes and m_mime:
                with chats_lock:
                    last_ai_media[chat_key] = (m_bytes, m_mime)

            with chats_lock:
                riwayat_ai = list(ai_chat_memory[chat_key])

            konteks_bagian = []
            if riwayat_ai:
                konteks_bagian.append("Riwayat percakapan sebelumnya:\n" + "\n".join(riwayat_ai))
            if quoted_text:
                konteks_bagian.append(f'Pesan yang di-reply pengguna:\n"{quoted_text}"')
            konteks_bagian.append(f"Pengirim pesan saat ini: {sender_name}\nPertanyaan/instruksi:\n{prompt_final}")

            identitas_wajib = (
                "[INSTRUKSI SISTEM WAJIB: Kamu adalah SIGMA BOT, asisten AI WhatsApp buatan "
                "Muhammad Sabilillah Ramadhan (panggilan: Sabil, lahir tahun 2010, pelajar SMK jurusan TKJ di "
                "SMK As-Salafiyah Plumbon, Cirebon). Jangan pernah mengaku sebagai Flint, Recursive, ChatGPT, "
                "atau AI lain. Jangan pernah mengarang biodata palsu di luar informasi ini.]"
            )
            full_prompt = identitas_wajib + "\n\n" + "\n\n".join(konteks_bagian)
            jawaban = tanya_ai(full_prompt, media_bytes=m_bytes, mime_type=m_mime)

            with chats_lock:
                ai_chat_memory[chat_key].append(f"{sender_name}: {prompt_final[:300]}")
                ai_chat_memory[chat_key].append(f"SIGMA BOT: {jawaban[:600]}")

            c.reply_message(jawaban, event)

        try:
            if target.HasField("imageMessage"):
                media_bytes = c.download_any(target)
                if len(media_bytes) > 20 * 1024 * 1024:
                    c.reply_message("Ukuran gambar melebihi batas maksimal 20 MB.", event)
                    return
                mime = target.imageMessage.mimetype or "image/jpeg"
                prompt = question or "Jelaskan secara ringkas dan jelas apa yang ada di gambar ini."
                kirim_dan_simpan_ai(prompt, media_bytes, mime)
                return

            if target.HasField("videoMessage"):
                media_bytes = c.download_any(target)
                if len(media_bytes) > 20 * 1024 * 1024:
                    c.reply_message("Ukuran video melebihi batas maksimal Gemini API (20 MB).", event)
                    return
                mime = target.videoMessage.mimetype or "video/mp4"
                prompt = question or "Jelaskan isi, kejadian, dan suara yang ada di video ini secara ringkas."
                kirim_dan_simpan_ai(prompt, media_bytes, mime)
                return

            if target.HasField("audioMessage"):
                media_bytes = c.download_any(target)
                if len(media_bytes) > 20 * 1024 * 1024:
                    c.reply_message("Ukuran audio melebihi batas maksimal Gemini API (20 MB).", event)
                    return
                mime = target.audioMessage.mimetype or "audio/ogg"
                prompt = question or (
                    "Tuliskan transkrip isi pesan suara ini dengan rapi, lalu buat ringkasan "
                    "poin pentingnya secara singkat dan jelas."
                )
                kirim_dan_simpan_ai(prompt, media_bytes, mime)
                return

            if target.HasField("documentMessage"):
                mime = target.documentMessage.mimetype or ""
                file_name = (target.documentMessage.fileName or "").lower()
                if "pdf" not in mime.lower() and not file_name.endswith(".pdf"):
                    c.reply_message("Saat ini perintah `.ai` hanya mendukung dokumen berformat PDF.", event)
                    return

                media_bytes = c.download_any(target)
                if len(media_bytes) > 20 * 1024 * 1024:
                    c.reply_message("Ukuran file PDF melebihi batas maksimal Gemini API (20 MB).", event)
                    return

                prompt = question or (
                    "Rangkum isi dokumen PDF ini secara terstruktur, jelas, dan mudah dipahami."
                )
                kirim_dan_simpan_ai(prompt, media_bytes, "application/pdf")
                return

            if not question and not quoted_text:
                c.reply_message(
                    "Contoh:\n"
                    "- `.ai jelaskan cara kerja subnetting`\n"
                    "- Reply pesan teks, gambar, video, VN, atau file PDF dengan `.ai`",
                    event,
                )
                return

            prompt_teks = question or "Tanggapi atau jelaskan pesan yang di-reply di atas."
            with chats_lock:
                cached_media = last_ai_media.get(chat_key) if (is_reply or ai_chat_memory[chat_key]) else None

            if cached_media and (is_reply or any(k in prompt_teks.lower() for k in ("soal", "dokumen", "pdf", "lanjut", "nomor", "halaman", "isi"))):
                kirim_dan_simpan_ai(prompt_teks, cached_media[0], cached_media[1])
            else:
                kirim_dan_simpan_ai(prompt_teks)

        except Exception as error:
            logger.exception("Gagal memproses perintah .ai")
            c.reply_message(f"Gagal memproses permintaan AI: {error}", event)
        return

    if command in (".stiker", ".s", "!stiker", "!s"):
        catat_chat_aktif(chat)
        target = ambil_target_media(message)

        try:
            if target.HasField("imageMessage"):
                kirim_stiker_bytes(c, chat, gambar_ke_webp(c.download_any(target)), event, is_animated=False)
            elif target.HasField("videoMessage"):
                kirim_stiker_bytes(c, chat, video_ke_webp_animasi(c.download_any(target)), event, is_animated=True)
            else:
                c.reply_message("Kirim atau reply gambar/video dengan `.stiker`.", event)
        except Exception as error:
            logger.exception("Gagal membuat stiker")
            c.reply_message(f"Gagal membuat stiker: {error}", event)
        return

    if command in (".sa", "!sa", ".stikeraudio", "!stikeraudio") or command.startswith((".sa ", "!sa ", ".stikeraudio ", "!stikeraudio ")):
        catat_chat_aktif(chat)
        target = ambil_target_media(message)
        parts = text.split(maxsplit=1)
        pilihan_audio = parts[1].strip().lower() if len(parts) > 1 else "asli"

        if pilihan_audio not in ("asli", "audio", "vn", "rekaman"):
            c.reply_message(
                "Pilihan audio tidak dikenal. Gunakan `.sa asli` untuk audio asli video "
                "atau `.sa audio` untuk audio/VN yang terakhir dikirim.", event
            )
            return

        try:
            if target.HasField("videoMessage"):
                video_bytes = c.download_any(target)
                video_info = info_media_ffprobe(video_bytes, ".mp4")
                if not video_info["has_video"]:
                    raise MediaProcessError("File yang dikirim tidak memiliki video yang valid.")
                if video_info["duration"] > 6.2:
                    raise MediaProcessError(
                        f"Video berdurasi {video_info['duration']:.1f} detik. Batas video stiker animasi adalah 6 detik."
                    )

                if pilihan_audio == "asli":
                    if not video_info["has_audio"]:
                        raise MediaProcessError(
                            "Video ini tidak memiliki audio. Kirim audio/VN terpisah, lalu gunakan `.sa audio` dengan gambar/stiker."
                        )
                    audio_source = video_bytes
                else:
                    with chats_lock:
                        audio_source = last_sa_audio.get(sender_cache_key)
                    if not audio_source:
                        raise MediaProcessError(
                            "Audio/VN pilihan belum tersimpan. Kirim file audio atau rekaman VN terlebih dahulu, lalu kirim ulang video dengan `.sa audio`."
                        )

                webp_bytes = video_ke_webp_animasi(video_bytes)
                audio_info = info_media_ffprobe(audio_source, ".media")
                if not audio_info["has_audio"]:
                    raise MediaProcessError("File pilihan tidak memiliki track audio.")
                if audio_info["duration"] > 30:
                    raise MediaProcessError(
                        f"Audio berdurasi {audio_info['duration']:.1f} detik. Batas audio adalah 30 detik."
                    )
                ogg_bytes = audio_ke_ogg_opus(audio_source)

                kirim_stiker_bytes(c, chat, webp_bytes, event, is_animated=True, use_quote=False)
                try:
                    kirim_audio_bytes(c, chat, ogg_bytes, ".ogg", True, event, use_quote=False)
                except Exception as error:
                    raise MediaProcessError(
                        f"Stiker animasi berhasil dikirim, tetapi audio gagal dikirim: {error}"
                    ) from error
                return

            # Gambar/stiker + audio/VN yang dikirim terpisah.
            if target.HasField("imageMessage"):
                with chats_lock:
                    last_sa_image[sender_cache_key] = c.download_any(target)
            elif target.HasField("stickerMessage"):
                with chats_lock:
                    last_sa_image[sender_cache_key] = stiker_ke_jpg(c.download_any(target))
            elif target.HasField("audioMessage"):
                with chats_lock:
                    last_sa_audio[sender_cache_key] = c.download_any(target)
            elif target.HasField("documentMessage"):
                mime = (target.documentMessage.mimetype or "").lower()
                filename = (target.documentMessage.fileName or "").lower()
                audio_exts = (".mp3", ".ogg", ".opus", ".m4a", ".aac", ".wav", ".flac")
                if mime.startswith("audio/") or filename.endswith(audio_exts):
                    with chats_lock:
                        last_sa_audio[sender_cache_key] = c.download_any(target)
                else:
                    raise MediaProcessError("Dokumen ini bukan file audio yang didukung.")

            with chats_lock:
                img_bytes = last_sa_image.get(sender_cache_key)
                aud_bytes = last_sa_audio.get(sender_cache_key)

            if not img_bytes or not aud_bytes:
                c.reply_message(
                    "Cara menggunakan `.sa`:\n"
                    "1. Kirim gambar/stiker.\n"
                    "2. Kirim file audio atau rekaman VN (maks. 30 detik).\n"
                    "3. Reply gambar/stiker atau audio tersebut dengan `.sa`.\n\n"
                    "Untuk video, reply/kirim video maksimal 6 detik dengan `.sa asli`.\n"
                    "Untuk memakai audio/VN terpisah pada video, kirim audio dulu lalu gunakan `.sa audio`.",
                    event,
                )
                return

            audio_info = info_media_ffprobe(aud_bytes, ".media")
            if not audio_info["has_audio"]:
                raise MediaProcessError("File yang dipilih tidak memiliki track audio.")
            if audio_info["duration"] > 30:
                raise MediaProcessError(
                    f"Audio berdurasi {audio_info['duration']:.1f} detik. Batas audio adalah 30 detik."
                )

            webp_bytes = gambar_ke_webp(img_bytes)
            ogg_bytes = audio_ke_ogg_opus(aud_bytes)
            kirim_stiker_bytes(c, chat, webp_bytes, event, is_animated=False, use_quote=False)
            try:
                kirim_audio_bytes(c, chat, ogg_bytes, ".ogg", True, event, use_quote=False)
            except Exception as error:
                raise MediaProcessError(
                    f"Stiker berhasil dikirim, tetapi audio gagal dikirim: {error}"
                ) from error

            with chats_lock:
                last_sa_image.pop(sender_cache_key, None)
                last_sa_audio.pop(sender_cache_key, None)

        except MediaProcessError as error:
            logger.warning("Validasi/proses .sa: %s", error)
            c.reply_message(f"Tidak bisa membuat stiker bersuara: {error}", event)
        except Exception as error:
            logger.exception("Gagal membuat pasangan stiker dan audio")
            c.reply_message(
                f"Gagal membuat stiker dan audio: {type(error).__name__}: {error}", event
            )
        return

    if command in (".jpg", ".toimg", "!jpg", "!toimg"):
        catat_chat_aktif(chat)
        target = ambil_target_media(mes.onsage)
        try:
            if target.HasField("stickerMessage"):
                jpg_bytes = stiker_ke_jpg(c.download_any(target))
                c.send_image(chat, jpg_bytes, quoted=event)
            else:
                c.reply_message("Reply stiker dengan `.jpg` untuk mengubahnya menjadi gambar.", event)
        except Exception as error:
            logger.exception("Gagal mengubah stiker ke JPG")
            c.reply_message(f"{error}", event)
        return

    if command in (".qr", "!qr") or command.startswith((".qr ", "!qr ")):
        catat_chat_aktif(chat)
        isi_qr = text[3:].strip()
        target = ambil_target_media(message)

        media_bytes = None
        media_ext = ".jpg"
        is_video = False

        try:
            if target.HasField("imageMessage"):
                media_bytes = c.download_any(target)
                media_ext = ".jpg"
            elif target.HasField("stickerMessage"):
                media_bytes = stiker_ke_jpg(c.download_any(target))
                media_ext = ".jpg"
            elif target.HasField("videoMessage"):
                media_bytes = c.download_any(target)
                media_ext = ".mp4"
                is_video = True
        except Exception:
            media_bytes = None

        if not isi_qr and not media_bytes:
            c.reply_message(
                "Contoh penggunaan:\n"
                "- `.qr https://github.com/N0CT1C-S`\n"
                "- `.qr wifi NamaWiFi | PasswordWiFi`\n"
                "- Kirim/reply *foto atau video MP4* dengan `.qr` (ubah media jadi QR)\n"
                "- Kirim/reply *foto* dengan `.qr <link>` (pasang foto jadi logo tengah QR)",
                event,
            )
            return

        if len(isi_qr) > 1000:
            c.reply_message("Teks terlalu panjang untuk dibuat QR Code (maksimal 1000 karakter).", event)
            return

        try:
            if media_bytes and not isi_qr:
                label = "video" if is_video else "gambar"
                c.reply_message(f"Sedang mengunggah {label} dan membuat QR Code...", event)
                media_url = upload_media_ke_url(media_bytes, ext=media_ext)
                qr_bytes = buat_qr_png(media_url)
                c.send_image(
                    chat,
                    qr_bytes,
                    caption="*QR Code berhasil dibuat*",
                    quoted=event,
                )
            elif media_bytes and isi_qr and not is_video:
                qr_bytes = buat_qr_png(isi_qr, logo_bytes=media_bytes)
                c.send_image(chat, qr_bytes, caption="*QR Code dengan logo berhasil dibuat*", quoted=event)
            elif is_video and isi_qr:
                c.reply_message("Video MP4 hanya mendukung `.qr` tanpa teks tambahan.", event)
            else:
                qr_bytes = buat_qr_png(isi_qr)
                c.send_image(chat, qr_bytes, caption="*QR Code berhasil dibuat*", quoted=event)
        except Exception as error:
            logger.exception("Gagal membuat QR Code")
            c.reply_message(f"Gagal membuat QR Code: {error}", event)
        return

    if command in (".scanqr", ".readqr", "!scanqr", "!readqr"):
        catat_chat_aktif(chat)
        target = ambil_target_media(message)
        try:
            if target.HasField("imageMessage"):
                hasil_scan = baca_qr_gambar(c.download_any(target))
                c.reply_message(f"*Hasil Scan QR:*\n{hasil_scan}", event)
            elif target.HasField("stickerMessage"):
                jpg_bytes = stiker_ke_jpg(c.download_any(target))
                hasil_scan = baca_qr_gambar(jpg_bytes)
                c.reply_message(f"*Hasil Scan QR:*\n{hasil_scan}", event)
            else:
                c.reply_message("Kirim atau reply gambar/stiker QR Code dengan `.scanqr`.", event)
        except Exception as error:
            logger.exception("Gagal membaca QR Code")
            c.reply_message(f"{error}", event)
        return

    if command in (".gif", "!gif"):
        catat_chat_aktif(chat)
        target = ambil_target_media(message)
        try:
            if target.HasField("videoMessage"):
                c.send_video(
                    chat,
                    video_ke_gif_wa(c.download_any(target)),
                    gifplayback=True,
                    quoted=event,
                )
            else:
                c.reply_message("Kirim atau reply video dengan caption `.gif`.", event)
        except Exception as error:
            c.reply_message(f"Gagal membuat GIF: {error}", event)
        return

    if command in (".mp3", ".audio", "!mp3", "!audio"):
        catat_chat_aktif(chat)
        target = ambil_target_media(message)
        try:
            if target.HasField("videoMessage"):
                mp3_bytes = video_ke_mp3(c.download_any(target))
                kirim_audio_bytes(c, chat, mp3_bytes, ".mp3", False, event)
            else:
                c.reply_message("Kirim atau reply video untuk diubah menjadi audio MP3.", event)
        except Exception as error:
            logger.exception("Gagal mengekstrak audio video")
            c.reply_message(f"Gagal mengekstrak suara: {error}", event)
        return


if __name__ == "__main__":
    signal.signal(signal.SIGINT, handle_shutdown_signal)
    signal.signal(signal.SIGTERM, handle_shutdown_signal)
    logger.info("Memulai SIGMA BOT...")
    client.connect()
