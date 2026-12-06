// import qrcode from 'qrcode-terminal';
import 'dotenv/config';

import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys';

import pino from 'pino';
import { sendSoundSticker } from 'wa-sound-sticker';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const ACTIVE_CHATS_FILE = '/root/sigma-node/active_chats.json';
let maintenanceMode = false;

function loadActiveChats() {
  try {
    if (fsSync.existsSync(ACTIVE_CHATS_FILE)) {
      return new Set(JSON.parse(fsSync.readFileSync(ACTIVE_CHATS_FILE, 'utf-8')));
    }
  } catch {}
  return new Set();
}

const activeChats = loadActiveChats();

function catatChatAktif(jid) {
  if (!jid || jid === 'status@broadcast') return;
  if (!activeChats.has(jid)) {
    activeChats.add(jid);
    try {
      fsSync.writeFileSync(ACTIVE_CHATS_FILE, JSON.stringify([...activeChats], null, 2));
    } catch {}
  }
}

async function broadcastMaintenance(sock) {
  const teksMt = '*SIGMA BOT — MAINTENANCE*\n\nBot sedang dalam mode perbaikan sementara.';
  for (const targetJid of activeChats) {
    try {
      await sock.sendMessage(targetJid, { text: teksMt });
    } catch {}
  }
}

const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
});

const PY_API = process.env.PY_API_URL || 'http://127.0.0.1:5000';
const COMMAND = (process.env.COMMAND || '.sa').toLowerCase();
const PACK = process.env.STICKER_PACK || 'SIGMA BOT';
const AUTHOR = process.env.STICKER_AUTHOR || 'SIGMA BOT';
const MAX_SECONDS = Number(process.env.MAX_MEDIA_SECONDS || 60);
const PAIR_TIMEOUT_MS = Number(process.env.PAIR_TIMEOUT_MS || 300000);

const AUTH_DIR = path.resolve('auth');
const TEMP_DIR = path.join(os.tmpdir(), 'sigma-sound-sticker');

await fs.mkdir(TEMP_DIR, { recursive: true });

const pendingVisuals = new Map();
let botActive = true;
const botSentIds = new Set();

const BANNED_FILE = '/root/sigma-node/banned_users.json';
let bannedSet = new Set();
try {
  if (fsSync.existsSync(BANNED_FILE)) {
    const arr = JSON.parse(fsSync.readFileSync(BANNED_FILE, 'utf-8'));
    if (Array.isArray(arr)) bannedSet = new Set(arr.map(x => String(x).replace(/[^0-9]/g, '')).filter(Boolean));
  }
} catch {}

function simpanBannedSet() {
  try {
    fsSync.writeFileSync(BANNED_FILE, JSON.stringify([...bannedSet], null, 2));
  } catch {}
}

function ekstrakTargetNum(msg, quoted, text) {
  const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
  if (mentioned.length > 0) {
    const num = String(mentioned[0]).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
    if (num) return num;
  }
  if (quoted?.key) {
    const qRaw = quoted.key.participantAlt || quoted.key.participant || quoted.key.remoteJid || '';
    const num = String(qRaw).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
    if (num) return num;
  }
  const argMatch = text.replace(/^[.!\/]?un?ban(?:_user)?s*/i, '').match(/([0-9]{7,16})/);
  return argMatch ? argMatch[1] : '';
}

const LEVELS_FILE = '/root/sigma-node/levels.json';
const xpCooldowns = new Map();
let levelDb = {};
try {
  if (fsSync.existsSync(LEVELS_FILE)) {
    levelDb = JSON.parse(fsSync.readFileSync(LEVELS_FILE, 'utf-8'));
  }
} catch {}

let saveLevelTimer = null;
function simpanLevelDb() {
  if (saveLevelTimer) return;
  saveLevelTimer = setTimeout(() => {
    saveLevelTimer = null;
    try {
      fsSync.writeFileSync(LEVELS_FILE, JSON.stringify(levelDb, null, 2));
    } catch {}
  }, 3000);
}

function xpUntukLevel(lvl) {
  return 100 + (lvl - 1) * 50;
}

function buatProgressBar(current, max, len = 12) {
  const ratio = Math.max(0, Math.min(1, max > 0 ? current / max : 0));
  const filled = Math.round(ratio * len);
  return '█'.repeat(filled) + '░'.repeat(len - filled);
}

function normalisasiUser(jidRaw) {
  if (!jidRaw) return '';
  const [user, server] = jidRaw.split('@');
  return `${user.split(':')[0]}@${server || 's.whatsapp.net'}`;
}

async function prosesXpChat(sock, msg, jid) {
  if (msg.key.fromMe) return;
  const rawSender = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
  const userJid = normalisasiUser(rawSender);
  if (!userJid || userJid.endsWith('@g.us')) return;

  const cdKey = `${jid}:${userJid}`;
  const now = Date.now();
  if (now - (xpCooldowns.get(cdKey) || 0) < 20000) return;
  xpCooldowns.set(cdKey, now);

  if (!levelDb[jid]) levelDb[jid] = {};
  const u = levelDb[jid][userJid] || { xp: 0, level: 1, totalXp: 0, msgs: 0, name: '' };
  if (msg.pushName) u.name = msg.pushName;

  const gain = Math.floor(Math.random() * 11) + 15;
  u.xp += gain;
  u.totalXp += gain;
  u.msgs += 1;

  let naik = false;
  while (u.xp >= xpUntukLevel(u.level)) {
    u.xp -= xpUntukLevel(u.level);
    u.level += 1;
    naik = true;
  }

  levelDb[jid][userJid] = u;
  simpanLevelDb();

  if (naik) {
    const num = userJid.split('@')[0];
    const bar = buatProgressBar(u.xp, xpUntukLevel(u.level));
    await sock.sendMessage(
      jid,
      {
        text: `*LEVEL UP!*
Selamat @${num}, kamu naik ke *Level ${u.level}*!
[${bar}] ${u.xp}/${xpUntukLevel(u.level)} XP`,
        mentions: [userJid],
      },
      { quoted: msg }
    ).catch(() => {});
  }
}

const MENU_TEXT = `*SIGMA BOT*

*Daftar Perintah:*
- \`.menu\` — Menampilkan daftar perintah
- \`.ai <pertanyaan>\` — Tanya AI (teks, gambar, video, PDF, atau reply VN)
- \`.roast\` — Roasting foto, stiker, atau chat yang di-reply
- \`.stiker\` / \`.s\` — Ubah gambar atau video menjadi stiker
- \`.sa\` / \`.stikeraudio\` — Buat stiker bersuara (gambar + audio/VN atau video)
- \`.qr <teks/link>\` — Buat gambar QR Code
- \`.scanqr\` / \`.readqr\` — Baca isi QR Code dari gambar/stiker
- \`.bkp\` — video piral 4detik

*Lagu/audio & video*
- \`.gif\` — Ubah video menjadi GIF tanpa suara
- \`.dl <link>\` — Download video TikTok, IG Reels, atau YT Shorts
- \`.spotify\` / \`.sp <link>\` — Download lagu MP3 dari link Spotify
- \`.mp3\` — Ekstrak audio MP3 dari video yang di-reply
- \`.play\` / \`.ytmp3 <judul/link>\` — Cari & download lagu MP3 dari YouTube

*Nobg & jpg:*
- \`.nobg\` / \`.removebg\` — Hapus background foto menjadi PNG transparan
- \`.snobg\` / \`.stikernobg\` — Hapus background foto langsung jadi stiker
- \`.jpg\` / \`.toimg\` — Ubah stiker yang di-reply menjadi gambar JPG

*Leaderboard & XP:*
- \`.level\` / \`.rank\` — Cek level, XP, dan peringkat chat kamu
- \`.leaderboard\` / \`.lb\` — Lihat Top 10 member paling aktif di chat ini

*Convert:*
- \`.topdf\` / \`.conv pdf\` — Ubah dokumen ke PDF
- \`.toword\` / \`.conv docx\` — Ubah PDF/ZIP ke Word (.docx)
- \`.toexcel\` / \`.conv xlsx\` — Ubah PDF/ZIP ke Excel (.xlsx)
- \`.zippdf\` / \`.conv zip\` — Kompres PDF ke ZIP atau ekstrak ZIP ke PDF`;

async function callPython(endpoint, payload) {
  const res = await fetch(`${PY_API}${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.detail || `Python API error (${res.status})`);
  }
  return data;
}

async function execFile(file, args, options = {}) {
  const child = spawn(file, args, {
    ...options,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';

  child.stdout.on('data', data => {
    stdout += data.toString();
  });

  child.stderr.on('data', data => {
    stderr += data.toString();
  });

  return new Promise((resolve, reject) => {
    child.on('error', reject);

    child.on('close', code => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(stderr || `${file} exited with code ${code}`));
      }
    });
  });
}

async function kirimKartuGrup(sock, id, userJid, authorJid, action) {
  try {
    const meta = await sock.groupMetadata(id).catch(() => null);
    const groupName = meta?.subject || 'Grup WhatsApp';
    const memberCount = meta?.participants?.length || 0;

    const dlTemp = async (targets, fileOut) => {
      const list = Array.isArray(targets) ? targets.filter(Boolean) : [targets].filter(Boolean);
      for (const jidTarget of list) {
        try {
          const url = await Promise.race([
            sock.profilePictureUrl(jidTarget, 'image'),
            new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000)),
          ]);
          if (!url) continue;
          const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
          if (!res.ok) continue;
          fsSync.writeFileSync(fileOut, Buffer.from(await res.arrayBuffer()));
          return fileOut;
        } catch {}
      }
      return 'none';
    };

    const memberMeta = meta?.participants?.find(m => m.id === userJid || m.phoneNumber === userJid || m.lid === userJid);
    const ppCandidates = [userJid, memberMeta?.phoneNumber, memberMeta?.id, memberMeta?.lid];
    const bgPath = await dlTemp([id], '/tmp/wc_bg.jpg');
    const ppPath = await dlTemp(ppCandidates, '/tmp/wc_pp.jpg');
    const num = userJid.split('@')[0].split(':')[0];

    const authorMeta = meta?.participants?.find(m => m.id === authorJid || m.lid === authorJid);
    const authorReal = authorMeta?.phoneNumber || authorJid || '';
    const authorNum = authorReal ? authorReal.split('@')[0].split(':')[0] : '';
    const mentions = [userJid, ...(authorReal && authorReal !== userJid ? [authorReal] : [])];

    const isAdd = action === 'add';
    const header = isAdd ? `*Welcome to ${groupName}*` : `*Goodbye from ${groupName}*`;
    const infoAdmin = authorNum
      ? (isAdd ? `@${num} ditambahkan oleh @${authorNum}` : `@${num} dikeluarkan oleh @${authorNum}`)
      : (isAdd ? `@${num} bergabung ke grup` : `@${num} keluar dari grup`);
    const caption = `${header}\n${infoAdmin}\n\n_Ditenagai oleh SIGMA BOT_`;

    let thumbBuf = null;
    try {
      const pyBin = fsSync.existsSync('/root/sigma-bot/venv/bin/python3')
        ? '/root/sigma-bot/venv/bin/python3'
        : 'python3';
      const cardPath = '/tmp/wc_card.jpg';
      execFileSync(
        pyBin,
        [
          '/root/sigma-node/make_welcome.py',
          action,
          groupName,
          String(memberCount),
          ppPath,
          bgPath,
          cardPath,
        ],
        { timeout: 8000 }
      );
      thumbBuf = fsSync.readFileSync(cardPath);
    } catch (e) {
      console.error('Gagal render banner:', e.message);
    }

    if (thumbBuf) {
      await sock.sendMessage(id, { image: thumbBuf, caption, mentions });
    } else {
      await sock.sendMessage(id, { text: caption, mentions });
    }
    console.log('KARTU_GRUP_SUKSES:', action, num);
  } catch (err) {
    console.error('Error kirimKartuGrup:', err);
  }
}

function unwrapMessage(message) {
  let m = message;

  while (
    m?.ephemeralMessage?.message ||
    m?.viewOnceMessage?.message ||
    m?.viewOnceMessageV2?.message ||
    m?.documentWithCaptionMessage?.message
  ) {
    m =
      m.ephemeralMessage?.message ||
      m.viewOnceMessage?.message ||
      m.viewOnceMessageV2?.message ||
      m.documentWithCaptionMessage?.message;
  }

  return m || {};
}

function getText(message) {
  const m = unwrapMessage(message);

  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  ).trim();
}

function getQuotedInfo(message, remoteJid) {
  const m = unwrapMessage(message);

  const context =
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.audioMessage?.contextInfo ||
    m.documentMessage?.contextInfo;

  if (!context?.quotedMessage || !context?.stanzaId) {
    return null;
  }

  return {
    message: unwrapMessage(context.quotedMessage),
    key: {
      remoteJid,
      id: context.stanzaId,
      participant: context.participant,
      fromMe: false,
    },
  };
}

function findMedia(message) {
  const m = unwrapMessage(message);

  for (const key of [
    'videoMessage',
    'imageMessage',
    'audioMessage',
    'documentMessage',
    'stickerMessage',
  ]) {
    if (m[key]) {
      return {
        type: key,
        content: m[key],
        message: m,
      };
    }
  }

  return null;
}

function mimeExt(mime = '') {
  const map = {
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
    'video/webm': '.webm',
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'audio/ogg': '.ogg',
    'audio/opus': '.ogg',
    'audio/mpeg': '.mp3',
    'audio/mp4': '.m4a',
    'audio/aac': '.aac',
    'audio/wav': '.wav',
    'audio/x-wav': '.wav',
    'audio/flac': '.flac',
  };

  return map[mime.split(';')[0].toLowerCase()] || '';
}

async function probe(file) {
  const { stdout } = await execFile('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration:stream=codec_type',
    '-of', 'json',
    file,
  ]);

  return JSON.parse(stdout);
}

async function validateDuration(file, label = 'Media') {
  const info = await probe(file);
  const seconds = Number(info.format?.duration || 0);

  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`${label} tidak memiliki durasi yang bisa dibaca.`);
  }

  if (seconds > MAX_SECONDS) {
    throw new Error(
      `${label} ${seconds.toFixed(1)} detik. Maksimal ${MAX_SECONDS} detik.`
    );
  }

  return {
    seconds,
    streams: info.streams || [],
  };
}

async function downloadToBuffer(sock, msgKey, media) {
  const buffer = await downloadMediaMessage(
    {
      key: msgKey,
      message: media.message,
    },
    'buffer',
    {},
    {
      logger,
      reuploadRequest: sock.updateMediaMessage,
    }
  );

  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Media gagal diunduh atau file kosong.');
  }

  return buffer;
}

async function downloadToFile(sock, msg, media, ext) {
  const buffer = await downloadToBuffer(sock, msg.key, media);
  const filename = `${crypto.randomUUID()}${ext || '.bin'}`;
  const file = path.join(TEMP_DIR, filename);

  await fs.writeFile(file, buffer);

  return file;
}

async function safeRemove(...files) {
  await Promise.all(
    files
      .filter(Boolean)
      .map(file => fs.rm(file, { force: true }).catch(() => {}))
  );
}

function senderId(msg) {
  return msg.key.participant || msg.key.remoteJid;
}

function sessionKey(msg) {
  return `${msg.key.remoteJid}:${senderId(msg)}`;
}

async function sendFromVideo(sock, msg, media) {
  const videoPath = await downloadToFile(sock, msg, media, '.mp4');

  try {
    const { seconds, streams } = await validateDuration(videoPath, 'Video');

    if (!streams.some(stream => stream.codec_type === 'audio')) {
      throw new Error(
        'Video tidak memiliki audio. Gunakan video bersuara atau gambar + audio.'
      );
    }

    await sendSoundSticker(sock, msg.key.remoteJid, {
      filePath: videoPath,
      useVideoAudio: true,
      fit: 'cover',
      packName: PACK,
      publisher: AUTHOR,
      emojis: ['🔊'],
    });

    logger.info({ seconds, jid: msg.key.remoteJid }, 'Sound sticker dari video terkirim');
  } finally {
    await safeRemove(videoPath);
  }
}

async function sendFromImageAndAudio(sock, msg, imagePath, audioMedia) {
  const audioPath = await downloadToFile(
    sock,
    msg,
    audioMedia,
    mimeExt(audioMedia.content.mimetype) || '.ogg'
  );

  try {
    await validateDuration(audioPath, 'Audio');

    await sendSoundSticker(sock, msg.key.remoteJid, {
      filePath: imagePath,
      audioPath,
      fit: 'cover',
      packName: PACK,
      publisher: AUTHOR,
      emojis: ['🔊'],
    });

    logger.info({ jid: msg.key.remoteJid }, 'Sound sticker dari gambar + audio terkirim');
  } finally {
    await safeRemove(audioPath, imagePath);
  }
}

async function handleMessage(sock, msg) {
  if (!msg.message) return;
  if (msg.key.fromMe && botSentIds.has(msg.key.id)) return;
  if (msg.key.fromMe) {
    const selfText = getText(msg.message);
    if (!selfText.startsWith('.')) return;
  }

  const jid = msg.key.remoteJid;
  if (!jid || jid === 'status@broadcast') return;

  const text = getText(msg.message);
  const cmd = text.toLowerCase();
  const media = findMedia(msg.message);
  const quoted = getQuotedInfo(msg.message, jid);
  const quotedMedia = quoted ? findMedia(quoted.message) : null;
  const targetMedia = quotedMedia || media;
  const targetKey = quotedMedia ? quoted.key : msg.key;
  const key = sessionKey(msg);

  try {
    if (!botActive) return;

    await prosesXpChat(sock, msg, jid);

    if (cmd === '.ping') {
      const py = await fetch(`${PY_API}/openapi.json`).then(r => r.ok ? 'ONLINE' : 'ERROR').catch(() => 'OFFLINE');
      await sock.sendMessage(jid, { text: `*STATUS HYBRID:*
- Node.js WA: ONLINE
- Python Bridge: ${py}` }, { quoted: msg });
      return;
    }

    const allIds = [msg?.key?.remoteJid, msg?.key?.remoteJidAlt, msg?.key?.participant, msg?.key?.participantAlt]
      .filter(Boolean)
      .map(s => s.split('@')[0].split(':')[0]);
    const myIds = [process.env.OWNER_ID || '', '95791309975570', sock?.user?.id, sock?.user?.lid]
      .filter(Boolean)
      .map(s => s.split('@')[0].split(':')[0]);
    const isOwner = Boolean(msg?.key?.fromMe || allIds.some(id => myIds.includes(id)));
    const protectedIds = [
      process.env.OWNER_ID || '',
      "95791309975570",
      process.env.PROTECTED_ID || '',
      "25379683172386",
      ...myIds,
      sock?.user?.id,
      sock?.user?.lid,
    ]
      .filter(Boolean)
      .map(s => String(s).split("@")[0].split(":")[0].replace(/[^0-9]/g, ""))
      .filter(Boolean);

    const senderIds = [
      msg?.key?.participant,
      msg?.key?.participantAlt,
      msg?.key?.remoteJid,
      msg?.key?.remoteJidAlt,
    ]
      .filter(Boolean)
      .map(s => String(s).split("@")[0].split(":")[0].replace(/[^0-9]/g, ""))
      .filter(Boolean);

    const isBannedSender = senderIds.some(id => bannedSet.has(id)) && !senderIds.some(id => protectedIds.includes(id));
    if (isBannedSender) {
      return;
    }

    async function kumpulkanTargetIds(sock, jid, msg, quoted, text) {
      const ids = new Set();
      const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
      for (const m of mentioned) {
        const clean = String(m).split("@")[0].split(":")[0].replace(/[^0-9]/g, "");
        if (clean) ids.add(clean);
      }
      if (quoted?.key) {
        for (const raw of [quoted.key.participant, quoted.key.participantAlt, quoted.key.remoteJid]) {
          if (!raw) continue;
          const clean = String(raw).split("@")[0].split(":")[0].replace(/[^0-9]/g, "");
          if (clean) ids.add(clean);
        }
      }
      const argMatch = text.replace(/^[.!\/]?un?ban(?:_user)?\s*/i, "").match(/([0-9]{7,16})/);
      if (argMatch?.[1]) ids.add(argMatch[1]);

      if (jid.endsWith("@g.us") && ids.size > 0) {
        try {
          const meta = await sock.groupMetadata(jid);
          for (const part of meta?.participants || []) {
            const pIds = [part.id, part.lid, part.phoneNumber]
              .filter(Boolean)
              .map(x => String(x).split("@")[0].split(":")[0].replace(/[^0-9]/g, ""));
            if (pIds.some(x => ids.has(x))) {
              for (const x of pIds) if (x) ids.add(x);
            }
          }
        } catch {}
      }
      return [...ids];
    }

    if (cmd === ".ban" || cmd.startsWith(".ban ") || cmd === "!ban" || cmd.startsWith("!ban ")) {
      if (!isOwner && !senderIds.some(id => protectedIds.includes(id))) {
        await sock.sendMessage(jid, { text: "Perintah ini khusus owner bot." }, { quoted: msg });
        return;
      }
      const targetIds = await kumpulkanTargetIds(sock, jid, msg, quoted, text);
      const filteredIds = targetIds.filter(id => !protectedIds.includes(id));
      if (!filteredIds.length) {
        await sock.sendMessage(
          jid,
          { text: "Tag target, reply pesannya, atau sertakan nomor.\nContoh: \`.ban @user\` atau reply chat lalu ketik \`.ban\`" },
          { quoted: msg }
        );
        return;
      }
      for (const id of filteredIds) bannedSet.add(id);
      simpanBannedSet();
      const primaryId = filteredIds[0];
      await sock.sendMessage(
        jid,
        {
          text: `User @${primaryId} berhasil di-*ban* dari bot.`,
          mentions: [`${primaryId}@s.whatsapp.net`],
        },
        { quoted: msg }
      );
      return;
    }

    if (cmd === ".unban" || cmd.startsWith(".unban ") || cmd === "!unban" || cmd.startsWith("!unban ")) {
      if (!isOwner && !senderIds.some(id => protectedIds.includes(id))) {
        await sock.sendMessage(jid, { text: "Perintah ini khusus owner bot." }, { quoted: msg });
        return;
      }
      const targetIds = await kumpulkanTargetIds(sock, jid, msg, quoted, text);
      if (!targetIds.length) {
        await sock.sendMessage(
          jid,
          { text: "Tag target, reply pesannya, atau sertakan nomor.\nContoh: \`.unban @user\`" },
          { quoted: msg }
        );
        return;
      }
      for (const id of targetIds) bannedSet.delete(id);
      simpanBannedSet();
      const primaryId = targetIds[0];
      await sock.sendMessage(
        jid,
        {
          text: `Status ban @${primaryId} telah dicabut.`,
          mentions: [`${primaryId}@s.whatsapp.net`],
        },
        { quoted: msg }
      );
      return;
    }

    if (cmd === ".banlist") {
      if (!isOwner && !senderIds.some(id => protectedIds.includes(id))) return;
      const list = [...bannedSet];
      await sock.sendMessage(
        jid,
        {
          text: list.length
            ? `*DAFTAR USER DI-BAN*\n${list.map((n, i) => `${i + 1}. ${n}`).join("\n")}`
            : "Belum ada user yang di-ban.",
        },
        { quoted: msg }
      );
      return;
    }

    if (cmd === '.ban' || cmd.startsWith('.ban ') || cmd === '!ban' || cmd.startsWith('!ban ')) {
      if (!isOwner) {
        await sock.sendMessage(jid, { text: 'Perintah ini khusus owner bot.' }, { quoted: msg });
        return;
      }
      const targetNum = ekstrakTargetNum(msg, quoted, text);
      if (!targetNum) {
        await sock.sendMessage(
          jid,
          { text: 'Tag target, reply pesannya, atau sertakan nomor.\nContoh: \`.ban @user\` atau reply chat lalu ketik \`.ban\`' },
          { quoted: msg }
        );
        return;
      }
      if (myIds.includes(targetNum)) {
        await sock.sendMessage(jid, { text: 'Tidak bisa mem-ban bot/owner sendiri.' }, { quoted: msg });
        return;
      }
      bannedSet.add(targetNum);
      simpanBannedSet();
      await sock.sendMessage(
        jid,
        {
          text: `User @${targetNum} berhasil di-*ban* dari bot.`,
          mentions: [`${targetNum}@s.whatsapp.net`],
        },
        { quoted: msg }
      );
      return;
    }

    if (cmd === '.unban' || cmd.startsWith('.unban ') || cmd === '!unban' || cmd.startsWith('!unban ')) {
      if (!isOwner) {
        await sock.sendMessage(jid, { text: 'Perintah ini khusus owner bot.' }, { quoted: msg });
        return;
      }
      const targetNum = ekstrakTargetNum(msg, quoted, text);
      if (!targetNum) {
        await sock.sendMessage(
          jid,
          { text: 'Tag target, reply pesannya, atau sertakan nomor.\nContoh: \`.unban @user\`' },
          { quoted: msg }
        );
        return;
      }
      bannedSet.delete(targetNum);
      simpanBannedSet();
      await sock.sendMessage(
        jid,
        {
          text: `Status ban @${targetNum} telah dicabut.`,
          mentions: [`${targetNum}@s.whatsapp.net`],
        },
        { quoted: msg }
      );
      return;
    }

    if (cmd === '.banlist') {
      if (!isOwner) return;
      const list = [...bannedSet];
      await sock.sendMessage(
        jid,
        {
          text: list.length
            ? `*DAFTAR USER DI-BAN*\n${list.map((n, i) => `${i + 1}. @${n}`).join('\n')}`
            : 'Belum ada user yang di-ban.',
          mentions: list.map(n => `${n}@s.whatsapp.net`),
        },
        { quoted: msg }
      );
      return;
    }

    if (
      cmd === '.setlevel' || cmd.startsWith('.setlevel') ||
      cmd === '.resetxp' || cmd.startsWith('.resetxp')
    ) {
      if (!isOwner) {
        return;
      }

      if (!levelDb[jid]) levelDb[jid] = {};
      const groupData = levelD[jid];
    
      const isReset = cmd === 'resetxp' || cmd.startsWith('.reseetxp');
      const argsText = text.replace(/^\.(?:setlevel|resetxp)\s*/i, '').trim();

      if (isReset && /^all$/i.test(argsText)) {
        levelDb[jid] = {};
        simpanLevelDb();
        await sock.sendMessage(
          jid,
          { text: '*RESET XP ALL*\nSeluruh data level & XP di chat ini berhasil direset ke Level 1 (0 XP).' },
          { quoted: msg }
        );
        return;
      }

      const mentionedJid = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid?.[0];
      const quotedSender = quoted?.key?.participantAlt || quoted?.key?.participant || quoted?.key?.remoteJid;
      const numMatch = argsText.match(/\b([0-9]{7,16})\b/);

      let targetJid = '';
      if (mentionedJid) {
        targetJid = normalisasiUser(mentionedJid);
      } else if (quotedSender) {
        targetJid = normalisasiUser(quotedSender);
      } else if (numMatch[1]) {
        targetJid = `${numMatch[1]}@s.whatsapp.net`;
      } else {
        targetJid = normalisasiUser(msg.key.participantAlt || msg,key,participant || msg.key.remoteJid);
      }
      if(!targetJid) {
        await sock.sendMessage(jid, { text: 'Target user tidak ditemukan.' }, { quoted: msg });
        return;
      }
      const targetNum = targetJid.split('@')[0];
      const existing = groupData[targetJid] || { xp: 0, level: 1, totalXp: 0, msgs: 0, name: '' };

      if (isReset) {
        groupData[targetJid] = {
          ...existing,
          xp: 0,
          level: 1,
          totalXp: 0,
        };
        levelDb[jid] = groupData;
        simpanLevelDb();

        await sock.sendMessage(
          jid,
          {
            text: `*RESET XP*\nXP & level @${targetNum} direset menjadi *Level 1* (0 XP).`,
            mentions: [targetJid],
          },
          { quoted: msg }
        );
        return;
      }

      const numsInArgs = argsText.match(/\b([0-9]+)\b/g) || [];
      const levelArg = numsInArgs[0] ? Math.max(1, Number(numsInArgs[0])) : null;
      if (!levelArg) {
        await sock.sendMessage(
          jid,
          {
            text: 'Format: `.setlevel <level> [xp] [@user/reply/nomor]`\nContoh: `.setlevel 25 @user` atau `.setlevel 10 50`',
          },
          { quoted: msg }
        );
        return;
      }

      const xpArg = numsInArgs[1] !== undefined
        ? Math.max(0, Math.min(Number(numsInArgs[1]), xpUntukLevel(levelArg) - 1))
        : 0;

      let totalXpBaru = xpArg;
      for (let l = 1; l < levelArg; l++) {
        totalXpBaru += xpUntukLevel(l);
      }

      groupData[targetJid] = {
        ...existing,
        level: levelArg,
        xp: xpArg,
        totalXp: totalXpBaru,
      };
      levelDb[jid] = groupData;
      simpanLevelDb();

      await sock.sendMessage(
        jid,
        {
          text: `*SET LEVEL*\nLevel @${targetNum} diatur ke *Level ${levelArg}* (${xpArg}/${xpUntukLevel(levelArg)} XP, Total ${totalXpBaru} XP).`,
          mentions: [targetJid],
        },
        { quoted: msg }
      );
      return;
    }

    catatChatAktif(jid);

    if (isOwner) {
      if (cmd === '.mt' || cmd === '!mt') {
        maintenanceMode = true;
        await broadcastMaintenance(sock);
        await sock.sendMessage(jid, { text: '*SIGMA BOT DALAM MAINTENANCE*' }, { quoted: msg });
        return;
      }
      if (cmd === '.on' || cmd === '!on') {
        maintenanceMode = false;
        await sock.sendMessage(jid, { text: '*SIGMA BOT* kembali aktif dan siap digunakan!' }, { quoted: msg });
        return;
      }
      if (cmd === '.off' || cmd === '.matikan' || cmd === '!off') {
        maintenanceMode = true;
        await sock.sendMessage(jid, { text: '*SIGMA BOT DALAM MAINTENANCE*' }, { quoted: msg });
        return;
      }
    }

    if (maintenanceMode && (cmd.startsWith('.') || cmd.startsWith('!'))) {
      await sock.sendMessage(
        jid,
        { text: '*SIGMA BOT — MAINTENANCE*\n\nBot sedang dalam maintenance sementara.' },
        { quoted: msg }
      );
      return;
    }

    if (cmd === '.bkp') {
      const candidates = [
        '/root/sigma-bot/prank.mp4',
        '/root/sigma-bot/media/prank.mp4',
        '/root/sigma-node/prank.mp4',
      ];
      const videoPath = candidates.find(f => fsSync.existsSync(f));
      if (!videoPath) {
        await sock.sendMessage(
          jid,
          { text: 'File video prank (`prank.mp4`) belum ditemukan di VPS. Upload dulu ke `/root/sigma-bot/prank.mp4`.' },
          { quoted: msg }
        );
        return;
      }
      await sock.sendMessage(
        jid,
        { video: fsSync.readFileSync(videoPath), caption: '' },
        { quoted: msg }
      );
      return;
    }

    if (cmd === '.level' || cmd === '.rank') {
      const targetRaw = quoted?.key?.participantAlt || quoted?.key?.participant || msg.message?.extendedTextMessage?.contextInfo?.mentionedJid?.[0] || msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
      const targetJid = normalisasiUser(targetRaw);
      const groupData = levelDb[jid] || {};
      const u = groupData[targetJid] || { xp: 0, level: 1, totalXp: 0, msgs: 0, name: '' };
      const sorted = Object.entries(groupData).sort((a, b) => b[1].totalXp - a[1].totalXp);
      const rankIdx = sorted.findIndex(([k]) => k === targetJid);
      const rankNum = rankIdx >= 0 ? String(rankIdx + 1) : '-';
      const need = xpUntukLevel(u.level);
      const num = targetJid.split('@')[0];
      const displayUser = u.name || (targetJid === normalisasiUser(msg.key.participantAlt || msg.key.participant || msg.key.remoteJid) ? msg.pushName : '') || num;

      let ppFile = 'none';
      try {
        const ppUrl = await Promise.race([
          sock.profilePictureUrl(targetJid, 'image'),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 3500)),
        ]);
        if (ppUrl) {
          const r = await fetch(ppUrl, { signal: AbortSignal.timeout(3500) });
          if (r.ok) {
            ppFile = `/tmp/rank_pp_${num}.jpg`;
            fsSync.writeFileSync(ppFile, Buffer.from(await r.arrayBuffer()));
          }
        }
      } catch {}

      const cardOut = `/tmp/rank_card_${num}.jpg`;
      try {
        const pyBin = fsSync.existsSync('/root/sigma-bot/venv/bin/python3')
          ? '/root/sigma-bot/venv/bin/python3'
          : 'python3';
        execFileSync(
          pyBin,
          [
            '/root/sigma-node/make_rank.py',
            displayUser,
            String(u.level),
            String(u.xp),
            String(need),
            rankNum,
            ppFile,
            cardOut,
          ],
          { timeout: 5000 }
        );
        await sock.sendMessage(
          jid,
          {
            image: fsSync.readFileSync(cardOut),
            caption: `*Rank #${rankNum}* • @${num} (Level ${u.level})`,
            mentions: [targetJid],
          },
          { quoted: msg }
        );
      } catch {
        const bar = buatProgressBar(u.xp, need);
        await sock.sendMessage(
          jid,
          {
            text: `*STATISTIK LEVEL*
User: @${num}
Rank: *#${rankNum}* | Level: *${u.level}*
XP: ${u.xp} / ${need}
[${bar}]`,
            mentions: [targetJid],
          },
          { quoted: msg }
        );
      }
      return;
    }

    if (cmd === '.leaderboard' || cmd === '.lb') {
      const groupData = levelDb[jid] || {};
      const sorted = Object.entries(groupData)
        .sort((a, b) => b[1].totalXp - a[1].totalXp)
        .slice(0, 10);
      if (!sorted.length) {
        await sock.sendMessage(jid, { text: 'Belum ada data XP di chat ini. Mulai ngobrol dulu!' }, { quoted: msg });
        return;
      }

      let boardTitle = 'SIGMA LEADERBOARD';
      if (jid.endsWith('@g.us')) {
        const meta = await sock.groupMetadata(jid).catch(() => null);
        if (meta?.subject) boardTitle = meta.subject;
      }

      const mentions = [];
      const rows = [];
      for (const [uJid, u] of sorted) {
        mentions.push(uJid);
        const num = uJid.split('@')[0];
        let ppFile = 'none';
        try {
          const ppUrl = await Promise.race([
            sock.profilePictureUrl(uJid, 'image'),
            new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 2500)),
          ]);
          if (ppUrl) {
            const r = await fetch(ppUrl, { signal: AbortSignal.timeout(2500) });
            if (r.ok) {
              ppFile = `/tmp/lb_pp_${num}.jpg`;
              fsSync.writeFileSync(ppFile, Buffer.from(await r.arrayBuffer()));
            }
          }
        } catch {}

        rows.push({
          name: u.name || num,
          level: u.level,
          xp: u.xp,
          need: xpUntukLevel(u.level),
          pp: ppFile,
        });
      }

      const jsonPath = '/tmp/lb_data.json';
      const cardOut = '/tmp/lb_card.jpg';
      fsSync.writeFileSync(jsonPath, JSON.stringify(rows));

      try {
        const pyBin = fsSync.existsSync('/root/sigma-bot/venv/bin/python3')
          ? '/root/sigma-bot/venv/bin/python3'
          : 'python3';
        execFileSync(pyBin, ['/root/sigma-node/make_lb.py', boardTitle, jsonPath, cardOut], { timeout: 6000 });
        const captionList = sorted
          .map(([uJid, u], idx) => `*#${idx + 1}* @${uJid.split('@')[0]} — Level ${u.level} (${u.totalXp} XP)`)
          .join('\n');
        await sock.sendMessage(
          jid,
          {
            image: fsSync.readFileSync(cardOut),
            caption: `*TOP 10 LEADERBOARD*\n\n${captionList}`,
            mentions,
          },
          { quoted: msg }
        );
      } catch {
        const lines = sorted.map(([uJid, u], idx) => {
          const num = uJid.split('@')[0];
          const bar = buatProgressBar(u.xp, xpUntukLevel(u.level), 10);
          return `*#${idx + 1}* • @${num} • *LVL ${u.level}*\n   [${bar}] ${u.totalXp} XP`;
        });
        await sock.sendMessage(jid, { text: `*SIGMA LEADERBOARD — TOP 10*\n\n${lines.join('\n')}`, mentions }, { quoted: msg });
      }
      return;
    }

    if (cmd === '.menu') {
      await sock.sendMessage(jid, { text: MENU_TEXT }, { quoted: msg });
      return;
    }

    if (
      media?.type === 'videoMessage' &&
      (cmd.startsWith(COMMAND) || cmd.startsWith('.stikeraudio'))
    ) {
      await sendFromVideo(sock, msg, media);
      return;
    }

    if (cmd.startsWith(COMMAND) || cmd.startsWith('.stikeraudio')) {
      if (quotedMedia?.type === 'videoMessage') {
        await sendFromVideo(sock, { key: quoted.key }, quotedMedia);
        return;
      }

      if (quotedMedia?.type === 'imageMessage') {
        const imagePath = await downloadToFile(
          sock,
          { key: quoted.key },
          quotedMedia,
          mimeExt(quotedMedia.content.mimetype) || '.jpg'
        );
        const old = pendingVisuals.get(key);
        if (old) await safeRemove(old.imagePath);

        pendingVisuals.set(key, {
          imagePath,
          expiresAt: Date.now() + PAIR_TIMEOUT_MS,
        });

        await sock.sendMessage(
          jid,
          { text: 'Gambar diterima. Sekarang kirim audio atau VN dalam 5 menit.' },
          { quoted: msg }
        );
        return;
      }

      if (media?.type === 'imageMessage') {
        const imagePath = await downloadToFile(
          sock,
          msg,
          media,
          mimeExt(media.content.mimetype) || '.jpg'
        );
        const old = pendingVisuals.get(key);
        if (old) await safeRemove(old.imagePath);

        pendingVisuals.set(key, {
          imagePath,
          expiresAt: Date.now() + PAIR_TIMEOUT_MS,
        });

        await sock.sendMessage(
          jid,
          { text: 'Gambar diterima. Kirim audio atau VN berikutnya untuk memasangkan suara.' },
          { quoted: msg }
        );
        return;
      }

      await sock.sendMessage(
        jid,
        {
          text:
            `Cara pakai ${COMMAND}:\n` +
            `1. Kirim video pendek dengan caption ${COMMAND}.\n` +
            `2. Reply video dengan ${COMMAND}.\n` +
            `3. Kirim gambar dengan caption ${COMMAND}, lalu kirim audio/VN.`,
        },
        { quoted: msg }
      );
      return;
    }

    const pending = pendingVisuals.get(key);
    if (pending && pending.expiresAt < Date.now()) {
      pendingVisuals.delete(key);
      await safeRemove(pending.imagePath);
    } else if (pending && media?.type === 'audioMessage') {
      pendingVisuals.delete(key);
      await sendFromImageAndAudio(sock, msg, pending.imagePath, media);
      return;
    }

    if (cmd === '.ai' || cmd.startsWith('.ai ') || cmd === '.roast' || cmd.startsWith('.roast ')) {
      const isRoast = cmd.startsWith('.roast');
      const extraText = text.slice(isRoast ? 6 : 3).trim();
      const quotedText = quoted ? getText(quoted.message) : '';
      if (!isRoast && !extraText && !quotedText && !targetMedia) {
        await sock.sendMessage(jid, { text: 'Kirim pertanyaan setelah \`.ai\` atau reply teks/gambar/VN/PDF yang ingin ditanyakan.\nContoh: \`.ai jelaskan cara kerja DNS\`' }, { quoted: msg });
        return;
      }

      let prompt = isRoast
        ? `Berikan roasting receh, lucu, tajam ala tongkrongan Indonesia dalam 2-4 kalimat singkat. ${extraText ? 'Konteks: ' + extraText : ''}`
        : extraText || 'Jelaskan atau tanggapi konten ini secara ringkas dan jelas.';

      if (quotedText) {
        prompt += `\n\nPesan yang di-reply:\n"${quotedText}"`;
      }

      let media_b64 = null;
      let mime_type = null;

      if (targetMedia && ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage'].includes(targetMedia.type)) {
        const buf = await downloadToBuffer(sock, targetKey, targetMedia);
        media_b64 = buf.toString('base64');
        mime_type = targetMedia.content.mimetype || 'application/octet-stream';
      }

      const res = await callPython('/ai', { prompt, media_b64, mime_type });
      await sock.sendMessage(jid, { text: res.reply }, { quoted: msg });
      return;
    }

    if (cmd === '.dl' || cmd.startsWith('.dl ')) {
      const url = text.slice(3).trim();
      if (!url) {
        const cardPath = '/tmp/dl_help_card.jpg';
        const caption = 'Sertakan link video TikTok, IG Reels, atau YT Shorts setelah \`.dl\`.\nContoh: \`.dl https://vt.tiktok.com/...\`';
        try {
          if (!fsSync.existsSync(cardPath)) {
            const pyBin = fsSync.existsSync('/root/sigma-bot/venv/bin/python3')
              ? '/root/sigma-bot/venv/bin/python3'
              : 'python3';
            execFileSync(pyBin, ['/root/sigma-node/make_dl_card.py', cardPath], { timeout: 4000 });
          }
          await sock.sendMessage(
            jid,
            {
              image: fsSync.readFileSync(cardPath),
              caption,
            },
            { quoted: msg }
          );
        } catch {
          await sock.sendMessage(jid, { text: caption }, { quoted: msg });
        }
        return;
      }
      await sock.sendMessage(jid, { text: 'Sedang mengunduh video...' }, { quoted: msg });
      const res = await callPython('/dl', { query: url });
      const videoBuf = Buffer.from(res.file_b64, 'base64');
      await sock.sendMessage(jid, { video: videoBuf }, { quoted: msg });
      return;
    }

    if (
      cmd === '.play' || cmd.startsWith('.play ') ||
      cmd === '.ytmp3' || cmd.startsWith('.ytmp3 ') ||
      cmd === '.sp' || cmd.startsWith('.sp ') ||
      cmd === '.spotify' || cmd.startsWith('.spotify ')
    ) {
      const query = text.split(/\s+/).slice(1).join(' ').trim();
      if (!query) {
        const isSp = cmd.startsWith('.sp');
        await sock.sendMessage(
          jid,
          {
            text: isSp
              ? 'Sertakan link lagu Spotify setelah \`.sp\`.\nContoh: \`.sp https://open.spotify.com/track/...\`'
              : 'Sertakan judul lagu atau link YouTube setelah \`.play\`.\nContoh: \`.play komang raim laode\`',
          },
          { quoted: msg }
        );
        return;
      }
      await sock.sendMessage(jid, { text: 'Sedang mencari dan mengunduh lagu...' }, { quoted: msg });
      const res = await callPython('/mp3', { query });
      const audioBuf = Buffer.from(res.file_b64, 'base64');
      await sock.sendMessage(jid, { audio: audioBuf, mimetype: 'audio/mpeg' }, { quoted: msg });
      return;
    }

    if (cmd === '.nobg' || cmd === '.removebg' || cmd === '.snobg' || cmd === '.stikernobg') {
      if (!targetMedia || !['imageMessage', 'stickerMessage'].includes(targetMedia.type)) {
        await sock.sendMessage(jid, { text: `Kirim atau reply gambar/stiker dengan \`${cmd}\`.` }, { quoted: msg });
        return;
      }
      const isStickerOut = cmd === '.snobg' || cmd === '.stikernobg';
      await sock.sendMessage(jid, { text: 'Sedang menghapus background...' }, { quoted: msg });
      const buf = await downloadToBuffer(sock, targetKey, targetMedia);
      const res = await callPython('/media', {
        file_b64: buf.toString('base64'),
        target: isStickerOut ? 'stiker_nobg' : 'nobg',
      });
      const outBuf = Buffer.from(res.file_b64, 'base64');
      if (isStickerOut) {
        await sock.sendMessage(jid, { sticker: outBuf }, { quoted: msg });
      } else {
        await sock.sendMessage(
          jid,
          { image: outBuf, caption: 'Background berhasil dihapus.' },
          { quoted: msg }
        );
      }
      return;
    }

    if (cmd === '.stiker' || cmd === '.s') {
      if (!targetMedia || !['imageMessage', 'videoMessage'].includes(targetMedia.type)) {
        await sock.sendMessage(jid, { text: 'Kirim atau reply gambar/video dengan `.stiker`.' }, { quoted: msg });
        return;
      }
      const buf = await downloadToBuffer(sock, targetKey, targetMedia);
      const target = targetMedia.type === 'videoMessage' ? 'stiker_vid' : 'stiker_img';
      const res = await callPython('/media', { file_b64: buf.toString('base64'), target });
      await sock.sendMessage(jid, { sticker: Buffer.from(res.file_b64, 'base64') }, { quoted: msg });
      return;
    }

    if (cmd === '.jpg' || cmd === '.toimg') {
      if (targetMedia?.type !== 'stickerMessage') {
        await sock.sendMessage(jid, { text: 'Reply stiker dengan `.jpg`.' }, { quoted: msg });
        return;
      }
      const buf = await downloadToBuffer(sock, targetKey, targetMedia);
      const res = await callPython('/media', { file_b64: buf.toString('base64'), target: 'jpg' });
      await sock.sendMessage(jid, { image: Buffer.from(res.file_b64, 'base64') }, { quoted: msg });
      return;
    }

    if (cmd === '.gif' || cmd === '.mp3') {
      if (targetMedia?.type !== 'videoMessage') {
        await sock.sendMessage(jid, { text: `Kirim atau reply video dengan \`${cmd}\`.` }, { quoted: msg });
        return;
      }
      const buf = await downloadToBuffer(sock, targetKey, targetMedia);
      const target = cmd === '.gif' ? 'gif' : 'vid2mp3';
      const res = await callPython('/media', { file_b64: buf.toString('base64'), target });
      const outBuf = Buffer.from(res.file_b64, 'base64');
      if (cmd === '.gif') {
        await sock.sendMessage(jid, { video: outBuf, gifPlayback: true }, { quoted: msg });
      } else {
        await sock.sendMessage(jid, { audio: outBuf, mimetype: 'audio/mpeg' }, { quoted: msg });
      }
      return;
    }

    if (cmd === '.qr' || cmd.startsWith('.qr ')) {
      const qrText = text.slice(3).trim();
      let mediaB64 = '';
      let ext = '.jpg';
      if (targetMedia && ['imageMessage', 'videoMessage', 'stickerMessage'].includes(targetMedia.type)) {
        const buf = await downloadToBuffer(sock, targetKey, targetMedia);
        mediaB64 = buf.toString('base64');
        ext = mimeExt(targetMedia.content.mimetype) || (targetMedia.type === 'videoMessage' ? '.mp4' : '.jpg');
      }
      if (!qrText && !mediaB64) {
        await sock.sendMessage(jid, { text: 'Kirim `.qr <teks/link>` atau kirim/reply gambar/video dengan `.qr`.' }, { quoted: msg });
        return;
      }
      const res = await callPython('/qr', { text: qrText, file_b64: mediaB64, ext });
      await sock.sendMessage(
        jid,
        { image: Buffer.from(res.file_b64, 'base64') },
        { quoted: msg }
      );
      return;
    }

    if (cmd === '.scanqr' || cmd === '.readqr') {
      if (!targetMedia || !['imageMessage', 'stickerMessage'].includes(targetMedia.type)) {
        await sock.sendMessage(jid, { text: 'Reply gambar/stiker QR Code dengan `.scanqr`.' }, { quoted: msg });
        return;
      }
      const buf = await downloadToBuffer(sock, targetKey, targetMedia);
      const res = await callPython('/scanqr', { file_b64: buf.toString('base64') });
      await sock.sendMessage(jid, { text: `*Hasil Scan QR:*\n${res.text}` }, { quoted: msg });
      return;
    }

    if (
      cmd === '.topdf' ||
      cmd === '.toword' ||
      cmd === '.toexcel' ||
      cmd === '.zippdf' ||
      cmd.startsWith('.conv ')
    ) {
      if (targetMedia?.type !== 'documentMessage') {
        await sock.sendMessage(jid, { text: 'Kirim atau reply file dokumen/PDF/ZIP dengan perintah konversi.' }, { quoted: msg });
        return;
      }
      let targetFmt = 'pdf';
      if (cmd === '.toword') targetFmt = 'docx';
      else if (cmd === '.toexcel') targetFmt = 'xlsx';
      else if (cmd === '.zippdf') targetFmt = 'zip';
      else if (cmd.startsWith('.conv ')) targetFmt = cmd.slice(6).trim();

      const buf = await downloadToBuffer(sock, targetKey, targetMedia);
      const filename = targetMedia.content.fileName || 'dokumen.pdf';
      const res = await callPython('/convert', {
        file_b64: buf.toString('base64'),
        filename,
        target: targetFmt,
      });
      await sock.sendMessage(
        jid,
        {
          document: Buffer.from(res.file_b64, 'base64'),
          fileName: res.filename,
          mimetype: 'application/octet-stream',
        },
        { quoted: msg }
      );
      return;
    }
  } catch (error) {
    logger.error({ err: error, jid }, 'Gagal memproses perintah');
    await sock.sendMessage(
      jid,
      { text: `Gagal: ${error.message || 'Kesalahan tidak diketahui'}` },
      { quoted: msg }
    ).catch(() => {});
  }
}

let reconnecting = false;

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  const { version } = await fetchLatestBaileysVersion().catch(() => ({
    version: [2, 3000, 1015901307],
  }));

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    browser: ['SIGMA BOT', 'Chrome', '1.0.0'],
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
  });

  const origSend = sock.sendMessage.bind(sock);
  sock.sendMessage = async (...args) => {
    const sent = await origSend(...args);
    if (sent?.key?.id) {
      botSentIds.add(sent.key.id);
      setTimeout(() => botSentIds.delete(sent.key.id), 60000);
    }
    return sent;
  };

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', update => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('\nQR WHATSAPP - SCAN DENGAN NOMOR BOT\n');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'connecting') {
      logger.info('Menghubungkan ke WhatsApp...');
    }

    if (connection === 'open') {
      reconnecting = false;
      logger.info('SIGMA BOT (Node.js + Python Hybrid) berhasil terhubung!');
    }

    if (connection === 'close') {
      const status = lastDisconnect?.error?.output?.statusCode;

      logger.warn({ status, error: lastDisconnect?.error }, 'Koneksi terputus');

      if (status === DisconnectReason.loggedOut) {
        logger.error('Sesi logout. Perlu menautkan ulang perangkat.');
        return;
      }

      if (!reconnecting) {
        reconnecting = true;
        logger.info('Mencoba menghubungkan ulang dalam 3 detik...');

        setTimeout(() => {
          start().catch(err => {
            reconnecting = false;
            logger.error({ err }, 'Gagal reconnect');
          });
        }, 3000);
      }
    }
  });

  sock.ev.on('group-participants.update', async anu => {
    const { id, participants, action, author } = anu || {};
    if (!id || !participants?.length) return;
    if (action !== 'add' && action !== 'remove') return;
    for (const item of participants) {
      const userJid = typeof item === 'string' ? item : (item?.phoneNumber || item?.id || item?.jid || '');
      if (userJid) await kirimKartuGrup(sock, id, userJid, author, action);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      try {
        await handleMessage(sock, msg);
      } catch (error) {
        logger.error({ err: error }, 'HANDLER ERROR');
      }
    }
  });
}

process.on('SIGINT', () => {
  logger.info('SIGINT diterima, bot dihentikan.');
  process.exit(0);
});

process.on('unhandledRejection', err => {
  logger.error({ err }, 'Unhandled rejection');
});

start().catch(err => {
  logger.error({ err }, 'Bot gagal dijalankan');
  process.exit(1);
});
