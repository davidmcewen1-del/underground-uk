// Decks: two decks and a mixer for practising mixes with the set crate.
// Audio comes through the vote server's /audio pass-through (Bandcamp's links don't allow
// processing), is downloaded and decoded whole, and plays from memory through Web Audio
// (keylock in keylock-worklet.js): trim (auto gain x GAIN) -> 3-band EQ -> filter -> echo -> channel fader ->
// crossfader -> master (-> recorder).
// Beats come from beats.js, run here on the whole track when it loads (the hourly analysis's
// tempo is its starting point); grid fixes are kept per track on this device.
(function () {
  "use strict";
  const keyName = (c) => (window.keyName ? window.keyName(c) : c);
  const root = document.querySelector("main.dj");
  if (!root) return;
  const worker = (document.body.dataset.worker || "").replace(/\/$/, "");
  const pin = localStorage.getItem("vote-pin");
  const status = document.getElementById("vote-status");
  const say = (t) => { if (status) status.textContent = t; };
  // Deck session (B2B on several devices): set further down. A guest's own decks only follow the host.
  let sessRole = null;            // null, "host" or "guest"
  let sessSend = () => {};
  // Loading a track: in a session a guest asks the host (the device on the speaker) to load it.
  function loadDeck(d, id) {
    if (sessRole === "guest") {
      sessSend({ t: "load", deck: d.letter, id, item: crate[id], inf: info[id] || null });
      say("Loading on deck " + d.letter + ": " + ((crate[id] || {}).title || ""));
      return Promise.resolve();
    }
    if (sessRole === "host") loadedBy[d.letter] = myName();
    return d.load(id);
  }
  const loadedBy = {};
  // A place on the decks (version 22): taken on the first track fetched from Bandcamp, kept while the page is
  // open and awake, given back when it closes. Guests in a session share the speaker device's place.
  const deviceId = (() => { try { let d = localStorage.getItem("device-id"); if (!d) { d = Math.random().toString(36).slice(2, 12) + Date.now().toString(36); localStorage.setItem("device-id", d); } return d; } catch (e) { return "nodevice" + Date.now().toString(36); } })();
  let placeAt = 0, placeFull = null;
  const placeCall = (action, keepalive) => fetch(worker + "/place", { method: "POST", keepalive: Boolean(keepalive),
    headers: { Authorization: "Bearer " + pin, "Content-Type": "application/json" }, body: JSON.stringify({ action, device: deviceId, kind: "decks" }) });
  async function placeOk(force) {
    if (sessRole === "guest" || !worker || !pin) return;
    if (!force && placeAt && Date.now() - placeAt < 60000) return;
    let d;
    try { d = await (await placeCall("take")).json(); } catch (e) { return; } // can't ask: carry on (the fetch says if it's busy)
    if (d && d.ok === false) { placeAt = 0; placeFull = d; throw new Error("full"); }
    if (d && d.ok) { placeAt = Date.now(); placeFull = null; }
  }
  setInterval(() => { if (placeAt && document.visibilityState === "visible") placeOk(true).catch(() => say(fullText())); }, 60000);
  window.addEventListener("pagehide", () => { if (placeAt) { placeAt = 0; try { placeCall("leave", true); } catch (e) { /* gone */ } } });
  const fullText = () => "🎧 The decks are full: " + ((placeFull && placeFull.max) || 10) + " people are on. Try again when someone comes off.";
  let callIt = () => {}, myName = () => "";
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
  const CUE_COLOURS = ["#e11d48", "#f59e0b", "#eab308", "#10b981", "#06b6d4", "#3b82f6", "#8b5cf6", "#ec4899"];  // hot cues A-H
  const CUE_NAMES = "ABCDEFGH";
  const blankHot = () => CUE_COLOURS.map(() => null);
  // Waveform colours by brightness: bass red, mids orange/yellow, highs blue (32 steps).
  const PALETTE = Array.from({ length: 32 }, (_, i) => {
    const t = i / 31;
    const stops = [[230, 57, 70], [244, 162, 97], [233, 216, 166], [72, 149, 239]];
    const pos = t * (stops.length - 1), k = Math.min(stops.length - 2, Math.floor(pos)), f = pos - k;
    const c = stops[k].map((v, j) => Math.round(v + (stops[k + 1][j] - v) * f));
    return `rgb(${c[0]},${c[1]},${c[2]})`;
  });

  // --- Audio graph (made on the first tap: browsers only allow sound after one) ---------
  // master -> [speaker delay] -> main output -> (Settings EQ) -> speakers; the cue bus (each deck's
  // CUE, before its fader) and the master make the headphone feed (see Outputs, further down).
  let ctx = null, master = null, recDest = null, cueBus = null, masterMeters = null;
  function audio() {
    if (ctx) { if (ctx.state === "suspended") ctx.resume(); return ctx; }
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    master = ctx.createGain();
    cueBus = ctx.createGain();
    let mainDest = ctx.destination;
    const room = window.SoundEQ && window.SoundEQ.load();
    if (room && room.on && room.decks) { // the Settings EQ on the Decks' speakers too (not the headphones or the recording)
      const eq = window.SoundEQ.chain(ctx);
      eq.output.connect(ctx.destination);
      mainDest = eq.input;
      window.addEventListener("storage", (e) => { if (e.key === "sound-eq") eq.update(window.SoundEQ.load()); });
    }
    if (ctx.createMediaStreamDestination) { recDest = ctx.createMediaStreamDestination(); master.connect(recDest); }
    // The master meter: left and right after the master knob (a mono track shows on both).
    const tap = ctx.createGain();
    tap.channelCount = 2; tap.channelCountMode = "explicit"; tap.channelInterpretation = "speakers";
    const split = ctx.createChannelSplitter(2);
    masterMeters = [ctx.createAnalyser(), ctx.createAnalyser()];
    masterMeters.forEach((an, i) => { an.fftSize = 1024; split.connect(an, i); });
    master.connect(tap); tap.connect(split);
    makeOutputs(mainDest);
    decks.forEach((d) => d.wire());
    applyCrossfader();
    applyMaster();
    route();
    return ctx;
  }

  // --- Library: the set crate, its sets and the tempo/key analysis ---------------------
  let crate = {}, lists = {}, info = {};
  // Your liked tracks (version 22), from the same list My Selector plays: loaded when first chosen. They load and
  // play like the crate's tracks but aren't in it ("_like"), so "All saved tracks" stays what you saved.
  let likeIds = null, likesLoading = null;
  // The battle crate (version 22): in a session everyone puts in the tracks they choose (from a bag or their
  // likes) and anyone can load them. The speaker device keeps it and it's emptied when the session ends;
  // your bags stay private. A friend's track is "_battle" until you + Bag it.
  let battleList = [];   // [{ id, item, inf, by (name), who (user) }]
  const BATTLE_MAX = 600;
  const own = (id) => Boolean(crate[id]) && !crate[id]._shared && !crate[id]._like && !crate[id]._battle;
  let battlePaint = () => {};
  // Hot cues and grid fixes: kept on this device (localStorage) and on the vote server, so clearing the
  // browser or changing device loses nothing. Each change is stamped; the newest wins, track by track.
  const djData = (() => {
    const KINDS = { cues: "dj-cues:", grid: "dj-grid:" };
    let pending = { cues: {}, grid: {} }, timer = null;
    const stampOf = (kind, id) => Number(localStorage.getItem("dj-at:" + kind + ":" + id) || 0);
    function flush(keepalive) {
      clearTimeout(timer); timer = null;
      if (!worker || !pin || (!Object.keys(pending.cues).length && !Object.keys(pending.grid).length)) return;
      const body = JSON.stringify(pending);
      pending = { cues: {}, grid: {} };
      fetch(worker + "/dj", { method: "POST", keepalive: Boolean(keepalive) && body.length < 60000,
        headers: { Authorization: "Bearer " + pin, "Content-Type": "application/json" }, body }).catch(() => {
        try { const back = JSON.parse(body); ["cues", "grid"].forEach((k) => Object.assign(pending[k], back[k], pending[k])); } catch (e) { /* drop */ }
      });
    }
    document.addEventListener("visibilitychange", () => { if (document.hidden) flush(true); });
    return {
      save(kind, id, value) {
        if (!id) return;
        const at = Date.now();
        try { localStorage.setItem(KINDS[kind] + id, JSON.stringify(value)); localStorage.setItem("dj-at:" + kind + ":" + id, String(at)); } catch (e) { /* full */ }
        pending[kind][id] = { v: value, at };
        if (!timer) timer = setTimeout(flush, 10000);  // a burst of changes goes as one save
      },
      // On opening: take what's newer online; send up what's only here (cues set before this existed count as old).
      merge(doc) {
        doc = doc || {};
        for (const kind of Object.keys(KINDS)) {
          const online = doc[kind] || {};
          for (const [id, e] of Object.entries(online)) {
            if (e && e.at > stampOf(kind, id)) {
              try { localStorage.setItem(KINDS[kind] + id, JSON.stringify(e.v)); localStorage.setItem("dj-at:" + kind + ":" + id, String(e.at)); } catch (err) { /* full */ }
            }
          }
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (!k || !k.startsWith(KINDS[kind])) continue;
            const id = k.slice(KINDS[kind].length), at = stampOf(kind, id) || 1;
            if (online[id] && online[id].at >= at) continue;
            try { pending[kind][id] = { v: JSON.parse(localStorage.getItem(k)), at }; } catch (e) { /* bad */ }
          }
        }
        flush();
      },
    };
  })();
  const libBox = document.getElementById("dj-tracks");
  const source = document.getElementById("dj-source");
  const find = document.getElementById("dj-find");

  function keysMix(c1, c2) {
    if (!c1 || !c2) return false;
    const n1 = parseInt(c1, 10), n2 = parseInt(c2, 10);
    const step = Math.min((n1 - n2 + 12) % 12, (n2 - n1 + 12) % 12);
    return step === 0 || (step === 1 && c1.slice(-1) === c2.slice(-1));
  }

  // The cover picture inside an audio file: FLAC's PICTURE block, or an ID3 APIC frame (MP3,
  // and AIFF/WAV with an ID3 chunk). Null if there isn't one.
  function embeddedCover(buffer) {
    const b = new Uint8Array(buffer), dv = new DataView(buffer);
    const text = (o, n) => String.fromCharCode.apply(null, b.subarray(o, o + n));
    try {
      if (text(0, 4) === "fLaC") {
        for (let o = 4; o + 4 <= b.length;) {
          const head = b[o], len = (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
          if ((head & 0x7f) === 6) {
            let p = o + 8;
            const mimeLen = dv.getUint32(p), mime = text(p + 4, mimeLen); p += 4 + mimeLen;
            p += 4 + dv.getUint32(p) + 16;
            const size = dv.getUint32(p);
            return new Blob([b.subarray(p + 4, p + 4 + size)], { type: mime || "image/jpeg" });
          }
          if (head & 0x80) break;
          o += 4 + len;
        }
        return null;
      }
      let o = -1;
      for (let i = 0; i + 10 < b.length; i++) {
        if (b[i] === 0x49 && b[i + 1] === 0x44 && b[i + 2] === 0x33 && b[i + 3] >= 2 && b[i + 3] <= 4) { o = i; break; }
        if (i === 0 && text(0, 4) !== "FORM" && text(0, 4) !== "RIFF") break; // MP3 without a tag at the start
      }
      if (o < 0) return null;
      const ver = b[o + 3], sync = (p) => (b[p] << 21) | (b[p + 1] << 14) | (b[p + 2] << 7) | b[p + 3];
      const end = o + 10 + sync(o + 6);
      for (let p = o + 10; p + 10 < end;) {
        const idf = text(p, 4), size = ver === 4 ? sync(p + 4) : dv.getUint32(p + 4);
        if (!/^[A-Z0-9]{4}$/.test(idf) || size <= 0) break;
        if (idf === "APIC") {
          const enc = b[p + 10];
          let q = p + 11;
          let mime = "";
          while (b[q]) mime += String.fromCharCode(b[q++]);
          q += 2; // the end of the type, and the picture type
          if (enc === 1 || enc === 2) { while (b[q] || b[q + 1]) q += 2; q += 2; } else { while (b[q]) q++; q++; }
          return new Blob([b.subarray(q, p + 10 + size)], { type: mime.includes("/") ? mime : "image/jpeg" });
        }
        p += 10 + size;
      }
    } catch (e) { /* no cover we can read */ }
    return null;
  }

  // A record's cover (or a plain square while there isn't one).
  function cover(src, cls) {
    if (!src) { const n = el("div", cls + " noart", "♪"); n.setAttribute("aria-hidden", "true"); return n; }
    const img = el("img", cls);
    img.src = src; img.alt = ""; img.loading = "lazy"; img.referrerPolicy = "no-referrer";
    return img;
  }

  // The chosen set in its order, or every saved track by tempo.
  const byTempo = (x, y) => ((info[x] || {}).bpm || 999) - ((info[y] || {}).bpm || 999);
  const setIds = () => (source.value === "__battle" ? battleList.map((b) => b.id).filter((x) => crate[x])
    : source.value === "__likes" ? (likeIds || []).slice()
      : source.value && lists[source.value] ? lists[source.value].tracks.filter((x) => crate[x])
        : Object.keys(crate).filter(own).sort(byTempo));
  function loadLikes() {
    if (likesLoading) return likesLoading;
    const who = localStorage.getItem("vote-user");
    const src = who && who !== "owner"
      ? call("/personal?part=radio").then(async (d) => {
        if (!d || !d.zip) return { releases: [] };
        const bytes = Uint8Array.from(atob(d.zip), (c) => c.charCodeAt(0));
        return JSON.parse(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text());
      })
      : fetch("radio-data.json?v=" + Math.floor(Date.now() / 3.6e6)).then((r) => (r.ok ? r.json() : { releases: [] }));
    likesLoading = src.then((d) => {
      const ids = [];
      (d.releases || []).forEach((r) => (r.tr || []).filter((t) => !t[2] || t[2] >= 60).forEach((t) => {
        const id = (r.p || "") + ":" + t[0];
        if (!/^bc:(album|track):\d{1,15}:\d{1,3}$/.test(id)) return;
        if (!crate[id]) crate[id] = { title: t[1] || r.t, artist: r.a, release: r.t, rkey: r.k, url: "", n: t[0], art: r.art || "", _like: true };
        if (!info[id]) info[id] = { bpm: t[3] || 0, camelot: t[4] || "", art: r.art || "" };
        ids.push(id);
      }));
      likeIds = ids.sort(byTempo);
      return likeIds;
    }).catch(() => { likesLoading = null; likeIds = []; return []; });
    return likesLoading;
  }
  // Loading over a playing deck: a second tap within 3 seconds, not the browser's confirm box (on the iPad
  // that box pauses all web audio, so both decks stopped).
  function sure(button, deck, go) {
    if (!deck.playing() || button.classList.contains("arm")) {
      clearTimeout(button._arm);
      button.classList.remove("arm");
      if (button._label !== undefined) { button.textContent = button._label; delete button._label; }
      go();
      return;
    }
    button._label = button.textContent;
    button.classList.add("arm");
    if (button.classList.contains("dj-load")) button.textContent = "Replace " + deck.letter + "?";
    else button.setAttribute("data-arm", "Tap again: replace deck " + deck.letter);
    button._arm = setTimeout(() => {
      button.classList.remove("arm");
      button.removeAttribute("data-arm");
      if (button._label !== undefined && button.classList.contains("dj-load")) button.textContent = button._label;
      delete button._label;
    }, 3000);
  }

  // Dragging a track in the record bag by its ☰ grip (only when a set is chosen and the find box is
  // empty): it moves as you go, the bag scrolls near its edges, and the new order is saved to the set.
  let libDrag = false, libPending = false;
  function dragRow(e, grip, row, listId) {
    e.preventDefault();
    const who = e.pointerId;
    const hold = () => { try { grip.setPointerCapture(who); } catch (err) { /* finger already up */ } };
    hold();
    libDrag = true;
    row.classList.add("dragging");
    let sc = libBox;
    while (sc && sc !== document.body && !(sc.scrollHeight > sc.clientHeight && /(auto|scroll)/.test(getComputedStyle(sc).overflowY))) sc = sc.parentElement;
    if (!sc || sc === document.body) sc = null; // the page itself scrolls
    const start = Array.from(libBox.querySelectorAll(".dj-track")).map((r) => r.dataset.id).join();
    let x = e.clientX, y = e.clientY, raf = 0;
    const place = () => {
      const box = sc ? sc.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
      row.style.pointerEvents = "none";
      const under = document.elementFromPoint(x, Math.max(box.top + 4, Math.min(box.bottom - 4, y)));
      row.style.pointerEvents = "";
      const t = under && under.closest(".dj-track");
      if (!t || t === row || t.parentNode !== libBox) return;
      const rows = Array.from(libBox.querySelectorAll(".dj-track"));
      libBox.insertBefore(row, rows.indexOf(t) < rows.indexOf(row) ? t : t.nextSibling);
      hold();
    };
    const tick = () => {
      const box = sc ? sc.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
      const edge = 50;
      const v = y < box.top + edge ? -Math.min(30, (box.top + edge - y) / 2) : y > box.bottom - edge ? Math.min(30, (y - (box.bottom - edge)) / 2) : 0;
      if (v) { if (sc) sc.scrollTop += v; else window.scrollBy(0, v); place(); }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    const move = (ev) => { if (ev.pointerId !== who) return; ev.preventDefault(); x = ev.clientX; y = ev.clientY; place(); };
    const end = (ev) => {
      if (ev.pointerId !== who) return;
      cancelAnimationFrame(raf);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      row.classList.remove("dragging");
      libDrag = false;
      const order = Array.from(libBox.querySelectorAll(".dj-track")).map((r) => r.dataset.id);
      if (order.join() !== start && lists[listId]) {
        const shown = new Set(order), next = order.slice();
        const tracks = lists[listId].tracks.map((t) => (shown.has(t) ? next.shift() : t));
        lists[listId].tracks = tracks;
        fetch(worker + "/lists", { method: "POST", headers: { Authorization: "Bearer " + pin, "Content-Type": "application/json" },
          body: JSON.stringify({ id: listId, tracks }) })
          .then((r) => (r.ok ? r.json() : Promise.reject(new Error("http " + r.status))))
          .then((r) => { if (r.list) lists[listId] = r.list; })
          .catch(() => say("Couldn't save the new order"));
      }
      if (libPending || order.join() !== start) { libPending = false; renderLib(); }
    };
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  }

  function renderLib() {
    if (libDrag) { libPending = true; return; } // redraw once the dragged track is let go
    const q = (find.value || "").toLowerCase();
    let ids = setIds();
    if (q) ids = ids.filter((x) => (crate[x].title + " " + crate[x].artist).toLowerCase().includes(q));
    // Mark what mixes with the deck that's playing and loudest on the crossfader.
    const live = decks.filter((d) => d.playing()).sort((d1, d2) => d2.level() - d1.level())[0];
    libBox.innerHTML = "";
    const inBattle = source.value === "__battle";
    if (source.value === "__likes" && !likeIds) { libBox.appendChild(el("p", "none", "Getting your liked tracks…")); return; }
    if (!ids.length) {
      libBox.appendChild(el("p", "none", inBattle ? "The battle crate is empty. Pick tracks from your bags or your liked tracks and tap ⚔ to put them in: everyone in the session can load them."
        : source.value === "__likes" ? "No liked tracks to play yet: 👍 records in the shop, and their tracks come here."
          : Object.keys(crate).length ? "No tracks here." : "Your crate is empty: tap + Bag in the player on any Bandcamp record to add tracks."));
      return;
    }
    if (sessRole && !inBattle && !q) {
      const room = BATTLE_MAX - battleList.length, n = Math.min(room, ids.filter((x) => !battleList.some((b) => b.id === x)).length);
      if (n > 0) {
        const all = el("button", "btn dj-battle-all", "⚔ Put all " + n + " in the battle crate");
        all.type = "button";
        all.addEventListener("click", () => battlePut(ids));
        libBox.appendChild(all);
      }
    }
    ids.forEach((id) => {
      const t = crate[id], a = info[id] || {};
      const row = el("div", "dj-track");
      row.dataset.id = id;
      if (source.value && lists[source.value] && !q) {
        const grip = el("button", "set-grip", "☰");
        grip.type = "button"; grip.setAttribute("aria-label", "Drag to move");
        grip.addEventListener("pointerdown", (e) => dragRow(e, grip, row, source.value));
        row.appendChild(grip);
      }
      if (decks.some((d) => d.id === id)) row.classList.add("loaded");
      if (live && live.id !== id && a.bpm && live.bpmNow() && keysMix(live.key(), a.camelot) &&
          Math.abs(a.bpm - live.bpmNow()) / live.bpmNow() <= 0.06) row.classList.add("fits");
      row.appendChild(cover(a.art || t.art, "dj-art"));
      const names = el("div", "dj-names");
      names.appendChild(el("strong", "", t.title));
      const inB = battleList.find((b) => b.id === id);
      names.appendChild(el("span", "", t.artist + (inBattle && inB ? " · ⚔ " + inB.by : "")));
      row.appendChild(names);
      row.appendChild(el("span", "dj-meta", (offline.has(id) ? "⬇ " : "") + (a.bpm ? Math.round(a.bpm) + " · " + keyName(a.camelot) : "…")));
      const call = el("button", "btn dj-call", "📣");
      call.type = "button";
      call.setAttribute("aria-label", "Call it: tell everyone in the session this is next");
      call.addEventListener("click", () => callIt(id));
      row.appendChild(call);
      if (sessRole && inB && inB.who === meWho() && inBattle) {
        const out = el("button", "btn dj-battle", "✕");
        out.type = "button"; out.setAttribute("aria-label", "Take out of the battle crate");
        out.addEventListener("click", () => battleDrop([id]));
        row.appendChild(out);
      } else if (sessRole && inBattle && !own(id)) {
        const keep = el("button", "btn dj-battle", "+ Bag");
        keep.type = "button"; keep.setAttribute("aria-label", "Keep it: add to your crate");
        keep.addEventListener("click", () => keepTrack(id, keep));
        row.appendChild(keep);
      } else if (sessRole && !inBattle) {
        const put = el("button", "btn dj-battle", "⚔");
        put.type = "button"; put.setAttribute("aria-pressed", String(Boolean(inB)));
        put.setAttribute("aria-label", inB ? "In the battle crate" + (inB.who === meWho() ? ": tap to take it out" : "") : "Put in the battle crate");
        put.addEventListener("click", () => (inB ? (inB.who === meWho() && battleDrop([id])) : battlePut([id])));
        row.appendChild(put);
      }
      decks.forEach((d) => {
        const b = el("button", "btn dj-load", d.letter);
        b.type = "button";
        b.setAttribute("aria-label", "Load on deck " + d.letter);
        b.addEventListener("click", () => sure(b, d, () => loadDeck(d, id)));
        row.appendChild(b);
      });
      libBox.appendChild(row);
    });
  }


  // --- Mixes well with: the best next tracks for the deck that's playing ----------------------
  // Keys that blend (the same, one step round the Camelot wheel, or the relative major/minor)
  // and a tempo within 8% (half or double time counts), best first. Tracks already played on a
  // deck this session are left out.
  const nextBox = document.getElementById("dj-next");
  const playedNow = new Set();
  let nextSig = "";
  function renderNext() {
    if (!nextBox) return;
    decks.forEach((d) => { if (d.id && d.playing()) playedNow.add(d.id); });
    const live = decks.filter((d) => d.playing()).sort((d1, d2) => d2.level() - d1.level())[0]
      || decks.filter((d) => d.id && d.bpmNow())[0];
    const refBpm = live ? live.bpmNow() : 0;
    let picks = [];
    if (live && refBpm) {
      const pool = setIds();
      picks = pool.filter((x) => !playedNow.has(x) && !decks.some((d) => d.id === x) && (info[x] || {}).bpm)
        .map((x) => {
          const a = info[x];
          const off = Math.min(...[1, 2, 0.5].map((m) => Math.abs(a.bpm * m - refBpm) / refBpm));
          const k = !live.key() || !a.camelot ? 1.5 : live.key() === a.camelot ? 0 : keysMix(live.key(), a.camelot) ? 1 : 9;
          return { id: x, off, score: k + off * 25 };
        })
        .filter((p) => p.off <= 0.08 && p.score < 9)
        .sort((p, q) => p.score - q.score).slice(0, 6);
    }
    const sig = (live ? live.letter + live.id + Math.round(refBpm) : "") + picks.map((p) => p.id).join();
    if (sig === nextSig) return;
    nextSig = sig;
    nextBox.innerHTML = "";
    nextBox.hidden = !picks.length;
    if (!picks.length) return;
    const other = decks.find((d) => d !== live);
    nextBox.appendChild(el("p", "dj-next-head", "Mixes well with deck " + live.letter + " (" + Math.round(refBpm) + " BPM" + (live.key() ? ", " + keyName(live.key()) : "") + "):"));
    const strip = el("div", "dj-next-row");
    picks.forEach((p) => {
      const t = crate[p.id], a = info[p.id];
      const tile = el("button", "dj-next-tile");
      tile.type = "button";
      tile.setAttribute("aria-label", "Load " + t.title + " on deck " + other.letter);
      tile.appendChild(cover(a.art || t.art, "dj-next-art"));
      tile.appendChild(el("strong", "", t.title));
      tile.appendChild(el("span", "dj-meta", Math.round(a.bpm) + " · " + (keyName(a.camelot) || "?") + " → " + other.letter));
      tile.addEventListener("click", () => sure(tile, other, () => loadDeck(other, p.id)));
      strip.appendChild(tile);
    });
    nextBox.appendChild(strip);
  }
  setInterval(renderNext, 1500);

  // --- Gig mode: save the tracks for playing without internet -------------------------------
  // Each track's audio, your crate, the covers and this page are kept on the iPad (the browser's
  // own storage). The Decks use the saved audio first; sw.js hands over the rest when offline.
  const GIG = "gig";
  const audioKey = (x) => new URL("gig-audio/" + encodeURIComponent(x), location.href).href;
  const offline = new Set();
  const offBtn = document.getElementById("dj-offline"), offClear = document.getElementById("dj-offline-clear");
  const offNote = document.getElementById("dj-offline-note");
  const canSave = "caches" in window && "serviceWorker" in navigator;
  async function savedAudio(x) {
    if (!("caches" in window)) return null;
    try { const r = await (await caches.open(GIG)).match(audioKey(x)); return r ? r.arrayBuffer() : null; } catch (e) { return null; }
  }
  async function countSaved() {
    if (!canSave) return;
    const keys = await (await caches.open(GIG)).keys();
    offline.clear();
    keys.forEach((r) => { const m = r.url.match(/gig-audio\/([^?#]+)$/); if (m) offline.add(decodeURIComponent(m[1])); });
    offClear.hidden = !offline.size;
    let note = offline.size ? offline.size + " track" + (offline.size === 1 ? "" : "s") + " saved for offline" : "";
    try {
      const est = await navigator.storage.estimate();
      if (offline.size && est.usage) note += " (" + Math.round(est.usage / 1048576) + " MB)";
    } catch (e) { /* no estimate */ }
    offNote.textContent = note;
  }
  async function saveOffline() {
    const ids = setIds();
    if (!ids.length) return;
    offBtn.disabled = true;
    try {
      await navigator.serviceWorker.register("sw.js");
      try { await navigator.storage.persist(); } catch (e) { /* the iPad may decide itself */ }
      const cache = await caches.open(GIG);
      // The page and its scripts, the crate and the track data
      const files = [location.href.split("#")[0], ...Array.from(document.querySelectorAll("script[src]"), (s) => s.src),
        ...Array.from(document.querySelectorAll('link[rel="stylesheet"]'), (l) => l.href), workletUrl, "set-data.json"];
      for (const f of files) { try { const r = await fetch(f, { cache: "reload" }); if (r.ok) await cache.put(f, r); } catch (e) { /* next */ } }
      for (const path of ["/set", "/lists"]) {
        try {
          const r = await fetch(worker + path, { headers: { "Content-Type": "application/json", "Authorization": "Bearer " + pin } });
          if (r.ok) await cache.put(worker + path, r);
        } catch (e) { /* next */ }
      }
      const refs = {};
      let done = 0, failed = 0;
      for (const x of ids) {
        offNote.textContent = "Saving " + (done + failed + 1) + " of " + ids.length + "…";
        try {
          const a = info[x] || {}, t = crate[x];
          if (a.art || t.art) { try { await cache.put(a.art || t.art, await fetch(a.art || t.art, { mode: "no-cors" })); } catch (e) { /* no cover */ } }
          if (offline.has(x)) { done++; continue; }
          const ref = x.split(":").slice(0, 3).join(":"), n = Number(x.split(":")[3]);
          if (!refs[ref]) {
            const u = worker + "/tracks?ref=" + encodeURIComponent(ref);
            const r = await fetch(u);
            await cache.put(u, r.clone());
            refs[ref] = await r.json();
            if (refs[ref].art) { try { await cache.put(refs[ref].art, await fetch(refs[ref].art, { mode: "no-cors" })); } catch (e) { /* no cover */ } }
          }
          const track = (refs[ref].tracks || [])[n];
          if (!track) throw new Error("not streamable");
          const res = await fetch(worker + "/audio?u=" + encodeURIComponent(track.url));
          if (!res.ok) throw new Error("audio " + res.status);
          await cache.put(audioKey(x), new Response(await res.arrayBuffer(), { headers: { "Content-Type": "audio/mpeg" } }));
          offline.add(x);
          done++;
        } catch (e) { failed++; }
      }
      await countSaved();
      offNote.textContent = (failed ? "Saved " + done + " of " + ids.length + " (" + failed + " couldn't be saved: tap again to retry). " : "All " + done + " saved: the Decks will play them without internet. ")
        + offNote.textContent;
      renderLib();
    } catch (e) {
      offNote.textContent = "Couldn't save for offline: " + e.message;
    } finally {
      offBtn.disabled = false;
    }
  }
  if (canSave) {
    offBtn.addEventListener("click", saveOffline);
    offClear.addEventListener("click", async () => {
      if (!confirm("Remove the saved offline copies from this iPad?")) return;
      await caches.delete(GIG);
      await countSaved();
      renderLib();
    });
    countSaved().then(renderLib).catch(() => {});
  } else {
    offBtn.hidden = true;
  }

  // --- A deck's player: the decoded track played by Web Audio ---------------------------
  // Not the browser's <audio> player: on the iPad that stutters whenever its speed changes.
  // Here speed changes are sample-smooth, loops are sample-exact, and the play position is
  // worked out from the audio clock, so both decks are measured at the very same instant.
  // It offers the few parts of <audio> the deck uses (currentTime, play, pause, paused,
  // duration, playbackRate, "play"/"ended" events), plus loops and keylock.
  const workletUrl = (document.currentScript && document.currentScript.src || "assets/dj.js").replace(/dj\.js/, "keylock-worklet.js");
  let workletReady = null;
  function Player() {
    let buffer = null, paused = true, rate = 1, keylock = true, loopSpan = null;
    let offset = 0, t0 = 0, src = null, srcGain = null;
    let input = null, shifter = null, lag = { d: 0, frame: 0, ratio: 1 };
    const listeners = {};
    const emit = (type) => (listeners[type] || []).forEach((f) => f());
    const now = () => ctx.currentTime;
    // Where the buffer's read point is now (in track seconds), loops included.
    function rawPos() {
      if (paused || !src) return offset;
      let p = offset + (now() - t0) * rate;
      if (loopSpan && offset <= loopSpan.end + 1e-4 && p >= loopSpan.end) {
        const len = loopSpan.end - loopSpan.start;
        p = loopSpan.start + ((p - loopSpan.end) % len);
      }
      return Math.min(p, buffer ? buffer.duration : p);
    }
    // How far behind the read point the sound you hear is: the keylock's delay, in samples.
    function delaySamples() {
      if (!shifter) return 0;
      const frames = now() * ctx.sampleRate - lag.frame;
      return Math.max(0, lag.d + (1 - lag.ratio) * frames);
    }
    const heardLag = () => (rate * delaySamples()) / ctx.sampleRate;
    function stopSource(fade) {
      if (!src) return;
      const s = src, g = srcGain, t = now();
      s.onended = null;
      g.gain.setValueAtTime(g.gain.value, t);
      g.gain.linearRampToValueAtTime(0, t + fade);
      try { s.stop(t + fade + 0.005); } catch (e) { /* already stopped */ }
      src = null; srcGain = null;
    }
    function startSource(at) {
      const s = ctx.createBufferSource(), g = ctx.createGain(), t = now();
      s.buffer = buffer;
      s.playbackRate.value = rate;
      if (loopSpan && at < loopSpan.end) { s.loop = true; s.loopStart = loopSpan.start; s.loopEnd = loopSpan.end; }
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(1, t + 0.004);
      s.connect(g); g.connect(input);
      s.onended = () => { if (src === s) { src = null; paused = true; offset = buffer.duration; emit("ended"); } };
      s.start(t, Math.max(0, Math.min(at, buffer.duration - 0.001)));
      src = s; srcGain = g; offset = at; t0 = t;
    }
    function applyRatio() {
      if (shifter) shifter.parameters.get("ratio").setValueAtTime(keylock ? 1 / rate : 1, now());
    }
    const p = {
      // Join the deck's channel strip (called once the audio is running).
      connect(dest) {
        input = ctx.createGain();
        input.connect(dest);
        if (!ctx.audioWorklet) return;
        workletReady = workletReady || ctx.audioWorklet.addModule(workletUrl);
        workletReady.then(() => {
          shifter = new AudioWorkletNode(ctx, "keylock", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
          shifter.port.onmessage = (e) => { lag = e.data; };
          input.disconnect(); input.connect(shifter); shifter.connect(dest);
          applyRatio();
        }).catch(() => { /* no keylock: pitch follows tempo */ });
      },
      setBuffer(b) { p.pause(); buffer = b; offset = 0; },
      get src() { return buffer ? "loaded" : ""; },
      get duration() { return buffer ? buffer.duration : NaN; },
      get paused() { return paused; },
      // The position you hear: the read point less the keylock's delay while playing.
      get currentTime() { return paused ? offset : Math.max(0, rawPos() - heardLag()); },
      set currentTime(t) {
        if (!buffer) return;
        t = Math.max(0, Math.min(buffer.duration, t));
        if (paused) { offset = t; return; }
        stopSource(0.004);
        startSource(t + heardLag());
      },
      get playbackRate() { return rate; },
      set playbackRate(r) {
        if (!paused && src) { offset = rawPos(); t0 = now(); src.playbackRate.setValueAtTime(r, t0); }
        rate = r;
        applyRatio();
      },
      set keylock(on) { keylock = on; applyRatio(); },
      // A loop starts or changes: the sound restarts from the same spot with the loop set before it starts
      // (the iPad ignores loop changes on a sound already playing). If the loop's end is already behind the
      // play point (OUT pressed just after the beat), it goes round to the matching spot in the loop, as a CDJ does.
      setLoop(l) {
        const playing = !paused && src;
        let at = playing ? rawPos() : offset;
        loopSpan = l ? { start: l.start, end: l.end } : null;
        if (loopSpan && at >= loopSpan.end) {
          const len = loopSpan.end - loopSpan.start;
          at = len > 0.01 ? loopSpan.start + ((at - loopSpan.end) % len) : loopSpan.start;
        }
        if (playing) { stopSource(0.004); startSource(at); } else offset = at;
      },
      play() {
        if (!buffer || !paused) return Promise.resolve();
        try { // the site's player, still going from another page, stops for the decks
          const site = window.parent !== window && window.parent.__siteShell;
          if (site) site.audio.pause();
        } catch (e) { /* not in the site's frame */ }
        if (ctx.state === "suspended") ctx.resume();
        paused = false;
        startSource(offset >= buffer.duration - 0.01 ? 0 : offset);
        emit("play");
        return Promise.resolve();
      },
      pause() {
        if (paused) return;
        offset = Math.max(0, rawPos() - heardLag());
        paused = true;
        stopSource(0.006);
      },
      addEventListener(type, f) { (listeners[type] = listeners[type] || []).push(f); },
    };
    return p;
  }

  // --- A deck ---------------------------------------------------------------------------
  function Deck(box) {
    const letter = box.dataset.deck.toUpperCase();
    box.innerHTML = `
      <div class="deck-head"><span class="deck-letter">${letter}</span><div class="d-art noart" aria-hidden="true">♪</div>
        <div class="deck-names"><strong class="d-title">Load a track below</strong><span class="d-artist"></span></div>
        <div class="d-bpm"><span class="d-bpm-n">—</span><small>BPM</small><span class="d-key"></span></div>
        <label class="btn d-file" title="Play a file from this device (FLAC, WAV, AIFF, MP3…)" aria-label="Play a file from this device">📁
          <input type="file" accept="audio/*,.flac,.wav,.aif,.aiff,.m4a,.alac,.mp3" hidden></label></div>
      <canvas class="d-zoom" height="96"></canvas>
      <div class="d-phase" title="Beat phase against the other deck"><i></i></div>
      <canvas class="d-wave" height="44"></canvas>
      <div class="d-time"><span class="d-pos">0:00</span><span class="d-gain"></span><span class="d-left"></span></div>
      <div class="d-main"><div class="d-left">
      <div class="d-controls">
        <button type="button" class="btn d-cue" aria-label="CUE (hold to play from the cue)">CUE</button>
        <button type="button" class="btn d-play" aria-label="Play">▶</button>
        <div class="d-side">
          <button type="button" class="btn d-sync">SYNC</button>
          <div class="d-nudges"><button type="button" class="btn d-nudge" data-n="-1" aria-label="Nudge back (hold)">◀◀</button><button type="button" class="btn d-nudge" data-n="1" aria-label="Nudge forward (hold)">▶▶</button></div>
        </div>
      </div>
      <div class="d-pads" data-bank="0">${CUE_COLOURS.map((c, i) => `<button type="button" class="pad" data-cue="${i}" style="--pad:${c}" aria-label="Hot cue ${CUE_NAMES[i]}" data-bank="${i < 4 ? 0 : 1}">${CUE_NAMES[i]}</button>`).join("")}<button type="button" class="d-bank" aria-label="Show hot cues E to H">E–H</button></div>
      <div class="d-loops">
        <span class="row-label">LOOP</span>
        ${[1, 2, 4, 8, 16].map((n) => `<button type="button" class="btn loop" data-beats="${n}">${n}</button>`).join("")}
        <button type="button" class="btn loop-size" data-f="0.5" aria-label="Halve the loop">½</button>
        <button type="button" class="btn loop-size" data-f="2" aria-label="Double the loop">×2</button>
      </div>
      <div class="d-loops">
        <button type="button" class="btn loop-in" aria-label="Loop in">IN</button>
        <button type="button" class="btn loop-out" aria-label="Loop out">OUT</button>
        <button type="button" class="btn reloop" aria-label="Reloop or exit the loop">RELOOP/EXIT</button>
        <span class="row-label">JUMP</span>
        <button type="button" class="btn jump" data-beats="-8">−8</button>
        <button type="button" class="btn jump" data-beats="8">+8</button>
        <button type="button" class="btn d-gridbtn" aria-pressed="false" aria-label="Fix the beat grid">GRID</button>
      </div>
      <div class="d-loops d-grid" hidden>
        <span class="row-label">GRID</span>
        <button type="button" class="btn grid-fix" data-fix="half" aria-label="Halve the tempo">÷2</button>
        <button type="button" class="btn grid-fix" data-fix="double" aria-label="Double the tempo">×2</button>
        <button type="button" class="btn grid-fix" data-fix="early" aria-label="Move the grid earlier (hold to keep moving)">◀</button>
        <button type="button" class="btn grid-fix" data-fix="late" aria-label="Move the grid later (hold to keep moving)">▶</button>
        <button type="button" class="btn grid-fix" data-fix="bar" aria-label="Make the nearest beat bar 1">BAR 1</button>
        <button type="button" class="btn grid-fix" data-fix="reset" aria-label="Back to the analysed grid">↺</button>
        <span class="d-gridinfo"></span>
      </div>
      </div>
      <div class="d-tempo">
        <button type="button" class="btn d-lock" aria-pressed="true" title="Keylock: the key stays put when the tempo moves">MASTER<br>TEMPO</button>
        <button type="button" class="d-range" aria-label="Tempo range: tap to change">±10</button>
        <div class="d-fader"><input type="range" min="-10" max="10" step="0.05" value="0" aria-label="Tempo (minus at the top)"></div>
        <button type="button" class="d-pct" aria-label="Tempo: tap to reset">0.00%</button>
      </div></div>`;
    const $ = (s) => box.querySelector(s);
    const media = Player();
    let id = null, bpm = 0, grid = null, camelot = "", peaks = null, overview = null, cue = 0, nudge = 0, url = null;
    let autoGain = 1, hot = blankHot(), loop = null, loopIn = null, lastLoop = null, previewing = false, latched = false;
    // Beats: from the browser's own beat tracking of the whole track (or, until that's done,
    // a straight grid from the hourly analysis), with any grid fixes for this track applied.
    let baseBeats = null, baseBar0 = 0, beats = null, bar0 = 0, gridKind = "";
    let fix = { mult: 1, shift: 0, bar: null };
    // Sync: locked to the other deck, with small tempo corrections to hold the beats together.
    let locked = false, syncRate = 1, corr = 0, bias = 0, bend = 0, lastFollow = 0;
    let errs = [], lastAdjust = 0, lastSeek = 0, farSince = 0, rateShown = 1, forced = 0;
    const nodes = {};
    let meterBuf = null;
    const tempo = $(".d-tempo input");
    const hasGrid = () => Boolean(beats && beats.length > 8);
    function idxAt(t) {                                     // beats since the first beat (fractional)
      const b = beats, n = b.length;
      if (t <= b[0]) return (t - b[0]) / (b[1] - b[0]);
      if (t >= b[n - 1]) return n - 1 + (t - b[n - 1]) / (b[n - 1] - b[n - 2]);
      let lo = 0, hi = n - 1;
      while (hi - lo > 1) { const m = (lo + hi) >> 1; if (b[m] <= t) lo = m; else hi = m; }
      return lo + (t - b[lo]) / (b[lo + 1] - b[lo]);
    }
    function timeAt(i) {                                    // the time of beat i (fractional)
      const b = beats, n = b.length;
      if (i <= 0) return b[0] + i * (b[1] - b[0]);
      if (i >= n - 1) return b[n - 1] + (i - (n - 1)) * (b[n - 1] - b[n - 2]);
      const k = Math.floor(i);
      return b[k] + (i - k) * (b[k + 1] - b[k]);
    }
    const phaseAt = (t) => (hasGrid() ? idxAt(t) : 0);
    function period(t) {                                    // the local beat length, in track time
      if (!hasGrid()) return bpm ? 60 / bpm : 0;
      const k = Math.max(0, Math.min(beats.length - 2, Math.floor(idxAt(t === undefined ? media.currentTime || 0 : t))));
      return beats[k + 1] - beats[k];
    }
    const localBpm = (t) => { const p = period(t); return p ? 60 / p : bpm; };
    const snap = (t, how) => (hasGrid() ? Math.max(0, timeAt((how === "floor" ? Math.floor : Math.round)(idxAt(t) + 1e-6))) : t);

    function buildBeats() {
      if (!baseBeats) { beats = null; return; }
      let b = Array.from(baseBeats);
      if (fix.mult === 2) { const out = []; b.forEach((x, i) => { out.push(x); if (i < b.length - 1) out.push((x + b[i + 1]) / 2); }); b = out; }
      if (fix.mult === 0.5) b = b.filter((_, i) => (i - baseBar0) % 2 === 0);
      if (fix.shift) b = b.map((x) => x + fix.shift);
      beats = Float64Array.from(b);
      const fromAnalysis = fix.mult === 2 ? baseBar0 * 2 : fix.mult === 0.5 ? Math.floor(baseBar0 / 2) : baseBar0;
      bar0 = fix.bar === null ? fromAnalysis : fix.bar;
      const g = $(".d-gridinfo");
      const fixed = fix.mult !== 1 || fix.shift || fix.bar !== null;
      if (g) g.textContent = [fix.mult === 2 ? "×2" : fix.mult === 0.5 ? "÷2" : "", fix.shift ? (fix.shift > 0 ? "+" : "") + Math.round(fix.shift * 1000) + " ms" : "",
        fix.bar !== null ? "bar 1 set" : ""].filter(Boolean).join(" · ") || gridKind;
      $(".d-gridbtn").classList.toggle("has", Boolean(fixed));   // a dot: this track's grid has been fixed
      paintBpm();
    }
    // Where the music starts: the first moment either channel passes -40 dBFS (in 5 ms steps), less 5 ms.
    function firstSound(buf) {
      const step = Math.max(1, Math.round(buf.sampleRate * 0.005)), lim = Math.min(buf.length, buf.sampleRate * 60);
      const chans = []; for (let c = 0; c < Math.min(2, buf.numberOfChannels); c++) chans.push(buf.getChannelData(c));
      for (let i = 0; i < lim; i += step) {
        for (const ch of chans) {
          for (let j = i; j < Math.min(i + step, lim); j++) if (Math.abs(ch[j]) > 0.01) return Math.max(0, i / buf.sampleRate - 0.005);
        }
      }
      return 0;
    }
    function straightGrid(anchor, b, until) {               // from the hourly analysis, until our own is ready
      const p = 60 / b, out = [];
      for (let t = anchor; t < until; t += p) out.push(t);
      return Float64Array.from(out);
    }

    const d = {
      letter, media, nodes,
      get id() { return id; },
      playing: () => !media.paused,
      key: () => camelot,
      rate: () => 1 + Number(tempo.value) / 100,
      bpmNow: () => (bpm ? localBpm() * d.rate() : 0),
      beatPhase: () => phaseAt(media.currentTime || 0),
      locked: () => locked,
      unlock() { if (locked) { locked = false; corr = 0; errs = []; setRate(); paintSync(); } },
      hasGrid,
      // For the auto mix.
      pos: () => media.currentTime || 0,
      duration: () => media.duration || 0,
      seek(t) { media.currentTime = t; },
      start() { audio(); return media.play(); },
      stop() { media.pause(); },
      lock() { if (!locked) $(".d-sync").click(); return locked; },
      setTempo(pct) { d.unlock(); fitRange(pct); tempo.value = pct; setRate(); },
      tempoPct: () => Number(tempo.value),
      beatLen: () => period(),
      // The first bar line at or after t (or at or before, with `before`), counting bars in groups of
      // `every` from bar 1, so 4 gives 4-bar phrase starts. Null without a beat grid.
      barLine(t, every, before) {
        if (!hasGrid()) return null;
        const step = 4 * (every || 1);
        let i = before ? Math.floor(idxAt(t) + 1e-6) : Math.ceil(idxAt(t) - 1e-6);
        const off = (((i - bar0) % step) + step) % step;
        i = before ? i - off : i + (off ? step - off : 0);
        return i >= 0 ? timeAt(i) : null;
      },
      level: () => (nodes.xf ? nodes.xf.gain.value * nodes.fader.gain.value : 0),
      speed: () => media.playbackRate || 1,
      force(r) { forced = r || 0; setRate(); }, // a session guest: play at the host's speed
      // Loudness bar by bar (from the waveform), from the first downbeat: [{t, e}], for finding intros and outros.
      bars() {
        if (!hasGrid() || !peaks) return null;
        const out = [], end = media.duration || 0;
        for (let i = ((bar0 % 4) + 4) % 4; timeAt(i + 4) <= end + 0.01; i += 4) {
          const t0 = timeAt(i), t1 = timeAt(i + 4);
          const a = Math.max(0, Math.floor(t0 * peaks.rate)), b = Math.min(peaks.length, Math.ceil(t1 * peaks.rate));
          let sum = 0;
          for (let k = a; k < b; k++) sum += peaks[k];
          out.push({ t: t0, e: b > a ? sum / (b - a) : 0 });
        }
        return out.length >= 8 ? out : null;
      },
      wire() {
        nodes.trim = ctx.createGain();
        nodes.low = ctx.createBiquadFilter(); nodes.low.type = "lowshelf"; nodes.low.frequency.value = 250;
        nodes.mid = ctx.createBiquadFilter(); nodes.mid.type = "peaking"; nodes.mid.frequency.value = 1000; nodes.mid.Q.value = 0.7;
        nodes.high = ctx.createBiquadFilter(); nodes.high.type = "highshelf"; nodes.high.frequency.value = 4000;
        nodes.filter = ctx.createBiquadFilter(); nodes.filter.type = "lowpass"; nodes.filter.frequency.value = 22000; nodes.filter.Q.value = 1;
        nodes.delay = ctx.createDelay(4); nodes.feedback = ctx.createGain(); nodes.wet = ctx.createGain(); nodes.wet.gain.value = 0;
        nodes.pre = ctx.createGain();                                        // after EQ/filter/echo, before the fader
        nodes.pfl = ctx.createGain(); nodes.pfl.gain.value = 0;              // CUE: to the headphones
        nodes.fader = ctx.createGain();
        nodes.xf = ctx.createGain();
        nodes.meter = ctx.createAnalyser(); nodes.meter.fftSize = 1024;
        meterBuf = new Float32Array(1024);
        media.connect(nodes.trim); nodes.trim.connect(nodes.low); nodes.low.connect(nodes.mid); nodes.mid.connect(nodes.high);
        nodes.high.connect(nodes.filter);
        nodes.filter.connect(nodes.pre);                                     // dry
        nodes.filter.connect(nodes.delay); nodes.delay.connect(nodes.wet); nodes.wet.connect(nodes.pre);  // echo
        nodes.pre.connect(nodes.fader); nodes.pre.connect(nodes.pfl); nodes.pfl.connect(cueBus);
        nodes.delay.connect(nodes.feedback); nodes.feedback.connect(nodes.delay);
        nodes.fader.connect(nodes.meter); nodes.fader.connect(nodes.xf); nodes.xf.connect(master);
      },
      autoGain: () => autoGain,
      echoTime: (n) => (period() ? (n * period()) / d.rate() : 0.375 * n),
      meterLevel() {
        if (!nodes.meter) return 0;
        nodes.meter.getFloatTimeDomainData(meterBuf);
        let peak = 0;
        for (let i = 0; i < meterBuf.length; i++) peak = Math.max(peak, Math.abs(meterBuf[i]));
        return peak;
      },
      async load(newId, file) {
        audio();
        const t = file ? { title: file.name.replace(/\.[^.]+$/, ""), artist: "Your file", art: "" } : crate[newId];
        const a = file ? {} : info[newId] || {};
        media.pause();
        id = newId; bpm = a.bpm || 0; grid = a.grid; camelot = a.camelot || ""; peaks = null; overview = null;
        cue = 0; loop = null; loopIn = null; lastLoop = null; previewing = false; autoGain = 1;
        d.unlock();
        baseBeats = null; beats = null; baseBar0 = 0; gridKind = "";
        $(".d-gridinfo").textContent = "finding the beats…"; $(".d-gridbtn").classList.remove("has");
        try { fix = Object.assign({ mult: 1, shift: 0, bar: null }, JSON.parse(localStorage.getItem("dj-grid:" + newId) || "{}")); }
        catch (e) { fix = { mult: 1, shift: 0, bar: null }; }
        if (bpm && grid !== null && grid !== undefined) { baseBeats = straightGrid(grid, bpm, 1200); gridKind = "rough grid"; buildBeats(); }
        { const h = JSON.parse(localStorage.getItem("dj-cues:" + newId) || "[]"); hot = blankHot().map((x, i) => (typeof h[i] === "number" ? h[i] : null)); }
        if (d.onLoad) d.onLoad();
        $(".d-title").textContent = t.title;
        $(".d-artist").textContent = t.artist + " · loading…";
        $(".d-art").replaceWith(cover(a.art || t.art, "d-art"));
        paintBpm(); paintPads(); paintLoop();
        try {
          let bytes;
          if (file) { // your own file: full quality, its cover read from inside it
            bytes = await (file.arrayBuffer ? file.arrayBuffer() : new Promise((ok, fail) => {
              const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = fail; r.readAsArrayBuffer(file);
            }));
            const art = embeddedCover(bytes);
            if (art && id === newId) $(".d-art").replaceWith(cover(URL.createObjectURL(art), "d-art"));
          } else if ((bytes = await savedAudio(newId))) {
            // saved for offline: no internet needed
          } else {
            const ref = newId.split(":").slice(0, 3).join(":"), n = Number(newId.split(":")[3]);
            // Busy (version 22): the vote server or Bandcamp says not now (or no internet).
            const get = async (u) => {
              let r;
              try { r = await fetch(u); } catch (err) { throw new Error("busy"); }
              if (r.status === 429 || r.status === 503) throw new Error("busy");
              return r;
            };
            await placeOk();
            const data = await get(worker + "/tracks?ref=" + encodeURIComponent(ref)).then((r) => r.json());
            const track = (data.tracks || [])[n];
            if (!a.art && data.art && id === newId) $(".d-art").replaceWith(cover(data.art, "d-art")); // not analysed yet
            if (!track) throw new Error("this track can't be streamed");
            const res = await get(worker + "/audio?u=" + encodeURIComponent(track.url));
            if (!res.ok) throw new Error("audio " + res.status);
            bytes = await res.arrayBuffer();
          }
          if (id !== newId) return; // another track was loaded meanwhile
          $(".d-artist").textContent = t.artist + " · drawing waveform…";
          const buf = await ctx.decodeAudioData(bytes);
          if (id !== newId) return;
          media.setBuffer(buf);
          media.playbackRate = d.rate();
          // AUTO CUE, as on a CDJ: the cue point (and the deck) waits at the first sound, not at 0:00.
          cue = firstSound(buf);
          if (media.paused && (media.currentTime || 0) < 0.01) media.currentTime = cue;
          analyse(buf);
          $(".d-artist").textContent = t.artist + " · finding the beats…";
          await new Promise((r) => setTimeout(r, 30)); // let the page show that first
          if (window.BeatTrack) {
            const chans = [];
            for (let c = 0; c < Math.min(2, buf.numberOfChannels); c++) chans.push(buf.getChannelData(c));
            const found = window.BeatTrack.analyse(chans, buf.sampleRate, a.bpm || 0);
            if (id !== newId) return;
            if (found) {
              baseBeats = found.beats; baseBar0 = found.bar0; bpm = found.bpm;
              gridKind = found.kind === "straight" ? "steady grid" : "follows the playing";
              buildBeats();
              cue = Math.max(0, timeAt(Math.ceil(idxAt(0) - 1e-6))); // the first beat
            }
          }
          $(".d-artist").textContent = t.artist + (hasGrid() ? "" : " · couldn't find a beat");
        } catch (e) {
          if (e.message === "full") {
            $(".d-artist").textContent = t.artist + " · 🎧 the decks are full: try again when someone comes off";
            say(fullText());
          } else if (e.message === "busy") {
            $(".d-artist").textContent = t.artist + " · 🎧 the decks are busy: try again in a while";
            say("🎧 The decks are busy right now (or the internet's down). Try again in a while.");
          } else $(".d-artist").textContent = t.artist + " · couldn't load: " + e.message;
        }
        renderLib();
      },
      draw,
      tick,
      cueButton, cueDown, cueUp, playButton, hotCue, nudgeOn, nudgeOff, follow,
    };

    function paintBpm() {
      $(".d-bpm-n").textContent = bpm ? (localBpm() * d.rate()).toFixed(1) : "—";
      $(".d-key").textContent = keyName(camelot);
      const pct = Number(tempo.value);
      $(".d-pct").textContent = (pct > 0 ? "+" : "") + pct.toFixed(2) + "%";
      if (d.onTempo) d.onTempo();
    }
    function setRate() {
      const r = forced || (locked ? syncRate * (1 + corr) : d.rate() * (1 + nudge + bend));
      // Only touch the speed when it really changes: on the iPad each change briefly restarts
      // the keylock's time-stretching, which stutters if done often.
      const rate = Math.max(0.5, Math.min(2, r));
      if (Math.abs(rate - rateShown) > 1e-5) { media.playbackRate = rate; rateShown = rate; }
      paintBpm();
    }
    function paintSync() {
      const b = $(".d-sync");
      b.classList.toggle("on", locked);
      b.setAttribute("aria-pressed", String(locked));
    }
    tempo.addEventListener("input", () => {
      if (locked) { locked = false; corr = 0; paintSync(); say("Deck " + letter + ": SYNC off (tempo moved by hand)."); }
      setRate();
    });
    const tempoReset = () => { tempo.value = 0; tempo.dispatchEvent(new Event("input", { bubbles: true })); };
    $(".d-pct").addEventListener("click", tempoReset);
    // Double-tap the fader to reset it (counted by hand: a touch screen doesn't send double-clicks for sliders).
    let lastTap = 0;
    tempo.addEventListener("pointerdown", () => {
      const t = Date.now();
      if (t - lastTap < 350) { lastTap = 0; setTimeout(tempoReset, 0); } else lastTap = t;
    });
    // Tempo range, as on a CDJ: ±6, ±10, ±16 or WIDE (±100); finer steps on the narrow ranges.
    const RANGES = [[6, 0.02], [10, 0.05], [16, 0.05], [100, 0.5]];
    function setRange(r) {
      const [max, step] = RANGES.find((x) => x[0] === r) || RANGES[1];
      const v = Math.max(-max, Math.min(max, Number(tempo.value)));
      tempo.min = -max; tempo.max = max; tempo.step = step; tempo.value = v;
      $(".d-range").textContent = max === 100 ? "WIDE" : "±" + max;
    }
    function fitRange(pct) {   // widen the range when a tempo (from SYNC, the auto mix or a session) won't fit
      if (Math.abs(pct) <= Number(tempo.max)) return;
      const r = RANGES.find((x) => x[0] >= Math.abs(pct));
      setRange(r ? r[0] : 100);
    }
    tempo.fit = fitRange;
    $(".d-range").addEventListener("click", () => {
      const i = RANGES.findIndex((x) => x[0] === Number(tempo.max));
      let next = RANGES[(i + 1) % RANGES.length][0];
      if (Math.abs(Number(tempo.value)) > next) next = RANGES.find((x) => x[0] >= Math.abs(Number(tempo.value)))[0];  // never cut the tempo playing
      setRange(next);
    });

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
          for (let b = Math.ceil(idxAt(start)); timeAt(b) < start + span; b++) {
            const x = ((timeAt(b) - start) / span) * W;
            const bar = (((b - bar0) % 4) + 4) % 4 === 0;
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
      if (media.loopShown !== loop) { media.setLoop(loop); media.loopShown = loop; } // loops play in the player itself
      if (locked && performance.now() - lastFollow > 25) follow(false);
    }

    // Locked SYNC: follow the other deck's tempo, and nudge our own a touch faster or slower
    // until the beats sit together (a big gap is closed with a jump instead).
    function follow(snapNow) {
      const now = performance.now();
      lastFollow = now;
      const other = decks.find((x) => x !== d);
      if (!hasGrid() || !other.hasGrid()) return;
      let target = other.bpmNow(), mine = localBpm(), k = 1; // k: the other deck's beats per one of ours
      if (target / mine > 1.5) { target /= 2; k = 2; } else if (mine / target > 1.5) { target *= 2; k = 0.5; }
      syncRate = target / mine;
      if (Math.abs(syncRate - 1) > 0.16) { d.unlock(); say("Too far apart to sync (" + ((syncRate - 1) * 100).toFixed(1) + "%)."); return; }
      fitRange((syncRate - 1) * 100);
      const shown = ((syncRate - 1) * 100).toFixed(2);
      const tempoMoved = tempo.value !== shown && Number(tempo.value).toFixed(2) !== shown;
      if (tempoMoved) tempo.value = shown;
      if (!(media.src && !media.paused && other.playing())) {
        corr = 0; errs = [];
        if (tempoMoved || snapNow) setRate();
        return;
      }
      // The gap between the beats, measured often but judged on the median of the last half
      // second: the play position the browser reports jitters by a few milliseconds.
      let phase = other.beatPhase() / k;
      const err = wrap(d.beatPhase() - phase);
      errs.push(err);
      if (errs.length > 20) errs.shift();
      const typical = errs.slice().sort((a, b) => a - b)[errs.length >> 1];
      if (Math.abs(typical) > 0.25) farSince = farSince || now; else farSince = 0;
      // Jump only when locking, or if well out for a whole second (say after a scratch).
      if (snapNow || (farSince && now - farSince > 1000 && now - lastSeek > 3000)) {
        media.currentTime = Math.max(0, media.currentTime - (snapNow ? err : typical) * period());
        errs = []; farSince = 0; lastSeek = now; corr = bias; lastAdjust = now;
        setRate();
        return;
      }
      // Gentle speed corrections, at most twice a second and in steps of at least 0.1%: a small push
      // for the gap now, plus a slowly learnt offset for any steady speed difference.
      if (errs.length >= 8 && now - lastAdjust > 250) {
        lastAdjust = now;
        bias = Math.max(-0.01, Math.min(0.01, bias - 0.004 * typical));
        const want = Math.max(-0.01, Math.min(0.01, bias - 0.15 * typical));
        const step = Math.round(want / 0.0005) * 0.0005;
        // Leave it alone while the beats sit within a few ms, or for changes too small to matter.
        const inside = Math.abs(typical * period()) < 0.004 && Math.abs(step - bias) < 0.0015;
        if (!inside && Math.abs(step - corr) >= 0.001) { corr = step; setRate(); }
        else if (tempoMoved) setRate();
      } else if (tempoMoved) setRate();
    }

    // Tap the whole-track waveform to jump; drag the close-up to move through the track.
    $(".d-wave").addEventListener("pointerdown", (e) => {
      if (!media.duration) return;
      const r = e.currentTarget.getBoundingClientRect();
      media.currentTime = ((e.clientX - r.left) / r.width) * media.duration;
    });
    const zoomEl = $(".d-zoom");
    let dragX = null, wasPlaying = false;
    // Jog: while playing, drag right to push the track faster, left to hold it back (like a
    // hand on the platter); stopped, drag to move through it.
    let dragStart = 0;
    zoomEl.addEventListener("pointerdown", (e) => {
      if (!media.duration) return;
      if (locked && !media.paused) { say("SYNC is holding deck " + letter + " in time. Tap SYNC to turn it off and ride it by hand."); return; }
      dragX = e.clientX; dragStart = e.clientX; wasPlaying = !media.paused;
      zoomEl.setPointerCapture(e.pointerId);
    });
    zoomEl.addEventListener("pointermove", (e) => {
      if (dragX === null) return;
      const r = zoomEl.getBoundingClientRect();
      if (wasPlaying) {
        bend = Math.max(-0.1, Math.min(0.1, ((e.clientX - dragStart) / r.width) * 0.3));
        setRate();
      } else {
        const span = 6;
        media.currentTime = Math.max(0, Math.min(media.duration, media.currentTime - ((e.clientX - dragX) / r.width) * span));
      }
      dragX = e.clientX;
    });
    const endDrag = () => { if (dragX === null) return; dragX = null; if (bend) { bend = 0; setRate(); } };
    zoomEl.addEventListener("pointerup", endDrag);
    zoomEl.addEventListener("pointercancel", endDrag);

    function playButton() {
      audio();
      if (!media.src) return;
      if (previewing) { latched = true; return; }   // PLAY while holding CUE: carry on playing when CUE is let go
      if (media.paused) media.play().catch(() => {}); else media.pause();
    }
    // CUE, as on a CDJ. Playing: back to the cue point and stop. Stopped: this spot (on the nearest beat)
    // becomes the cue point, and holding CUE plays from it; let go and it's back to the cue, stopped
    // (unless PLAY was pressed while holding).
    function cueDown() {
      if (!media.src) return;
      audio();
      if (!media.paused) { media.pause(); media.currentTime = cue; return; }
      cue = snap(media.currentTime, "round");
      media.currentTime = cue;
      previewing = true; latched = false;
      $(".d-cue").classList.add("on");
      media.play().catch(() => {});
    }
    function cueUp() {
      if (!previewing) return;
      previewing = false;
      $(".d-cue").classList.remove("on");
      if (!latched) { media.pause(); media.currentTime = cue; }
    }
    function cueButton() { cueDown(); cueUp(); }    // a tap from the keyboard or a session
    let latchedAt = 0;
    $(".d-play").addEventListener("click", () => { if (Date.now() - latchedAt > 800) playButton(); });  // not the tail of a latching touch
    // A second finger on PLAY while CUE is held: browsers don't send that as a click, so catch the touch itself.
    $(".d-play").addEventListener("pointerdown", (e) => { if (previewing) { e.preventDefault(); latched = true; latchedAt = Date.now(); } });
    const cueBtn = $(".d-cue");
    cueBtn.addEventListener("pointerdown", (e) => { e.preventDefault(); try { cueBtn.setPointerCapture(e.pointerId); } catch (err) { /* fine */ } cueDown(); });
    ["pointerup", "pointercancel", "lostpointercapture"].forEach((t) => cueBtn.addEventListener(t, cueUp));
    cueBtn.addEventListener("click", (e) => { if (e.detail === 0) cueButton(); });   // Enter/Space, or a session tap
    cueBtn.addEventListener("contextmenu", (e) => e.preventDefault());

    // Hot cues: tap an empty pad to set one on the nearest beat; tap a set pad to jump to it;
    // hold a pad (half a second) to clear it. Kept for each track on this device.
    function saveCues() { djData.save("cues", id, hot); }
    function paintPads() {
      box.querySelectorAll(".pad").forEach((p) => p.classList.toggle("set", hot[Number(p.dataset.cue)] !== null));
      const bank = Number($(".d-pads").dataset.bank), other = bank ? hot.slice(0, 4) : hot.slice(4);
      $(".d-bank").classList.toggle("has", other.some((x) => x !== null));   // cues waiting in the other bank
    }
    function hotCue(i, clear) {
      if (!media.src) return;
      if (clear) { hot[i] = null; saveCues(); paintPads(); say("Hot cue " + CUE_NAMES[i] + " cleared"); return; }
      if (hot[i] === null) { hot[i] = snap(media.currentTime, "round"); saveCues(); paintPads(); }
      else {
        audio();
        media.currentTime = hot[i];
        if (loop && (hot[i] < loop.start || hot[i] >= loop.end)) { loop = null; paintLoop(); }
      }
    }
    // One row of four on show: A-D, or E-H with the bank button.
    $(".d-bank").addEventListener("click", () => {
      const pads = $(".d-pads"), bank = pads.dataset.bank === "0" ? 1 : 0;
      pads.dataset.bank = String(bank);
      $(".d-bank").textContent = bank ? "A–D" : "E–H";
      $(".d-bank").setAttribute("aria-label", bank ? "Show hot cues A to D" : "Show hot cues E to H");
      paintPads();
    });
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
      if (loop) lastLoop = loop;
      box.querySelectorAll(".loop").forEach((b) => b.classList.toggle("on", Boolean(loop) && loop.beats === Number(b.dataset.beats)));
      $(".loop-in").classList.toggle("armed", loopIn !== null);
      $(".loop-in").classList.toggle("on", Boolean(loop));
      $(".loop-out").classList.toggle("on", Boolean(loop));
      $(".reloop").classList.toggle("on", Boolean(loop));
    }
    // IN / OUT / RELOOP-EXIT, as on a CDJ (IN drops the cue point there too, without stopping) (on the nearest beat when the beats are known).
    const here = () => (hasGrid() ? snap(media.currentTime, "round") : media.currentTime);
    $(".loop-in").addEventListener("click", () => {
      if (!media.src) return;
      loopIn = here(); cue = loopIn; loop = null; paintLoop();   // as on a CDJ, IN also sets the cue point (real-time cue)
    });
    $(".loop-out").addEventListener("click", () => {
      if (!media.src) return;
      const start = loopIn !== null ? loopIn : loop ? loop.start : null;
      if (start === null) { say("Deck " + letter + ": press IN first, then OUT."); return; }
      let end = here();
      if (end - start < 0.05) end = media.currentTime;
      if (end - start < 0.05) return;
      loop = { start, end, beats: hasGrid() ? Math.round((idxAt(end) - idxAt(start)) * 100) / 100 : null };
      loopIn = null;
      paintLoop();
    });
    $(".reloop").addEventListener("click", () => {
      if (!media.src) return;
      if (loop) { loop = null; paintLoop(); return; }
      if (!lastLoop) return;
      loop = lastLoop; media.currentTime = loop.start; paintLoop();
    });
    box.querySelectorAll(".loop").forEach((b) => b.addEventListener("click", () => {
      if (!media.src) return;
      const n = Number(b.dataset.beats);
      if (loop && loop.beats === n) { loop = null; paintLoop(); return; }
      if (!hasGrid()) { say("Loops need the beats: wait for “finding the beats” to finish."); return; }
      const start = loop ? loop.start : snap(media.currentTime, "floor");
      loop = { start, end: timeAt(idxAt(start) + n), beats: n };
      paintLoop();
    }));
    box.querySelectorAll(".loop-size").forEach((b) => b.addEventListener("click", () => {
      if (!loop || !loop.beats || !hasGrid()) return;
      const n = loop.beats * Number(b.dataset.f);
      if (n < 0.25 || n > 32) return;
      loop = { start: loop.start, end: timeAt(idxAt(loop.start) + n), beats: n };
      if (media.currentTime >= loop.end) media.currentTime = loop.start;
      paintLoop();
    }));
    box.querySelectorAll(".jump").forEach((b) => b.addEventListener("click", () => {
      if (!media.src) return;
      const n = Number(b.dataset.beats), now = media.currentTime;
      const to = hasGrid() ? timeAt(idxAt(now) + n) : now + n * 0.5;
      media.currentTime = Math.max(0, Math.min(media.duration || 0, to));
      if (loop) loop = { start: timeAt(idxAt(loop.start) + n), end: timeAt(idxAt(loop.end) + n), beats: loop.beats };
    }));

    function nudgeOn(dir) {
      if (locked) { d.unlock(); say("Deck " + letter + ": SYNC off, riding it by hand."); }
      nudge = 0.03 * dir; setRate();
    }
    function nudgeOff() { nudge = 0; setRate(); }
    box.querySelectorAll(".d-nudge").forEach((b) => {
      b.addEventListener("pointerdown", (e) => { e.preventDefault(); nudgeOn(Number(b.dataset.n)); });
      ["pointerup", "pointerleave", "pointercancel"].forEach((ev) => b.addEventListener(ev, nudgeOff));
    });
    // 📁 FILE: a file from the iPad (say a FLAC bought from Bandcamp). Hot cues and grid fixes
    // are kept for it by its name and size.
    $(".d-file input").addEventListener("change", (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = "";
      if (!f) return;
      d.load("file:" + f.name + ":" + f.size, f);  // chosen on this deck: no need to ask
    });
    $(".d-lock").addEventListener("click", (e) => {
      const on = e.currentTarget.getAttribute("aria-pressed") !== "true";
      e.currentTarget.setAttribute("aria-pressed", String(on));
      media.keylock = on;
    });

    // SYNC: match the other deck's tempo (half/double time too) and, with beat grids on both,
    // line the beats up as well.
    // SYNC: tap to lock this deck to the other one (tempo and beats, half/double time too);
    // it stays locked, following the other deck, until tapped again or ridden by hand.
    $(".d-sync").addEventListener("click", () => {
      const other = decks.find((x) => x !== d);
      if (locked) { d.unlock(); say("Deck " + letter + ": SYNC off."); return; }
      if (!hasGrid() || !other.hasGrid()) { say("SYNC needs both tracks loaded and their beats found."); return; }
      other.unlock(); // the other deck leads
      locked = true; corr = 0; errs = []; bias = 0; farSince = 0;
      paintSync();
      follow(true);
      if (locked) say("Deck " + letter + " locked to deck " + other.letter + (other.playing() ? "." : ": the beats line up when both play."));
    });
    media.addEventListener("play", () => { if (locked) follow(true); });

    // Grid fixes, kept for this track: ÷2 / ×2 for a tempo found at half or double, ◀ ▶ to
    // move the grid 5 ms, BAR 1 to make the beat nearest the playhead the first of the bar.
    // GRID: the grid fixes, tucked away until wanted (set once per track, saved).
    $(".d-gridbtn").addEventListener("click", (e) => {
      const row = $(".d-grid"), on = row.hidden;
      row.hidden = !on;
      e.currentTarget.setAttribute("aria-pressed", String(on));
      e.currentTarget.classList.toggle("on", on);
    });
    function gridFix(f) {
      if (!baseBeats) { say("Deck " + letter + ": still finding the beats, try again in a moment."); return; }
      if (f === "half") fix.mult = fix.mult === 2 ? 1 : 0.5;
      if (f === "double") fix.mult = fix.mult === 0.5 ? 1 : 2;
      if (f === "early") fix.shift = Math.round((fix.shift - 0.01) * 1000) / 1000;
      if (f === "late") fix.shift = Math.round((fix.shift + 0.01) * 1000) / 1000;
      if (f === "reset") fix = { mult: 1, shift: 0, bar: null };
      if (f === "half" || f === "double") fix.bar = null;
      buildBeats();
      if (f === "bar") { fix.bar = ((Math.round(idxAt(media.currentTime || 0)) % 4) + 4) % 4; buildBeats(); }
      djData.save("grid", id, fix);
      if (loop) { loop = null; paintLoop(); }
      say("Deck " + letter + " grid: " + (fix.mult !== 1 ? (fix.mult === 2 ? "double time" : "half time") + ", " : "") +
        (fix.shift ? (fix.shift > 0 ? "+" : "") + Math.round(fix.shift * 1000) + " ms, " : "") + localBpm().toFixed(2) + " BPM");
    }
    box.querySelectorAll(".grid-fix").forEach((b) => {
      let hold = null, repeated = false;
      const stop = () => { clearTimeout(hold); clearInterval(hold); hold = null; };
      if (b.dataset.fix === "early" || b.dataset.fix === "late") {   // hold to keep moving, 10 ms at a time
        b.addEventListener("pointerdown", () => {
          repeated = false; stop();
          hold = setTimeout(() => { repeated = true; hold = setInterval(() => gridFix(b.dataset.fix), 90); }, 400);
        });
        ["pointerup", "pointerleave", "pointercancel"].forEach((t) => b.addEventListener(t, stop));
      }
      b.addEventListener("click", () => { if (repeated) { repeated = false; return; } gridFix(b.dataset.fix); });
    });
    media.addEventListener("ended", renderLib);
    media.addEventListener("play", renderLib);
    return d;
  }

  const decks = Array.from(root.querySelectorAll(".deck")).map(Deck);

  // --- Mixer ----------------------------------------------------------------------------
  const mixer = root.querySelector(".mixer");
  const vuPos = (db) => Math.max(0, Math.min(100, ((db + 36) / 39) * 100)); // -36 dB .. +3 dB
  const knob = (d, k, min, max, kill) => `
    <label class="knob"><span class="knob-name">${k}</span><input type="range" data-eq="${k}" min="${min}" max="${max}" step="${max <= 1 ? 0.01 : 0.5}" value="0" aria-label="${d.letter} ${k}">
    ${kill ? `<button type="button" class="kill" data-kill="${k}" aria-pressed="false">KILL</button>` : ""}</label>`;
  const strip = (d) => `
    <div class="mix-ch" data-ch="${d.letter}">
      <div class="ch-top"><span class="ch-name">${d.letter}</span>
      <button type="button" class="btn ch-reset" aria-label="Reset deck ${d.letter}'s EQ, filter and echo">RESET</button></div>
      ${knob(d, "GAIN", -12, 12)}${knob(d, "HI", -26, 6, true)}${knob(d, "MID", -26, 6, true)}${knob(d, "LOW", -26, 6, true)}
      ${knob(d, "FILTER", -1, 1)}
      <label class="knob"><span>ECHO <select class="echo-beats" aria-label="${d.letter} echo length">
        <option value="0.5">½</option><option value="0.75" selected>¾</option><option value="1">1</option></select></span>
        <input type="range" class="echo" min="0" max="1" step="0.01" value="0" aria-label="${d.letter} echo"></label>
      <button type="button" class="btn ch-cue" aria-pressed="false" aria-label="Deck ${d.letter} to the headphones">🎧 CUE</button>
      <div class="ch-bottom"><div class="vu vu-v" aria-hidden="true"><i></i><b></b></div>
      <input type="range" class="fader" min="0" max="1" step="0.01" value="1" aria-label="${d.letter} fader"></div>
    </div>`;
  mixer.innerHTML = `<div class="mix-master">
      <div class="vu-block" aria-hidden="true">
        <div class="vu-row"><span>L</span><div class="vu vu-h"><i></i><b></b></div></div>
        <div class="vu-row"><span>R</span><div class="vu vu-h"><i></i><b></b></div></div>
        <div class="vu-scale"><span style="left:${vuPos(-24)}%">-24</span><span style="left:${vuPos(-12)}%">-12</span><span style="left:${vuPos(-6)}%">-6</span><span style="left:${vuPos(0)}%">0</span></div>
      </div>
      <span class="clip" title="Lights when the output reaches full scale">CLIP</span>
      <label class="master">MASTER <input type="range" id="dj-master" min="0" max="1.2" step="0.01" value="0.9" aria-label="Master volume"></label>
    </div>
    <div class="mix-chs">${decks.map(strip).join("")}</div>
    <label class="xf"><span>A</span><input type="range" id="dj-xf" min="-1" max="1" step="0.01" value="0" aria-label="Crossfader"><span>B</span></label>
    <div class="phones">
      <span class="phones-head">🎧 HEADPHONES</span>
      <label class="master"><span class="phones-ends"><span>CUE</span><span>MASTER</span></span>
        <input type="range" id="dj-hpmix" min="0" max="1" step="0.01" value="0" aria-label="Headphones: cue or master"></label>
      <label class="master">LEVEL <input type="range" id="dj-hplevel" min="0" max="1.2" step="0.01" value="0.8" aria-label="Headphone level"></label>
    </div>`;
  // Rotary mixer: each slider becomes a knob. The slider stays (hidden) and holds the value, so everything
  // that reads or sets it still works; dragging the knob up or down (or right/left) turns it, a double-tap
  // puts it back to 12 o'clock. A knob with a range either side of zero has zero at 12 o'clock.
  const knobs = [];
  function rotary(input, size) {
    const min = Number(input.min), max = Number(input.max), step = Number(input.step) || 0.01;
    const bipolar = min < 0 && max > 0;
    const toAngle = (v) => bipolar ? (v < 0 ? -135 * (v / min) : 135 * (v / max)) : -135 + 270 * (v - min) / (max - min);
    const toValue = (a) => bipolar ? (a < 0 ? min * (-a / 135) : max * (a / 135)) : min + (max - min) * (a + 135) / 270;
    const dial = document.createElement("div");
    dial.className = "rk rk-" + size;
    dial.innerHTML = '<span class="rk-cap"></span><b><i></i></b>';
    input.classList.add("rk-input");
    input.after(dial);
    const turn = dial.querySelector("b");
    let last = null;
    const paint = () => {
      if (input.value === last) return;
      last = input.value;
      const a = toAngle(Number(input.value));
      turn.style.transform = "rotate(" + a + "deg)";
      // The ring: grey track round 270°, lit from 12 o'clock (or the start) to the pointer.
      const s1 = (bipolar ? Math.min(a, 0) : -135) + 135, s2 = (bipolar ? Math.max(a, 0) : a) + 135;
      dial.style.background = `conic-gradient(from 225deg, var(--line) 0deg ${s1}deg, var(--accent) ${s1}deg ${s2}deg, var(--line) ${s2}deg 270deg, transparent 270deg)`;
    };
    const travel = size === "big" ? 220 : 170;  // pixels of drag from one end to the other
    let y0 = 0, x0 = 0, a0 = 0, tapAt = 0, moved = false;
    dial.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      root.dispatchEvent(new CustomEvent("dj-hands", { detail: input }));  // the auto mix lets go
      dial.setPointerCapture(e.pointerId);
      y0 = e.clientY; x0 = e.clientX; a0 = toAngle(Number(input.value)); moved = false;
      dial.classList.add("turning");
    });
    dial.addEventListener("pointermove", (e) => {
      if (!dial.classList.contains("turning")) return;
      const px = (y0 - e.clientY) + (e.clientX - x0);
      if (Math.abs(px) > 3) moved = true;
      const a = Math.max(-135, Math.min(135, a0 + px * 270 / travel));
      const v = Math.round(toValue(a) / step) * step;
      if (String(v) !== input.value) { input.value = v; input.dispatchEvent(new Event("input", { bubbles: true })); }
      paint();
    });
    const end = () => {
      dial.classList.remove("turning");
      if (moved) return;
      const now = Date.now();
      if (now - tapAt < 350) input.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));  // the slider's own reset
      tapAt = now;
    };
    dial.addEventListener("pointerup", end);
    dial.addEventListener("click", (e) => e.preventDefault());  // in a <label>: don't pass the tap on to its name button (that resets it)
    dial.addEventListener("pointercancel", () => dial.classList.remove("turning"));
    knobs.push(paint);
    paint();
  }
  mixer.querySelectorAll("input[data-eq]").forEach((r) => rotary(r, "small"));
  mixer.querySelectorAll(".echo").forEach((r) => rotary(r, "small"));
  mixer.querySelectorAll(".fader").forEach((r) => rotary(r, "big"));
  ["dj-master", "dj-hpmix", "dj-hplevel"].forEach((id) => rotary(document.getElementById(id), id === "dj-master" ? "mid" : "small"));
  mixer.querySelector("#dj-master").addEventListener("dblclick", (e) => { e.target.value = 0.9; e.target.dispatchEvent(new Event("input", { bubbles: true })); });
  (function follow() { knobs.forEach((p) => p()); requestAnimationFrame(follow); })();  // Auto mix, RESET and the like move them too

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
    // Centre detent: EQ and filter snap to zero when brought close to it.
    ch.querySelectorAll("input[data-eq]").forEach((r) => r.addEventListener("input", () => {
      const v = Number(r.value), near = r.dataset.eq === "FILTER" ? 0.06 : 1;
      if (v !== 0 && Math.abs(v) < near) r.value = 0;
    }));
    ch.addEventListener("input", () => { audio(); apply(); });
    ch.addEventListener("change", () => { audio(); apply(); });
    // Double-tap a knob: back to 12 o'clock (and its KILL off).
    ch.querySelectorAll("input[data-eq], .echo").forEach((r) => r.addEventListener("dblclick", () => {
      r.value = 0;
      const k = r.dataset.eq;
      if (k && kills[k]) { kills[k] = false; ch.querySelector(`.kill[data-kill="${k}"]`).setAttribute("aria-pressed", "false"); }
      apply();
    }));
    // RESET: EQ, kills, filter and echo back to zero (GAIN and the fader stay as they are).
    ch.querySelector(".ch-reset").addEventListener("click", () => {
      ["HI", "MID", "LOW", "FILTER"].forEach((k) => { ch.querySelector(`input[data-eq="${k}"]`).value = 0; kills[k] = false; });
      ch.querySelectorAll(".kill").forEach((b) => b.setAttribute("aria-pressed", "false"));
      ch.querySelector(".echo").value = 0;
      apply();
      say("Deck " + d.letter + ": EQ, filter and echo reset.");
    });
    ch.querySelectorAll(".kill").forEach((b) => b.addEventListener("click", () => {
      audio();
      kills[b.dataset.kill] = !kills[b.dataset.kill];
      b.setAttribute("aria-pressed", String(kills[b.dataset.kill]));
      apply();
    }));
    // CUE: this deck (before its fader) to the headphones; any number of decks at once.
    const cueBtn = ch.querySelector(".ch-cue");
    cueBtn.addEventListener("click", () => {
      audio();
      const on = cueBtn.getAttribute("aria-pressed") !== "true";
      cueBtn.setAttribute("aria-pressed", String(on));
      if (d.nodes.pfl) d.nodes.pfl.gain.value = on ? 1 : 0;
    });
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

  // --- Outputs: where the master and the headphone cue go -------------------------------
  // one:   the master to this device's output; no cue.
  // split: one output into headphones: the cue mix in the left ear, the master in the right (both mono).
  // two:   the master to one output (say a Bluetooth speaker), the cue mix to another (the
  //        headphone jack). Only where the browser can choose outputs (Chrome on a computer; not iPad).
  //        The delay holds the headphones back to line up with Bluetooth's lag (negative: the speakers).
  const canPick = typeof HTMLMediaElement !== "undefined" && typeof HTMLMediaElement.prototype.setSinkId === "function"
    && typeof (window.AudioContext || function () {}).prototype.setSinkId === "function";
  const outs = Object.assign({ mode: "one", main: "", cue: "", delay: 0 },
    (() => { try { return JSON.parse(localStorage.getItem("dj-out") || "{}"); } catch (e) { return {}; } })());
  if (outs.mode === "two" && !canPick) outs.mode = "split";
  const saveOuts = () => { try { localStorage.setItem("dj-out", JSON.stringify(outs)); } catch (e) { /* ignore */ } };
  let io = null; // the output nodes, made with the audio graph
  function makeOutputs(mainDest) {
    const g = (v) => { const n = ctx.createGain(); if (v !== undefined) n.gain.value = v; return n; };
    const mono = () => { const n = g(); n.channelCount = 1; n.channelCountMode = "explicit"; n.channelInterpretation = "speakers"; return n; };
    io = { mainDest, mainDelay: ctx.createDelay(1), mainOut: g(), cueAmt: g(), mstAmt: g(), hpLevel: g(),
      hpDelay: ctx.createDelay(1), hpOut: g(), cueMono: mono(), mstMono: mono(), merger: ctx.createChannelMerger(2) };
    master.connect(io.mainDelay); io.mainDelay.connect(io.mainOut);
    cueBus.connect(io.cueAmt); master.connect(io.mstAmt);
    io.cueAmt.connect(io.hpLevel); io.mstAmt.connect(io.hpLevel);
    io.hpLevel.connect(io.hpDelay); io.hpDelay.connect(io.hpOut);
    io.hpLevel.connect(io.cueMono); io.cueMono.connect(io.merger, 0, 0);   // split: left = cue mix
    master.connect(io.mstMono); io.mstMono.connect(io.merger, 0, 1);       //        right = master
    if (canPick && ctx.createMediaStreamDestination) {
      io.stream = ctx.createMediaStreamDestination();
      io.cueEl = new Audio();
      io.cueEl.srcObject = io.stream.stream;
    }
    applyPhones();
  }
  const hpMix = document.getElementById("dj-hpmix"), hpLevel = document.getElementById("dj-hplevel");
  function applyPhones() {
    if (!io) return;
    const m = Number(hpMix.value);
    io.cueAmt.gain.value = Math.cos(m * Math.PI / 2);
    io.mstAmt.gain.value = Math.sin(m * Math.PI / 2);
    io.hpLevel.gain.value = Number(hpLevel.value);
    const two = outs.mode === "two";
    io.hpDelay.delayTime.value = two ? Math.max(0, outs.delay) / 1000 : 0;
    io.mainDelay.delayTime.value = two ? Math.max(0, -outs.delay) / 1000 : 0;
  }
  [hpMix, hpLevel].forEach((r) => r.addEventListener("input", () => { audio(); applyPhones(); }));
  hpMix.addEventListener("dblclick", () => { hpMix.value = 0; applyPhones(); });
  async function route() {
    mixer.classList.toggle("no-cue", outs.mode === "one");
    if (!io) return;
    [io.mainOut, io.merger, io.hpOut].forEach((n) => { try { n.disconnect(); } catch (e) { /* not connected */ } });
    if (io.cueEl) io.cueEl.pause();
    if (sessRole === "guest") {  // a session guest: only the headphone mix (cue and master, by the knob), never the speaker
      mixer.classList.remove("no-cue");
      io.hpOut.connect(ctx.destination);
      applyPhones();
      return;
    }
    if (outs.mode === "split") io.merger.connect(ctx.destination); // headphones: no Settings EQ
    else io.mainOut.connect(io.mainDest);
    applyPhones();
    if (outs.mode !== "two" || !canPick) {
      if (canPick && ctx.sinkId) ctx.setSinkId("").catch(() => {});
      return;
    }
    io.hpOut.connect(io.stream);
    try {
      await ctx.setSinkId(outs.main || "");
      await io.cueEl.setSinkId(outs.cue || "");
      await io.cueEl.play();
      outNote("");
    } catch (e) {
      outNote("Couldn't use that output (" + (e.name || e) + "). Tap “Find outputs” again, or choose another.");
    }
  }

  // The panel (🎧 Outputs in the header).
  const outBtn = document.getElementById("dj-outbtn"), outBox = document.getElementById("dj-out");
  const outNote = (t) => { const n = outBox.querySelector(".out-note"); if (n) n.textContent = t; };
  function renderOuts(devices) {
    const opt = (v, t, on) => `<label class="out-mode"><input type="radio" name="dj-mode" value="${v}"${outs.mode === v ? " checked" : ""}${on ? "" : " disabled"}> ${t}</label>`;
    const pick = (which, label) => `<label>${label} <select data-dev="${which}"><option value="">This computer's normal output</option>${
      (devices || []).map((dv) => `<option value="${dv.deviceId}"${outs[which] === dv.deviceId ? " selected" : ""}>${(dv.label || "Output").replace(/</g, "&lt;")}</option>`).join("")}</select></label>`;
    outBox.innerHTML = `<button type="button" class="pop-x" aria-label="Close">✕</button>
      <div class="out-modes">
        ${opt("one", "<b>One output</b>: speakers only, no cue", true)}
        ${opt("split", "<b>Split cue</b>: headphones only. Cue in the left ear, master in the right", true)}
        ${opt("two", "<b>Two outputs</b>: master to one output (a Bluetooth speaker), cue to another (the headphone jack)" +
          (canPick ? "" : " <small>(not on iPad: Chrome or Edge on a computer only)</small>"), canPick)}
      </div>
      <div class="out-two"${outs.mode === "two" ? "" : " hidden"}>
        <p class="out-help">To list the outputs by name, the browser needs microphone permission once (nothing is recorded).
          <button type="button" class="btn" id="dj-find-outs">Find outputs</button></p>
        ${pick("main", "Master to")}
        ${pick("cue", "Headphones to")}
        <label class="out-delay">Headphone delay <input type="range" id="dj-delay" min="-250" max="500" step="5" value="${outs.delay}">
          <output id="dj-delay-n">${outs.delay} ms</output></label>
        <details class="howto"><summary>How?</summary><p class="out-help">Bluetooth arrives late, about 150–250 ms. To line it up: CUE the deck that's playing, turn the
          headphone knob to CUE, and raise the delay until the headphones and the speaker sound as one. Negative values delay the speaker instead.</p></details>
      </div>
      <p class="out-note status" role="status"></p>
      <p><button type="button" class="btn" id="dj-out-done">Done</button></p>`;
    outBox.querySelectorAll('input[name="dj-mode"]').forEach((r) => r.addEventListener("change", () => {
      outs.mode = r.value; saveOuts(); outNote(""); audio(); route();
      outBox.querySelector(".out-two").hidden = outs.mode !== "two";
      if (outs.mode === "two" && !(devices || []).length) listOuts(false);
    }));
    outBox.querySelectorAll("select[data-dev]").forEach((s) => s.addEventListener("change", () => {
      outs[s.dataset.dev] = s.value; saveOuts(); audio(); route();
    }));
    const delay = outBox.querySelector("#dj-delay");
    delay.addEventListener("input", () => {
      outs.delay = Number(delay.value); saveOuts();
      outBox.querySelector("#dj-delay-n").textContent = outs.delay + " ms";
      applyPhones();
    });
    delay.addEventListener("dblclick", () => { delay.value = 0; delay.dispatchEvent(new Event("input")); });
    outBox.querySelector("#dj-find-outs").addEventListener("click", () => listOuts(true));
    outBox.querySelector("#dj-out-done").addEventListener("click", () => { outBox.hidden = true; outBtn.setAttribute("aria-expanded", "false"); });
  }
  async function listOuts(ask) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) { renderOuts([]); return; }
    try {
      if (ask) (await navigator.mediaDevices.getUserMedia({ audio: true })).getTracks().forEach((t) => t.stop());
    } catch (e) { renderOuts([]); outNote("No permission, so the outputs can't be listed by name."); return; }
    const all = await navigator.mediaDevices.enumerateDevices();
    const devs = all.filter((dv) => dv.kind === "audiooutput" && dv.deviceId && dv.deviceId !== "default");
    renderOuts(devs);
    if (!devs.length) outNote(ask ? "No other outputs found: is the speaker connected?" : "Tap “Find outputs” to list them.");
  }
  outBtn.addEventListener("click", () => {
    outBox.hidden = !outBox.hidden;
    outBtn.setAttribute("aria-expanded", String(!outBox.hidden));
    if (!outBox.hidden) { if (outs.mode === "two") listOuts(false); else renderOuts([]); }
  });
  route();

  // --- Keyboard (laptop) ------------------------------------------------------------------
  // A: Q cue (hold to preview), W play, 1-4 hot cues A-D (Shift clears), A/S nudge.  B: O cue, P play, 7-0 hot cues,
  // K/L nudge.  Left/right arrows: crossfader.
  const keys = {
    q: () => decks[0].cueDown(), w: () => decks[0].playButton(),
    o: () => decks[1].cueDown(), p: () => decks[1].playButton(),
  };
  const nudgeKeys = { a: [0, -1], s: [0, 1], k: [1, -1], l: [1, 1] };
  const cueKeys = { "1": [0, 0], "2": [0, 1], "3": [0, 2], "4": [0, 3], "7": [1, 0], "8": [1, 1], "9": [1, 2], "0": [1, 3],
    "!": [0, 0], "@": [0, 1], "\"": [0, 1], "£": [0, 2], "#": [0, 2], "$": [0, 3], "&": [1, 0], "*": [1, 1], "(": [1, 2], ")": [1, 3] };
  document.addEventListener("keydown", (e) => {
    if (sessRole === "guest") return; // in a session the keys belong to the device on the speaker
    if ((e.target.closest && e.target.closest("input[type=search], input[type=text], select")) || e.metaKey || e.ctrlKey || e.repeat && !nudgeKeys[e.key.toLowerCase()]) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (auto && (keys[k] || cueKeys[e.key] || nudgeKeys[k] || k === "ArrowLeft" || k === "ArrowRight")) autoStop("Auto mix off: you took over.");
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
    if (k === "q" || k === "o") decks[k === "q" ? 0 : 1].cueUp();
  });

  // --- Auto mix: plays the chosen set in its order, mixing each track into the next ---------
  // Mixes the way a DJ does:
  //  - outro into intro: finds where the playing track strips back (its outro) and where the next one
  //    gets going (the end of its intro), from their loudness bar by bar, and lines them up on 8-bar
  //    phrases so the new track's first full section lands as the old one ends;
  //  - on the channel faders: the new track comes up with its bass cut, both play, the bass swaps on
  //    a phrase downbeat, then the old one goes down;
  //  - the kind of mix to suit the tracks: a long blend (16-32 bars) when both have beat-only
  //    intros/outros, 8 bars when only one does, a cut on the 1 when neither does, an echo-out when the
  //    tempos are too far apart to beatmatch;
  //  - keys that clash: a short blend with the new track's mids out until the swap;
  //  - afterwards the new track eases back to its own tempo over 16 bars, so a set doesn't drift.
  // Touch the crossfader, a fader, an EQ or a deck and it hands over to you (volume and headphones don't count).
  const autoBtn = document.getElementById("dj-auto"), autoNote = document.getElementById("dj-autonote");
  let auto = null;
  const sideOf = (d) => (decks.indexOf(d) === 0 ? -1 : 1);
  const chOf = (d) => mixer.querySelector(`[data-ch="${d.letter}"]`);
  function setXf(v) { xfInput.value = v; applyCrossfader(); }
  function setEq(d, k, v) { chOf(d).querySelector(`input[data-eq="${k}"]`).value = v; if (d.applyMixer) d.applyMixer(); }
  function setLow(d, db) { setEq(d, "LOW", db); }
  function setFader(d, v) { chOf(d).querySelector(".fader").value = v; if (d.applyMixer) d.applyMixer(); }
  function setEcho(d, v) { chOf(d).querySelector(".echo").value = v; if (d.applyMixer) d.applyMixer(); }
  function clean(d) { ["LOW", "MID", "FILTER"].forEach((k) => setEq(d, k, 0)); setEcho(d, 0); }
  const nameOf = (id) => (crate[id] ? crate[id].title : "");
  const clamp01 = (x) => Math.max(0, Math.min(1, x));
  function autoStop(message) {
    auto = null;
    autoBtn.setAttribute("aria-pressed", "false");
    autoBtn.textContent = "▶ Auto mix";
    autoNote.textContent = message || "";
  }
  async function autoStart() {
    const ids = setIds();
    if (ids.length < 2) { say("Auto mix needs at least two tracks in the chosen bag."); return; }
    audio();
    let live = decks.find((d) => d.playing() && ids.includes(d.id));
    const me = auto = { ids, live: null, i: 0, plan: null, loading: null, drift: null };
    autoBtn.setAttribute("aria-pressed", "true");
    autoBtn.textContent = "■ Stop auto mix";
    decks.forEach(clean);
    setXf(0);  // the mix is done on the channel faders
    if (live) { // carry on from the track that's playing
      decks.filter((d) => d !== live).forEach((d) => { d.unlock(); d.stop(); setFader(d, 0); });
      setFader(live, 1);
      me.i = ids.indexOf(live.id);
    } else {
      decks.forEach((d) => { d.unlock(); d.stop(); });
      live = decks[0];
      setFader(live, 1); setFader(decks[1], 0);
      autoNote.textContent = "Auto mix: loading the first track…";
      if (live.id !== ids[0] || !live.duration()) await live.load(ids[0]);
      if (auto !== me) return;
      if (!live.duration()) { autoStop("Auto mix: the first track wouldn't load."); return; }
      live.setTempo(0);
      live.seek(live.barLine(0, 1) || 0);
      live.start();
    }
    me.live = live;
  }

  // A track's shape from its loudness per bar: where its intro ends (the first 4 full bars, on an
  // 8-bar phrase) and where its outro starts (after the last 4 full bars, on an 8-bar phrase).
  function shape(bars) {
    if (!bars) return null;
    const sorted = bars.map((b) => b.e).sort((a, b) => a - b);
    const body = sorted[Math.floor(sorted.length * 0.75)] || 0;
    const full = bars.map((b) => b.e >= 0.8 * body);
    const run = (i) => full[i] && full[i + 1] && full[i + 2] && full[i + 3];
    let drop = 0;
    while (drop < bars.length - 4 && !run(drop)) drop++;
    let last = bars.length - 4;
    while (last > 0 && !run(last)) last--;
    const n = bars.length;
    const intro = Math.min(32, Math.floor(drop / 8) * 8);
    const outroStart = Math.min(n, Math.ceil((last + 4) / 8) * 8);
    return { n, bars, intro, outroStart, outro: n - outroStart };
  }
  const floor8 = (x) => Math.floor(x / 8) * 8;

  // How the playing track (L) hands over to the next (N), in L's track seconds.
  function plan(L, N) {
    const lb = L.bpmNow(), nb = N.bpmNow() / (1 + N.tempoPct() / 100);
    let r = lb && nb ? lb / nb : 0;
    while (r && r > 1.5) r /= 2;
    while (r && r < 0.75) r *= 2;
    const dur = L.duration(), now = L.pos();
    const Ls = shape(L.bars()), Ns = shape(N.bars());
    const barL = 4 * (L.beatLen() || 0.5);
    const nFirst = N.barLine(0, 1) || 0;
    const clash = Boolean(L.key() && N.key() && L.key() !== N.key() && !keysMix(L.key(), N.key()));
    const beatable = L.hasGrid() && N.hasGrid() && r && Math.abs(r - 1) <= 0.06;
    if (beatable && Ls && Ns) {
      const out = Ls.outro, inn = Ns.intro;
      let B = out >= 16 && inn >= 16 ? Math.min(32, floor8(Math.min(out, inn))) : (out >= 8 || inn >= 8 ? 8 : 0);
      if (clash && B > 8) B = 8;
      // Where on L: the start of its outro if it's long enough, else so the mix ends with L's last bar.
      let sBar = B && out >= B ? Ls.outroStart : (B ? Math.max(0, floor8(Ls.n - B)) : Math.min(Ls.outroStart, Ls.n - 1));
      if (!B && sBar >= Ls.n - 1) sBar = Math.max(0, floor8(Ls.n - 1));  // cut: on the last phrase line
      const nowBar = Ls.bars.findIndex((b) => b.t > now + 0.5);
      if (nowBar < 0) return null;
      if (sBar < nowBar) { // too late for the plan: from the next 4-bar line, as long as there's room
        sBar = Math.ceil(nowBar / 4) * 4;
        B = Math.max(0, Math.min(B, Math.floor((Ls.n - sBar) / 4) * 4));
      }
      if (sBar >= Ls.n) return null;
      const nBar = B ? Math.max(0, inn - B) : inn;  // N's first full section lands at the end of the mix (a cut drops straight into it)
      const nIn = (Ns.bars[Math.min(nBar, Ns.n - 1)] || { t: nFirst }).t;
      const start = Ls.bars[sBar].t;
      if (!B) return { kind: "cut", start, barLen: barL, nIn, clash };
      const ramp = Math.max(2, B / 4);  // bars to bring N up, and to take L down
      return { kind: "blend", start, bars: B, ramp, swap: B / 2, barLen: barL, nIn, clash };
    }
    if (L.hasGrid() && Ls) {
      // Too far apart to beatmatch: echo out of L on a phrase line, and drop N on the 1.
      let dBar = Ls.outroStart < Ls.n - 1 ? Ls.outroStart : floor8(Ls.n - 1);
      const nowBar = Ls.bars.findIndex((b) => b.t > now + barL + 0.5);
      if (nowBar >= 0 && dBar < nowBar) dBar = nowBar;
      if (dBar >= 1 && dBar < Ls.n) {
        const drop = Ls.bars[dBar].t;
        const nIn = Ns ? (Ns.bars[Math.min(Ns.intro, Ns.n - 1)] || { t: nFirst }).t : nFirst;
        return { kind: "echo", start: drop - barL, drop, end: drop + 2 * barL, barLen: barL, nIn, clash };
      }
    }
    // No beat grid: an 8-second fade on the faders, 2 s before the end.
    const start = Math.max(now + 1, dur - 10 * L.rate());
    return { kind: "fade", start, end: Math.min(dur - 0.2, start + 8 * L.rate()), nIn: nFirst, clash };
  }
  const planWords = (p) => ({
    blend: p.bars + "-bar blend" + (p.clash ? " (keys clash: mids out till the bass swap)" : ""),
    cut: "cut on the 1",
    echo: "echo out, then drop it in (tempos too far apart to beatmatch)",
    fade: "8-second fade (no beat grid)",
  })[p.kind];

  function handOver(L, N, p) {
    L.stop(); L.unlock(); clean(L); setFader(L, 0);
    setFader(N, 1); clean(N);
    // Ease N back to its own tempo over 16 bars, from wherever SYNC had it.
    const pct = (N.speed() - 1) * 100;
    N.unlock();
    if ((p.kind === "blend" || p.kind === "cut") && Math.abs(pct) > 0.05) {
      N.setTempo(Math.round(pct * 100) / 100);
      auto.drift = { d: N, from: pct, t0: N.pos(), len: 16 * 4 * (N.beatLen() || 0.5) };
    }
    auto.live = N; auto.i += 1; auto.plan = null;
    renderLib();
  }

  function autoTick() {
    if (!auto || !auto.live) return;
    const L = auto.live, N = decks.find((d) => d !== L);
    if (auto.drift) { // easing back to the track's own tempo
      const dr = auto.drift, k = clamp01((dr.d.pos() - dr.t0) / dr.len);
      dr.d.setTempo(Math.round(dr.from * (1 - k) * 100) / 100);
      if (k >= 1 || dr.d !== L) auto.drift = null;
    }
    const nextId = auto.ids[auto.i + 1];
    if (nextId && N.id !== nextId && !auto.loading) { // get the next track ready on the other deck
      N.unlock(); N.stop(); clean(N); setFader(N, 0);
      const me = auto;
      auto.plan = null;
      auto.loading = N.load(nextId).then(() => {
        if (auto !== me) return;
        auto.loading = null;
        if (!N.duration()) { auto.ids.splice(auto.i + 1, 1); say("Auto mix skipped “" + nameOf(nextId) + "”: it wouldn't load."); }
      });
      return;
    }
    const ready = nextId && N.id === nextId && !auto.loading && N.duration() > 0;
    if (ready && !auto.plan) auto.plan = plan(L, N);
    const p = auto.plan, t = L.pos();
    const count = " (" + (auto.i + 1) + " of " + auto.ids.length + ")";
    if (!nextId) {
      autoNote.textContent = "Auto mix: last track" + count;
      if (!L.playing() && L.duration() && t >= L.duration() - 0.3) autoStop("Auto mix: the bag has finished.");
      return;
    }
    if (!p) { autoNote.textContent = "Auto mix: getting “" + nameOf(nextId) + "” ready" + count; return; }
    const begin = p.kind === "echo" ? p.drop : p.start;  // when N starts playing
    if (!p.started) {
      const wait = Math.max(0, (p.start - t) / L.rate());
      autoNote.textContent = "Auto mix" + count + ": next “" + nameOf(nextId) + "”, " + planWords(p) + " in " + clock(wait);
      if (p.kind === "echo" && t >= p.start - 0.02 && t < p.drop) { // the bar before the drop: echo and filter build on L
        const k = clamp01((t - p.start) / (p.drop - p.start));
        setEcho(L, 0.7 * k); setEq(L, "FILTER", 0.5 * k);
      }
      if (t >= begin - 0.02 || !L.playing()) {
        p.started = true;
        auto.drift = null;
        N.setTempo(0);
        N.seek(p.nIn);
        if (p.kind === "blend" || p.kind === "cut") N.lock();
        if (p.kind === "blend") { setLow(N, -26); if (p.clash) setEq(N, "MID", -26); setFader(N, 0); }
        else setFader(N, p.kind === "fade" ? 0 : 1);
        N.start();
      }
      return;
    }
    autoNote.textContent = "Auto mix" + count + ": " + planWords(p) + " into “" + nameOf(nextId) + "”";
    if (p.kind === "blend") {
      const b = (t - p.start) / p.barLen;  // bars into the mix
      setFader(N, clamp01(b / p.ramp));
      const f = clamp01((b - p.swap) / 0.25);  // the swap, over one beat on the phrase downbeat
      setLow(N, -26 * (1 - f)); setLow(L, -26 * f);
      if (p.clash) { setEq(N, "MID", -26 * (1 - f)); setEq(L, "MID", -26 * f); }
      setFader(L, 1 - clamp01((b - (p.bars - p.ramp)) / p.ramp));
      if (b >= p.bars || !L.playing()) handOver(L, N, p);
    } else if (p.kind === "cut") {
      const b = (t - p.start) / p.barLen;
      setFader(L, 1 - clamp01(b / 0.25));  // the old track out over one beat
      if (b >= 0.25 || !L.playing()) handOver(L, N, p);
    } else if (p.kind === "echo") {
      const k = clamp01((t - p.drop) / (p.end - p.drop));
      setFader(L, 1 - k);  // the echo rings on as it goes
      if (k >= 1 || !L.playing()) handOver(L, N, p);
    } else {
      const k = clamp01((t - p.start) / (p.end - p.start));
      setFader(N, Math.sin(k * Math.PI / 2)); setFader(L, Math.cos(k * Math.PI / 2));
      if (k >= 1 || !L.playing()) handOver(L, N, p);
    }
  }
  setInterval(autoTick, 100);
  autoBtn.addEventListener("click", () => { if (auto) autoStop("Auto mix off."); else autoStart(); });
  // Your hands on the mix: the auto mix lets go.
  const takeOver = (e) => {
    if (!auto || !e.isTrusted || !e.target.closest) return;
    if (e.target.closest("#dj-master, .phones, .ch-cue")) return;
    if (e.type === "click" && !e.target.closest("button")) return;
    autoStop("Auto mix off: you took over.");
  };
  ["input", "click"].forEach((t) => root.querySelector(".dj-row").addEventListener(t, takeOver, true));
  root.addEventListener("dj-hands", (e) => { if (auto && !e.detail.closest("#dj-master, .phones, .master")) autoStop("Auto mix off: you took over."); });

  // --- Record the mix -------------------------------------------------------------------
  const recBtn = document.getElementById("dj-rec"), recOut = document.getElementById("dj-recout");
  // MP3 (320 kbps): the master's sound is tapped (rec-tap in keylock-worklet.js) and encoded in the background
  // (mp3-worker.js, LAME), so the file shows its length and skips in any player. Without those, the
  // browser's own recorder (no length, no skipping) is the fallback.
  let recorder = null, chunks = [], recStart = 0, rec = null;
  const assetUrl = (name) => workletUrl.replace("keylock-worklet.js", name);  // keeps the ?v= version
  const recDone = (blob, ext, seconds) => {
    const a = el("a", "btn", "⬇ Download mix (" + clock(seconds) + ", " + Math.max(1, Math.round(blob.size / 1048576)) + " MB)");
    a.href = URL.createObjectURL(blob);
    a.download = "mix-" + new Date().toISOString().slice(0, 16).replace(/[T:]/g, "-") + ext;
    recOut.innerHTML = "";
    recOut.appendChild(a);
    recBtn.textContent = "● Record mix";
    recBtn.classList.remove("rec-on");
  };
  async function recStartMp3() {
    if (!ctx.audioWorklet || !window.Worker) return false;
    try {
      workletReady = workletReady || ctx.audioWorklet.addModule(workletUrl);
      await workletReady;
      const tap = new AudioWorkletNode(ctx, "rec-tap", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 2, channelCountMode: "explicit", outputChannelCount: [1] });
      const sink = ctx.createGain(); sink.gain.value = 0;
      const worker = new Worker(assetUrl("mp3-worker.js"));
      worker.postMessage({ t: "start", rate: ctx.sampleRate });
      tap.port.onmessage = (e) => {
        if (e.data.t === "pcm") worker.postMessage(e.data, [e.data.l.buffer, e.data.r.buffer]);
        else if (e.data.t === "end") worker.postMessage({ t: "stop" });
      };
      worker.onmessage = (e) => {
        if (e.data.t !== "done") return;
        try { master.disconnect(tap); tap.disconnect(); sink.disconnect(); } catch (err) { /* gone */ }
        worker.terminate();
        rec = null;
        recDone(e.data.blob, ".mp3", e.data.seconds);
      };
      worker.onerror = () => { rec = null; say("The MP3 recorder stopped: try again."); recBtn.textContent = "● Record mix"; recBtn.classList.remove("rec-on"); };
      master.connect(tap); tap.connect(sink); sink.connect(ctx.destination);
      rec = { tap, worker };
      return true;
    } catch (e) { return false; }
  }
  recBtn.addEventListener("click", async () => {
    audio();
    if (rec) { if (!rec.stopping) { rec.stopping = true; rec.tap.port.postMessage("stop"); recBtn.textContent = "Finishing the MP3…"; } return; }
    if (recorder) { recorder.stop(); return; }
    if (await recStartMp3()) { recStart = Date.now(); recOut.innerHTML = ""; recBtn.classList.add("rec-on"); return; }
    if (!recDest || !window.MediaRecorder) { say("This browser can't record the mix."); return; }
    const type = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm"].find((t) => MediaRecorder.isTypeSupported(t)) || "";
    recorder = new MediaRecorder(recDest.stream, type ? { mimeType: type, audioBitsPerSecond: 256000 } : {});
    chunks = [];
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    recorder.onstop = () => {
      const blob = new Blob(chunks, { type: recorder.mimeType });
      recorder = null;
      recDone(blob, blob.type.includes("mp4") ? ".m4a" : ".webm", (Date.now() - recStart) / 1000);
    };
    recorder.start(1000);
    recStart = Date.now();
    recBtn.classList.add("rec-on");
  });

  // --- Session: back to back on several devices -----------------------------------------------
  // One device plays the speaker (the host). Others join with the code (guests): each runs these same
  // decks for its own headphones only, follows the host's decks, and loads from its own record bag.
  //  - Knobs, faders, the crossfader and tempo: every device sends what it turns; the host also sends any
  //    change it sees 10 times a second (so Auto mix and syncing show everywhere).
  //  - Buttons on the decks and mixer (play, cue, sync, loops, pads, KILL, CUE): a guest's tap is carried
  //    out by the host; a play waits for the next beat of the deck that's playing (quantise).
  //  - The host says where each deck is 4 times a second, with the time on a shared clock; guests keep
  //    their copy there, played early or late by their "line up" delay to match the speaker.
  const sessBtn = document.getElementById("dj-sessbtn"), sessBox = document.getElementById("dj-sess");
  const sess = { ws: null, code: "", offset: 0, best: 1e9, people: [], applying: false, touched: new Map(),
    last: new Map(), everyone: new Map(), played: [], playing: {}, saved: 0, lineup: Number(localStorage.getItem("dj-lineup") || 150), timers: [], loading: {}, wake: null, retries: 0, me: "" };
  const localNow = () => performance.timeOrigin + performance.now();
  const sharedNow = () => localNow() + sess.offset;
  const VERSION = Array.from(document.querySelectorAll("script[src]")).map((x) => (x.src.match(/v=([^&]+)/) || [])[1]).filter(Boolean)[0] || "";
  // The controls kept the same everywhere, numbered in page order (every device has the same page).
  const synced = () => Array.from(root.querySelectorAll('.dj-row input[type="range"], .dj-row select, .dj-row .kill, .dj-row .ch-cue, .dj-row .d-lock'))
    .filter((x) => !x.closest(".phones"));
  const valueOf = (x) => (x.matches("button") ? x.getAttribute("aria-pressed") : x.value);
  const buttons = () => Array.from(root.querySelectorAll(".dj-row button")).filter((x) => !x.closest(".phones"));
  sessSend = (m) => { if (sess.ws && sess.ws.readyState === 1) sess.ws.send(JSON.stringify(m)); };

  function applyControls(v) {
    const list = synced();
    sess.applying = true;
    try {
      Object.entries(v).forEach(([i, val]) => {
        const x = list[Number(i)];
        if (!x || valueOf(x) === val) return;
        if (sessRole === "guest" && Date.now() - (sess.touched.get(x) || 0) < 800) return; // you're turning it
        if (x.matches("button")) x.click();
        else { if (x.fit) x.fit(Number(val)); x.value = val; x.dispatchEvent(new Event("input", { bubbles: true })); x.dispatchEvent(new Event("change", { bubbles: true })); }
        sess.last.set(Number(i), valueOf(x));
      });
    } finally { sess.applying = false; }
  }
  // What a guest turns: kept here at once and sent on.
  ["input", "change"].forEach((type) => root.addEventListener(type, (e) => {
    if (!sessRole || sess.applying || !e.target.matches || !e.target.matches("input, select")) return;
    const i = synced().indexOf(e.target);
    if (i < 0) return;
    sess.touched.set(e.target, Date.now());
    sess.last.set(i, valueOf(e.target));
    sessSend({ t: "ctl", v: { [i]: valueOf(e.target) } });
  }, true));
  // A guest's taps on the decks and mixer go to the host (the phones' own headphone knobs stay here).
  root.addEventListener("click", (e) => {
    if (sessRole !== "guest" || sess.applying) return;
    const b = e.target.closest && e.target.closest(".dj-row button");
    if (!b || b.closest(".phones") || b.matches(".d-range, .d-bank, .d-gridbtn")) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (b.matches(".d-cue") && e.detail > 0) return;   // a held CUE went as down/up
    sessSend({ t: "tap", i: buttons().indexOf(b) });
  }, true);
  // Hold-to-clear pads, nudging and dragging the waveforms are for the device on the speaker.
  root.addEventListener("pointerdown", (e) => {
    const cueB = sessRole === "guest" && e.target.closest && e.target.closest(".dj-row .d-cue");
    if (cueB) {
      e.preventDefault(); e.stopImmediatePropagation();
      sess.holding = buttons().indexOf(cueB);
      sessSend({ t: "hold", i: sess.holding, on: true });
      return;
    }
    if (sessRole === "guest" && e.target.closest && e.target.closest(".d-nudge, .d-wave, .d-zoom, .pad")) {
      e.preventDefault(); e.stopImmediatePropagation();  // a pad's tap still goes to the host as a click
    }
  }, true);

  ["pointerup", "pointercancel"].forEach((t) => document.addEventListener(t, () => {
    if (sessRole !== "guest" || sess.holding === undefined || sess.holding < 0) return;
    sessSend({ t: "hold", i: sess.holding, on: false });
    sess.holding = -1;
  }, true));
  // The host: a guest holding CUE.
  function hostHold(m) {
    const b = buttons()[m.i], deckBox = b && b.closest(".deck");
    const d = deckBox && decks.find((x) => x.letter.toLowerCase() === deckBox.dataset.deck);
    if (!d || !b.matches(".d-cue")) return;
    if (m.on) d.cueDown(); else d.cueUp();
  }
  // The host: carry out a guest's tap. A play (on a stopped deck, while the other plays) waits for the next beat.
  function hostTap(i) {
    const b = buttons()[i];
    if (!b) return;
    const go = () => { sess.applying = true; try { b.click(); } finally { sess.applying = false; } };
    const deckBox = b.closest(".deck");
    if (b.matches(".d-play") && deckBox) {
      const d = decks.find((x) => x.letter.toLowerCase() === deckBox.dataset.deck), other = decks.find((x) => x !== d && x.playing());
      if (d && !d.playing() && other && other.hasGrid() && other.beatLen()) {
        const phase = other.beatPhase(), frac = ((phase % 1) + 1) % 1;
        setTimeout(go, Math.max(0, (1 - frac) * other.beatLen() / other.speed() * 1000 - 5));
        return;
      }
    }
    go();
  }
  // The host: what each deck is doing, on the shared clock.
  function deckState() {
    return decks.map((d) => ({ id: d.id || "", item: d.id && crate[d.id] ? crate[d.id] : null, inf: d.id ? (info[d.id] || null) : null,
      playing: d.playing(), pos: d.pos(), speed: d.speed() }));
  }
  function hostTick() {
    const list = synced(), v = {};
    list.forEach((x, i) => { const val = valueOf(x); if (sess.last.get(i) !== val) { v[i] = val; sess.last.set(i, val); } });
    if (Object.keys(v).length) sessSend({ t: "ctl", v });
  }
  function hostDecks() {
    sessSend({ t: "deck", s: sharedNow(), d: deckState() });
    // The tracklist: a track counts once it has played for 30 seconds.
    decks.forEach((d) => {
      const p = sess.playing[d.letter];
      if (!d.playing() || !d.id || !crate[d.id]) { if (p && p.id !== d.id) sess.playing[d.letter] = null; return; }
      if (!p || p.id !== d.id) { sess.playing[d.letter] = { id: d.id, since: Date.now(), done: false }; return; }
      if (!p.done && Date.now() - p.since > 30000) {
        p.done = true;
        if (!sess.played.some((x) => x.id === d.id)) {
          sess.played.push(Object.assign({}, crate[d.id], { id: d.id, by: loadedBy[d.letter] || myName() }));
          paintSess();
        }
      }
    });
  }
  function hostFull() {
    const v = {};
    synced().forEach((x, i) => (v[i] = valueOf(x)));
    sessSend({ t: "full", version: VERSION, v, s: sharedNow(), d: deckState() });
  }
  // A guest: keep each deck where the host's is (heard through the line-up delay).
  async function follow(s, list) {
    for (let k = 0; k < decks.length && k < list.length; k++) {
      const d = decks[k], h = list[k];
      if (!h.id) { if (d.playing()) d.stop(); continue; }
      if (d.id !== h.id) {
        if (sess.loading[k] === h.id) continue;
        if (h.item && !crate[h.id]) crate[h.id] = h.item;
        if (h.inf && !info[h.id]) info[h.id] = h.inf;
        if (!crate[h.id]) continue; // a file on the host's device: nothing to load here
        sess.loading[k] = h.id;
        try { await d.load(h.id); } catch (err) { /* try again with the next update */ }
        sess.loading[k] = null;
        if (d.id !== h.id) continue;
      }
      if (!d.duration()) continue;
      d.force(h.speed);
      const want = h.pos + (h.playing ? ((sharedNow() - s) / 1000) * h.speed : 0) - (h.playing ? (sess.lineup / 1000) * h.speed : 0);
      if (h.playing && !d.playing()) { d.seek(Math.max(0, want + 0.06 * h.speed)); audio(); d.start().catch(() => {}); continue; }
      if (!h.playing && d.playing()) d.stop();
      const off = d.pos() - Math.max(0, want);
      if (Math.abs(off) > (h.playing ? 0.035 : 0.02)) d.seek(Math.max(0, want));
    }
  }

  // Clock: pings; the quickest round trips give the best estimate of the shared clock.
  function ping() { sessSend({ t: "ping", c: localNow() }); }
  function onMessage(m) {
    if (m.t === "pong") {
      const now = localNow(), rtt = now - m.c;
      if (rtt <= sess.best * 1.5 || rtt < 60) { sess.best = Math.min(sess.best, rtt); sess.offset = m.s - (m.c + rtt / 2); }
      return;
    }
    if (m.t === "hello") { sess.me = m.you; sess.offset = m.s - localNow(); return; }
    if (m.t === "people") {
      sess.people = m.people; m.people.forEach((p) => p.user && sess.everyone.set(p.user, p.name)); micPeople(); paintSess();
      if (sessRole === "host" && battleList.length) battleShare(); // someone new: they get the battle crate too
      return;
    }
    if (m.t === "rtc") { if (m.to === sess.me) micSignal(m); return; }
    if (m.t === "micinfo") { if (m.to === sess.me) micNote(m.text); return; }
    if (m.t === "call") { showCall(m); return; }
    if (m.t === "end") { endSession("The session ended: the speaker device left."); return; }
    if (sessRole === "host") {
      if (m.t === "ctl") applyControls(m.v);
      else if (m.t === "tap") hostTap(m.i);
      else if (m.t === "hold") hostHold(m);
      else if (m.t === "load") {
        const d = decks.find((x) => x.letter === m.deck);
        if (!d || typeof m.id !== "string") return;
        if (m.item && !crate[m.id]) crate[m.id] = m.item;
        if (m.inf && !info[m.id]) info[m.id] = m.inf;
        if (crate[m.id]) { loadedBy[d.letter] = m.name; d.load(m.id).then(hostDecks); say(m.name + " loaded deck " + d.letter + ": " + crate[m.id].title); }
      } else if (m.t === "bput" || m.t === "bdrop") battleChange(m, m.name);
      else if (m.t === "auto") autoBtn.click();
      else if (m.t === "siren") sirenSet(m);
      else if (m.t === "mic") micSet(m);
      else if (m.t === "click") { audio(); const w = ctxAt(m.at); if (w > ctx.currentTime) click(master, w, 0.5); }
      return;
    }
    if (sessRole === "guest") {
      if (m.t === "full" && m.version && VERSION && m.version !== VERSION) say("The speaker device has a different version of Decks: pull down to refresh on both.");
      if (m.t === "ctl" || m.t === "full") applyControls(m.v);
      if ((m.t === "deck" || m.t === "full") && m.d) follow(m.s, m.d);
      if (m.t === "battle" && Array.isArray(m.list)) { battleList = m.list; battleTook(); }
    }
  }

  function connect(role, code) {
    const url = worker.replace(/^http/, "ws") + "/session?code=" + code + "&role=" + role + "&auth=" + encodeURIComponent(pin);
    return new Promise((ok, fail) => {
      let opened = false;
      const ws = new WebSocket(url);
      const late = setTimeout(() => { if (!opened) { try { ws.close(); } catch (e) { /* gone */ } fail(new Error("No answer from the session server. Check this phone's internet (Wi-Fi or data) and try again.")); } }, 8000);
      ws.onopen = () => { opened = true; clearTimeout(late); ok(ws); };
      ws.onerror = () => { if (!opened) fail(new Error(role === "guest" ? "No session with that code (is the speaker device in it?)" : "Couldn't start the session")); };
      ws.onmessage = (e) => { try { onMessage(JSON.parse(e.data)); } catch (err) { /* a bad message */ } };
      ws.onclose = () => {
        if (sess.ws !== ws || !sessRole) return;
        if (sess.retries < 5) { sess.retries++; setTimeout(() => reconnect(), 1500 * sess.retries); }
        else endSession("Lost the connection to the session.");
      };
    });
  }
  async function reconnect() {
    if (!sessRole) return;
    try { sess.ws = await connect(sessRole, sess.code); sess.retries = 0; if (sessRole === "host") hostFull(); paintSess(); }
    catch (e) { if (sess.retries < 5) { sess.retries++; setTimeout(reconnect, 1500 * sess.retries); } else endSession("Lost the connection to the session."); }
  }
  async function keepAwake() {
    try { if ("wakeLock" in navigator && document.visibilityState === "visible") sess.wake = await navigator.wakeLock.request("screen"); } catch (e) { /* not allowed */ }
  }
  document.addEventListener("visibilitychange", () => { if (sessRole && document.visibilityState === "visible") keepAwake(); });

  async function startSession(role, code) {
    if (!worker || !pin) {
      sessNote("This phone isn't signed in on this browser yet. Open ⚙ Settings (top right), type your PIN, then come back to Decks. " +
        "(If you opened a link or QR code, it may have opened a different browser from the one you signed in on.)");
      return;
    }
    if (sess.starting) return;
    sess.starting = true;
    sessNote(role === "host" ? "Starting…" : "Joining " + code + "…");
    audio();
    try {
      if (role === "host") {
        const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        for (let n = 0; n < 4 && !sess.ws; n++) {
          code = Array.from({ length: 4 }, () => letters[Math.floor(Math.random() * letters.length)]).join("");
          try { sess.ws = await connect("host", code); } catch (e) { if (n === 3) throw e; }
        }
      } else sess.ws = await connect("guest", code);
    } catch (e) { sessNote(e.message); return; }
    finally { sess.starting = false; }
    sessRole = role; sess.code = code; sess.retries = 0; sess.best = 1e9; sess.last = new Map();
    sess.everyone = new Map(); sess.played = []; sess.playing = {}; sess.saved = 0;
    battleList = []; battlePaint(); renderLib();
    document.body.classList.add("in-sess");
    mixer.classList.add("in-session");
    document.body.classList.toggle("sess-guest", role === "guest");
    if (auto && role === "guest") autoStop("");
    route();
    for (let i = 0; i < 5; i++) setTimeout(ping, i * 250);
    sess.timers.push(setInterval(ping, 3000));
    if (role === "host") {
      sess.timers.push(setInterval(hostTick, 100), setInterval(hostDecks, 250), setInterval(hostFull, 2000));
      hostFull();
    } else decks.forEach((d) => { if (d.playing()) d.stop(); });
    keepAwake();
    paintSess();
  }
  function endSession(why) {
    const role = sessRole;
    sessRole = null;
    sess.timers.forEach(clearInterval); sess.timers = [];
    if (sess.ws) { try { sess.ws.close(1000, "left"); } catch (e) { /* gone */ } }
    sess.ws = null; sess.people = [];
    battleList = []; battlePaint(); renderLib();
    mixer.classList.remove("in-session");
    document.body.classList.remove("sess-guest", "in-sess");
    showCall(null);
    sirenStop();
    micClose();
    if (siren.held && siren.release) siren.release();
    const tabs = document.querySelector(".dj-parts [data-part=a]");
    if (role === "guest" && root.dataset.part === "siren" && tabs) tabs.click();
    if (role === "guest") decks.forEach((d) => { d.force(0); if (d.playing()) d.stop(); });
    if (sess.wake) { try { sess.wake.release(); } catch (e) { /* gone */ } sess.wake = null; }
    route();
    paintSess();
    if (why) { say(why); sessNote(why); }
  }

  // The battle crate: a guest asks the speaker device, which keeps the list and sends it to everyone.
  const meWho = () => localStorage.getItem("vote-user") || "owner";
  function battleItem(id) {
    const item = Object.assign({}, crate[id]);
    delete item._like; delete item._shared; delete item._battle;
    return { id, item, inf: info[id] || null };
  }
  function battlePut(ids) {
    const add = ids.filter((id) => crate[id] && !battleList.some((b) => b.id === id)).slice(0, Math.max(0, BATTLE_MAX - battleList.length)).map(battleItem);
    if (!add.length) { say(battleList.length >= BATTLE_MAX ? "The battle crate is full (" + BATTLE_MAX + " tracks)." : "Already in the battle crate."); return; }
    const m = { t: "bput", items: add, who: meWho() };
    if (sessRole === "host") battleChange(m, myName()); else sessSend(m);
    say(add.length === 1 ? "⚔ In the battle crate: " + add[0].item.title : "⚔ " + add.length + " tracks in the battle crate");
  }
  function battleDrop(ids) {
    const m = { t: "bdrop", ids, who: meWho() };
    if (sessRole === "host") battleChange(m, myName()); else sessSend(m);
  }
  function battleChange(m, name) { // the speaker device
    if (m.t === "bput") (m.items || []).forEach((x) => {
      if (!x || typeof x.id !== "string" || !x.item || battleList.length >= BATTLE_MAX || battleList.some((b) => b.id === x.id)) return;
      battleList.push({ id: x.id, item: x.item, inf: x.inf || null, by: String(name || "Someone").slice(0, 30), who: String(m.who || "") });
    });
    if (m.t === "bdrop") { const out = new Set(m.ids || []); battleList = battleList.filter((b) => !(out.has(b.id) && b.who === m.who)); }
    battleShare();
    battleTook();
  }
  function battleShare() { sessSend({ t: "battle", list: battleList }); }
  function battleTook() {
    battleList.forEach((b) => {
      if (!crate[b.id]) crate[b.id] = Object.assign({ _battle: true }, b.item);
      if (b.inf && !info[b.id]) info[b.id] = b.inf;
    });
    battlePaint();
    renderLib();
  }
  battlePaint = () => {
    let o = source.querySelector('option[value="__battle"]');
    if (sessRole && !o) { o = new Option("", "__battle"); source.insertBefore(o, source.options[1] || null); }
    if (!sessRole && o) { if (source.value === "__battle") source.value = ""; o.remove(); o = null; }
    if (o) o.textContent = "⚔ Battle crate (" + battleList.length + ")";
  };
  // + Bag on a friend's track: into your own crate.
  function keepTrack(id, button) {
    const t = battleItem(id).item;
    button.disabled = true;
    fetch(worker + "/set", { method: "POST", headers: { Authorization: "Bearer " + pin, "Content-Type": "application/json" },
      body: JSON.stringify({ id, title: t.title, artist: t.artist, release: t.release || "", rkey: t.rkey || "", url: t.url || "", n: Number(id.split(":")[3]) || 0 }) })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("http " + r.status))))
      .then((r) => { crate[id] = Object.assign({ art: t.art }, r.item || t); say("+ In your crate: " + t.title); renderLib(); })
      .catch(() => { button.disabled = false; say("Couldn't add it — try again."); });
  }

  // Who this device is, by its name in the session.
  myName = () => ((sess.people.find((p) => p.id === sess.me) || {}).name || "Me");
  // "Call it": tell everyone which track is next. Shown on every screen until that track is on a deck.
  const callBox = el("div", "sess-call");
  callBox.hidden = true;
  root.insertBefore(callBox, root.querySelector(".dj-row"));
  let called = null;
  function showCall(m) {
    called = m && m.id ? m : null;
    callBox.hidden = !called;
    if (!called) return;
    const t = called.item || crate[called.id] || {};
    callBox.innerHTML = "";
    callBox.append(el("span", "", "📣 " + (called.name || myName()) + " calls next: "), el("strong", "", t.title || "a track"),
      el("span", "", t.artist ? " · " + t.artist : ""));
    const x = el("button", "btn", "✕"); x.type = "button"; x.setAttribute("aria-label", "Hide");
    x.addEventListener("click", () => showCall(null));
    callBox.appendChild(x);
  }
  setInterval(() => { if (called && decks.some((d) => d.id === called.id)) showCall(null); }, 1000);
  callIt = (id) => {
    if (!sessRole) return;
    const m = { t: "call", id, item: crate[id] || null };
    sessSend(m);
    showCall(Object.assign({ name: myName() }, m));
  };
  // The tracklist, as a shared set for everyone who was in the session.
  async function saveTracklist() {
    if (!sess.played.length) return;
    const day = new Date().toLocaleDateString(undefined, { day: "numeric", month: "short" });
    const names = Array.from(sess.everyone.values()).filter((v, i, a) => a.indexOf(v) === i);
    try {
      const r = await fetch(worker + "/session-set", { method: "POST", headers: { Authorization: "Bearer " + pin, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "B2B " + day + (names.length > 1 ? " · " + names.join(" & ") : ""), members: Array.from(sess.everyone.keys()),
          tracks: sess.played.map((t) => ({ id: t.id, title: t.title, artist: t.artist, release: t.release, rkey: t.rkey, url: t.url, n: t.n, by: t.by })) }) });
      if (!r.ok) throw new Error("http " + r.status);
      sess.saved = sess.played.length;
      say("Saved the tracklist (" + sess.saved + " tracks) as a shared bag: it's in Record bags for everyone who played.");
      sessNote("Saved: it's in Record bags for everyone who played.");
    } catch (e) { sessNote("Couldn't save the tracklist (" + e.message + "). Try again."); }
  }
  // A link that opens Decks with the code filled in.
  function shareLink() {
    const link = joinLink();
    if (navigator.share) { navigator.share({ title: "Decks session", text: "Join my Decks session (code " + sess.code + ")", url: link }).catch(() => {}); return; }
    (navigator.clipboard ? navigator.clipboard.writeText(link) : Promise.reject()).then(() => sessNote("Link copied: " + link), () => sessNote(link));
  }

  // Dub siren, played like a Kaoss pad. A phone in the session is the remote; the speaker device makes the
  // sound into its master (so it's on the speaker and in the recording). Touch the pad to play: left to right
  // is pitch, bottom to top the sweep speed; slide to bend it; lift off and the echo rings on (with DIVE, the
  // pitch dives down into it).
  const sirenBox = root.querySelector(".dj-siren");
  const siren = { mode: "wail", shape: "square", beats: 0.375, dive: false, x: 0.5, y: 0.5, held: false, keep: null, eng: null, off: null };
  const sk = (id) => document.getElementById("siren-" + id);
  const sirenParams = () => ({ mode: siren.mode, shape: siren.shape, beats: siren.beats, dive: siren.dive, x: siren.x, y: siren.y,
    fb: Number(sk("fb").value), tone: Number(sk("tone").value), level: Number(sk("level").value) });
  if (sirenBox) {
    ["fb", "tone", "level"].forEach((k) => {
      const x = sk(k);
      rotary(x, "small");
      x.addEventListener("dblclick", () => { x.value = x.dataset.def; x.dispatchEvent(new Event("input", { bubbles: true })); });
    });
    let lastSent = 0, pending = null;
    const sendParams = () => {   // at most 30 a second while sliding or turning
      const now = Date.now();
      clearTimeout(pending);
      if (now - lastSent < 33) { pending = setTimeout(sendParams, 33); return; }
      lastSent = now;
      sessSend(Object.assign({ t: "siren", on: siren.held }, sirenParams()));
    };
    sirenBox.querySelectorAll(".siren-knob input").forEach((x) => x.addEventListener("input", sendParams));
    const pick = (sel, key, attr, conv) => sirenBox.querySelectorAll(sel).forEach((b) => b.addEventListener("click", () => {
      sirenBox.querySelectorAll(sel).forEach((x) => x.classList.toggle("on", x === b));
      siren[key] = conv(b.dataset[attr]); sendParams();
    }));
    pick(".siren-shape", "shape", "shape", String);
    pick(".siren-time", "beats", "beats", Number);
    pick(".siren-mode", "mode", "mode", String);
    const dive = sirenBox.querySelector(".siren-dive");
    dive.addEventListener("click", () => { siren.dive = !siren.dive; dive.setAttribute("aria-pressed", String(siren.dive)); });
    const pad = sirenBox.querySelector(".siren-xy"), dot = pad.querySelector(".siren-dot");
    const place = (e) => {
      const r = pad.getBoundingClientRect();
      siren.x = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      siren.y = Math.max(0, Math.min(1, 1 - (e.clientY - r.top) / r.height));
      dot.style.left = siren.x * 100 + "%"; dot.style.top = (1 - siren.y) * 100 + "%";
    };
    const release = () => {
      if (!siren.held) return;
      siren.held = false; clearInterval(siren.keep);
      pad.classList.remove("down");
      clearTimeout(pending); lastSent = Date.now();
      sessSend(Object.assign({ t: "siren", on: false }, sirenParams()));
    };
    pad.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      try { pad.setPointerCapture(e.pointerId); } catch (err) { /* fine */ }
      place(e); siren.held = true;
      pad.classList.add("down");
      lastSent = Date.now();
      sessSend(Object.assign({ t: "siren", on: true }, sirenParams()));
      clearInterval(siren.keep);
      siren.keep = setInterval(() => sessSend(Object.assign({ t: "siren", on: true }, sirenParams())), 1000); // still holding
    });
    pad.addEventListener("pointermove", (e) => { if (siren.held) { place(e); sendParams(); } });
    ["pointerup", "pointercancel", "lostpointercapture"].forEach((t) => pad.addEventListener(t, release));
    pad.addEventListener("contextmenu", (e) => e.preventDefault());
    // The phone locked or switched app mid-hold: let go.
    document.addEventListener("visibilitychange", () => { if (document.hidden) release(); });
    siren.release = release;
  }
  // The speaker device: the siren's sound. Oscillator, its pitch swept by an LFO (or a random step source for
  // Bubble) -> gate -> level -> dub echo (delay with a tone filter and soft clipping in its feedback loop)
  // -> limiter -> master.
  function sirenEngine() {
    if (siren.eng) return siren.eng;
    audio();
    const o = ctx.createOscillator(), lfo = ctx.createOscillator(), depth = ctx.createGain(), gate = ctx.createGain();
    const steps = ctx.createBufferSource(), stepDepth = ctx.createGain();
    const dly = ctx.createDelay(3), fbk = ctx.createGain(), tone = ctx.createBiquadFilter(), clip = ctx.createWaveShaper();
    const level = ctx.createGain(), lim = ctx.createDynamicsCompressor();
    const curve = new Float32Array(1025);
    for (let i = 0; i < curve.length; i++) { const x = (i / 512) - 1; curve[i] = Math.tanh(1.5 * x) / 1.5; }   // gain 1 for quiet repeats, rounding off loud ones
    clip.curve = curve;
    // Bubble: 16 random steps a second, looped (its speed set by playbackRate)
    const buf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate), d = buf.getChannelData(0), per = Math.floor(ctx.sampleRate / 16);
    for (let k = 0; k < 16; k++) { const v = Math.random() * 2 - 1; d.fill(v, k * per, (k + 1) * per); }
    steps.buffer = buf; steps.loop = true;
    tone.type = "lowpass"; tone.Q.value = 0.7;
    lim.threshold.value = -9; lim.knee.value = 0; lim.ratio.value = 20; lim.attack.value = 0.002; lim.release.value = 0.15;
    gate.gain.value = 0; stepDepth.gain.value = 0;
    lfo.connect(depth); depth.connect(o.frequency);
    steps.connect(stepDepth); stepDepth.connect(o.frequency);
    o.connect(gate); gate.connect(level); level.connect(dly); level.connect(lim);
    dly.connect(tone); tone.connect(clip); clip.connect(fbk); fbk.connect(dly);
    clip.connect(lim);  // the echo return (the mic's echo comes back here too)
    lim.connect(master);
    o.start(); lfo.start(); steps.start();
    siren.eng = { o, lfo, depth, steps, stepDepth, gate, dly, fbk, tone, level, lim };
    return siren.eng;
  }
  // Each sound: the sweep's shape, its speed at the middle of the pad (Hz), how wide it sweeps (a share of
  // the pitch; negative falls), and the speed range from the bottom of the pad to the top (times slower/faster).
  const SIREN_MODES = {
    wail:   { lfo: "triangle", rate: 0.5, depth: 0.55, span: 4 },     // the slow rise and fall
    yelp:   { lfo: "triangle", rate: 7,   depth: 0.35, span: 2.5 },   // fast warble
    neenaw: { lfo: "square",   rate: 1.3, depth: 0.2,  span: 3 },     // two notes, jumping (about a fifth apart)
    laser:  { lfo: "sawtooth", rate: 6,   depth: -0.85, span: 3 },    // fast falling zaps
    bubble: { steps: true,     rate: 9,   depth: 0.5,  span: 3 } };   // random steps
  function sirenSet(m) {
    const e = sirenEngine(), now = ctx.currentTime;
    const num = (x, d) => (Number.isFinite(Number(x)) ? Math.max(0, Math.min(1, Number(x))) : d);
    if (m.echoOnly) { echoSet(e, m, now, num); return; }
    const mode = SIREN_MODES[m.mode] || SIREN_MODES.wail;
    const f = 80 * Math.pow(2, num(m.x, 0.5) * 5);                                  // 80 Hz to 2.5 kHz across the pad
    const rate = mode.rate * Math.pow(mode.span, num(m.y, 0.5) * 2 - 1);            // slower at the bottom, faster at the top
    const shapes = ["sine", "triangle", "square", "sawtooth"];
    e.o.type = shapes.includes(m.shape) ? m.shape : "square";
    const wasOn = siren.on;
    siren.on = Boolean(m.on);
    if (m.on) {
      e.o.frequency.cancelScheduledValues(now);
      e.o.frequency.setTargetAtTime(f, now, wasOn ? 0.015 : 0.002);
      if (mode.steps) {
        e.depth.gain.setTargetAtTime(0, now, 0.005);
        e.stepDepth.gain.setTargetAtTime(f * mode.depth, now, 0.01);
        e.steps.playbackRate.setTargetAtTime(rate / 16, now, 0.02);
      } else {
        e.stepDepth.gain.setTargetAtTime(0, now, 0.005);
        if (e.lfo.type !== mode.lfo) e.lfo.type = mode.lfo;
        e.lfo.frequency.setTargetAtTime(rate, now, 0.02);
        e.depth.gain.setTargetAtTime(f * mode.depth, now, 0.015);
      }
    }
    echoSet(e, m, now, num);
    e.level.gain.setTargetAtTime(num(m.level, 0.5) * 0.6, now, 0.02);
    clearTimeout(siren.off);
    if (m.on) {
      e.gate.gain.setTargetAtTime(1, now, 0.004);
      siren.off = setTimeout(() => e.gate.gain.setTargetAtTime(0, ctx.currentTime, 0.02), 2500); // the phone went quiet
    } else if (wasOn && m.dive) {                 // DIVE: the pitch falls away as it fades into the echo
      e.o.frequency.cancelScheduledValues(now);
      e.o.frequency.setValueAtTime(e.o.frequency.value, now);
      e.o.frequency.exponentialRampToValueAtTime(Math.max(30, f * 0.12), now + 0.45);
      e.gate.gain.setTargetAtTime(0, now + 0.05, 0.12);
    } else e.gate.gain.setTargetAtTime(0, now, 0.02);
  }
  function echoSet(e, m, now, num) {  // the dub echo, shared by the siren and the mic
    const playing = decks.find((d) => d.playing() && d.beatLen()), beat = playing ? playing.beatLen() / playing.speed() : 0.5;
    const beats = [0.25, 0.375, 0.5, 0.75, 1].includes(Number(m.beats)) ? Number(m.beats) : 0.375;
    e.dly.delayTime.setTargetAtTime(Math.min(2.9, beat * beats), now, 0.05);
    e.fbk.gain.setTargetAtTime(num(m.fb, 0.4) * 1.1, now, 0.02);   // each repeat: 0.4 -> -7 dB; past about 0.9 it builds (the clipper holds it)
    e.tone.frequency.setTargetAtTime(300 * Math.pow(2, num(m.tone, 0.55) * 5), now, 0.02);
  }
  function sirenStop() {
    clearTimeout(siren.off);
    if (siren.eng) { siren.eng.gate.gain.setTargetAtTime(0, ctx.currentTime, 0.02); siren.eng.fbk.gain.setTargetAtTime(0, ctx.currentTime, 0.3); }
  }

  // Mic: a phone's voice to the speaker device. The phone sends its mic straight to the speaker device
  // over the Wi-Fi (WebRTC; the session only introduces them), open only while TALK is held. The speaker
  // device adds the voice effects and feeds it into its master. The phone doesn't play its own voice back.
  const RTC = { iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }] };
  const mic = { stream: null, pc: null, held: false, keep: null, voice: "clean", queue: [], chains: new Map(), pcs: new Map(), verb: null };
  const mk = (id) => document.getElementById("mic-" + id);
  const micNote = (t) => { const n = sirenBox && sirenBox.querySelector(".mic-note"); if (n) n.textContent = t; };
  const micParams = () => ({ voice: mic.voice, echo: Number(mk("echo").value), verb: Number(mk("verb").value), level: Number(mk("level").value),
    beats: siren.beats, fb: Number(sk("fb").value), tone: Number(sk("tone").value) });
  const hostId = () => (sess.people.find((p) => p.role === "host") || {}).id;
  async function micStart() {
    if (sessRole !== "guest") return;
    try {
      micNote("Asking for the mic…");
      // No automatic gain: it turns the mic back up between words, which is what tips a PA into feedback.
      // (No echo cancelling either: on phones it brings its own gain riding, and you hear the mix in headphones.)
      mic.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: false } });
    } catch (e) { micNote("No mic: " + (e.name === "NotAllowedError" ? "allow the microphone for this site in the browser's settings." : e.name || e)); return; }
    const track = mic.stream.getAudioTracks()[0];
    track.enabled = false;
    const pc = mic.pc = new RTCPeerConnection(RTC);
    pc.addTrack(track, mic.stream);
    pc.onicecandidate = (e) => { if (e.candidate) sessSend({ t: "rtc", to: hostId(), ice: e.candidate.toJSON() }); };
    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      if (st === "connected") { micNote("Mic on: hold TALK to speak."); mk("talk").disabled = false; mk("on").textContent = "🎤 Mic on"; }
      if (st === "failed") { micNote("Couldn't reach the speaker device over the Wi-Fi. Are you both on the same Wi-Fi?"); micClose(); }
    };
    micNote("Connecting to the speaker device…");
    await pc.setLocalDescription(await pc.createOffer());
    sessSend({ t: "rtc", to: hostId(), sdp: pc.localDescription.toJSON() });
  }
  async function micSignal(m) {
    try {
      if (sessRole === "host") {
        if (m.sdp && m.sdp.type === "offer") {
          const old = mic.pcs.get(m.from); if (old) old.close();
          const pc = new RTCPeerConnection(RTC);
          mic.pcs.set(m.from, pc);
          pc.onicecandidate = (e) => { if (e.candidate) sessSend({ t: "rtc", to: m.from, ice: e.candidate.toJSON() }); };
          pc.ontrack = (e) => micChain(m.from, e.streams[0] || new MediaStream([e.track]));
          await pc.setRemoteDescription(m.sdp);
          await pc.setLocalDescription(await pc.createAnswer());
          sessSend({ t: "rtc", to: m.from, sdp: pc.localDescription.toJSON() });
          (mic.queue[m.from] || []).forEach((c) => pc.addIceCandidate(c).catch(() => {})); mic.queue[m.from] = [];
        } else if (m.ice) {
          const pc = mic.pcs.get(m.from);
          if (pc && pc.remoteDescription) pc.addIceCandidate(m.ice).catch(() => {});
          else (mic.queue[m.from] = mic.queue[m.from] || []).push(m.ice);
        }
      } else if (mic.pc) {
        if (m.sdp && m.sdp.type === "answer") {
          await mic.pc.setRemoteDescription(m.sdp);
          (mic.queue.g || []).forEach((c) => mic.pc.addIceCandidate(c).catch(() => {})); mic.queue.g = [];
        } else if (m.ice) {
          if (mic.pc.remoteDescription) mic.pc.addIceCandidate(m.ice).catch(() => {});
          else (mic.queue.g = mic.queue.g || []).push(m.ice);
        }
      }
    } catch (e) { /* a broken offer: the phone can try again */ }
  }
  // The speaker device: one chain per phone. Voice -> high-pass -> voice colour -> gate -> level -> limiter,
  // with sends to the siren's dub echo and a reverb.
  function micVerb() {
    if (mic.verb) return mic.verb;
    const len = Math.floor(ctx.sampleRate * 2.2), ir = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = ir.getChannelData(ch);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3.5);
    }
    const conv = ctx.createConvolver(); conv.buffer = ir;
    const out = ctx.createGain(); out.gain.value = 0.5;
    conv.connect(out); out.connect(sirenEngine().lim);
    return (mic.verb = conv);
  }
  function micChain(from, stream) {
    audio();
    const old = mic.chains.get(from); if (old) old.stop();
    const el = new Audio(); el.muted = true; el.srcObject = stream; el.play().catch(() => {});  // Chrome only feeds Web Audio from a playing element
    const src = ctx.createMediaStreamSource(stream), hp = ctx.createBiquadFilter(), bp = ctx.createBiquadFilter(), drive = ctx.createWaveShaper();
    const gate = ctx.createGain(), level = ctx.createGain(), echo = ctx.createGain(), verb = ctx.createGain();
    hp.type = "highpass"; hp.frequency.value = 120; hp.Q.value = 0.7;
    bp.type = "allpass"; bp.frequency.value = 1500;
    gate.gain.value = 0;
    // The feedback catcher: six narrow notches, set where the mic starts to ring.
    const notches = Array.from({ length: 6 }, () => { const n = ctx.createBiquadFilter(); n.type = "peaking"; n.Q.value = 18; n.gain.value = 0; n.frequency.value = 1000; return n; });
    src.connect(hp); hp.connect(bp);
    const lastNotch = notches.reduce((prev, n) => { prev.connect(n); return n; }, bp);
    lastNotch.connect(drive);
    // The frequency shifter (+5 Hz, in keylock-worklet.js): each trip round the speaker and back lands a little
    // higher, so a ring can't stack up on itself. Slotted in once the worklet has loaded.
    if (ctx.audioWorklet) {
      workletReady = workletReady || ctx.audioWorklet.addModule(workletUrl);
      workletReady.then(() => {
        if (mic.chains.get(from) !== c) return;
        const fsh = new AudioWorkletNode(ctx, "freq-shift", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
        lastNotch.disconnect(); lastNotch.connect(fsh); fsh.connect(drive);
        c.shifter = fsh;
      }).catch(() => { /* no shifter: the notches still work */ });
    }
    // The voice gate, after a 60 ms look-ahead (the watch below hears the mic before the gate does).
    const ahead = ctx.createDelay(0.1), vgate = ctx.createGain();
    ahead.delayTime.value = 0.06; vgate.gain.value = 0.1;
    drive.connect(gate); gate.connect(ahead); ahead.connect(vgate); vgate.connect(level);
    level.connect(sirenEngine().lim); level.connect(echo); level.connect(verb);
    echo.connect(sirenEngine().dly); verb.connect(micVerb());
    const c = { gate, vgate, level, echo, verb, bp, drive, notches, off: null, duck: 1, vol: 0.9, shifter: null,
      stop() { clearInterval(watch); try { src.disconnect(); level.disconnect(); } catch (e) { /* gone */ } el.srcObject = null; } };
    // The feedback catcher. Watch the open mic 30 times a second for:
    //  - a ring: one narrow, pure frequency (no harmonics above or below it, so not a voice) standing 20 dB
    //    over its surroundings for 0.2 s -> a -20 dB notch there (six of them); once they're used, or it rings
    //    again through one, the mic goes down 6 dB;
    //  - a runaway: the mic sitting near full level for 0.4 s, whatever the sound -> down 6 dB.
    const an = ctx.createAnalyser(); an.fftSize = 4096; an.smoothingTimeConstant = 0;
    gate.connect(an);
    const spec = new Float32Array(an.frequencyBinCount), wave = new Float32Array(an.fftSize), binHz = ctx.sampleRate / an.fftSize;
    const lo = Math.floor(150 / binHz), hi = Math.floor(8000 / binHz);
    const maxIn = (i0, i1) => { let m = -Infinity; for (let i = Math.max(0, i0); i <= Math.min(spec.length - 1, i1); i++) m = Math.max(m, spec[i]); return m; };
    let cand = null, used = 0, loud = 0, hold = 0, open = false;
    const room = [];   // the mic's level over the last 2 s: its quiet end is the room, not you
    const tell = (said) => {
      sessSend({ t: "micinfo", to: from, text: said });
      say(((sess.people.find((p) => p.id === from) || {}).name || "Mic") + ": " + said);
    };
    const duck = (said) => {
      c.duck = Math.max(0.0625, c.duck * 0.5);
      c.level.gain.setTargetAtTime(c.vol * c.duck, ctx.currentTime, 0.01);
      tell(said + " Mic turned down 6 dB: move away from the speaker, or hold the phone closer to your mouth.");
    };
    const watch = setInterval(() => {
      if (c.gate.gain.value < 0.5) { cand = null; loud = 0; if (open) { open = false; vgate.gain.setTargetAtTime(0.1, ctx.currentTime, 0.02); } return; }
      an.getFloatTimeDomainData(wave);
      // The voice gate: open when the mic is 10 dB over the room (the quietest fifth of the last 2 s), held
      // a quarter of a second, then down 20 dB, so a ring can't build in the gaps between words.
      let sq = 0; for (let i = 0; i < wave.length; i += 2) sq += wave[i] * wave[i];
      const db = 10 * Math.log10(sq / (wave.length / 2) + 1e-12);
      room.push(db); if (room.length > 60) room.shift();
      const floor = room.length < 10 ? -90 : room.slice().sort((p, q) => p - q)[Math.floor(room.length * 0.2)];
      if (db > Math.max(floor + 10, -60)) hold = 8; else if (hold > 0) hold--;
      if ((hold > 0) !== open) {
        open = hold > 0;
        vgate.gain.setTargetAtTime(open ? 1 : 0.1, ctx.currentTime, open ? 0.004 : 0.06);
      }
      let pk = 0; for (let i = 0; i < wave.length; i += 2) pk = Math.max(pk, Math.abs(wave[i]));
      loud = pk > 0.7 ? loud + 1 : Math.max(0, loud - 1);
      if (loud >= 12) { loud = 0; cand = null; duck("Mic running away."); return; }
      an.getFloatFrequencyData(spec);
      let top = lo;
      for (let i = lo; i <= hi; i++) if (spec[i] > spec[top]) top = i;
      const band = Array.from(spec.subarray(lo, hi + 1)).sort((p, q) => p - q), median = band[band.length >> 1];
      const p = spec[top];
      const narrow = p - Math.max(maxIn(top - 24, top - 8), maxIn(top + 8, top + 24)) > 20;
      const pure = p - maxIn(2 * top - 4, 2 * top + 4) > 20 && p - maxIn(Math.round(top / 2) - 3, Math.round(top / 2) + 3) > 20;
      if (p > -50 && p - median > 20 && narrow && pure) cand = cand && Math.abs(cand.i - top) <= 2 ? { i: top, n: cand.n + 1 } : { i: top, n: 1 };
      else cand = null;
      if (!cand || cand.n < 6) return;
      cand = null;
      const a = spec[top - 1], b = spec[top], g = spec[top + 1], shift = (a - g) / (2 * (a - 2 * b + g)) || 0;   // the peak between bins
      const hz = (top + Math.max(-0.5, Math.min(0.5, shift))) * binHz;
      const name = hz >= 1000 ? (hz / 1000).toFixed(1) + " kHz" : Math.round(hz) + " Hz";
      const near = notches.find((n) => n.gain.value < -1 && Math.abs(n.frequency.value - hz) / hz < 0.03);
      if (near || used >= notches.length) { duck("Feedback at " + name + "."); return; }
      const n = notches[used++];
      n.frequency.value = hz; n.gain.setTargetAtTime(-20, ctx.currentTime, 0.005);
      tell("Feedback caught at " + name + " (" + used + " of 6 notches).");
    }, 33);
    mic.chains.set(from, c);
  }
  function micSet(m) {
    const c = mic.chains.get(m.from);
    if (!c) return;
    const now = ctx.currentTime, num = (x, d) => (Number.isFinite(Number(x)) ? Math.max(0, Math.min(1, Number(x))) : d);
    const v = m.voice === "radio" || m.voice === "mega" ? m.voice : "clean";
    c.bp.type = v === "clean" ? "allpass" : "bandpass";
    c.bp.Q.value = v === "mega" ? 1.4 : 0.9;
    c.bp.frequency.value = v === "mega" ? 1800 : 1500;
    if (v === "mega") {
      const k = new Float32Array(1025);
      for (let i = 0; i < k.length; i++) { const x = i / 512 - 1; k[i] = Math.tanh(4 * x) / Math.tanh(4); }
      c.drive.curve = k;
    } else c.drive.curve = null;
    c.vol = num(m.level, 0.6) * 1.5;
    c.level.gain.setTargetAtTime(c.vol * c.duck, now, 0.02);
    c.echo.gain.setTargetAtTime(num(m.echo, 0.3), now, 0.02);
    c.verb.gain.setTargetAtTime(num(m.verb, 0.2), now, 0.02);
    sirenSet({ echoOnly: true, beats: m.beats, fb: m.fb, tone: m.tone });
    clearTimeout(c.off);
    if (m.on) {
      c.gate.gain.setTargetAtTime(1, now, 0.01);
      c.off = setTimeout(() => c.gate.gain.setTargetAtTime(0, ctx.currentTime, 0.05), 2500);
    } else c.gate.gain.setTargetAtTime(0, now, 0.05);
  }
  function micPeople() {  // the speaker device: drop the chains of phones that left
    if (sessRole !== "host") return;
    const here = new Set(sess.people.map((p) => p.id));
    for (const [id, pc] of mic.pcs) if (!here.has(id)) { pc.close(); mic.pcs.delete(id); const c = mic.chains.get(id); if (c) { c.stop(); mic.chains.delete(id); } }
  }
  function micClose() {
    clearInterval(mic.keep); mic.held = false;
    if (mic.pc) { mic.pc.close(); mic.pc = null; }
    if (mic.stream) { mic.stream.getTracks().forEach((t) => t.stop()); mic.stream = null; }
    for (const pc of mic.pcs.values()) pc.close();
    mic.pcs.clear();
    for (const c of mic.chains.values()) c.stop();
    mic.chains.clear();
    if (sirenBox) {
      mk("talk").disabled = true; mk("talk").classList.remove("down");
      mk("on").textContent = "🎤 Turn on the mic";
    }
  }
  if (sirenBox) {
    ["echo", "verb", "level"].forEach((k) => {
      const x = mk(k);
      rotary(x, "small");
      x.addEventListener("dblclick", () => { x.value = x.dataset.def; x.dispatchEvent(new Event("input", { bubbles: true })); });
      x.addEventListener("input", () => sessSend(Object.assign({ t: "mic", on: mic.held }, micParams())));
    });
    sirenBox.querySelectorAll(".mic-voice").forEach((b) => b.addEventListener("click", () => {
      sirenBox.querySelectorAll(".mic-voice").forEach((x) => x.classList.toggle("on", x === b));
      mic.voice = b.dataset.voice;
      sessSend(Object.assign({ t: "mic", on: mic.held }, micParams()));
    }));
    mk("on").addEventListener("click", () => { if (!mic.pc) micStart(); });
    const talk = mk("talk");
    const let_go = () => {
      if (!mic.held) return;
      mic.held = false; clearInterval(mic.keep); talk.classList.remove("down");
      if (mic.stream) mic.stream.getAudioTracks()[0].enabled = false;
      sessSend(Object.assign({ t: "mic", on: false }, micParams()));
    };
    talk.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      if (!mic.stream) return;
      try { talk.setPointerCapture(e.pointerId); } catch (err) { /* fine */ }
      mic.held = true; talk.classList.add("down");
      mic.stream.getAudioTracks()[0].enabled = true;
      sessSend(Object.assign({ t: "mic", on: true }, micParams()));
      clearInterval(mic.keep);
      mic.keep = setInterval(() => sessSend(Object.assign({ t: "mic", on: true }, micParams())), 1000);
    });
    ["pointerup", "pointercancel", "lostpointercapture"].forEach((t) => talk.addEventListener(t, let_go));
    talk.addEventListener("contextmenu", (e) => e.preventDefault());
    document.addEventListener("visibilitychange", () => { if (document.hidden) let_go(); });
  }

  // A QR code (byte mode, error correction level M, versions 1 to 6: up to 106 characters), as rows of
  // true (dark) / false. Built here so the join code needs no outside service.
  function qrMatrix(text) {
    const bytes = Array.from(new TextEncoder().encode(text));
    const EC = [0, 10, 16, 26, 18, 24, 16], BLOCKS = [0, 1, 1, 1, 2, 2, 4];
    const raw = (v) => { let r = (16 * v + 128) * v + 64; if (v >= 2) { const n = Math.floor(v / 7) + 2; r -= (25 * n - 10) * n - 55; } return r; };
    let ver = 1;
    for (; ver <= 6; ver++) if (4 + 8 + 8 * bytes.length <= (Math.floor(raw(ver) / 8) - EC[ver] * BLOCKS[ver]) * 8) break;
    if (ver > 6) return null;
    const total = Math.floor(raw(ver) / 8), dataLen = total - EC[ver] * BLOCKS[ver];
    // The bit stream: mode, length, the bytes, a terminator, then padding.
    const bits = [];
    const put = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >>> i) & 1); };
    put(4, 4); put(bytes.length, 8); bytes.forEach((b) => put(b, 8));
    put(0, Math.min(4, dataLen * 8 - bits.length));
    while (bits.length % 8) bits.push(0);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
    for (let p = 0xec; data.length < dataLen; p ^= 0xec ^ 0x11) data.push(p);
    // Reed-Solomon error correction over GF(256).
    const mul = (x, y) => { let z = 0; for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11d); z ^= ((y >>> i) & 1) * x; } return z; };
    const ecLen = EC[ver], div = new Array(ecLen).fill(0); div[ecLen - 1] = 1;
    let root = 1;
    for (let i = 0; i < ecLen; i++) {
      for (let j = 0; j < ecLen; j++) { div[j] = mul(div[j], root); if (j + 1 < ecLen) div[j] ^= div[j + 1]; }
      root = mul(root, 0x02);
    }
    const ecOf = (d) => { const r = new Array(ecLen).fill(0); for (const b of d) { const f = b ^ r.shift(); r.push(0); div.forEach((c, i) => (r[i] ^= mul(c, f))); } return r; };
    const nb = BLOCKS[ver], shortLen = Math.floor(total / nb), nShort = nb - (total % nb), blocks = [];
    for (let i = 0, k = 0; i < nb; i++) {
      const len = shortLen - ecLen + (i < nShort ? 0 : 1), d = data.slice(k, k + len); k += len;
      blocks.push({ d, e: ecOf(d) });
    }
    const words = [];
    for (let i = 0; i <= shortLen - ecLen; i++) blocks.forEach((b) => { if (i < b.d.length) words.push(b.d[i]); });
    for (let i = 0; i < ecLen; i++) blocks.forEach((b) => words.push(b.e[i]));
    // The grid: finders, timing, alignment, format, then the data in the zigzag, masked.
    const size = ver * 4 + 17, m = [], fn = [];
    for (let y = 0; y < size; y++) { m.push(new Array(size).fill(false)); fn.push(new Array(size).fill(false)); }
    const set = (x, y, dark) => { m[y][x] = dark; fn[y][x] = true; };
    for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
    [[3, 3], [size - 4, 3], [3, size - 4]].forEach(([cx, cy]) => {
      for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx, y = cy + dy, d = Math.max(Math.abs(dx), Math.abs(dy));
        if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, d !== 2 && d !== 4);
      }
    });
    if (ver >= 2) { const a = ver * 4 + 10; for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(a + dx, a + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1); }
    const mask = 0, fmtData = (0 << 3) | mask;   // level M is 00
    let rem = fmtData;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const fmt = ((fmtData << 10) | rem) ^ 0x5412, fb = (i) => ((fmt >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) set(8, i, fb(i));
    set(8, 7, fb(6)); set(8, 8, fb(7)); set(7, 8, fb(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, fb(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, fb(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, fb(i));
    set(8, size - 8, true);
    let i = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < size; vert++) for (let j = 0; j < 2; j++) {
        const x = right - j, up = ((right + 1) & 2) === 0, y = up ? size - 1 - vert : vert;
        if (fn[y][x]) continue;
        let dark = i < words.length * 8 ? ((words[i >>> 3] >>> (7 - (i & 7))) & 1) === 1 : false;
        i++;
        if ((x + y) % 2 === 0) dark = !dark;  // mask 0
        m[y][x] = dark;
      }
    }
    return m;
  }
  function drawQr(canvas, text) {
    const m = qrMatrix(text);
    if (!m) { canvas.hidden = true; return; }
    const cell = 5, quiet = 4, n = m.length, px = (n + quiet * 2) * cell;
    canvas.width = canvas.height = px;
    const g = canvas.getContext("2d");
    g.fillStyle = "#fff"; g.fillRect(0, 0, px, px);
    g.fillStyle = "#000";
    m.forEach((row, y) => row.forEach((dark, x) => { if (dark) g.fillRect((x + quiet) * cell, (y + quiet) * cell, cell, cell); }));
  }
  const joinLink = () => location.origin + location.pathname + "?join=" + sess.code;

  // Line up by measuring, like a delay finder: at one shared moment the speaker device clicks through the
  // speaker and this phone clicks through its own speaker (0.8 s later, to tell them apart). The phone's
  // mic hears both; the gap says how much later the speaker is than this phone's own output, which is the
  // line-up. Three pairs, the middle one kept. Done with headphones out (wired ones are as quick as the
  // phone's own speaker).
  function click(dest, when, level) {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.value = 2500;
    g.gain.setValueAtTime(0, 0); g.gain.setValueAtTime(level, when); g.gain.exponentialRampToValueAtTime(0.001, when + 0.012);
    o.connect(g); g.connect(dest); o.start(when); o.stop(when + 0.03);
  }
  // How much 2.5 kHz (the clicks' pitch) there is, sample by sample, over the last 2 ms: a narrow detector
  // that ignores most room noise and finds a click's start to within a couple of milliseconds.
  function clickLevel(x, sr) {
    const w = Math.round(sr * 0.002), k = 2 * Math.PI * 2500 / sr, env = new Float32Array(x.length);
    let si = 0, sq = 0;
    const I = new Float32Array(x.length), Q = new Float32Array(x.length);
    for (let n = 0; n < x.length; n++) {
      I[n] = x[n] * Math.cos(k * n); Q[n] = x[n] * Math.sin(k * n);
      si += I[n]; sq += Q[n];
      if (n >= w) { si -= I[n - w]; sq -= Q[n - w]; }
      env[n] = Math.hypot(si, sq) / w;
    }
    return env;
  }
  const ctxAt = (shared) => ctx.currentTime + (shared - sharedNow()) / 1000;
  async function measureLineup() {
    if (sessRole !== "guest") return;
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } }); }
    catch (e) { sessNote("No mic: allow the microphone for this site to measure."); return; }
    audio();
    const src = ctx.createMediaStreamSource(stream), sp = ctx.createScriptProcessor(4096, 1, 1), sink = ctx.createGain();
    sink.gain.value = 0;
    let chunks = null;
    sp.onaudioprocess = (e) => { if (chunks) chunks.push(new Float32Array(e.inputBuffer.getChannelData(0))); };
    src.connect(sp); sp.connect(sink); sink.connect(ctx.destination);
    const sr = ctx.sampleRate, found = [];
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      for (let k = 0; k < 3; k++) {
        sessNote("Measuring… " + (k + 1) + " of 3");
        chunks = [];
        const T = sharedNow() + 700;
        sessSend({ t: "click", at: T });
        click(ctx.destination, ctxAt(T + 800), 0.8);
        await wait(700 + 800 + 900);
        const rec = chunks; chunks = null;
        const x = new Float32Array(rec.reduce((n, c) => n + c.length, 0));
        rec.reduce((o, c) => { x.set(c, o); return o + c.length; }, 0);
        const env = clickLevel(x, sr);
        let noise = 0; const quietN = Math.floor(sr * 0.4);
        for (let i = 1; i < quietN; i++) noise = Math.max(noise, env[i]);
        let peak = 0; for (let i = 0; i < env.length; i++) peak = Math.max(peak, env[i]);
        const onset = (from, thr) => { for (let i = from; i < env.length; i++) if (env[i] > thr) return i; return -1; };
        const a = onset(quietN, Math.max(noise * 4, peak * 0.03));
        let later = 0; for (let i = a + Math.floor(sr * 0.3); a >= 0 && i < env.length; i++) later = Math.max(later, env[i]);
        const b = a < 0 ? -1 : onset(a + Math.floor(sr * 0.3), Math.max(noise * 4, later * 0.3));  // set by the second click's own level
        if (a >= 0 && b >= 0) found.push(800 - ((b - a) / sr) * 1000);
      }
    } finally {
      stream.getTracks().forEach((t) => t.stop());
      try { src.disconnect(); sp.disconnect(); sink.disconnect(); } catch (e) { /* gone */ }
    }
    const ok = found.filter((v) => v > -150 && v < 700).sort((p, q) => p - q);
    if (ok.length < 2) { sessNote("Couldn't hear both clicks clearly. Turn the speaker up a little, keep the phone near you, and try again."); return; }
    const ms = Math.round(ok[Math.floor(ok.length / 2)] / 5) * 5;
    sess.lineup = Math.max(-100, Math.min(600, ms));
    try { localStorage.setItem("dj-lineup", String(sess.lineup)); } catch (e) { /* ignore */ }
    const r = sessBox.querySelector("#sess-lineup"); if (r) r.value = sess.lineup;
    const o = sessBox.querySelector("#sess-lineup-n"); if (o) o.textContent = sess.lineup + " ms";
    sessNote("Lined up: " + sess.lineup + " ms (measured " + ok.map((v) => Math.round(v)).join(", ") + "). Plug your headphones in; fine-tune by ear if you like.");
  }

  // The panel (👥 Session in the header).
  const sessNote = (t) => { const n = sessBox && sessBox.querySelector(".sess-note"); if (n) n.textContent = t; };
  function paintSess() {
    if (!sessBtn) return;
    sessBtn.textContent = sessRole ? "👥 " + sess.code + " · " + Math.max(1, sess.people.length) : "👥 Session";
    sessBtn.classList.toggle("on", Boolean(sessRole));
    if (sessBox.hidden) return;
    const names = sess.people.map((p) => (p.role === "host" ? "🔊 " : "🎧 ") + p.name).join(", ");
    if (!sessRole) {
      sessBox.innerHTML = `<button type="button" class="pop-x" aria-label="Close">✕</button><h2>👥 Back to back</h2>
        <details class="howto"><summary>How?</summary><p class="sub">One device plays the speaker and starts the session; everyone else joins with its code, on their own
          phone or tablet with headphones in. Everyone sees both decks and the mixer and can play them; each loads from their own bags, and the ⚔ Battle crate holds what you share.</p></details>
        <div class="sess-row"><button type="button" class="btn" id="sess-start">🔊 Start a session on this device</button></div>
        <div class="sess-row"><input type="text" id="sess-code" maxlength="6" placeholder="Code" autocomplete="off" autocapitalize="characters" aria-label="Session code">
          <button type="button" class="btn" id="sess-join">🎧 Join</button></div>
        <p class="sess-note status" role="status"></p><p><button type="button" class="btn" id="sess-close">Done</button></p>`;
      sessBox.querySelector("#sess-start").addEventListener("click", () => startSession("host"));
      sessBox.querySelector("#sess-join").addEventListener("click", () => {
        const c = sessBox.querySelector("#sess-code").value.trim().toUpperCase();
        if (c) startSession("guest", c);
      });
    } else if (sessRole === "host") {
      sessBox.innerHTML = `<button type="button" class="pop-x" aria-label="Close">✕</button><h2>👥 Session <span class="sess-code">${sess.code}</span></h2>
        <p class="sub">This device plays the speaker. Friends open Decks, tap 👥 Session and type <b>${sess.code}</b>, or open the link.</p>
        <p class="sess-who">${names || "Just you so far"}</p>
        <p><canvas class="sess-qr" aria-label="QR code to join"></canvas><br><small>Point a phone's camera at this to join.</small></p>
        <p class="sess-row"><button type="button" class="btn" id="sess-copy">🔗 Send the link</button>
          <button type="button" class="btn" id="sess-save"${sess.played.length ? "" : " disabled"}>💾 Save the tracklist (${sess.played.length})</button></p>
        <p class="sess-note status" role="status"></p>
        <p><button type="button" class="btn" id="sess-end">End the session</button> <button type="button" class="btn" id="sess-close">Done</button></p>`;
      sessBox.querySelector("#sess-end").addEventListener("click", async () => {
        if (!confirm("End the session for everyone?")) return;
        const fresh = sess.played.length - sess.saved;
        if (fresh > 0 && confirm("Save the tracklist (" + sess.played.length + " tracks) as a shared bag for everyone who played?")) await saveTracklist();
        endSession(sess.saved ? "Session ended. The tracklist is in Record bags for everyone who played." : "Session ended.");
      });
      sessBox.querySelector("#sess-save").addEventListener("click", saveTracklist);
      sessBox.querySelector("#sess-copy").addEventListener("click", () => shareLink());
      drawQr(sessBox.querySelector(".sess-qr"), joinLink());
    } else {
      sessBox.innerHTML = `<button type="button" class="pop-x" aria-label="Close">✕</button><h2>👥 Session <span class="sess-code">${sess.code}</span></h2>
        <p class="sess-who">${names}</p>
        <label class="sess-lineup">Line up with the speaker <input type="range" id="sess-lineup" min="-100" max="600" step="5" value="${sess.lineup}">
          <output id="sess-lineup-n">${sess.lineup} ms</output></label>
        <p class="sess-row"><button type="button" class="btn" id="sess-measure">🎯 Line up automatically</button></p>
        <details class="howto"><summary>How?</summary><p class="sub">Measuring: headphones out, the phone near you, the room not too loud. You'll hear three pairs of clicks
          (the speaker, then this phone). Then plug wired headphones in. To fine-tune by ear: CUE the deck that's playing, turn the
          headphone knob to CUE, and slide until your headphones and the speaker sound as one.</p></details>
        <p class="sess-note status" role="status"></p>
        <p><button type="button" class="btn" id="sess-leave">Leave</button> <button type="button" class="btn" id="sess-close">Done</button></p>`;
      const r = sessBox.querySelector("#sess-lineup");
      r.addEventListener("input", () => {
        sess.lineup = Number(r.value);
        sessBox.querySelector("#sess-lineup-n").textContent = sess.lineup + " ms";
        try { localStorage.setItem("dj-lineup", String(sess.lineup)); } catch (e) { /* ignore */ }
      });
      sessBox.querySelector("#sess-leave").addEventListener("click", () => endSession("You left the session."));
      sessBox.querySelector("#sess-measure").addEventListener("click", measureLineup);
    }
    sessBox.querySelector("#sess-close").addEventListener("click", () => { sessBox.hidden = true; sessBtn.setAttribute("aria-expanded", "false"); });
  }
  const joinCode = (new URLSearchParams(location.search).get("join") || "").toUpperCase();
  if (sessBtn && /^[A-Z0-9]{4,6}$/.test(joinCode)) setTimeout(() => {
    sessBox.hidden = false; sessBtn.setAttribute("aria-expanded", "true"); paintSess();
    const c = sessBox.querySelector("#sess-code"); if (c) c.value = joinCode;
    sessNote("Plug your headphones in, then tap 🎧 Join.");
  }, 300);
  if (sessBtn) sessBtn.addEventListener("click", () => {
    sessBox.hidden = !sessBox.hidden;
    sessBtn.setAttribute("aria-expanded", String(!sessBox.hidden));
    paintSess();
  });
  // Auto mix runs on the speaker device: a guest's tap asks it.
  autoBtn.addEventListener("click", (e) => {
    if (sessRole !== "guest") return;
    e.stopImmediatePropagation();
    sessSend({ t: "auto" });
  }, true);

  // --- Animation: waveforms, meters, loops, record time -------------------------------------
  // Meters: segmented, in dB (-36 to +3), quick to rise and falling 24 dB a second, with a peak
  // line that holds for a second. Master: left and right across the top, and CLIP lights for 2
  // seconds after the output reaches full scale.
  const vuState = new Map();
  let vuLast = performance.now(), clipUntil = 0;
  const peakOf = (an, buf) => { an.getFloatTimeDomainData(buf); let p = 0; for (let i = 0; i < buf.length; i++) p = Math.max(p, Math.abs(buf[i])); return p; };
  const masterBuf = new Float32Array(1024);
  function showVu(el, peak, now, dt, horizontal) {
    const db = peak > 0 ? 20 * Math.log10(peak) : -99;
    let st = vuState.get(el);
    if (!st) { st = { shown: -99, hold: -99, holdAt: 0, lit: el.querySelector("i"), mark: el.querySelector("b") }; vuState.set(el, st); }
    st.shown = Math.max(db, st.shown - 24 * dt);
    if (db >= st.hold) { st.hold = db; st.holdAt = now; } else if (now - st.holdAt > 1000) st.hold = Math.max(st.shown, st.hold - 12 * dt);
    const p = vuPos(st.shown), h = vuPos(st.hold);
    st.lit.style.clipPath = horizontal ? `inset(0 ${100 - p}% 0 0)` : `inset(${100 - p}% 0 0 0)`;
    st.mark.style[horizontal ? "left" : "bottom"] = h + "%";
    st.mark.style.opacity = st.hold > -36 ? 1 : 0;
  }
  function frame() {
    const now = performance.now(), dt = Math.min(0.1, (now - vuLast) / 1000);
    vuLast = now;
    decks.forEach((d) => {
      d.tick();
      d.draw();
      showVu(mixer.querySelector(`[data-ch="${d.letter}"] .vu`), d.meterLevel(), now, dt, false);
    });
    const mv = mixer.querySelectorAll(".vu-h");
    [0, 1].forEach((i) => {
      const pk = masterMeters ? peakOf(masterMeters[i], masterBuf) : 0;
      if (pk >= 0.999) clipUntil = now + 2000;
      showVu(mv[i], pk, now, dt, true);
    });
    mixer.querySelector(".mix-master .clip").classList.toggle("on", now < clipUntil);
    if (recorder || (rec && !rec.stopping)) recBtn.textContent = "■ Stop recording " + clock((Date.now() - recStart) / 1000);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  setInterval(() => decks.forEach((d) => d.tick()), 5); // tight loops even between frames

  // --- Start: load the crate --------------------------------------------------------------
  source.addEventListener("change", () => {
    if (source.value === "__likes" && !likeIds) loadLikes().then(renderLib);
    renderLib();
  });
  find.addEventListener("input", renderLib);
  if (!worker || !pin) {
    libBox.innerHTML = '<p class="none">Enter your PIN first: open <a href="set.html">Record bags</a> and tap it to enter your PIN, then come back.</p>';
    return;
  }
  call("/dj").then((doc) => djData.merge(doc)).catch(() => {});
  Promise.all([call("/set"), call("/lists").catch(() => ({})),
    fetch("set-data.json?v=" + Date.now()).then((r) => (r.ok ? r.json() : {})).catch(() => ({}))])
    .then(([c, l, a]) => {
      crate = c; lists = l; info = a;
      // Shared sets bring a friend's tracks with them: kept with the crate (marked) so they load and play,
      // but left out of "All saved tracks".
      Object.values(lists).forEach((li) => Object.entries(li.items || {}).forEach(([id, it]) => {
        if (!crate[id]) crate[id] = Object.assign({ _shared: true }, it);
      }));
      nextSig = "";
      Object.entries(lists).sort((x, y) => x[1].name.localeCompare(y[1].name))
        .forEach(([lid, li]) => source.appendChild(new Option((li.shared ? "👥 " : "") + li.name, lid)));
      source.insertBefore(new Option("👍 My liked tracks", "__likes"), source.options[1] || null);
      battlePaint();
      const chosen = localStorage.getItem("set-list");
      if (chosen && lists[chosen]) source.value = chosen;
      renderLib();
    })
    .catch(() => { libBox.innerHTML = '<p class="none">Couldn\'t load your crate — try again in a moment.</p>'; });
})();

// Full screen: the decks and mixer fill the screen; the record bag (the track list) slides up from the
// bottom bar to pick the next tune, and slides away again once a track is loaded.
(function () {
  "use strict";
  const body = document.body, lib = document.querySelector(".dj-lib");
  const full = document.getElementById("dj-fullbtn"), exit = document.getElementById("dj-exitfull");
  const bag = document.getElementById("dj-bag"), tools = document.getElementById("dj-tools");
  if (!lib || !full) return;
  const slot = lib.querySelector(".dj-bag-slot"), toolsHome = tools.parentNode;
  const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement;
  const openBag = (on) => {
    body.classList.toggle("bag-open", on);
    bag.setAttribute("aria-expanded", on ? "true" : "false");
    bag.textContent = on ? "🎒 Record bag ▾" : "🎒 Record bag ▴";
    if (on) lib.scrollTop = 0;
  };
  const head = lib.querySelector(".dj-bag-head");
  const fit = () => {  // the closed bag shows just its bar, however many lines that wraps to
    if (body.classList.contains("dj-full")) document.documentElement.style.setProperty("--bag-peek", (head.offsetHeight + 4) + "px");
  };
  window.addEventListener("resize", fit);
  const enter = () => {
    body.classList.add("dj-full");
    slot.appendChild(tools);  // Outputs, Auto mix and Record stay to hand in the bottom bar
    openBag(false);
    fit();
    const de = document.documentElement, ask = de.requestFullscreen || de.webkitRequestFullscreen;
    if (ask) { try { const p = ask.call(de); if (p && p.catch) p.catch(() => {}); } catch (e) { /* not offered here */ } }
  };
  const leave = () => {
    body.classList.remove("dj-full", "bag-open");
    toolsHome.appendChild(tools);
    if (fsEl()) { const out = document.exitFullscreen || document.webkitExitFullscreen; try { const p = out.call(document); if (p && p.catch) p.catch(() => {}); } catch (e) { /* already out */ } }
  };
  full.addEventListener("click", enter);
  exit.addEventListener("click", leave);
  bag.addEventListener("click", () => openBag(!body.classList.contains("bag-open")));
  const fsChange = () => { if (!fsEl() && body.classList.contains("dj-full")) leave(); };  // left with the browser's own exit
  document.addEventListener("fullscreenchange", fsChange);
  document.addEventListener("webkitfullscreenchange", fsChange);
  // Loading a track (a deck button or a "mixes well" tile) puts the bag away.
  lib.addEventListener("click", (e) => {
    const b = e.target.closest(".dj-load, .dj-next-tile");  // not on a first "Replace?" tap
    if (body.classList.contains("dj-full") && b && !b.classList.contains("arm")) setTimeout(() => openBag(false), 150);
  });
  // The Session and Outputs pop-ups: close with ✕, a tap outside, or Esc.
  const pops = () => Array.from(document.querySelectorAll(".dj-out:not([hidden])"));
  const closePop = (box) => {
    box.hidden = true;
    const btn = document.querySelector('[aria-controls="' + box.id + '"]');
    if (btn) btn.setAttribute("aria-expanded", "false");
  };
  document.addEventListener("click", (e) => { const x = e.target.closest && e.target.closest(".pop-x"); if (x) closePop(x.closest(".dj-out")); });
  document.addEventListener("pointerdown", (e) => {
    pops().forEach((box) => {
      if (box.contains(e.target)) return;
      const btn = document.querySelector('[aria-controls="' + box.id + '"]');
      if (btn && btn.contains(e.target)) return;
      closePop(box);
    });
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") pops().forEach(closePop); });
  // On a phone: one part at a time. Tabs, or swipe left and right across the decks and mixer.
  const main = document.querySelector("main.dj"), parts = document.querySelector(".dj-parts");
  const ORDER = ["a", "mix", "b", "bag"];
  const narrow = () => window.matchMedia("(max-width: 600px)").matches;
  const show = (p) => {
    if (p === "bag" && body.classList.contains("dj-full")) { openBag(true); return; }
    main.dataset.part = p;
    parts.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.part === p)));
    try { sessionStorage.setItem("dj-part", p); } catch (e) { /* ignore */ }
    if (narrow()) window.scrollTo(0, 0);
  };
  if (parts) {
    show(sessionStorage.getItem("dj-part") || "a");
    parts.addEventListener("click", (e) => { const x = e.target.closest("button[data-part]"); if (x) show(x.dataset.part); });
    let sx = null, sy = 0;
    main.addEventListener("touchstart", (e) => {
      const t = e.target;
      sx = narrow() && !(t.closest && t.closest("input, select, canvas, .rk, .xf, .d-tempo, .dj-track, .d-pads, .dj-out, .siren-xy, .mic-talk")) ? e.touches[0].clientX : null;
      sy = e.touches[0].clientY;
    }, { passive: true });
    main.addEventListener("touchend", (e) => {
      if (sx === null) return;
      const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy; sx = null;
      if (Math.abs(dx) < 60 || Math.abs(dx) < 2 * Math.abs(dy)) return;
      const order = body.classList.contains("sess-guest") ? ORDER.concat("siren") : ORDER;
      const i = order.indexOf(main.dataset.part) + (dx < 0 ? 1 : -1);
      if (i >= 0 && i < order.length) show(order[i]);
    }, { passive: true });
    // Loading a track from the bag shows the deck it went on.
    lib.addEventListener("click", (e) => {
      const b = e.target.closest(".dj-load");
      if (narrow() && b && !b.classList.contains("arm")) setTimeout(() => show(b.textContent.trim().toLowerCase() === "b" ? "b" : "a"), 150);
    });
  }
  // Swipe the bag up to open it; down (from its top) to close it.
  let y0 = null;
  lib.addEventListener("touchstart", (e) => { y0 = e.touches[0].clientY; }, { passive: true });
  lib.addEventListener("touchend", (e) => {
    if (y0 === null || !body.classList.contains("dj-full")) return;
    const dy = e.changedTouches[0].clientY - y0; y0 = null;
    const open = body.classList.contains("bag-open");
    if (!open && dy < -30) openBag(true);
    else if (open && dy > 60 && lib.scrollTop <= 0) openBag(false);
  }, { passive: true });
})();
