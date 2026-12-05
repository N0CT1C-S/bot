from collections import defaultdict, deque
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
from pathlib import Path

from google import genai
from google.genai import types
from gtts import gTTS
from neonize.client import NewClient
from neonize.events import ConnectedEv, GroupInfoEv, MessageEv
from neonize.utils.jid import build_jid
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps


ACTIVE_CHATS_FILE = Path(__file__).with_name("active_chats.json")

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("sigma_bot")


raw_keys = os.environ.get("GEMINI_API_KEYS") or os.environ.get("GEMINI_API_KEY", "")
GEMINI_KEYS = [k.strip() for k in raw_keys.split(",") if k.strip()]

if not GEMINI_KEYS:
    raise RuntimeError(
        "GEMINI_API_KEYS belum diatur. Tambahkan GEMINI_API_KEYS=\"key1,key2\" di .env terlebih dahulu."
    )

ai_clients = [genai.Client(api_key=key) for key in GEMINI_KEYS]
logger.info("Memuat %d Gemini API key untuk rotasi otomatis.", len(ai_clients))
client = NewClient("sesi_wa_qwen.sqlite3")


def muat_chat_aktif() -> set[str]:
    if ACTIVE_CHATS_FILE.exists():
        try:
            return set(json.loads(ACTIVE_CHATS_FILE.read_text(encoding="utf-8")))
        except Exception:
            return set()
    return set()


def simpan_chat_aktif(chat_ids: set[str]) -> None:
    try:
        ACTIVE_CHATS_FILE.write_text(
            json.dumps(sorted(chat_ids), indent=2),
            encoding="utf-8",
        )
    except Exception as err:
        logger.warning("Gagal menyimpan daftar chat aktif: %s", err)


active_chat_ids: set[str] = muat_chat_aktif()
active_chats: dict[str, object] = {}
chat_history: dict[str, deque[str]] = defaultdict(lambda: deque(maxlen=50))
chats_lock = threading.Lock()
is_shutting_down = False
maintenance_mode = False

OWNER_NUMBERS = {"628XXXXXXXXXX"}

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
- `.tts <teks>` — Ubah teks menjadi Voice Note (VN)
- `.stiker` / `.s` — Ubah gambar atau video menjadi stiker
- `.jpg` / `.toimg` — Ubah stiker yang di-reply menjadi gambar JPG
- `.gif` — Ubah video menjadi GIF tanpa suara
- `.mp3` — Ekstrak audio MP3 dari video yang di-reply
- `.bkp` — video bkp pirall
- *Kirim video langsung* — Otomatis ekstrak menjadi file audio (MP3)"""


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


def run_command(command: list[str]) -> subprocess.CompletedProcess[str]:
    """Menjalankan perintah dan mengembalikan hasilnya."""
    return subprocess.run(
        command,
        capture_output=True,
        text=True,
    )


def tanya_ai(
    prompt: str,
    media_bytes: bytes | None = None,
    mime_type: str | None = None,
) -> str:
    """Memakai rotasi multi-API key Gemini untuk menjawab teks, gambar, video, audio, atau PDF."""
    preferred_models = [
        "gemini-3.5-flash-lite",
        "gemini-3.1-flash-lite",
        "gemini-3.8-flash",
        "gemini-3.6-flash",
    ]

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
                logger.info("Mencoba Key #%d | Model: %s", key_idx, model_name)
                response = active_client.models.generate_content(
                    model=model_name,
                    contents=contents,
                    config=types.GenerateContentConfig(
                        system_instruction=SYSTEM_PROMPT,
                        temperature=0.5,
                    ),
                )

                if response.text:
                    return response.text.strip()

                return "Gemini tidak memberikan jawaban."

            except Exception as error:
                last_error = str(error)
                logger.warning("Key #%d (%s) gagal: %s", key_idx, model_name, error)

                if any(
                    code in last_error.lower()
                    for code in ("400", "api_key_invalid", "api key not valid")
                ):
                    break

                if not any(
                    code in last_error.lower()
                    for code in ("404", "429", "503", "timeout", "not found", "quota")
                ):
                    return f"Gagal terhubung ke Gemini API: {last_error}"

    return f"Semua kuota API key Gemini sedang penuh: {last_error}"


def download_video_sosmed(url: str) -> bytes:
    """Mengunduh video TikTok/IG/Shorts dan mengonversinya hingga batas maksimal WA (63 MB)."""
    max_wa_bytes = 63 * 1024 * 1024

    with tempfile.TemporaryDirectory() as tmp_dir:
        raw_template = os.path.join(tmp_dir, "raw.%(ext)s")
        final_mp4 = os.path.join(tmp_dir, "final.mp4")
        compact_mp4 = os.path.join(tmp_dir, "compact.mp4")

        result = run_command(
            [
                "yt-dlp",
                "--no-playlist",
                "--max-filesize",
                "200M",
                "-f",
                "bv*+ba/b",
                "--merge-output-format",
                "mp4",
                "-o",
                raw_template,
                url,
            ]
        )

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


def resolve_spotify_query(url: str) -> str:
    """Mengambil judul lagu dan nama artis dari link track Spotify."""
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "Mozilla/5.0"},
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        page = resp.read().decode("utf-8", errors="ignore")

    match = re.search(r"<title>(.*?)</title>", page, re.IGNORECASE | re.DOTALL)
    if not match:
        raise MediaProcessError("Gagal membaca judul lagu dari link Spotify tersebut.")

    raw_title = html.unescape(match.group(1)).strip()
    clean_title = re.sub(r"\s*\|\s*Spotify.*$", "", raw_title, flags=re.IGNORECASE)
    clean_title = re.sub(
        r"\s*-\s*song(?:\s+and\s+lyrics)?\s+by\s+",
        " - ",
        clean_title,
        flags=re.IGNORECASE,
    ).strip()

    if not clean_title or clean_title.lower() == "spotify":
        raise MediaProcessError(
            "Link Spotify tidak valid atau berupa playlist/album (gunakan link lagu/track)."
        )

    return f"{clean_title} audio"


def download_audio_youtube(query_or_url: str) -> bytes:
    """Mencari judul lagu atau mengunduh audio dari link YouTube / Spotify menjadi MP3."""
    if "open.spotify.com/track/" in query_or_url:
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
                "yt-dlp",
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


def teks_ke_vn_mp3(text: str, lang: str = "id") -> bytes:
    """Mengubah teks menjadi MP3 dengan tag ID3 agar terbaca neonize sebagai Voice Note."""
    temporary_files: list[str] = []

    try:
        with tempfile.NamedTemporaryFile(suffix=".mp3", delete=False) as f:
            raw_mp3 = f.name

        final_mp3 = f"{raw_mp3}_vn.mp3"
        temporary_files.extend([raw_mp3, final_mp3])

        tts = gTTS(text=text, lang=lang, slow=False)
        tts.save(raw_mp3)

        result = run_command(
            [
                "ffmpeg",
                "-y",
                "-i",
                raw_mp3,
                "-c:a",
                "libmp3lame",
                "-b:a",
                "64k",
                "-ar",
                "24000",
                "-ac",
                "1",
                "-id3v2_version",
                "3",
                "-metadata",
                "title=SIGMA BOT",
                final_mp3,
            ]
        )

        if result.returncode != 0 or not os.path.exists(final_mp3):
            raise MediaProcessError(f"Gagal memproses audio TTS: {result.stderr}")

        return Path(final_mp3).read_bytes()

    finally:
        for path in temporary_files:
            try:
                os.remove(path)
            except OSError:
                pass


def gambar_ke_webp(raw_bytes: bytes) -> bytes:
    try:
        image = Image.open(io.BytesIO(raw_bytes)).convert("RGBA")
        image.thumbnail((512, 512), Image.Resampling.LANCZOS)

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


def load_font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    """Mencari font sistem di Linux/EndeavourOS dengan fallback aman."""
    kandidat = (
        [
            "/usr/share/fonts/noto/NotoSans-Bold.ttf",
            "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
            "/usr/share/fonts/liberation/LiberationSans-Bold.ttf",
        ]
        if bold
        else [
            "/usr/share/fonts/noto/NotoSans-Regular.ttf",
            "/usr/share/fonts/TTF/DejaVuSans.ttf",
            "/usr/share/fonts/liberation/LiberationSans-Regular.ttf",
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


def kirim_audio_bytes(
    c: NewClient,
    chat,
    audio_bytes: bytes,
    suffix: str,
    ptt: bool,
    event: MessageEv,
) -> None:
    audio_tmp = None
    try:
        with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as f:
            f.write(audio_bytes)
            audio_tmp = f.name

        c.send_audio(chat, audio_tmp, ptt=ptt, quoted=event)
    finally:
        if audio_tmp and os.path.exists(audio_tmp):
            try:
                os.remove(audio_tmp)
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

    text = ekstrak_teks_pesan(message)

    if not text:
        if message.HasField("videoMessage"):
            if maintenance_mode:
                c.reply_message(MAINTENANCE_TEXT, event)
                return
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
        event.Info.MessageSource.IsFromMe
        or sender_user in OWNER_NUMBERS
        or sender_alt in OWNER_NUMBERS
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

    if command in (".tts", "!tts") or command.startswith((".tts ", "!tts ")):
        catat_chat_aktif(chat)
        tts_text = text[4:].strip()
        if not tts_text:
            c.reply_message("Contoh: `.tts halo bro apa kabar`", event)
            return

        if len(tts_text) > 500:
            c.reply_message("Teks TTS terlalu panjang (maksimal 500 karakter).", event)
            return

        try:
            vn_bytes = teks_ke_vn_mp3(tts_text, lang="id")
            kirim_audio_bytes(c, chat, vn_bytes, ".mp3", True, event)
        except Exception as error:
            logger.exception("Gagal membuat VN TTS")
            c.reply_message(f"Gagal membuat Voice Note: {error}", event)
        return

    if command in (".ai", "!ai") or command.startswith((".ai ", "!ai ")):
        catat_chat_aktif(chat)
        question = text[3:].strip()
        target = ambil_target_media(message)

        try:
            if target.HasField("imageMessage"):
                media_bytes = c.download_any(target)
                if len(media_bytes) > 20 * 1024 * 1024:
                    c.reply_message("Ukuran gambar melebihi batas maksimal 20 MB.", event)
                    return
                mime = target.imageMessage.mimetype or "image/jpeg"
                prompt = question or "Jelaskan secara ringkas dan jelas apa yang ada di gambar ini."
                c.reply_message(tanya_ai(prompt, media_bytes=media_bytes, mime_type=mime), event)
                return

            if target.HasField("videoMessage"):
                media_bytes = c.download_any(target)
                if len(media_bytes) > 20 * 1024 * 1024:
                    c.reply_message("Ukuran video melebihi batas maksimal Gemini API (20 MB).", event)
                    return
                mime = target.videoMessage.mimetype or "video/mp4"
                prompt = question or "Jelaskan isi, kejadian, dan suara yang ada di video ini secara ringkas."
                c.reply_message(tanya_ai(prompt, media_bytes=media_bytes, mime_type=mime), event)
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
                c.reply_message(tanya_ai(prompt, media_bytes=media_bytes, mime_type=mime), event)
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
                c.reply_message(
                    tanya_ai(prompt, media_bytes=media_bytes, mime_type="application/pdf"),
                    event,
                )
                return

            if not question:
                c.reply_message(
                    "Contoh:\n"
                    "- `.ai jelaskan cara kerja subnetting`\n"
                    "- Kirim/reply gambar, video, Voice Note, atau file PDF dengan `.ai`",
                    event,
                )
                return

            c.reply_message(tanya_ai(question), event)

        except Exception as error:
            logger.exception("Gagal memproses perintah .ai")
            c.reply_message(f"Gagal memproses permintaan AI: {error}", event)
        return

    if command in (".stiker", ".s", "!stiker", "!s"):
        catat_chat_aktif(chat)
        target = ambil_target_media(message)

        try:
            if target.HasField("imageMessage"):
                c.send_sticker(chat, gambar_ke_webp(c.download_any(target)), quoted=event)
            elif target.HasField("videoMessage"):
                c.send_sticker(chat, video_ke_webp_animasi(c.download_any(target)), quoted=event)
            else:
                c.reply_message("Kirim atau reply gambar/video dengan `.stiker`.", event)
        except Exception as error:
            logger.exception("Gagal membuat stiker")
            c.reply_message(f"Gagal membuat stiker: {error}", event)
        return

    if command in (".jpg", ".toimg", "!jpg", "!toimg"):
        catat_chat_aktif(chat)
        target = ambil_target_media(message)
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
