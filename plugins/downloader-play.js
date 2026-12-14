const axios = require("axios");
const yts = require("yt-search");

const COOLDOWN_MS = 10 * 1000;
const MAX_AUDIO_BYTES = 60 * 1024 * 1024;

const cooldowns = (global.__playCooldowns ||= new Map());

const apiUrl = () => global.playApiUrl || "https://api.nexray.eu.cc/downloader/ytmp3";
const maxMinutes = () => Number(global.playMaxMinutes) || 30;


/* ───────────────────────── Helper ───────────────────────── */
function truncate(str, max) {
  const chars = Array.from(String(str || ""));
  return chars.length > max ? chars.slice(0, max - 1).join("").trimEnd() + "…" : chars.join("");
}

function formatDuration(sec) {
  sec = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor(sec / 60) % 60;
  const s = sec % 60;
  const mm = String(m).padStart(h ? 2 : 1, "0");
  const ss = String(s).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function formatViews(n) {
  if (n === undefined || n === null) return "-";
  return new Intl.NumberFormat("id-ID", { notation: "compact", maximumFractionDigits: 1 }).format(n);
}

function extractVideoId(text) {
  const match = String(text || "").match(
    /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:[^\s]*&)?v=|shorts\/|embed\/|live\/|v\/))([\w-]{11})/i,
  );
  return match ? match[1] : null;
}

function buildContextInfo(m) {
  const contextInfo = { mentionedJid: [m.sender] };
  if (global.idch) {
    Object.assign(contextInfo, {
      forwardingScore: 999,
      isForwarded: true,
      forwardedNewsletterMessageInfo: {
        newsletterJid: global.idch,
        serverMessageId: 143,
        newsletterName: global.namech || "Kuroyami",
      },
    });
  }
  return contextInfo;
}

async function fetchAudio(videoUrl) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await axios.get(apiUrl(), {
        params: { url: videoUrl },
        timeout: 30000,
      });
      const body = res.data;
      if (body?.status && body?.result?.url) return body.result;
      lastError = new Error("API tidak mengembalikan link audio");
    } catch (err) {
      lastError = err;
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 1500));
  }
  throw lastError;
}

const usageText = (pfx, cmd) =>
  `╭─〔 🎵 *PLAY* 〕\n` +
  `│ Cari lagu di YouTube lalu\n` +
  `│ langsung dikirim sebagai audio.\n` +
  `╰──────────────\n\n` +
  `*Cara pakai* ${pfx}${cmd} kawaikute gomen`;


/* ───────────────────────── Command ───────────────────────── */
module.exports = {
  command: ["play"],
  category: "downloader",
  noPrefix: true,
  call: async (conn, m, { text, usedPrefix, command }) => {
    const pfx = usedPrefix || ".";
    const cmd = command || "play";
    const input = String(text || "").trim();

    if (!input) return m.reply(usageText(pfx, cmd));

    const wait = COOLDOWN_MS - (Date.now() - (cooldowns.get(m.sender) || 0));
    if (wait > 0) {
      return m.reply(`⏳ Tunggu *${Math.ceil(wait / 1000)} detik* lagi sebelum pakai ${pfx}${cmd} lagi.`);
    }
    cooldowns.set(m.sender, Date.now());

    try {
      await conn.sendMessage(m.chat, { react: { text: "🔍", key: m.key } });

      const maxSec = maxMinutes() * 60;
      const videoId = extractVideoId(input);
      let video = null;

      if (videoId) {
        video = await yts({ videoId }).catch(() => null);
        if (!video?.url) video = { videoId, url: `https://youtu.be/${videoId}` };
      } else {
        const result = await yts(input).catch(() => null);
        const candidates = (result?.videos || []).filter((v) => v.seconds > 0); // buang live stream

        if (!candidates.length) {
          cooldowns.delete(m.sender);
          await conn.sendMessage(m.chat, { react: { text: "❌", key: m.key } });
          return m.reply("Gak nemu lagu yang cocok. Coba kata kunci lain!");
        }

        video = candidates.find((v) => v.seconds <= maxSec);
        if (!video) {
          cooldowns.delete(m.sender);
          await conn.sendMessage(m.chat, { react: { text: "❌", key: m.key } });
          return m.reply(`Hasil teratas durasinya lebih dari ${maxMinutes()} menit, kepanjangan buat dikirim. Coba kata kunci lain!`);
        }
      }

      if (video.seconds > maxSec) {
        cooldowns.delete(m.sender);
        await conn.sendMessage(m.chat, { react: { text: "❌", key: m.key } });
        return m.reply(`Durasinya ${formatDuration(video.seconds)}, maksimal ${maxMinutes()} menit.`);
      }

      await conn.sendMessage(m.chat, { react: { text: "⏳", key: m.key } });

      const data = await fetchAudio(video.url);

      const title = video.title || data.title || "YouTube";
      const seconds = video.seconds ?? data.duration;
      const thumb =
        video.thumbnail ||
        video.image ||
        `https://i.ytimg.com/vi/${video.videoId || videoId}/hqdefault.jpg`;
      const contextInfo = buildContextInfo(m);

      const caption =
        `╭─〔 🎵 *PLAY* 〕\n` +
        `│ 🎬 Judul   : ${truncate(title, 60)}\n` +
        `│ 📺 Channel : ${truncate(video.author?.name || "-", 30)}\n` +
        `│ ⏱️ Durasi  : ${formatDuration(seconds)}\n` +
        `│ 👁️ Views   : ${formatViews(video.views)}\n` +
        `╰──────────────\n\n` +
        `Tunggu sebentar, lagu akan dikirim....`;

      try {
        await conn.sendMessage(m.chat, { image: { url: thumb }, caption, contextInfo }, { quoted: m });
      } catch {
        await conn.sendMessage(m.chat, { text: caption, contextInfo }, { quoted: m });
      }

      const audioMessage = { mimetype: "audio/mpeg", ptt: false };
      try {
        await conn.sendMessage(m.chat, { audio: { url: data.url }, ...audioMessage }, { quoted: m });
      } catch (sendErr) {
        console.warn("[play] kirim lewat link gagal, coba unduh sendiri:", sendErr.message);
        const file = await axios.get(data.url, {
          responseType: "arraybuffer",
          timeout: 90000,
          maxContentLength: MAX_AUDIO_BYTES,
          maxBodyLength: MAX_AUDIO_BYTES,
        });
        await conn.sendMessage(m.chat, { audio: Buffer.from(file.data), ...audioMessage }, { quoted: m });
      }

      await conn.sendMessage(m.chat, { react: { text: "✅", key: m.key } });
    } catch (e) {
      console.error("[play]", e);
      cooldowns.delete(m.sender);
      await conn.sendMessage(m.chat, { react: { text: "❌", key: m.key } }).catch(() => {});

      const reason = e.response
        ? `server API membalas ${e.response.status}`
        : e.code === "ECONNABORTED"
          ? "API terlalu lama merespons"
          : e.message;
      return m.reply(`❌ Gagal memutar lagu: ${reason}\n> Coba lagi sebentar lagi ya!`);
    }
  },
};
