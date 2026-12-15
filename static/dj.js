// Decks: two decks and a mixer for practising mixes with the set crate.
// Audio comes through the vote server's /audio pass-through (Bandcamp's links don't allow
// processing), is downloaded whole (for the waveform and instant seeking), and plays through
// Web Audio: trim -> 3-band EQ -> channel fader -> crossfader -> master (-> recorder).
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

  // --- Audio graph (made on the first tap: browsers only allow sound after one) ---------
  let ctx = null, master = null, recDest = null;
  function audio() {
    if (ctx) { if (ctx.state === "suspended") ctx.resume(); return ctx; }
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    master = ctx.createGain();
    master.connect(ctx.destination);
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
        b.addEventListener("click", () => d.load(id));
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
      <canvas class="d-zoom" height="90"></canvas>
      <canvas class="d-wave" height="44"></canvas>
      <div class="d-time"><span class="d-pos">0:00</span><span class="d-left"></span></div>
      <div class="d-controls">
        <button type="button" class="btn d-cue">CUE</button>
        <button type="button" class="btn d-play" aria-label="Play">▶</button>
        <button type="button" class="btn d-nudge" data-n="-1" aria-label="Nudge back">◀◀</button>
        <button type="button" class="btn d-nudge" data-n="1" aria-label="Nudge forward">▶▶</button>
        <button type="button" class="btn d-sync">SYNC</button>
        <button type="button" class="btn d-lock" aria-pressed="true">KEYLOCK</button>
      </div>
      <label class="d-tempo">TEMPO <input type="range" min="-8" max="8" step="0.02" value="0" aria-label="Tempo">
        <button type="button" class="d-pct" aria-label="Tempo: tap to reset">0.00%</button></label>`;
    const $ = (s) => box.querySelector(s);
    const media = new Audio();
    media.preload = "auto";
    media.preservesPitch = true;
    media.webkitPreservesPitch = true;
    let id = null, bpm = 0, camelot = "", peaks = null, overview = null, cue = 0, nudge = 0, url = null;
    let trim, low, mid, high, fader, xf, meter, meterBuf;
    const tempo = $(".d-tempo input");

    const d = {
      letter, media,
      get id() { return id; },
      playing: () => !media.paused,
      key: () => camelot,
      rate: () => 1 + Number(tempo.value) / 100,
      bpmNow: () => (bpm ? bpm * d.rate() : 0),
      level: () => (xf ? xf.gain.value * fader.gain.value : 0),
      wire() {
        const src = ctx.createMediaElementSource(media);
        trim = ctx.createGain();
        low = ctx.createBiquadFilter(); low.type = "lowshelf"; low.frequency.value = 250;
        mid = ctx.createBiquadFilter(); mid.type = "peaking"; mid.frequency.value = 1000; mid.Q.value = 0.7;
        high = ctx.createBiquadFilter(); high.type = "highshelf"; high.frequency.value = 4000;
        fader = ctx.createGain();
        xf = ctx.createGain();
        meter = ctx.createAnalyser(); meter.fftSize = 1024;
        meterBuf = new Float32Array(meter.fftSize);
        src.connect(trim); trim.connect(low); low.connect(mid); mid.connect(high); high.connect(fader);
        fader.connect(meter); fader.connect(xf); xf.connect(master);
        d.eq = { trim, low, mid, high, fader, xf };
      },
      meterLevel() {
        if (!meter) return 0;
        meter.getFloatTimeDomainData(meterBuf);
        let peak = 0;
        for (let i = 0; i < meterBuf.length; i++) peak = Math.max(peak, Math.abs(meterBuf[i]));
        return peak;
      },
      async load(newId) {
        audio();
        const t = crate[newId], a = info[newId] || {};
        media.pause();
        id = newId; bpm = a.bpm || 0; camelot = a.camelot || ""; peaks = null; overview = null; cue = 0;
        $(".d-title").textContent = t.title;
        $(".d-artist").textContent = t.artist + " · loading…";
        paintBpm();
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
          $(".d-artist").textContent = t.artist + " · drawing waveform…";
          const buf = await ctx.decodeAudioData(bytes.slice(0));
          if (id !== newId) return;
          makePeaks(buf);
          $(".d-artist").textContent = t.artist;
        } catch (e) {
          $(".d-artist").textContent = t.artist + " · couldn't load: " + e.message;
        }
        renderLib();
      },
      draw,
    };

    function paintBpm() {
      $(".d-bpm-n").textContent = bpm ? (bpm * d.rate()).toFixed(1) : "—";
      $(".d-key").textContent = camelot;
      const pct = Number(tempo.value);
      $(".d-pct").textContent = (pct > 0 ? "+" : "") + pct.toFixed(2) + "%";
    }
    function setRate() {
      media.playbackRate = d.rate() * (1 + nudge);
      paintBpm();
    }
    tempo.addEventListener("input", setRate);
    $(".d-pct").addEventListener("click", () => { tempo.value = 0; setRate(); });

    // Peaks: 150 a second for the close-up, and one per pixel for the whole track.
    function makePeaks(buf) {
      const ch = buf.getChannelData(0), ch2 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : ch;
      const per = Math.floor(buf.sampleRate / 150);
      peaks = new Float32Array(Math.ceil(ch.length / per));
      for (let i = 0; i < peaks.length; i++) {
        let m = 0;
        for (let j = i * per, end = Math.min(ch.length, j + per); j < end; j += 4) m = Math.max(m, Math.abs(ch[j]), Math.abs(ch2[j]));
        peaks[i] = m;
      }
      peaks.rate = 150;
      overview = null;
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
      const fg = colour("--text"), accent = colour("--accent"), muted = colour("--line");
      // Whole track, with the playhead and the cue point.
      const w = wave.getContext("2d");
      if (peaks && (!overview || resized)) {
        overview = document.createElement("canvas");
        overview.width = wave.width; overview.height = wave.height;
        const o = overview.getContext("2d");
        o.fillStyle = fg;
        const step = peaks.length / wave.width;
        for (let x = 0; x < wave.width; x++) {
          let m = 0;
          for (let i = Math.floor(x * step); i < Math.floor((x + 1) * step); i++) m = Math.max(m, peaks[i] || 0);
          const h = Math.max(1, m * wave.height);
          o.fillRect(x, (wave.height - h) / 2, 1, h);
        }
      }
      w.clearRect(0, 0, wave.width, wave.height);
      if (overview) {
        w.globalAlpha = 0.35; w.drawImage(overview, 0, 0); w.globalAlpha = 1;
        if (dur) {
          const px = (now / dur) * wave.width;
          w.save(); w.beginPath(); w.rect(0, 0, px, wave.height); w.clip(); w.drawImage(overview, 0, 0); w.restore();
          w.fillStyle = accent; w.fillRect(px - 1, 0, 2, wave.height);
          w.fillStyle = "#e11d48"; w.fillRect((cue / dur) * wave.width - 1, 0, 2, wave.height);
        }
      }
      // Close-up: 6 seconds around the playhead, for cueing and beatmatching by eye.
      const z = zoom.getContext("2d");
      z.clearRect(0, 0, zoom.width, zoom.height);
      if (peaks) {
        const span = 6, start = now - span / 2;
        z.fillStyle = fg;
        for (let x = 0; x < zoom.width; x++) {
          const t = start + (x / zoom.width) * span;
          const m = t < 0 ? 0 : peaks[Math.floor(t * peaks.rate)] || 0;
          const h = Math.max(1, m * zoom.height * 0.95);
          z.fillRect(x, (zoom.height - h) / 2, 1, h);
        }
        if (bpm) { // beat ticks from the analysed tempo (rough: the analysis has no first-beat position)
          z.fillStyle = muted;
          const beat = 60 / bpm;
          for (let t = Math.ceil(start / beat) * beat; t < start + span; t += beat) z.fillRect(((t - start) / span) * zoom.width, 0, 1, 8);
        }
        const cx = ((cue - start) / span) * zoom.width;
        if (cx >= 0 && cx <= zoom.width) { z.fillStyle = "#e11d48"; z.fillRect(cx - 1, 0, 2, zoom.height); }
        z.fillStyle = accent; z.fillRect(zoom.width / 2 - 1, 0, 3, zoom.height);
      }
      $(".d-pos").textContent = clock(now);
      $(".d-left").textContent = dur ? clock(now - dur) : "";
      $(".d-play").textContent = media.paused ? "▶" : "❚❚";
      $(".d-play").classList.toggle("on", !media.paused);
    }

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

    $(".d-play").addEventListener("click", () => {
      audio();
      if (!media.src) return;
      if (media.paused) media.play().catch(() => {}); else media.pause();
    });
    // CUE: stopped -> sets the cue point here; playing -> back to the cue point and stop.
    $(".d-cue").addEventListener("click", () => {
      if (!media.src) return;
      if (media.paused) cue = media.currentTime;
      else { media.pause(); media.currentTime = cue; }
    });
    box.querySelectorAll(".d-nudge").forEach((b) => {
      const on = (e) => { e.preventDefault(); nudge = 0.04 * Number(b.dataset.n); setRate(); };
      const off = () => { nudge = 0; setRate(); };
      b.addEventListener("pointerdown", on);
      ["pointerup", "pointerleave", "pointercancel"].forEach((ev) => b.addEventListener(ev, off));
    });
    $(".d-lock").addEventListener("click", (e) => {
      const on = e.currentTarget.getAttribute("aria-pressed") !== "true";
      e.currentTarget.setAttribute("aria-pressed", String(on));
      media.preservesPitch = on; media.webkitPreservesPitch = on;
    });
    $(".d-sync").addEventListener("click", () => {
      const other = decks.find((x) => x !== d);
      if (!bpm || !other.bpmNow()) { say("Sync needs the tempo of both tracks (it's worked out within an hour of adding a track)."); return; }
      let target = other.bpmNow();
      if (target / bpm > 1.5) target /= 2; else if (bpm / target > 1.5) target *= 2; // half / double time
      const pct = (target / bpm - 1) * 100;
      if (Math.abs(pct) > 16) { say("Too far apart to sync (" + pct.toFixed(1) + "%)."); return; }
      const range = Math.abs(pct) > 8 ? 16 : 8;
      tempo.min = -range; tempo.max = range;
      tempo.value = pct.toFixed(2);
      setRate();
      say("Deck " + letter + " synced to " + target.toFixed(1) + " BPM. Line the beats up with ◀◀ ▶▶ by ear.");
    });
    media.addEventListener("ended", renderLib);
    media.addEventListener("play", renderLib);
    return d;
  }

  const decks = Array.from(root.querySelectorAll(".deck")).map(Deck);

  // --- Mixer ----------------------------------------------------------------------------
  const mixer = root.querySelector(".mixer");
  const strip = (d) => `
    <div class="mix-ch" data-ch="${d.letter}">
      <span class="ch-name">${d.letter}</span>
      ${["GAIN", "HI", "MID", "LOW"].map((k) => `
        <label class="knob"><span>${k}</span><input type="range" data-eq="${k}" min="${k === "GAIN" ? -12 : -26}" max="${k === "GAIN" ? 12 : 6}" step="0.5" value="0" aria-label="${d.letter} ${k}">
        ${k === "GAIN" ? "" : `<button type="button" class="kill" data-kill="${k}" aria-pressed="false">KILL</button>`}</label>`).join("")}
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
      if (!d.eq) return;
      ch.querySelectorAll("input[data-eq]").forEach((r) => {
        const k = r.dataset.eq, v = Number(r.value);
        if (k === "GAIN") d.eq.trim.gain.value = dbToGain(v);
        else d.eq[{ HI: "high", MID: "mid", LOW: "low" }[k]].gain.value = kills[k] ? -40 : v;
      });
      d.eq.fader.gain.value = Number(ch.querySelector(".fader").value);
    };
    ch.addEventListener("input", () => { audio(); apply(); });
    ch.querySelectorAll("input[data-eq]").forEach((r) => r.addEventListener("dblclick", () => { r.value = 0; apply(); }));
    ch.querySelectorAll(".kill").forEach((b) => b.addEventListener("click", () => {
      audio();
      kills[b.dataset.kill] = !kills[b.dataset.kill];
      b.setAttribute("aria-pressed", String(kills[b.dataset.kill]));
      apply();
    }));
    d.applyMixer = apply;
  });
  const xfInput = document.getElementById("dj-xf"), masterInput = document.getElementById("dj-master");
  function applyCrossfader() { // constant power: no dip in the middle
    const x = (Number(xfInput.value) + 1) / 2;
    decks.forEach((d, i) => {
      if (d.eq) d.eq.xf.gain.value = i === 0 ? Math.cos(x * Math.PI / 2) : Math.sin(x * Math.PI / 2);
      if (d.applyMixer) d.applyMixer();
    });
  }
  function applyMaster() { if (master) master.gain.value = Number(masterInput.value); }
  xfInput.addEventListener("input", () => { audio(); applyCrossfader(); });
  xfInput.addEventListener("dblclick", () => { xfInput.value = 0; applyCrossfader(); });
  masterInput.addEventListener("input", () => { audio(); applyMaster(); });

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

  // --- Animation: waveforms, meters, record time -----------------------------------------
  function frame() {
    decks.forEach((d) => {
      d.draw();
      const ch = mixer.querySelector(`[data-ch="${d.letter}"] .meter i`);
      const lv = d.meterLevel();
      ch.style.height = Math.min(100, lv * 100) + "%";
      ch.classList.toggle("hot", lv > 0.98);
    });
    if (recorder) recBtn.textContent = "■ Stop recording " + clock((Date.now() - recStart) / 1000);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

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
