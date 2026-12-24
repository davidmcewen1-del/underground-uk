// Auto-mix for the radio (loaded on demand into the frame around the pages, beside the site's <audio>, so a mix
// carries on while you move between pages). Tracks come through the vote server's /audio pass-through, are decoded
// whole and played from memory through Web Audio, each deck through the Decks' keylock (keylock-worklet.js), so
// tempo changes keep the pitch. beats.js finds each track's beats and bar 1.
//
// The mix, worked out ahead and handed to the audio clock (so it happens on time even with the iPad's screen off):
// - where: at the end of an 8-bar phrase of the playing track, about Quick 1:30 / Medium 3:00 in, or Full: the last
//   phrase that leaves room for the blend;
// - tempos within 8%: a 16-bar blend, beat-matched beat by beat (each of the new track's beats is timed onto the
//   old one's, so it holds even with live drummers). The new track comes in on bar 1 with its bass cut, the basses
//   swap halfway, the old track fades over the last 4 bars; then the new track drifts back to its own tempo;
// - tempos further apart: a 4-bar fade on the phrase; no beat found: a 6-second fade.
// It behaves like a small <audio> (src, play, pause, currentTime, duration, events) for the player in app.js.
(function () {
  "use strict";
  const shell = window.__siteShell;
  if (!shell || shell.mix) return;
  const worker = (document.body.dataset.worker || "").replace(/\/$/, "");
  const ctx = shell.getCtx();
  const sr = ctx.sampleRate;
  const LENGTH = { quick: 90, medium: 180 };
  const BASS_CUT = -26;                       // dB, the lowshelf on the track whose bass is out
  const setting = (k, d) => { try { return localStorage.getItem(k) || d; } catch (e) { return d; } };
  // Off unless switched on, except on the site owner's devices (as app.js's automixOn).
  const mixDefault = () => { try { return ((localStorage.getItem("vote-user") || "owner") === "owner" || localStorage.getItem("vote-admin") === "1") ? "on" : "off"; } catch (e) { return "off"; } };
  const on = {};
  const emit = (t) => (on[t] || []).slice().forEach((f) => { try { f(); } catch (e) { /* a page that's gone */ } });

  // Keylock: the worklet module, loaded once.
  let keylock = null;
  const ready = (ctx.audioWorklet ? ctx.audioWorklet.addModule(shell.assetUrl("keylock-worklet.js")).then(() => { keylock = true; }) : Promise.resolve())
    .catch(() => { keylock = false; });
  // The keylock's delay when it starts (and stays while the speed is 1), in seconds: see keylock-worklet.js.
  const k44 = sr / 44100;
  const FRESH_LAG = (Math.round(256 * k44) + Math.round(384 * k44) + 64 + (Math.round(880 * k44) >> 1)) / sr;

  function output() { // through the Sound EQ (Settings) when it's on
    try {
      if (window.SoundEQ && window.SoundEQ.load().on) { const ch = shell.startEq(); if (ch && ch.ctx === ctx) return ch.input; }
    } catch (e) { /* no EQ */ }
    return ctx.destination;
  }

  // --- A track: downloaded, decoded, levelled, beats found ---------------------------------------
  const audioUrl = (u) => (u.indexOf(worker + "/audio") === 0 ? u : worker + "/audio?u=" + encodeURIComponent(u));
  // Busy (version 22): the vote server or Bandcamp says not now. Auto-mix rests 20 minutes; the music carries on
  // without it (straight from Bandcamp).
  let busyUntil = 0, busyFull = null;
  const isBusy = () => Date.now() < busyUntil;
  const restFor = () => { busyUntil = Date.now() + 20 * 60000; busyFull = null; return new Error("busy"); };
  // A place on the decks (version 22), as on the Decks page: auto-mix pulls music through the vote server too.
  // No place: auto-mix rests 2 minutes, then asks again; the music carries on without it.
  const pin = (() => { try { return localStorage.getItem("vote-pin") || ""; } catch (e) { return ""; } })();
  const deviceId = (() => { try { let d = localStorage.getItem("device-id"); if (!d) { d = Math.random().toString(36).slice(2, 12) + Date.now().toString(36); localStorage.setItem("device-id", d); } return d; } catch (e) { return "nodevice" + Date.now().toString(36); } })();
  let placeAt = 0;
  const placeCall = (action, keepalive) => fetch(worker + "/place", { method: "POST", keepalive: Boolean(keepalive),
    headers: { Authorization: "Bearer " + (localStorage.getItem("vote-pin") || pin), "Content-Type": "application/json" }, body: JSON.stringify({ action, device: deviceId, kind: "mix" }) });
  async function placeOk(force) {
    if (!force && placeAt && Date.now() - placeAt < 60000) return;
    let d;
    try { d = await (await placeCall("take")).json(); } catch (e) { return; }
    if (d && d.ok === false) { placeAt = 0; busyUntil = Date.now() + 2 * 60000; busyFull = d; throw new Error("busy"); }
    if (d && d.ok) placeAt = Date.now();
  }
  function placeLeave(keepalive) { if (placeAt) { placeAt = 0; try { placeCall("leave", keepalive).catch(() => {}); } catch (e) { /* gone */ } } }
  window.addEventListener("pagehide", () => placeLeave(true));
  async function fetchTrack(url) {
    await placeOk();
    let res;
    try { res = await fetch(audioUrl(url)); } catch (e) { throw restFor(); }
    if (res.status === 429 || res.status === 503) throw restFor();
    if (!res.ok) throw new Error("audio " + res.status);
    const buf = await ctx.decodeAudioData(await res.arrayBuffer());
    // Level: about the same loudness for every track (RMS of a sample of the middle), within ±6 dB.
    const ch = buf.getChannelData(0), from = Math.floor(ch.length * 0.2), to = Math.floor(ch.length * 0.8);
    let sum = 0, n = 0;
    for (let i = from; i < to; i += 64) { sum += ch[i] * ch[i]; n++; }
    const rms = Math.sqrt(sum / Math.max(1, n)) || 0.1;
    // Where the sound starts (for fades without a beat grid).
    let first = 0;
    for (let i = 0; i < ch.length; i += 32) if (Math.abs(ch[i]) > 0.02) { first = i / buf.sampleRate; break; }
    return { url, buf, trim: Math.max(0.5, Math.min(2, 0.16 / rms)), first, grid: undefined };
  }
  function analyse(t, prior) {
    if (t.grid !== undefined) return;
    t.grid = null;
    try {
      if (!window.BeatTrack) return;
      const chans = [];
      for (let c = 0; c < Math.min(2, t.buf.numberOfChannels); c++) chans.push(t.buf.getChannelData(c));
      const g = window.BeatTrack.analyse(chans, t.buf.sampleRate, prior || 0);
      if (g && g.beats.length > 80 && g.bpm > 60 && g.bpm < 190) t.grid = g;
    } catch (e) { t.grid = null; }
  }

  // --- A deck: one track playing from memory, its speed known at every moment ----------------------
  function Deck(t) {
    const d = { t, src: null, segs: [], lag: FRESH_LAG, done: false };
    d.input = ctx.createGain();
    d.trim = ctx.createGain(); d.trim.gain.value = t.trim;
    d.bass = ctx.createBiquadFilter(); d.bass.type = "lowshelf"; d.bass.frequency.value = 200; d.bass.gain.value = 0;
    d.gain = ctx.createGain();
    if (keylock) {
      d.shift = new AudioWorkletNode(ctx, "keylock", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
      d.shift.port.onmessage = (e) => { d.lag = e.data.d / sr; };
      d.input.connect(d.shift); d.shift.connect(d.trim);
    } else d.input.connect(d.trim);
    d.trim.connect(d.bass); d.bass.connect(d.gain); d.gain.connect(output());
    d.ratio = (time, rate) => { if (d.shift) d.shift.parameters.get("ratio").setValueAtTime(1 / rate, time); };
    d.start = (when, offset, rate) => {
      const s = ctx.createBufferSource();
      s.buffer = t.buf;
      s.playbackRate.setValueAtTime(rate, Math.max(ctx.currentTime, when));
      s.connect(d.input);
      s.onended = () => { if (d.src === s) { d.src = null; d.done = true; if (d.onend) d.onend(); } };
      s.start(when, Math.max(0, Math.min(offset, t.buf.duration - 0.01)));
      d.ratio(when, rate);
      d.src = s; d.segs = [{ t: when, pos: offset, rate }];
    };
    d.rateAt = (time, rate) => {
      if (!d.src) return;
      d.src.playbackRate.setValueAtTime(rate, time);
      d.ratio(time, rate);
      d.segs.push({ t: time, pos: d.posAt(time), rate });
    };
    d.posAt = (time) => {
      if (!d.segs.length) return d.held || 0;
      let s = d.segs[0];
      for (const x of d.segs) if (x.t <= time) s = x;
      return Math.min(t.buf.duration, s.pos + Math.max(0, time - s.t) * s.rate);
    };
    d.rateNow = () => { let r = 1; for (const x of d.segs) if (x.t <= ctx.currentTime) r = x.rate; return r; };
    d.settled = () => d.segs.length > 0 && d.segs[d.segs.length - 1].rate === 1 && d.segs[d.segs.length - 1].t < ctx.currentTime;
    d.halt = () => { // stop now (a short fade), keep the place
      d.held = d.posAt(ctx.currentTime);
      if (d.src) {
        const s = d.src, now = ctx.currentTime;
        d.src = null;
        d.gain.gain.cancelScheduledValues(now); d.gain.gain.setValueAtTime(d.gain.gain.value, now); d.gain.gain.linearRampToValueAtTime(0, now + 0.03);
        try { s.stop(now + 0.04); } catch (e) { /* stopped */ }
      }
      d.segs = [];
    };
    d.resume = (at) => {
      const now = ctx.currentTime + 0.02;
      [d.gain.gain, d.bass.gain].forEach((p) => p.cancelScheduledValues(0));
      d.gain.gain.setValueAtTime(0, now); d.gain.gain.linearRampToValueAtTime(1, now + 0.03);
      d.bass.gain.setValueAtTime(0, now);
      if (d.shift) d.shift.parameters.get("ratio").cancelScheduledValues(0);
      d.start(now, at, 1);
    };
    d.drop = () => { d.halt(); setTimeout(() => { try { d.gain.disconnect(); if (d.shift) d.shift.disconnect(); } catch (e) { /* gone */ } }, 200); };
    return d;
  }

  // --- The engine ----------------------------------------------------------------------------------
  let cur = null, next = null, plan = null, loadId = 0, prepId = 0, curUrl = "", paused = true, ended = false;
  let wantPlay = false;
  const radio = () => { try { const s = JSON.parse(shell.__radio || "null"); return s && s.on ? s : null; } catch (e) { return null; } };

  async function load(url) {
    const my = ++loadId;
    cancelPlan();
    if (cur) { cur.drop(); cur = null; }
    curUrl = url; ended = false; paused = false; wantPlay = true;
    emit("emptied");
    let t = next && next.buf && audioUrl(next.url) === audioUrl(url) ? next : null;
    try {
      if (!t) {
        const s = radio();
        t = await fetchTrack(url);
        t.prior = s && s.now && s.now.n >= 0 ? s.now.bpm : 0;
      }
    } catch (e) {
      if (my === loadId) { paused = true; emit("loadfail"); }
      return;
    }
    if (my !== loadId) return;
    if (next === t) next = null;
    await ready;
    if (my !== loadId) return;
    cur = Deck(t);
    cur.onend = () => trackEnded(cur);
    emit("durationchange"); emit("loadedmetadata");
    if (wantPlay) startCur(0);
    setTimeout(() => { if (my !== loadId) return; analyse(t, t.prior); prepare(); }, 60);
  }
  function startCur(at) {
    if (!cur) return;
    if (ctx.state === "suspended") ctx.resume();
    cur.resume(at);
    paused = false; ended = false;
    emit("play"); emit("playing");
  }
  function trackEnded(d) {
    if (d !== cur) return;
    paused = true; ended = true;
    emit("pause"); emit("ended");   // the player moves the radio on; a prepared next track starts at once
  }

  // The next track (first in the radio's queue): fetched, decoded and its beats found while this one plays.
  async function prepare() {
    const s = radio(), item = s && s.q && s.q[0];
    if (setting("automix", mixDefault()) === "off" || isBusy() || !item || !String(item.p || "").startsWith("bc:")) { next = null; return; }
    if (next && next.item.k === item.k && next.loading) return;
    if (next && next.item.k === item.k && (item.n < 0 || next.n === item.n)) { makePlan(); return; }
    if (failed[item.k] && Date.now() - failed[item.k] < 60000) return;
    const my = ++prepId;
    next = { item, loading: true };
    try {
      const data = await fetch(worker + "/tracks?ref=" + encodeURIComponent(item.p)).catch(() => { throw restFor(); })
        .then((r) => { if (r.status === 429 || r.status === 503) throw restFor(); return r.json(); });
      const tracks = data.tracks || [];
      if (!tracks.length) throw new Error("no tracks");
      const n = item.n >= 0 ? Math.min(item.n, tracks.length - 1) : Math.floor(Math.random() * tracks.length);
      const t = await fetchTrack(tracks[n].url);
      if (my !== prepId) return;
      await new Promise((r) => setTimeout(r, 30));
      analyse(t, item.n >= 0 ? item.bpm : 0);
      if (my !== prepId) return;
      Object.assign(t, { item, tracks, n });
      next = t;
      // A track picked at random: the queue says which, so the player plays the same one.
      const s2 = radio();
      if (s2 && s2.q[0] && s2.q[0].k === item.k && !(s2.q[0].n >= 0)) {
        s2.q[0].n = n; s2.q[0].title = tracks[n].title || ""; shell.__radio = JSON.stringify(s2);
      }
      makePlan();
    } catch (e) {
      if (my !== prepId) return;
      next = null; failed[item.k] = Date.now();
      console.warn("automix: couldn't get the next track ready", item.k, e && e.message);
      // It wouldn't play anyway: off the queue (as the player does with a record that won't stream), so the next one gets a go.
      const s3 = radio();
      if (s3 && s3.q[0] && s3.q[0].k === item.k) {
        s3.q.shift(); s3.bad = (s3.bad || []).concat([item.k]); shell.__radio = JSON.stringify(s3);
        setTimeout(prepare, 500);
      }
    }
  }
  const failed = {};

  // --- Planning the mix ----------------------------------------------------------------------------
  // restart: the playing track goes on by itself from where it is (its planned stop and fades are dropped).
  function cancelPlan(restart) {
    if (!plan) return;
    clearTimeout(plan.timer);
    if (!plan.swapped) {
      if (plan.b) plan.b.drop();
      if (cur) {
        const d = cur;
        d.onend = () => trackEnded(d);
        if (restart && d.src) { const at = d.posAt(ctx.currentTime); d.halt(); d.resume(at); }
      }
    } else if (plan.a) plan.a.drop();
    plan = null;
  }

  function makePlan() {
    if (plan || paused || !cur || !cur.src || !next || !next.buf || setting("automix", mixDefault()) === "off") return;
    const s = radio();
    if (!s || !s.q[0] || s.q[0].k !== next.item.k) { prepare(); return; }
    if (!cur.settled()) return;                      // still drifting back to its own tempo: try again shortly
    const A = cur, now = ctx.currentTime, seg = A.segs[A.segs.length - 1];
    const T = (pos) => seg.t + (pos - seg.pos);      // when A reaches pos (it runs at speed 1 now)
    const dur = A.t.buf.duration, posNow = A.posAt(now);
    const mode = setting("automix-length", "medium");
    const target = LENGTH[mode] || Number(mode) || dur;   // (a number of seconds: for testing)
    const ga = A.t.grid, gb = next.grid;
    const lagFix = A.lag - FRESH_LAG;                 // the new deck's keylock starts with a shorter delay
    let p = null;
    if (ga) {
      const close = gb && Math.abs(gb.bpm / ga.bpm - 1) <= 0.08;
      const L = close ? 64 : 16;
      const ba = ga.beats, lead = posNow + 6;
      let pick = -1;
      for (let i = ga.bar0; i + L < ba.length; i += 32) {
        if (ba[i] < lead || ba[i + L] > dur - 1) continue;
        if (mode === "full") pick = i;
        else if (pick < 0 || ba[pick] < target) pick = i;
        if (mode !== "full" && ba[i] >= target) break;
      }
      if (pick >= 0) {
        const tA = (k) => T(ba[pick + k]);
        if (close && gb.beats.length > gb.bar0 + L + 2) {
          // Beat by beat: each of B's beats timed onto A's.
          const bb = gb.beats, j0 = gb.bar0, rates = [];
          for (let k = 0; k < L; k++) rates.push((bb[j0 + k + 1] - bb[j0 + k]) / (tA(k + 1) - tA(k)));
          if (rates.every((r) => r > 0.85 && r < 1.15)) p = { kind: "beat", L, tA, start: bb[j0], rates, bb, j0 };
        }
        if (!p) p = { kind: "bars", L: 16, tA, start: gb ? gb.beats[gb.bar0] : next.first };
      }
    }
    if (!p) {  // no beat: a plain fade at about the same place
      const at = Math.max(posNow + 6, Math.min(mode === "full" ? dur - 7 : target, dur - 7));
      if (at + 6 > dur) return;
      p = { kind: "fade", t0: T(at), start: next.first };
    }
    const t0 = p.kind === "fade" ? p.t0 : p.tA(0);
    if (t0 < now + 1.5) return;

    // Hand it all to the audio clock.
    const B = Deck(next);
    const gA = A.gain.gain, gB = B.gain.gain, bA = A.bass.gain, bB = B.bass.gain;
    let tSwap, tEnd;
    if (p.kind === "beat") {
      const tB = (k) => p.tA(k) + lagFix;
      B.start(tB(0), p.start, p.rates[0]);
      for (let k = 1; k < p.L; k++) B.rateAt(tB(k), p.rates[k]);
      gB.setValueAtTime(0, tB(0)); gB.linearRampToValueAtTime(1, tB(16));
      bB.setValueAtTime(BASS_CUT, tB(0)); bB.setValueAtTime(BASS_CUT, tB(32)); bB.linearRampToValueAtTime(0, tB(33));
      bA.setValueAtTime(0, p.tA(32)); bA.linearRampToValueAtTime(BASS_CUT, p.tA(33));
      gA.setValueAtTime(1, p.tA(48)); gA.linearRampToValueAtTime(0, p.tA(64));
      tSwap = p.tA(32); tEnd = p.tA(64);
      // Then back to its own tempo over 16 of its beats.
      let t = tB(p.L), r0 = p.rates[p.L - 1];
      for (let m = 1; m <= 16 && p.j0 + p.L + m < p.bb.length; m++) {
        const r = r0 + (1 - r0) * (m / 16);
        B.rateAt(t, r);
        t += (p.bb[p.j0 + p.L + m] - p.bb[p.j0 + p.L + m - 1]) / r;
      }
      B.rateAt(t, 1);
    } else if (p.kind === "bars") {
      B.start(p.tA(0) + lagFix, p.start, 1);
      gB.setValueAtTime(0, p.tA(0)); gB.linearRampToValueAtTime(1, p.tA(8));
      bB.setValueAtTime(BASS_CUT, p.tA(0)); bB.setValueAtTime(BASS_CUT, p.tA(8)); bB.linearRampToValueAtTime(0, p.tA(9));
      bA.setValueAtTime(0, p.tA(8)); bA.linearRampToValueAtTime(BASS_CUT, p.tA(9));
      gA.setValueAtTime(1, p.tA(8)); gA.linearRampToValueAtTime(0, p.tA(16));
      tSwap = p.tA(8); tEnd = p.tA(16);
    } else {
      B.start(p.t0, p.start, 1);
      gB.setValueAtTime(0, p.t0); gB.linearRampToValueAtTime(1, p.t0 + 3);
      gA.setValueAtTime(1, p.t0 + 3); gA.linearRampToValueAtTime(0, p.t0 + 6);
      tSwap = p.t0 + 3; tEnd = p.t0 + 6;
    }
    try { A.src.stop(tEnd + 0.05); } catch (e) { /* fine */ }
    A.onend = () => {};                                // A ending is part of the mix
    B.onend = () => trackEnded(B);
    plan = { a: A, b: B, kind: p.kind, t0, tSwap, tEnd, swapped: false,
      info: { bpmA: ga && ga.bpm, bpmB: gb && gb.bpm, gridA: ga && ga.kind, gridB: gb && gb.kind, atA: p.kind === "fade" ? null : A.posAt(t0), startB: p.start,
        rates: p.rates ? [Math.min(...p.rates), Math.max(...p.rates)] : null, lagFix } };
    plan.timer = setTimeout(swap, Math.max(0, (tSwap - ctx.currentTime) * 1000));
  }

  // Halfway through the blend the new track becomes "what's playing".
  function swap() {
    if (!plan || plan.swapped) return;
    if (ctx.currentTime < plan.tSwap - 0.05) { plan.timer = setTimeout(swap, (plan.tSwap - ctx.currentTime) * 1000); return; }
    const t = plan.b.t;
    plan.swapped = true;
    cur = plan.b; curUrl = t.url; next = null;
    const done = plan;
    setTimeout(() => { if (plan === done) { done.a.drop(); plan = null; makePlan(); } }, Math.max(0, (done.tEnd - ctx.currentTime) * 1000 + 300));
    shell.mixSwap = JSON.stringify({ item: t.item, tracks: t.tracks, n: t.n, kind: done.kind });
    emit("mixswap"); emit("durationchange"); emit("timeupdate");
    setTimeout(prepare, 1500);
  }
  // Timers sleep when the iPad's screen is off; the audio doesn't. Catch up when they wake.
  setInterval(() => {
    if (plan && !plan.swapped && ctx.currentTime >= plan.tSwap) swap();
    if (!paused) { emit("timeupdate"); if (!plan) makePlan(); if (!next) prepare(); }
    if (!paused && cur && placeAt && Date.now() - placeAt >= 60000) placeOk(true).catch(() => {});   // still here
  }, 1000);

  const api = {
    on(t, f) { (on[t] = on[t] || []).push(f); },
    load,
    get src() { return curUrl; },
    get paused() { return paused; },
    get ended() { return ended; },
    get error() { return null; },
    get duration() { return cur ? cur.t.buf.duration : NaN; },
    get currentTime() { return cur ? cur.posAt(ctx.currentTime) : 0; },
    set currentTime(v) {
      if (!cur) return;
      cancelPlan();
      if (paused) { cur.halt(); cur.held = v; emit("timeupdate"); return; }
      cur.halt(); cur.resume(v); emit("timeupdate");
    },
    play() {
      wantPlay = true;
      if (cur && paused) { startCur(ended ? 0 : cur.held || 0); }
      return Promise.resolve();
    },
    pause() {
      wantPlay = false;
      if (!cur || paused) return;
      cancelPlan();
      cur.halt();
      paused = true;
      emit("pause");
    },
    stop() { loadId++; prepId++; cancelPlan(); if (cur) cur.drop(); cur = null; curUrl = ""; paused = true; next = null; placeLeave(); },
    poke() {
      setTimeout(() => {
        if (!cur || paused) return;
        const s = radio(), q0 = s && s.q && s.q[0];
        if (next && (!q0 || q0.k !== next.item.k)) { if (plan && !plan.swapped) cancelPlan(true); next = null; }
        prepare();
      }, 50);
    },
    cancel() { cancelPlan(true); },
    busy: isBusy,
    debug() { return { plan: plan && Object.assign({ kind: plan.kind, inS: plan.t0 - ctx.currentTime, swapped: plan.swapped }, plan.info), next: next && { k: next.item && next.item.k, ready: Boolean(next.buf), grid: next.grid && next.grid.bpm }, cur: cur && { pos: cur.posAt(ctx.currentTime), rate: cur.rateNow(), grid: cur.t.grid && cur.t.grid.bpm, lag: cur.lag }, keylock, state: ctx.state }; },
    // For the Radio page: what the mixer is doing.
    status() {
      if (setting("automix", mixDefault()) === "off") return "";
      if (isBusy()) return busyFull ? "🎧 The decks are full (" + busyFull.max + " people on): auto-mix is resting and tracks play to their end. It tries again in a couple of minutes."
        : "🎧 The decks are busy right now: auto-mix is resting and tracks play to their end. It tries again in a while.";
      if (!cur) return "";
      if (plan && !plan.swapped) {
        const left = plan.t0 - ctx.currentTime;
        const what = plan.kind === "beat" ? "beat-matched, 16 bars" : plan.kind === "bars" ? "tempos too far apart: a 4-bar fade" : "no steady beat: a quick fade";
        return left > 0 ? "Next mix in " + Math.floor(left / 60) + ":" + String(Math.floor(left % 60)).padStart(2, "0") + " (" + what + ")" : "Mixing… (" + what + ")";
      }
      if (plan && plan.swapped) return "Mixing…";
      if (next && next.loading) return "Getting the next track ready…";
      if (cur.t.grid === undefined) return "Finding the beats…";
      if (next && next.buf && !cur.settled()) return "Settling into its own tempo…";
      return next ? "" : "Waiting for the next track…";
    },
  };
  shell.mix = api;
})();
