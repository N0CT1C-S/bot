# SIGMA BOT

Bot WhatsApp berbasis Python menggunakan library [`neonize`](https://github.com/krypton-byte/neonize) yang terintegrasi dengan **Google Gemini API** (dengan rotasi multi-API key otomatis), `ffmpeg`, `yt-dlp`, dan `Pillow` untuk pemrosesan media serta utilitas grup otomatis.

---

## Fitur Utama

### Kecerdasan Buatan & Obrolan
- **`.ai <pertanyaan>`** — Asisten AI multimodal (mendukung input teks, gambar, video, Voice Note/audio, hingga dokumen PDF).
- **`.roast`** — Memberikan komentar roasting receh/sarkas terhadap foto, stiker, atau pesan teks yang di-reply.
- **`.ringkas`** — Merangkum hingga 50 pesan obrolan terakhir di dalam chat/grup secara otomatis.

### Media & Stiker
- **`.stiker` / `.s`** — Mengubah gambar menjadi stiker statis WebP atau video menjadi stiker animasi.
- **`.jpg` / `.toimg`** — Mengonversi stiker yang di-reply kembali menjadi gambar format JPG.
- **`.gif`** — Mengubah video menjadi GIF WhatsApp tanpa suara.
- **`.mp3`** — Mengekstrak audio MP3 dari video yang di-reply (atau kirim video langsung tanpa caption untuk ekstraksi otomatis).
- **`.tts <teks>`** — Mengubah teks menjadi Voice Note (VN) berbahasa Indonesia.

### Downloader Sosial Media & Musik
- **`.dl <link>`** — Mengunduh video dari TikTok, Instagram Reels, atau YouTube Shorts dengan kompresi otomatis sesuai batas ukuran WhatsApp.
- **`.play` / `.ytmp3 <judul/link>`** — Mencari dan mengunduh lagu dari YouTube dalam format MP3.
- **`.spotify` / `.sp <link>`** — Mengunduh lagu dalam format MP3 berdasarkan tautan track Spotify.

### Otomatisasi Grup & Admin
- **Auto Welcome & Goodbye Card** — Membuat gambar kartu sambutan/perpisahan otomatis lengkap dengan foto profil, jumlah anggota, dan *mention* nomor HP saat anggota masuk atau keluar grup.
- **Kontrol Owner (`.mt`, `.on`, `.off`)** — Mengaktifkan mode *maintenance* dengan siaran pemberitahuan otomatis ke chat aktif serta mematikan bot secara aman.

---

## Prasyarat Sistem

Pastikan paket sistem berikut sudah terpasang di lingkungan Linux kamu:
- **Python 3.10+**
- **FFmpeg** (untuk konversi audio, video, GIF, dan stiker animasi)
- **yt-dlp** (untuk mengunduh video dan audio)

Contoh instalasi di Arch Linux / EndeavourOS:
```bash
sudo pacman -S python ffmpeg yt-dlp
