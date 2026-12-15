// Decks: two decks and a mixer for practising mixes with the set crate.
// Audio comes through the vote server's /audio pass-through (Bandcamp's links don't allow
// processing), is downloaded whole (for the waveform and instant seeking), and plays through
// Web Audio: trim (auto gain x GAIN) -> 3-band EQ -> filter -> echo -> channel fader ->
// crossfader -> master (-> recorder).
// The beat grid (BPM and first-beat offset) comes from the hourly analysis of the crate.
(function () {
  "use strict";
  const root = document.querySelector("main.dj");
  if (!root) return;
  const worker = (document.body.dataset.worker || "").replace(/\/$/, "");
  const pin = localStorage.getItem("vote-pin");
  const status = document.getElementById("vote-status");
  const say = (t) => { if (status) status.textContent = t; };
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const clock = (t) => (t < 0 ? "-" : "") + Math.floor(Math.abs(t) / 60) + ":" + String(Math.floor(Math.abs(t) % 60)).padStart(2, "0");
  const call = (path) => fetch(worker + path, { headers: { Authorization: "Bearer " + pin } })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error("http " + r.status))));
  const wrap = (x) => x - Math.round(x); // a phase difference in beats, -0.5..0.5
  const CUE_COLOURS = ["#e11d48", "#f59e0b", "#10b981", "#3b82f6"];
  // Waveform colours by brightness: bass red, mids orange/yellow, highs blue (32 steps).
  const PALETTE = Array.from({ length: 32 }, (_, i) => {
    const t = i / 31;
    const stops = [[230, 57, 70], [244, 162, 97], [233, 216, 166], [72, 149, 239]];
    const pos = t * (stops.length - 1), k = Math.min(stops.length - 2, Math.floor(pos)), f = pos - k;
    const c = stops[k].map((v, j) => Math.round(v + (stops[k + 1][j] - v) * f));
    return `rgb(${c[0]},${c[1]},${c[2]})`;
  });

  // --- Audio graph (made on the first tap: browsers only allow sound after one) ---------
  let ctx = null, master = null, recDest = null;
  function audio() {
    if (ctx) { if (ctx.state === "suspended") ctx.resume(); return ctx; }
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    master = ctx.createGain();
    const room = window.SoundEQ && window.SoundEQ.load();
    if (room && room.on && room.decks) { // the Settings EQ on the Decks' output too (the recording stays without it)
      const eq = window.SoundEQ.chain(ctx);
      master.connect(eq.input); eq.output.connect(ctx.destination);
      window.addEventListener("storage", (e) => { if (e.key === "sound-eq") eq.update(window.SoundEQ.load()); });
    } else master.connect(ctx.destination);
    if (ctx.createMediaStreamDestination) { recDest = ctx.createMediaStreamDestination(); master.connect(recDest); }
    decks.forEach((d) => d.wire());
    applyCrossfader();
    applyMaster();
    return ctx;
  }

  // --- Library: the set crate, its sets and the tempo/key analysis ---------------------
  let crate = {}, lists = {}, info = {};
  const libBox = document.getElementById("dj-tracks");
  const source = document.getElementById("dj-source");
  const find = document.getElementById("dj-find");

  function keysMix(c1, c2) {
    if (!c1 || !c2) return false;
    const n1 = parseInt(c1, 10), n2 = parseInt(c2, 10);
    const step = Math.min((n1 - n2 + 12) % 12, (n2 - n1 + 12) % 12);
    return step === 0 || (step === 1 && c1.slice(-1) === c2.slice(-1));
  }

  function renderLib() {
    const q = (find.value || "").toLowerCase();
    let ids = source.value && lists[source.value] ? lists[source.value].tracks.filter((x) => crate[x])
      : Object.keys(crate).sort((x, y) => ((info[x] || {}).bpm || 999) - ((info[y] || {}).bpm || 999));
    if (q) ids = ids.filter((x) => (crate[x].title + " " + crate[x].artist).toLowerCase().includes(q));
    // Mark what mixes with the deck that's playing and loudest on the crossfader.
    const live = decks.filter((d) => d.playing()).sort((d1, d2) => d2.level() - d1.level())[0];
    libBox.innerHTML = "";
    if (!ids.length) {
      libBox.appendChild(el("p", "none", Object.keys(crate).length ? "No tracks here." :
        "Your Set crate is empty: tap + Set in the player on any Bandcamp record to add tracks."));
      return;
    }
    ids.forEach((id) => {
      const t = crate[id], a = info[id] || {};
      const row = el("div", "dj-track");
      if (decks.some((d) => d.id === id)) row.classList.add("loaded");
      if (live && live.id !== id && a.bpm && live.bpmNow() && keysMix(live.key(), a.camelot) &&
          Math.abs(a.bpm - live.bpmNow()) / live.bpmNow() <= 0.06) row.classList.add("fits");
      const names = el("div", "dj-names");
      names.appendChild(el("strong", "", t.title));
      names.appendChild(el("span", "", t.artist));
      row.appendChild(names);
      row.appendChild(el("span", "dj-meta", a.bpm ? Math.round(a.bpm) + " · " + a.camelot : "…"));
      decks.forEach((d) => {
        const b = el("button", "btn dj-load", d.letter);
        b.type = "button";
        b.setAttribute("aria-label", "Load on deck " + d.letter);
        b.addEventListener("click", () => {
          if (d.playing() && !confirm("Deck " + d.letter + " is playing. Load this track over it?")) return;
          d.load(id);
        });
        row.appendChild(b);
      });
      libBox.appendChild(row);
    });
  }

  // --- A deck ---------------------------------------------------------------------------
  function Deck(box) {
    const letter = box.dataset.deck.toUpperCase();
    box.innerHTML = `
      <div class="deck-head"><span class="deck-letter">${letter}</span>
        <div class="deck-names"><strong class="d-title">Load a track below</strong><span class="d-artist"></span></div>
        <div class="d-bpm"><span class="d-bpm-n">—</span><small>BPM</small><span class="d-key"></span></div></div>
      <canvas class="d-zoom" height="96"></canvas>
      <div class="d-phase" title="Beat phase against the other deck"><i></i></div>
      <canvas class="d-wave" height="44"></canvas>
      <div class="d-time"><span class="d-pos">0:00</span><span class="d-gain"></span><span class="d-left"></span></div>
      <div class="d-controls">
        <button type="button" class="btn d-cue">CUE</button>
        <button type="button" class="btn d-play" aria-label="Play">▶</button>
        <button type="button" class="btn d-sync">SYNC</button>
        <button type="button" class="btn d-nudge" data-n="-1" aria-label="Nudge back (hold)">◀◀</button>
        <button type="button" class="btn d-nudge" data-n="1" aria-label="Nudge forward (hold)">▶▶</button>
        <button type="button" class="btn d-lock" aria-pressed="true">KEYLOCK</button>
      </div>
      <div class="d-pads">${CUE_COLOURS.map((c, i) => `<button type="button" class="pad" data-cue="${i}" style="--pad:${c}" aria-label="Hot cue ${i + 1}">${i + 1}</button>`).join("")}</div>
      <div class="d-loops">
        <span class="row-label">LOOP</span>
        ${[1, 2, 4, 8, 16].map((n) => `<button type="button" class="btn loop" data-beats="${n}">${n}</button>`).join("")}
        <button type="button" class="btn loop-size" data-f="0.5" aria-label="Halve the loop">½</button>
        <button type="button" class="btn loop-size" data-f="2" aria-label="Double the loop">×2</button>
        <span class="row-label">JUMP</span>
        <button type="button" class="btn jump" data-beats="-8">−8</button>
        <button type="button" class="btn jump" data-beats="8">+8</button>
      </div>
      <label class="d-tempo">TEMPO <input type="range" min="-8" max="8" step="0.02" value="0" aria-label="Tempo">
        <button type="button" class="d-pct" aria-label="Tempo: tap to reset">0.00%</button></label>`;
    const $ = (s) => box.querySelector(s);
    const media = new Audio();
    media.preload = "auto";
    media.preservesPitch = true;
    media.webkitPreservesPitch = true;
    let id = null, bpm = 0, grid = null, camelot = "", peaks = null, overview = null, cue = 0, nudge = 0, url = null;
    let autoGain = 1, hot = [null, null, null, null], loop = null;
    const nodes = {};
    let meterBuf = null;
    const tempo = $(".d-tempo input");
    const period = () => (bpm ? 60 / bpm : 0);              // one beat, in track time
    const hasGrid = () => bpm && grid !== null && grid !== undefined;
    const phaseAt = (t) => (hasGrid() ? (t - grid) / period() : 0);  // beats since the grid's first beat
    const snap = (t, how) => {                              // the beat nearest t (or the one before)
      if (!hasGrid()) return t;
      const b = (how === "floor" ? Math.floor : Math.round)(phaseAt(t) + 1e-6);
      return Math.max(0, grid + b * period());
    };

    const d = {
      letter, media, nodes,
      get id() { return id; },
      playing: () => !media.paused,
      key: () => camelot,
      rate: () => 1 + Number(tempo.value) / 100,
      bpmNow: () => (bpm ? bpm * d.rate() : 0),
      beatPhase: () => phaseAt(media.currentTime || 0),
      hasGrid,
      level: () => (nodes.xf ? nodes.xf.gain.value * nodes.fader.gain.value : 0),
      wire() {
        const src = ctx.createMediaElementSource(media);
        nodes.trim = ctx.createGain();
        nodes.low = ctx.createBiquadFilter(); nodes.low.type = "lowshelf"; nodes.low.frequency.value = 250;
        nodes.mid = ctx.createBiquadFilter(); nodes.mid.type = "peaking"; nodes.mid.frequency.value = 1000; nodes.mid.Q.value = 0.7;
        nodes.high = ctx.createBiquadFilter(); nodes.high.type = "highshelf"; nodes.high.frequency.value = 4000;
        nodes.filter = ctx.createBiquadFilter(); nodes.filter.type = "lowpass"; nodes.filter.frequency.value = 22000; nodes.filter.Q.value = 1;
        nodes.delay = ctx.createDelay(4); nodes.feedback = ctx.createGain(); nodes.wet = ctx.createGain(); nodes.wet.gain.value = 0;
        nodes.fader = ctx.createGain();
        nodes.xf = ctx.createGain();
        nodes.meter = ctx.createAnalyser(); nodes.meter.fftSize = 1024;
        meterBuf = new Float32Array(1024);
        src.connect(nodes.trim); nodes.trim.connect(nodes.low); nodes.low.connect(nodes.mid); nodes.mid.connect(nodes.high);
        nodes.high.connect(nodes.filter);
        nodes.filter.connect(nodes.fader);                                   // dry
        nodes.filter.connect(nodes.delay); nodes.delay.connect(nodes.wet); nodes.wet.connect(nodes.fader);  // echo
        nodes.delay.connect(nodes.feedback); nodes.feedback.connect(nodes.delay);
        nodes.fader.connect(nodes.meter); nodes.fader.connect(nodes.xf); nodes.xf.connect(master);
      },
      autoGain: () => autoGain,
      echoTime: (beats) => (bpm ? (beats * period()) / d.rate() : 0.375 * beats),
      meterLevel() {
        if (!nodes.meter) return 0;
        nodes.meter.getFloatTimeDomainData(meterBuf);
        let peak = 0;
        for (let i = 0; i < meterBuf.length; i++) peak = Math.max(peak, Math.abs(meterBuf[i]));
        return peak;
      },
      async load(newId) {
        audio();
        const t = crate[newId], a = info[newId] || {};
        media.pause();
        id = newId; bpm = a.bpm || 0; grid = a.grid; camelot = a.camelot || ""; peaks = null; overview = null;
        cue = 0; loop = null; autoGain = 1;
        hot = JSON.parse(localStorage.getItem("dj-cues:" + newId) || "[null,null,null,null]");
        if (d.onLoad) d.onLoad();
        $(".d-title").textContent = t.title;
        $(".d-artist").textContent = t.artist + " · loading…";
        paintBpm(); paintPads(); paintLoop();
        try {
          const ref = newId.split(":").slice(0, 3).join(":"), n = Number(newId.split(":")[3]);
          const data = await fetch(worker + "/tracks?ref=" + encodeURIComponent(ref)).then((r) => r.json());
          const track = (data.tracks || [])[n];
          if (!track) throw new Error("this track can't be streamed");
          const res = await fetch(worker + "/audio?u=" + encodeURIComponent(track.url));
          if (!res.ok) throw new Error("audio " + res.status + " (has the vote server been updated?)");
          const bytes = await res.arrayBuffer();
          if (id !== newId) return; // another track was loaded meanwhile
          if (url) URL.revokeObjectURL(url);
          url = URL.createObjectURL(new Blob([bytes], { type: "audio/mpeg" }));
          media.src = url;
          media.playbackRate = d.rate();
          if (hasGrid()) cue = snap(0.05, "round"); // first beat
          $(".d-artist").textContent = t.artist + " · drawing waveform…";
          const buf = await ctx.decodeAudioData(bytes.slice(0));
          if (id !== newId) return;
          analyse(buf);
          $(".d-artist").textContent = t.artist + (hasGrid() ? "" : " · no beat grid yet (in the next hourly update)");
        } catch (e) {
          $(".d-artist").textContent = t.artist + " · couldn't load: " + e.message;
        }
        renderLib();
      },
      draw,
      tick,
      cueButton, playButton, hotCue, nudgeOn, nudgeOff,
    };

    function paintBpm() {
      $(".d-bpm-n").textContent = bpm ? (bpm * d.rate()).toFixed(1) : "—";
      $(".d-key").textContent = camelot;
      const pct = Number(tempo.value);
      $(".d-pct").textContent = (pct > 0 ? "+" : "") + pct.toFixed(2) + "%";
      if (d.onTempo) d.onTempo();
    }
    function setRate() {
      media.playbackRate = d.rate() * (1 + nudge);
      paintBpm();
    }
    tempo.addEventListener("input", setRate);
    $(".d-pct").addEventListener("click", () => { tempo.value = 0; setRate(); });

    // Peaks (150 a second) with a brightness value for colour, and auto gain from the loudness.
    function analyse(buf) {
      const ch = buf.getChannelData(0), ch2 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : ch;
      const per = Math.floor(buf.sampleRate / 150);
      peaks = new Float32Array(Math.ceil(ch.length / per));
      peaks.colour = new Uint8Array(peaks.length);
      let sum = 0, count = 0;
      for (let i = 0; i < peaks.length; i++) {
        let m = 0, crossings = 0, prev = 0;
        for (let j = i * per, end = Math.min(ch.length, j + per); j < end; j += 2) {
          const v = (ch[j] + ch2[j]) / 2;
          m = Math.max(m, Math.abs(v));
          if ((v >= 0) !== (prev >= 0)) crossings++;
          prev = v;
          sum += v * v; count++;
        }
        peaks[i] = m;
        const bright = Math.min(1, Math.max(0, (crossings / (per / 2) - 0.01) / 0.14));
        peaks.colour[i] = Math.round(bright * 31);
      }
      peaks.rate = 150;
      overview = null;
      const rms = Math.sqrt(sum / Math.max(1, count));
      autoGain = rms ? Math.min(2.5, Math.max(0.3, 0.2 / rms)) : 1; // aim for about -14 dBFS
      $(".d-gain").textContent = "auto gain " + (20 * Math.log10(autoGain) >= 0 ? "+" : "") + (20 * Math.log10(autoGain)).toFixed(1) + " dB";
      if (d.applyMixer) d.applyMixer();
    }

    function sizeCanvas(c) {
      const w = Math.round(c.clientWidth * (window.devicePixelRatio || 1));
      const h = Math.round(c.clientHeight * (window.devicePixelRatio || 1));
      if (c.width !== w || c.height !== h) { c.width = w; c.height = h; return true; }
      return false;
    }
    const colour = (name) => getComputedStyle(document.body).getPropertyValue(name).trim() || "#888";

    function draw() {
      const zoom = $(".d-zoom"), wave = $(".d-wave");
      const resized = sizeCanvas(zoom) | sizeCanvas(wave);
      const now = media.currentTime || 0, dur = media.duration || 0;
      const accent = colour("--accent"), muted = colour("--muted");
      // Whole track, coloured, with the playhead, cue, hot cues and loop.
      const w = wave.getContext("2d");
      if (peaks && (!overview || resized)) {
        overview = document.createElement("canvas");
        overview.width = wave.width; overview.height = wave.height;
        const o = overview.getContext("2d");
        const step = peaks.length / wave.width;
        for (let x = 0; x < wave.width; x++) {
          let m = 0, c = 0, n = 0;
          for (let i = Math.floor(x * step); i < Math.floor((x + 1) * step); i++) { m = Math.max(m, peaks[i] || 0); c += peaks.colour[i] || 0; n++; }
          o.fillStyle = PALETTE[n ? Math.round(c / n) : 0];
          const h = Math.max(1, m * wave.height);
          o.fillRect(x, (wave.height - h) / 2, 1, h);
        }
      }
      w.clearRect(0, 0, wave.width, wave.height);
      if (overview && dur) {
        const px = (now / dur) * wave.width;
        w.globalAlpha = 0.4; w.drawImage(overview, 0, 0); w.globalAlpha = 1;
        w.save(); w.beginPath(); w.rect(px, 0, wave.width - px, wave.height); w.clip(); w.drawImage(overview, 0, 0); w.restore();
        if (loop) { w.fillStyle = "rgba(16,185,129,0.3)"; w.fillRect((loop.start / dur) * wave.width, 0, Math.max(2, ((loop.end - loop.start) / dur) * wave.width), wave.height); }
        hot.forEach((h, i) => { if (h !== null) { w.fillStyle = CUE_COLOURS[i]; w.fillRect((h / dur) * wave.width - 1, 0, 3, wave.height); } });
        w.fillStyle = "#e11d48"; w.fillRect((cue / dur) * wave.width - 1, wave.height - 6, 3, 6);
        w.fillStyle = accent; w.fillRect(px - 1, 0, 2, wave.height);
      }
      // Close-up: 6 seconds around the playhead, coloured, with the beat grid.
      const z = zoom.getContext("2d");
      z.clearRect(0, 0, zoom.width, zoom.height);
      if (peaks) {
        const span = 6, start = now - span / 2, W = zoom.width, H = zoom.height;
        if (loop) { z.fillStyle = "rgba(16,185,129,0.22)"; z.fillRect(((loop.start - start) / span) * W, 0, ((loop.end - loop.start) / span) * W, H); }
        for (let x = 0; x < W; x++) {
          const t = start + (x / W) * span;
          if (t < 0) continue;
          const i = Math.floor(t * peaks.rate);
          const m = peaks[i] || 0;
          z.fillStyle = PALETTE[peaks.colour[i] || 0];
          const h = Math.max(1, m * H * 0.95);
          z.fillRect(x, (H - h) / 2, 1, h);
        }
        if (hasGrid()) {
          const p = period();
          for (let b = Math.ceil((start - grid) / p); grid + b * p < start + span; b++) {
            const x = ((grid + b * p - start) / span) * W;
            const bar = ((b % 4) + 4) % 4 === 0;
            z.fillStyle = bar ? colour("--text") : muted;
            z.fillRect(x, 0, bar ? 2 : 1, bar ? 14 : 8);
            z.fillRect(x, H - (bar ? 14 : 8), bar ? 2 : 1, bar ? 14 : 8);
          }
        }
        hot.forEach((h, i) => {
          if (h === null) return;
          const x = ((h - start) / span) * W;
          if (x >= -4 && x <= W + 4) { z.fillStyle = CUE_COLOURS[i]; z.fillRect(x - 1, 0, 3, H); }
        });
        const cx = ((cue - start) / span) * W;
        if (cx >= 0 && cx <= W) { z.fillStyle = "#e11d48"; z.fillRect(cx - 1, H - 10, 3, 10); }
        z.fillStyle = accent; z.fillRect(W / 2 - 1, 0, 3, H);
      }
      $(".d-pos").textContent = clock(now);
      $(".d-left").textContent = dur ? clock(now - dur) : "";
      $(".d-play").textContent = media.paused ? "▶" : "❚❚";
      $(".d-play").classList.toggle("on", !media.paused);
      // Phase meter: where this deck's beat sits against the other deck's.
      const other = decks.find((x) => x !== d);
      const bar = $(".d-phase i");
      if (other && hasGrid() && other.hasGrid() && d.playing() && other.playing()) {
        const off = wrap(d.beatPhase() - other.beatPhase());
        bar.style.left = (50 + off * 100) + "%";
        bar.className = Math.abs(off) < 0.04 ? "ok" : "";
        bar.hidden = false;
      } else bar.hidden = true;
    }

    // Loops: checked often, so the jump back is tight.
    function tick() {
      if (loop && !media.paused && media.currentTime >= loop.end) media.currentTime = loop.start + (media.currentTime - loop.end);
    }
    media.addEventListener("timeupdate", tick);

    // Tap the whole-track waveform to jump; drag the close-up to move through the track.
    $(".d-wave").addEventListener("pointerdown", (e) => {
      if (!media.duration) return;
      const r = e.currentTarget.getBoundingClientRect();
      media.currentTime = ((e.clientX - r.left) / r.width) * media.duration;
    });
    const zoomEl = $(".d-zoom");
    let dragX = null, wasPlaying = false;
    zoomEl.addEventListener("pointerdown", (e) => {
      if (!media.duration) return;
      dragX = e.clientX; wasPlaying = !media.paused;
      media.pause();
      zoomEl.setPointerCapture(e.pointerId);
    });
    zoomEl.addEventListener("pointermove", (e) => {
      if (dragX === null) return;
      const span = 6, r = zoomEl.getBoundingClientRect();
      media.currentTime = Math.max(0, Math.min(media.duration, media.currentTime - ((e.clientX - dragX) / r.width) * span));
      dragX = e.clientX;
    });
    const endDrag = () => { if (dragX === null) return; dragX = null; if (wasPlaying) media.play(); };
    zoomEl.addEventListener("pointerup", endDrag);
    zoomEl.addEventListener("pointercancel", endDrag);

    function playButton() {
      audio();
      if (!media.src) return;
      if (media.paused) media.play().catch(() => {}); else media.pause();
    }
    // CUE: stopped -> sets the cue point (on the nearest beat); playing -> back to it and stop.
    function cueButton() {
      if (!media.src) return;
      if (media.paused) cue = snap(media.currentTime, "round");
      else { media.pause(); media.currentTime = cue; }
    }
    $(".d-play").addEventListener("click", playButton);
    $(".d-cue").addEventListener("click", cueButton);

    // Hot cues: tap an empty pad to set one on the nearest beat; tap a set pad to jump to it;
    // hold a pad (half a second) to clear it. Kept for each track on this device.
    function saveCues() { if (id) localStorage.setItem("dj-cues:" + id, JSON.stringify(hot)); }
    function paintPads() {
      box.querySelectorAll(".pad").forEach((p) => p.classList.toggle("set", hot[Number(p.dataset.cue)] !== null));
    }
    function hotCue(i, clear) {
      if (!media.src) return;
      if (clear) { hot[i] = null; saveCues(); paintPads(); say("Hot cue " + (i + 1) + " cleared"); return; }
      if (hot[i] === null) { hot[i] = snap(media.currentTime, "round"); saveCues(); paintPads(); }
      else {
        audio();
        media.currentTime = hot[i];
        if (loop && (hot[i] < loop.start || hot[i] >= loop.end)) { loop = null; paintLoop(); }
      }
    }
    box.querySelectorAll(".pad").forEach((p) => {
      let timer = null, held = false;
      p.addEventListener("pointerdown", () => { held = false; timer = setTimeout(() => { held = true; hotCue(Number(p.dataset.cue), true); }, 550); });
      const up = () => { clearTimeout(timer); if (!held) hotCue(Number(p.dataset.cue), false); held = true; };
      p.addEventListener("pointerup", up);
      p.addEventListener("pointerleave", () => { clearTimeout(timer); held = true; });
      p.addEventListener("contextmenu", (e) => e.preventDefault());
    });

    // Loops of 1-16 beats from the beat just played; ½ / ×2 change the length; tap again to end.
    function paintLoop() {
      box.querySelectorAll(".loop").forEach((b) => b.classList.toggle("on", Boolean(loop) && loop.beats === Number(b.dataset.beats)));
    }
    box.querySelectorAll(".loop").forEach((b) => b.addEventListener("click", () => {
      if (!media.src) return;
      const n = Number(b.dataset.beats);
      if (loop && loop.beats === n) { loop = null; paintLoop(); return; }
      if (!hasGrid()) { say("Loops need the beat grid (it comes with the hourly analysis)."); return; }
      const start = loop ? loop.start : snap(media.currentTime, "floor");
      loop = { start, end: start + n * period(), beats: n };
      paintLoop();
    }));
    box.querySelectorAll(".loop-size").forEach((b) => b.addEventListener("click", () => {
      if (!loop) return;
      const n = loop.beats * Number(b.dataset.f);
      if (n < 0.25 || n > 32) return;
      loop = { start: loop.start, end: loop.start + n * period(), beats: n };
      if (media.currentTime >= loop.end) media.currentTime = loop.start;
      paintLoop();
    }));
    box.querySelectorAll(".jump").forEach((b) => b.addEventListener("click", () => {
      if (!media.src) return;
      const by = Number(b.dataset.beats) * (period() || 0.5);
      media.currentTime = Math.max(0, Math.min(media.duration || 0, media.currentTime + by));
      if (loop) { loop = { start: loop.start + by, end: loop.end + by, beats: loop.beats }; }
    }));

    function nudgeOn(dir) { nudge = 0.04 * dir; setRate(); }
    function nudgeOff() { nudge = 0; setRate(); }
    box.querySelectorAll(".d-nudge").forEach((b) => {
      b.addEventListener("pointerdown", (e) => { e.preventDefault(); nudgeOn(Number(b.dataset.n)); });
      ["pointerup", "pointerleave", "pointercancel"].forEach((ev) => b.addEventListener(ev, nudgeOff));
    });
    $(".d-lock").addEventListener("click", (e) => {
      const on = e.currentTarget.getAttribute("aria-pressed") !== "true";
      e.currentTarget.setAttribute("aria-pressed", String(on));
      media.preservesPitch = on; media.webkitPreservesPitch = on;
    });

    // SYNC: match the other deck's tempo (half/double time too) and, with beat grids on both,
    // line the beats up as well.
    $(".d-sync").addEventListener("click", () => {
      const other = decks.find((x) => x !== d);
      if (!bpm || !other.bpmNow()) { say("Sync needs the tempo of both tracks (it's worked out within an hour of adding a track)."); return; }
      let target = other.bpmNow();
      if (target / bpm > 1.5) target /= 2; else if (bpm / target > 1.5) target *= 2;
      const pct = (target / bpm - 1) * 100;
      if (Math.abs(pct) > 16) { say("Too far apart to sync (" + pct.toFixed(1) + "%)."); return; }
      const range = Math.abs(pct) > 8 ? 16 : 8;
      tempo.min = -range; tempo.max = range;
      tempo.value = pct.toFixed(2);
      setRate();
      if (hasGrid() && other.hasGrid() && other.playing() && media.src) {
        const off = wrap(d.beatPhase() - other.beatPhase());
        media.currentTime = Math.max(0, media.currentTime - off * period());
        say("Deck " + letter + " synced to " + target.toFixed(1) + " BPM, beats lined up.");
      } else {
        say("Deck " + letter + " synced to " + target.toFixed(1) + " BPM." + (hasGrid() && other.hasGrid() ? " Press SYNC again once the other deck plays to line the beats up." : " Line the beats up with ◀◀ ▶▶ by ear."));
      }
    });
    media.addEventListener("ended", renderLib);
    media.addEventListener("play", renderLib);
    return d;
  }

  const decks = Array.from(root.querySelectorAll(".deck")).map(Deck);

  // --- Mixer ----------------------------------------------------------------------------
  const mixer = root.querySelector(".mixer");
  const knob = (d, k, min, max, kill) => `
    <label class="knob"><span>${k}</span><input type="range" data-eq="${k}" min="${min}" max="${max}" step="${max <= 1 ? 0.01 : 0.5}" value="0" aria-label="${d.letter} ${k}">
    ${kill ? `<button type="button" class="kill" data-kill="${k}" aria-pressed="false">KILL</button>` : ""}</label>`;
  const strip = (d) => `
    <div class="mix-ch" data-ch="${d.letter}">
      <span class="ch-name">${d.letter}</span>
      ${knob(d, "GAIN", -12, 12)}${knob(d, "HI", -26, 6, true)}${knob(d, "MID", -26, 6, true)}${knob(d, "LOW", -26, 6, true)}
      ${knob(d, "FILTER", -1, 1)}
      <label class="knob"><span>ECHO <select class="echo-beats" aria-label="${d.letter} echo length">
        <option value="0.5">½</option><option value="0.75" selected>¾</option><option value="1">1</option></select></span>
        <input type="range" class="echo" min="0" max="1" step="0.01" value="0" aria-label="${d.letter} echo"></label>
      <div class="ch-bottom"><div class="meter"><i></i></div>
      <input type="range" class="fader" min="0" max="1" step="0.01" value="1" aria-label="${d.letter} fader"></div>
    </div>`;
  mixer.innerHTML = `<div class="mix-chs">${decks.map(strip).join("")}</div>
    <label class="xf"><span>A</span><input type="range" id="dj-xf" min="-1" max="1" step="0.01" value="0" aria-label="Crossfader"><span>B</span></label>
    <label class="master">MASTER <input type="range" id="dj-master" min="0" max="1.2" step="0.01" value="0.9" aria-label="Master volume"></label>`;
  const dbToGain = (db) => Math.pow(10, db / 20);
  decks.forEach((d) => {
    const ch = mixer.querySelector(`[data-ch="${d.letter}"]`);
    const kills = {};
    const apply = () => {
      const n = d.nodes;
      if (!n.trim) return;
      ch.querySelectorAll("input[data-eq]").forEach((r) => {
        const k = r.dataset.eq, v = Number(r.value);
        if (k === "GAIN") n.trim.gain.value = d.autoGain() * dbToGain(v);
        else if (k === "FILTER") {
          // Left: low-pass down to 100 Hz. Right: high-pass up to 8 kHz. Middle: off.
          if (v < -0.02) { n.filter.type = "lowpass"; n.filter.frequency.value = 22000 * Math.pow(100 / 22000, -v); }
          else if (v > 0.02) { n.filter.type = "highpass"; n.filter.frequency.value = 20 * Math.pow(8000 / 20, v); }
          else { n.filter.type = "lowpass"; n.filter.frequency.value = 22000; }
        } else n[{ HI: "high", MID: "mid", LOW: "low" }[k]].gain.value = kills[k] ? -40 : v;
      });
      const echo = Number(ch.querySelector(".echo").value);
      n.wet.gain.value = echo * 0.8;
      n.feedback.gain.value = echo ? 0.3 + echo * 0.35 : 0;
      n.delay.delayTime.value = Math.min(3.9, d.echoTime(Number(ch.querySelector(".echo-beats").value)));
      n.fader.gain.value = Number(ch.querySelector(".fader").value);
    };
    ch.addEventListener("input", () => { audio(); apply(); });
    ch.addEventListener("change", () => { audio(); apply(); });
    ch.querySelectorAll("input[data-eq], .echo").forEach((r) => r.addEventListener("dblclick", () => { r.value = 0; apply(); }));
    ch.querySelectorAll(".kill").forEach((b) => b.addEventListener("click", () => {
      audio();
      kills[b.dataset.kill] = !kills[b.dataset.kill];
      b.setAttribute("aria-pressed", String(kills[b.dataset.kill]));
      apply();
    }));
    d.applyMixer = apply;
    d.onTempo = apply;  // echo follows the tempo
    d.onLoad = apply;
  });
  const xfInput = document.getElementById("dj-xf"), masterInput = document.getElementById("dj-master");
  function applyCrossfader() { // constant power: no dip in the middle
    const x = (Number(xfInput.value) + 1) / 2;
    decks.forEach((d, i) => {
      if (d.nodes.xf) d.nodes.xf.gain.value = i === 0 ? Math.cos(x * Math.PI / 2) : Math.sin(x * Math.PI / 2);
      if (d.applyMixer) d.applyMixer();
    });
  }
  function applyMaster() { if (master) master.gain.value = Number(masterInput.value); }
  xfInput.addEventListener("input", () => { audio(); applyCrossfader(); });
  xfInput.addEventListener("dblclick", () => { xfInput.value = 0; applyCrossfader(); });
  masterInput.addEventListener("input", () => { audio(); applyMaster(); });

  // --- Keyboard (laptop) ------------------------------------------------------------------
  // A: Q cue, W play, 1-4 hot cues (Shift clears), A/S nudge.  B: O cue, P play, 7-0 hot cues,
  // K/L nudge.  Left/right arrows: crossfader.
  const keys = {
    q: () => decks[0].cueButton(), w: () => decks[0].playButton(),
    o: () => decks[1].cueButton(), p: () => decks[1].playButton(),
  };
  const nudgeKeys = { a: [0, -1], s: [0, 1], k: [1, -1], l: [1, 1] };
  const cueKeys = { "1": [0, 0], "2": [0, 1], "3": [0, 2], "4": [0, 3], "7": [1, 0], "8": [1, 1], "9": [1, 2], "0": [1, 3],
    "!": [0, 0], "@": [0, 1], "\"": [0, 1], "£": [0, 2], "#": [0, 2], "$": [0, 3], "&": [1, 0], "*": [1, 1], "(": [1, 2], ")": [1, 3] };
  document.addEventListener("keydown", (e) => {
    if ((e.target.closest && e.target.closest("input[type=search], input[type=text], select")) || e.metaKey || e.ctrlKey || e.repeat && !nudgeKeys[e.key.toLowerCase()]) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (keys[k]) { keys[k](); e.preventDefault(); }
    else if (cueKeys[e.key]) { const [deck, i] = cueKeys[e.key]; audio(); decks[deck].hotCue(i, e.shiftKey); e.preventDefault(); }
    else if (nudgeKeys[k] && !e.repeat) { decks[nudgeKeys[k][0]].nudgeOn(nudgeKeys[k][1]); e.preventDefault(); }
    else if (k === "ArrowLeft" || k === "ArrowRight") {
      xfInput.value = Math.max(-1, Math.min(1, Number(xfInput.value) + (k === "ArrowLeft" ? -0.1 : 0.1)));
      applyCrossfader(); e.preventDefault();
    }
  });
  document.addEventListener("keyup", (e) => {
    const k = e.key.toLowerCase();
    if (nudgeKeys[k]) decks[nudgeKeys[k][0]].nudgeOff();
  });

  // --- Record the mix -------------------------------------------------------------------
  const recBtn = document.getElementById("dj-rec"), recOut = document.getElementById("dj-recout");
  let recorder = null, chunks = [], recStart = 0;
  recBtn.addEventListener("click", () => {
    audio();
    if (!recDest || !window.MediaRecorder) { say("This browser can't record the mix."); return; }
    if (recorder) { recorder.stop(); return; }
    const type = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm"].find((t) => MediaRecorder.isTypeSupported(t)) || "";
    recorder = new MediaRecorder(recDest.stream, type ? { mimeType: type, audioBitsPerSecond: 256000 } : {});
    chunks = [];
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    recorder.onstop = () => {
      const blob = new Blob(chunks, { type: recorder.mimeType });
      const a = el("a", "btn", "⬇ Download mix (" + clock((Date.now() - recStart) / 1000) + ")");
      a.href = URL.createObjectURL(blob);
      a.download = "mix-" + new Date().toISOString().slice(0, 16).replace(/[T:]/g, "-") + (blob.type.includes("mp4") ? ".m4a" : ".webm");
      recOut.innerHTML = "";
      recOut.appendChild(a);
      recorder = null;
      recBtn.textContent = "● Record mix";
      recBtn.classList.remove("rec-on");
    };
    recorder.start(1000);
    recStart = Date.now();
    recBtn.classList.add("rec-on");
  });

  // --- Animation: waveforms, meters, loops, record time -------------------------------------
  function frame() {
    decks.forEach((d) => {
      d.tick();
      d.draw();
      const bar = mixer.querySelector(`[data-ch="${d.letter}"] .meter i`);
      const lv = d.meterLevel();
      bar.style.height = Math.min(100, lv * 100) + "%";
      bar.classList.toggle("hot", lv > 0.98);
    });
    if (recorder) recBtn.textContent = "■ Stop recording " + clock((Date.now() - recStart) / 1000);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  setInterval(() => decks.forEach((d) => d.tick()), 5); // tight loops even between frames

  // --- Start: load the crate --------------------------------------------------------------
  source.addEventListener("change", renderLib);
  find.addEventListener("input", renderLib);
  if (!worker || !pin) {
    libBox.innerHTML = '<p class="none">Enter your PIN first: open <a href="set.html">Set crate</a> and tap it to enter your PIN, then come back.</p>';
    return;
  }
  Promise.all([call("/set"), call("/lists").catch(() => ({})),
    fetch("set-data.json?v=" + Date.now()).then((r) => (r.ok ? r.json() : {})).catch(() => ({}))])
    .then(([c, l, a]) => {
      crate = c; lists = l; info = a;
      Object.entries(lists).sort((x, y) => x[1].name.localeCompare(y[1].name))
        .forEach(([lid, li]) => source.appendChild(new Option(li.name, lid)));
      const chosen = localStorage.getItem("set-list");
      if (chosen && lists[chosen]) source.value = chosen;
      renderLib();
    })
    .catch(() => { libBox.innerHTML = '<p class="none">Couldn\'t load your crate — try again in a moment.</p>'; });
})();
