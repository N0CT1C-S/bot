import { ambilSoalTebakKotaBerikutnya, ambilSoalTebakIlmuwanBerikutnya } from './quiz_banks_extra.js';
import 'dotenv/config';

import makeWASocket, {
  proto,
  DisconnectReason,
  useMultiFileAuthState,
  downloadMediaMessage,
  downloadContentFromMessage,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys';

import pino from 'pino';
import { sendSoundSticker, installSoundStickerCodec, extractSoundStickerInfo, downloadSoundSticker } from 'wa-sound-sticker';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import http from 'node:http';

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

const chatHistories = new Map();
const MAX_CHAT_HISTORY = 50;

function simpanRiwayatChat(jid, msg, text) {
  if (!jid || !text || text.startsWith('.') || text.startsWith('!')) return;
  const nama = String(msg?.pushName || ambilUserKey(msg) || 'User').trim();
  const riwayat = chatHistories.get(jid) || [];
  riwayat.push(`${nama}: ${text}`);
  if (riwayat.length > MAX_CHAT_HISTORY) {
    riwayat.splice(0, riwayat.length - MAX_CHAT_HISTORY);
  }
  chatHistories.set(jid, riwayat);
}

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
const AUTHOR = process.env.STICKER_AUTHOR || 'BY SIGMA BOT';
const MAX_SECONDS = Number(process.env.MAX_MEDIA_SECONDS || 200);
const PAIR_TIMEOUT_MS = Number(process.env.PAIR_TIMEOUT_MS || 300000);

const BOT_STARTED_AT = Date.now();

const MENU_PREVIEW_TITLE = process.env.MENU_PREVIEW_TITLE || 'SIGMA BOT';
const MENU_PREVIEW_BODY = process.env.MENU_PREVIEW_BODY || 'WhatsApp Bot • Node.js & Python';
const MENU_PREVIEW_THUMB = process.env.MENU_PREVIEW_THUMB || '';

function formatDurasiAktif(ms) {
  const totalMenit = Math.max(1, Math.floor(ms / 60000));
  const jam = Math.floor(totalMenit / 60);
  const menit = totalMenit % 60;
  if (jam <= 0) return `${menit}m`;
  return menit > 0 ? `${jam}j ${menit}m` : `${jam}j`;
}

const CMD_STATS_FILE = '/root/sigma-node/cmd_stats.json';
let cmdStatsDb = { byUser: {} };
try {
  if (fsSync.existsSync(CMD_STATS_FILE)) {
    const parsed = JSON.parse(fsSync.readFileSync(CMD_STATS_FILE, 'utf-8'));
    if (parsed && typeof parsed === 'object') {
      cmdStatsDb = { byUser: parsed.byUser && typeof parsed.byUser === 'object' ? parsed.byUser : {} };
    }
  }
} catch {}

function ambilUserKey(msg) {
  const raw =
    msg?.key?.participantAlt ||
    msg?.key?.participant ||
    msg?.message?.extendedTextMessage?.contextInfo?.participant ||
    msg?.key?.remoteJidAlt ||
    msg?.key?.remoteJid ||
    '';
  const clean = String(raw).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
  return clean || 'unknown';
}

function tambahPerintahUser(msg) {
  const uKey = ambilUserKey(msg);
  const prev = Number(cmdStatsDb.byUser[uKey] || 0);
  cmdStatsDb.byUser[uKey] = prev + 1;
  try {
    fsSync.writeFileSync(CMD_STATS_FILE, JSON.stringify(cmdStatsDb, null, 2));
  } catch {}
  return cmdStatsDb.byUser[uKey];
}

function ambilTotalPerintahUser(msg) {
  const uKey = ambilUserKey(msg);
  return Number(cmdStatsDb.byUser[uKey] || 0);
}

function cariNamaPengguna(msg, jid) {
  if (msg?.pushName && String(msg.pushName).trim()) {
    return String(msg.pushName).trim();
  }
  const uKey = ambilUserKey(msg);
  const groupData = (jid && levelDb?.[jid]) || {};
  for (const [k, val] of Object.entries(groupData)) {
    const kNum = String(k).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
    if (kNum && kNum === uKey && val?.name) {
      return String(val.name).trim();
    }
  }
  return uKey !== 'unknown' ? uKey : 'User';
}

const BG_POOL_DIR = '/root/sigma-node/bg_pool';
let menuBgQueue = [];
let lastMenuBgPath = '';

function dapatkanDaftarBg() {
  try {
    if (!fsSync.existsSync(BG_POOL_DIR)) return [];
    const exts = new Set(['.jpg', '.jpeg', '.png', '.webp']);
    return fsSync
      .readdirSync(BG_POOL_DIR, { withFileTypes: true })
      .filter(d => d.isFile() && exts.has(path.extname(d.name).toLowerCase()))
      .map(d => path.join(BG_POOL_DIR, d.name))
      .sort();
  } catch {
    return [];
  }
}

function acakArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function ambilGambarMenu() {
  const available = dapatkanDaftarBg();
  if (!available.length) return null;

  menuBgQueue = menuBgQueue.filter(f => available.includes(f));
  if (!menuBgQueue.length) {
    menuBgQueue = acakArray(available);
    if (menuBgQueue.length > 1 && menuBgQueue[0] === lastMenuBgPath) {
      menuBgQueue.push(menuBgQueue.shift());
    }
  }

  const chosen = menuBgQueue.shift();
  lastMenuBgPath = chosen;
  try {
    return fsSync.readFileSync(chosen);
  } catch {
    return null;
  }
}

function bangunMenuText(msg, jid = '') {
    const userName = cariNamaPengguna(msg, jid);
    const aktifStr = formatDurasiAktif(Date.now() - BOT_STARTED_AT);
    const userCmdCount = ambilTotalPerintahUser(msg);
        const userKeys = Object.keys(cmdStatsDb.byUser || {}).filter(k => k && k !== 'unknown');
    const totalSemuaPerintah = Object.values(cmdStatsDb.byUser || {}).reduce(
        (acc, val) => acc + Number(val || 0),
        0
    );

    const headerBox = [
        '┌─[ SIGMA BOT ]',
        '│ Website :',
        '│ https://sigmabotwa.duckdns.org/', 
        '│ https://sigamamusic.duckdns.org/',
        `│ Pengguna : ${userName}`,
        `│ Aktif : ${aktifStr}`,
        `│ Perintah Kamu : ${userCmdCount}`,
        `│ Total Perintah : ${totalSemuaPerintah}`,
        `│ Total User : ${userKeys.length}`,
        '└─────────',
    ].join('\n');

    return `${headerBox}\n\n${MENU_TEXT}`;
}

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
const STREAKS_FILE = '/root/sigma-node/streaks.json';
const xpCooldowns = new Map();
const activeQuizzes = new Map();
let benderaQueue = [];
let lastBenderaFlag = '';
let kuisSigmaQueue = [];
let lastKuisSigmaQuestion = '';
let levelDb = {};
let streakDb = {};
try {
  if (fsSync.existsSync(LEVELS_FILE)) {
    levelDb = JSON.parse(fsSync.readFileSync(LEVELS_FILE, 'utf-8'));
  }
} catch {}
try {
  if (fsSync.existsSync(STREAKS_FILE)) {
    streakDb = JSON.parse(fsSync.readFileSync(STREAKS_FILE, 'utf-8'));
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

let saveStreakTimer = null;
function simpanStreakDb() {
  if (saveStreakTimer) return;
  saveStreakTimer = setTimeout(() => {
    saveStreakTimer = null;
    try {
      fsSync.writeFileSync(STREAKS_FILE, JSON.stringify(streakDb, null, 2));
    } catch {}
  }, 2000);
}

function dapatkanTanggalWIB(offsetHari = 0) {
  const target = new Date(Date.now() + offsetHari * 86400000);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(target);
}

async function prosesStreakHarian(sock, msg, jid) {
  if (msg.key.fromMe) return;
  const rawSender = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
  const userJid = normalisasiUser(rawSender);
  if (!userJid || userJid.endsWith('@g.us')) return;

  const hariIni = dapatkanTanggalWIB(0);
  const kemarin = dapatkanTanggalWIB(-1);

  if (!streakDb[jid]) streakDb[jid] = {};
  const data = streakDb[jid][userJid] || {
    current: 0,
    best: 0,
    lastDate: '',
    name: '',
  };
  if (msg.pushName) data.name = msg.pushName;

  if (data.lastDate === hariIni) {
    streakDb[jid][userJid] = data;
    return;
  }

  const num = userJid.split('@')[0];
  const streakLama = data.current || 0;
  let statusNotif = '';

  if (data.lastDate === kemarin) {
    data.current = streakLama + 1;
    if (data.current > (data.best || 0)) data.best = data.current;
    data.lastDate = hariIni;

    const bonusXp = Math.min(150, 20 + data.current * 5);
    if (!levelDb[jid]) levelDb[jid] = {};
    const uLvl = levelDb[jid][userJid] || { xp: 0, level: 1, totalXp: 0, msgs: 0, name: data.name };
    uLvl.xp += bonusXp;
    uLvl.totalXp += bonusXp;
    while (uLvl.xp >= xpUntukLevel(uLvl.level)) {
      uLvl.xp -= xpUntukLevel(uLvl.level);
      uLvl.level += 1;
    }
    levelDb[jid][userJid] = uLvl;
    simpanLevelDb();

    const milestones = [3, 7, 14, 30, 50, 100, 200, 365];
    if (milestones.includes(data.current)) {
      statusNotif =
        `🔥 *STREAK MILESTONE — ${data.current} HARI* 🏆\n` +
        `Luar biasa @${num}! Kamu menjaga streak selama *${data.current} hari berturut-turut*.\n` +
        `Bonus: *+${bonusXp} XP* | Rekor Terbaik: *${data.best} hari*`;
    } else if (data.current >= 2) {
      statusNotif =
        `🔥 *DAILY STREAK: ${data.current} HARI*\n` +
        `Mantap @${num}, streak harianmu berlanjut! (*+${bonusXp} XP*)`;
    }
  } else {
    data.current = 1;
    if ((data.best || 0) < 1) data.best = 1;
    data.lastDate = hariIni;

    if (streakLama >= 2) {
      statusNotif =
        `💔 *STREAK HANGUS*\n` +
        `Streak *${streakLama} hari* milik @${num} terputus karena tidak aktif kemarin.\n` +
        `Streak baru dimulai dari *Hari ke-1* 🔥.`;
    }
  }

  streakDb[jid][userJid] = data;
  simpanStreakDb();

  if (statusNotif) {
    await sock.sendMessage(
      jid,
      { text: statusNotif, mentions: [userJid] },
      { quoted: msg }
    ).catch(() => {});
  }
}

function xpUntukLevel(lvl) {
  return 100 + (lvl - 1) * 50;
}

function buatProgressBar(current, max, len = 12) {
  const ratio = Math.max(0, Math.min(1, max > 0 ? current / max : 0));
  const filled = Math.round(ratio * len);
  return '█'.repeat(filled) + '░'.repeat(len - filled);
}

const BENDERA_BANK = [
  // Asia
  { flag: '🇮🇩', answers: ['indonesia'], hint: 'Asia Tenggara • Negara kepulauan terbesar di dunia, ibu kota Jakarta' },
  { flag: '🇲🇾', answers: ['malaysia'], hint: 'Asia Tenggara • Negeri Jiran, Menara Kembar Petronas di Kuala Lumpur' },
  { flag: '🇸🇬', answers: ['singapura', 'singapore'], hint: 'Asia Tenggara • Negara kota dengan ikon Merlion' },
  { flag: '🇹🇭', answers: ['thailand', 'muangthai'], hint: 'Asia Tenggara • Negeri Gajah Putih, ibu kota Bangkok' },
  { flag: '🇻🇳', answers: ['vietnam'], hint: 'Asia Tenggara • Bintang emas besar di latar merah, ibu kota Hanoi' },
  { flag: '🇵🇭', answers: ['filipina', 'philippines'], hint: 'Asia Tenggara • Negara kepulauan dengan matahari bersinar delapan di segitiga putih' },
  { flag: '🇧🇳', answers: ['brunei', 'brunei darussalam'], hint: 'Asia Tenggara • Kesultanan kaya minyak di Pulau Kalimantan, ibu kota Bandar Seri Begawan' },
  { flag: '🇹🇱', answers: ['timor leste', 'timor timur'], hint: 'Asia Tenggara • Berbatasan darat langsung dengan Nusa Tenggara Timur, ibu kota Dili' },
  { flag: '🇱🇦', answers: ['laos'], hint: 'Asia Tenggara • Satu-satunya negara terkurung daratan di Asia Tenggara, ibu kota Vientiane' },
  { flag: '🇰🇭', answers: ['kamboja', 'cambodia'], hint: 'Asia Tenggara • Menampilkan siluet candi Angkor Wat di tengah bendera' },
  { flag: '🇲🇲', answers: ['myanmar', 'burma'], hint: 'Asia Tenggara • Bintang putih besar di atas garis kuning-hijau-merah, ibu kota Naypyidaw' },
  { flag: '🇯🇵', answers: ['jepang', 'japan'], hint: 'Asia Timur • Negeri Matahari Terbit, ibu kota Tokyo' },
  { flag: '🇰🇷', answers: ['korea selatan', 'south korea', 'korsel'], hint: 'Asia Timur • Simbol Taegeuk merah-biru dan empat trigram hitam, ibu kota Seoul' },
  { flag: '🇰🇵', answers: ['korea utara', 'north korea', 'korut'], hint: 'Asia Timur • Bintang merah di dalam lingkaran putih, ibu kota Pyongyang' },
  { flag: '🇨🇳', answers: ['china', 'tiongkok', 'cina'], hint: 'Asia Timur • Negeri Tirai Bambu dengan lima bintang kuning, ibu kota Beijing' },
  { flag: '🇲🇳', answers: ['mongolia'], hint: 'Asia Timur • Tanah kelahiran Jenghis Khan, ibu kota Ulaanbaatar' },
  { flag: '🇮🇳', answers: ['india'], hint: 'Asia Selatan • Roda Ashoka biru di tengah garis safron-putih-hijau, ibu kota New Delhi' },
  { flag: '🇵🇰', answers: ['pakistan'], hint: 'Asia Selatan • Bulan sabit dan bintang putih di bidang hijau tua, ibu kota Islamabad' },
  { flag: '🇧🇩', answers: ['bangladesh'], hint: 'Asia Selatan • Lingkaran merah sedikit ke kiri di atas latar hijau tua, ibu kota Dhaka' },
  { flag: '🇱🇰', answers: ['sri lanka', 'srilanka'], hint: 'Asia Selatan • Pulau di selatan India, ibu kota Sri Jayawardenepura Kotte' },
  { flag: '🇳🇵', answers: ['nepal'], hint: 'Asia Selatan • Satu-satunya bendera negara yang tidak berbentuk persegi panjang' },
  { flag: '🇧🇹', answers: ['bhutan'], hint: 'Asia Selatan • Kerajaan Naga Guntur di Pegunungan Himalaya' },
  { flag: '🇲🇻', answers: ['maladewa', 'maldives'], hint: 'Asia Selatan • Negara kepulauan karang di Samudra Hindia, ibu kota Male' },
  { flag: '🇦🇫', answers: ['afganistan', 'afghanistan'], hint: 'Asia Selatan/Tengah • Negara pegunungan di persimpangan Asia Tengah dan Selatan, ibu kota Kabul' },
  { flag: '🇰🇿', answers: ['kazakhstan'], hint: 'Asia Tengah • Negara terkurung daratan terbesar di dunia, ibu kota Astana' },
  { flag: '🇺🇿', answers: ['uzbekistan'], hint: 'Asia Tengah • Jalur Sutra, ibu kota Tashkent' },
  { flag: '🇹🇲', answers: ['turkmenistan'], hint: 'Asia Tengah • Gurun Karakum dan Kawah Gas Darvaza, ibu kota Ashgabat' },
  { flag: '🇰🇬', answers: ['kirgizstan', 'kyrgyzstan'], hint: 'Asia Tengah • Ibu kota Bishkek, terkenal dengan Danau Issyk-Kul' },
  { flag: '🇹🇯', answers: ['tajikistan'], hint: 'Asia Tengah • Pegunungan Pamir, ibu kota Dushanbe' },
  { flag: '🇮🇷', answers: ['iran'], hint: 'Timur Tengah • Negeri Persia dengan kaligrafi merah di tengah, ibu kota Teheran' },
  { flag: '🇮🇶', answers: ['irak', 'iraq'], hint: 'Timur Tengah • Negeri Seribu Satu Malam di antara Sungai Tigris dan Eufrat, ibu kota Baghdad' },
  { flag: '🇸🇦', answers: ['arab saudi', 'saudi arabia'], hint: 'Timur Tengah • Kalimat syahadat dan pedang putih di latar hijau, ibu kota Riyadh' },
  { flag: '🇦🇪', answers: ['uni emirat arab', 'uea', 'uae'], hint: 'Timur Tengah • Negara federasi tempat Burj Khalifa berada, ibu kota Abu Dhabi' },
  { flag: '🇶🇦', answers: ['qatar'], hint: 'Timur Tengah • Warna merah marun dengan gerigi sembilan segitiga putih, ibu kota Doha' },
  { flag: '🇰🇼', answers: ['kuwait'], hint: 'Timur Tengah • Trapesium hitam di sisi kiri, ibu kota Kuwait City' },
  { flag: '🇧🇭', answers: ['bahrain'], hint: 'Timur Tengah • Negara kepulauan kecil di Teluk Persia dengan gerigi lima segitiga putih' },
  { flag: '🇴🇲', answers: ['oman'], hint: 'Timur Tengah • Berada di ujung tenggara Semenanjung Arab, ibu kota Muskat' },
  { flag: '🇾🇪', answers: ['yaman', 'yemen'], hint: 'Timur Tengah • Garis horizontal merah-putih-hitam polos di ujung selatan Jazirah Arab' },
  { flag: '🇯🇴', answers: ['yordania', 'jordan'], hint: 'Timur Tengah • Segitiga merah dengan bintang putih bersudut tujuh, terkenal dengan Petra' },
  { flag: '🇵🇸', answers: ['palestina', 'palestine'], hint: 'Timur Tengah • Segitiga merah di sisi kiri dengan garis hitam-putih-hijau, ibu kota Yerusalem Timur' },
  { flag: '🇱🇧', answers: ['lebanon'], hint: 'Timur Tengah • Pohon aras (cedar) hijau di tengah garis putih, ibu kota Beirut' },
  { flag: '🇸🇾', answers: ['suriah', 'syria'], hint: 'Timur Tengah • Dua bintang hijau di tengah garis putih, ibu kota Damaskus' },
  { flag: '🇹🇷', answers: ['turki', 'turkiye', 'turkey'], hint: 'Lintas Benua • Bulan sabit dan bintang putih di latar merah, ibu kota Ankara' },
  { flag: '🇬🇪', answers: ['georgia'], hint: 'Kaukasus • Negara lintas Eropa-Asia dengan lima salib merah, ibu kota Tbilisi' },
  { flag: '🇦🇿', answers: ['azerbaijan'], hint: 'Kaukasus • Negeri Api di tepi Laut Kaspia, ibu kota Baku' },
  { flag: '🇦🇲', answers: ['armenia'], hint: 'Kaukasus • Ibu kota Yerevan, dekat Gunung Ararat' },
  { flag: '🇨🇾', answers: ['siprus', 'cyprus'], hint: 'Mediterania Timur • Menampilkan peta pulau negaranya sendiri di atas ranting zaitun' },

  // Eropa
  { flag: '🇬🇧', answers: ['inggris', 'britania raya', 'united kingdom', 'uk'], hint: 'Eropa Barat • Union Jack, ibu kota London' },
  { flag: '🇮🇪', answers: ['irlandia', 'ireland'], hint: 'Eropa Barat • Triwarna vertikal hijau-putih-oranye, ibu kota Dublin' },
  { flag: '🇫🇷', answers: ['prancis', 'perancis', 'france'], hint: 'Eropa Barat • Menara Eiffel, ibu kota Paris' },
  { flag: '🇩🇪', answers: ['jerman', 'germany'], hint: 'Eropa Tengah • Garis horizontal hitam-merah-emas, ibu kota Berlin' },
  { flag: '🇳🇱', answers: ['belanda', 'netherlands', 'holland'], hint: 'Eropa Barat • Negeri Kincir Angin, ibu kota Amsterdam' },
  { flag: '🇧🇪', answers: ['belgia', 'belgium'], hint: 'Eropa Barat • Triwarna vertikal hitam-kuning-merah, markas Uni Eropa di Brussels' },
  { flag: '🇱🇺', answers: ['luksemburg', 'luxembourg'], hint: 'Eropa Barat • Garis merah-putih-biru langit, salah satu negara terkaya di dunia' },
  { flag: '🇨🇭', answers: ['swiss', 'switzerland'], hint: 'Eropa Tengah • Bendera persegi dengan tanda tambah (+) putih di latar merah' },
  { flag: '🇦🇹', answers: ['austria'], hint: 'Eropa Tengah • Garis horizontal merah-putih-merah, ibu kota Wina' },
  { flag: '🇱🇮', answers: ['liechtenstein'], hint: 'Eropa Tengah • Negara kecil terkurung antara Swiss dan Austria dengan mahkota emas' },
  { flag: '🇲🇨', answers: ['monako', 'monaco'], hint: 'Eropa Barat • Bendera merah-putih mirip Indonesia namun rasio lebih persegi' },
  { flag: '🇪🇸', answers: ['spanyol', 'spain'], hint: 'Eropa Selatan • Negeri Matador, ibu kota Madrid' },
  { flag: '🇵🇹', answers: ['portugal'], hint: 'Eropa Selatan • Bola armiler dan perisai di batas hijau-merah, ibu kota Lisbon' },
  { flag: '🇦🇩', answers: ['andorra'], hint: 'Eropa Barat Daya • Negara kecil di Pegunungan Pirenia antara Prancis dan Spanyol' },
  { flag: '🇮🇹', answers: ['italia', 'italy'], hint: 'Eropa Selatan • Negeri Pizza dan Colosseum, ibu kota Roma' },
  { flag: '🇸🇲', answers: ['san marino'], hint: 'Eropa Selatan • Negara enklave tertua di dunia yang dikelilingi wilayah Italia' },
  { flag: '🇻🇦', answers: ['vatikan', 'kota vatikan', 'vatican'], hint: 'Eropa Selatan • Negara terkecil di dunia yang berada di dalam Kota Roma' },
  { flag: '🇲🇹', answers: ['malta'], hint: 'Eropa Selatan • Negara kepulauan kecil di Laut Mediterania, ibu kota Valletta' },
  { flag: '🇬🇷', answers: ['yunani', 'greece'], hint: 'Eropa Selatan • Negeri Dewa-Dewi Olimpus, ibu kota Athena' },
  { flag: '🇩🇰', answers: ['denmark'], hint: 'Eropa Utara (Skandinavia) • Salib Nordik putih di latar merah, ibu kota Kopenhagen' },
  { flag: '🇸🇪', answers: ['swedia', 'sweden'], hint: 'Eropa Utara (Skandinavia) • Salib Nordik kuning di latar biru, ibu kota Stockholm' },
  { flag: '🇳🇴', answers: ['norwegia', 'norway'], hint: 'Eropa Utara (Skandinavia) • Negeri Fjord dan Aurora, ibu kota Oslo' },
  { flag: '🇫🇮', answers: ['finlandia', 'finland'], hint: 'Eropa Utara (Nordik) • Negeri Seribu Danau, ibu kota Helsinki' },
  { flag: '🇮🇸', answers: ['islandia', 'iceland'], hint: 'Eropa Utara • Negeri Api dan Es, ibu kota Reykjavik' },
  { flag: '🇪🇪', answers: ['estonia'], hint: 'Eropa Utara (Baltik) • Triwarna biru-hitam-putih, ibu kota Tallinn' },
  { flag: '🇱🇻', answers: ['latvia'], hint: 'Eropa Utara (Baltik) • Merah marun bergaris putih tipis di tengah, ibu kota Riga' },
  { flag: '🇱🇹', answers: ['lituania', 'lithuania'], hint: 'Eropa Utara (Baltik) • Garis kuning-hijau-merah, ibu kota Vilnius' },
  { flag: '🇵🇱', answers: ['polandia', 'poland'], hint: 'Eropa Tengah • Warna putih di atas dan merah di bawah (kebalikan Indonesia), ibu kota Warsawa' },
  { flag: '🇨🇿', answers: ['ceko', 'republik ceko', 'czechia', 'czech republic'], hint: 'Eropa Tengah • Segitiga biru di sisi kiri, ibu kota Praha' },
  { flag: '🇸🇰', answers: ['slowakia', 'slovakia'], hint: 'Eropa Tengah • Salib ganda putih di atas tiga bukit biru, ibu kota Bratislava' },
  { flag: '🇭🇺', answers: ['hungaria', 'hongaria', 'hungary'], hint: 'Eropa Tengah • Garis horizontal merah-putih-hijau, ibu kota Budapest' },
  { flag: '🇷🇴', answers: ['rumania', 'romania'], hint: 'Eropa Timur/Tenggara • Triwarna vertikal biru-kuning-merah, terkenal dengan Transylvania' },
  { flag: '🇲🇩', answers: ['moldova'], hint: 'Eropa Timur • Terapit Rumania dan Ukraina, ibu kota Chisinau' },
  { flag: '🇺🇦', answers: ['ukraina', 'ukraine'], hint: 'Eropa Timur • Garis biru langit di atas hamparan kuning gandum, ibu kota Kyiv' },
  { flag: '🇧🇾', answers: ['belarus'], hint: 'Eropa Timur • Ornamen tenun tradisional merah-putih di sisi kiri, ibu kota Minsk' },
  { flag: '🇷🇺', answers: ['rusia', 'russia'], hint: 'Eropa Timur & Asia Utara • Negara terluas di dunia, ibu kota Moskow' },
  { flag: '🇸🇮', answers: ['slovenia'], hint: 'Eropa Tengah • Gunung Triglav dan tiga bintang emas pada perisai di sisi kiri' },
  { flag: '🇭🇷', answers: ['kroasia', 'croatia'], hint: 'Eropa Tenggara • Perisai kotak-kotak merah-putih (sahovnica), ibu kota Zagreb' },
  { flag: '🇧🇦', answers: ['bosnia', 'bosnia dan herzegovina', 'bosnia herzegovina'], hint: 'Eropa Tenggara (Balkan) • Segitiga kuning miring dengan deretan bintang putih, ibu kota Sarajevo' },
  { flag: '🇷🇸', answers: ['serbia'], hint: 'Eropa Tenggara (Balkan) • Garis merah-biru-putih dengan lambang mahkota dan elang, ibu kota Beograd' },
  { flag: '🇲🇪', answers: ['montenegro'], hint: 'Eropa Tenggara (Balkan) • Elang berkepala dua emas berbingkai emas di latar merah' },
  { flag: '🇲🇰', answers: ['makedonia utara', 'north macedonia', 'makedonia'], hint: 'Eropa Tenggara (Balkan) • Matahari kuning bersinar delapan arah di latar merah' },
  { flag: '🇦🇱', answers: ['albania'], hint: 'Eropa Tenggara (Balkan) • Elang hitam berkepala dua di latar merah, ibu kota Tirana' },
  { flag: '🇧🇬', answers: ['bulgaria'], hint: 'Eropa Tenggara (Balkan) • Garis horizontal putih-hijau-merah, ibu kota Sofia' },

  // Afrika
  { flag: '🇪🇬', answers: ['mesir', 'egypt'], hint: 'Afrika Utara • Piramida Giza dan Elang Saladin emas di tengah, ibu kota Kairo' },
  { flag: '🇱🇾', answers: ['libya'], hint: 'Afrika Utara • Bulan sabit dan bintang putih di garis hitam tengah, ibu kota Tripoli' },
  { flag: '🇹🇳', answers: ['tunisia'], hint: 'Afrika Utara • Bulan sabit dan bintang merah dalam lingkaran putih di tengah latar merah' },
  { flag: '🇩🇿', answers: ['aljazair', 'algeria'], hint: 'Afrika Utara • Negara terluas di Afrika, bulan sabit dan bintang merah di tengah' },
  { flag: '🇲🇦', answers: ['maroko', 'morocco'], hint: 'Afrika Utara • Bintang hijau pentagram di latar merah, ibu kota Rabat' },
  { flag: '🇸🇩', answers: ['sudan'], hint: 'Afrika Timur Laut • Segitiga hijau di sisi kiri dengan garis merah-putih-hitam, ibu kota Khartoum' },
  { flag: '🇸🇸', answers: ['sudan selatan', 'south sudan'], hint: 'Afrika Timur • Negara termuda anggota PBB (merdeka 2011), ibu kota Juba' },
  { flag: '🇪🇹', answers: ['etiopia', 'ethiopia'], hint: 'Afrika Timur • Ibu kota Addis Ababa, markas Uni Afrika' },
  { flag: '🇪🇷', answers: ['eritrea'], hint: 'Afrika Timur • Segitiga merah besar menjulur ke kanan dengan ranting zaitun kuning' },
  { flag: '🇩🇯', answers: ['djibouti', 'jibuti'], hint: 'Tanduk Afrika • Segitiga putih dengan bintang merah di tepi Selat Bab-el-Mandeb' },
  { flag: '🇸🇴', answers: ['somalia'], hint: 'Tanduk Afrika • Satu bintang putih di tengah latar biru muda, ibu kota Mogadishu' },
  { flag: '🇰🇪', answers: ['kenya'], hint: 'Afrika Timur • Perisai suku Maasai dan dua tombak bersilang di tengah bendera' },
  { flag: '🇹🇿', answers: ['tanzania'], hint: 'Afrika Timur • Pita diagonal hitam bertepi kuning dengan segitiga hijau dan biru, lokasi Gunung Kilimanjaro' },
  { flag: '🇺🇬', answers: ['uganda'], hint: 'Afrika Timur • Burung bangau mahkota abu-abu (Grey Crowned Crane) di lingkaran putih tengah' },
  { flag: '🇷🇼', answers: ['rwanda'], hint: 'Afrika Timur • Matahari emas di pojok kanan atas langit biru, ibu kota Kigali' },
  { flag: '🇧🇮', answers: ['burundi'], hint: 'Afrika Timur • Silang putih membagi merah dan hijau dengan tiga bintang merah di tengah' },
  { flag: '🇳🇬', answers: ['nigeria'], hint: 'Afrika Barat • Negara berpenduduk terbanyak di Afrika, pola vertikal hijau-putih-hijau' },
  { flag: '🇬🇭', answers: ['ghana'], hint: 'Afrika Barat • Bintang hitam di tengah garis merah-kuning-hijau, ibu kota Accra' },
  { flag: '🇨🇮', answers: ['pantai gading', 'ivory coast', 'cote divoire'], hint: 'Afrika Barat • Triwarna vertikal oranye-putih-hijau (kebalikan Irlandia)' },
  { flag: '🇸🇳', answers: ['senegal'], hint: 'Afrika Barat • Garis vertikal hijau-kuning-merah dengan bintang hijau di tengah, ibu kota Dakar' },
  { flag: '🇬🇲', answers: ['gambia'], hint: 'Afrika Barat • Negara kecil memanjang mengikuti aliran Sungai Gambia, ibu kota Banjul' },
  { flag: '🇬🇳', answers: ['guinea'], hint: 'Afrika Barat • Triwarna vertikal merah-kuning-hijau polos, ibu kota Conakry' },
  { flag: '🇬🇼', answers: ['guinea-bissau', 'guinea bissau'], hint: 'Afrika Barat • Bidang merah vertikal di kiri dengan bintang hitam, kuning-hijau di kanan' },
  { flag: '🇸🇱', answers: ['sierra leone'], hint: 'Afrika Barat • Garis horizontal hijau-putih-biru langit, ibu kota Freetown' },
  { flag: '🇱🇷', answers: ['liberia'], hint: 'Afrika Barat • Mirip bendera AS tetapi hanya memiliki satu bintang putih di kotak biru' },
  { flag: '🇲🇱', answers: ['mali'], hint: 'Afrika Barat • Triwarna vertikal hijau-kuning-merah polos, terkenal dengan Timbuktu' },
  { flag: '🇧🇫', answers: ['burkina faso'], hint: 'Afrika Barat • Bintang kuning di batas merah dan hijau, ibu kota Ouagadougou' },
  { flag: '🇳🇪', answers: ['niger'], hint: 'Afrika Barat • Lingkaran oranye di tengah garis oranye-putih-hijau, ibu kota Niamey' },
  { flag: '🇹🇬', answers: ['togo'], hint: 'Afrika Barat • Lima garis hijau-kuning dengan bintang putih di kotak merah pojok kiri' },
  { flag: '🇧🇯', answers: ['benin'], hint: 'Afrika Barat • Bidang hijau vertikal di kiri dengan kuning dan merah di kanan' },
  { flag: '🇲🇷', answers: ['mauritania'], hint: 'Afrika Barat Laut • Bulan sabit dan bintang emas di latar hijau bertepi garis merah' },
  { flag: '🇨🇻', answers: ['tanjung verde', 'cape verde', 'cabo verde'], hint: 'Afrika Barat • Negara kepulauan vulkanik di Samudra Atlantik dengan lingkaran 10 bintang' },
  { flag: '🇨🇲', answers: ['kamerun', 'cameroon'], hint: 'Afrika Tengah • Bintang kuning di tengah bidang merah pada pola hijau-merah-kuning' },
  { flag: '🇨🇫', answers: ['republik afrika tengah', 'central african republic', 'afrika tengah'], hint: 'Afrika Tengah • Garis vertikal merah memotong empat garis horizontal biru-putih-hijau-kuning' },
  { flag: '🇹🇩', answers: ['chad'], hint: 'Afrika Tengah • Triwarna vertikal biru tua-kuning-merah polos, ibu kota NDjamena' },
  { flag: '🇬🇦', answers: ['gabon'], hint: 'Afrika Tengah • Garis horizontal hijau-kuning-biru polos, ibu kota Libreville' },
  { flag: '🇬🇶', answers: ['guinea khatulistiwa', 'equatorial guinea'], hint: 'Afrika Tengah • Segitiga biru di kiri dengan pohon kapuk sutra di tengah garis putih' },
  { flag: '🇨🇬', answers: ['republik kongo', 'kongo', 'congo'], hint: 'Afrika Tengah • Pita diagonal kuning memisahkan segitiga hijau dan merah, ibu kota Brazzaville' },
  { flag: '🇨🇩', answers: ['republik demokratik kongo', 'rd kongo', 'dr congo', 'drc'], hint: 'Afrika Tengah • Pita diagonal merah bertepi kuning di latar biru langit, ibu kota Kinshasa' },
  { flag: '🇸🇹', answers: ['sao tome dan principe', 'sao tome', 'sao tome and principe'], hint: 'Afrika Tengah • Negara kepulauan kecil di Teluk Guinea dengan dua bintang hitam' },
  { flag: '🇦🇴', answers: ['angola'], hint: 'Afrika Selatan • Roda gigi, parang, dan bintang kuning di latar merah-hitam, ibu kota Luanda' },
  { flag: '🇿🇲', answers: ['zambia'], hint: 'Afrika Selatan • Elang ikan oranye terbang di atas blok garis merah-hitam-oranye, ibu kota Lusaka' },
  { flag: '🇿🇼', answers: ['zimbabwe'], hint: 'Afrika Selatan • Burung batu Zimbabwe di dalam segitiga putih bertepi hitam, ibu kota Harare' },
  { flag: '🇲🇼', answers: ['malawi'], hint: 'Afrika Tenggara • Matahari terbit merah setengah lingkaran di atas garis hitam-merah-hijau' },
  { flag: '🇲🇿', answers: ['mozambik', 'mozambique'], hint: 'Afrika Tenggara • Satu-satunya bendera negara di dunia yang bergambar senapan AK-47' },
  { flag: '🇳🇦', answers: ['namibia'], hint: 'Afrika Selatan • Matahari emas di pojok biru dengan pita diagonal merah, ibu kota Windhoek' },
  { flag: '🇧🇼', answers: ['botswana'], hint: 'Afrika Selatan • Garis hitam bertepi putih di tengah latar biru muda, ibu kota Gaborone' },
  { flag: '🇿🇦', answers: ['afrika selatan', 'south africa', 'afsel'], hint: 'Afrika Selatan • Bentuk huruf Y hijau di tengah enam warna pelangi, memiliki tiga ibu kota' },
  { flag: '🇱🇸', answers: ['lesotho'], hint: 'Afrika Selatan • Negara enklave di dalam Afrika Selatan dengan topi tradisional Mokorotlo hitam' },
  { flag: '🇸🇿', answers: ['eswatini', 'swaziland'], hint: 'Afrika Selatan • Perisai dan tombak tradisional Nguni di tengah garis biru-kuning-merah' },
  { flag: '🇲🇬', answers: ['madagaskar', 'madagascar'], hint: 'Afrika • Pulau besar di Samudra Hindia, habitat lemur, ibu kota Antananarivo' },
  { flag: '🇲🇺', answers: ['mauritius'], hint: 'Afrika • Empat garis horizontal merah-biru-kuning-hijau di Samudra Hindia' },
  { flag: '🇸🇨', answers: ['seychelles'], hint: 'Afrika • Negara kepulauan di Samudra Hindia dengan bendera sinar pelangi miring' },
  { flag: '🇰🇲', answers: ['komoro', 'comoros'], hint: 'Afrika • Bulan sabit dan empat bintang putih di segitiga hijau dengan empat garis warna' },

  // Amerika Utara, Tengah & Karibia
  { flag: '🇺🇸', answers: ['amerika serikat', 'amerika', 'usa', 'united states', 'as'], hint: 'Amerika Utara • 50 bintang dan 13 garis merah-putih, ibu kota Washington D.C.' },
  { flag: '🇨🇦', answers: ['kanada', 'canada'], hint: 'Amerika Utara • Daun maple merah di tengah latar putih, ibu kota Ottawa' },
  { flag: '🇲🇽', answers: ['meksiko', 'mexico'], hint: 'Amerika Utara • Elang hinggap di atas kaktus sambil mencengkeram ular di tengah triwarna' },
  { flag: '🇬🇹', answers: ['guatemala'], hint: 'Amerika Tengah • Burung Quetzal dan gulungan perkamen di antara dua garis biru langit' },
  { flag: '🇧🇿', answers: ['belize'], hint: 'Amerika Tengah • Menampilkan gambar dua pekerja (penebang kayu) di lambang negara tengah bendera' },
  { flag: '🇸🇻', answers: ['el salvador'], hint: 'Amerika Tengah • Segitiga emas dan topi Phrygian di tengah garis biru-putih-biru' },
  { flag: '🇭🇳', answers: ['honduras'], hint: 'Amerika Tengah • Lima bintang biru membentuk huruf X di tengah garis biru-putih-biru' },
  { flag: '🇳🇮', answers: ['nikaragua', 'nicaragua'], hint: 'Amerika Tengah • Segitiga sama sisi dengan pelangi dan lima gunung berapi di tengah' },
  { flag: '🇨🇷', answers: ['kosta rika', 'costa rica'], hint: 'Amerika Tengah • Tidak memiliki militer tetap, pola garis biru-putih-merah-putih-biru' },
  { flag: '🇵🇦', answers: ['panama'], hint: 'Amerika Tengah • Terusan penghubung Samudra Atlantik dan Pasifik, empat kuadran bintang merah-biru' },
  { flag: '🇨🇺', answers: ['kuba', 'cuba'], hint: 'Karibia • Satu bintang putih di segitiga merah dengan lima garis biru-putih, ibu kota Havana' },
  { flag: '🇯🇲', answers: ['jamaika', 'jamaica'], hint: 'Karibia • Silang kuning membagi segitiga hijau dan hitam, tanah kelahiran reggae' },
  { flag: '🇭🇹', answers: ['haiti'], hint: 'Karibia • Garis biru-merah dengan lambang meriam dan pohon palem di kotak putih tengah' },
  { flag: '🇩🇴', answers: ['republik dominika', 'dominika', 'dominican republic'], hint: 'Karibia • Salib putih membagi kotak biru dan merah dengan Alkitab terbuka di tengah' },
  { flag: '🇧🇸', answers: ['bahama', 'bahamas'], hint: 'Karibia • Segitiga hitam di sisi kiri dengan garis biru pirus dan kuning emas' },
  { flag: '🇧🇧', answers: ['barbados'], hint: 'Karibia • Kepala trisula patah hitam di tengah garis biru-kuning-biru' },
  { flag: '🇹🇹', answers: ['trinidad dan tobago', 'trinidad', 'trinidad and tobago'], hint: 'Karibia • Pita diagonal hitam bertepi putih di latar merah' },
  { flag: '🇩🇲', answers: ['dominika', 'dominica'], hint: 'Karibia • Burung beo Sisserou ungu di lingkaran merah tengah salib tiga warna' },
  { flag: '🇱🇨', answers: ['saint lucia', 'st lucia'], hint: 'Karibia • Segitiga kembar hitam dan kuning melambangkan puncak Pitons di latar biru' },
  { flag: '🇻🇨', answers: ['saint vincent dan grenadines', 'saint vincent', 'st vincent'], hint: 'Karibia • Tiga berlian hijau membentuk huruf V di tengah bidang kuning' },
  { flag: '🇬🇩', answers: ['grenada'], hint: 'Karibia • Pulau Rempah-rempah dengan gambar biji pala di sisi kiri bingkai merah' },
  { flag: '🇦🇬', answers: ['antigua dan barbuda', 'antigua', 'antigua and barbuda'], hint: 'Karibia • Matahari terbit emas di atas garis biru-putih diapit dua segitiga merah' },
  { flag: '🇰🇳', answers: ['saint kitts dan nevis', 'saint kitts', 'st kitts'], hint: 'Karibia • Pita diagonal hitam dengan dua bintang putih memisahkan hijau dan merah' },

  // Amerika Selatan
  { flag: '🇧🇷', answers: ['brasil', 'brazil'], hint: 'Amerika Selatan • Bola langit biru berbintang di dalam belah ketupat kuning, ibu kota Brasilia' },
  { flag: '🇦🇷', answers: ['argentina'], hint: 'Amerika Selatan • Matahari Mei di tengah garis biru muda-putih-biru muda, ibu kota Buenos Aires' },
  { flag: '🇨🇱', answers: ['chili', 'chile'], hint: 'Amerika Selatan • Satu bintang putih di kotak biru pojok kiri atas, negara memanjang di pesisir Pasifik' },
  { flag: '🇵🇪', answers: ['peru'], hint: 'Amerika Selatan • Triwarna vertikal merah-putih-merah, lokasi Machu Picchu' },
  { flag: '🇨🇴', answers: ['kolombia', 'colombia'], hint: 'Amerika Selatan • Garis kuning lebar di atas garis biru dan merah, ibu kota Bogota' },
  { flag: '🇻🇪', answers: ['venezuela'], hint: 'Amerika Selatan • Lengkungan delapan bintang putih di tengah garis kuning-biru-merah' },
  { flag: '🇪🇨', answers: ['ekuador', 'ecuador'], hint: 'Amerika Selatan • Burung kondor Andes bertengger di perisai tengah kuning-biru-merah' },
  { flag: '🇧🇴', answers: ['bolivia'], hint: 'Amerika Selatan • Terkenal dengan dataran garam Salar de Uyuni, garis merah-kuning-hijau' },
  { flag: '🇵🇾', answers: ['paraguay'], hint: 'Amerika Selatan • Satu-satunya bendera negara yang sisi depan dan belakangnya berbeda' },
  { flag: '🇺🇾', answers: ['uruguay'], hint: 'Amerika Selatan • Matahari Mei di pojok kiri atas dengan sembilan garis biru-putih, ibu kota Montevideo' },
  { flag: '🇬🇾', answers: ['guyana'], hint: 'Amerika Selatan • Anak panah emas bertepi putih di dalam segitiga merah di latar hijau' },
  { flag: '🇸🇷', answers: ['suriname'], hint: 'Amerika Selatan • Banyak keturunan Jawa, bintang kuning besar di tengah garis merah, ibu kota Paramaribo' },

  // Oseania & Pasifik
  { flag: '🇦🇺', answers: ['australia'], hint: 'Oseania • Union Jack, Bintang Persemakmuran, dan rasi Salib Selatan, ibu kota Canberra' },
  { flag: '🇳🇿', answers: ['selandia baru', 'new zealand'], hint: 'Oseania • Empat bintang merah bertepi putih membentuk Salib Selatan, ibu kota Wellington' },
  { flag: '🇵🇬', answers: ['papua nugini', 'papua new guinea'], hint: 'Oseania • Berbatasan darat langsung dengan Provinsi Papua Indonesia, bergambar burung Cenderawasih' },
  { flag: '🇫🇯', answers: ['fiji'], hint: 'Oseania • Latar biru muda dengan Union Jack dan perisai lambang negara di kanan, ibu kota Suva' },
  { flag: '🇸🇧', answers: ['kepulauan solomon', 'solomon islands', 'solomon'], hint: 'Oseania • Pita diagonal kuning dengan lima bintang putih di pojok biru, ibu kota Honiara' },
  { flag: '🇻🇺', answers: ['vanuatu'], hint: 'Oseania • Gading babi melingkar dan daun pakis di segitiga hitam berbentuk huruf Y kuning' },
  { flag: '🇼🇸', answers: ['samoa'], hint: 'Oseania • Rasi bintang Salib Selatan putih di kotak biru pojok kiri atas latar merah' },
  { flag: '🇹🇴', answers: ['tonga'], hint: 'Oseania • Salib merah di dalam kotak putih pojok kiri atas latar merah, ibu kota Nukualofa' },
  { flag: '🇰🇮', answers: ['kiribati'], hint: 'Oseania • Burung cikalang emas terbang di atas matahari terbit dan ombak biru-putih' },
  { flag: '🇫🇲', answers: ['mikronesia', 'federasi mikronesia', 'micronesia'], hint: 'Oseania • Empat bintang putih membentuk belah ketupat di latar biru muda' },
  { flag: '🇲🇭', answers: ['kepulauan marshall', 'marshall islands', 'marshall'], hint: 'Oseania • Bintang putih bersinar 24 sudut dan dua pita miring oranye-putih di latar biru' },
  { flag: '🇵🇼', answers: ['palau'], hint: 'Oseania • Lingkaran bulan purnama kuning emas sedikit ke kiri di atas latar biru langit' },
  { flag: '🇳🇷', answers: ['nauru'], hint: 'Oseania • Negara republik terkecil di dunia, garis kuning tipis dengan bintang putih 12 sudut' },
  { flag: '🇹🇻', answers: ['tuvalu'], hint: 'Oseania • Latar biru langit dengan Union Jack dan sembilan bintang kuning di sisi kanan' },
];

const IBUKOTA_BANK = [
    { negara: 'Jepang', answers: ['tokyo'], hint: 'Terletak di Pulau Honshu, kota metropolitan terbesar di dunia' },
    { negara: 'Korea Selatan', answers: ['seoul'], hint: 'Dilalui Sungai Han' },
    { negara: 'Australia', answers: ['canberra'], hint: 'Bukan Sydney maupun Melbourne' },
    { negara: 'Kanada', answers: ['ottawa'], hint: 'Bukan Toronto atau Vancouver' },
    { negara: 'Brasil', answers: ['brasilia'], hint: 'Bukan Rio de Janeiro atau Sao Paulo' },
    { negara: 'Turki', answers: ['ankara'], hint: 'Bukan Istanbul' },
    { negara: 'Swiss', answers: ['bern'], hint: 'Bukan Zurich atau Jenewa' },
    { negara: 'Mesir', answers: ['kairo', 'cairo'], hint: 'Dekat dengan Piramida Giza' },
    { negara: 'Thailand', answers: ['bangkok'], hint: 'Sering disebut Krung Thep Maha Nakhon' },
    { negara: 'Vietnam', answers: ['hanoi'], hint: 'Terletak di Vietnam bagian utara, bukan Ho Chi Minh' },
    { negara: 'Jerman', answers: ['berlin'], hint: 'Pernah terbelah oleh tembok hingga 1989' },
    { negara: 'Spanyol', answers: ['madrid'], hint: 'Terletak di bagian tengah Semenanjung Iberia' },
    { negara: 'Italia', answers: ['roma', 'rome'], hint: 'Tempat Colosseum dan Kota Vatikan berada' },
    { negara: 'Rusia', answers: ['moskow', 'moscow'], hint: 'Lokasi Kremlin dan Lapangan Merah' },
    { negara: 'India', answers: ['new delhi'], hint: 'Bukan Mumbai' },
];

const ILMUWAN_BANK = [
    { clue: 'Penemu teori relativitas (E = mc²) dan efek fotolistrik asal Jerman', answers: ['albert einstein', 'einstein'], hint: 'Nama depannya Albert' },
    { clue: 'Perumus hukum gravitasi universal dan tiga hukum gerak klasik', answers: ['isaac newton', 'sir isaac newton', 'newton'], hint: 'Terinspirasi buah apel' },
    { clue: 'Ilmuwan wanita peraih 2 Hadiah Nobel yang menemukan Polonium dan Radium', answers: ['marie curie', 'curie'], hint: 'Nama belakangnya Curie' },
    { clue: 'Pelopor listrik arus bolak-balik (AC) dan kumparan Tesla', answers: ['nikola tesla', 'tesla'], hint: 'Namanya dipakai merek mobil listrik Elon Musk' },
    { clue: 'Pencipta kernel Linux dan sistem kontrol versi Git', answers: ['linus torvalds', 'torvalds'], hint: 'Berasal dari Finlandia' },
    { clue: 'Ilmuwan Inggris pemecah mesin Enigma dan bapak ilmu komputer modern', answers: ['alan turing', 'turing'], hint: 'Namanya diabadikan jadi Turing Test' },
    { clue: 'Astronom Italia yang menemukan 4 bulan terbesar Jupiter dengan teleskop', answers: ['galileo galilei', 'galileo'], hint: 'Nama depannya Galileo' },
    { clue: 'Penemu telepon pertama kali pada tahun 1876', answers: ['alexander graham bell', 'graham bell', 'bell'], hint: 'Nama belakangnya Bell' },
    { clue: 'Penemu bola lampu pijar komersial dan fonograf asal Amerika', answers: ['thomas alfa edison', 'thomas edison', 'edison'], hint: 'Nama belakangnya Edison' },
    { clue: 'Fisikawan Inggris penulis buku A Brief History of Time yang meneliti lubang hitam', answers: ['stephen hawking', 'hawking'], hint: 'Nama belakangnya Hawking' },
];

const KUIS_SIGMA_BANK = [
  // Astronomi & Antariksa
  { cat: 'astronomi', q: 'Galaksi spiral terdekat dari Bima Sakti yang diprediksi akan bertabrakan dengan galaksi kita sekitar 4,5 miliar tahun lagi adalah?', answers: ['andromeda', 'galaksi andromeda', 'm31'], hint: 'Juga dikenal sebagai Messier 31 (M31)' },
  { cat: 'astronomi', q: 'Bintang paling terang di langit malam Bumi (selain Matahari) yang berada di rasi Canis Major adalah?', answers: ['sirius', 'bintang sirius'], hint: 'Sering dijuluki Dog Star' },
  { cat: 'astronomi', q: 'Planet di tata surya kita yang berotasi dari timur ke barat (berlawanan arah dengan mayoritas planet lain) dan merupakan planet terpanas adalah?', answers: ['venus', 'planet venus'], hint: 'Sering disebut Bintang Kejora' },
  { cat: 'astronomi', q: 'Gunung berapi terbesar di tata surya yang tingginya hampir tiga kali Gunung Everest terletak di Planet Mars, apa namanya?', answers: ['olympus mons', 'gunung olympus'], hint: 'Terletak di wilayah Tharsis, Mars' },
  { cat: 'astronomi', q: 'Satelit alami terbesar milik Planet Saturnus yang memiliki atmosfer tebal dan danau metana cair adalah?', answers: ['titan'], hint: 'Bulan terbesar kedua di tata surya setelah Ganymede' },
  { cat: 'astronomi', q: 'Satelit alami terbesar di seluruh tata surya kita yang mengorbit Planet Jupiter adalah?', answers: ['ganymede', 'ganimede'], hint: 'Ukurannya bahkan lebih besar dari Planet Merkurius' },
  { cat: 'astronomi', q: 'Planet terbesar di tata surya kita yang memiliki lebih dari 90 satelit alami dan badai raksasa di atmosfernya adalah?', answers: ['jupiter', 'planet jupiter'], hint: 'Planet kelima dari Matahari' },
  { cat: 'astronomi', q: 'Bintang super raksasa merah di bahu rasi Orion yang terkenal karena kecerahannya meredup drastis pada akhir 2019 adalah?', answers: ['betelgeuse'], hint: 'Salah satu kandidat supernova terdekat dari Bumi' },
  { cat: 'astronomi', q: 'Sistem bintang terdekat dari Matahari kita (berjarak sekitar 4,24 tahun cahaya) adalah?', answers: ['proxima centauri', 'alpha centauri'], hint: 'Berada di rasi Centaurus' },
  { cat: 'astronomi', q: 'Planet es raksasa di tata surya yang kemiringan sumbu rotasinya ekstrem hingga sekitar 98 derajat (seolah menggelinding) adalah?', answers: ['uranus', 'planet uranus'], hint: 'Planet ketujuh dari Matahari' },
  { cat: 'astronomi', q: 'Planet terjauh dari Matahari di tata surya kita yang memiliki angin supersonik tercepat adalah?', answers: ['neptunus', 'neptune', 'planet neptunus'], hint: 'Berwarna biru pekat karena gas metana' },
  { cat: 'astronomi', q: 'Batas di sekitar lubang hitam (black hole) di mana cahaya sekalipun tidak lagi dapat meloloskan diri disebut?', answers: ['event horizon', 'horizon peristiwa'], hint: 'Dalam bahasa Inggris disebut Event ...' },
  { cat: 'astronomi', q: 'Galaksi tempat Bumi dan seluruh tata surya kita berada dalam bahasa Inggris disebut?', answers: ['milky way', 'bima sakti'], hint: 'Berbentuk galaksi spiral berbatang' },
  { cat: 'astronomi', q: 'Sisa ledakan supernova yang sangat padat hingga satu sendok teh materinya bermassa miliaran ton disebut?', answers: ['bintang neutron', 'neutron star', 'pulsar'], hint: 'Terbentuk dari inti bintang masif yang runtuh' },
  { cat: 'astronomi', q: 'Satelit alami Planet Jupiter yang paling aktif secara vulkanik di tata surya dengan ratusan gunung berapi adalah?', answers: ['io'], hint: 'Namanya hanya terdiri dari dua huruf' },
  { cat: 'astronomi', q: 'Cincin batu dan es yang mengorbit di antara lintasan Planet Mars dan Planet Jupiter disebut?', answers: ['sabuk asteroid', 'asteroid belt'], hint: 'Tempat planet kerdil Ceres berada' },
  { cat: 'astronomi', q: 'Kawah atau badai antisiklon raksasa di Planet Jupiter yang telah berlangsung ratusan tahun disebut?', answers: ['bintik merah besar', 'great red spot'], hint: 'Dalam bahasa Inggris: Great Red Spot' },
  { cat: 'astronomi', q: 'Wahana antariksa NASA yang diluncurkan tahun 1977 dan menjadi benda buatan manusia terjauh di ruang antarbintang adalah?', answers: ['voyager 1', 'voyager'], hint: 'Membawa piringan emas Golden Record' },
  { cat: 'astronomi', q: 'Planet kerdil terbesar di Sabuk Kuiper yang dahulu diklasifikasikan sebagai planet kesembilan adalah?', answers: ['pluto'], hint: 'Memiliki bulan besar bernama Charon' },
  { cat: 'astronomi', q: 'Awan gas dan debu raksasa di ruang antarbintang yang menjadi tempat lahirnya bintang-bintang baru disebut?', answers: ['nebula'], hint: 'Contoh terkenalnya adalah Orion dan Pillars of Creation' },
  { cat: 'astronomi', q: 'Fase akhir bintang bermassa sedang seperti Matahari setelah kehabisan bahan bakar nuklirnya akan menyusut menjadi?', answers: ['katai putih', 'white dwarf'], hint: 'Dalam bahasa Inggris disebut White Dwarf' },
  { cat: 'astronomi', q: 'Galaksi satelit terdekat dari Bima Sakti yang terlihat dengan mata telanjang dari belahan Bumi selatan adalah?', answers: ['awan magellan', 'large magellanic cloud', 'awan magellan besar'], hint: 'Dinamai dari penjelajah Ferdinand Magellan' },
  { cat: 'astronomi', q: 'Bintang kutub utara langit saat ini yang letaknya hampir tepat di atas sumbu rotasi Bumi adalah?', answers: ['polaris', 'bintang utara', 'north star'], hint: 'Berada di ujung ekor rasi Ursa Minor' },

  // TKJ
  { cat: 'tkj', q: 'Protokol jaringan yang bertugas menerjemahkan nama domain seperti google.com menjadi alamat IP adalah?', answers: ['dns', 'domain name system'], hint: 'Singkatan 3 huruf dari Domain Name System' },
  { cat: 'tkj', q: 'Perintah di terminal Linux maupun Command Prompt Windows untuk menguji konektivitas ke sebuah host atau IP adalah?', answers: ['ping'], hint: 'Mengirimkan paket ICMP Echo Request' },
  { cat: 'tkj', q: 'Nomor port default yang digunakan oleh protokol HTTPS untuk koneksi web terenkripsi adalah?', answers: ['443', 'port 443'], hint: 'HTTP menggunakan port 80, sedangkan versi amannya tiga digit berawalan 4' },
  { cat: 'tkj', q: 'Nomor port default yang digunakan oleh layanan SSH (Secure Shell) untuk remote server adalah?', answers: ['22', 'port 22'], hint: 'Dua angka kembar setelah angka 21 (FTP)' },
  { cat: 'tkj', q: 'Layanan jaringan yang secara otomatis memberikan alamat IP, subnet mask, dan gateway kepada perangkat klien adalah?', answers: ['dhcp', 'dynamic host configuration protocol'], hint: 'Singkatan 4 huruf dari Dynamic Host Configuration Protocol' },
  { cat: 'tkj', q: 'Lapisan (layer) ke-3 pada model referensi OSI yang bertanggung jawab atas pengalamatan logis (IP) dan routing adalah?', answers: ['network', 'network layer', 'lapisan network'], hint: 'Terletak di antara Data Link dan Transport' },
  { cat: 'tkj', q: 'Jenis kabel jaringan tembaga yang umum digunakan pada jaringan LAN dengan konektor RJ-45 disebut kabel?', answers: ['utp', 'unshielded twisted pair'], hint: 'Singkatan 3 huruf: Unshielded Twisted Pair' },
  { cat: 'tkj', q: 'Urutan warna kabel standar internasional yang paling umum dipakai untuk membuat kabel LAN straight-through adalah T568A dan?', answers: ['t568b', '568b'], hint: 'Diawali pasangan warna Putih-Oranye, Oranye' },
  { cat: 'tkj', q: 'Alamat fisik unik sepanjang 48-bit (heksadesimal) yang tertanam pada kartu jaringan (NIC) disebut?', answers: ['mac address', 'mac'], hint: 'Singkatan dari Media Access Control Address' },
  { cat: 'tkj', q: 'Perangkat keras jaringan yang bekerja di Layer 3 OSI untuk menghubungkan dua atau lebih jaringan berbeda adalah?', answers: ['router'], hint: 'Contoh merek populernya adalah MikroTik dan Cisco' },
  { cat: 'tkj', q: 'Nilai subnet mask desimal standar untuk jaringan IPv4 dengan prefix /24 adalah?', answers: ['255.255.255.0'], hint: 'Tiga oktet pertama bernilai maksimal 255' },
  { cat: 'tkj', q: 'Alamat IP khusus yang digunakan untuk menguji antarmuka jaringan lokal perangkat itu sendiri (localhost) adalah?', answers: ['127.0.0.1', 'localhost'], hint: 'Berada di blok 127.0.0.0/8' },
  { cat: 'tkj', q: 'Teknologi yang membagi satu switch fisik menjadi beberapa jaringan logis terpisah disebut?', answers: ['vlan', 'virtual lan'], hint: 'Singkatan 4 huruf dari Virtual Local Area Network' },
  { cat: 'tkj', q: 'Sistem keamanan jaringan yang memantau dan menyaring lalu lintas data masuk maupun keluar berdasarkan aturan tertentu disebut?', answers: ['firewall'], hint: 'Secara harfiah berarti dinding api' },

  // Coding
  { cat: 'coding', q: 'Kernel sistem operasi open-source yang pertama kali dibuat oleh Linus Torvalds pada tahun 1991 dan menjadi dasar Ubuntu maupun Android adalah?', answers: ['linux', 'kernel linux'], hint: 'Maskotnya seekor penguin bernama Tux' },
  { cat: 'coding', q: 'Struktur data yang menerapkan prinsip LIFO (Last In, First Out) di mana elemen terakhir masuk keluar pertama adalah?', answers: ['stack', 'tumpukan'], hint: 'Kebalikan dari Queue (FIFO)' },
  { cat: 'coding', q: 'Perintah Git yang digunakan untuk mengunduh sekaligus menggabungkan perubahan terbaru dari repository remote ke branch lokal adalah?', answers: ['git pull', 'pull'], hint: 'Kebalikan dari git push' },
  { cat: 'coding', q: 'Bahasa pemrograman yang berjalan secara native di seluruh browser web dan merupakan tulang punggung pengembangan web interaktif adalah?', answers: ['javascript', 'js'], hint: 'Sering disingkat JS (bukan Java)' },
  { cat: 'coding', q: 'Kode status HTTP yang menandakan bahwa halaman atau resource yang diminta tidak ditemukan di server adalah?', answers: ['404', '404 not found'], hint: 'Tiga digit angka terkenal saat link mati' },
  { cat: 'coding', q: 'Format pertukaran data ringan berbasis teks yang menggunakan pasangan key-value dan sangat populer untuk REST API adalah?', answers: ['json', 'javascript object notation'], hint: 'Ekstensi filenya .json' },
  { cat: 'coding', q: 'Bahasa query standar yang digunakan untuk mengelola dan mengambil data dari database relasional seperti MySQL atau PostgreSQL adalah?', answers: ['sql', 'structured query language'], hint: 'Singkatan 3 huruf dari Structured Query Language' },
  { cat: 'coding', q: 'Di dalam bahasa Python, kata kunci (keyword) apa yang digunakan untuk mendefinisikan sebuah fungsi baru?', answers: ['def'], hint: 'Tiga huruf pertama dari kata define' },
  { cat: 'coding', q: 'Di JavaScript, kata kunci untuk mendeklarasikan variabel yang nilainya tidak dapat diubah ulang (konstan) adalah?', answers: ['const'], hint: 'Lima huruf pertama dari kata constant' },
  { cat: 'coding', q: 'Tipe data primitif dalam pemrograman yang hanya memiliki dua kemungkinan nilai yaitu true atau false adalah?', answers: ['boolean', 'bool'], hint: 'Dinamai dari matematikawan George Boole' },
  { cat: 'coding', q: 'Perintah pada terminal Linux untuk melihat isi direktori atau daftar file di folder saat ini adalah?', answers: ['ls'], hint: 'Dua huruf singkatan dari list' },
  { cat: 'coding', q: 'Sistem kontrol versi terdistribusi yang diciptakan oleh Linus Torvalds untuk melacak perubahan kode sumber adalah?', answers: ['git'], hint: 'Menjadi dasar platform GitHub dan GitLab' },
  { cat: 'coding', q: 'Indeks elemen pertama pada sebuah array di hampir semua bahasa pemrograman modern (seperti C, Java, Python, JS) dimulai dari angka?', answers: ['0', 'nol'], hint: 'Zero-based indexing' },

  // Umum
  { cat: 'umum', q: 'Unsur kimia dengan lambang "Au" yang merupakan logam mulia berwarna kuning adalah?', answers: ['emas', 'gold'], hint: 'Berasal dari bahasa Latin Aurum' },
  { cat: 'umum', q: 'Siapa ilmuwan penemu lampu pijar komersial yang paling terkenal?', answers: ['thomas alfa edison', 'thomas edison', 'edison'], hint: 'Ilmuwan asal Amerika Serikat' },
  { cat: 'umum', q: 'Gunung tertinggi di Pulau Jawa yang memiliki ketinggian 3.676 mdpl adalah?', answers: ['semeru', 'gunung semeru'], hint: 'Terletak di Jawa Timur dengan puncak Mahameru' },
  { cat: 'umum', q: 'Samudra terluas dan terdalam di dunia yang membentang antara Asia/Australia dan Amerika adalah?', answers: ['samudra pasifik', 'pasifik'], hint: 'Tempat Palung Mariana berada' },
  { cat: 'umum', q: 'Candi Buddha terbesar di dunia yang terletak di Magelang, Jawa Tengah adalah?', answers: ['borobudur', 'candi borobudur'], hint: 'Dibangun pada masa Dinasti Syailendra' },
  { cat: 'umum', q: 'Hewan darat tercepat di dunia yang mampu berlari hingga lebih dari 100 km/jam adalah?', answers: ['cheetah', 'citah'], hint: 'Kucing besar berbintik dari Afrika' },
];

const EXTRA_ASTRONOMI_SOAL = [
  ['Planet terkecil sekaligus terdekat dari Matahari adalah?', ['merkurius', 'mercury'], 'Planet pertama dalam tata surya'],
  ['Planet keempat dari Matahari yang dijuluki Planet Merah adalah?', ['mars', 'planet mars'], 'Memiliki dua satelit: Phobos dan Deimos'],
  ['Planet keenam dari Matahari yang terkenal dengan sistem cincin es megahnya adalah?', ['saturnus', 'saturn', 'planet saturnus'], 'Rapat jenisnya lebih kecil dari air'],
  ['Satelit alami satu-satunya yang mengorbit Bumi adalah?', ['bulan', 'moon'], 'Menyebabkan pasang surut air laut'],
  ['Bintang pusat tata surya kita yang bertipe katai kuning (G2V) adalah?', ['matahari', 'sun'], 'Menyumbang lebih dari 99,8% massa tata surya'],
  ['Dua satelit alami kecil milik Planet Mars bernama Phobos dan?', ['deimos'], 'Namanya berarti ketakutan dalam mitologi Yunani'],
  ['Satelit alami Planet Jupiter yang permukaannya dilapisi es dan diduga menyimpan samudra air cair di bawahnya adalah?', ['europa'], 'Salah satu dari empat bulan Galilean'],
  ['Satelit terbesar keempat milik Jupiter yang memiliki banyak kawah tua adalah?', ['callisto', 'kalisto'], 'Bulan Galilean terluar'],
  ['Empat bulan terbesar Jupiter yang ditemukan tahun 1610 disebut bulan?', ['galilean', 'bulan galilean'], 'Dinamai dari penemunya, Galileo Galilei'],
  ['Satelit alami Planet Saturnus yang menyemburkan geyser air es dari kutub selatannya adalah?', ['enceladus'], 'Mengorbit di dalam cincin E Saturnus'],
  ['Satelit terbesar milik Planet Neptunus yang mengorbit secara retrograde (berlawanan arah rotasi planet) adalah?', ['triton'], 'Salah satu objek terdingin di tata surya'],
  ['Satelit alami terbesar milik Planet Uranus adalah?', ['titania'], 'Diambil dari nama tokoh karya Shakespeare'],
  ['Satelit terbesar milik planet kerdil Pluto yang ukurannya hampir setengah Pluto adalah?', ['charon'], 'Sering dianggap sebagai sistem biner dengan Pluto'],
  ['Planet kerdil terbesar yang terletak di Sabuk Asteroid antara Mars dan Jupiter adalah?', ['ceres'], 'Objek terbesar di sabuk asteroid utama'],
  ['Planet kerdil di piringan tersebar tata surya yang penemuannya memicu reklasifikasi Pluto pada 2006 adalah?', ['eris'], 'Massanya sedikit lebih besar dari Pluto'],
  ['Planet kerdil berbentuk lonjong akibat rotasi cepat di Sabuk Kuiper adalah?', ['haumea'], 'Memiliki dua bulan kecil bernama Hiiaka dan Namaka'],
  ['Planet kerdil terang di Sabuk Kuiper yang dinamai dari dewa pencipta suku Rapa Nui adalah?', ['makemake'], 'Terletak di luar orbit Neptunus'],
  ['Wilayah berbentuk donat di luar orbit Neptunus yang berisi jutaan benda es kecil dan planet kerdil disebut?', ['sabuk kuiper', 'kuiper belt'], 'Asal mula komet periode pendek'],
  ['Awan bola es raksasa hipotetis yang mengelilingi tata surya di batas paling luar disebut?', ['awan oort', 'oort cloud'], 'Sumber komet periode panjang'],
  ['Komet periodik terkenal yang tampak dari Bumi setiap sekitar 75–76 tahun sekali adalah?', ['komet halley', 'halley'], 'Terakhir melintas dekat Bumi pada tahun 1986'],
  ['Teleskop luar angkasa NASA yang diluncurkan pada 1990 dan masih beroperasi mengorbit Bumi adalah?', ['hubble', 'teleskop hubble'], 'Dinamai dari astronom Edwin Hubble'],
  ['Teleskop luar angkasa inframerah penerus Hubble yang diluncurkan pada Desember 2021 adalah?', ['james webb', 'jwst', 'teleskop james webb'], 'Memiliki cermin utama berlapis emas berdiameter 6,5 meter'],
  ['Wahana penjelajah (rover) NASA yang mendarat di Kawah Jezero Mars pada Februari 2021 bersama helikopter Ingenuity adalah?', ['perseverance'], 'Membawa helikopter mini pertama di Mars'],
  ['Nama helikopter robotik kecil pertama yang berhasil terbang di atmosfer Planet Mars adalah?', ['ingenuity'], 'Terbang bersama misi Perseverance'],
  ['Wahana penjelajah NASA bertenaga nuklir yang mendarat di Kawah Gale Mars pada tahun 2012 adalah?', ['curiosity'], 'Ukurannya sebesar mobil SUV kecil'],
  ['Misi pendaratan manusia pertama di Bulan oleh NASA pada Juli 1969 adalah?', ['apollo 11'], 'Astronaut pertamanya adalah Neil Armstrong'],
  ['Siapa manusia pertama yang menginjakkan kaki di permukaan Bulan pada tahun 1969?', ['neil armstrong', 'armstrong'], 'Mengucapkan kalimat ikonik tentang langkah kecil manusia'],
  ['Siapa manusia pertama yang melakukan perjalanan ke luar angkasa pada 12 April 1961?', ['yuri gagarin', 'gagarin'], 'Kosmonaut Uni Soviet di wahana Vostok 1'],
  ['Satelit buatan manusia pertama yang diluncurkan ke orbit Bumi oleh Uni Soviet pada 1957 adalah?', ['sputnik 1', 'sputnik'], 'Memicu dimulainya Era Antariksa'],
  ['Stasiun luar angkasa internasional yang mengorbit Bumi pada ketinggian sekitar 400 km disingkat?', ['iss', 'international space station'], 'Dikelola bersama NASA, Roscosmos, ESA, JAXA, dan CSA'],
  ['Satuan jarak astronomi yang setara dengan jarak rata-rata Bumi ke Matahari (sekitar 150 juta km) disebut?', ['satuan astronomi', 'au', 'astronomical unit'], 'Disingkat AU'],
  ['Jarak yang ditempuh cahaya dalam ruang hampa selama satu tahun penuh (sekitar 9,46 triliun km) disebut?', ['tahun cahaya', 'light year'], 'Satuan jarak, bukan satuan waktu'],
  ['Satuan jarak astronomi yang nilainya setara dengan sekitar 3,26 tahun cahaya adalah?', ['parsec'], 'Singkatan dari parallax of one arcsecond'],
  ['Kecepatan cahaya dalam ruang hampa adalah sekitar berapa kilometer per detik?', ['300000', '300.000', '300000 km/s'], 'Tepatnya 299.792 km/detik'],
  ['Fenomena astronomi saat Bulan berada tepat di antara Matahari dan Bumi sehingga menutupi cahaya Matahari disebut?', ['gerhana matahari', 'solar eclipse'], 'Terjadi pada fase Bulan baru'],
  ['Fenomena astronomi saat Bumi berada tepat di antara Matahari dan Bulan sehingga bayangan Bumi menutupi Bulan disebut?', ['gerhana bulan', 'lunar eclipse'], 'Terjadi pada fase Bulan purnama'],
  ['Fenomena cahaya warna-warni di langit kutub utara Bumi akibat interaksi angin surya dengan medan magnet Bumi disebut?', ['aurora borealis', 'aurora'], 'Terjadi di lintang tinggi utara'],
  ['Fenomena cahaya aurora yang terjadi di langit belahan Bumi selatan disebut?', ['aurora australis'], 'Kebalikan dari Aurora Borealis'],
  ['Rasi bintang terkenal yang memiliki tiga bintang sejajar membentuk sabuk pemburu adalah?', ['orion'], 'Tempat bintang Betelgeuse dan Rigel berada'],
  ['Rasi bintang di langit selatan yang empat bintang utamanya membentuk salib dan sering dijadikan penunjuk arah selatan adalah?', ['crux', 'salib selatan', 'southern cross'], 'Tampak pada bendera Australia dan Selandia Baru'],
  ['Rasi bintang zodiak yang berada di antara Gemini dan Leo dengan simbol kepiting adalah?', ['cancer'], 'Tempat gugus bintang Beehive (M44)'],
  ['Bintang biru super raksasa paling terang di rasi Orion yang berada di bagian kaki sang pemburu adalah?', ['rigel'], 'Kontras dengan Betelgeuse yang berwarna merah'],
  ['Bintang paling terang di rasi Scorpius yang berwarna kemerahan dan dijuluki jantung kalajengking adalah?', ['antares'], 'Namanya berarti saingan Mars'],
  ['Bintang paling terang di rasi Lyra yang membentuk sudut segitiga musim panas adalah?', ['vega'], 'Pernah menjadi bintang kutub utara ribuan tahun lalu'],
  ['Bintang paling terang di rasi Aquila yang juga menjadi bagian dari Segitiga Musim Panas adalah?', ['altair'], 'Berotasi sangat cepat hingga bentuknya agak pepat'],
  ['Bintang super raksasa paling terang di rasi Cygnus (Angsa) adalah?', ['deneb'], 'Salah satu puncak Segitiga Musim Panas'],
  ['Bintang paling terang di rasi Taurus yang tampak sebagai mata merah sang banteng adalah?', ['aldebaran'], 'Bintang raksasa oranye'],
  ['Bintang paling terang di rasi Bootes yang merupakan bintang paling terang keempat di langit malam adalah?', ['arcturus'], 'Bintang raksasa merah di belahan langit utara'],
  ['Bintang paling terang di rasi Virgo adalah?', ['spica'], 'Sistem bintang ganda yang terang'],
  ['Bintang paling terang di rasi Leo yang berada di bagian dada singa adalah?', ['regulus'], 'Dijuluki jantung singa'],
  ['Bintang paling terang kedua di langit malam setelah Sirius yang terletak di rasi Carina adalah?', ['canopus'], 'Sering dipakai sensor navigasi wahana antariksa'],
  ['Gugus bintang terbuka terkenal di rasi Taurus yang dikenal di Indonesia sebagai Bintang Tujuh atau Kartika adalah?', ['pleiades', 'm45'], 'Messier 45'],
  ['Lubang hitam supermasif yang berada di pusat Galaksi Bima Sakti kita bernama?', ['sagittarius a*', 'sagittarius a', 'sgr a*'], 'Berada di arah rasi Sagittarius'],
  ['Lubang hitam pertama di dunia yang berhasil difoto bayangan cakrawala peristiwanya oleh Event Horizon Telescope tahun 2019 berada di galaksi?', ['m87', 'messier 87'], 'Galaksi elips raksasa di gugus Virgo'],
  ['Ledakan dahsyat yang mengakhiri hidup sebuah bintang masif disebut?', ['supernova'], 'Mampu menyinari seluruh galaksi untuk sementara waktu'],
  ['Teori kosmologi yang menjelaskan bahwa alam semesta bermula dari keadaan sangat padat dan panas sekitar 13,8 miliar tahun lalu adalah?', ['big bang', 'dentuman besar'], 'Teori Dentuman Besar'],
  ['Radiasi gelombang mikro sisa panas dari peristiwa Big Bang yang memenuhi seluruh alam semesta disingkat?', ['cmb', 'cosmic microwave background'], 'Cosmic Microwave Background'],
  ['Materi tak terlihat yang tidak memancarkan cahaya namun memengaruhi gravitasi galaksi disebut?', ['materi gelap', 'dark matter'], 'Menyusun sekitar 27% kandungan alam semesta'],
  ['Energi misterius yang menyebabkan laju pengembangan alam semesta semakin cepat disebut?', ['energi gelap', 'dark energy'], 'Menyusun sekitar 68% alam semesta'],
  ['Titik di pusat lubang hitam di mana kerapatan dan kelengkungan ruang-waktu menjadi tak terhingga disebut?', ['singularitas', 'singularity'], 'Berada di balik event horizon'],
  ['Reaksi nuklir yang menjadi sumber energi utama Matahari dan bintang-bintang dengan menggabungkan inti hidrogen menjadi helium disebut?', ['fusi nuklir', 'fusi'], 'Membutuhkan suhu jutaan derajat Kelvin'],
  ['Lapisan permukaan Matahari yang memancarkan cahaya tampak yang kita lihat sehari-hari disebut?', ['fotosfer', 'photosphere'], 'Suhunya sekitar 5.500 derajat Celsius'],
  ['Lapisan atmosfer terluar Matahari yang sangat panas dan terlihat seperti mahkota putih saat gerhana matahari total adalah?', ['korona', 'corona'], 'Suhunya mencapai jutaan derajat Celsius'],
  ['Lapisan atmosfer Matahari yang berada di antara fotosfer dan korona serta tampak kemerahan saat gerhana adalah?', ['kromosfer', 'chromosphere'], 'Berarti bola warna'],
  ['Daerah gelap yang tampak lebih dingin di permukaan fotosfer Matahari akibat aktivitas medan magnet kuat disebut?', ['bintik matahari', 'sunspot'], 'Siklusnya berulang setiap sekitar 11 tahun'],
  ['Aliran partikel bermuatan yang terus-menerus dipancarkan dari atmosfer atas Matahari ke seluruh tata surya disebut?', ['angin surya', 'solar wind'], 'Penyebab terbentuknya ekor komet menjauhi Matahari'],
  ['Batu luar angkasa yang masih melayang di ruang antariksa sebelum memasuki atmosfer Bumi disebut?', ['meteoroid'], 'Ukurannya lebih kecil dari asteroid'],
  ['Kilatan cahaya di langit malam saat meteoroid terbakar ketika memasuki atmosfer Bumi disebut?', ['meteor', 'bintang jatuh'], 'Sering disebut bintang jatuh'],
  ['Sisa batuan meteoroid yang tidak habis terbakar di atmosfer dan berhasil jatuh mencapai permukaan Bumi disebut?', ['meteorit', 'meteorite'], 'Dapat ditemukan di museum atau kawah tumbukan'],
  ['Hujan meteor tahunan populer pada bulan Agustus yang berasal dari sisa debu Komet Swift-Tuttle adalah?', ['perseid', 'hujan meteor perseid'], 'Titik radiannya berada di rasi Perseus'],
  ['Hujan meteor spektakuler pada bulan Desember yang berasal dari asteroid 3200 Phaethon adalah?', ['geminid', 'hujan meteor geminid'], 'Titik radiannya berada di rasi Gemini'],
  ['Hujan meteor pada bulan November yang berasal dari Komet Tempel-Tuttle dan beradiasi di rasi Leo adalah?', ['leonid', 'hujan meteor leonid'], 'Pernah menghasilkan badai meteor dahsyat'],
  ['Planet di luar tata surya kita yang mengorbit bintang selain Matahari disebut?', ['eksoplanet', 'exoplanet'], 'Ribuan di antaranya ditemukan oleh teleskop Kepler'],
  ['Teleskop luar angkasa NASA yang diluncurkan tahun 2009 dan menemukan ribuan eksoplanet dengan metode transit adalah?', ['kepler', 'teleskop kepler'], 'Dinamai dari astronom Johannes Kepler'],
  ['Hukum gerak planet yang menyatakan bahwa lintasan orbit planet mengelilingi Matahari berbentuk elips dicetuskan oleh?', ['johannes kepler', 'kepler'], 'Hukum I Kepler'],
  ['Astronom Italia yang pertama kali menggunakan teleskop untuk mengamati bulan-bulan Jupiter dan fase Venus adalah?', ['galileo galilei', 'galileo'], 'Tokoh penting revolusi ilmiah'],
  ['Astronom Polandia yang mencetuskan model heliosentris modern bahwa Bumi dan planet mengelilingi Matahari adalah?', ['nicolaus copernicus', 'copernicus'], 'Menggantikan model geosentris Ptolemaeus'],
  ['Astronom yang membuktikan bahwa alam semesta mengembang melalui pergeseran merah galaksi-galaksi jauh adalah?', ['edwin hubble', 'hubble'], 'Namanya diabadikan menjadi teleskop antariksa'],
  ['Fisikawan teoritis yang merumuskan teori relativitas umum yang menjelaskan gravitasi sebagai kelengkungan ruang-waktu adalah?', ['albert einstein', 'einstein'], 'Memprediksi keberadaan gelombang gravitasi'],
  ['Fisikawan Inggris penulis buku A Brief History of Time yang meneliti radiasi lubang hitam adalah?', ['stephen hawking', 'hawking'], 'Radiasi lubang hitam dinamai Radiasi Hawking'],
  ['Batas massa maksimum sebuah bintang katai putih (sekitar 1,44 kali massa Matahari) sebelum runtuh disebut batas?', ['chandrasekhar', 'batas chandrasekhar'], 'Dinamai dari Subrahmanyan Chandrasekhar'],
  ['Diagram klasifikasi bintang yang memetakan luminositas (kecerahan) terhadap suhu permukaan atau kelas spektrum bintang adalah diagram?', ['hertzsprung-russell', 'diagram hr', 'hr'], 'Disingkat Diagram H-R'],
  ['Urutan kelas spektrum bintang dari yang paling panas (biru) hingga paling dingin (merah) adalah O, B, A, F, G, K, dan?', ['m'], 'Sering dihafal dengan mnemonik Oh Be A Fine Girl/Guy Kiss Me'],
  ['Matahari kita termasuk bintang deret utama dengan kelas spektrum?', ['g', 'g2v'], 'Bintang katai kuning'],
  ['Fase evolusi Matahari sekitar 5 miliar tahun lagi saat bahan bakar hidrogen intinya habis dan ukurannya mengembang menelan Merkurius adalah?', ['raksasa merah', 'red giant'], 'Tahap sebelum menjadi nebula planeter dan katai putih'],
  ['Selubung gas bercahaya yang dilepaskan oleh bintang bermassa rendah menjelang akhir hidupnya sebelum menjadi katai putih disebut?', ['nebula planeter', 'planetary nebula'], 'Contoh terkenalnya adalah Ring Nebula (M57)'],
  ['Bintang neutron yang berotasi sangat cepat dan memancarkan berkas radiasi elektromagnetik secara berkala seperti mercusuar disebut?', ['pulsar'], 'Singkatan dari pulsating radio source'],
  ['Bintang neutron dengan medan magnet paling ekstrem di alam semesta disebut?', ['magnetar'], 'Medan magnetnya triliunan kali lebih kuat dari Bumi'],
  ['Inti galaksi aktif super terang di alam semesta jauh yang ditenagai oleh lubang hitam supermasif yang melahap materi disebut?', ['quasar'], 'Singkatan dari quasi-stellar radio source'],
  ['Fenomena pembelokan cahaya dari galaksi jauh oleh gravitasi gugus galaksi masif di depannya disebut?', ['lensa gravitasi', 'gravitational lensing'], 'Sesuai prediksi relativitas umum Einstein'],
  ['Pergeseran spektrum cahaya galaksi jauh ke arah panjang gelombang merah akibat menjauhi pengamat disebut?', ['redshift', 'pergeseran merah'], 'Bukti pengembangan alam semesta'],
  ['Titik terdekat dalam orbit sebuah planet atau komet terhadap Matahari disebut?', ['perihelion'], 'Bumi mencapai titik ini sekitar awal Januari'],
  ['Titik terjauh dalam orbit sebuah planet atau komet terhadap Matahari disebut?', ['aphelion'], 'Bumi mencapai titik ini sekitar awal Juli'],
  ['Titik terdekat dalam orbit Bulan atau satelit buatan terhadap Bumi disebut?', ['perigee'], 'Bulan purnama di titik ini tampak sebagai Supermoon'],
  ['Titik terjauh dalam orbit Bulan atau satelit buatan terhadap Bumi disebut?', ['apogee'], 'Kebalikan dari perigee'],
  ['Peristiwa saat Matahari melintasi garis khatulistiwa langit sehingga durasi siang dan malam hampir sama di seluruh Bumi disebut?', ['ekuinoks', 'equinox'], 'Terjadi setiap sekitar Maret dan September'],
  ['Peristiwa saat posisi Matahari berada paling utara atau paling selatan dari khatulistiwa langit disebut?', ['solstis', 'solstice', 'titik balik matahari'], 'Menandai awal musim panas atau dingin ekstrem'],
  ['Kemiringan sumbu rotasi Bumi yang menyebabkan terjadinya pergantian empat musim adalah sekitar berapa derajat?', ['23,5', '23.5', '23,5 derajat'], 'Tepatnya sekitar 23,44 derajat'],
  ['Periode waktu yang dibutuhkan Bumi untuk satu kali berotasi penuh pada porosnya terhadap matahari adalah?', ['24 jam', '1 hari'], 'Menyebabkan pergantian siang dan malam'],
  ['Periode waktu yang dibutuhkan Bumi untuk satu kali berevolusi penuh mengelilingi Matahari adalah?', ['365,25 hari', '365 hari', '1 tahun'], 'Seperempat hari ekstra diakumulasi menjadi tahun kabisat'],
  ['Gas penyusun utama bintang dan alam semesta dengan nomor atom 1 adalah?', ['hidrogen', 'hydrogen'], 'Menyusun sekitar 75% materi biasa alam semesta'],
  ['Unsur kedua terbanyak di alam semesta yang pertama kali ditemukan melalui spektrum cahaya Matahari sebelum di Bumi adalah?', ['helium'], 'Namanya berasal dari Helios (dewa Matahari)'],
  ['Atmosfer Planet Venus yang sangat tebal dan memerangkap panas ekstrem didominasi oleh gas?', ['karbon dioksida', 'co2'], 'Menyebabkan efek rumah kaca ekstrem'],
  ['Atmosfer Planet Bumi didominasi oleh gas apa sekitar 78%?', ['nitrogen'], 'Oksigen menempati urutan kedua sekitar 21%'],
  ['Cincin Planet Saturnus sebagian besar tersusun atas bongkahan apa?', ['es', 'es air', 'air es'], 'Memantulkan cahaya Matahari dengan sangat terang'],
  ['Planet di tata surya yang memiliki sistem cincin paling mencolok adalah Saturnus, sedangkan tiga planet lain yang juga punya cincin tipis adalah Jupiter, Uranus, dan?', ['neptunus'], 'Keempat planet raksasa memiliki cincin'],
  ['Badai heksagonal (segi enam) raksasa yang unik berada di kutub utara planet mana?', ['saturnus'], 'Ditemukan oleh misi Voyager dan dipotret detail oleh Cassini'],
  ['Wahana antariksa gabungan NASA-ESA yang mengorbit Planet Saturnus selama 13 tahun dan melepas pendarat Huygens ke Titan adalah?', ['cassini', 'cassini-huygens'], 'Mengakhiri misinya dengan terjun ke atmosfer Saturnus tahun 2017'],
  ['Wahana antariksa NASA yang terbang melintasi Pluto pada Juli 2015 dan memotret dataran es berbentuk hati Tombaugh Regio adalah?', ['new horizons'], 'Wahana tercepat saat diluncurkan dari Bumi'],
  ['Wahana antariksa NASA yang mengorbit Planet Jupiter sejak 2016 untuk meneliti struktur dalam dan medan magnetnya adalah?', ['juno'], 'Menggunakan panel surya raksasa di jarak jauh dari Matahari'],
  ['Wahana antariksa Badan Antariksa Eropa (ESA) yang pertama kali mendaratkan robot Philae di permukaan sebuah komet (67P) adalah?', ['rosetta'], 'Diluncurkan pada tahun 2004'],
  ['Komet yang menjadi target misi wahana Rosetta dan pendarat Philae pada tahun 2014 adalah komet?', ['67p', 'churyumov-gerasimenko'], 'Bentuknya mirip bebek karet'],
  ['Observatorium astronomi tertua dan terbesar di Indonesia yang terletak di Lembang, Kabupaten Bandung Barat adalah?', ['bosscha', 'observatorium bosscha'], 'Didirikan pada tahun 1923'],
  ['Lembaga penelitian penerbangan dan antariksa Indonesia yang kini terintegrasi ke dalam BRIN dulunya disingkat?', ['lapan'], 'Lembaga Penerbangan dan Antariksa Nasional'],
  ['Satelit komunikasi pertama milik Indonesia yang diluncurkan pada Juli 1976 menggunakan roket Delta NASA adalah?', ['palapa a1', 'palapa'], 'Menjadikan Indonesia negara berkembang pertama yang mengoperasikan satelit domestik'],
  ['Perusahaan antariksa swasta pendiri roket Falcon 9 yang dapat mendarat kembali secara vertikal adalah?', ['spacex'], 'Didirikan oleh Elon Musk'],
  ['Nama roket raksasa super berat generasi baru buatan SpaceX yang dirancang untuk misi ke Bulan dan Mars adalah?', ['starship'], 'Terdiri dari booster Super Heavy dan wahana Starship'],
  ['Program luar angkasa NASA modern yang bertujuan mengembalikan manusia ke Bulan untuk pertama kalinya sejak era Apollo adalah?', ['artemis'], 'Dalam mitologi Yunani, Artemis adalah saudara kembar Apollo'],
  ['Garis batas ketinggian 100 km di atas permukaan laut yang diakui secara internasional sebagai batas antara atmosfer Bumi dan luar angkasa disebut garis?', ['karman', 'garis karman'], 'Dinamai dari fisikawan Theodore von Karman'],
  ['Benda langit yang mengorbit Bumi pada ketinggian sekitar 35.786 km di atas khatulistiwa sehingga tampak diam di satu titik langit berada di orbit?', ['geostasioner', 'orbit geostasioner', 'geo'], 'Banyak dipakai oleh satelit cuaca dan telekomunikasi'],
  ['Gaya tarik-menarik antar semua benda yang memiliki massa di alam semesta disebut?', ['gravitasi', 'gaya gravitasi'], 'Menjaga planet tetap berada pada orbitnya'],
  ['Kecepatan minimum yang dibutuhkan sebuah benda agar dapat lepas dari tarikan gravitasi sebuah planet tanpa dorongan tambahan disebut?', ['kecepatan lepas', 'escape velocity'], 'Untuk Bumi nilainya sekitar 11,2 km/detik'],
  ['Gelombang riak pada kelengkungan ruang-waktu akibat tabrakan lubang hitam yang pertama kali terdeteksi oleh LIGO pada 2015 disebut?', ['gelombang gravitasi', 'gravitational waves'], 'Membuktikan prediksi Einstein 100 tahun sebelumnya'],
  ['Katalog objek langit dalam (seperti galaksi, nebula, dan gugus bintang) yang disusun oleh astronom Prancis Charles Messier memuat total berapa objek?', ['110'], 'Contohnya M1 (Nebula Kepiting) hingga M110'],
  ['Objek pertama dalam Katalog Messier (M1) yang merupakan sisa supernova tahun 1054 di rasi Taurus adalah?', ['nebula kepiting', 'crab nebula'], 'Di pusatnya terdapat pulsar yang berputar 30 kali per detik'],
  ['Galaksi spiral terkenal di rasi Canes Venatici yang sedang berinteraksi dengan galaksi pendampingnya dan disebut Whirlpool Galaxy adalah?', ['m51', 'messier 51'], 'Galaksi Pusaran'],
  ['Galaksi di rasi Virgo yang memiliki pita debu gelap mencolok dan tonjolan pusat besar sehingga dijuluki Galaksi Sombrero adalah?', ['m104', 'messier 104', 'sombrero'], 'Mirip topi khas Meksiko'],
  ['Gugus galaksi lokal tempat Galaksi Bima Sakti, Andromeda, dan Triangulum berada disebut?', ['grup lokal', 'local group'], 'Berisi lebih dari 50 galaksi'],
  ['Struktur jaringan filamen raksasa tempat jutaan galaksi tersusun di alam semesta sering disebut sebagai?', ['cosmic web', 'jaring kosmik'], 'Dipisahkan oleh ruang kosong luas bernama void'],
  ['Asteroid terbesar kedua di Sabuk Asteroid setelah Ceres yang pernah dikunjungi wahana Dawn adalah?', ['vesta'], 'Sangat terang hingga kadang terlihat mata telanjang'],
  ['Asteroid dekat Bumi yang sampel batuannya berhasil dibawa pulang ke Bumi oleh misi OSIRIS-REx NASA pada tahun 2023 adalah?', ['bennu'], 'Mengandung molekul organik kaya karbon dan air'],
  ['Asteroid yang sampelnya dibawa pulang ke Bumi oleh wahana Hayabusa2 milik badan antariksa Jepang (JAXA) adalah?', ['ryugu'], 'Misi sukses pada Desember 2020'],
  ['Misi uji pertahanan planet NASA pada tahun 2022 yang sengaja menabrakkan wahana ke bulan asteroid Dimorphos untuk mengubah orbitnya disingkat?', ['dart'], 'Double Asteroid Redirection Test'],
  ['Nama titik keseimbangan gravitasi antara dua benda besar (seperti Matahari dan Bumi) tempat teleskop James Webb diparkir (L2) disebut titik?', ['lagrange', 'titik lagrange'], 'Dinamai dari matematikawan Joseph-Louis Lagrange'],
  ['Instrumen optik yang digunakan astronom untuk menguraikan cahaya bintang menjadi pelangi warna guna mengetahui komposisi kimianya disebut?', ['spektroskop', 'spektrograf'], 'Setiap unsur kimia memiliki garis spektrum unik'],
  ['Fenomena optik saat cahaya bintang tampak berkelap-kelip ketika dilihat dari permukaan Bumi disebabkan oleh turbulensi apa?', ['atmosfer', 'atmosfer bumi'], 'Planet tidak berkelap-kelip sekuat bintang karena ukuran sudutnya lebih besar'],
  ['Fase Bulan ketika seluruh permukaan Bulan yang menghadap Bumi tersinari Matahari secara penuh disebut?', ['purnama', 'bulan purnama', 'full moon'], 'Terjadi saat Bulan beroposisi dengan Matahari'],
  ['Fase Bulan ketika sisi Bulan yang menghadap Bumi tidak tersinari Matahari sehingga tampak gelap dari Bumi disebut?', ['bulan baru', 'new moon', 'bulan mati'], 'Awal penanggalan kalender lunar/hijriah'],
  ['Bulan sabit tipis pertama yang tampak sesaat setelah Matahari terbenam dan menjadi penanda awal bulan dalam kalender Hijriah disebut?', ['hilal'], 'Diamati melalui metode rukyat'],
  ['Jenis kalender yang perhitungannya didasarkan pada siklus revolusi Bumi mengelilingi Matahari disebut kalender?', ['syamsiah', 'matahari', 'solar'], 'Contohnya adalah kalender Masehi'],
  ['Jenis kalender yang perhitungannya didasarkan pada siklus fase Bulan mengelilingi Bumi disebut kalender?', ['kamariah', 'bulan', 'lunar'], 'Contohnya adalah kalender Hijriah'],
  ['Planet mana di tata surya kita yang memiliki hari (periode rotasi) lebih panjang daripada tahunnya (periode revolusi)?', ['venus'], 'Satu hari sidereal di Venus sekitar 243 hari Bumi, sedangkan tahunnya 225 hari Bumi'],
  ['Planet mana di tata surya kita yang memiliki periode rotasi tercepat (sekitar 9 jam 55 menit)?', ['jupiter'], 'Rotasi cepatnya membuat bagian ekuator Jupiter menggembung'],
  ['Planet mana di tata surya kita yang memiliki kerapatan rata-rata paling rendah sehingga secara teori bisa mengapung di bak air raksasa?', ['saturnus'], 'Kerapatannya sekitar 0,687 gram per sentimeter kubik'],
  ['Nama bulan terbesar milik Planet Neptunus yang memiliki geyser nitrogen cair adalah?', ['triton'], 'Ditemukan oleh William Lassell pada tahun 1846'],
  ['Nama ngarai raksasa di Planet Mars yang panjangnya lebih dari 4.000 km dan jauh lebih besar dari Grand Canyon di Bumi adalah?', ['valles marineris'], 'Dinamai dari wahana Mariner 9'],
  ['Nama kutub es di Planet Mars yang tersusun dari campuran es air dan es kering (karbon dioksida beku) disebut?', ['tudung es kutub', 'polar ice caps', 'es kutub'], 'Membesar dan mengecil mengikuti musim di Mars'],
  ['Nama pendarat (lander) NASA yang berhasil mendarat di Mars tahun 1976 dan mengirimkan foto berwarna pertama dari permukaan Mars adalah?', ['viking 1', 'viking'], 'Bagian dari program Viking'],
  ['Cincin debu tipis yang mengelilingi Planet Jupiter dan Uranus sebagian besar berasal dari tumbukan mikrometeorit pada apa?', ['satelit', 'bulan', 'satelit kecil'], 'Debu terlepas dari permukaan bulan-bulan bagian dalam'],
  ['Bintang variabel yang kecerahannya berdenyut secara teratur dan digunakan astronom sebagai lilin standar pengukur jarak galaksi disebut variabel?', ['cepheids', 'cepheid', 'sefeid'], 'Hubungan periode-luminositasnya ditemukan oleh Henrietta Swan Leavitt'],
  ['Astronom wanita Amerika yang menemukan hubungan periode-luminositas bintang variabel Cepheid yang memungkinkan pengukuran jarak alam semesta adalah?', ['henrietta swan leavitt', 'henrietta leavitt', 'leavitt'], 'Salah satu komputer Harvard yang berjasa besar'],
  ['Zona di sekitar sebuah bintang di mana suhu memungkinkan air tetap berbentuk cair di permukaan planet berbatu disebut zona?', ['laik huni', 'habitable zone', 'goldilocks'], 'Sering dijuluki Zona Goldilocks'],
  ['Galaksi spiral yang merupakan anggota terbesar ketiga di Grup Lokal setelah Andromeda dan Bima Sakti adalah Galaksi?', ['triangulum', 'm33', 'messier 33'], 'Berada di rasi Triangulum'],
  ['Gugus bola bintang paling terang dan terbesar di Galaksi Bima Sakti yang terlihat seperti bintang kabur dari langit selatan adalah?', ['omega centauri'], 'Berisi sekitar 10 juta bintang tua'],
  ['Nama fenomena saat sebuah planet tampak bergerak mundur dari timur ke barat di langit malam akibat perbedaan kecepatan orbit dengan Bumi adalah gerak?', ['retrograde', 'gerak semu mundur'], 'Sering diamati pada Planet Mars saat oposisi'],
  ['Posisi ketika sebuah planet luar (seperti Mars atau Jupiter) berada tepat berseberangan dengan Matahari jika dilihat dari Bumi sehingga tampak paling terang disebut?', ['oposisi', 'opposition'], 'Waktu terbaik untuk mengamati planet luar'],
  ['Posisi ketika dua atau lebih benda langit tampak sangat berdekatan satu sama lain di langit malam jika dilihat dari Bumi disebut?', ['konjungsi', 'conjunction'], 'Contohnya konjungsi Jupiter dan Saturnus'],
  ['Peristiwa langka saat Planet Merkurius atau Venus melintas tepat di depan piringan Matahari seperti titik hitam kecil disebut?', ['transit'], 'Transit Venus hanya terjadi sepasang setiap lebih dari 100 tahun'],
  ['Satuan suhu mutlak yang umum digunakan oleh astronom untuk mengukur suhu permukaan bintang adalah?', ['kelvin'], 'Nol mutlak adalah 0 Kelvin (-273,15 derajat Celsius)'],
  ['Warna bintang yang memiliki suhu permukaan paling panas (di atas 30.000 Kelvin) adalah?', ['biru', 'blue'], 'Sedangkan bintang paling dingin berwarna merah'],
  ['Alat astronomi kuno yang digunakan untuk menentukan posisi benda langit dan waktu sebelum era teleskop modern adalah?', ['astrolab', 'astrolabe'], 'Sangat berkembang pada zaman keemasan ilmu pengetahuan Islam'],
  ['Kawah tumbukan meteorit raksasa yang sangat terawetkan di negara bagian Arizona, Amerika Serikat dikenal sebagai Kawah?', ['barringer', 'meteor crater'], 'Terbentuk sekitar 50.000 tahun lalu'],
  ['Kawah purba raksasa yang terkubur di Semenanjung Yukatan, Meksiko yang diyakini sebagai lokasi tumbukan asteroid pemusnah dinosaurus adalah Kawah?', ['chicxulub'], 'Terjadi sekitar 66 juta tahun lalu'],
  ['Lapisan batas geologis kaya unsur iridium yang menandai tumbukan asteroid pemusnah dinosaurus dikenal sebagai batas?', ['k-pg', 'k-t'], 'Batas Kapur-Paleogen'],
  ['Planet mana yang memiliki angin badai tercepat di tata surya dengan kecepatan mencapai lebih dari 2.000 km/jam?', ['neptunus'], 'Meskipun paling jauh dari Matahari, atmosfernya sangat dinamis'],
  ['Nama wahana antariksa kembar NASA yang diluncurkan tahun 1977 dan keduanya kini telah mencapai ruang antarbintang adalah Voyager 1 dan?', ['voyager 2'], 'Satu-satunya wahana yang pernah mengunjungi Uranus dan Neptunus'],
  ['Nama pesan audio-visual dalam piringan tembaga berlapis emas yang dibawa oleh wahana Voyager 1 dan 2 ke luar tata surya adalah?', ['golden record', 'voyager golden record'], 'Berisi salam dalam 55 bahasa termasuk bahasa Indonesia, serta musik gamelan Jawa'],
  ['Nama tempat peluncuran roket utama milik NASA di Florida yang menjadi lokasi peluncuran misi Apollo dan Space Shuttle adalah?', ['cape canaveral', 'kennedy space center'], 'Terletak di pesisir timur Florida'],
  ['Nama kosmodrom bersejarah di Kazakhstan tempat Yuri Gagarin dan Sputnik 1 diluncurkan adalah Kosmodrom?', ['baikonur'], 'Kosmodrom operasional tertua dan terbesar di dunia'],
  ['Wahana antariksa milik Tiongkok yang pertama kali berhasil mendarat di sisi jauh Bulan (far side of the Moon) pada tahun 2019 adalah?', ['change 4', 'chang e 4'], 'Dinamai dari dewi Bulan dalam mitologi Tiongkok'],
  ['Misi eksplorasi Bulan milik India yang berhasil mendaratkan wahana di dekat kutub selatan Bulan pada Agustus 2023 adalah?', ['chandrayaan-3', 'chandrayaan 3'], 'Menjadikan India negara keempat yang mendarat mulus di Bulan'],
  ['Nama efek optik saat cahaya Matahari terakhir menyinari pegunungan di tepi Bulan tepat sebelum gerhana matahari total sehingga tampak seperti cincin berlian adalah?', ['diamond ring', 'cincin berlian'], 'Disertai fenomena manik-manik Baily (Bailys beads)'],
  ['Nama sabuk radiasi bermuatan energi tinggi yang terperangkap oleh medan magnet Bumi di sekitar planet kita adalah Sabuk?', ['van allen', 'sabuk van allen'], 'Ditemukan oleh James Van Allen pada tahun 1958'],
  ['Istilah untuk materi antarbintang yang terdiri dari gas dan debu tipis yang mengisi ruang di antara bintang-bintang dalam galaksi adalah medium?', ['antarbintang', 'interstellar medium', 'ism'], 'Bahan baku pembentukan bintang baru'],
  ['Bintang yang masih dalam tahap awal pembentukan dari keruntuhan awan molekul sebelum memulai fusi hidrogen stabil disebut?', ['protobintang', 'protostar'], 'Masih dikelilingi piringan akresi gas dan debu'],
  ['Piringan gas dan debu yang berputar mengelilingi bintang muda tempat planet-planet mulai terbentuk disebut piringan?', ['protoplanet', 'protoplanetary disk'], 'Sering diamati oleh teleskop radio ALMA'],
  ['Jaringan teleskop radio raksasa di Gurun Atacama, Chili yang mengamati alam semesta dingin pada panjang gelombang milimeter disingkat?', ['alma'], 'Atacama Large Millimeter/submillimeter Array'],
  ['Fenomena pelepasan energi magnetik tiba-tiba yang sangat kuat di atmosfer Matahari yang memancarkan kilatan radiasi disebut?', ['suar surya', 'solar flare'], 'Dapat mengganggu komunikasi radio di Bumi'],
  ['Lontaran miliaran ton plasma dan medan magnet dari korona Matahari ke ruang antariksa yang dapat memicu badai geomagnetik di Bumi disingkat?', ['cme', 'coronal mass ejection'], 'Coronal Mass Ejection'],
  ['Garis khayal di bola langit yang merupakan lintasan semu tahunan Matahari di antara rasi-rasi bintang zodiak disebut?', ['ekliptika', 'ecliptic'], 'Bidang orbit Bumi mengelilingi Matahari'],
  ['Dua belas rasi bintang yang dilalui oleh lintasan ekliptika Matahari sepanjang tahun dikenal sebagai rasi?', ['zodiak', 'zodiac'], 'Contohnya Aries, Taurus, Gemini, hingga Pisces'],
  ['Gerakan goyangan lambat sumbu rotasi Bumi yang menyelesaikan satu siklus setiap sekitar 26.000 tahun disebut?', ['presesi', 'precession'], 'Menyebabkan posisi bintang kutub bergeser perlahan'],
  ['Bintang apa yang akan menjadi bintang kutub utara Bumi sekitar 12.000 tahun dari sekarang akibat presesi sumbu Bumi?', ['vega'], 'Bintang terang di rasi Lyra'],
  ['Nama bulan terbesar milik Planet Uranus yang namanya diambil dari tokoh ratu peri adalah?', ['titania'], 'Ditemukan oleh William Herschel pada 1787'],
  ['Nama astronom Inggris-Jerman yang menemukan Planet Uranus pada tahun 1781 adalah?', ['william herschel', 'herschel'], 'Awalnya mengira Uranus adalah sebuah komet'],
  ['Planet pertama yang ditemukan menggunakan perhitungan matematis sebelum benar-benar diamati lewat teleskop pada tahun 1846 adalah?', ['neptunus'], 'Diprediksi oleh Urbain Le Verrier dan John Couch Adams'],
  ['Nama astronom Amerika yang menemukan Pluto pada tahun 1930 di Observatorium Lowell adalah?', ['clyde tombaugh', 'tombaugh'], 'Menggunakan alat pembanding pelat foto bernama blink comparator'],
  ['Nama teori yang menyatakan bahwa Bulan terbentuk akibat tabrakan raksasa antara Bumi muda dengan protoplanet seukuran Mars bernama Theia adalah teori?', ['giant impact', 'tumbukan raksasa'], 'Menjelaskan mengapa Bulan memiliki inti besi yang kecil'],
  ['Nama protoplanet seukuran Mars yang dihipotesiskan menabrak Bumi muda dan membentuk Bulan adalah?', ['theia'], 'Dalam mitologi Yunani, Theia adalah ibu dari Selene (dewi Bulan)'],
  ['Nama dataran gelap luas di permukaan Bulan yang terbentuk dari aliran lava basal purba dan dulunya dikira lautan oleh astronom kuno adalah?', ['maria', 'mare'], 'Contoh terkenalnya adalah Mare Tranquillitatis (Laut Ketenangan)'],
  ['Nama wilayah dataran tinggi terang yang penuh kawah di permukaan Bulan disebut?', ['terrae', 'highlands'], 'Lebih tua daripada wilayah maria'],
  ['Fenomena di mana periode rotasi Bulan sama persis dengan periode revolusinya mengelilingi Bumi sehingga sisi Bulan yang menghadap Bumi selalu sama disebut?', ['penguncian pasang surut', 'tidal locking'], 'Sisi jauh Bulan baru pertama kali difoto pada tahun 1959'],
  ['Wahana antariksa Uni Soviet yang pertama kali memotret sisi jauh Bulan pada tahun 1959 adalah?', ['luna 3'], 'Mengungkapkan bahwa sisi jauh Bulan jauh lebih banyak kawah'],
  ['Nama lapisan atmosfer teratas Bumi tempat satelit-satelit orbit rendah dan ISS mengorbit sebelum menyatu dengan ruang hampa adalah?', ['termosfer', 'eksosfer'], 'Berada di atas mesosfer'],
  ['Singkatan dari orbit Bumi rendah yang berada pada ketinggian sekitar 160 hingga 2.000 km adalah?', ['leo', 'low earth orbit'], 'Tempat ribuan satelit Starlink dan ISS berada'],
  ['Istilah untuk sampah antariksa berupa bangkai satelit tua, tahap roket bekas, dan serpihan yang mengorbit Bumi disebut?', ['space debris', 'sampah antariksa'], 'Bergerak dengan kecepatan puluhan ribu km/jam'],
  ['Skenario berantai tabrakan sampah antariksa di orbit rendah yang dapat membuat orbit Bumi tidak dapat digunakan lagi disebut sindrom?', ['kessler', 'sindrom kessler'], 'Diusulkan oleh ilmuwan NASA Donald J. Kessler'],
  ['Bintang ganda di rasi Ursa Major yang sering digunakan untuk menguji ketajaman penglihatan mata telanjang adalah Mizar dan?', ['alcor'], 'Terletak di bagian gagang Biduk Besar (Big Dipper)'],
  ['Pola tujuh bintang terang di rasi Ursa Major yang bentuknya menyerupai gayung atau biduk dikenal sebagai?', ['big dipper', 'biduk besar'], 'Dua bintang di ujung mangkuknya menunjuk langsung ke Polaris'],
  ['Gugus bintang terbuka yang membentuk pola kepala banteng berbentuk huruf V di rasi Taurus adalah?', ['hyades'], 'Gugus terbuka terdekat dari tata surya kita'],
  ['Nebula emisi terang di rasi Orion yang tampak seperti bintang kabur di bawah sabuk Orion dan mudah dilihat dengan binokular adalah?', ['nebula orion', 'm42', 'messier 42'], 'Tempat pembibitan ribuan bintang baru'],
  ['Tiga pilar gas dan debu raksasa di Nebula Elang (M16) yang sangat ikonik dipotret oleh Hubble dan James Webb dikenal sebagai?', ['pillars of creation', 'pilar penciptaan'], 'Terletak sekitar 6.500 tahun cahaya dari Bumi'],
  ['Galaksi spiral terbesar yang paling dekat dengan Bima Sakti yang memiliki sekitar satu triliun bintang adalah?', ['andromeda', 'm31'], 'Dapat dilihat dengan mata telanjang di langit gelap'],
  ['Nama komet terang tahun 1997 yang tampak dengan mata telanjang selama berbulan-bulan di langit malam adalah Komet?', ['hale-bopp'], 'Salah satu komet paling banyak diamati di abad ke-20'],
  ['Nama komet yang pecah menjadi berkeping-keping dan menabrak Planet Jupiter secara spektakuler pada Juli 1994 adalah Komet?', ['shoemaker-levy 9'], 'Meninggalkan bekas tumbukan gelap di atmosfer Jupiter'],
  ['Planet mana di tata surya yang memiliki gunung tertinggi sekaligus lembah terdalam di seluruh tata surya?', ['mars'], 'Gunung Olympus Mons dan lembah Valles Marineris'],
  ['Apa nama batuan luar angkasa yang tersusun dari campuran es, debu, dan batuan yang membentuk ekor bercahaya saat mendekati Matahari?', ['komet', 'comet'], 'Sering dijuluki bola salju kotor'],
  ['Bagian kepala berkabut terang yang mengelilingi inti sebuah komet saat mendekati Matahari disebut?', ['koma', 'coma'], 'Terbentuk akibat sublimasi es pada inti komet'],
  ['Dua jenis ekor utama yang dimiliki oleh sebuah komet adalah ekor debu dan ekor?', ['ion', 'gas', 'plasma'], 'Ekor ion selalu mengarah lurus menjauhi Matahari'],
  ['Nama titik di langit tempat hujan meteor tampak memancar keluar disebut titik?', ['radian', 'radiant'], 'Nama hujan meteor biasanya diambil dari rasi bintang tempat titik radian berada'],
  ['Satuan kecerahan tampak bintang di langit malam (semakin kecil atau negatif angkanya, semakin terang bintangnya) disebut?', ['magnitudo', 'magnitudo tampak'], 'Sirius memiliki magnitudo tampak sekitar -1,46'],
  ['Alat bantu pengamatan langit berbentuk peta bintang melingkar yang dapat diputar sesuai tanggal dan jam pengamatan disebut?', ['planisphere', 'planisfer'], 'Sangat berguna bagi astronom amatir pemula'],
  ['Bagian bayangan inti yang paling gelap saat terjadi gerhana matahari atau gerhana bulan disebut?', ['umbra'], 'Pengamat di wilayah umbra mengalami gerhana total'],
  ['Bagian bayangan luar yang lebih samar dan hanya menutupi sebagian cahaya saat gerhana disebut?', ['penumbra'], 'Pengamat di wilayah penumbra mengalami gerhana sebagian'],
  ['Jenis gerhana matahari langka ketika Bulan berada dekat titik apogee sehingga tampak lebih kecil dari Matahari dan menyisakan cincin cahaya terang disebut gerhana matahari?', ['cincin', 'annular', 'gerhana matahari cincin'], 'Terjadi saat ukuran sudut Bulan lebih kecil dari Matahari'],
  ['Warna kemerahan yang tampak pada Bulan saat terjadi gerhana bulan total disebabkan oleh pembiasan cahaya Matahari oleh atmosfer Bumi dan sering dijuluki?', ['blood moon', 'bulan darah'], 'Terjadi karena hamburan Rayleigh pada atmosfer Bumi'],
  ['Fenomena langit ketika bulan purnama kedua terjadi dalam satu bulan kalender Masehi yang sama dikenal dengan istilah?', ['blue moon', 'bulan biru'], 'Terjadi setiap sekitar 2,7 tahun sekali'],
  ['Bintang katai merah terdekat dari tata surya yang memiliki eksoplanet berbatu Proxima Centauri b adalah?', ['proxima centauri'], 'Bagian dari sistem tiga bintang Alpha Centauri'],
  ['Sistem bintang terdekat dari Matahari yang terdiri dari tiga bintang (Alpha Centauri A, B, dan Proxima) berada di rasi?', ['centaurus'], 'Hanya terlihat jelas dari belahan Bumi selatan'],
  ['Nama satelit alami Planet Saturnus yang memiliki permukaan dua warna (satu belahan gelap pekat seperti arang dan satu belahan terang seperti salju) adalah?', ['iapetus'], 'Memiliki punggung pegunungan raksasa di sepanjang ekuatornya'],
  ['Nama satelit alami Planet Saturnus yang memiliki kawah tumbukan raksasa Herschel hingga bentuknya mirip Death Star di film Star Wars adalah?', ['mimas'], 'Bulan utama terkecil dan terdalam milik Saturnus'],
  ['Nama fenomena langit saat semua planet tampak berbaris di satu sisi Matahari dalam bidang ekliptika secara populer sering disebut?', ['parade planet', 'planetary alignment'], 'Terjadi karena semua planet mengorbit pada bidang yang hampir datar'],
];

const EXTRA_TKJ_SOAL = [
  ['Nomor port default yang digunakan oleh protokol HTTP untuk lalu lintas web tidak terenkripsi adalah?', ['80', 'port 80'], 'Port standar web sebelum HTTPS'],
  ['Nomor port default yang digunakan oleh protokol FTP untuk transfer data kontrol adalah?', ['21', 'port 21'], 'File Transfer Protocol'],
  ['Nomor port default yang digunakan oleh protokol Telnet untuk akses remote tidak terenkripsi adalah?', ['23', 'port 23'], 'Digantikan oleh SSH (port 22) demi keamanan'],
  ['Nomor port default yang digunakan oleh protokol SMTP untuk mengirim email adalah?', ['25', 'port 25'], 'Simple Mail Transfer Protocol'],
  ['Nomor port default yang digunakan oleh protokol DNS untuk resolusi nama domain adalah?', ['53', 'port 53'], 'Bekerja menggunakan UDP dan TCP'],
  ['Nomor port default yang digunakan oleh protokol POP3 untuk mengambil email dari server adalah?', ['110', 'port 110'], 'Post Office Protocol versi 3'],
  ['Nomor port default yang digunakan oleh protokol IMAP untuk sinkronisasi email di server adalah?', ['143', 'port 143'], 'Internet Message Access Protocol'],
  ['Nomor port default yang digunakan oleh protokol SNMP untuk pemantauan perangkat jaringan adalah?', ['161', 'port 161'], 'Simple Network Management Protocol'],
  ['Nomor port default yang digunakan oleh protokol RDP (Remote Desktop Protocol) Windows adalah?', ['3389', 'port 3389'], 'Digunakan untuk remote GUI Windows'],
  ['Nomor port default yang digunakan oleh server database MySQL adalah?', ['3306', 'port 3306'], 'Database relasional open-source populer'],
  ['Nomor port default yang digunakan oleh server database PostgreSQL adalah?', ['5432', 'port 5432'], 'Empat digit berurutan menurun dari 5 ke 2'],
  ['Protokol lapisan transport yang bersifat connection-oriented dan menjamin pengiriman paket secara andal adalah?', ['tcp', 'transmission control protocol'], 'Menggunakan mekanisme three-way handshake'],
  ['Protokol lapisan transport yang bersifat connectionless dan cepat tanpa pengecekan ulang paket (cocok untuk streaming/DNS) adalah?', ['udp', 'user datagram protocol'], 'Lebih ringan daripada TCP'],
  ['Proses pembentukan koneksi pada protokol TCP yang terdiri dari SYN, SYN-ACK, dan ACK disebut?', ['three-way handshake', '3-way handshake'], 'Jabat tangan tiga arah'],
  ['Protokol yang digunakan oleh perintah ping dan traceroute untuk mengirim pesan kesalahan serta diagnostik jaringan adalah?', ['icmp', 'internet control message protocol'], 'Internet Control Message Protocol'],
  ['Protokol yang bertugas menerjemahkan alamat IP (Layer 3) menjadi alamat fisik MAC Address (Layer 2) di jaringan lokal adalah?', ['arp', 'address resolution protocol'], 'Address Resolution Protocol'],
  ['Berapa total jumlah lapisan (layer) pada model referensi jaringan OSI?', ['7', '7 layer', 'tujuh'], 'Dari Physical hingga Application'],
  ['Lapisan ke-1 (paling bawah) pada model OSI yang berkaitan dengan kabel, sinyal listrik, dan bit adalah?', ['physical', 'physical layer', 'lapisan physical'], 'Berurusan langsung dengan media transmisi fisik'],
  ['Lapisan ke-2 pada model OSI yang menggunakan MAC Address dan tempat switch bekerja adalah?', ['data link', 'data link layer', 'lapisan data link'], 'Terbagi menjadi sublayer LLC dan MAC'],
  ['Lapisan ke-4 pada model OSI yang menangani segmentasi data dan port (TCP/UDP) adalah?', ['transport', 'transport layer', 'lapisan transport'], 'Menghubungkan host-to-host'],
  ['Lapisan ke-5 pada model OSI yang bertugas membuka, mengelola, dan menutup sesi komunikasi antar aplikasi adalah?', ['session', 'session layer', 'lapisan session'], 'Mengatur dialog antar perangkat'],
  ['Lapisan ke-6 pada model OSI yang menangani format data, enkripsi, dan kompresi adalah?', ['presentation', 'presentation layer', 'lapisan presentation'], 'Contohnya JPEG, ASCII, dan enkripsi SSL/TLS'],
  ['Lapisan ke-7 (paling atas) pada model OSI yang berinteraksi langsung dengan aplikasi pengguna seperti HTTP dan DNS adalah?', ['application', 'application layer', 'lapisan application'], 'Lapisan terdekat dengan pengguna akhir'],
  ['Berapa jumlah lapisan pada model arsitektur jaringan TCP/IP modern?', ['4', '4 layer', 'empat'], 'Network Access, Internet, Transport, dan Application'],
  ['Berapa panjang bit dari sebuah alamat IPv4 standar?', ['32', '32 bit', '32-bit'], 'Terdiri dari 4 oktet masing-masing 8 bit'],
  ['Berapa panjang bit dari sebuah alamat IPv6?', ['128', '128 bit', '128-bit'], 'Ditulis dalam format heksadesimal dipisahkan titik dua'],
  ['Alamat IPv4 khusus yang menunjuk ke antarmuka loopback perangkat sendiri dalam format singkat IPv6 ditulis sebagai?', ['::1'], 'Setara dengan 127.0.0.1 pada IPv4'],
  ['Teknologi penerjemahan alamat IP privat jaringan lokal menjadi alamat IP publik agar dapat mengakses internet disingkat?', ['nat', 'network address translation'], 'Network Address Translation'],
  ['Jenis NAT yang memetakan banyak alamat IP privat ke satu alamat IP publik menggunakan nomor port berbeda disebut?', ['pat', 'nat overload', 'masquerade'], 'Port Address Translation / Masquerade di MikroTik'],
  ['Rentang alamat IPv4 kelas A yang dikhususkan untuk jaringan privat dimulai dengan oktet pertama angka?', ['10', '10.0.0.0'], 'Blok 10.0.0.0/8'],
  ['Rentang alamat IPv4 kelas C yang paling sering digunakan sebagai IP privat router rumahan adalah?', ['192.168.0.0', '192.168'], 'Blok 192.168.0.0/16'],
  ['Alamat IP terakhir dalam sebuah subnet yang digunakan untuk mengirim paket ke seluruh host dalam jaringan tersebut disebut alamat?', ['broadcast', 'broadcast address'], 'Semua bit host bernilai 1'],
  ['Alamat IP pertama dalam sebuah subnet yang mengidentifikasi identitas jaringan itu sendiri disebut alamat?', ['network', 'network address', 'network id'], 'Semua bit host bernilai 0'],
  ['Berapa jumlah alamat IP host yang dapat digunakan (usable host) pada jaringan IPv4 dengan prefix /24?', ['254'], '256 total IP dikurangi 1 network dan 1 broadcast'],
  ['Nilai subnet mask desimal untuk jaringan IPv4 dengan prefix /16 adalah?', ['255.255.0.0'], 'Dua oktet pertama bernilai 255'],
  ['Nilai subnet mask desimal untuk jaringan IPv4 dengan prefix /8 adalah?', ['255.0.0.0'], 'Oktet pertama bernilai 255'],
  ['Nilai subnet mask desimal untuk jaringan IPv4 dengan prefix /30 yang umum dipakai untuk link point-to-point antar router adalah?', ['255.255.255.252'], 'Hanya menyediakan 2 alamat host usable'],
  ['Metode pembagian jaringan IP menjadi sub-jaringan dengan ukuran prefix yang berbeda-beda sesuai kebutuhan host disingkat?', ['vlsm', 'variable length subnet mask'], 'Variable Length Subnet Mask'],
  ['Notasi penulisan alamat IP yang menggabungkan alamat jaringan dan panjang prefix menggunakan garis miring (contoh: 192.168.1.0/24) disingkat?', ['cidr', 'classless inter-domain routing'], 'Classless Inter-Domain Routing'],
  ['Konektor standar berisi 8 pin yang dipasang pada ujung kabel jaringan UTP/STP adalah?', ['rj45', 'rj-45'], 'Registered Jack 45'],
  ['Konektor telepon berisi 4 atau 6 pin yang ukurannya lebih kecil dari RJ-45 adalah?', ['rj11', 'rj-11'], 'Umumnya digunakan pada kabel telepon PSTN/DSL'],
  ['Tang khusus yang digunakan untuk menjepit dan memasang konektor RJ-45 ke kabel UTP disebut tang?', ['crimping', 'tang crimping'], 'Memiliki pemotong, pengupas, dan penjepit pin'],
  ['Alat ukur jaringan sederhana yang digunakan untuk mengecek urutan dan sambungan 8 pin kabel LAN UTP adalah?', ['lan tester', 'cable tester'], 'Memiliki lampu indikator nomor 1 sampai 8'],
  ['Jenis susunan kabel LAN UTP yang kedua ujungnya menggunakan standar yang sama (misal T568B ke T568B) disebut kabel?', ['straight', 'straight-through', 'kabel straight'], 'Untuk menghubungkan perangkat berbeda jenis seperti PC ke Switch'],
  ['Jenis susunan kabel LAN UTP yang satu ujungnya T568A dan ujung lainnya T568B disebut kabel?', ['crossover', 'cross', 'kabel crossover'], 'Untuk menghubungkan perangkat sejenis seperti PC ke PC'],
  ['Kabel jaringan berkecepatan tinggi yang mengirimkan data menggunakan pulsa cahaya melalui serat kaca atau plastik disebut kabel?', ['fiber optic', 'serat optik', 'fo'], 'Tahan terhadap interferensi gelombang elektromagnetik'],
  ['Alat yang digunakan untuk menyambung dua ujung inti kabel fiber optik dengan cara meleburkannya menggunakan busur listrik disebut?', ['fusion splicer', 'splicer'], 'Menghasilkan redaman sambungan yang sangat kecil'],
  ['Alat uji fiber optik yang digunakan untuk mengukur daya sinyal cahaya dalam satuan dBm disebut?', ['opm', 'optical power meter'], 'Optical Power Meter'],
  ['Alat uji fiber optik yang memancarkan sinar laser merah tampak untuk mendeteksi kabel putus atau patah disebut?', ['vfl', 'visual fault locator'], 'Sering dijuluki senter laser fiber optik'],
  ['Alat ukur canggih fiber optik yang dapat mendeteksi jarak titik putus atau redaman sepanjang kabel menggunakan pantulan cahaya disingkat?', ['otdr'], 'Optical Time-Domain Reflectometer'],
  ['Konektor fiber optik berbentuk persegi dengan sistem dorong-tarik (push-pull) berwarna biru (UPC) atau hijau (APC) adalah konektor?', ['sc'], 'Subscriber Connector'],
  ['Konektor fiber optik berukuran kecil berbentuk persegi yang sering digunakan pada modul transceiver SFP adalah konektor?', ['lc'], 'Lucent Connector'],
  ['Modul transceiver hot-swappable kecil yang dipasang pada switch atau router untuk menghubungkan kabel fiber optik disingkat?', ['sfp'], 'Small Form-factor Pluggable'],
  ['Kategori kabel UTP yang mendukung kecepatan hingga 1 Gbps (Gigabit Ethernet) pada frekuensi 250 MHz adalah?', ['cat6', 'cat 6', 'category 6'], 'Penerus dari Cat5e'],
  ['Kategori kabel UTP yang mendukung kecepatan hingga 100 Mbps pada frekuensi 100 MHz adalah?', ['cat5', 'cat 5'], 'Versi peningkatannya adalah Cat5e untuk 1 Gbps'],
  ['Teknologi yang memungkinkan kabel Ethernet mengalirkan daya listrik sekaligus data ke perangkat seperti Access Point atau IP Camera disingkat?', ['poe', 'power over ethernet'], 'Power over Ethernet'],
  ['Perangkat jaringan Layer 1 sederhana yang hanya meneruskan sinyal masuk ke seluruh port tanpa memfilter MAC Address adalah?', ['hub'], 'Menciptakan satu collision domain besar dan sudah usang'],
  ['Perangkat jaringan Layer 2 yang mempelajari MAC Address perangkat pada setiap port dan meneruskan frame hanya ke tujuan adalah?', ['switch'], 'Setiap port switch memisahkan collision domain'],
  ['Perangkat jaringan yang memancarkan sinyal Wi-Fi dan menghubungkan klien nirkabel ke jaringan kabel LAN disingkat?', ['ap', 'access point'], 'Wireless Access Point'],
  ['Perangkat jaringan yang berfungsi memperkuat dan memancarkan ulang sinyal Wi-Fi atau kabel yang melemah adalah?', ['repeater'], 'Bekerja pada Layer 1 OSI'],
  ['Topologi jaringan di mana setiap komputer terhubung langsung ke satu perangkat pusat seperti switch atau hub disebut topologi?', ['star', 'topologi star', 'bintang'], 'Topologi LAN modern yang paling umum digunakan'],
  ['Topologi jaringan di mana semua komputer terhubung ke satu kabel utama (backbone) dengan terminator di kedua ujungnya adalah topologi?', ['bus', 'topologi bus'], 'Jika kabel utama putus, seluruh jaringan lumpuh'],
  ['Topologi jaringan di mana setiap perangkat terhubung langsung ke banyak perangkat lainnya sehingga memiliki redundansi tinggi adalah topologi?', ['mesh', 'topologi mesh'], 'Sangat andal namun membutuhkan banyak kabel/konfigurasi'],
  ['Topologi jaringan di mana setiap komputer terhubung membentuk lingkaran tertutup adalah topologi?', ['ring', 'topologi ring', 'cincin'], 'Data mengalir searah atau dua arah mengelilingi cincin'],
  ['Protokol routing dinamis interior berbasis distance-vector yang menggunakan jumlah lompatan (hop count) maksimum 15 sebagai metrik adalah?', ['rip', 'routing information protocol'], 'Routing Information Protocol'],
  ['Protokol routing dinamis link-state yang sangat populer di jaringan enterprise dan menggunakan algoritma Dijkstra (SPF) adalah?', ['ospf', 'open shortest path first'], 'Open Shortest Path First'],
  ['Protokol routing eksterior utama yang menghubungkan antar Autonomous System (AS) di seluruh internet global adalah?', ['bgp', 'border gateway protocol'], 'Border Gateway Protocol'],
  ['Rute cadangan terakhir pada tabel routing (0.0.0.0/0) yang digunakan ketika tidak ada rute spesifik menuju tujuan disebut?', ['default route', 'default gateway'], 'Mengarahkan lalu lintas ke internet'],
  ['Protokol Layer 2 yang mencegah terjadinya looping (perputaran frame tanpa henti) pada jaringan switch yang memiliki jalur redundan disingkat?', ['stp', 'spanning tree protocol'], 'Spanning Tree Protocol'],
  ['Standar protokol IEEE untuk penandaan (tagging) VLAN pada frame Ethernet antar switch (trunking) adalah IEEE?', ['802.1q', 'dot1q'], 'Menambahkan tag 4-byte ke header Ethernet'],
  ['Mode port pada switch yang hanya membawa lalu lintas dari satu VLAN saja (biasanya terhubung ke komputer klien) disebut mode?', ['access', 'access port'], 'Kebalikan dari mode trunk'],
  ['Mode port pada switch yang dapat melewatkan lalu lintas dari banyak VLAN sekaligus (biasanya antar switch atau ke router) disebut mode?', ['trunk', 'trunk port'], 'Menggunakan enkapsulasi 802.1Q'],
  ['Sistem operasi router populer buatan Latvia yang sering dikonfigurasi menggunakan aplikasi Winbox adalah?', ['mikrotik', 'routeros'], 'MikroTik RouterOS'],
  ['Aplikasi utilitas GUI khusus Windows yang digunakan untuk mengonfigurasi router MikroTik via IP maupun MAC Address adalah?', ['winbox'], 'Dapat mengakses router bahkan sebelum memiliki alamat IP'],
  ['Fitur manajemen bandwidth pada MikroTik yang membagi kecepatan internet secara merata ke seluruh klien aktif adalah?', ['pcq', 'per connection queue'], 'Per Connection Queue'],
  ['Fitur pada MikroTik yang memungkinkan pengguna login menggunakan halaman web browser sebelum dapat mengakses internet adalah?', ['hotspot'], 'Menggunakan captive portal'],
  ['Teknologi jaringan privat virtual terenkripsi yang menghubungkan jaringan lokal atau pengguna jarak jauh melalui internet publik disingkat?', ['vpn', 'virtual private network'], 'Virtual Private Network'],
  ['Protokol VPN modern berkinerja tinggi dan ringan yang terintegrasi langsung ke dalam kernel Linux adalah?', ['wireguard'], 'Menggunakan kriptografi modern dan konfigurasi sederhana'],
  ['Standar keamanan jaringan nirkabel (Wi-Fi) terbaru yang menggantikan WPA2 dengan enkripsi SAE yang lebih kuat terhadap serangan brute-force adalah?', ['wpa3'], 'Wi-Fi Protected Access 3'],
  ['Nama identitas jaringan Wi-Fi yang dipancarkan oleh Access Point dan terlihat oleh perangkat klien disingkat?', ['ssid'], 'Service Set Identifier'],
  ['Dua pita frekuensi radio utama yang umum digunakan oleh jaringan Wi-Fi modern adalah 2,4 GHz dan?', ['5 ghz', '5ghz'], 'Pita 5 GHz lebih cepat namun jangkauannya lebih pendek'],
  ['Berapa jumlah total saluran (channel) Wi-Fi pada pita frekuensi 2,4 GHz yang tidak saling tumpang tindih (non-overlapping)?', ['3', 'tiga'], 'Yaitu Channel 1, 6, dan 11'],
  ['Server perantara yang berada di antara klien dan internet untuk caching konten, filtering situs, atau menyembunyikan IP klien disebut?', ['proxy', 'proxy server'], 'Contoh perangkat lunaknya adalah Squid'],
  ['Web server open-source berkinerja tinggi yang juga sering difungsikan sebagai reverse proxy dan load balancer adalah?', ['nginx'], 'Dibaca Engine-X'],
  ['Web server open-source legendaris milik Apache Software Foundation yang menggunakan file konfigurasi .htaccess adalah?', ['apache', 'apache2'], 'Apache HTTP Server'],
  ['Jenis catatan (record) pada DNS yang memetakan nama domain ke alamat IPv4 32-bit adalah?', ['a record', 'a'], 'Address Record'],
  ['Jenis catatan (record) pada DNS yang memetakan nama domain ke alamat IPv6 128-bit adalah?', ['aaaa record', 'aaaa'], 'Quad-A Record'],
  ['Jenis catatan (record) pada DNS yang berfungsi sebagai alias dari satu nama domain ke nama domain lainnya adalah?', ['cname', 'cname record'], 'Canonical Name Record'],
  ['Jenis catatan (record) pada DNS yang menentukan server penerima email untuk sebuah domain adalah?', ['mx', 'mx record'], 'Mail Exchange Record'],
  ['Perintah baris perintah (CLI) di Linux atau Windows yang digunakan untuk menanyakan informasi DNS suatu domain selain dig adalah?', ['nslookup'], 'Name Server Lookup'],
  ['Perintah di Windows Command Prompt untuk menampilkan konfigurasi IP, subnet mask, dan default gateway adalah?', ['ipconfig'], 'Tambahkan /all untuk melihat MAC Address dan DNS'],
  ['Perintah modern di terminal Linux untuk menampilkan dan mengatur alamat IP serta antarmuka jaringan adalah?', ['ip a', 'ip addr', 'ifconfig'], 'Menggantikan perintah lama ifconfig'],
  ['Perintah di Windows untuk melacak jalur hop router yang dilalui paket menuju server tujuan adalah?', ['tracert'], 'Di Linux perintahnya bernama traceroute'],
  ['Perintah di Linux untuk melihat tabel koneksi jaringan aktif, port yang sedang listening, dan statistik protokol adalah?', ['ss', 'netstat'], 'Socket Statistics (ss) menggantikan netstat'],
  ['Serangan siber yang membanjiri server atau jaringan dengan lalu lintas palsu dari banyak sumber hingga layanan lumpuh disingkat?', ['ddos', 'distributed denial of service'], 'Distributed Denial of Service'],
  ['Teknik penyadapan paket data yang melintas di dalam jaringan menggunakan alat seperti Wireshark disebut packet?', ['sniffing', 'packet sniffing'], 'Dapat dicegah dengan enkripsi HTTPS/SSH'],
  ['Aplikasi penganalisis protokol jaringan berbasis GUI paling populer yang digunakan untuk menangkap dan memeriksa paket data secara mendalam adalah?', ['wireshark'], 'Dulu bernama Ethereal'],
  ['Alat pemindai jaringan (network scanner) open-source di Linux yang digunakan untuk mendeteksi host aktif dan port terbuka adalah?', ['nmap'], 'Network Mapper'],
  ['Protokol yang digunakan untuk mentransfer file secara aman di atas koneksi SSH pada port 22 disingkat?', ['sftp', 'ssh file transfer protocol'], 'Jauh lebih aman dibandingkan FTP biasa'],
  ['Sistem file standar yang paling banyak digunakan pada sistem operasi Linux modern seperti Ubuntu dan Debian adalah?', ['ext4'], 'Fourth Extended Filesystem'],
  ['Perintah di terminal Linux untuk mengubah hak akses (permission) suatu file atau direktori adalah?', ['chmod'], 'Change Mode'],
  ['Perintah di terminal Linux untuk mengubah kepemilikan (owner dan group) suatu file atau direktori adalah?', ['chown'], 'Change Owner'],
  ['Angka oktal hak akses pada perintah chmod Linux yang memberikan izin penuh (read, write, execute) kepada pemilik, grup, dan publik adalah?', ['777'], 'rwx = 4+2+1 = 7'],
  ['Direktori utama di sistem Linux tempat seluruh file konfigurasi sistem dan jaringan disimpan adalah?', ['/etc', 'etc'], 'Contohnya /etc/network/interfaces atau /etc/hosts'],
  ['File konfigurasi lokal di Linux dan Windows yang digunakan untuk memetakan nama host ke alamat IP secara statis sebelum DNS adalah file?', ['hosts', '/etc/hosts'], 'Sering dipakai untuk pengujian domain lokal'],
  ['Jenis penyimpanan server yang menggabungkan beberapa hard disk/SSD untuk redundansi data atau peningkatan kecepatan disingkat?', ['raid'], 'Redundant Array of Independent Disks'],
  ['Level RAID yang menduplikasi data secara identik ke dua disk (mirroring) sehingga data tetap aman jika satu disk rusak adalah?', ['raid 1', 'raid1'], 'Kapasitas efektifnya sebesar 50% dari total dua disk'],
  ['Level RAID yang memecah data ke dua atau lebih disk tanpa paritas (striping) untuk kecepatan maksimal tanpa toleransi kerusakan adalah?', ['raid 0', 'raid0'], 'Jika satu disk rusak, seluruh data hilang'],
  ['Teknik menggabungkan beberapa antarmuka jaringan fisik menjadi satu saluran logis untuk menambah bandwidth dan redundansi disebut?', ['bonding', 'link aggregation', 'lacp'], 'Menggunakan protokol LACP (IEEE 802.3ad)'],
  ['Protokol sinkronisasi waktu otomatis antar server dan perangkat jaringan melalui internet menggunakan port UDP 123 disingkat?', ['ntp', 'network time protocol'], 'Network Time Protocol'],
  ['Layanan direktori terpusat milik Microsoft Windows Server yang mengelola autentikasi pengguna dan komputer dalam domain disingkat?', ['ad', 'active directory'], 'Active Directory'],
  ['Hypervisor bare-metal open-source berbasis Debian yang sangat populer untuk menjalankan mesin virtual (VM) dan container LXC adalah?', ['proxmox', 'proxmox ve'], 'Proxmox Virtual Environment'],
  ['Platform virtualisasi tingkat sistem operasi yang mengemas aplikasi beserta dependensinya ke dalam container terisolasi adalah?', ['docker'], 'Logo ikoniknya seekor paus biru membawa peti kemas'],
  ['Sistem orkestrasi container open-source yang awalnya dikembangkan oleh Google untuk mengelola skala klaster container disingkat?', ['k8s', 'kubernetes'], 'Berasal dari bahasa Yunani yang berarti nakhoda'],
  ['Jenis server yang meneruskan permintaan klien internet ke beberapa server backend di belakangnya sekaligus melindungi identitas server asli disebut?', ['reverse proxy'], 'Contohnya Nginx dan Cloudflare'],
  ['Teknik mendistribusikan beban lalu lintas jaringan secara merata ke beberapa server agar tidak ada satu server pun yang kelebihan beban disebut?', ['load balancing', 'load balancer'], 'Meningkatkan ketersediaan dan performa aplikasi'],
  ['Mode pengiriman data komunikasi di mana kedua pihak dapat mengirim dan menerima data secara bersamaan dalam waktu yang sama disebut?', ['full duplex', 'full-duplex'], 'Contohnya komunikasi telepon dan switch modern'],
  ['Mode pengiriman data komunikasi dua arah secara bergantian (satu mengirim, yang lain menunggu) seperti pada walkie-talkie disebut?', ['half duplex', 'half-duplex'], 'Contohnya perangkat hub lama'],
  ['Mode pengiriman data komunikasi satu arah saja (hanya satu pengirim dan satu penerima) seperti siaran televisi disebut?', ['simplex'], 'Tidak ada jalur balik dari penerima'],
  ['Satuan kecepatan transfer data jaringan yang menyatakan jumlah bit yang dikirim setiap detik disingkat?', ['bps', 'bit per second'], 'Dalam jaringan modern umum memakai Mbps atau Gbps'],
  ['Berapa nilai kecepatan 1 Gbps jika dikonversi ke dalam satuan Mbps?', ['1000', '1000 mbps'], 'Dalam standar jaringan desimal 1 Gigabit = 1.000 Megabit'],
  ['Perangkat jaringan yang menghubungkan jaringan lokal rumah/kantor ke jaringan penyedia layanan internet (ISP) adalah?', ['modem'], 'Modulator-Demodulator'],
  ['Perangkat terminasi jaringan pelanggan pada jaringan fiber optik FTTH yang mengubah sinyal optik menjadi sinyal listrik Ethernet/Wi-Fi disingkat?', ['ont', 'onu'], 'Optical Network Terminal / Optical Network Unit'],
  ['Perangkat pusat di sisi penyedia layanan internet (ISP) yang mengirimkan sinyal optik ke banyak pelanggan FTTH melalui splitter pasif disingkat?', ['olt'], 'Optical Line Terminal'],
  ['Komponen pasif dalam jaringan FTTH yang membagi satu jalur serat optik menjadi beberapa cabang menuju pelanggan tanpa memerlukan listrik disebut?', ['splitter', 'passive splitter'], 'Rasio umumnya 1:2, 1:4, 1:8, 1:16, hingga 1:32'],
  ['Satuan yang digunakan untuk mengukur tingkat redaman atau kehilangan daya sinyal pada kabel fiber optik adalah?', ['db', 'desibel'], 'Semakin kecil nilai redaman, semakin bagus kualitas sinyal'],
  ['Jaringan komputer berskala kecil yang mencakup area terbatas seperti satu ruangan, rumah, atau gedung kantor disingkat?', ['lan', 'local area network'], 'Local Area Network'],
  ['Jaringan komputer berskala besar yang menghubungkan berbagai LAN antar kota, negara, atau benua disingkat?', ['wan', 'wide area network'], 'Wide Area Network'],
  ['Jaringan komputer yang mencakup area satu kota besar untuk menghubungkan beberapa kantor cabang disingkat?', ['man', 'metropolitan area network'], 'Metropolitan Area Network'],
  ['Jaringan nirkabel jarak sangat dekat antar perangkat pribadi seperti koneksi Bluetooth headset ke ponsel disingkat?', ['pan', 'wpan', 'personal area network'], 'Personal Area Network'],
  ['Protokol pengelolaan jaringan yang memungkinkan administrator mengakses shell server secara terenkripsi adalah?', ['ssh'], 'Menggunakan kriptografi kunci publik-privat'],
  ['Algoritma kriptografi asimetris yang sering digunakan untuk membuat pasangan kunci SSH (public key dan private key) selain RSA adalah?', ['ed25519'], 'Lebih cepat dan aman dibandingkan RSA ukuran standar'],
  ['Istilah untuk zona jaringan terisolasi (demilitarized zone) yang menempatkan server publik seperti web server terpisah dari jaringan internal aman disingkat?', ['dmz'], 'Demilitarized Zone'],
  ['Sistem deteksi penyusupan jaringan yang memantau lalu lintas dan memberi peringatan jika ditemukan aktivitas mencurigakan disingkat?', ['ids', 'intrusion detection system'], 'Intrusion Detection System'],
  ['Sistem keamanan jaringan yang tidak hanya mendeteksi tetapi juga langsung memblokir serangan atau lalu lintas berbahaya secara aktif disingkat?', ['ips', 'intrusion prevention system'], 'Intrusion Prevention System'],
  ['Metode verifikasi identitas pengguna dengan meminta dua atau lebih bukti autentikasi (misalnya password dan kode OTP) disingkat?', ['2fa', 'mfa'], 'Two-Factor Authentication / Multi-Factor Authentication'],
  ['Sertifikat digital yang digunakan oleh HTTPS untuk mengenkripsi komunikasi antara browser dan server web adalah sertifikat?', ['ssl', 'tls', 'ssl/tls'], 'Dapat diperoleh gratis melalui Lets Encrypt'],
  ['Otoritas sertifikat nirlaba populer yang menyediakan sertifikat SSL/TLS gratis secara otomatis untuk website adalah?', ['lets encrypt', 'letsencrypt'], 'Menggunakan protokol ACME dan klien seperti Certbot'],
  ['Perintah di terminal Linux untuk menguji kecepatan unduh dan mengambil konten dari sebuah URL melalui CLI adalah?', ['curl', 'wget'], 'Client URL'],
  ['Perintah di terminal Linux untuk memantau penggunaan CPU, RAM, dan proses yang berjalan secara real-time adalah?', ['top', 'htop'], 'htop merupakan versi interaktif berwarna dari top'],
  ['Perintah di terminal Linux untuk melihat kapasitas ruang penyimpanan disk yang terpakai dan tersisa pada setiap partisi adalah?', ['df', 'df -h'], 'Disk Free'],
  ['Perintah di terminal Linux untuk melihat sisa kapasitas memori RAM dan swap yang tersedia adalah?', ['free', 'free -h'], 'Menampilkan total, used, free, dan available RAM'],
  ['Layanan sistem di distribusi Linux modern yang bertugas mengelola proses boot dan service background seperti systemctl adalah?', ['systemd'], 'Menggantikan SysVinit lama'],
  ['Perintah systemd di Linux untuk menghidupkan ulang (restart) sebuah layanan seperti nginx atau ssh adalah?', ['systemctl restart', 'sudo systemctl restart'], 'Contoh: systemctl restart nginx'],
  ['Protokol berbagi file dan printer jaringan standar yang digunakan oleh sistem operasi Windows dan Samba di Linux disingkat?', ['smb', 'cifs'], 'Server Message Block'],
  ['Perangkat lunak open-source di Linux yang memungkinkan server Linux berbagi file dan printer dengan klien Windows menggunakan protokol SMB adalah?', ['samba'], 'Menjembatani interoperabilitas Linux dan Windows'],
  ['Protokol berbagi file jaringan asli antar sistem operasi Unix/Linux yang memungkinkan direktori remote di-mount seolah folder lokal disingkat?', ['nfs', 'network file system'], 'Network File System'],
  ['Alamat MAC khusus yang seluruh bitnya bernilai 1 dan ditulis sebagai FF:FF:FF:FF:FF:FF adalah alamat MAC?', ['broadcast'], 'Dikirimkan ke seluruh perangkat dalam satu segmen LAN'],
  ['Berapa panjang total bit dari sebuah alamat MAC Address standar?', ['48', '48 bit', '48-bit'], 'Terdiri dari 6 oktet (12 digit heksadesimal)'],
  ['Tiga oktet pertama (24-bit) pada sebuah MAC Address yang mengidentifikasi produsen atau vendor perangkat jaringan disingkat?', ['oui'], 'Organizationally Unique Identifier'],
  ['Metode alokasi IP pada DHCP Server yang selalu memberikan alamat IP yang sama kepada satu perangkat tertentu berdasarkan MAC Address-nya disebut?', ['static lease', 'dhcp reservation', 'reservation'], 'Mengunci IP tertentu untuk perangkat spesifik'],
  ['Waktu masa berlaku peminjaman alamat IP yang diberikan oleh DHCP Server kepada klien sebelum harus diperpanjang disebut?', ['lease time'], 'Jika habis dan tidak diperpanjang, IP kembali ke pool'],
  ['Kumpulan rentang alamat IP yang disediakan oleh DHCP Server untuk dibagikan secara otomatis kepada klien disebut?', ['ip pool', 'dhcp pool'], 'Contoh: 192.168.1.100-192.168.1.200'],
  ['Perangkat router atau server yang meneruskan pesan permintaan DHCP klien ke DHCP Server yang berada di segmen jaringan/VLAN berbeda disebut?', ['dhcp relay', 'ip helper'], 'Di Cisco dikenal sebagai ip helper-address'],
  ['Protokol yang digunakan oleh administrator untuk mengonfigurasi perangkat jaringan jarak jauh dengan tampilan antarmuka web melalui browser adalah?', ['webfig', 'http', 'https'], 'Di MikroTik antarmuka webnya bernama WebFig'],
  ['Fitur pengujian kecepatan throughput antar dua router MikroTik disebut?', ['bandwidth test', 'btest'], 'Dapat menguji trafik TCP maupun UDP'],
  ['Komponen pada BIOS/UEFI yang memungkinkan komputer melakukan booting sistem operasi melalui jaringan LAN tanpa hard disk disebut?', ['pxe', 'pxe boot'], 'Preboot Execution Environment'],
  ['Protokol transfer file super ringan berbasis UDP port 69 yang sering digunakan saat proses PXE Boot atau backup firmware router disingkat?', ['tftp'], 'Trivial File Transfer Protocol'],
  ['Jenis serangan pada jaringan LAN di mana penyerang membanjiri tabel CAM switch dengan ribuan MAC Address palsu sehingga switch bertingkah seperti hub disebut?', ['mac flooding'], 'Dapat dicegah dengan fitur Port Security pada switch'],
  ['Jenis serangan pada jaringan lokal di mana penyerang mengirim pesan ARP palsu untuk menyamar sebagai default gateway dan mencegat lalu lintas disebut?', ['arp spoofing', 'arp poisoning'], 'Termasuk serangan Man-in-the-Middle (MitM)'],
  ['Fitur keamanan pada switch terkelola (managed switch) yang memblokir server DHCP ilegal (rogue DHCP) di jaringan lokal disebut?', ['dhcp snooping'], 'Membedakan port switch menjadi trusted dan untrusted'],
  ['Jenis switch jaringan yang memiliki sistem operasi, dapat dikonfigurasi VLAN, QoS, serta SNMP disebut switch?', ['manageable', 'managed', 'managed switch'], 'Kebalikan dari unmanaged switch plug-and-play'],
  ['Teknologi pengaturan prioritas lalu lintas jaringan agar paket penting seperti suara (VoIP) dan video tidak mengalami lag disingkat?', ['qos', 'quality of service'], 'Quality of Service'],
  ['Istilah untuk waktu tunda perjalanan paket data dari pengirim menuju penerima dan kembali lagi (dalam satuan milidetik) adalah?', ['latency', 'ping', 'latensi'], 'Semakin rendah nilainya, semakin responsif koneksi'],
  ['Istilah untuk variasi atau ketidakstabilan nilai latency antar paket data yang dikirimkan dalam jaringan adalah?', ['jitter'], 'Jitter tinggi menyebabkan suara putus-putus saat telepon internet'],
  ['Istilah untuk persentase paket data yang gagal mencapai tujuan saat dikirimkan melalui jaringan adalah?', ['packet loss'], 'Ideal untuk jaringan stabil adalah 0%'],
  ['Kapasitas maksimum jalur komunikasi jaringan untuk mentransfer data dalam satuan waktu tertentu disebut?', ['bandwidth'], 'Sering dianalogikan sebagai lebar jalan raya'],
  ['Kecepatan transfer data aktual yang benar-benar berhasil diterima oleh pengguna pada kondisi jaringan nyata disebut?', ['throughput'], 'Nilainya selalu lebih kecil atau sama dengan bandwidth'],
  ['Teknologi yang menggabungkan beberapa koneksi internet (ISP) berbeda pada satu router untuk meningkatkan kapasitas atau cadangan koneksi disebut?', ['multi-wan', 'dual wan', 'load balance'], 'Memungkinkan failover otomatis jika satu ISP putus'],
  ['Mekanisme pengalihan otomatis koneksi jaringan ke jalur cadangan ketika jalur utama mengalami gangguan disebut?', ['failover'], 'Menjaga konektivitas tetap hidup tanpa henti'],
  ['Nomor unik global 16-bit atau 32-bit yang mengidentifikasi sebuah jaringan organisasi besar dalam routing BGP internet disingkat?', ['asn', 'autonomous system number'], 'Dialokasikan oleh badan registri internet seperti APNIC/IDNIC'],
  ['Organisasi pengelola alokasi alamat IP dan nomor AS tingkat nasional di Indonesia adalah?', ['idnic', 'apjii'], 'Indonesia Network Information Center'],
  ['Layanan keamanan dan CDN global populer yang menyembunyikan IP asli server web sekaligus melindungi dari serangan DDoS adalah?', ['cloudflare'], 'Logo ikoniknya berbentuk awan oranye'],
  ['Jaringan server terdistribusi secara geografis yang menyimpan salinan konten statis website agar lebih cepat diakses pengguna dari seluruh dunia disingkat?', ['cdn', 'content delivery network'], 'Content Delivery Network'],
  ['Protokol yang digunakan oleh router untuk memantau status aktif jalur gateway secara berkala menggunakan paket ICMP atau ARP disebut?', ['netwatch'], 'Fitur bawaan yang sangat berguna di MikroTik'],
  ['Bahasa penulisan perintah otomatis di dalam router MikroTik atau Linux untuk menjalankan tugas terjadwal disebut?', ['scripting', 'script'], 'Dapat dijalankan berkala menggunakan Scheduler'],
  ['Perangkat keras keamanan jaringan khusus yang ditempatkan di gerbang jaringan untuk menyaring paket, VPN, dan IDS/IPS sekaligus disingkat?', ['utm', 'ngfw'], 'Unified Threat Management / Next-Generation Firewall'],
  ['Metode pengujian keamanan jaringan dengan cara mensimulasikan serangan siber secara sah untuk menemukan celah kerentanan disebut?', ['pentest', 'penetration testing'], 'Penetration Testing'],
  ['Sistem operasi distribusi Linux berbasis Debian yang dirancang khusus untuk keperluan penetration testing dan audit keamanan siber adalah?', ['kali linux', 'kali'], 'Memiliki ratusan alat keamanan bawaan'],
  ['Kerangka kerja (framework) penetration testing sumber terbuka paling terkenal untuk mengembangkan dan mengeksekusi kode eksploitasi adalah?', ['metasploit'], 'Dikembangkan oleh Rapid7'],
  ['Sistem basis data informasi jaringan global yang menyimpan data pemilik domain dan tanggal kedaluwarsa nama domain adalah protokol?', ['whois'], 'Dapat diakses melalui perintah whois di terminal'],
  ['Alamat IPv4 khusus 0.0.0.0 dalam konfigurasi server jaringan berarti server mendengarkan koneksi pada antarmuka mana?', ['semua antarmuka', 'all interfaces', 'semua ip'], 'Mengikat ke seluruh IP lokal mesin'],
  ['Perintah di terminal Linux untuk melihat riwayat perintah yang pernah diketikkan oleh pengguna sebelumnya adalah?', ['history'], 'Mempermudah pengulangan perintah lama'],
  ['Simbol karakter pipa pada terminal Linux yang digunakan untuk meneruskan output satu perintah menjadi input perintah berikutnya adalah?', ['|', 'pipe'], 'Contoh: cat log.txt | grep error'],
  ['Perintah pencarian teks berbasis pola di terminal Linux yang sangat sering dikombinasikan dengan pipe adalah?', ['grep'], 'Global Regular Expression Print'],
  ['Editor teks berbasis terminal yang ringan dan ramah pemula di Linux (menggunakan Ctrl+O untuk simpan dan Ctrl+X untuk keluar) adalah?', ['nano'], 'Alternatif yang lebih sederhana dibanding Vim'],
  ['Editor teks legendaris berbasis terminal di Linux yang memiliki mode Normal, Insert, dan Command (keluar dengan :q!) adalah?', ['vim', 'vi'], 'Sangat efisien untuk sysadmin mahir'],
  ['Protokol enkripsi yang mengamankan lalu lintas DNS agar tidak dapat disadap atau dimanipulasi oleh pihak ketiga melalui HTTPS disingkat?', ['doh', 'dns over https'], 'DNS over HTTPS'],
  ['Protokol standar pengalamatan otomatis tanpa server DHCP pada IPv6 menggunakan pesan Router Advertisement disingkat?', ['slaac'], 'Stateless Address Autoconfiguration'],
  ['Rentang alamat IPv4 169.254.0.0/16 yang otomatis diberikan Windows ketika perangkat gagal menghubungi server DHCP disingkat?', ['apipa'], 'Automatic Private IP Addressing'],
];

const EXTRA_CODING_SOAL = [
  ['Dalam HTML, tag apa yang digunakan untuk membuat sebuah hyperlink atau tautan ke halaman lain?', ['<a>', 'a', 'tag a'], 'Menggunakan atribut href'],
  ['Dalam HTML, tag apa yang digunakan untuk menampilkan gambar pada halaman web?', ['<img>', 'img', 'tag img'], 'Menggunakan atribut src dan alt'],
  ['Dalam HTML, tag judul utama (heading) dengan ukuran terbesar secara default adalah?', ['<h1>', 'h1', 'tag h1'], 'Heading tingkat 1 hingga 6'],
  ['Dalam HTML, tag apa yang digunakan untuk membuat daftar tidak berurutan (bullet points)?', ['<ul>', 'ul', 'tag ul'], 'Unordered List, berisi elemen <li>'],
  ['Dalam HTML, tag apa yang digunakan untuk membuat daftar berurutan dengan nomor atau huruf?', ['<ol>', 'ol', 'tag ol'], 'Ordered List'],
  ['Singkatan dari bahasa markah standar yang digunakan untuk menyusun struktur halaman web adalah?', ['html', 'hypertext markup language'], 'HyperText Markup Language'],
  ['Singkatan dari bahasa stylesheet yang digunakan untuk mengatur tata letak, warna, dan tampilan halaman web adalah?', ['css', 'cascading style sheets'], 'Cascading Style Sheets'],
  ['Properti dalam CSS yang digunakan untuk mengubah warna teks sebuah elemen adalah?', ['color'], 'Bukan font-color'],
  ['Properti dalam CSS yang digunakan untuk mengubah warna latar belakang sebuah elemen adalah?', ['background-color', 'background'], 'Mengatur latar elemen'],
  ['Model tata letak satu dimensi di CSS yang memudahkan penyusunan elemen secara baris atau kolom dengan display: flex disebut?', ['flexbox', 'flex'], 'Flexible Box Layout'],
  ['Sistem tata letak dua dimensi (baris dan kolom sekaligus) di CSS dengan display: grid disebut?', ['css grid', 'grid'], 'Sangat kuat untuk layout halaman kompleks'],
  ['Framework CSS utility-first populer yang menggunakan kelas langsung di HTML seperti flex, pt-4, dan text-center adalah?', ['tailwind', 'tailwindcss', 'tailwind css'], 'Banyak dipakai bersama React dan Next.js'],
  ['Simbol karakter yang digunakan untuk memilih elemen berdasarkan ID di dalam selektor CSS adalah?', ['#', 'pagar', 'hash'], 'Contoh: #header'],
  ['Simbol karakter yang digunakan untuk memilih elemen berdasarkan nama class di dalam selektor CSS adalah?', ['.', 'titik', 'dot'], 'Contoh: .btn-primary'],
  ['Struktur data linier yang menerapkan prinsip FIFO (First In, First Out) seperti antrean loket adalah?', ['queue', 'antrean'], 'Elemen pertama masuk akan keluar pertama'],
  ['Struktur data yang menyimpan pasangan kunci dan nilai (key-value) dengan pencarian rata-rata O(1) disebut?', ['hash table', 'hash map', 'dictionary', 'map'], 'Di Python disebut dict, di JS disebut Object/Map'],
  ['Struktur data hierarkis berbentuk pohon yang terdiri dari simpul akar (root), cabang, dan daun (leaf) disebut?', ['tree', 'pohon'], 'Contohnya Binary Search Tree'],
  ['Struktur data yang terdiri dari sekumpulan simpul (node/vertex) yang saling terhubung oleh sisi (edge) disebut?', ['graph', 'graf'], 'Digunakan untuk memodelkan peta jalan dan jaringan sosial'],
  ['Struktur data linier di mana setiap elemen (node) menyimpan data dan pointer menuju elemen berikutnya disebut?', ['linked list'], 'Tidak membutuhkan alokasi memori yang bersebelahan seperti array'],
  ['Notasi matematis yang digunakan untuk menggambarkan kompleksitas waktu atau ruang suatu algoritma pada skenario terburuk adalah notasi?', ['big o', 'big-o'], 'Contohnya O(1), O(n), dan O(n log n)'],
  ['Kompleksitas waktu dari algoritma pencarian biner (Binary Search) pada array yang sudah terurut adalah?', ['o(log n)', 'log n'], 'Membagi ruang pencarian menjadi dua pada setiap langkah'],
  ['Kompleksitas waktu dari algoritma pencarian linier (Linear Search) dari awal hingga akhir array adalah?', ['o(n)'], 'Berbanding lurus dengan jumlah elemen n'],
  ['Kompleksitas waktu rata-rata dari algoritma pengurutan cepat (Quick Sort) dan Merge Sort adalah?', ['o(n log n)', 'n log n'], 'Jauh lebih cepat daripada Bubble Sort O(n^2)'],
  ['Algoritma pengurutan sederhana yang berulang kali menukar elemen bersebelahan jika urutannya salah dengan kompleksitas O(n^2) adalah?', ['bubble sort'], 'Elemen terbesar mengapung ke ujung seperti gelembung'],
  ['Teknik pemrograman di mana sebuah fungsi memanggil dirinya sendiri untuk menyelesaikan sub-masalah yang lebih kecil disebut?', ['rekursi', 'recursion'], 'Wajib memiliki base case agar tidak infinite loop'],
  ['Teknik optimasi algoritma yang memecah masalah kompleks menjadi sub-masalah tumpang tindih dan menyimpan hasilnya (memoization) disebut?', ['dynamic programming', 'dp'], 'Sering disingkat DP'],
  ['Paradigma pemrograman yang mengorganisasikan kode ke dalam objek yang berisi atribut dan metode disingkat?', ['oop', 'object oriented programming'], 'Object-Oriented Programming'],
  ['Empat pilar utama dalam Pemrograman Berorientasi Objek (OOP) adalah Encapsulation, Abstraction, Inheritance, dan?', ['polymorphism', 'polimorfisme'], 'Kemampuan objek mengambil banyak bentuk'],
  ['Konsep OOP di mana sebuah kelas anak (subclass) mewarisi properti dan metode dari kelas induk (superclass) disebut?', ['inheritance', 'pewarisan'], 'Menggunakan kata kunci extends di Java/JS'],
  ['Konsep OOP yang membungkus data dan metode dalam satu unit serta membatasi akses langsung menggunakan private/public disebut?', ['encapsulation', 'enkapsulasi'], 'Melindungi integritas data internal objek'],
  ['Metode khusus di dalam sebuah class yang otomatis dipanggil saat objek baru diinstansiasi (dibuat) disebut?', ['constructor', 'konstruktor'], 'Di Python ditulis sebagai __init__'],
  ['Kata kunci dalam JavaScript, Java, dan C++ yang digunakan untuk membuat instance baru dari sebuah class atau constructor function adalah?', ['new'], 'Contoh: new Date()'],
  ['Kata kunci dalam JavaScript modern (ES6) untuk mendeklarasikan variabel dengan block-scope yang nilainya masih bisa diubah adalah?', ['let'], 'Menggantikan var yang memiliki function-scope'],
  ['Operator perbandingan ketat di JavaScript yang memeriksa kesamaan nilai sekaligus tipe datanya tanpa konversi otomatis adalah?', ['==='], 'Tiga tanda sama dengan'],
  ['Nilai khusus dalam JavaScript yang menandakan sebuah variabel telah dideklarasikan tetapi belum diberi nilai adalah?', ['undefined'], 'Berbeda dengan null yang sengaja dikosongkan'],
  ['Fungsi dalam JavaScript yang dilewatkan sebagai argumen ke fungsi lain untuk dieksekusi setelah proses tertentu selesai disebut?', ['callback', 'callback function'], 'Dasar pemrograman asynchronous di JS'],
  ['Objek dalam JavaScript yang merepresentasikan keberhasilan atau kegagalan operasi asynchronous di masa depan adalah?', ['promise'], 'Memiliki status pending, fulfilled, dan rejected'],
  ['Dua kata kunci pasangan dalam JavaScript modern yang membuat penulisan kode asynchronous berbasis Promise terlihat seperti kode sinkron adalah async dan?', ['await'], 'await hanya bisa dipakai di dalam fungsi async'],
  ['Representasi struktur pohon dari elemen-elemen halaman HTML di memori browser yang dapat dimanipulasi oleh JavaScript disingkat?', ['dom', 'document object model'], 'Document Object Model'],
  ['Runtime JavaScript open-source berbasis mesin V8 Chrome yang memungkinkan JavaScript dijalankan di sisi server adalah?', ['node.js', 'nodejs', 'node'], 'Diciptakan oleh Ryan Dahl pada tahun 2009'],
  ['Manajer paket (package manager) bawaan utama untuk ekosistem Node.js dan JavaScript disingkat?', ['npm', 'node package manager'], 'Node Package Manager'],
  ['Library JavaScript deklaratif berbasis komponen yang dikembangkan oleh Meta (Facebook) untuk membangun antarmuka pengguna adalah?', ['react', 'reactjs', 'react.js'], 'Menggunakan Virtual DOM dan JSX'],
  ['Hook bawaan pada React yang digunakan untuk menyimpan dan memperbarui state lokal di dalam functional component adalah?', ['usestate', 'useState'], 'Mengembalikan array berisi nilai state dan fungsi setter'],
  ['Hook bawaan pada React yang digunakan untuk menjalankan efek samping seperti fetch API atau event listener setelah render adalah?', ['useeffect', 'useEffect'], 'Menerima fungsi efek dan dependency array'],
  ['Framework web full-stack berbasis React yang dikembangkan oleh Vercel dengan fitur SSR dan App Router adalah?', ['next.js', 'nextjs'], 'Sangat populer untuk aplikasi React produksi'],
  ['Superset bahasa pemrograman dari JavaScript yang menambahkan fitur static typing (pengecekan tipe data statis) adalah?', ['typescript', 'ts'], 'Dikembangkan oleh Microsoft'],
  ['Manajer paket utama yang digunakan untuk menginstal library pihak ketiga di bahasa pemrograman Python adalah?', ['pip'], 'Contoh: pip install requests'],
  ['Struktur data bawaan Python yang mirip dengan list namun bersifat immutable (isinya tidak bisa diubah setelah dibuat) adalah?', ['tuple'], 'Ditulis menggunakan tanda kurung biasa ()'],
  ['Struktur data bawaan Python yang menyimpan kumpulan elemen unik tanpa duplikat dan tidak berurutan adalah?', ['set'], 'Ditulis menggunakan kurung kurawal {}'],
  ['Fitur sintaks ringkas di Python untuk membuat list baru dari iterable dalam satu baris kode disebut list?', ['comprehension', 'list comprehension'], 'Contoh: [x*2 for x in range(5)]'],
  ['Framework web mikro berbasis Python yang ringan dan minimalis untuk membangun REST API atau web adalah?', ['flask'], 'Sering dibandingkan dengan Django dan FastAPI'],
  ['Framework web Python modern berkecepatan tinggi untuk membangun API dengan validasi tipe otomatis dan dokumentasi Swagger bawaan adalah?', ['fastapi'], 'Berbasis Starlette dan Pydantic'],
  ['Framework web Python full-stack berkonsep batteries-included yang memiliki ORM dan panel admin bawaan adalah?', ['django'], 'Dinamai dari gitaris jazz Django Reinhardt'],
  ['Bahasa pemrograman diketik statis (statically typed) yang dikembangkan oleh Google dengan maskot gopher dan terkenal untuk concurrency adalah?', ['go', 'golang'], 'Memiliki fitur goroutine dan channel'],
  ['Bahasa pemrograman sistem modern yang menjamin keamanan memori (memory safety) tanpa garbage collector dengan maskot kepiting Ferris adalah?', ['rust'], 'Banyak digunakan untuk menggantikan C/C++'],
  ['Bahasa pemrograman berorientasi objek yang berjalan di atas JVM dengan slogan Write Once, Run Anywhere adalah?', ['java'], 'Menggunakan ekstensi file .java dan .class'],
  ['Bahasa pemrograman modern yang kompatibel penuh dengan Java dan menjadi bahasa resmi utama pengembangan aplikasi Android Google adalah?', ['kotlin'], 'Dikembangkan oleh JetBrains'],
  ['Bahasa pemrograman resmi buatan Apple yang digunakan untuk mengembangkan aplikasi iOS, macOS, dan watchOS adalah?', ['swift'], 'Menggantikan Objective-C'],
  ['Framework UI lintas platform buatan Google yang menggunakan bahasa Dart untuk membuat aplikasi mobile, web, dan desktop dari satu basis kode adalah?', ['flutter'], 'Menggunakan konsep widget untuk seluruh UI'],
  ['Bahasa pemrograman sisi server yang sangat populer untuk pengembangan web dan menjadi dasar CMS WordPress adalah?', ['php'], 'Hypertext Preprocessor'],
  ['Framework PHP modern yang elegan dengan arsitektur MVC dan perintah CLI Artisan adalah?', ['laravel'], 'Diciptakan oleh Taylor Otwell'],
  ['Perintah SQL yang digunakan untuk mengambil atau membaca data dari satu atau lebih tabel database adalah?', ['select'], 'Contoh: SELECT * FROM users'],
  ['Perintah SQL yang digunakan untuk menambahkan baris data baru ke dalam sebuah tabel database adalah?', ['insert', 'insert into'], 'Contoh: INSERT INTO users VALUES (...)'],
  ['Perintah SQL yang digunakan untuk mengubah atau memperbarui nilai data yang sudah ada di dalam tabel adalah?', ['update'], 'Selalu sertakan klausa WHERE agar tidak mengubah semua baris'],
  ['Perintah SQL yang digunakan untuk menghapus baris data tertentu dari sebuah tabel database adalah?', ['delete', 'delete from'], 'Penghapusan record secara spesifik'],
  ['Klausa dalam perintah SQL SELECT yang digunakan untuk menyaring baris data berdasarkan kondisi tertentu adalah?', ['where'], 'Contoh: WHERE age >= 18'],
  ['Klausa dalam perintah SQL yang digunakan untuk menggabungkan baris dari dua atau lebih tabel berdasarkan kolom yang berelasi adalah?', ['join', 'inner join'], 'Contohnya INNER JOIN, LEFT JOIN, dan RIGHT JOIN'],
  ['Kolom atau kombinasi kolom yang secara unik mengidentifikasi setiap baris (record) di dalam tabel database relasional disebut?', ['primary key', 'pk'], 'Tidak boleh bernilai NULL dan harus unik'],
  ['Kolom pada suatu tabel yang merujuk ke Primary Key pada tabel lain untuk membangun relasi antar tabel disebut?', ['foreign key', 'fk'], 'Menjaga integritas referensial antar tabel'],
  ['Sistem basis data NoSQL berbasis dokumen yang menyimpan data dalam format BSON mirip JSON adalah?', ['mongodb', 'mongo'], 'Tidak menggunakan tabel dan baris relasional'],
  ['Penyimpanan struktur data in-memory berkecepatan sangat tinggi yang sering digunakan sebagai cache atau message broker adalah?', ['redis'], 'Remote Dictionary Server'],
  ['Metode HTTP yang umumnya digunakan dalam REST API untuk mengambil data dari server tanpa mengubah resource adalah?', ['get'], 'Bersifat idempotent dan aman'],
  ['Metode HTTP yang umumnya digunakan dalam REST API untuk mengirimkan data baru ke server agar dibuat resource baru adalah?', ['post'], 'Data dikirimkan melalui request body'],
  ['Metode HTTP yang digunakan dalam REST API untuk memperbarui seluruh data resource yang sudah ada di server adalah?', ['put'], 'Sedangkan PATCH untuk pembaruan sebagian'],
  ['Metode HTTP yang digunakan dalam REST API untuk menghapus sebuah resource tertentu di server adalah?', ['delete'], 'Menghapus resource pada URI tujuan'],
  ['Kode status HTTP 200 menandakan bahwa permintaan berhasil diproses dengan pesan standar?', ['ok', '200 ok'], 'Berada di kelompok kode sukses 2xx'],
  ['Kode status HTTP yang menandakan bahwa resource baru berhasil dibuat di server (biasanya setelah request POST) adalah?', ['201', '201 created'], 'Created'],
  ['Kode status HTTP yang menandakan bahwa klien tidak memiliki autentikasi yang valid (belum login/token salah) adalah?', ['401', '401 unauthorized'], 'Unauthorized'],
  ['Kode status HTTP yang menandakan bahwa server memahami permintaan tetapi menolak memberikan akses karena izin tidak cukup adalah?', ['403', '403 forbidden'], 'Forbidden'],
  ['Kode status HTTP yang menandakan terjadinya kesalahan tak terduga di sisi kode atau server backend adalah?', ['500', '500 internal server error'], 'Internal Server Error'],
  ['Standar token ringkas berbasis JSON yang ditandatangani secara digital untuk autentikasi stateless pada REST API disingkat?', ['jwt', 'json web token'], 'Terdiri dari tiga bagian: Header, Payload, dan Signature'],
  ['Kerentanan keamanan aplikasi web di mana penyerang menyisipkan perintah SQL berbahaya melalui input pengguna yang tidak disanitasi disebut?', ['sql injection', 'sqli'], 'Dapat dicegah dengan Prepared Statements'],
  ['Kerentanan keamanan web di mana penyerang menyuntikkan skrip JavaScript berbahaya ke halaman web yang dilihat pengguna lain disingkat?', ['xss', 'cross-site scripting'], 'Cross-Site Scripting'],
  ['Serangan keamanan web yang memaksa pengguna yang sedang login untuk menjalankan aksi tanpa disadari pada aplikasi web lain disingkat?', ['csrf', 'cross-site request forgery'], 'Cross-Site Request Forgery'],
  ['Perintah Git untuk membuat repositori Git baru di direktori proyek lokal adalah?', ['git init'], 'Membuat folder tersembunyi .git'],
  ['Perintah Git untuk menyalin repositori yang sudah ada dari server remote (seperti GitHub) ke komputer lokal adalah?', ['git clone'], 'Mengunduh seluruh kode beserta riwayat commit'],
  ['Perintah Git untuk menambahkan perubahan file ke dalam staging area sebelum di-commit adalah?', ['git add'], 'Contoh: git add .'],
  ['Perintah Git untuk menyimpan perubahan dari staging area ke riwayat repositori lokal beserta pesan deskripsi adalah?', ['git commit'], 'Biasanya disertai flag -m'],
  ['Perintah Git untuk mengunggah commit dari repositori lokal ke repositori remote seperti GitHub adalah?', ['git push'], 'Mengirim perubahan ke server'],
  ['Perintah Git untuk melihat daftar branch yang ada atau membuat branch baru adalah?', ['git branch'], 'Branch utama modern biasanya bernama main'],
  ['Perintah Git untuk berpindah antar branch atau mengembalikan file ke versi sebelumnya adalah?', ['git checkout', 'git switch'], 'git switch diperkenalkan khusus untuk pindah branch'],
  ['Perintah Git untuk menggabungkan perubahan dari satu branch ke dalam branch yang sedang aktif adalah?', ['git merge'], 'Dapat memicu merge conflict jika baris yang sama diubah'],
  ['File khusus di root repositori Git yang berisi daftar nama file atau folder yang tidak boleh dilacak oleh Git adalah?', ['.gitignore', 'gitignore'], 'Sangat penting untuk mengecualikan node_modules dan .env'],
  ['File konfigurasi tersembunyi yang umum digunakan untuk menyimpan variabel rahasia seperti API key dan password database adalah?', ['.env', 'dotenv'], 'Jangan pernah di-commit ke repositori publik'],
  ['Pola arsitektur perangkat lunak yang membagi aplikasi menjadi tiga komponen utama: Model, View, dan Controller disingkat?', ['mvc'], 'Memisahkan logika bisnis, tampilan, dan alur kontrol'],
  ['Pendekatan arsitektur backend yang memecah aplikasi besar menjadi layanan-layanan kecil independen yang berkomunikasi lewat API disebut?', ['microservices', 'microservice'], 'Kebalikan dari arsitektur monolitik'],
  ['Bahasa query API fleksibel yang dikembangkan oleh Facebook memungkinkan klien meminta hanya data spesifik yang dibutuhkan adalah?', ['graphql'], 'Alternatif modern dari REST API'],
  ['Protokol komunikasi dua arah real-time penuh (full-duplex) di atas satu koneksi TCP yang umum dipakai untuk aplikasi chat dan game online adalah?', ['websocket', 'websockets'], 'Menggunakan skema ws:// atau wss://'],
  ['Algoritma enkripsi satu arah (hashing) kriptografis yang menghasilkan nilai hash 256-bit (64 karakter heksadesimal) adalah?', ['sha-256', 'sha256'], 'Digunakan dalam integritas file dan blockchain'],
  ['Sistem bilangan berbasis 2 yang hanya menggunakan angka 0 dan 1 sebagai bahasa dasar komputer disebut sistem bilangan?', ['biner', 'binary'], 'Setiap digitnya disebut bit'],
  ['Sistem bilangan berbasis 16 yang menggunakan angka 0–9 serta huruf A–F dan sering dipakai untuk kode warna CSS adalah?', ['heksadesimal', 'hexadecimal', 'hex'], 'Contoh warna putih: #FFFFFF'],
  ['Berapa nilai bilangan desimal dari angka biner 1010?', ['10', 'sepuluh'], '8 + 0 + 2 + 0 = 10'],
  ['Berapa nilai bilangan desimal dari angka biner 11111111 (1 byte penuh)?', ['255'], '2^8 - 1 = 255'],
  ['Istilah untuk kesalahan logika atau cacat di dalam kode program yang menyebabkan hasil tidak sesuai harapan adalah?', ['bug'], 'Berasal dari kisah ngengat sungguhan di komputer relay Harvard Mark II'],
  ['Proses mencari, melacak, dan memperbaiki kesalahan atau bug di dalam kode program disebut?', ['debugging'], 'Dapat dibantu dengan breakpoint atau console.log'],
  ['Program yang menerjemahkan seluruh kode sumber bahasa tingkat tinggi menjadi kode mesin sekaligus sebelum dijalankan disebut?', ['compiler', 'kompilator'], 'Contohnya GCC untuk C/C++'],
  ['Program yang membaca dan mengeksekusi kode sumber baris demi baris secara langsung tanpa kompilasi awal ke file biner disebut?', ['interpreter'], 'Contohnya Python dan PHP'],
  ['Kumpulan aturan penulisan tata bahasa yang wajib dipatuhi dalam sebuah bahasa pemrograman disebut?', ['sintaks', 'syntax'], 'Kesalahan penulisan menimbulkan Syntax Error'],
  ['Istilah untuk blok kode program yang tidak akan dieksekusi oleh komputer dan berfungsi sebagai catatan penjelasan bagi programmer adalah?', ['komentar', 'comment'], 'Di JS/C++ memakai //, di Python memakai #'],
  ['Konvensi penulisan nama variabel dengan huruf kecil di kata pertama dan huruf kapital di awal kata berikutnya (contoh: userName) disebut?', ['camelcase', 'camel case'], 'Standar umum di JavaScript dan Java'],
  ['Konvensi penulisan nama variabel dengan memisahkan setiap kata menggunakan garis bawah huruf kecil (contoh: user_name) disebut?', ['snakecase', 'snake case'], 'Standar umum di Python dan nama kolom database'],
  ['Konvensi penulisan nama class dengan huruf kapital pada setiap awal kata (contoh: UserProfile) disebut?', ['pascalcase', 'pascal case'], 'Standar umum untuk penamaan class dan komponen React'],
  ['Prinsip pemrograman yang menganjurkan agar tidak menulis kode logika yang sama berulang-ulang di banyak tempat disingkat?', ['dry', 'dont repeat yourself'], 'Dont Repeat Yourself'],
  ['Jenis pengujian perangkat lunak otomatis yang menguji unit terkecil dari kode seperti satu fungsi secara terisolasi disebut?', ['unit test', 'unit testing'], 'Contoh library-nya adalah Jest dan PyTest'],
  ['Praktik otomatisasi build, pengujian, dan deployment kode setiap kali ada perubahan di repositori disingkat?', ['ci/cd', 'cicd'], 'Continuous Integration / Continuous Deployment'],
  ['Perulangan (loop) dalam pemrograman yang terus berjalan tanpa henti karena kondisi berhentinya tidak pernah terpenuhi disebut?', ['infinite loop', 'perulangan tak terbatas'], 'Dapat membuat program hang atau kehabisan memori'],
  ['Pernyataan di dalam perulangan (loop) yang langsung menghentikan seluruh proses perulangan dan keluar dari blok loop adalah?', ['break'], 'Juga digunakan di dalam blok switch-case'],
  ['Pernyataan di dalam perulangan (loop) yang melewatkan sisa kode pada iterasi saat ini dan langsung lanjut ke iterasi berikutnya adalah?', ['continue'], 'Tidak menghentikan keseluruhan loop'],
  ['Tipe data untuk menyimpan urutan karakter teks di dalam tanda kutip pada hampir semua bahasa pemrograman adalah?', ['string'], 'Contoh: "Halo Dunia"'],
  ['Tipe data untuk menyimpan bilangan bulat positif maupun negatif tanpa angka desimal adalah?', ['integer', 'int'], 'Contoh: -5, 0, 42'],
  ['Tipe data untuk menyimpan bilangan pecahan atau angka yang memiliki titik desimal adalah?', ['float', 'double'], 'Floating-point number'],
  ['Operator aritmatika yang dilambangkan dengan tanda persen (%) untuk mendapatkan sisa hasil bagi dua bilangan adalah?', ['modulo', 'modulus'], 'Contoh: 10 % 3 = 1'],
  ['Operator logika yang menghasilkan nilai true hanya jika kedua kondisi bernilai true adalah?', ['and', '&&'], 'Konjungsi logika'],
  ['Operator logika yang menghasilkan nilai true jika salah satu atau kedua kondisi bernilai true adalah?', ['or', '||'], 'Disjungsi logika'],
  ['Operator logika negasi yang membalikkan nilai boolean true menjadi false dan sebaliknya adalah?', ['not', '!'], 'Tanda seru di C/JS, kata not di Python'],
  ['Karakter khusus di dalam string yang diawali garis miring terbalik (\\n) yang berfungsi membuat baris baru disebut?', ['newline', 'escape character'], 'Representasi Line Feed'],
  ['Pola desain (design pattern) yang memastikan sebuah class hanya memiliki satu instance tunggal di seluruh aplikasi adalah?', ['singleton'], 'Sering dipakai untuk koneksi database tunggal'],
  ['Jenis database grafik vektor yang mendeskripsikan gambar dua dimensi menggunakan format teks berbasis XML adalah?', ['svg', 'scalable vector graphics'], 'Gambar tetap tajam saat diperbesar berapa pun'],
  ['Alat bundler dan dev server frontend modern super cepat berbasis ES modules yang menggantikan Create React App adalah?', ['vite'], 'Diciptakan oleh Evan You (pencipta Vue.js)'],
  ['Framework JavaScript progresif buatan Evan You yang menggunakan directive seperti v-if dan v-for adalah?', ['vue', 'vuejs', 'vue.js'], 'Salah satu dari tiga besar framework frontend bersama React dan Angular'],
  ['Framework frontend berbasis TypeScript buatan Google yang menggunakan arsitektur komponen dan dependency injection adalah?', ['angular'], 'Dikembangkan oleh tim Google'],
  ['Perintah di terminal untuk menjalankan skrip atau melihat versi Node.js yang terpasang adalah?', ['node -v', 'node --version'], 'Menampilkan versi runtime Node'],
  ['File manifest utama dalam proyek Node.js yang mencatat nama proyek, skrip, dan daftar dependencies adalah?', ['package.json'], 'Dibuat dengan perintah npm init'],
  ['Folder di dalam proyek Node.js tempat seluruh pustaka pihak ketiga yang diinstal oleh npm disimpan adalah?', ['node_modules'], 'Ukurannya sering kali sangat besar'],
  ['Basis data relasional ringan berbasis satu file tanpa memerlukan proses server terpisah yang sering dipakai di aplikasi mobile dan Python adalah?', ['sqlite'], 'Langsung tertanam di dalam aplikasi'],
  ['Bahasa pemrograman yang digunakan untuk menulis smart contract pada jaringan blockchain Ethereum adalah?', ['solidity'], 'Sintaksnya terinspirasi dari JavaScript dan C++'],
  ['Bahasa pemrograman statistik dan analisis data open-source yang sering digunakan selain Python untuk data science adalah?', ['r'], 'Hanya terdiri dari satu huruf'],
  ['Pustaka (library) Python paling fundamental untuk komputasi numerik dan manipulasi array multidimensi adalah?', ['numpy'], 'Numerical Python'],
  ['Pustaka (library) Python paling populer untuk analisis dan manipulasi data tabular menggunakan struktur DataFrame adalah?', ['pandas'], 'Panel Data'],
  ['Pustaka machine learning dan deep learning open-source populer yang dikembangkan oleh tim Google Brain adalah?', ['tensorflow'], 'Sering digunakan bersama API Keras'],
  ['Pustaka deep learning open-source yang dikembangkan oleh Meta AI dan sangat populer dalam riset kecerdasan buatan adalah?', ['pytorch'], 'Menggunakan dynamic computation graph'],
  ['Jenis kecerdasan buatan generatif berbasis arsitektur Transformer yang dilatih pada teks raksasa seperti GPT dan Gemini disingkat?', ['llm', 'large language model'], 'Large Language Model'],
  ['Pola komunikasi aplikasi web di mana klien secara berkala mengirim request HTTP setiap beberapa detik untuk mengecek data baru disebut?', ['polling', 'short polling'], 'Kurang efisien dibanding WebSocket'],
  ['Format serialisasi data yang mudah dibaca manusia menggunakan indentasi spasi dan sangat sering dipakai pada file konfigurasi Docker serta Kubernetes adalah?', ['yaml', 'yml'], 'YAML Aint Markup Language'],
  ['Bahasa markah ringan yang digunakan untuk menulis dokumentasi proyek seperti file README.md di GitHub adalah?', ['markdown'], 'Ekstensi filenya .md'],
  ['Mesin ekspresi reguler (pola pencocokan karakter teks untuk validasi email atau nomor telepon) disingkat?', ['regex', 'regular expression'], 'Didukung di hampir semua bahasa pemrograman'],
  ['Nilai unik yang dihasilkan oleh fungsi hash untuk memeriksa apakah file unduhan tidak rusak atau dimodifikasi disebut?', ['checksum'], 'Sering menggunakan MD5 atau SHA-256'],
  ['Alat baris perintah di Linux yang digunakan untuk mengompilasi dan membangun proyek C/C++ secara otomatis berdasarkan file Makefile adalah?', ['make'], 'Mengotomatiskan proses kompilasi besar'],
  ['Tipe lisensi perangkat lunak bebas yang mewajibkan kode turunan tetap dirilis di bawah lisensi sumber terbuka yang sama (copyleft) adalah?', ['gpl', 'gnu gpl'], 'GNU General Public License'],
  ['Tipe lisensi sumber terbuka permisif yang sangat singkat dan memperbolehkan penggunaan komersial maupun tertutup dengan menyertakan hak cipta adalah lisensi?', ['mit', 'lisensi mit'], 'Banyak digunakan proyek React, Node.js, dan Tailwind'],
  ['Metode pengembangan perangkat lunak iteratif dalam sprint pendek (1–4 minggu) yang merupakan kerangka kerja populer dari Agile adalah?', ['scrum'], 'Memiliki peran Product Owner, Scrum Master, dan Developer'],
  ['Papan visual manajemen tugas dalam pengembangan perangkat lunak yang menggunakan kolom seperti To Do, In Progress, dan Done adalah?', ['kanban'], 'Berasal dari sistem produksi Toyota di Jepang'],
  ['Antarmuka pemrograman aplikasi yang menjadi jembatan komunikasi pertukaran data antar dua perangkat lunak berbeda disingkat?', ['api', 'application programming interface'], 'Application Programming Interface'],
  ['Kit pengembangan perangkat lunak yang berisi kumpulan alat, pustaka, dan dokumentasi untuk membangun aplikasi pada platform tertentu disingkat?', ['sdk', 'software development kit'], 'Contohnya Android SDK'],
  ['Lingkungan pengembangan terpadu yang menggabungkan editor kode, compiler, dan debugger dalam satu aplikasi (seperti VS Code) disingkat?', ['ide', 'integrated development environment'], 'Integrated Development Environment'],
  ['Editor kode sumber gratis buatan Microsoft yang paling populer di kalangan programmer web maupun backend adalah?', ['vs code', 'visual studio code', 'vscode'], 'Mendukung ribuan ekstensi'],
  ['Istilah untuk kode program yang berjalan di sisi peramban pengguna (browser) seperti HTML, CSS, dan JS disebut?', ['frontend', 'client-side'], 'Berinteraksi langsung dengan pengguna'],
  ['Istilah untuk kode program yang berjalan di sisi server untuk mengelola logika bisnis, autentikasi, dan database disebut?', ['backend', 'server-side'], 'Tidak terlihat langsung oleh pengguna'],
  ['Pengembang perangkat lunak yang menguasai pengembangan sisi frontend maupun sisi backend sekaligus disebut?', ['fullstack', 'full-stack', 'fullstack developer'], 'Mampu membangun aplikasi dari ujung ke ujung'],
  ['Keadaan ketika sebuah referensi atau pointer menunjuk ke alamat kosong dan menyebabkan program crash (seperti NullPointerException) disebut?', ['null reference', 'null', 'null pointer'], 'Sering dijuluki kesalahan bernilai miliaran dolar'],
  ['Teknik pemrograman yang memastikan perubahan pada database dilakukan secara utuh atau dibatalkan seluruhnya jika terjadi kegagalan disebut?', ['transaction', 'transaksi', 'acid'], 'Memenuhi prinsip ACID'],
  ['Kumpulan aturan untuk merancang struktur tabel database relasional guna mengurangi redundansi data disebut?', ['normalisasi', 'normalization'], 'Terdiri dari 1NF, 2NF, 3NF, hingga BCNF'],
  ['Struktur data khusus pada tabel database yang mempercepat proses pencarian query SELECT namun sedikit memperlambat INSERT/UPDATE adalah?', ['index', 'indeks'], 'Bekerja mirip daftar indeks di buku'],
  ['Bahasa pemrograman fungsional dan konkuren yang berjalan di atas BEAM VM dan menjadi dasar aplikasi chat WhatsApp adalah?', ['erlang', 'elixir'], 'WhatsApp terkenal mampu menangani jutaan koneksi dengan Erlang'],
  ['Proses mengubah kode sumber yang mudah dibaca manusia menjadi kode yang sulit dibaca untuk melindungi hak kekayaan intelektual disebut?', ['obfuscation', 'obfuskasi'], 'Sering dilakukan pada bundle JavaScript produksi'],
  ['Proses menghapus spasi, baris baru, dan komentar yang tidak perlu dari file CSS atau JavaScript agar ukuran filenya lebih kecil disebut?', ['minification', 'minifikasi'], 'Menghasilkan file seperti app.min.js'],
  ['Istilah untuk menyimpan salinan hasil komputasi atau data yang sering diakses ke memori cepat agar permintaan berikutnya lebih singkat adalah?', ['caching', 'cache'], 'Mengurangi beban database dan waktu respons'],
  ['Teknik membatasi jumlah permintaan (request) yang boleh dikirimkan seorang pengguna ke sebuah API dalam rentang waktu tertentu disebut?', ['rate limiting', 'rate limit'], 'Mencegah penyalahgunaan dan spam API'],
  ['Jenis arsitektur aplikasi di mana kode backend dijalankan sebagai fungsi tanpa perlu mengelola server secara manual (seperti AWS Lambda) disebut?', ['serverless'], 'Dikenal juga sebagai Function as a Service (FaaS)'],
  ['Konsep pengujian kode otomatis di mana programmer menulis skrip pengujian terlebih dahulu sebelum menulis kode implementasi fiturnya disingkat?', ['tdd', 'test-driven development'], 'Test-Driven Development'],
  ['Istilah untuk memperbaiki struktur internal kode agar lebih bersih dan mudah dibaca tanpa mengubah perilaku eksternalnya adalah?', ['refactoring', 'refactor'], 'Mengurangi technical debt'],
  ['Analogi biaya jangka panjang akibat memilih solusi kode yang cepat namun berantakan sehingga menyulitkan pemeliharaan di masa depan adalah?', ['technical debt', 'utang teknis'], 'Perlu dibayar melalui refactoring berkala'],
  ['Protokol transfer pesan sangat ringan berbasis publish-subscribe yang menjadi standar utama komunikasi perangkat Internet of Things (IoT) disingkat?', ['mqtt'], 'Message Queuing Telemetry Transport'],
  ['Papan mikrokontroler open-source populer yang diprogram menggunakan bahasa berbasis C/C++ untuk proyek elektronika dan IoT adalah?', ['arduino'], 'Contoh terkenalnya adalah Arduino Uno'],
  ['Mikrokontroler murah berkemampuan Wi-Fi dan Bluetooth bawaan buatan Espressif yang sangat populer untuk proyek IoT adalah?', ['esp32', 'esp8266'], 'Penerus dari ESP8266'],
  ['Komputer papan tunggal (single-board computer) seukuran kartu kredit yang menjalankan sistem operasi Linux dan populer untuk proyek edukasi maupun server mini adalah?', ['raspberry pi'], 'Memiliki pin GPIO untuk menghubungkan sensor'],
  ['Perintah SQL yang digunakan untuk menghapus seluruh struktur tabel beserta seluruh isinya secara permanen dari database adalah?', ['drop table', 'drop'], 'Berbeda dengan DELETE yang hanya menghapus baris'],
  ['Fungsi agregasi dalam SQL yang digunakan untuk menghitung jumlah total baris yang memenuhi kriteria tertentu adalah?', ['count', 'count()'], 'Contoh: SELECT COUNT(*) FROM users'],
  ['Struktur percabangan dalam pemrograman yang memeriksa satu nilai variabel terhadap banyak kemungkinan kasus secara rapi adalah?', ['switch', 'switch case'], 'Alternatif dari rangkaian if-else if yang panjang'],
  ['Mekanisme penanganan kesalahan (error handling) pada JavaScript, Python, dan Java agar program tidak langsung berhenti saat terjadi pengecualian adalah blok?', ['try catch', 'try-catch', 'try except'], 'Di Python menggunakan try-except'],
];

const EXTRA_UMUM_SOAL = [
  ['kota yang di juluki kota udang adalah?', ['kota cirebon', 'cirebon'], 'perpaduan budaya pesisir utara Jawa Barat—memadukan unsur Sunda, Jawa, Tionghoa, Arab, hingga Eropa dan memiliki bahasa nya sendiri'],
  ['Ibu kota negara Indonesia saat ini yang terletak di Pulau Jawa adalah?', ['jakarta', 'dki jakarta'], 'Pusat pemerintahan dan bisnis'],
  ['Nama ibu kota negara baru Indonesia yang sedang dibangun di Provinsi Kalimantan Timur adalah?', ['nusantara', 'ikn', 'ikn nusantara'], 'Ibu Kota Nusantara'],
  ['Sungai terpanjang di Indonesia yang mengalir sepanjang lebih dari 1.100 km di Kalimantan Barat adalah Sungai?', ['kapuas', 'sungai kapuas'], 'Bermuara di Laut Natuna'],
  ['Danau vulkanik terbesar di Indonesia sekaligus danau kawah terbesar di dunia yang terletak di Sumatera Utara adalah Danau?', ['toba', 'danau toba'], 'Di tengahnya terdapat Pulau Samosir'],
  ['Puncak gunung tertinggi di Indonesia yang diselimuti salju abadi di Pegunungan Sudirman, Papua adalah?', ['puncak jaya', 'carstensz pyramid', 'jayawijaya'], 'Ketinggian 4.884 mdpl'],
  ['Gunung tertinggi di dunia yang terletak di perbatasan Nepal dan Tibet dengan ketinggian 8.848 mdpl adalah?', ['everest', 'gunung everest'], 'Dalam bahasa Tibet disebut Chomolungma'],
  ['Sungai terpanjang di dunia yang mengalir melintasi benua Afrika bagian timur laut menuju Laut Mediterania adalah Sungai?', ['nil', 'sungai nil'], 'Sangat penting bagi peradaban Mesir Kuno'],
  ['Sungai dengan volume debit air terbesar di dunia yang mengalir melintasi hutan hujan Amerika Selatan adalah Sungai?', ['amazon', 'sungai amazon'], 'Mengalir terutama di negara Brasil'],
  ['Gurun pasir panas terluas di dunia yang membentang di bagian utara benua Afrika adalah Gurun?', ['sahara', 'gurun sahara'], 'Luasnya hampir setara dengan daratan Amerika Serikat'],
  ['Benua terluas sekaligus berpenduduk terbanyak di dunia adalah Benua?', ['asia'], 'Indonesia terletak di benua ini'],
  ['Benua terkecil di dunia yang sekaligus merupakan satu negara persemakmuran adalah Benua?', ['australia'], 'Terletak di belahan Bumi selatan'],
  ['Benua tak berpenghuni tetap di kutub selatan Bumi yang hampir seluruh permukaannya tertutup lapisan es tebal adalah?', ['antartika'], 'Tempat terdingin di muka Bumi'],
  ['Selat sempit yang memisahkan Pulau Jawa dan Pulau Sumatera adalah Selat?', ['sunda', 'selat sunda'], 'Tempat Gunung Anak Krakatau berada'],
  ['Selat yang memisahkan Pulau Jawa dan Pulau Bali adalah Selat?', ['bali', 'selat bali'], 'Dilalui penyeberangan feri Ketapang–Gilimanuk'],
  ['Selat strategis yang memisahkan Pulau Sumatera dan Semenanjung Malaya serta menjadi jalur pelayaran tersibuk di dunia adalah Selat?', ['malaka', 'selat malaka'], 'Menghubungkan Samudra Hindia dan Laut Tiongkok Selatan'],
  ['Garis khayal yang membelah Bumi menjadi belahan utara dan selatan pada lintang 0 derajat disebut garis?', ['khatulistiwa', 'ekuator'], 'Melintasi Kota Pontianak di Kalimantan Barat'],
  ['Negara dengan jumlah penduduk terbanyak di dunia saat ini (melampaui Tiongkok) adalah?', ['india'], 'Penduduknya lebih dari 1,4 miliar jiwa'],
  ['Mata uang resmi negara Jepang yang dilambangkan dengan simbol ¥ adalah?', ['yen'], 'Kode mata uangnya JPY'],
  ['Mata uang resmi negara Inggris (Britania Raya) yang dilambangkan dengan simbol £ adalah?', ['pound sterling', 'poundsterling', 'pound'], 'Kode mata uangnya GBP'],
  ['Mata uang bersama yang digunakan oleh sebagian besar negara anggota Uni Eropa adalah?', ['euro'], 'Dilambangkan dengan simbol €'],
  ['Mata uang resmi negara Korea Selatan adalah?', ['won'], 'Kode mata uangnya KRW'],
  ['Mata uang resmi negara Thailand adalah?', ['baht'], 'Kode mata uangnya THB'],
  ['Mata uang resmi negara Arab Saudi adalah?', ['riyal'], 'Kode mata uangnya SAR'],
  ['Siapa Presiden pertama Republik Indonesia yang memproklamasikan kemerdekaan pada 17 Agustus 1945?', ['soekarno', 'ir soekarno', 'bung karno'], 'Didampingi oleh Wakil Presiden Mohammad Hatta'],
  ['Tanggal berapa Hari Lahir Pancasila diperingati setiap tahunnya di Indonesia?', ['1 juni', '1 juni 1945'], 'Berdasarkan pidato Bung Karno di sidang BPUPKI'],
  ['Tanggal berapa Hari Sumpah Pemuda diperingati setiap tahun di Indonesia?', ['28 oktober', '28 oktober 1928'], 'Bertanah air satu, berbangsa satu, berbahasa satu'],
  ['Tanggal berapa Hari Pahlawan Nasional diperingati di Indonesia untuk mengenang Pertempuran Surabaya 1945?', ['10 november'], 'Dipimpin oleh Bung Tomo'],
  ['Siapa tokoh pahlawan wanita asal Jepara yang dikenal sebagai pelopor emansipasi perempuan Indonesia?', ['kartini', 'r.a. kartini', 'raden ajeng kartini'], 'Bukunya berjudul Habis Gelap Terbitlah Terang'],
  ['Siapa Bapak Pendidikan Nasional Indonesia yang mendirikan perguruan Taman Siswa dan pencetus semboyan Tut Wuri Handayani?', ['ki hajar dewantara', 'ki hadjar dewantara'], 'Hari lahirnya 2 Mei diperingati sebagai Hari Pendidikan Nasional'],
  ['Siapa pencipta lagu kebangsaan Indonesia Raya yang pertama kali dikumandangkan pada Kongres Pemuda II tahun 1928?', ['w.r. supratman', 'wage rudolf supratman', 'supratman'], 'Dimainkan dengan biola'],
  ['Siapa penjahit bendera pusaka Sang Saka Merah Putih yang dikibarkan saat Proklamasi Kemerdekaan Indonesia 1945?', ['fatmawati', 'ibu fatmawati'], 'Istri Presiden Soekarno'],
  ['Kerajaan Hindu tertua di Indonesia yang berdiri pada abad ke-4 di tepi Sungai Mahakam, Kalimantan Timur adalah Kerajaan?', ['kutai', 'kerajaan kutai'], 'Rajanya yang terkenal adalah Mulawarman'],
  ['Kerajaan maritim Buddha terbesar di Nusantara yang berpusat di Sumatera dan menguasai jalur perdagangan Selat Malaka adalah?', ['sriwijaya', 'kerajaan sriwijaya'], 'Terkenal sebagai pusat pembelajaran agama Buddha'],
  ['Kerajaan Hindu-Buddha besar di Jawa Timur yang mencapai puncak kejayaan di bawah Raja Hayam Wuruk dan Mahapatih Gajah Mada adalah?', ['majapahit', 'kerajaan majapahit'], 'Gajah Mada mengucapkan Sumpah Palapa'],
  ['Candi Hindu terbesar di Indonesia yang terletak di perbatasan Yogyakarta dan Klaten dengan kisah Ramayana adalah Candi?', ['prambanan', 'candi prambanan'], 'Sering dikaitkan dengan legenda Roro Jonggrang'],
  ['Hewan kadal raksasa purba endemik Indonesia yang hanya hidup liar di Pulau Komodo, Rinca, dan sekitarnya di NTT adalah?', ['komodo'], 'Kadal terbesar yang masih hidup di dunia'],
  ['Bunga raksasa berbau busuk endemik Sumatera yang merupakan bunga tunggal terbesar di dunia adalah?', ['rafflesia arnoldii', 'rafflesia', 'padma raksasa'], 'Dinamai dari Thomas Stamford Raffles dan Joseph Arnold'],
  ['Burung endemik Papua yang terkenal dengan keindahan bulu-bulunya hingga dijuluki Bird of Paradise adalah burung?', ['cenderawasih', 'cendrawasih'], 'Menjadi maskot fauna Provinsi Papua'],
  ['Senjata tradisional khas masyarakat Jawa yang memiliki bilah berlekuk-lekuk dan telah diakui UNESCO adalah?', ['keris'], 'Warisan Budaya Takbenda Dunia'],
  ['Alat musik tradisional asal Jawa Barat yang terbuat dari tabung bambu dan dimainkan dengan cara digoyangkan adalah?', ['angklung'], 'Diakui UNESCO sebagai warisan budaya dunia'],
  ['Kain tradisional Indonesia yang pembuatannya menggunakan malam (lilin) dan canting serta diperingati setiap 2 Oktober adalah?', ['batik'], 'Hari Batik Nasional jatuh pada 2 Oktober'],
  ['Seni pertunjukan boneka bayangan tradisional Jawa dan Bali yang dimainkan oleh seorang dalang adalah?', ['wayang kulit', 'wayang'], 'Mengangkat kisah Mahabharata dan Ramayana'],
  ['Makanan tradisional khas Sumatera Barat berbahan daging sapi yang dimasak lama dengan santan dan rempah hingga kering adalah?', ['rendang'], 'Pernah dinobatkan sebagai makanan terlezat di dunia'],
  ['Unsur kimia paling ringan dengan nomor atom 1 dan lambang "H" adalah?', ['hidrogen', 'hydrogen'], 'Komponen utama penyusun air bersama oksigen'],
  ['Rumus kimia untuk senyawa air murni yang terdiri dari dua atom hidrogen dan satu atom oksigen adalah?', ['h2o'], 'Dihydrogen monoxide'],
  ['Gas yang dihirup oleh manusia dan hewan untuk bernapas serta dihasilkan oleh tumbuhan saat fotosintesis adalah?', ['oksigen', 'o2'], 'Lambang kimianya O'],
  ['Gas rumah kaca utama yang diserap oleh tumbuhan hijau untuk melakukan proses fotosintesis adalah?', ['karbon dioksida', 'co2'], 'Dihasilkan dari pernapasan dan pembakaran bahan bakar fosil'],
  ['Zat hijau daun pada tumbuhan yang berperan menyerap energi cahaya matahari dalam proses fotosintesis disebut?', ['klorofil', 'chlorophyll'], 'Memberi warna hijau pada daun'],
  ['Organ tubuh manusia yang berfungsi memompa darah ke seluruh tubuh melalui pembuluh darah adalah?', ['jantung'], 'Terletak di rongga dada agak ke kiri'],
  ['Organ ekskresi terbesar pada tubuh manusia yang menyaring darah dan menghasilkan urine adalah?', ['ginjal'], 'Manusia normal memiliki sepasang ginjal'],
  ['Organ terberat di dalam tubuh manusia yang berfungsi menetralkan racun dan memproduksi cairan empedu adalah?', ['hati', 'liver'], 'Memiliki kemampuan regenerasi sel yang tinggi'],
  ['Organ indra sekaligus lapisan pelindung terluar dan terluas pada tubuh manusia adalah?', ['kulit'], 'Melindungi tubuh dari kuman dan mengatur suhu'],
  ['Vitamin yang banyak disintesis secara alami oleh kulit manusia saat terpapar sinar matahari pagi adalah Vitamin?', ['vitamin d', 'd'], 'Penting untuk kesehatan tulang dan penyerapan kalsium'],
  ['Vitamin yang banyak terkandung pada buah jeruk dan jambu biji serta berperan menjaga daya tahan tubuh adalah Vitamin?', ['vitamin c', 'c'], 'Kekurangannya menyebabkan skorbut/sariawan'],
  ['Penyakit kekurangan sel darah merah atau kadar hemoglobin di bawah normal sehingga tubuh mudah lemas disebut?', ['anemia'], 'Sering disebut kurang darah'],
  ['Alat optik yang digunakan untuk melihat benda-benda berukuran sangat kecil seperti bakteri dan sel adalah?', ['mikroskop'], 'Ditemukan dan dikembangkan oleh Antonie van Leeuwenhoek'],
  ['Alat medis yang digunakan dokter untuk mendengarkan detak jantung dan suara pernapasan pasien adalah?', ['stetoskop'], 'Ditemukan oleh Rene Laennec'],
  ['Satuan internasional (SI) untuk mengukur kuat arus listrik adalah?', ['ampere'], 'Dinamai dari fisikawan Prancis Andre-Marie Ampere'],
  ['Satuan internasional (SI) untuk mengukur tegangan atau beda potensial listrik adalah?', ['volt'], 'Dinamai dari Alessandro Volta'],
  ['Satuan internasional (SI) untuk mengukur hambatan listrik adalah?', ['ohm'], 'Dilambangkan dengan huruf Yunani Omega (Ω)'],
  ['Satuan internasional (SI) untuk mengukur gaya dalam fisika adalah?', ['newton'], 'Dinamai dari Sir Isaac Newton'],
  ['Satuan internasional (SI) untuk mengukur daya atau laju transfer energi per detik adalah?', ['watt'], 'Dinamai dari James Watt'],
  ['Satuan internasional (SI) untuk mengukur frekuensi getaran atau gelombang per detik adalah?', ['hertz', 'hz'], 'Dinamai dari Heinrich Hertz'],
  ['Ilmuwan fisika penemu hukum gravitasi universal dan tiga hukum gerak klasik adalah?', ['isaac newton', 'sir isaac newton', 'newton'], 'Terinspirasi dari buah apel yang jatuh'],
  ['Ilmuwan wanita peraih dua Hadiah Nobel di bidang Fisika dan Kimia yang menemukan unsur polonium dan radium adalah?', ['marie curie', 'curie'], 'Pelopor penelitian radioaktivitas'],
  ['Ilmuwan penemu telepon yang mematenkan perangkat komunikasi suara jarak jauh pada tahun 1876 adalah?', ['alexander graham bell', 'graham bell', 'bell'], 'Satuan desibel dinamai untuk menghormatinya'],
  ['Penemu radio berkebangsaan Italia yang mengembangkan sistem telegrafi nirkabel jarak jauh adalah?', ['guglielmo marconi', 'marconi'], 'Meraih Hadiah Nobel Fisika tahun 1909'],
  ['Dua bersaudara asal Amerika Serikat yang berhasil melakukan penerbangan pesawat bermotor terkendali pertama pada tahun 1903 adalah Wright Bersaudara yaitu Orville dan?', ['wilbur', 'wilbur wright'], 'Penerbangan dilakukan di Kitty Hawk, North Carolina'],
  ['Pelukis maestro asal Italia zaman Renaisans yang melukis mahakarya Mona Lisa dan Perjamuan Terakhir adalah?', ['leonardo da vinci', 'da vinci'], 'Juga dikenal sebagai ilmuwan dan penemu'],
  ['Pelukis pasca-impresionis asal Belanda yang terkenal dengan lukisan The Starry Night (Malam Berbintang) adalah?', ['vincent van gogh', 'van gogh'], 'Memotong sebagian telinganya sendiri'],
  ['Komposer musik klasik jenius asal Jerman yang tetap menciptakan karya simfoni terkenal meski mengalami ketulian adalah?', ['ludwig van beethoven', 'beethoven'], 'Pencipta Symphony No. 9 dan Fur Elise'],
  ['Penulis drama dan penyair legendaris asal Inggris yang menciptakan karya Romeo and Juliet serta Hamlet adalah?', ['william shakespeare', 'shakespeare'], 'Dijuluki Bard of Avon'],
  ['Penjelajah asal Italia yang memimpin ekspedisi Spanyol mengelilingi dunia pertama kali pada abad ke-16 adalah?', ['ferdinand magellan', 'magellan'], 'Selat Magellan dinamai dari namanya'],
  ['Penjelajah asal Italia yang berlayar untuk Spanyol dan mencapai benua Amerika pada tahun 1492 adalah?', ['christopher columbus', 'columbus'], 'Mendarat di kepulauan Karibia'],
  ['Organisasi internasional PBB yang mengurusi bidang pendidikan, ilmu pengetahuan, dan kebudayaan bermarkas di Paris disingkat?', ['unesco'], 'Menetapkan situs warisan dunia'],
  ['Organisasi kesehatan dunia di bawah naungan PBB yang bermarkas di Jenewa, Swiss disingkat?', ['who', 'world health organization'], 'World Health Organization'],
  ['Organisasi PBB yang berfokus pada perlindungan hak-hak dan kesejahteraan anak-anak di seluruh dunia disingkat?', ['unicef'], 'United Nations Childrens Fund'],
  ['Perhimpunan negara-negara di kawasan Asia Tenggara yang didirikan di Bangkok pada 8 Agustus 1967 disingkat?', ['asean'], 'Indonesia termasuk salah satu dari lima negara pendiri'],
  ['Negara di Asia Tenggara yang tidak pernah dijajah oleh bangsa Eropa adalah?', ['thailand'], 'Dulunya dikenal dengan nama Siam'],
  ['Terusan buatan di Mesir yang menghubungkan Laut Mediterania dan Laut Merah sehingga mempersingkat jalur pelayaran Eropa–Asia adalah Terusan?', ['suez', 'terusan suez'], 'Dibuka pada tahun 1869'],
  ['Terusan buatan di Amerika Tengah yang menghubungkan Samudra Atlantik dan Samudra Pasifik adalah Terusan?', ['panama', 'terusan panama'], 'Menggunakan sistem pintu air (locks)'],
  ['Bangunan makam megah dari marmer putih di Agra, India yang dibangun oleh Kaisar Shah Jahan untuk istrinya Mumtaz Mahal adalah?', ['taj mahal'], 'Salah satu dari Tujuh Keajaiban Dunia Baru'],
  ['Amfiteater kuno raksasa peninggalan Kekaisaran Romawi yang terletak di tengah Kota Roma, Italia adalah?', ['colosseum', 'koloseum'], 'Dulunya menjadi arena pertarungan gladiator'],
  ['Situs kota kuno peninggalan peradaban suku Inca yang terletak di puncak pegunungan Andes, Peru adalah?', ['machu picchu'], 'Sering dijuluki Kota Inca yang Hilang'],
  ['Kota kuno di Yordania yang bangunan-bangunannya dipahat langsung pada tebing batu pasir berwarna merah muda adalah?', ['petra'], 'Dijuluki Rose City'],
  ['Patung raksasa Yesus Kristus Penebus yang berdiri di puncak Gunung Corcovado menghadap Kota Rio de Janeiro, Brasil bernama?', ['christ the redeemer', 'cristo redentor'], 'Tingginya 30 meter tidak termasuk alasnya'],
  ['Tembok pertahanan kuno terpanjang di dunia yang dibangun melintasi pegunungan di Tiongkok utara adalah?', ['tembok besar china', 'tembok besar tiongkok', 'great wall of china'], 'Panjangnya lebih dari 21.000 km'],
  ['Mamalia terbesar yang pernah hidup di Bumi dan masih bertahan di lautan hingga sekarang adalah?', ['paus biru', 'blue whale'], 'Berat tubuhnya bisa mencapai lebih dari 150 ton'],
  ['Mamalia darat terbesar yang masih hidup di Bumi saat ini adalah?', ['gajah afrika', 'gajah'], 'Memiliki telinga lebar dan belalai panjang'],
  ['Satu-satunya kelompok mamalia yang memiliki sayap dan mampu terbang secara sejati adalah?', ['kelelawar'], 'Menggunakan ekolokasi untuk navigasi di malam hari'],
  ['Mamalia berkantung (marsupial) asal Australia yang memakan daun eukaliptus dan tidur hingga 20 jam sehari adalah?', ['koala'], 'Sering dikira beruang padahal hewan berkantung'],
  ['Burung terbesar di dunia yang tidak dapat terbang namun mampu berlari sangat cepat di sabana Afrika adalah?', ['burung unta', 'ostrich'], 'Telurnya merupakan telur burung terbesar di dunia'],
  ['Burung laut yang tidak dapat terbang dan hidup terutama di belahan Bumi selatan seperti Antartika adalah?', ['penguin', 'pinguin'], 'Perenang ulung di perairan dingin'],
  ['Cabang ilmu biologi yang mempelajari tentang kehidupan hewan disebut?', ['zoologi'], 'Kebalikan dari botani'],
  ['Cabang ilmu biologi yang mempelajari tentang dunia tumbuhan disebut?', ['botani'], 'Mempelajari struktur, pertumbuhan, dan klasifikasi tanaman'],
  ['Cabang ilmu bumi yang mempelajari tentang gempa bumi dan perambatan gelombang seismik disebut?', ['seismologi'], 'Alat pencatat gempanya disebut seismograf'],
  ['Cabang ilmu atmosfer yang mempelajari tentang cuaca dan prakiraan cuaca jangka pendek disebut?', ['meteorologi'], 'Di Indonesia ditangani oleh BMKG'],
  ['Lembaga pemerintah nonkementerian di Indonesia yang menangani bidang meteorologi, klimatologi, dan geofisika disingkat?', ['bmkg'], 'Badan Meteorologi, Klimatologi, dan Geofisika'],
  ['Skala standar yang digunakan untuk mengukur tingkat kekerasan mineral dari 1 (talk) hingga 10 (intan) adalah Skala?', ['mohs', 'skala mohs'], 'Intan merupakan mineral alami terkeras'],
  ['Logam yang berbentuk cair pada suhu ruang dan dahulu sering digunakan pada termometer adalah?', ['raksa', 'air raksa', 'merkuri'], 'Lambang kimianya Hg'],
  ['Planet terbesar di tata surya kita yang dijuluki raksasa gas adalah?', ['jupiter'], 'Memiliki Bintik Merah Besar'],
  ['Negara dengan wilayah daratan terluas di dunia yang membentang di Eropa Timur dan Asia Utara adalah?', ['rusia'], 'Mencakup 11 zona waktu'],
  ['Negara terkecil di dunia baik dari segi luas wilayah maupun jumlah penduduk yang berada di dalam Kota Roma adalah?', ['vatikan', 'kota vatikan'], 'Pusat kepemimpinan Gereja Katolik dunia'],
  ['Olahraga yang dijuluki Raja Olahraga dan dimainkan oleh dua tim beranggotakan masing-masing 11 pemain adalah?', ['sepak bola', 'sepakbola', 'football'], 'Turnamen terbesarnya adalah Piala Dunia FIFA'],
  ['Turnamen bulu tangkis beregu putra paling bergengsi di dunia yang sering dimenangkan Indonesia adalah?', ['piala thomas', 'thomas cup'], 'Sedangkan beregu putri bernama Piala Uber'],
  ['Cabang olahraga yang menjadi penyumbang medali emas pertama sepanjang sejarah bagi Indonesia di Olimpiade Barcelona 1992 adalah?', ['bulu tangkis', 'bulutangkis', 'badminton'], 'Diraih oleh Susi Susanti dan Alan Budikusuma'],
  ['Jumlah pemain inti dalam satu tim olahraga bola basket yang berada di lapangan adalah?', ['5', 'lima'], 'Dikenal dengan posisi PG, SG, SF, PF, dan C'],
  ['Jumlah pemain inti dalam satu tim olahraga bola voli yang berada di lapangan adalah?', ['6', 'enam'], 'Menggunakan sistem rotasi searah jarum jam'],
  ['Warna kartu yang diberikan wasit sepak bola sebagai peringatan keras pertama kepada pemain adalah kartu?', ['kuning', 'kartu kuning'], 'Dua kartu kuning menghasilkan kartu merah'],
  ['Istilah dalam permainan catur ketika posisi raja terancam langsung dan tidak memiliki langkah penyelamatan lagi disebut?', ['skakmat', 'checkmate'], 'Mengakhiri permainan dengan kemenangan'],
  ['Jumlah kotak persegi keseluruhan (hitam dan putih) pada papan permainan catur standar adalah?', ['64'], 'Berukuran 8 x 8 kotak'],
  ['Alat musik tiup tradisional khas masyarakat Nusa Tenggara Timur yang terbuat dari daun lontar berbentuk setengah lingkaran adalah?', ['sasando'], 'Berasal dari Pulau Rote'],
  ['Tarian tradisional terkenal asal Aceh yang ditarikan secara berkelompok dengan gerakan tepuk tangan dan dada yang sangat kompak cepat adalah Tari?', ['saman', 'tari saman'], 'Diakui UNESCO sebagai Warisan Budaya Takbenda'],
  ['Tarian tradisional Bali yang ditarikan oleh puluhan penari pria duduk melingkar sambil menyerukan suara cak-cak-cak adalah Tari?', ['kecak', 'tari kecak'], 'Sering dipentaskan di Pura Uluwatu saat matahari terbenam'],
  ['Senjata tradisional khas suku Bugis dan Makassar dari Sulawesi Selatan yang berbentuk pisau belati lengkung adalah?', ['badik'], 'Simbol kehormatan dan harga diri masyarakat Bugis-Makassar'],
  ['Rumah adat tradisional masyarakat Minangkabau di Sumatera Barat yang memiliki atap melengkung runcing menyerupai tanduk kerbau adalah?', ['rumah gadang'], 'Arsitektur ikonik ranah Minang'],
  ['Rumah adat tradisional suku Toraja di Sulawesi Selatan yang memiliki atap melengkung menyerupai perahu adalah?', ['tongkonan'], 'Pusat kehidupan sosial dan spiritual masyarakat Toraja'],
  ['Pahlawan nasional dari Aceh yang memimpin perang gerilya melawan Belanda setelah suaminya Teuku Umar gugur adalah?', ['cut nyak dien', 'cut nyak dhien'], 'Simbol perjuangan perempuan Aceh'],
  ['Pahlawan nasional asal Maluku yang memimpin perlawanan rakyat melawan Belanda di Benteng Duurstede tahun 1817 adalah?', ['pattimura', 'kapitan pattimura'], 'Nama aslinya Thomas Matulessy'],
  ['Pahlawan nasional asal Sulawesi Selatan yang dijuluki Ayam Jantan dari Timur karena kegigihannya melawan VOC adalah?', ['sultan hasanuddin', 'hasanuddin'], 'Raja Kerajaan Gowa ke-16'],
  ['Pahlawan nasional dari Jawa yang memimpin Perang Jawa (1825–1830) melawan pemerintah kolonial Belanda adalah?', ['pangeran diponegoro', 'diponegoro'], 'Menggunakan taktik perang gerilya'],
  ['Jenderal besar panglima tertinggi pertama Tentara Nasional Indonesia yang tetap memimpin perang gerilya meski ditandu karena sakit adalah?', ['jenderal sudirman', 'soedirman', 'sudirman'], 'Bapak TNI'],
  ['Wakil Presiden pertama Republik Indonesia yang juga dikenal sebagai Bapak Koperasi Indonesia adalah?', ['mohammad hatta', 'bung hatta', 'hatta'], 'Duet dwitunggal bersama Soekarno'],
  ['Semboyan bangsa Indonesia yang tertulis pada pita cengkeraman kaki Garuda Pancasila dan berarti berbeda-beda tetapi tetap satu adalah?', ['bhinneka tunggal ika'], 'Dikutip dari Kakawin Sutasoma karya Mpu Tantular'],
  ['Kitab sastra Jawa Kuno karangan Mpu Tantular pada masa Majapahit yang memuat kalimat Bhinneka Tunggal Ika adalah?', ['sutasoma', 'kakawin sutasoma'], 'Mengajarkan toleransi antarumat beragama'],
  ['Dasar negara Republik Indonesia yang terdiri dari lima sila disebut?', ['pancasila'], 'Sila pertama adalah Ketuhanan Yang Maha Esa'],
  ['Konstitusi atau hukum dasar tertulis tertinggi yang berlaku di Negara Kesatuan Republik Indonesia disingkat?', ['uud 1945', 'undang-undang dasar 1945'], 'Disahkan pada 18 Agustus 1945'],
  ['Lembaga tinggi negara Indonesia yang berwenang menguji undang-undang terhadap Undang-Undang Dasar 1945 disingkat?', ['mk', 'mahkamah konstitusi'], 'Keputusannya bersifat final dan mengikat'],
  ['Pulau terbesar di Indonesia sekaligus pulau terbesar ketiga di dunia yang wilayahnya terbagi antara Indonesia, Malaysia, dan Brunei adalah?', ['kalimantan', 'borneo'], 'Dikenal dengan hutan hujan tropisnya'],
  ['Pulau terbesar kedua di dunia yang bagian baratnya merupakan wilayah Indonesia dan bagian timurnya Papua Nugini adalah Pulau?', ['papua', 'new guinea'], 'Memiliki keanekaragaman hayati yang sangat tinggi'],
  ['Pulau di Indonesia yang memiliki bentuk unik menyerupai huruf K dan terkenal dengan Taman Nasional Bunaken serta Wakatobi adalah?', ['sulawesi'], 'Terletak di antara Kalimantan dan Maluku'],
  ['Kepulauan di Indonesia bagian timur yang sejak zaman penjelajahan Eropa dijuluki sebagai Kepulauan Rempah-Rempah (Spice Islands) adalah?', ['maluku', 'kepulauan maluku'], 'Penghasil pala dan cengkih'],
  ['Fenomena pasang surut atau gelombang laut raksasa yang terjadi akibat gempa bumi bawah laut atau letusan gunung api bawah laut disebut?', ['tsunami'], 'Berasal dari bahasa Jepang yang berarti gelombang pelabuhan'],
  ['Alat untuk mengukur suhu udara atau suhu tubuh manusia disebut?', ['termometer'], 'Menggunakan skala Celsius, Fahrenheit, atau Kelvin'],
  ['Alat untuk mengukur tekanan udara atmosfer dalam bidang meteorologi disebut?', ['barometer'], 'Penurunan tekanan drastis menandakan potensi badai'],
  ['Alat untuk mengukur kecepatan angin dalam stasiun cuaca disebut?', ['anemometer'], 'Memiliki mangkuk berputar tertiup angin'],
  ['Alat navigasi yang menggunakan jarum bermagnet untuk menunjukkan arah mata angin utara dan selatan Bumi adalah?', ['kompas'], 'Pertama kali dikembangkan di Tiongkok kuno'],
  ['Gaya gesek yang menahan laju benda saat bergerak di udara disebut hambatan?', ['udara', 'aerodinamika', 'drag'], 'Diperhitungkan dalam desain pesawat dan mobil balap'],
  ['Perubahan wujud benda padat langsung menjadi gas tanpa melewati fase cair terlebih dahulu (seperti kapur barus) disebut?', ['menyublim', 'sublimasi'], 'Kebalikannya disebut mengkristal/deposisi'],
  ['Perubahan wujud benda gas menjadi cair (seperti terbentuknya titik-titik embun pagi hari) disebut?', ['mengembun', 'kondensasi'], 'Terjadi saat uap air mendingin'],
  ['Perubahan wujud benda cair menjadi gas (seperti air yang dipanaskan hingga mendidih) disebut?', ['menguap', 'evaporasi'], 'Bagian penting dari siklus hidrologi'],
  ['Proses perpindahan panas tanpa memerlukan zat perantara (seperti panas Matahari sampai ke Bumi melewati ruang hampa) disebut?', ['radiasi'], 'Berbeda dengan konduksi dan konveksi'],
  ['Proses perpindahan panas melalui zat padat tanpa disertai perpindahan partikel zatnya (seperti ujung sendok logam yang ikut panas) disebut?', ['konduksi'], 'Terjadi pada bahan konduktor seperti logam'],
  ['Proses perpindahan panas yang disertai aliran partikel zat perantaranya pada zat cair atau gas (seperti air mendidih) disebut?', ['konveksi'], 'Membentuk arus konveksi naik dan turun'],
  ['Hewan amfibi yang mengalami metamorfosis sempurna dari telur, berudu (kecebong), hingga dewasa adalah?', ['katak', 'kodok'], 'Dapat hidup di air maupun di darat'],
  ['Serangga yang mengalami metamorfosis sempurna melalui tahap telur, ulat (larva), kepompong (pupa), hingga bersayap indah adalah?', ['kupu-kupu'], 'Membantu proses penyerbukan bunga'],
];

for (const [q, answers, hint] of EXTRA_ASTRONOMI_SOAL) {
  KUIS_SIGMA_BANK.push({ cat: 'astronomi', q, answers, hint });
}
for (const [q, answers, hint] of EXTRA_TKJ_SOAL) {
  KUIS_SIGMA_BANK.push({ cat: 'tkj', q, answers, hint });
}
for (const [q, answers, hint] of EXTRA_CODING_SOAL) {
  KUIS_SIGMA_BANK.push({ cat: 'coding', q, answers, hint });
}
for (const [q, answers, hint] of EXTRA_UMUM_SOAL) {
  KUIS_SIGMA_BANK.push({ cat: 'umum', q, answers, hint });
}

// 200 soal matematika khusus perkalian
const PERKALIAN_SOAL = [];
for (let a = 1; a <= 20; a += 1) {
  for (let b = 1; b <= 10; b += 1) {
    PERKALIAN_SOAL.push({
      cat: 'matematika',
      q: `Berapakah hasil dari ${a} × ${b}?`,
      answers: [String(a * b)],
      hint: `Kalikan ${a} dengan ${b}.`,
    });
  }
}

// 100 kosakata x 2 arah = 200 soal Bahasa Inggris
const KOSAKATA_BAHASA_INGGRIS = [
  ['apple', 'apel'], ['book', 'buku'], ['chair', 'kursi'], ['table', 'meja'],
  ['house', 'rumah'], ['school', 'sekolah'], ['teacher', 'guru'], ['student', 'siswa'],
  ['friend', 'teman'], ['family', 'keluarga'], ['mother', 'ibu'], ['father', 'ayah'],
  ['brother', 'saudara laki-laki'], ['sister', 'saudara perempuan'], ['water', 'air'],
  ['food', 'makanan'], ['rice', 'nasi'], ['bread', 'roti'], ['milk', 'susu'], ['coffee', 'kopi'],
  ['morning', 'pagi'], ['afternoon', 'siang'], ['evening', 'sore'], ['night', 'malam'],
  ['today', 'hari ini'], ['tomorrow', 'besok'], ['yesterday', 'kemarin'], ['week', 'minggu'],
  ['month', 'bulan'], ['year', 'tahun'], ['sun', 'matahari'], ['moon', 'bulan'], ['star', 'bintang'],
  ['sky', 'langit'], ['rain', 'hujan'], ['wind', 'angin'], ['hot', 'panas'], ['cold', 'dingin'],
  ['happy', 'senang'], ['sad', 'sedih'], ['big', 'besar'], ['small', 'kecil'], ['fast', 'cepat'],
  ['slow', 'lambat'], ['good', 'baik'], ['bad', 'buruk'], ['new', 'baru'], ['old', 'lama'],
  ['beautiful', 'indah'], ['strong', 'kuat'], ['run', 'berlari'], ['walk', 'berjalan'],
  ['read', 'membaca'], ['write', 'menulis'], ['speak', 'berbicara'], ['listen', 'mendengarkan'],
  ['sleep', 'tidur'], ['eat', 'makan'], ['drink', 'minum'], ['study', 'belajar'],
  ['work', 'bekerja'], ['play', 'bermain'], ['help', 'membantu'], ['open', 'membuka'],
  ['close', 'menutup'], ['buy', 'membeli'], ['sell', 'menjual'], ['give', 'memberi'],
  ['take', 'mengambil'], ['see', 'melihat'], ['hear', 'mendengar'], ['think', 'berpikir'],
  ['know', 'tahu'], ['love', 'cinta'], ['like', 'suka'], ['hope', 'harapan'],
  ['dream', 'mimpi'], ['time', 'waktu'], ['money', 'uang'], ['city', 'kota'],
  ['village', 'desa'], ['country', 'negara'], ['world', 'dunia'], ['road', 'jalan'],
  ['car', 'mobil'], ['bicycle', 'sepeda'], ['train', 'kereta'], ['airplane', 'pesawat'],
  ['sea', 'laut'], ['mountain', 'gunung'], ['river', 'sungai'], ['forest', 'hutan'],
  ['flower', 'bunga'], ['tree', 'pohon'], ['bird', 'burung'], ['fish', 'ikan'],
  ['cat', 'kucing'], ['dog', 'anjing'], ['door', 'pintu'], ['window', 'jendela'],
];

for (const item of PERKALIAN_SOAL) {
  KUIS_SIGMA_BANK.push(item);
}

for (const [en, idWord] of KOSAKATA_BAHASA_INGGRIS) {
  KUIS_SIGMA_BANK.push({
    cat: 'inggris',
    q: `Apa arti kata bahasa Inggris "${en}" dalam bahasa Indonesia?`,
    answers: [idWord],
    hint: `Terjemahan bahasa Indonesia dari "${en}" berawalan huruf "${idWord[0].toUpperCase()}".`,
  });
  KUIS_SIGMA_BANK.push({
    cat: 'inggris',
    q: `Apa bahasa Inggris dari kata "${idWord}"?`,
    answers: [en],
    hint: `Kosakata bahasa Inggris dari "${idWord}" berawalan huruf "${en[0].toUpperCase()}".`,
  });
}

function ambilSoalBenderaBerikutnya() {
  if (!benderaQueue.length) {
    benderaQueue = acakArray(BENDERA_BANK);
    if (benderaQueue.length > 1 && benderaQueue[0].flag === lastBenderaFlag) {
      benderaQueue.push(benderaQueue.shift());
    }
  }
  const item = benderaQueue.shift();
  lastBenderaFlag = item.flag;
  return item;
}

function bangunAntreanKuisSigmaSilang() {
  const byCat = new Map();
  for (const item of KUIS_SIGMA_BANK) {
    const key = item.cat || 'umum';
    if (!byCat.has(key)) byCat.set(key, []);
    byCat.get(key).push(item);
  }
  for (const [k, list] of byCat.entries()) {
    byCat.set(k, acakArray(list));
  }

  const hasil = [];
  let prevCat = '';
  while (hasil.length < KUIS_SIGMA_BANK.length) {
    const kandidatKat = [...byCat.keys()].filter(k => byCat.get(k).length > 0 && k !== prevCat);
    const poolKat = kandidatKat.length
      ? kandidatKat
      : [...byCat.keys()].filter(k => byCat.get(k).length > 0);
    if (!poolKat.length) break;

    const pilihKat = poolKat[Math.floor(Math.random() * poolKat.length)];
    hasil.push(byCat.get(pilihKat).shift());
    prevCat = pilihKat;
  }
  return hasil;
}

function ambilSoalKuisSigmaBerikutnya() {
  if (!kuisSigmaQueue.length) {
    kuisSigmaQueue = bangunAntreanKuisSigmaSilang();
    if (kuisSigmaQueue.length > 1 && kuisSigmaQueue[0].q === lastKuisSigmaQuestion) {
      kuisSigmaQueue.push(kuisSigmaQueue.shift());
    }
  }
  const item = kuisSigmaQueue.shift();
  lastKuisSigmaQuestion = item.q;
  return item;
}

function buatClueKata(kata) {
  return kata
    .split('')
    .map((ch, idx) => {
      if (ch === ' ') return '  ';
      if (idx === 0 || idx === kata.length - 1) return ch.toUpperCase();
      return '_';
    })
    .join(' ');
}

function normalisasiJawabanKuis(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function tambahXpLangsung(jid, userJid, userName, jumlahXp) {
  if (!levelDb[jid]) levelDb[jid] = {};
  const u = levelDb[jid][userJid] || { xp: 0, level: 1, totalXp: 0, msgs: 0, name: '' };
  if (userName) u.name = userName;
  u.xp += jumlahXp;
  u.totalXp += jumlahXp;

  let naik = false;
  while (u.xp >= xpUntukLevel(u.level)) {
    u.xp -= xpUntukLevel(u.level);
    u.level += 1;
    naik = true;
  }
  levelDb[jid][userJid] = u;
  simpanLevelDb();
  return { u, naik };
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
- \`.mp4\` / \`.tomp4\` — Ubah stiker video (dengan/tanpa suara) menjadi MP4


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
- \`.streak\` — Cek daily streak aktif & rekor streak harianmu
- \`.topstreak\` / \`.streaklb\` — Lihat Top 10 streak terpanjang di chat ini
- \`.tebakbendera\` / \`.tb\` — Kuis tebak bendera negara berhadiah XP
- \`.kuis\` / \`.trivia\` — Kuis Sigma berhadiah XP

*Convert:*
- \`.topdf\` / \`.conv pdf\` — Ubah dokumen ke PDF
- \`.pdf2jpg\` — Ubah halaman PDF menjadi gambar JPG
- \`.toword\` / \`.conv docx\` — Ubah PDF/ZIP ke Word (.docx)
- \`.toexcel\` / \`.conv xlsx\` — Ubah PDF/ZIP ke Excel (.xlsx)
- \`.zippdf\` / \`.conv zip\` — Kompres PDF ke ZIP atau ekstrak ZIP ke PDF`;

async function callPython(endpoint, payload) {
  const bodyStr = JSON.stringify(payload);
  const maxBodyBytes = 25 * 1024 * 1024; // Batas aman ~25MB payload JSON
  if (Buffer.byteLength(bodyStr, 'utf8') > maxBodyBytes) {
    throw new Error('Ukuran file terlalu besar untuk diproses Python API (maksimal ~18 MB).');
  }

  const maxAttempts = 2;
  let lastErr = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(`${PY_API}${endpoint}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Connection: 'close',
        },
        body: bodyStr,
        signal: AbortSignal.timeout(120000),
      });

      const rawText = await res.text();
      let data = {};
      try {
        data = rawText ? JSON.parse(rawText) : {};
      } catch {
        throw new Error(`Respon Rust API tidak valid (${res.status}): ${rawText.slice(0, 120)}`);
      }

      if (!res.ok) {
        throw new Error(data.detail || `Python API error (${res.status})`);
      }
      return data;
    } catch (err) {
      lastErr = err;
      const causeCode = err?.cause?.code || '';
      const causeMsg = String(err?.cause?.message || err?.message || '').toLowerCase();
      const isSocketClosed =
        causeCode === 'UND_ERR_SOCKET' ||
        causeCode === 'ECONNRESET' ||
        causeMsg.includes('other side closed');

      if (isSocketClosed && attempt < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, 600));
        continue;
      }

      if (causeCode === 'ECONNREFUSED') {
        throw new Error('Python API (port 5000) tidak aktif / offline. Pastikan service Python berjalan.');
      }
      if (isSocketClosed) {
        throw new Error(
          'Koneksi ke Python API terputus saat mengirim/memproses media (kemungkinan file terlalu besar atau worker Python restart).'
        );
      }
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw new Error('Waktu tunggu Python API habis (timeout > 2 menit).');
      }
      throw err;
    }
  }

  throw lastErr || new Error('Gagal menghubungi Python API.');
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

const MIN_GROUP_MEMBERS = 10;

function bersihNomor(raw) {
    return String(raw || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

function adalahBotSendiri(sock, candidateIds = []) {
    const botNums = [sock?.user?.id, sock?.user?.lid]
        .map(bersihNomor)
        .filter(Boolean);
    return candidateIds.map(bersihNomor).some(num => num && botNums.includes(num));
}

function adalahOwnerBot(sock, candidateIds = [], meta = null) {
    const ownerNums = [
        "6289505546974",
        process.env.OWNER_ID || '',
        '95791309975570',
        sock?.user?.id,
        sock?.user?.lid,
    ]
        .map(bersihNomor)
        .filter(Boolean);

    const expanded = new Set(candidateIds.map(bersihNomor).filter(Boolean));
    if (meta?.participants?.length) {
        for (const p of meta.participants) {
            const pNums = [p.id, p.lid, p.phoneNumber].map(bersihNomor).filter(Boolean);
            if (pNums.some(n => expanded.has(n))) {
                pNums.forEach(n => expanded.add(n));
            }
        }
    }

    return [...expanded].some(num => ownerNums.includes(num));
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

  const audioSticker = m.audioStickerMessage?.message?.stickerMessage;
  if (audioSticker) {
    return {
      type: 'stickerMessage',
      content: audioSticker,
      message: m.audioStickerMessage.message,
      isSoundSticker: true,
    };
  }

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
        isSoundSticker: key === 'stickerMessage' && Boolean(m[key]?.audioMessage),
      };
    }
  }

  return null;
}

function sessionKey(msg) {
  const sender = msg.key.participant || msg.key.remoteJid;
  return `${msg.key.remoteJid}:${sender}`;
}

function mimeExt(mimetype = '') {
  const base = mimetype.split(';')[0].trim().toLowerCase();
  const map = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
    'audio/ogg': '.ogg',
    'audio/mpeg': '.mp3',
    'audio/mp4': '.m4a',
    'audio/aac': '.aac',
  };
  return map[base] || '';
}

async function safeRemove(...paths) {
  for (const p of paths) {
    if (p) await fs.rm(p, { force: true }).catch(() => {});
  }
}

async function downloadToBuffer(sock, key, media) {
  return downloadMediaMessage(
    { key, message: media.message },
    'buffer',
    {},
    {
      logger,
      reuploadRequest: sock.updateMediaMessage,
    }
  );
}

async function downloadToFile(sock, msg, media, fallbackExt) {
  const ext = mimeExt(media.content.mimetype) || fallbackExt;
  const outPath = path.join(TEMP_DIR, `${crypto.randomUUID()}${ext}`);
  const buffer = await downloadToBuffer(sock, msg.key, media);
  await fs.writeFile(outPath, buffer);
  return outPath;
}

async function probe(filePath) {
  const { stdout } = await execFile('ffprobe', [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    filePath,
  ]);
  return JSON.parse(stdout);
}

async function validateDuration(filePath, label) {
  const info = await probe(filePath);
  const duration = Number(info.format?.duration || 0);
  if (duration > MAX_SECONDS) {
    throw new Error(`${label} terlalu panjang (${Math.ceil(duration)} detik). Maksimal ${MAX_SECONDS} detik.`);
  }
  return info;
}

async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function konversiStikerKeMp4(media, fullMsg = null) {
  const workDir = path.join(TEMP_DIR, `stiker-mp4-${crypto.randomUUID()}`);
  await fs.mkdir(workDir, { recursive: true });

  const webpPath = path.join(workDir, 'sticker.webp');
  const audioPath = path.join(workDir, 'audio.ogg');
  const concatPath = path.join(workDir, 'frames.txt');
  const metaJsonPath = path.join(workDir, 'meta.json');
  const outMp4Path = path.join(workDir, 'output.mp4');

  try {
    // ---- 1. UNDUH STICKER + AUDIO (multi-strategi) ----
    let stickerBuf = null;

    // Strategi A: helper resmi library (paling andal untuk field 134)
    if (fullMsg) {
      try {
        const info = extractSoundStickerInfo(fullMsg);
        if (info?.hasAudio) {
          const res = await downloadSoundSticker(fullMsg, { downloadOptions: {} });
          if (res?.stickerBuffer?.length) stickerBuf = res.stickerBuffer;
          if (res?.audioBuffer?.length > 100) await fs.writeFile(audioPath, res.audioBuffer);
        }
      } catch (e) {
        logger.warn({ e }, 'downloadSoundSticker gagal, fallback ke manual');
      }
    }

    // Strategi B: download manual
    if (!stickerBuf) {
      const stream = await downloadContentFromMessage(media.content, 'sticker');
      stickerBuf = await streamToBuffer(stream);
    }
    if (!stickerBuf?.length) throw new Error('File stiker kosong atau gagal diunduh.');
    await fs.writeFile(webpPath, stickerBuf);

    // ---- 2. CARI AUDIO DI SEMUA KEMUNGKINAN LOKASI ----
    const audioContent =
      media.content?.audioMessage ||
      media.message?.stickerMessage?.audioMessage ||
      media.message?.audioMessage ||
      media.message?.audioStickerMessage?.message?.stickerMessage?.audioMessage ||
      null;

    let hasAudio = fsSync.existsSync(audioPath) && fsSync.statSync(audioPath).size > 100;
    let audioDuration = 0;

    if (!hasAudio && audioContent) {
      const audioStream = await downloadContentFromMessage(audioContent, 'audio');
      const audioBuf = await streamToBuffer(audioStream);
      if (audioBuf.length > 100) {
        await fs.writeFile(audioPath, audioBuf);
        hasAudio = true;
      }
    }

    if (hasAudio) {
      const audioProbe = await probe(audioPath).catch(() => null);
      audioDuration = Number(audioProbe?.format?.duration || 0);
    }

    if (media.isSoundSticker && !hasAudio) {
      throw new Error('Stiker ini stiker bersuara, tapi audio-nya gagal diunduh (field 134 terbuang?). Restart bot setelah patch ini dipasang.');
    }

    // ---- 3. EKSTRAK FRAME WEBP (python, sama seperti sebelumnya) ----
    const pyBin = fsSync.existsSync('/root/sigma-bot/venv/bin/python3')
      ? '/root/sigma-bot/venv/bin/python3'
      : 'python3';

    const pyExtractScript = `
import json, os, sys
from PIL import Image, ImageSequence

webp_file, out_dir, concat_file, meta_file = sys.argv[1:5]
im = Image.open(webp_file)
is_anim = bool(getattr(im, "is_animated", False))
n_frames = int(getattr(im, "n_frames", 1))

frames_info = []
total_dur = 0.0

for idx, frame in enumerate(ImageSequence.Iterator(im)):
    rgba = frame.convert("RGBA")
    w, h = rgba.size
    ew = max(2, w - (w % 2))
    eh = max(2, h - (h % 2))
    if (ew, eh) != (w, h):
        rgba = rgba.resize((ew, eh), Image.Resampling.LANCZOS)

    bg = Image.new("RGBA", (ew, eh), (0, 0, 0, 255))
    composed = Image.alpha_composite(bg, rgba).convert("RGB")

    frame_name = f"frame_{idx:05d}.png"
    composed.save(os.path.join(out_dir, frame_name), "PNG")

    dur_ms = frame.info.get("duration", 40)
    if not dur_ms or dur_ms <= 0:
        dur_ms = 40
    dur_sec = max(0.02, float(dur_ms) / 1000.0)
    frames_info.append((frame_name, dur_sec))
    total_dur += dur_sec

with open(concat_file, "w", encoding="utf-8") as f:
    for fname, dsec in frames_info:
        f.write(f"file '{fname}'\\n")
        f.write(f"duration {dsec:.6f}\\n")
    if frames_info:
        f.write(f"file '{frames_info[-1][0]}'\\n")

with open(meta_file, "w", encoding="utf-8") as f:
    json.dump({"is_animated": is_anim, "n_frames": n_frames, "duration": total_dur}, f)
`;

    await execFile(pyBin, ['-c', pyExtractScript, webpPath, workDir, concatPath, metaJsonPath]);
    const meta = JSON.parse(await fs.readFile(metaJsonPath, 'utf-8'));

    if (!meta.is_animated && meta.n_frames <= 1 && !hasAudio) {
      throw new Error('Stiker ini stiker gambar diam tanpa suara. Gunakan `.jpg`.');
    }

    // ---- 4. FFMPEG ----
    const videoDuration = Math.max(0.1, Number(meta.duration || 0.1));
    const finalDuration = hasAudio && audioDuration > 0
      ? Math.max(videoDuration, audioDuration)
      : videoDuration;

    const baseArgs = [
      '-y',
      '-stream_loop', '-1',
      '-f', 'concat', '-safe', '0', '-i', concatPath,
    ];

    const ffmpegArgs = hasAudio
      ? [
          ...baseArgs,
          '-i', audioPath,
          '-map', '0:v:0', '-map', '1:a:0',
          '-c:v', 'libx264', '-preset', 'fast', '-crf', '23',
          '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-b:a', '128k',
          '-t', finalDuration.toFixed(3),
          '-movflags', '+faststart',
          outMp4Path,
        ]
      : [
          ...baseArgs,
          '-an',
          '-c:v', 'libx264', '-preset', 'fast', '-crf', '23',
          '-pix_fmt', 'yuv420p',
          '-t', videoDuration.toFixed(3),
          '-movflags', '+faststart',
          outMp4Path,
        ];

    await execFile('ffmpeg', ffmpegArgs);

    // ---- 5. VERIFIKASI: pastikan stream audio benar-benar ada di MP4 ----
    if (hasAudio) {
      const outProbe = await probe(outMp4Path).catch(() => null);
      const outHasAudio = (outProbe?.streams || []).some(s => s.codec_type === 'audio');
      if (!outHasAudio) {
        throw new Error('Audio gagal dimasukkan ke MP4. Coba kirim ulang stikernya.');
      }
    }

    const mp4Buf = await fs.readFile(outMp4Path);
    return { buffer: mp4Buf, hasAudio };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function sendFromVideo(sock, msg, videoMedia) {
    const videoPath = await downloadToFile(sock, msg, videoMedia, '.mp4');
    const extractedAudioPath = path.join(TEMP_DIR, `${crypto.randomUUID()}.ogg`);

    try {
        const info = await validateDuration(videoPath, 'Video');
        const hasAudio = info.streams?.some(s => s.codec_type === 'audio');
        if (!hasAudio) {
            throw new Error('Video tidak memiliki track audio.');
        }

        await execFile('ffmpeg', [
            '-y',
            '-i', videoPath,
            '-vn',
            '-acodec', 'libopus',
            '-ar', '48000',
            '-ac', '1',
            '-b:a', '48k', 
            extractedAudioPath,
        ]);

        await sendSoundSticker(sock, msg.key.remoteJid, {
    filePath: videoPath,
    audioPath: extractedAudioPath,
    maxDurationSec: MAX_SECONDS,
    fit: 'cover',
    packName: PACK,
    publisher: AUTHOR,
    emojis: ['🔊'],
});

    } finally {
        await safeRemove(videoPath, extractedAudioPath);
    }
}

async function sendFromImageAndAudio(sock, msg, imageMedia, audioMedia) {
    const imagePath = typeof imageMedia === 'string'
        ? imageMedia
        : await downloadToFile(sock, msg, imageMedia, '.jpg');
    const rawAudioPath = typeof audioMedia === 'string'
        ? audioMedia
        : await downloadToFile(sock, msg, audioMedia, '.bin');
    const audioPath = path.join(TEMP_DIR, `${crypto.randomUUID()}.ogg`);

    try {
        await validateDuration(rawAudioPath, 'Audio');
        await execFile('ffmpeg', [
            '-y',
            '-i', rawAudioPath,
            '-vn',
            '-acodec', 'libopus',
            '-ar', '48000',
            '-ac', '1',
            '-b:a', '48k',
            audioPath,
        ]);

        await sendSoundSticker(sock, msg.key.remoteJid, {
            filePath: imagePath,
            audioPath,
            maxDurationSec: MAX_SECONDS,
            fit: 'cover',
            packName: PACK,
            publisher: AUTHOR,
            emojis: ['🔊'],
        });
    } finally {
        await safeRemove(imagePath, rawAudioPath, audioPath);
    }
}


const SOUND_CACHE_FILE = '/root/sigma-node/sound_sticker_cache.json';
const soundStickerCache = new Map();

function loadSoundStickerCache() {
  try {
    if (!fsSync.existsSync(SOUND_CACHE_FILE)) return;
    const raw = fsSync.readFileSync(SOUND_CACHE_FILE, 'utf8');
    const entries = JSON.parse(raw, (k, v) => {
      if (v && typeof v === 'object' && v.__b64) return Buffer.from(v.__b64, 'base64');
      if (v && typeof v === 'object' && v.type === 'Buffer' && Array.isArray(v.data)) return Buffer.from(v.data);
      return v;
    });
    for (const [k, v] of entries) soundStickerCache.set(k, v);
  } catch {}
}

function clonePlainValue(v) {
  if (v == null) return v;
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.from(v);
  if (typeof v === 'object') {
    if (typeof v.toNumber === 'function') return v.toNumber();
    if (Array.isArray(v)) return v.map(clonePlainValue);
    const out = {};
    for (const k of Object.keys(v)) out[k] = clonePlainValue(v[k]);
    return out;
  }
  return v;
}

function saveSoundStickerCache() {
  try {
    const entries = Array.from(soundStickerCache.entries()).slice(-300);
    const json = JSON.stringify(entries, function (k, v) {
      const raw = this?.[k];
      if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
        return { __b64: Buffer.from(raw).toString('base64') };
      }
      return v;
    });
    fsSync.writeFileSync(SOUND_CACHE_FILE, json);
  } catch (e) { logger.error({ err: String(e) }, 'saveSoundStickerCache ERR'); }
}

function cacheSoundSticker(msgObj) {
  try {
    if (!msgObj?.message) return;
    const info = extractSoundStickerInfo(msgObj);
    if (!info?.hasAudio || !info.stickerMessage) return;

    const plainSticker = clonePlainValue(info.stickerMessage);
    if (info.audioMessage) {
      plainSticker.audioMessage = clonePlainValue(info.audioMessage);
    }

    const entry = {
      key: clonePlainValue(msgObj.key),
      message: { stickerMessage: plainSticker },
    };

    let updated = false;
    if (msgObj.key?.id) {
      soundStickerCache.set('id:' + msgObj.key.id, entry);
      updated = true;
    }
    if (info.stickerMessage?.fileSha256) {
      const sha = Buffer.from(info.stickerMessage.fileSha256).toString('base64');
      soundStickerCache.set('sha:' + sha, entry);
      updated = true;
    }
    if (updated) saveSoundStickerCache();
  } catch (e) { logger.error({ err: String(e) }, 'cacheSoundSticker ERR'); }
}

function resolveCachedSoundSticker(targetMsg, targetMedia) {
  try {
    if (extractSoundStickerInfo(targetMsg)?.hasAudio) return targetMsg;
    if (targetMsg?.key?.id) {
      const byId = soundStickerCache.get('id:' + targetMsg.key.id);
      if (byId) return byId;
    }
    const shaRaw = targetMedia?.content?.fileSha256 || targetMsg?.message?.stickerMessage?.fileSha256;
    if (shaRaw) {
      const sha = Buffer.from(shaRaw).toString('base64');
      const bySha = soundStickerCache.get('sha:' + sha);
      if (bySha) return bySha;
    }
  } catch {}
  return null;
}

loadSoundStickerCache();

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

    if (text && !msg.key.fromMe) {
      simpanRiwayatChat(jid, msg, text);
    }

    if (text.startsWith('.') || text.startsWith('!')) {
      tambahPerintahUser(msg);
    }

    await prosesStreakHarian(sock, msg, jid);
    await prosesXpChat(sock, msg, jid);

    const sesiKuis = activeQuizzes.get(jid);
    if (sesiKuis && !msg.key.fromMe) {
      const senderRaw = msg.key.participantAlt || msg.key.participant || msg.key.remoteJid;
      const pemenangJid = normalisasiUser(senderRaw);
      const pemenangNum = pemenangJid.split('@')[0];

      if (cmd === '.clue' || cmd === '.bantuan') {
        await sock.sendMessage(
          jid,
          {
            text: `💡 *CLUE ${sesiKuis.title.toUpperCase()}*\nPola: \`${buatClueKata(sesiKuis.displayAnswer)}\`\nPetunjuk: ${sesiKuis.hint}`,
          },
          { quoted: msg }
        );
        return;
      }

      if (cmd === '.nyerah' || cmd === '.skip') {
        clearTimeout(sesiKuis.timeoutId);
        activeQuizzes.delete(jid);
        await sock.sendMessage(
          jid,
          {
            text: `🏳️ *${sesiKuis.title.toUpperCase()} DIHENTIKAN*\nJawaban yang benar adalah: *${sesiKuis.displayAnswer.toUpperCase()}*`,
          },
          { quoted: msg }
        );
        return;
      }

      if (text && !text.startsWith('.') && !text.startsWith('!')) {
        const tebakan = normalisasiJawabanKuis(text);
        if (sesiKuis.answers.includes(tebakan)) {
          clearTimeout(sesiKuis.timeoutId);
          activeQuizzes.delete(jid);

          const { u, naik } = tambahXpLangsung(jid, pemenangJid, msg.pushName, sesiKuis.rewardXp);
          let teksMenang =
            `🎉 *JAWABAN BENAR!*\n` +
            `Selamat @${pemenangNum}!\n` +
            `Jawaban: *${sesiKuis.displayAnswer.toUpperCase()}*\n` +
            `Hadiah: *+${sesiKuis.rewardXp} XP* (Total: ${u.totalXp} XP)`;

          if (naik) {
            teksMenang += `\n⬆️ *LEVEL UP!* Kamu naik ke *Level ${u.level}*!`;
          }

          await sock.sendMessage(
            jid,
            { text: teksMenang, mentions: [pemenangJid] },
            { quoted: msg }
          );
          return;
        }
      }
    }

    if (cmd === '.menu' || cmd === '!menu') {
      const txt = bangunMenuText(msg, jid);
      const img = typeof ambilGambarMenu === 'function' ? ambilGambarMenu() : null;
      if (img) {
        await sock.sendMessage(jid, { image: img, caption: txt }, { quoted: msg }).catch(() => sock.sendMessage(jid, { text: txt }, { quoted: msg }));
      } else {
        await sock.sendMessage(jid, { text: txt }, { quoted: msg });
      }
      return;
    }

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
            "6289505546974",
      process.env.OWNER_ID || '',
      '95791309975570',
      process.env.PROTECTED_ID || '',
      '25379683172386',
      ...myIds,
      sock?.user?.id,
      sock?.user?.lid,
    ]
      .filter(Boolean)
      .map(s => String(s).split('@')[0].split(':')[0].replace(/[^0-9]/g, ''))
      .filter(Boolean);

    const senderIds = [
      msg?.key?.participant,
      msg?.key?.participantAlt,
      msg?.key?.remoteJid,
      msg?.key?.remoteJidAlt,
    ]
      .filter(Boolean)
      .map(s => String(s).split('@')[0].split(':')[0].replace(/[^0-9]/g, ''))
      .filter(Boolean);

    const isBannedSender = senderIds.some(id => bannedSet.has(id)) && !senderIds.some(id => protectedIds.includes(id));
    if (isBannedSender) {
      return;
    }

    async function kumpulkanTargetIds(sock, jid, msg, quoted, text) {
      const ids = new Set();
      const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
      for (const m of mentioned) {
        const clean = String(m).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
        if (clean) ids.add(clean);
      }
      if (quoted?.key) {
        for (const raw of [quoted.key.participant, quoted.key.participantAlt, quoted.key.remoteJid]) {
          if (!raw) continue;
          const clean = String(raw).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
          if (clean) ids.add(clean);
        }
      }
      const argMatch = text.replace(/^[.!\/]?un?ban(?:_user)?\s*/i, '').match(/([0-9]{7,16})/);
      if (argMatch?.[1]) ids.add(argMatch[1]);

      if (jid.endsWith('@g.us') && ids.size > 0) {
        try {
          const meta = await sock.groupMetadata(jid);
          for (const part of meta?.participants || []) {
            const pIds = [part.id, part.lid, part.phoneNumber]
              .filter(Boolean)
              .map(x => String(x).split('@')[0].split(':')[0].replace(/[^0-9]/g, ''));
            if (pIds.some(x => ids.has(x))) {
              for (const x of pIds) if (x) ids.add(x);
            }
          }
        } catch {}
      }
      return [...ids];
    }

    if (cmd === '.ban' || cmd.startsWith('.ban ') || cmd === '!ban' || cmd.startsWith('!ban ')) {
      if (!isOwner && !senderIds.some(id => protectedIds.includes(id))) {
        await sock.sendMessage(jid, { text: 'Perintah ini khusus owner bot.' }, { quoted: msg });
        return;
      }
      const targetIds = await kumpulkanTargetIds(sock, jid, msg, quoted, text);
      const filteredIds = targetIds.filter(id => !protectedIds.includes(id));
      if (!filteredIds.length) {
        await sock.sendMessage(
          jid,
          { text: 'Tag target, reply pesannya, atau sertakan nomor.\nContoh: `.ban @user` atau reply chat lalu ketik `.ban`' },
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

    if (cmd === '.unban' || cmd.startsWith('.unban ') || cmd === '!unban' || cmd.startsWith('!unban ')) {
      if (!isOwner && !senderIds.some(id => protectedIds.includes(id))) {
        await sock.sendMessage(jid, { text: 'Perintah ini khusus owner bot.' }, { quoted: msg });
        return;
      }
      const targetIds = await kumpulkanTargetIds(sock, jid, msg, quoted, text);
      if (!targetIds.length) {
        await sock.sendMessage(
          jid,
          { text: 'Tag target, reply pesannya, atau sertakan nomor.\nContoh: `.unban @user`' },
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

    if (cmd === '.banlist') {
      if (!isOwner && !senderIds.some(id => protectedIds.includes(id))) return;
      const list = [...bannedSet];
      await sock.sendMessage(
        jid,
        {
          text: list.length
            ? `*DAFTAR USER DI-BAN*\n${list.map((n, i) => `${i + 1}. ${n}`).join('\n')}`
            : 'Belum ada user yang di-ban.',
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
      const groupData = levelDb[jid];

      const isReset = cmd === '.resetxp' || cmd.startsWith('.resetxp ');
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
      } else if (numMatch?.[1]) {
        targetJid = `${numMatch?.[1]}@s.whatsapp.net`;
      } else {
        targetJid = normalisasiUser(msg.key.participantAlt || msg.key.participant || msg.key.remoteJid);
      }
      if (!targetJid) {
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
      const levelArg = numsInArgs?.[0] ? Math.max(1, Number(numsInArgs?.[0])) : null;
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

      const xpArg = numsInArgs?.[1] !== undefined
        ? Math.max(0, Math.min(Number(numsInArgs?.[1]), xpUntukLevel(levelArg) - 1))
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

    if (cmd === '.streak' || cmd.startsWith('.streak ')) {
      const targetRaw =
        quoted?.key?.participantAlt ||
        quoted?.key?.participant ||
        msg.message?.extendedTextMessage?.contextInfo?.mentionedJid?.[0] ||
        msg.key.participantAlt ||
        msg.key.participant ||
        msg.key.remoteJid;
      const targetJid = normalisasiUser(targetRaw);
      const groupStreaks = streakDb[jid] || {};
      const hariIni = dapatkanTanggalWIB(0);
      const kemarin = dapatkanTanggalWIB(-1);

      const rawData = groupStreaks[targetJid] || { current: 0, best: 0, lastDate: '', name: '' };
      const masihAktif = rawData.lastDate === hariIni || rawData.lastDate === kemarin;
      const currentStreak = masihAktif ? rawData.current : 0;
      const bestStreak = Math.max(rawData.best || 0, currentStreak);
      const sudahHariIni = rawData.lastDate === hariIni;
      const num = targetJid.split('@')[0];

      const statusHariIni = sudahHariIni
        ? '✅ Sudah tercatat hari ini'
        : currentStreak > 0
          ? '⏳ Belum tercatat hari ini (chat sebelum ganti hari!)'
          : '💤 Belum tercatat hari ini';

      const teksStreak = [
        '┌─[ 🔥 SIGMA DAILY STREAK ]',
        `│ Pengguna : @${num}`,
        `│ Streak Aktif : 🔥 *${currentStreak} Hari*`,
        `│ Rekor Terbaik : 🏆 *${bestStreak} Hari*`,
        `│ Status : ${statusHariIni}`,
        '└─────────',
        '',
        'Chat minimal 1x per hari untuk jaga streak & bonus XP.',
      ].join('\n');

      await sock.sendMessage(
        jid,
        { text: teksStreak, mentions: [targetJid] },
        { quoted: msg }
      );
      return;
    }

    if (cmd === '.topstreak' || cmd === '.streaklb') {
      const groupStreaks = streakDb[jid] || {};
      const hariIni = dapatkanTanggalWIB(0);
      const kemarin = dapatkanTanggalWIB(-1);

      const sorted = Object.entries(groupStreaks)
        .map(([uJid, s]) => {
          const aktif = s.lastDate === hariIni || s.lastDate === kemarin;
          return [uJid, { ...s, activeCurrent: aktif ? (s.current || 0) : 0 }];
        })
        .filter(([, s]) => s.activeCurrent > 0 || (s.best || 0) > 0)
        .sort((a, b) => b[1].activeCurrent - a[1].activeCurrent || (b[1].best || 0) - (a[1].best || 0))
        .slice(0, 10);

      if (!sorted.length) {
        await sock.sendMessage(
          jid,
          { text: 'Belum ada data streak di chat ini. Mulai ngobrol hari ini untuk menyalakan streak 🔥' },
          { quoted: msg }
        );
        return;
      }

      const mentions = sorted.map(([uJid]) => uJid);
      const lines = sorted.map(([uJid, s], idx) => {
        const num = uJid.split('@')[0];
        const medal = idx === 0 ? '🥇' : idx === 1 ? '🥈' : idx === 2 ? '🥉' : `*#${idx + 1}*`;
        const tag = s.activeCurrent > 0 ? '🔥' : '💤';
        return `${medal} @${num} ${tag}\n   Aktif: *${s.activeCurrent} hari* | Rekor 🏆: *${s.best || s.activeCurrent} hari*`;
      });

      await sock.sendMessage(
        jid,
        {
          text: `🔥 *TOP 10 DAILY STREAK*\n\n${lines.join('\n')}`,
          mentions,
        },
        { quoted: msg }
      );
      return;
    }

    if (
            cmd === '.tebakbendera' || cmd === '.tb' ||
            cmd === '.tebakkota' || cmd === '.tebakibukota' || cmd === '.tk' ||
            cmd === '.tebakilmuwan' || cmd === '.tn' ||
            cmd === '.kuis' || cmd === '.trivia'
        ) {
      if (activeQuizzes.has(jid)) {
        const ongoing = activeQuizzes.get(jid);
        await sock.sendMessage(
          jid,
          {
            text: `Masih ada sesi *${ongoing.title}* yang berlangsung di chat ini!\nKetik jawaban langsung di chat, \`.clue\` untuk bantuan, atau \`.nyerah\` untuk menyerah.`,
          },
          { quoted: msg }
        );
        return;
      }

      const isBendera = cmd === '.tebakbendera' || cmd === '.tb';
      const durasiDetik = 30;
      let title = '';
      let questionBody = '';
      let answers = [];
      let displayAnswer = '';
      let hint = '';
      let rewardXp = 0;

      if (cmd === '.tebakbendera' || cmd === '.tb') {
                const item = ambilSoalBenderaBerikutnya();
                title = 'Tebak Bendera';
                questionBody = `Bendera negara apakah ini?

      ${item.flag}`;
                answers = item.answers.map(normalisasiJawabanKuis);
                displayAnswer = item.answers[0];
                hint = item.hint;
                rewardXp = 60;
            } else if (cmd === '.tebakkota' || cmd === '.tebakibukota' || cmd === '.tk') {
                const item = ambilSoalTebakKotaBerikutnya();
                title = 'Tebak Kota';
                questionBody = item.q;
                answers = item.answers.map(normalisasiJawabanKuis);
                displayAnswer = item.answers[0];
                hint = item.hint;
                rewardXp = 65;
            } else if (cmd === '.tebakilmuwan' || cmd === '.tn') {
                const item = ambilSoalTebakIlmuwanBerikutnya();
                title = 'Tebak Ilmuwan';
                questionBody = `Siapakah ilmuwan atau penemu yang dimaksud?

_${item.clue}_`;
                answers = item.answers.map(normalisasiJawabanKuis);
                displayAnswer = item.answers[0];
                hint = item.hint;
                rewardXp = 70;
            } else {
                const item = ambilSoalKuisSigmaBerikutnya();
        title = 'Kuis Sigma';
        questionBody = item.q;
        answers = item.answers.map(normalisasiJawabanKuis);
        displayAnswer = item.answers[0];
        hint = item.hint;
        rewardXp = 75;
      }

      const timeoutId = setTimeout(async () => {
        if (!activeQuizzes.has(jid)) return;
        activeQuizzes.delete(jid);
        await sock.sendMessage(jid, {
          text: `⏰ *WAKTU HABIS! (${title})*\nTidak ada yang menjawab tepat.\nJawaban yang benar: *${displayAnswer.toUpperCase()}*`,
        }).catch(() => {});
      }, durasiDetik * 1000);

      activeQuizzes.set(jid, {
        title,
        answers,
        displayAnswer,
        hint,
        rewardXp,
        timeoutId,
      });

      const teksSoal = [
        `┌─[ 🎯 ${title.toUpperCase()} ]`,
        `│ Hadiah : +${rewardXp} XP`,
        `│ Waktu : ${durasiDetik} detik`,
        '└─────────',
        '',
        questionBody,
        '',
        '_Ketik jawaban langsung di chat (tanpa titik), `.clue` untuk petunjuk, atau `.nyerah`._',
      ].join('\n');

      await sock.sendMessage(jid, { text: teksSoal }, { quoted: msg });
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

if (
            cmd === '.addbot' || cmd.startsWith('.addbot ') ||
            cmd === '.join' || cmd.startsWith('.join ')
        ) {
            const argText = text.replace(/^\.(?:addbot|join)\s*/i, '').trim();
            const inviteMatch = argText.match(/chat\.whatsapp\.com\/([0-9A-Za-z]{20,24})/i);

            if (!inviteMatch) {
                await sock.sendMessage(
                    jid,
                    {
                        text:
                            `Cara menambahkan *SIGMA BOT* ke grup:\n` +
                            `1. Masukkan nomor bot langsung ke grup, *atau*\n` +
                            `2. Kirim link undangan grup dengan perintah:\n` +
                            `   \`.addbot https://chat.whatsapp.com/KodeUndangan\`\n\n` +
                            `_Syarat: Minimal *${MIN_GROUP_MEMBERS} anggota* di dalam grup._`,
                    },
                    { quoted: msg }
                );
                return;
            }

            const inviteCode = inviteMatch[1];
            const inviteInfo = await sock.groupGetInviteInfo(inviteCode);
            const memberCount = Number(inviteInfo?.size || inviteInfo?.participants?.length || 0);
            const groupName = inviteInfo?.subject || 'Grup WhatsApp';

            if (!isOwner && memberCount < MIN_GROUP_MEMBERS) {
                await sock.sendMessage(
                    jid,
                    {
                        text:
                            `❌ *TIDAK MEMENUHI SYARAT*\n\n` +
                            `Grup *${groupName}* baru memiliki *${memberCount} anggota*.\n` +
                            `Minimal harus ada *${MIN_GROUP_MEMBERS} anggota* untuk memasukkan *SIGMA BOT*.`,
                    },
                    { quoted: msg }
                );
                return;
            }

            await sock.groupAcceptInvite(inviteCode);
            await sock.sendMessage(
                jid,
                {
                    text:
                        `✅ *SIGMA BOT BERHASIL BERGABUNG*\n` +
                        `Grup : *${groupName}*\n` +
                        `Anggota : *${memberCount} orang*` +
                        (isOwner && memberCount < MIN_GROUP_MEMBERS ? `\n_(Bypass Owner aktif)_` : ''),
                },
                { quoted: msg }
            );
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

    if (cmd === ".ringkas" || cmd.startsWith(".ringkas ") || cmd === "!ringkas" || cmd.startsWith("!ringkas ") || cmd === ".rangkum" || cmd.startsWith(".rangkum ") || cmd === "!rangkum" || cmd.startsWith("!rangkum ")) {
      const arg = text.replace(/^[.!\/](ringkas|rangkum)\s*/i, "").trim();
      const quotedText = quoted ? getText(quoted.message) : "";
      const riwayat = chatHistories.get(jid) || [];
      if (!quotedText && !targetMedia && riwayat.length === 0) {
        await sock.sendMessage(jid, { text: "Belum ada riwayat chat yang tersimpan untuk diringkas. Kirim beberapa chat dulu atau reply pesan/dokumen dengan `.ringkas`." }, { quoted: msg });
        return;
      }
      let prompt = "Buat ringkasan percakapan atau konten berikut dalam bahasa Indonesia yang rapi, padat, terstruktur dengan poin-poin penting, dan mudah dibaca.";
      if (arg) prompt += ` Fokus/instruksi tambahan: ${arg}`;
      if (quotedText) prompt += `\n\nTeks yang di-reply:\n"${quotedText}"`;
      if (!quotedText && !targetMedia && riwayat.length > 0) {
        const daftarChat = riwayat.slice(-50).join("\n");
        prompt += `\n\nRiwayat ${Math.min(riwayat.length, 50)} pesan terakhir di chat ini:\n${daftarChat}`;
      } else if (riwayat.length > 0 && !targetMedia) {
        const daftarChat = riwayat.slice(-30).join("\n");
        prompt += `\n\nKonteks chat terbaru:\n${daftarChat}`;
      }
      let media_b64 = null, mime_type = null;
      if (targetMedia && ["imageMessage", "videoMessage", "audioMessage", "documentMessage"].includes(targetMedia.type)) {
        const buf = await downloadToBuffer(sock, targetKey, targetMedia);
        media_b64 = buf.toString("base64");
        mime_type = targetMedia.content.mimetype || "application/octet-stream";
      }
      const res = await callPython("/ai", { prompt, media_b64, mime_type });
      await sock.sendMessage(jid, { text: res.reply }, { quoted: msg });
      return;
    }

    if (cmd === '.ai' || cmd.startsWith('.ai ') || cmd === '.roast' || cmd.startsWith('.roast ')) {
      const isRoast = cmd.startsWith('.roast');
      const extraText = text.slice(isRoast ? 6 : 3).trim();
      const quotedText = quoted ? getText(quoted.message) : '';
      if (!isRoast && !extraText && !quotedText && !targetMedia) {
        await sock.sendMessage(jid, { text: 'Kirim pertanyaan setelah `.ai` atau reply teks/gambar/VN/PDF yang ingin ditanyakan.\nContoh: `.ai jelaskan cara kerja DNS`' }, { quoted: msg });
        return;
      }

      let prompt = isRoast
        ? `Berikan roasting receh, lucu, tajam ala tongkrongan Indonesia dalam 2-4 kalimat singkat. ${extraText ? 'Konteks: ' + extraText : ''}`
        : extraText || 'Jelaskan atau tanggapi konten ini secara ringkas dan jelas.';

      if (quotedText) {
        prompt += `\n\nPesan yang di-reply:\n"${quotedText}"`;
      }

      const riwayatTerbaru = chatHistories.get(jid) || [];
      if (riwayatTerbaru.length > 0) {
        const ringkasanKonteks = riwayatTerbaru.slice(-15).join('\n');
        prompt += `\n\nKonteks percakapan terbaru di chat ini (gunakan hanya jika relevan dengan pertanyaan):\n${ringkasanKonteks}`;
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
        const caption = 'Sertakan link video TikTok, IG Reels, atau YT Shorts setelah `.dl`.\nContoh: `.dl https://vt.tiktok.com/...`';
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
              ? 'Sertakan link lagu Spotify setelah `.sp`.\nContoh: `.sp https://open.spotify.com/track/...`'
              : 'Sertakan judul lagu atau link YouTube setelah `.play`.\nContoh: `.play komang raim laode`',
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

   if (cmd === '.mp4' || cmd === '.tomp4' || cmd === '.tovid') {
  if (targetMedia?.type !== 'stickerMessage') {
    await sock.sendMessage(
      jid,
      { text: 'Reply stiker video atau stiker bersuara dengan `.mp4`.' },
      { quoted: msg }
    );
    return;
  }
  const rawTargetMsg = quotedMedia ? quoted : msg;
  const fullTargetMsg = resolveCachedSoundSticker(rawTargetMsg, targetMedia) || rawTargetMsg;
  const { buffer: mp4Buf, hasAudio } = await konversiStikerKeMp4(targetMedia, fullTargetMsg);
  await sock.sendMessage(
    jid,
    {
      video: mp4Buf,
      mimetype: 'video/mp4',
      caption: hasAudio
        ? 'Stiker bersuara diubah menjadi MP4 (dengan suara).'
        : 'Stiker diubah menjadi MP4 (tanpa suara).',
    },
    { quoted: msg }
  );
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

    if (cmd === '.pdf2jpg' || cmd.startsWith('.pdf2jpg ') || cmd === '.pdfkejpg' || cmd.startsWith('.pdfkejpg ')) {
      if (targetMedia?.type !== 'documentMessage') {
        await sock.sendMessage(jid, { text: 'Kirim atau reply file PDF dengan `.pdf2jpg`.\nContoh halaman tertentu: `.pdf2jpg 1` atau `.pdf2jpg 1-3`' }, { quoted: msg });
        return;
      }

      const filename = String(targetMedia.content.fileName || '');
      const mime = String(targetMedia.content.mimetype || '').toLowerCase();
      if (!mime.includes('pdf') && !filename.toLowerCase().endsWith('.pdf')) {
        await sock.sendMessage(jid, { text: 'File yang dipilih bukan PDF.' }, { quoted: msg });
        return;
      }

      const pageSpec = text.split(/\s+/).slice(1).join('').trim() || 'all';
      const workDir = path.join(TEMP_DIR, `pdf2jpg-${crypto.randomUUID()}`);
      const pdfPath = path.join(workDir, 'input.pdf');
      const outDir = path.join(workDir, 'out');

      try {
        await sock.sendMessage(jid, { text: 'Sedang mengonversi PDF ke JPG...' }, { quoted: msg });
        await fs.mkdir(workDir, { recursive: true });
        const buf = await downloadToBuffer(sock, targetKey, targetMedia);
        await fs.writeFile(pdfPath, buf);

        const pyBin = fsSync.existsSync('/root/sigma-bot/venv/bin/python3')
          ? '/root/sigma-bot/venv/bin/python3'
          : 'python3';

        const { stdout } = await execFile(pyBin, [
          '/root/sigma-node/pdf_to_jpg.py',
          pdfPath,
          outDir,
          pageSpec,
        ]);

        const result = JSON.parse(stdout);
        if (!result.files?.length) {
          await sock.sendMessage(jid, { text: `Halaman tidak ditemukan. PDF ini memiliki *${result.total}* halaman.` }, { quoted: msg });
          return;
        }

        for (const item of result.files) {
          const imgBuf = await fs.readFile(item.path);
          await sock.sendMessage(
            jid,
            {
              image: imgBuf,
              caption: `Halaman ${item.page}/${result.total}`,
            },
            { quoted: msg }
          );
        }

        if (pageSpec === 'all' && result.total > 10) {
          await sock.sendMessage(
            jid,
            { text: `_Menampilkan 10 halaman pertama dari ${result.total}. Gunakan \`.pdf2jpg 11-20\` untuk halaman berikutnya._` },
            { quoted: msg }
          );
        }
      } finally {
        await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
      return;
    }

    if (
      cmd === '.topdf' ||
      cmd === '.toword' ||
      cmd === '.toexcel' ||
      cmd === '.zippdf' ||
      cmd.startsWith('.conv ')
    ) {
      const isDoc = targetMedia?.type === 'documentMessage';
      const isImg = targetMedia?.type === 'imageMessage';
      if (!isDoc && !(isImg && cmd === '.topdf')) {
        await sock.sendMessage(jid, { text: 'Kirim atau reply file dokumen/PDF/ZIP (atau gambar untuk `.topdf`).' }, { quoted: msg });
        return;
      }
      let targetFmt = 'pdf';
      if (cmd === '.toword') targetFmt = 'docx';
      else if (cmd === '.toexcel') targetFmt = 'xlsx';
      else if (cmd === '.zippdf') targetFmt = 'zip';
      else if (cmd.startsWith('.conv ')) targetFmt = cmd.slice(6).trim();

      const buf = await downloadToBuffer(sock, targetKey, targetMedia);
      const filename = isImg
        ? `gambar${mimeExt(targetMedia.content.mimetype) || '.jpg'}`
        : (targetMedia.content.fileName || 'dokumen.pdf');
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
  installSoundStickerCodec(proto);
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

  const origRelay = sock.relayMessage.bind(sock);
  sock.relayMessage = async (jid, message, options = {}) => {
    const res = await origRelay(jid, message, options);
    try {
      const decoded = proto.Message.decode(proto.Message.encode(message).finish());
      cacheSoundSticker({
        key: { remoteJid: jid, id: options?.messageId || res, fromMe: true },
        message: decoded,
      });
    } catch {}
    return res;
  };

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', update => {
    const { connection, lastDisconnect } = update;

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
            const candidateIds = typeof item === 'string'
                ? [item]
                : [item?.phoneNumber, item?.id, item?.lid].filter(Boolean);
            const userJid = candidateIds[0] || '';
            if (!userJid) continue;

            if (action === 'add' && adalahBotSendiri(sock, candidateIds)) {
                const meta = await sock.groupMetadata(id).catch(() => null);
                const memberCount = meta?.participants?.length || 0;
                const pengundangIsOwner = adalahOwnerBot(sock, [author], meta);

                if (!pengundangIsOwner && memberCount < MIN_GROUP_MEMBERS) {
                    await sock.sendMessage(id, {
                        text:
                            `❌ *GAGAL MENAMBAHKAN BOT*\n\n` +
                            `Minimal anggota grup harus *${MIN_GROUP_MEMBERS} orang* untuk menggunakan *SIGMA BOT*.\n` +
                            `Anggota grup saat ini: *${memberCount} orang*.\n\n` +
                            `_Bot akan keluar otomatis. Silakan tambahkan kembali setelah anggota mencapai ${MIN_GROUP_MEMBERS} orang._`,
                    }).catch(() => {});

                    await new Promise(r => setTimeout(r, 1500));
                    await sock.groupLeave(id).catch(() => {});
                    return;
                }
            }

            await kirimKartuGrup(sock, id, userJid, author, action);
        }
    });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      try {
        cacheSoundSticker(msg);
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


const webBridgeServer = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');

    if (req.method === 'GET' && req.url === '/api/stats') {
        const byUser = cmdStatsDb.byUser || {};
        const userKeys = Object.keys(byUser).filter(
            k => k && k !== 'unknown' && !k.startsWith('120363')
        );
        const totalPerintah = Object.values(byUser).reduce(
            (acc, val) => acc + Number(val || 0),
            0
        );
        const uptimeSeconds = Math.max(1, Math.floor((Date.now() - BOT_STARTED_AT) / 1000));

        res.writeHead(200);
        return res.end(
            JSON.stringify({
                uptimeSeconds,
                totalPerintah,
                totalUser: userKeys.length,
            })
        );
    }

    if (req.method === 'POST' && req.url === '/api/addbot') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
            try {
                const { link } = JSON.parse(body || '{}');
                const inviteMatch = String(link || '').match(/chat\.whatsapp\.com\/([0-9A-Za-z]{20,24})/i);
                if (!inviteMatch) {
                    res.writeHead(400);
                    return res.end(JSON.stringify({ error: 'Format link undangan WhatsApp tidak valid.' }));
                }
                if (!activeSock) {
                    res.writeHead(503);
                    return res.end(JSON.stringify({ error: 'Koneksi WhatsApp bot sedang offline.' }));
                }

                const inviteCode = inviteMatch[1];
                const info = await activeSock.groupGetInviteInfo(inviteCode);
                const memberCount = Number(info?.size || info?.participants?.length || 0);
                const groupName = info?.subject || 'Grup WhatsApp';

                if (memberCount < MIN_GROUP_MEMBERS) {
                    res.writeHead(400);
                    return res.end(JSON.stringify({
                        error: `Grup "${groupName}" baru memiliki ${memberCount} anggota (minimal ${MIN_GROUP_MEMBERS} anggota).`,
                    }));
                }

                await activeSock.groupAcceptInvite(inviteCode);
                res.writeHead(200);
                return res.end(JSON.stringify({
                    ok: true,
                    message: `SIGMA BOT berhasil bergabung ke grup "${groupName}" (${memberCount} anggota)!`,
                }));
            } catch (err) {
                res.writeHead(500);
                return res.end(JSON.stringify({ error: err?.message || 'Gagal memproses undangan grup.' }));
            }
        });
        return;
    }

    if (req.method === 'POST' && req.url === '/api/chat') {
        let body = '';
        req.on('data', chunk => {
            body += chunk;
        });
        req.on('end', async () => {
            try {
                const { command } = JSON.parse(body || '{}');
                const text = String(command || '').trim();
                const lower = text.toLowerCase();

                if (!text) {
                    res.writeHead(400);
                    return res.end(JSON.stringify({ error: 'Perintah kosong' }));
                }

                if (lower === '.ai' || lower.startsWith('.ai ')) {
                    const prompt = text.slice(3).trim();
                    if (!prompt) {
                        res.writeHead(200);
                        return res.end(
                            JSON.stringify({
                                reply: 'Kirim pertanyaan setelah `.ai`.\nContoh: `.ai jelaskan cara kerja DNS`',
                            })
                        );
                    }

                    const pyRes = await callPython('/ai', {
                        prompt,
                        media_b64: null,
                        mime_type: null,
                    });

                    const headerBox = [
                        '┌─[ SIGMA AI ]',
                        '│ Model : Gemini Multimodal',
                        `│ Input : ${prompt.length > 42 ? prompt.slice(0, 42) + '...' : prompt}`,
                        '└─────────',
                    ].join('\n');

                    res.writeHead(200);
                    return res.end(
                        JSON.stringify({
                            reply: `${headerBox}\n\n${pyRes.reply}`,
                        })
                    );
                }

                if (lower === '.menu') {
                    const aktifStr = formatDurasiAktif(Date.now() - BOT_STARTED_AT);
                    const totalSemua = Object.values(cmdStatsDb.byUser || {}).reduce(
                        (acc, val) => acc + Number(val || 0),
                        0
                    );
                    const headerBox = [
                        '┌─[ SIGMA BOT ]',
                        '│ Website :',
                        '│ https://sigmabotwa.duckdns.org/',
                        '│ Pengguna : Sigma',
                        `│ Aktif : ${aktifStr}`,
                        `│ Total Perintah : ${totalSemua}`,
                        '└─────────',
                    ].join('\n');

                    res.writeHead(200);
                    return res.end(
                        JSON.stringify({
                            reply: `${headerBox}\n\n${MENU_TEXT}`,
                        })
                    );
                }

                res.writeHead(200);
                return res.end(JSON.stringify({ reply: null }));
            } catch (err) {
                res.writeHead(500);
                return res.end(JSON.stringify({ error: err.message }));
            }
        });
        return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: 'Not Found' }));
});

webBridgeServer.on('error', err => {
    logger.error({ err }, 'Web Bridge API error (port 3010)');
});

webBridgeServer.listen(3010, '127.0.0.1', () => {
    logger.info('Web Bridge API aktif di http://127.0.0.1:3010');
});