// Decks: encodes the recorded mix to MP3 (320 kbps CBR) in the background, so the file shows its length and
// skips in any player. Uses LAME (lamejs 1.2.1, LGPL-3.0, unmodified: lame.min.js; https://lame.sourceforge.io,
// licence in LAME-LICENSE.txt).
/* global lamejs */
importScripts("lame.min.js");
let enc = null, parts = [], frames = 0, rate = 48000;
const toInt16 = (f) => {
  const out = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) { const v = Math.max(-1, Math.min(1, f[i])); out[i] = v < 0 ? v * 0x8000 : v * 0x7fff; }
  return out;
};
onmessage = (e) => {
  const m = e.data;
  if (m.t === "start") { rate = m.rate; enc = new lamejs.Mp3Encoder(2, rate, 320); parts = []; frames = 0; return; }
  if (!enc) return;
  if (m.t === "pcm") {
    frames += m.l.length;
    const out = enc.encodeBuffer(toInt16(m.l), toInt16(m.r));
    if (out.length) parts.push(new Uint8Array(out));
    return;
  }
  if (m.t === "stop") {
    const end = enc.flush();
    if (end.length) parts.push(new Uint8Array(end));
    postMessage({ t: "done", blob: new Blob(parts, { type: "audio/mpeg" }), seconds: frames / rate });
    enc = null; parts = [];
  }
};
