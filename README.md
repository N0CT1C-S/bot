# SIGMA BOT Sound Sticker — corrected install

This version fixes the previous install mistake: `wa-sound-sticker@1.0.0` is not available from the npm registry in the user's environment. It now installs the library directly from its public GitHub repository.

## Linux package manager

The earlier `apt: command not found` indicates this system does not use APT. On Arch Linux, install dependencies with:

```bash
sudo pacman -Syu
sudo pacman -S --needed ffmpeg nodejs npm git
```

If the system is Fedora, openSUSE, or another distribution, use that distribution's package manager instead.

## Install project dependencies

```bash
npm install
cp .env.example .env
npm run check
npm start
```

Node.js >= 20 and FFmpeg/FFprobe are required. Node 26 is above the package's minimum, but if native dependencies fail to build, use Node 22 LTS.

## Usage

- Send a short video with caption `.sa`.
- Or reply to an existing video with `.sa`.
- For a still image: send image with caption `.sa`, then send a voice note or audio file in the same chat within 5 minutes.

The sound sticker uses WhatsApp's special `audioStickerMessage` payload. It is not a normal WebP sticker followed by a separate voice note.

## Important

- Test using a separate WhatsApp linked-device session. Do not run Python and Node bots simultaneously with the same WhatsApp session.
- Keep `auth/` private; never upload it or share QR codes.
- This Node project only implements the sound-sticker workflow; it is not a complete migration of every Python SIGMA BOT feature.
- Sound-sticker playback depends on recipient WhatsApp client support, which is being rolled out gradually.
