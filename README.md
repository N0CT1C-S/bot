cd /root/sigma-node && cat << 'EOF' > README.md
# SIGMA BOT

WhatsApp bot dengan arsitektur hibrida **Node.js** (`/root/sigma-node/`) sebagai *frontend* WhatsApp & command parser serta **Python** (`/root/sigma-bot/`) sebagai *backend* pemrosesan media, AI, dan konversi dokumen.

## Fitur Utama

- **AI & Interaksi:** `.ai <pertanyaan>`, `.roast`, `.qr <teks/link>`, `.scanqr` / `.readqr`, `.bkp`
- **Audio, Video & Stiker:** `.stiker` / `.s`, `.sa` / `.stikeraudio`, `.jpg` / `.toimg`, `.gif`, `.nobg` / `.removebg`, `.snobg` / `.stikernobg`, `.mp3`, `.dl <link>`, `.play` / `.ytmp3 <judul/link>`, `.spotify` / `.sp <link>`
- **Leaderboard & XP:** `.level` / `.rank`, `.leaderboard` / `.lb`
- **Convert & Dokumen (Maks. 20 MB):** `.topdf` / `.conv pdf`, `.toword` / `.conv docx`, `.toexcel` / `.conv xlsx`, `.zippdf` / `.conv zip`

## Menjalankan Layanan (systemd)

```bash
systemctl status sigmabot.service sigmanode.service --no-pager
systemctl restart sigmabot.service sigmanode.service
