import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { execFile as execFileCb } from 'node:child_process';

const execFile = promisify(execFileCb);

export function makeSendStickerAsMp4(deps) {
  const { TEMP_DIR, MAX_SECONDS, downloadToBuffer, detectStickerContainer, probe, safeRemove } = deps;

  async function animatedWebpToMp4(inputPath, outputPath) {
    const dir = await fs.mkdtemp(path.join(TEMP_DIR, 'frames-'));
    try {
      const pyBin = fsSync.existsSync('/root/sigma-bot/venv/bin/python3')
        ? '/root/sigma-bot/venv/bin/python3'
        : 'python3';

      const script = `
import sys, json
from PIL import Image, ImageSequence
src, outdir, limit = sys.argv[1], sys.argv[2], float(sys.argv[3])
im = Image.open(src)
durs, total = [], 0.0
for i, fr in enumerate(ImageSequence.Iterator(im)):
    rgba = fr.convert('RGBA')
    bg = Image.new('RGB', rgba.size, (0, 0, 0))
    bg.paste(rgba, mask=rgba.split()[3])
    w, h = bg.size
    bg = bg.crop((0, 0, w - w % 2, h - h % 2))
    bg.save(f'{outdir}/f{i:05d}.png')
    d = max(int(fr.info.get('duration', 40)), 20) / 1000
    durs.append(d)
    total += d
    if total >= limit:
        break
print(json.dumps(durs))
`;
      const { stdout } = await execFile(pyBin, ['-c', script, inputPath, dir, String(MAX_SECONDS)]);
      const durs = JSON.parse(stdout.trim().split('\n').pop());
      if (!durs.length) throw new Error('Stiker tidak punya frame yang bisa dibaca.');

      const name = (i) => `f${String(i).padStart(5, '0')}.png`;
      const list =
        durs.map((d, i) => `file '${name(i)}'\nduration ${d}`).join('\n') +
        `\nfile '${name(durs.length - 1)}'\n`;
      await fs.writeFile(path.join(dir, 'list.txt'), list);

      await execFile('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'concat', '-safe', '0', '-i', path.join(dir, 'list.txt'),
        '-vsync', 'vfr',
        '-c:v', 'libx264', '-preset', 'veryfast',
        '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an',
        outputPath,
      ]);

      return durs.reduce((a, b) => a + b, 0);
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return async function sendStickerAsMp4(sock, msg, media) {
    if (media?.type !== 'stickerMessage') {
      throw new Error('Reply stiker video dengan .mp4 atau .tovideo.');
    }

    const stickerBuffer = await downloadToBuffer(sock, msg.key, media);
    const inputExt = detectStickerContainer(stickerBuffer);
    if (!inputExt) {
      throw new Error('Data stiker tidak valid. Kirim ulang stiker lalu coba lagi.');
    }

    const inputPath = path.join(TEMP_DIR, `${crypto.randomUUID()}${inputExt}`);
    const outputPath = path.join(TEMP_DIR, `${crypto.randomUUID()}.mp4`);
    await fs.writeFile(inputPath, stickerBuffer);

    try {
      let seconds = 0;
      let hasAudio = false;

      if (inputExt === '.webp') {
        seconds = await animatedWebpToMp4(inputPath, outputPath);
      } else {
        const info = await probe(inputPath);
        seconds = Number(info.format?.duration || 0) || MAX_SECONDS;
        if (seconds > MAX_SECONDS) {
          throw new Error(`Stiker ${seconds.toFixed(1)} detik. Maksimal ${MAX_SECONDS} detik.`);
        }
        hasAudio = (info.streams || []).some((s) => s.codec_type === 'audio');

        await execFile('ffmpeg', [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-i', inputPath,
          '-map', '0:v:0', ...(hasAudio ? ['-map', '0:a:0'] : []),
          '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
          '-c:v', 'libx264', '-preset', 'veryfast',
          ...(hasAudio ? ['-c:a', 'aac', '-b:a', '128k'] : ['-an']),
          '-movflags', '+faststart', '-t', String(MAX_SECONDS),
          outputPath,
        ]);
      }

      const output = await fs.readFile(outputPath);
      await sock.sendMessage(
        msg.key.remoteJid,
        {
          video: output,
          mimetype: 'video/mp4',
          fileName: 'stiker.mp4',
          caption: `Stiker diubah menjadi MP4 ${hasAudio ? 'dengan' : 'tanpa'} suara (${seconds.toFixed(1)} detik).`,
        },
        { quoted: msg }
      );
    } finally {
      await safeRemove(inputPath, outputPath);
    }
  };
}
