// Keys as Camelot (8A) or musical names (A minor), as chosen in Settings.
window.keyName = (cam) => {
  if (!cam) return cam || "";
  let mode = "camelot";
  try { mode = localStorage.getItem("key-names") || "camelot"; } catch (e) { /* default */ }
  if (mode === "camelot") return cam;
  const m = /^(\d{1,2})([AB])$/.exec(cam);
  if (!m) return cam;
  const minor = ["Ab", "Eb", "Bb", "F", "C", "G", "D", "A", "E", "B", "F#", "C#"];
  const major = ["B", "F#", "Db", "Ab", "Eb", "Bb", "F", "C", "G", "D", "A", "E"];
  const i = Number(m[1]) - 1;
  const name = m[2] === "A" ? minor[i] + " minor" : major[i] + " major";
  return mode === "both" ? cam + " (" + name + ")" : name;
};
// Sound settings for this device: an output EQ for everyday listening (separate from the
// Decks' channel EQs), and the Settings page that edits it. Saved in this browser only, since
// each device plays through its own speaker.
//
// Chain: preamp -> high-pass (12/24 dB/oct) -> low shelf -> bell 1 -> bell 2 -> high shelf ->
// low-pass (12/24 dB/oct) -> limiter (optional).
(function () {
  "use strict";
  const KEY = "sound-eq", PRESETS = "sound-eq-presets";
  const FLAT = {
    on: false, decks: false, limiter: true, pre: 0,
    hpf: { f: 0, slope: 24 }, lpf: { f: 0, slope: 12 },
    low: { f: 100, g: 0 }, b1: { f: 250, g: 0, q: 1 }, b2: { f: 2500, g: 0, q: 1 }, high: { f: 8000, g: 0 },
  };
  const clone = (o) => JSON.parse(JSON.stringify(o));
  // Sound EQ is the site owner's (version 22): for members it's always off, so their listening comes straight
  // from Bandcamp rather than through the vote server.
  // The owner, or an admin the owner made (version 22).
  const ownerHere = () => { try { return (localStorage.getItem("vote-user") || "owner") === "owner" || localStorage.getItem("vote-admin") === "1"; } catch (e) { return false; } };
  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(KEY) || "null");
      const out = s ? Object.assign(clone(FLAT), s) : clone(FLAT);
      if (!ownerHere()) out.on = false;
      return out;
    } catch (e) { return clone(FLAT); }
  }
  function save(s) { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) { /* ignore */ } }

  // Butterworth Q values for 12 dB/oct (one filter) and 24 dB/oct (two in a row).
  const BUTTER = { 12: [0.7071], 24: [0.5412, 1.3066] };

  // Makes the filters on an audio context; update(settings) changes them live.
  function chain(ctx) {
    const pre = ctx.createGain();
    const hp = [ctx.createBiquadFilter(), ctx.createBiquadFilter()];
    const lp = [ctx.createBiquadFilter(), ctx.createBiquadFilter()];
    hp.forEach((f) => (f.type = "highpass"));
    lp.forEach((f) => (f.type = "lowpass"));
    const low = ctx.createBiquadFilter(); low.type = "lowshelf";
    const b1 = ctx.createBiquadFilter(); b1.type = "peaking";
    const b2 = ctx.createBiquadFilter(); b2.type = "peaking";
    const high = ctx.createBiquadFilter(); high.type = "highshelf";
    const limiter = ctx.createDynamicsCompressor();
    const out = ctx.createGain();
    const list = [pre, hp[0], hp[1], low, b1, b2, high, lp[0], lp[1]];
    for (let i = 0; i < list.length - 1; i++) list[i].connect(list[i + 1]);
    lp[1].connect(limiter); limiter.connect(out);
    function update(s) {
      const on = s.on;
      pre.gain.value = on ? Math.pow(10, s.pre / 20) : 1;
      const pass = (pair, set, type) => {
        const qs = BUTTER[set.slope] || BUTTER[12];
        pair.forEach((f, i) => {
          const active = on && set.f > 0 && i < qs.length;
          f.type = active ? type : "allpass";
          f.frequency.value = active ? set.f : 1000;
          f.Q.value = active ? qs[i] : 0.0001;
        });
      };
      pass(hp, s.hpf, "highpass");
      pass(lp, s.lpf, "lowpass");
      low.frequency.value = s.low.f; low.gain.value = on ? s.low.g : 0;
      b1.frequency.value = s.b1.f; b1.Q.value = s.b1.q; b1.gain.value = on ? s.b1.g : 0;
      b2.frequency.value = s.b2.f; b2.Q.value = s.b2.q; b2.gain.value = on ? s.b2.g : 0;
      high.frequency.value = s.high.f; high.gain.value = on ? s.high.g : 0;
      // Limiter: a fast brickwall-ish compressor at -1 dBFS, or out of the way when off.
      const lim = on && s.limiter;
      limiter.threshold.value = lim ? -1 : 0;
      limiter.ratio.value = lim ? 20 : 1;
      limiter.knee.value = 0;
      limiter.attack.value = 0.002;
      limiter.release.value = 0.12;
    }
    update(load());
    return { input: pre, output: out, update, limiter };
  }

  // The EQ's frequency response in dB at the given frequencies (preamp included).
  function response(s, freqs) {
    const Off = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const ctx = new Off(1, 128, 48000);
    const f32 = new Float32Array(freqs), mag = new Float32Array(freqs.length), ph = new Float32Array(freqs.length);
    const total = new Float32Array(freqs.length).fill(s.pre);
    probeFilters(ctx, s).forEach((f) => {
      f.getFrequencyResponse(f32, mag, ph);
      for (let i = 0; i < freqs.length; i++) total[i] += 20 * Math.log10(Math.max(1e-6, mag[i]));
    });
    return total;
  }
  function probeFilters(ctx, s) {
    const out = [];
    const add = (type, f, g, q) => { const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; if (g !== undefined) b.gain.value = g; if (q !== undefined) b.Q.value = q; out.push(b); };
    if (s.hpf.f > 0) (BUTTER[s.hpf.slope] || BUTTER[12]).forEach((q) => add("highpass", s.hpf.f, undefined, q));
    if (s.lpf.f > 0) (BUTTER[s.lpf.slope] || BUTTER[12]).forEach((q) => add("lowpass", s.lpf.f, undefined, q));
    add("lowshelf", s.low.f, s.low.g);
    add("peaking", s.b1.f, s.b1.g, s.b1.q);
    add("peaking", s.b2.f, s.b2.g, s.b2.q);
    add("highshelf", s.high.f, s.high.g);
    return out;
  }

  // Pink noise (Paul Kellet's filter), 6 seconds looped, at about -20 dBFS RMS.
  function pinkNoise(ctx) {
    const n = ctx.sampleRate * 6, buf = ctx.createBuffer(2, n, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
      for (let i = 0; i < n; i++) {
        const w = Math.random() * 2 - 1;
        b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852;
        b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
        d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.022;
        b6 = w * 0.115926;
      }
    }
    const src = ctx.createBufferSource();
    src.buffer = buf; src.loop = true;
    return src;
  }

  window.SoundEQ = { load, save, chain, response, pinkNoise, FLAT };

  // --- Settings page --------------------------------------------------------------------
  document.addEventListener("DOMContentLoaded", () => {
    const page = document.getElementById("settings");
    if (!page) return;
    const eqCard = document.getElementById("eq-on") && document.getElementById("eq-on").closest(".set-card");
    if (eqCard && !ownerHere()) eqCard.hidden = true;
    const worker = (document.body.dataset.worker || "").replace(/\/$/, "");
    const status = document.getElementById("vote-status");
    const say = (t) => { if (status) status.textContent = t; };
    let s = load();

    // Log-scale sliders for frequency: 0..1000 <-> lo..hi Hz.
    const toF = (v, lo, hi) => Math.round(lo * Math.pow(hi / lo, v / 1000));
    const fromF = (f, lo, hi) => Math.round((1000 * Math.log(f / lo)) / Math.log(hi / lo));
    const fmtF = (f) => (f >= 1000 ? (f / 1000).toFixed(f >= 10000 ? 1 : 2).replace(/\.?0+$/, "") + " kHz" : f + " Hz");

    const bands = document.getElementById("eq-bands");
    const rows = [
      { key: "pre", name: "Preamp", gain: [-24, 6] },
      { key: "hpf", name: "High-pass", freq: [20, 300], off: true, slope: true },
      { key: "low", name: "Low shelf", freq: [30, 500], gain: [-15, 15] },
      { key: "b1", name: "Bell 1", freq: [20, 20000], gain: [-15, 15], q: true },
      { key: "b2", name: "Bell 2", freq: [20, 20000], gain: [-15, 15], q: true },
      { key: "high", name: "High shelf", freq: [1000, 16000], gain: [-15, 15] },
      { key: "lpf", name: "Low-pass", freq: [1000, 20000], off: true, slope: true },
    ];
    function field(label, input, unit) {
      const w = document.createElement("label");
      w.className = "eq-field";
      w.append(label, input);
      if (unit) { const u = document.createElement("span"); u.className = "unit"; u.textContent = unit; w.appendChild(u); }
      return w;
    }
    function render() {
      bands.innerHTML = "";
      rows.forEach((r) => {
        const row = document.createElement("div");
        row.className = "eq-row";
        const name = document.createElement("strong");
        name.textContent = r.name;
        row.appendChild(name);
        const band = r.key === "pre" ? null : s[r.key];
        if (r.freq) {
          const slider = document.createElement("input");
          slider.type = "range"; slider.min = r.off ? -1 : 0; slider.max = 1000;
          const off = r.off && !band.f;
          slider.value = off ? -1 : fromF(band.f, r.freq[0], r.freq[1]);
          const num = document.createElement("input");
          num.type = "number"; num.min = r.off ? 0 : r.freq[0]; num.max = r.freq[1]; num.value = band.f || 0;
          num.className = "num";
          const label = document.createElement("span");
          label.className = "val";
          const paint = () => { label.textContent = r.off && !band.f ? "Off" : fmtF(band.f); };
          slider.addEventListener("input", () => {
            band.f = Number(slider.value) < 0 ? 0 : toF(Number(slider.value), r.freq[0], r.freq[1]);
            num.value = band.f; paint(); changed();
          });
          num.addEventListener("change", () => {
            let f = Math.round(Number(num.value) || 0);
            if (r.off && f <= 0) f = 0; else f = Math.min(r.freq[1], Math.max(r.freq[0], f));
            band.f = f; num.value = f; slider.value = f ? fromF(f, r.freq[0], r.freq[1]) : -1; paint(); changed();
          });
          paint();
          row.appendChild(field("Freq", slider));
          row.appendChild(num);
          row.appendChild(label);
        }
        if (r.gain) {
          const g = document.createElement("input");
          g.type = "range"; g.min = r.gain[0]; g.max = r.gain[1]; g.step = 0.5;
          g.value = r.key === "pre" ? s.pre : band.g;
          const val = document.createElement("span");
          val.className = "val";
          const paint = () => { val.textContent = (Number(g.value) > 0 ? "+" : "") + Number(g.value).toFixed(1) + " dB"; };
          g.addEventListener("input", () => { if (r.key === "pre") s.pre = Number(g.value); else band.g = Number(g.value); paint(); changed(); });
          g.addEventListener("dblclick", () => { g.value = 0; g.dispatchEvent(new Event("input")); });
          paint();
          row.appendChild(field("Gain", g));
          row.appendChild(val);
        }
        if (r.q) {
          const q = document.createElement("input");
          q.type = "number"; q.min = 0.3; q.max = 10; q.step = 0.1; q.value = band.q; q.className = "num";
          q.addEventListener("change", () => { band.q = Math.min(10, Math.max(0.3, Number(q.value) || 1)); q.value = band.q; changed(); });
          row.appendChild(field("Q", q));
        }
        if (r.slope) {
          const sl = document.createElement("select");
          [12, 24].forEach((v) => sl.appendChild(new Option(v + " dB/oct", v)));
          sl.value = band.slope;
          sl.addEventListener("change", () => { band.slope = Number(sl.value); changed(); });
          row.appendChild(sl);
        }
        bands.appendChild(row);
      });
      ["on", "decks", "limiter"].forEach((k) => { document.getElementById("eq-" + k).checked = Boolean(s[k]); });
      draw();
    }

    // Frequency response, 20 Hz - 20 kHz, ±18 dB.
    const canvas = document.getElementById("eq-graph");
    const freqs = Array.from({ length: 240 }, (_, i) => 20 * Math.pow(1000, i / 239));
    function draw() {
      const dpr = window.devicePixelRatio || 1;
      const W = Math.round(canvas.clientWidth * dpr), H = Math.round(canvas.clientHeight * dpr);
      canvas.width = W; canvas.height = H;
      const g = canvas.getContext("2d");
      const css = (n) => getComputedStyle(document.body).getPropertyValue(n).trim();
      const x = (f) => (Math.log(f / 20) / Math.log(1000)) * W, y = (db) => H / 2 - (db / 18) * (H / 2);
      g.clearRect(0, 0, W, H);
      g.strokeStyle = css("--line"); g.lineWidth = 1;
      g.fillStyle = css("--muted"); g.font = `${11 * dpr}px system-ui, sans-serif`;
      [31.5, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000].forEach((f) => {
        g.beginPath(); g.moveTo(x(f), 0); g.lineTo(x(f), H); g.stroke();
        g.fillText(f >= 1000 ? f / 1000 + "k" : String(f), x(f) + 3 * dpr, H - 4 * dpr);
      });
      [-12, -6, 0, 6, 12].forEach((db) => {
        g.beginPath(); g.moveTo(0, y(db)); g.lineTo(W, y(db)); g.stroke();
        g.fillText((db > 0 ? "+" : "") + db, 3 * dpr, y(db) - 3 * dpr);
      });
      const r = response(s, freqs);
      g.strokeStyle = s.on ? css("--accent") : css("--muted");
      g.lineWidth = 2.5 * dpr;
      g.beginPath();
      freqs.forEach((f, i) => { const yy = y(Math.max(-18, Math.min(18, r[i]))); if (i) g.lineTo(x(f), yy); else g.moveTo(x(f), yy); });
      g.stroke();
    }
    window.addEventListener("resize", draw);

    // Hearing it: pink noise through the EQ, on this page.
    let ctx = null, eq = null, noise = null;
    function changed() {
      save(s);
      draw();
      if (eq) eq.update(s);
    }
    ["on", "decks", "limiter"].forEach((k) => document.getElementById("eq-" + k).addEventListener("change", (e) => {
      s[k] = e.target.checked;
      changed();
      if (k === "on") say(s.on ? "EQ on: the player uses it from the next record you play (open pages pick it up after a reload)." : "EQ off.");
    }));
    const noiseBtn = document.getElementById("eq-noise");
    noiseBtn.addEventListener("click", () => {
      if (!ctx) {
        ctx = new (window.AudioContext || window.webkitAudioContext)();
        eq = chain(ctx);
        eq.output.connect(ctx.destination);
      }
      ctx.resume();
      if (noise) { noise.stop(); noise = null; noiseBtn.textContent = "▶ Pink noise"; return; }
      eq.update(s);
      noise = pinkNoise(ctx);
      noise.connect(eq.input);
      noise.start();
      noiseBtn.textContent = "■ Stop noise";
    });

    // Presets.
    const presetSel = document.getElementById("eq-preset");
    const presets = () => { try { return JSON.parse(localStorage.getItem(PRESETS) || "{}"); } catch (e) { return {}; } };
    function paintPresets(chosen) {
      presetSel.innerHTML = "";
      presetSel.appendChild(new Option("Presets…", ""));
      Object.keys(presets()).sort().forEach((n) => presetSel.appendChild(new Option(n, n)));
      presetSel.value = chosen || "";
    }
    presetSel.addEventListener("change", () => {
      const p = presets()[presetSel.value];
      if (!p) return;
      s = Object.assign(clone(FLAT), p, { on: s.on, decks: s.decks });
      changed(); render();
      say("Loaded “" + presetSel.value + "”");
    });
    document.getElementById("eq-save").addEventListener("click", () => {
      const name = (prompt("Name for this preset (e.g. iPad speaker, Big rig):", presetSel.value || "") || "").trim();
      if (!name) return;
      const all = presets();
      all[name] = clone(s);
      localStorage.setItem(PRESETS, JSON.stringify(all));
      paintPresets(name);
      say("Saved “" + name + "”");
    });
    document.getElementById("eq-delete").addEventListener("click", () => {
      const name = presetSel.value;
      if (!name || !confirm("Delete the preset “" + name + "”?")) return;
      const all = presets();
      delete all[name];
      localStorage.setItem(PRESETS, JSON.stringify(all));
      paintPresets("");
    });
    document.getElementById("eq-flat").addEventListener("click", () => {
      s = Object.assign(clone(FLAT), { on: s.on, decks: s.decks, limiter: s.limiter });
      changed(); render();
      say("EQ set flat");
    });

    // General settings: who is signed in on this device (by their PIN), and the owner's People card.
    const pinBox = document.getElementById("set-pin"), pinState = document.getElementById("pin-state");
    const peopleCard = document.getElementById("people-card"), peopleList = document.getElementById("people-list");
    const ask = (path, body) => fetch(worker + path, {
      method: body ? "POST" : "GET",
      headers: Object.assign({ Authorization: "Bearer " + localStorage.getItem("vote-pin") }, body ? { "Content-Type": "application/json" } : {}),
      body: body ? JSON.stringify(body) : undefined,
    }).then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || "http " + r.status); return d; });
    const paintPeople = () => {
      const owner = localStorage.getItem("vote-pin") && ownerHere();
      peopleCard.hidden = !owner;
      if (!owner) return;
      ask("/people").then((people) => {
        peopleList.innerHTML = "";
        const names = Object.keys(people).sort();
        if (!names.length) peopleList.innerHTML = '<li class="sub">No one yet.</li>';
        names.forEach((name) => {
          const li = document.createElement("li");
          li.appendChild(document.createTextNode(name + " "));
          // When they were last on: anyone away a month or more stands out, for taking their place back.
          const p = people[name] || {}, days = (d) => Math.floor((Date.now() - Date.parse(d)) / 864e5);
          const away = p.seen ? days(p.seen) : (p.at ? days(p.at) : 0);
          const when = !p.seen ? "not on yet" : away <= 0 ? "on today" : away === 1 ? "on yesterday" : "last on " + away + " days ago";
          const tag = document.createElement("span");
          tag.className = "sub people-seen" + (away >= 30 ? " idle" : "");
          tag.textContent = (away >= 30 ? "⚠ " : "") + when + " ";
          li.appendChild(tag);
          const pinBtn = document.createElement("button");
          pinBtn.type = "button"; pinBtn.className = "btn"; pinBtn.textContent = "New PIN";
          pinBtn.addEventListener("click", () => {
            const p = (prompt("New PIN for " + name + " (6+ letters or numbers):") || "").trim();
            if (p) ask("/people", { name, pin: p }).then(() => say(name + "'s PIN changed")).catch((e) => say(e.message));
          });
          const rm = document.createElement("button");
          rm.type = "button"; rm.className = "btn"; rm.textContent = "Remove";
          rm.addEventListener("click", () => {
            if (!confirm("Remove " + name + "? Their likes and bags are kept, but their PIN stops working.")) return;
            ask("/people", { name, remove: true }).then(() => { say(name + " removed"); paintPeople(); }).catch((e) => say(e.message));
          });
          if ((localStorage.getItem("vote-user") || "owner") === "owner") {  // only the site owner makes co-owners
            const adm = document.createElement("button");
            adm.type = "button"; adm.className = "btn"; adm.setAttribute("aria-pressed", String(Boolean(p.admin)));
            adm.textContent = p.admin ? "★ Co-owner" : "Make co-owner";
            adm.addEventListener("click", () => {
              const on = !p.admin;
              if (on && !confirm("Make " + name + " a co-owner? They get the same controls as you: adding and removing people, PINs, co-owners, the chat's host powers and Sound EQ. Their likes and bags stay their own.")) return;
              if (!on && !confirm(name + " stops being a co-owner?")) return;
              ask("/people", { name, admin: on }).then(() => { say(name + (on ? " is a co-owner" : " is no longer a co-owner")); paintPeople(); }).catch((e) => say(e.message));
            });
            li.appendChild(adm);
          } else if (p.admin) li.appendChild(Object.assign(document.createElement("span"), { className: "sub", textContent: "★ co-owner " }));
          li.appendChild(pinBtn); li.appendChild(rm);
          peopleList.appendChild(li);
        });
      }).catch(() => { peopleList.innerHTML = '<li class="sub">People need the vote server updated (version 6).</li>'; });
    };
    const paintPin = () => {
      const p = localStorage.getItem("vote-pin"), who = localStorage.getItem("vote-user");
      pinState.textContent = !p ? "Not signed in on this device." : who && who !== "owner" ? "Signed in as " + who + "." : "Signed in (the owner).";
      const row = document.getElementById("pin-change-row");
      if (row) {
        row.hidden = !p;
        const own = (who || "owner") === "owner";
        document.getElementById("pin-change-note").textContent = own ? "yours is the vote server's key: changed in Cloudflare" : "6 to 20 letters or numbers";
        ["pin-new", "pin-new2", "pin-change"].forEach((id) => { document.getElementById(id).hidden = own; });
      }
      paintPeople();
    };
    paintPin();
    // Learn the name for a PIN saved before people existed.
    if (localStorage.getItem("vote-pin") && !localStorage.getItem("vote-user")) {
      ask("/check").then((d) => { localStorage.setItem("vote-user", d.user || "owner"); paintPin(); }).catch(() => {});
    }
    document.getElementById("pin-save").addEventListener("click", async () => {
      const value = pinBox.value.trim();
      if (!value) return;
      try {
        let r = null, used = value;
        for (const p of [...new Set([value, value.charAt(0).toLowerCase() + value.slice(1), value.toLowerCase()])]) {
          r = await fetch(worker + "/check", { headers: { Authorization: "Bearer " + p } });
          used = p;
          if (r.status !== 401) break;
        }
        if (r.status === 429) { say("Too many wrong PINs from this connection: wait 15 minutes, then try again."); return; }
        if (!r.ok) { say("That PIN wasn't accepted."); return; }
        const d = await r.json().catch(() => ({}));
        localStorage.setItem("vote-pin", used);
        localStorage.setItem("vote-user", d.user || "owner");
        localStorage.setItem("vote-admin", d.admin ? "1" : "");
        localStorage.removeItem("styles-done");
        pinBox.value = "";
        paintPin();
        say(d.user && d.user !== "owner" ? "Signed in as " + d.user + "." : "Signed in.");
      } catch (e) { say("Couldn't reach the vote server — try again."); }
    });
    const changeBtn = document.getElementById("pin-change");
    if (changeBtn) changeBtn.addEventListener("click", async () => {
      const a = document.getElementById("pin-new"), b = document.getElementById("pin-new2");
      const v = a.value.trim();
      if (!/^[0-9A-Za-z]{6,20}$/.test(v)) { say("A PIN is 6 to 20 letters or numbers."); return; }
      if (v !== b.value.trim()) { say("The two don't match: type the new PIN twice the same."); return; }
      try {
        await ask("/mypin", { pin: v });
        localStorage.setItem("vote-pin", v);
        a.value = ""; b.value = "";
        say("PIN changed. Use the new one on your other devices.");
      } catch (e) { say(e.message === "http 401" ? "Sign in again first." : e.message); }
    });
    document.getElementById("pin-forget").addEventListener("click", () => {
      if (!confirm("Sign out on this device? Likes and bags stay on the server.")) return;
      localStorage.removeItem("vote-pin");
      localStorage.removeItem("vote-user");
      paintPin();
      say("Signed out on this device.");
    });
    // The owner's name, as friends see it on things you send.
    const ownerBox = document.getElementById("owner-name");
    if (ownerBox && localStorage.getItem("vote-pin") && (localStorage.getItem("vote-user") || "owner") === "owner") {
      ask("/who").then((d) => { if (d.me && d.me !== "Site owner") ownerBox.value = d.me; }).catch(() => {});
      document.getElementById("owner-name-save").addEventListener("click", () => {
        const name = ownerBox.value.trim();
        if (!name) return;
        ask("/me", { name }).then(() => say("Friends will see you as " + name + ".")).catch((e) => say(e.message));
      });
    }
    document.getElementById("person-add").addEventListener("click", () => {
      const name = document.getElementById("person-name").value.trim(), p = document.getElementById("person-pin").value.trim();
      if (!name || !p) { say("Give a name and a PIN."); return; }
      ask("/people", { name, pin: p }).then(() => {
        document.getElementById("person-name").value = ""; document.getElementById("person-pin").value = "";
        say("Added " + name + ". Their PIN is " + p + ": tell them, then it's only on their device.");
        paintPeople();
      }).catch((e) => say(e.message));
    });
    const pref = (id, key, fallback) => {
      const box = document.getElementById(id);
      const v = localStorage.getItem(key);
      box.value = v === null ? fallback : v;
      box.addEventListener("change", () => { localStorage.setItem(key, box.value); say("Saved"); });
    };
    pref("set-view", "view", "cards");
    pref("set-show", "show-filter", "unvoted");
    pref("set-advance", "advance-vote", "on");
    pref("set-bconly", "bc-only", "off");
    pref("set-flow", "radio-flow", "relaxed");
    pref("set-keys", "key-names", "camelot");
    // The groups on a week's page: their order and which to show.
    const groupList = document.getElementById("set-groups");
    if (groupList) {
      let saved = {};
      try { saved = JSON.parse(localStorage.getItem("groups") || "{}"); } catch (e) { saved = {}; }
      const items = Array.from(groupList.children);
      const order = saved.order || [];
      items.sort((a, b) => (order.indexOf(a.dataset.id) + 1 || 99) - (order.indexOf(b.dataset.id) + 1 || 99) ||
        items.indexOf(a) - items.indexOf(b)).forEach((li) => groupList.appendChild(li));
      items.forEach((li) => { li.querySelector("input").checked = !(saved.hidden || []).includes(li.dataset.id); });
      const store = () => {
        const lis = Array.from(groupList.children);
        localStorage.setItem("groups", JSON.stringify({ order: lis.map((li) => li.dataset.id),
          hidden: lis.filter((li) => !li.querySelector("input").checked).map((li) => li.dataset.id) }));
        say("Saved");
      };
      groupList.addEventListener("change", store);
      groupList.addEventListener("click", (e) => {
        const b = e.target.closest("button");
        if (!b) return;
        const li = b.closest("li");
        if (b.dataset.move === "up" && li.previousElementSibling) groupList.insertBefore(li, li.previousElementSibling);
        if (b.dataset.move === "down" && li.nextElementSibling) groupList.insertBefore(li.nextElementSibling, li);
        store();
      });
      document.getElementById("set-groups-reset").addEventListener("click", () => {
        localStorage.removeItem("groups");
        location.reload();
      });
    }

    paintPresets("");
    render();
  });
})();
