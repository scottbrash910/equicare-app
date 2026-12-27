// Equicare — turns a rider's short voice note into text. Arabic, English, or both in one sentence.
// Uses Whisper large v3 on Groq's free plan: no card, no charge. Over the free limit it refuses, it never bills.
// Needs one setting in Vercel: GROQ_API_KEY. Without it the app quietly uses the phone's own speech recognition.
// The recording is not stored by Equicare. The database decides who may use it.
const SB = "https://dbrekbtgkhvhudqhuito.supabase.co";
// The public key, the same one the apps use.
const ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRicmVrYnRna2h2aHVkcWh1aXRvIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTM1Mzc5OTgsImV4cCI6MjEwOTExMzk5OH0.wA70oorXBc70IQ12NzSKbNRwKn4DVfZ54jNAK5sllfY";
const MAX_B64 = 3000000; // about 2 MB of sound; 40 seconds is far less

// One short line in the style we want back: Arabic letters for Arabic, English letters for English.
// Keep it short. A longer hint made the service add sentences nobody said.
const HINT = "النهارده عملت light seat وبعدين rising trot.";

// Self-test: open /api/transcribe?check=1. A computer voice says one mixed sentence; the text must match.
const CLIPS = require("./_clips.js");
const checked = {};

async function allowed(token, booking) {
  const r = await fetch(SB + "/rest/v1/rpc/lesson_voice_ok", {
    method: "POST",
    headers: { apikey: ANON, Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ p_booking: booking })
  });
  return r.ok && (await r.json()) === true;
}

// Whisper can invent a line when nobody speaks. These are its usual ones.
const INVENTED = /(نانسي\s*قنقر|اشترك\S*\s+(في|بال)\s*القناة|شكرا\S*\s+(على|لل)\s*المشاهدة|لا تنسوا الاشتراك|thanks? (you )?for watching|subscribe to|subtitles by|amara\.org)/i;

const plain = t => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

function tidy(d) {
  const seg = Array.isArray(d.segments) ? d.segments : [];
  const heard = seg.length ? seg.filter(x => !(x.no_speech_prob > 0.6 && x.avg_logprob < -0.6)) : [{ text: d.text }];
  const text = heard.map(x => String(x.text || "").trim()).filter(t => t && !INVENTED.test(t)).join(" ").replace(/\s+/g, " ").trim();
  if (!plain(text) || (plain(text).length > 12 && plain(HINT).indexOf(plain(text)) !== -1)) return "";
  return text;
}

async function ask(sound, type, lang) {
  let r, t;
  // Each model has its own free allowance per minute, so a busy evening moves to the second one.
  for (const model of ["whisper-large-v3", "whisper-large-v3-turbo"]) {
    const f = new FormData();
    f.append("model", model);
    f.append("prompt", HINT);
    f.append("temperature", "0");
    f.append("response_format", "verbose_json");
    f.append("timestamp_granularities[]", "segment");
    f.append("timestamp_granularities[]", "word");
    if (lang) f.append("language", lang);
    f.append("file", new Blob([sound], { type }), "note." + (/mp4|m4a|aac/.test(type) ? "m4a" : /ogg/.test(type) ? "ogg" : /wav/.test(type) ? "wav" : /mpeg/.test(type) ? "mp3" : "webm"));
    r = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", { method: "POST", headers: { Authorization: "Bearer " + process.env.GROQ_API_KEY }, body: f });
    t = await r.text();
    if (r.status !== 429) break;
  }
  if (!r.ok) throw new Error("groq " + r.status + " " + t.slice(0, 200));
  const d = JSON.parse(t), seg = d.segments || [];
  return { text: tidy(d), lang: String(d.language || lang || "").toLowerCase().slice(0, 2),
    sure: seg.length ? seg.reduce((n, x) => n + x.avg_logprob, 0) / seg.length : -9, words: d.words || [] };
}

// The service hears one language per recording. So: find the pauses, hear each piece on its own, join the text.
const RATE = 16000;
function readWav(buf) {
  if (buf.length < 46 || buf.toString("latin1", 0, 4) !== "RIFF" || buf.readUInt32LE(24) !== RATE || buf.readUInt16LE(22) !== 1 || buf.readUInt16LE(34) !== 16) return null;
  const n = (buf.length - 44) >> 1, pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) pcm[i] = buf.readInt16LE(44 + i * 2);
  return pcm;
}
function writeWav(pcm) {
  const b = Buffer.alloc(44 + pcm.length * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + pcm.length * 2, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(RATE, 24); b.writeUInt32LE(RATE * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(pcm.length * 2, 40);
  for (let i = 0; i < pcm.length; i++) b.writeInt16LE(pcm[i], 44 + i * 2);
  return b;
}
function pieces(pcm) {
  const F = RATE / 50, db = [];                       // 20 ms steps
  for (let i = 0; i + F <= pcm.length; i += F) { let e = 0; for (let j = i; j < i + F; j++) e += pcm[j] * pcm[j]; db.push(10 * Math.log10(e / F + 1)); }
  if (!db.length) return [];
  const o = db.slice().sort((x, y) => x - y), low = o[Math.floor(o.length * 0.1)], high = o[Math.floor(o.length * 0.95)];
  if (high < 28) return [];                           // nobody spoke
  if (high - low < 9) return [[0, pcm.length]];       // steady noise: no clear pauses
  const on = db.map(v => v > low + (high - low) * 0.35), runs = [];
  for (let i = 0; i < on.length; i++) if (on[i]) { const r = runs[runs.length - 1]; if (r && i - r[1] <= 14) r[1] = i + 1; else runs.push([i, i + 1]); }
  const join = i => { runs[i][1] = runs[i + 1][1]; runs.splice(i + 1, 1); };
  const gap = i => (i < 0 || i + 1 >= runs.length ? 1e9 : runs[i + 1][0] - runs[i][1]);
  for (;;) {                                          // a very short piece belongs with its nearest neighbour
    const k = runs.findIndex(r => r[1] - r[0] < 50);
    if (k < 0 || runs.length < 2) break;
    join(gap(k - 1) <= gap(k) ? k - 1 : k);
  }
  while (runs.length > 5) { let k = 0; for (let i = 1; i < runs.length - 1; i++) if (gap(i) < gap(k)) k = i; join(k); }
  return runs.map(r => [Math.max(0, (r[0] - 10) * F), Math.min(pcm.length, (r[1] + 12) * F)]);
}

async function hear(sound, type) {
  const first = await ask(sound, type, "");
  if ((first.lang === "ar" || first.lang === "en") && first.sure > -0.5) return first;
  const other = await ask(sound, type, first.lang === "ar" ? "en" : "ar").catch(() => null);
  return other && other.text && (!first.text || other.sure > first.sure) ? other : first;
}

async function transcribe(sound, type, log) {
  const pcm = /wav/.test(type) ? readWav(sound) : null;
  if (!pcm) return (await hear(sound, type)).text.slice(0, 1000);
  const got = await Promise.all(pieces(pcm).map(async p => {
    const x = await hear(writeWav(pcm.subarray(p[0], p[1])), "audio/wav");
    if (log) log.push([+(p[0] / RATE).toFixed(1), +(p[1] / RATE).toFixed(1), x.lang, +x.sure.toFixed(2), x.text, x.words.map(w => w.word + "@" + w.start.toFixed(1) + "-" + w.end.toFixed(1)).join(" ")]);
    return x.text;
  }));
  return got.filter(Boolean).join(" ").slice(0, 1000);
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const ready = !!process.env.GROQ_API_KEY;
  if (req.method !== "POST") {
    const kind = String((req.query && req.query.check) || "");
    if (!Object.prototype.hasOwnProperty.call(CLIPS, kind)) return res.status(200).json({ ok: true, ready });
    if (!ready) return res.status(200).json({ ok: false, ready });
    if (!checked[kind]) {
      checked[kind] = { ok: false, reason: "running" };
      const log = [];
      try { checked[kind] = { ok: true, text: await transcribe(CLIPS.wav(kind), "audio/wav", log), log }; }
      catch (e) { console.error("transcribe check:", String(e.message || e)); const why = String(e.message || e).slice(0, 60); delete checked[kind]; return res.status(200).json({ ok: false, reason: why }); }
    }
    return res.status(200).json(checked[kind]);
  }
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  body = body || {};
  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const type = String(body.type || "").split(";")[0].trim();
  const audio = body.audio;
  if (!token || !body.booking || typeof audio !== "string" || !audio) return res.status(400).json({ error: "missing" });
  if (!/^audio\/(webm|mp4|ogg|mpeg|wav|aac|x-m4a)$/.test(type)) return res.status(400).json({ error: "type" });
  if (audio.length > MAX_B64) return res.status(413).json({ error: "too long" });
  if (!ready) return res.status(503).json({ error: "not set up" });
  try {
    if (!(await allowed(token, body.booking))) return res.status(403).json({ error: "not allowed" });
    return res.status(200).json({ text: await transcribe(Buffer.from(audio, "base64"), type) });
  } catch (e) {
    console.error("transcribe:", String(e.message || e));   // the reason, for Vercel's logs; never the sound
    return res.status(502).json({ error: "failed" });
  }
};
