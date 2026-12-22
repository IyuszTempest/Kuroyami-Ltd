const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { downloadContentFromMessage } = require("@whiskeysockets/baileys");

const AM_DIR = path.resolve(process.cwd(), "lib/amrender");
const CLI = path.join(AM_DIR, "scripts/amrendercli.js");
const NODE_BIN = process.env.AM_NODE || process.execPath; // butuh Node 24+

const SESSION_TTL = 15 * 60 * 1000;
const RENDER_TIMEOUT = 8 * 60 * 1000;
const INSPECT_TIMEOUT = 2 * 60 * 1000;
const MAX_MEDIA_BYTES = 30 * 1024 * 1024;
const MAX_VIDEO_SEND = 60 * 1024 * 1024;
const RESOLUTIONS = [320, 480, 720];
const KEEP_WATERMARK = true;

const EXT = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
};

global._amSessions = global._amSessions || new Map();
global._amState = global._amState || { busy: false };

if (!global._amLogFiltered) {
  global._amLogFiltered = true;
  const realInfo = console.info;
  console.info = (...args) => {
    if (String(args[0]).startsWith("Closing session")) return;
    realInfo(...args);
  };
}

const sessionKey = (m) => `${m.chat}|${m.sender}`;

try {
  fs.chmodSync(path.join(AM_DIR, "scripts/amffmpegwrapper.mjs"), 0o755);
} catch {}

function dropSession(key) {
  const s = global._amSessions.get(key);
  if (!s) return;
  clearTimeout(s.timer);
  global._amSessions.delete(key);
  if (!s.rendering) fs.rmSync(s.dir, { recursive: true, force: true });
}

function touch(key, s) {
  clearTimeout(s.timer);
  s.timer = setTimeout(() => dropSession(key), SESSION_TTL);
  s.timer.unref?.();
}

async function runCli(args, timeout, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      return await runCliOnce(args, timeout);
    } catch (e) {
      if (i >= tries || !/aborted due to timeout/i.test(e.message)) throw e;
      console.warn(`[amrender] server timeout, coba lagi (${i + 1}/${tries})`);
    }
  }
}

function runCliOnce(args, timeout) {
  return new Promise((resolve, reject) => {
    const useGroup = process.platform !== "win32";
    const child = spawn(NODE_BIN, [CLI, ...args], {
      cwd: AM_DIR,
      detached: useGroup,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let timedOut = false;
    child.stdout.on("data", (d) => (out = (out + d).slice(-200000)));
    child.stderr.on("data", (d) => (err = (err + d).slice(-20000)));

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (useGroup) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
    }, timeout);

    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error("proses kelamaan, dihentikan"));
      const start = out.search(/^\{\s*$/m);
      if (code === 0 && start >= 0) {
        try {
          return resolve(JSON.parse(out.slice(start, out.lastIndexOf("}") + 1)));
        } catch {}
      }
      const found = err.match(/\{"ok":false.*\}/);
      let message = err.trim().split("\n").pop() || `CLI keluar dengan kode ${code}`;
      if (found) {
        try {
          message = JSON.parse(found[0]).error;
        } catch {}
      }
      reject(new Error(message));
    });
  });
}

const LINK_RE =
  /https:\/\/(?:(?:www\.)?alight\.link\/|(?:www\.)?alightcreative\.com\/am\/share\/)[^\s"'<>]+/i;

function cleanLink(text) {
  const match = String(text || "").match(LINK_RE);
  return match ? match[0] : null;
}

const mimeOf = (msg) => msg?.mimetype || msg?.msg?.mimetype || "";

async function saveMedia(msg, dir, name) {
  const mime = mimeOf(msg).split(";")[0];
  const ext = EXT[mime];
  if (!ext) throw new Error("format harus jpg, png, webp, mp4, mov, atau webm");
  const size = Number(msg.fileLength || msg.msg?.fileLength || 0);
  if (size > MAX_MEDIA_BYTES) throw new Error("file kegedean (maks 30 MB)");
  const buffer = await msg.download();
  if (!buffer?.length) throw new Error("gagal mengunduh media");
  if (buffer.length > MAX_MEDIA_BYTES) throw new Error("file kegedean (maks 30 MB)");
  const file = path.join(dir, `${name}.${ext}`);
  fs.writeFileSync(file, buffer);
  return file;
}

function mediaSource(m) {
  if (m.quoted && EXT[mimeOf(m.quoted).split(";")[0]]) return m.quoted;
  if (EXT[mimeOf(m).split(";")[0]]) return m;
  return null;
}

async function startSession(conn, m, input, pfx) {
  const key = sessionKey(m);
  if (global._amSessions.get(key)?.rendering) {
    return m.reply("⏳ Render kamu masih jalan, tunggu dulu ya.");
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amr-"));
  try {
    let link = cleanLink(input) || cleanLink(m.quoted?.text);
    if (!link) {
      const src = mediaSource(m);
      if (!src || !mimeOf(src).startsWith("image/")) {
        fs.rmSync(dir, { recursive: true, force: true });
        return m.reply(
          `Kirim link preset atau reply gambar QR 5MB.\nContoh: *${pfx}am https://alight.link/xxxx*`,
        );
      }
      const qr = await saveMedia(src, dir, "qr");
      link = cleanLink((await runCli(["qr", qr], INSPECT_TIMEOUT)).url);
      if (!link) throw new Error("QR tidak berisi link preset Alight Motion");
    }

    await m.reply("🔍 Lagi ngecek preset...");
    const info = await runCli(["inspect", link], INSPECT_TIMEOUT);
    if (!info.slotCount) throw new Error("preset ini tidak punya slot foto/video");

    dropSession(key);
    const s = {
      dir,
      link,
      pfx,
      slotCount: info.slotCount,
      media: [],
      seen: new Set(),
      errors: [],
      queue: Promise.resolve(),
      rendering: false,
      counter: 0,
      jid: m.key.remoteJid,
      from: senderOf(m.key),
      fromMe: Boolean(m.key.fromMe),
    };
    listen(conn);
    global._amSessions.set(key, s);
    touch(key, s);

    const slots = info.slots.map((x) => `  ${x.index}. ${x.type || "media"}`).join("\n");
    await m.reply(
      `🎬 *${info.title}*\n` +
        `📐 ${info.width}x${info.height}\n` +
        `⏱️ ${((info.durationMs || 0) / 1000).toFixed(1)} detik\n` +
        `🖼️ ${info.slotCount} slot:\n${slots}\n\n` +
        `1. Kirim foto/video sekaligus pakai *album*, urut sesuai slot (nggak perlu caption)\n` +
        `2. Ketik *${pfx}amrender* (opsi: 320, 480, 720)\n\n` +
        `Kalau medianya kurang, yang terakhir dipakai ulang.\n` +
        `Batal: *${pfx}ambatal*`,
    );
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

function enqueue(key, s, id, getMessage, report) {
  if (id) {
    if (s.seen.has(id)) return;
    s.seen.add(id);
  }
  s.queue = s.queue.then(async () => {
    if (global._amSessions.get(key) !== s || s.rendering) return;
    if (s.media.length >= s.slotCount) return;
    try {
      touch(key, s);
      s.media.push(await saveMedia(getMessage(), s.dir, `media${++s.counter}`));
    } catch (e) {
      console.error("[amrender]", e);
      s.errors.push(e.message);
    }

    clearTimeout(s.notify);
    s.notify = setTimeout(() => {
      if (global._amSessions.get(key) !== s || s.rendering) return;
      const errors = s.errors.splice(0);
      const full = s.media.length >= s.slotCount;
      report(
        `✅ Media ${s.media.length}/${s.slotCount} masuk.` +
          (full ? `\nSlot penuh, ketik *${s.pfx}amrender*` : "") +
          (errors.length ? `\n⚠️ ${errors.length} gagal: ${errors[0]}` : ""),
      );
    }, 3000);
  });
}

function extractMedia(message) {
  let msg = message;
  for (let i = 0; i < 5 && msg; i++) {
    const inner =
      msg.ephemeralMessage?.message ||
      msg.associatedChildMessage?.message ||
      msg.documentWithCaptionMessage?.message;
    if (!inner) break;
    msg = inner;
  }
  if (msg?.imageMessage) return { type: "image", content: msg.imageMessage };
  if (msg?.videoMessage) return { type: "video", content: msg.videoMessage };
  return null;
}

function toSource({ type, content }) {
  return {
    mimetype: content.mimetype,
    fileLength: content.fileLength,
    download: async () => {
      const stream = await downloadContentFromMessage(content, type);
      const chunks = [];
      let total = 0;
      for await (const chunk of stream) {
        total += chunk.length;
        if (total > MAX_MEDIA_BYTES) throw new Error("file kegedean (maks 30 MB)");
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    },
  };
}

const senderOf = (k) => k.participant || k.remoteJid;

function onUpsert(conn, { messages, type }) {
  if (type !== "notify") return;
  for (const msg of messages) {
    if (!msg.message || !msg.key) continue;
    for (const [key, s] of global._amSessions) {
      if (msg.key.remoteJid !== s.jid || senderOf(msg.key) !== s.from) continue;
      if (Boolean(msg.key.fromMe) !== s.fromMe) continue;
      const media = extractMedia(msg.message);
      if (!media || s.rendering || s.media.length >= s.slotCount) continue;
      const caption = String(media.content.caption || "").trim().toLowerCase();
      if (caption.startsWith(s.pfx) && !caption.startsWith(`${s.pfx}amadd`)) continue;
      enqueue(key, s, msg.key.id, () => toSource(media), (text) =>
        conn.sendMessage(s.jid, { text }, { quoted: msg }).catch(console.error),
      );
    }
  }
}

function listen(conn) {
  const old = global._amListener;
  if (old) old.ev.off("messages.upsert", old.fn);
  const fn = (update) => onUpsert(conn, update);
  conn.ev.on("messages.upsert", fn);
  global._amListener = { ev: conn.ev, fn };
}

async function addMedia(m, pfx) {
  const key = sessionKey(m);
  const s = global._amSessions.get(key);
  if (!s) return m.reply(`Belum ada sesi. Mulai dengan *${pfx}am <link>* dulu.`);
  if (s.rendering) return m.reply("⏳ Lagi dirender, tunggu dulu.");

  const src = mediaSource(m);
  if (!src) return m.reply(`Tinggal kirim foto/video (boleh album), atau reply media dengan *${pfx}amadd*`);
  const id = src === m ? m.key?.id : m.quoted.id || m.quoted.key?.id;
  if (s.seen.has(id)) return;
  if (s.media.length >= s.slotCount) {
    return m.reply(`Slot udah penuh. Langsung *${pfx}amrender* aja.`);
  }
  enqueue(key, s, id, () => src, (text) => m.reply(text));
}

async function render(conn, m, arg, pfx) {
  const key = sessionKey(m);
  const s = global._amSessions.get(key);
  if (!s) return m.reply(`Belum ada sesi. Mulai dengan *${pfx}am <link>* dulu.`);
  await s.queue;
  if (global._amSessions.get(key) !== s) return m.reply("Sesi udah hangus, ulangi dari .am ya.");
  if (s.rendering) return m.reply("⏳ Render kamu masih jalan.");
  if (!s.media.length) return m.reply("Kirim minimal 1 foto/video dulu.");
  clearTimeout(s.notify);
  if (global._amState.busy) return m.reply("⏳ Ada render lain yang jalan, coba lagi sebentar.");

  const res = arg ? Number(arg) : 320;
  if (!RESOLUTIONS.includes(res)) return m.reply("Resolusi cuma 320, 480, atau 720.");

  global._amState.busy = true;
  s.rendering = true;
  clearTimeout(s.timer);
  const out = path.join(s.dir, "out.mp4");
  try {
    await m.reply(`⚙️ Rendering ${res}p... bisa beberapa menit.`);
    const args = ["render", s.link, "--media", s.media.join(","), "--res", String(res), "--out", out];
    if (KEEP_WATERMARK) args.push("--keepwm");
    const result = await runCli(args, RENDER_TIMEOUT);

    const video = fs.readFileSync(out);
    const caption = `✨ Jadi! ${result.width}x${result.height}, ${Number(result.durationSec || 0).toFixed(1)} detik`;
    const content =
      video.length > MAX_VIDEO_SEND
        ? { document: video, mimetype: "video/mp4", fileName: "amrender.mp4", caption }
        : { video, mimetype: "video/mp4", caption };
    await conn.sendMessage(m.chat, content, { quoted: m });

    s.rendering = false;
    dropSession(key);
  } finally {
    global._amState.busy = false;
    s.rendering = false;
    if (global._amSessions.get(key) === s) touch(key, s);
    else fs.rmSync(s.dir, { recursive: true, force: true });
  }
}

module.exports = {
  command: ["am", "amadd", "amrender", "ambatal"],
  category: "tools",
  noPrefix: true,
  call: async (conn, m, { usedPrefix }) => {
    const pfx = usedPrefix || ".";
    const raw = String(m.text || m.body || "").trim();
    const [head = "", ...rest] = raw.split(/\s+/);
    const cmd = head.slice(head.startsWith(pfx) ? pfx.length : 0).toLowerCase();
    const arg = rest.join(" ");

    try {
      if (!fs.existsSync(CLI)) throw new Error("folder lib/amrender belum dipasang");
      if (cmd === "am") return await startSession(conn, m, arg, pfx);
      if (cmd === "amadd") return await addMedia(m, pfx);
      if (cmd === "amrender") return await render(conn, m, arg, pfx);
      if (cmd === "ambatal") {
        const s = global._amSessions.get(sessionKey(m));
        if (s?.rendering) return m.reply("Render udah jalan, nggak bisa dibatalin.");
        dropSession(sessionKey(m));
        return m.reply("🗑️ Sesi dihapus.");
      }
    } catch (e) {
      console.error("[amrender]", e);
      await m.reply(`❌ Gagal: ${e.message}`);
    }
  },
};
