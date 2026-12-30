// Filters and thumbs up/down. Votes go to your Cloudflare Worker, protected by a PIN
// you type once on each device (remembered in that browser).
(function () {
  // --- The door (version 22): without a PIN on this device, every page but the home page and the chat sends you to
  // the home page (welcome.html), which asks for one. Only a curtain: the files themselves are public on GitHub.
  if ((function gate() {
    try {
      if (/^(welcome|chat)(\.html)?$/.test(location.pathname.split("/").pop())) return false;
      if (localStorage.getItem("vote-pin")) return false;
      const css = document.querySelector('link[rel="stylesheet"]');
      const root = css ? css.href.replace(/assets\/[^/]*$/, "") : "";
      location.replace(root + "welcome.html?next=" + encodeURIComponent(location.href));
      return true;
    } catch (e) { return false; }
  })()) return;

  // --- Music that keeps playing between pages --------------------------------------
  // Opened directly, a page turns itself into a thin frame that holds the music (the audio,
  // the EQ and what's playing), and the site's pages load inside it. Moving between pages then
  // only changes the inner page, so the music carries on; each page picks the player back up.
  const shell = (function () {
    try { if (window.parent !== window && window.parent.__siteShell) return window.parent.__siteShell; } catch (e) { /* not ours */ }
    return null;
  })();
  if (!shell && window.top === window && !/[?&]noshell\b/.test(location.search) && !document.querySelector("main.dj")) {
    makeShell();
    return;
  }
  function makeShell() {
    const audio = new Audio();
    audio.preload = "auto";
    let ctx = null;
    const getCtx = () => ctx || (ctx = new (window.AudioContext || window.webkitAudioContext)());
    const me = document.querySelector('script[src*="assets/app.js"]');
    const assetUrl = (name) => (me ? me.src.replace(/app\.js/, name) : "assets/" + name);
    const silence = makeSilence();
    window.__siteShell = { audio: mixFacade(audio, silence), realAudio: audio, state: null, silence, getCtx, assetUrl,
      startEq: eqStarter(window, audio, getCtx), loadMix };
    const frame = document.createElement("iframe");
    frame.src = location.href;
    frame.title = document.title;
    frame.setAttribute("allow", "autoplay; encrypted-media; fullscreen");
    frame.style.cssText = "position:fixed;top:0;left:0;width:100%;height:100%;border:0;display:block";
    document.body.innerHTML = "";
    document.body.style.cssText = "margin:0;padding:0;overflow:hidden";
    document.body.appendChild(frame);
    frame.addEventListener("load", () => {
      try { // keep the address bar and tab title on the page you're looking at
        const w = frame.contentWindow;
        if (w.location.href !== location.href) history.replaceState(null, "", w.location.href);
        document.title = w.document.title;
      } catch (e) { /* another site */ }
    });
  }
  // Auto-mix (the radio, version 20): automix.js and beats.js, loaded into this frame the first time they're needed.
  function loadMix() {   // (kept on the shell: the frame's copy of this script stops early, before any let below runs)
    const sh = window.__siteShell;
    if (!sh.mixLoading) sh.mixLoading = Promise.all(["beats.js", "automix.js"].map((name) => new Promise((ok, fail) => {
      const el = document.createElement("script");
      el.src = sh.assetUrl(name); el.onload = ok; el.onerror = fail;
      document.head.appendChild(el);
    }))).then(() => { if (!sh.mix) throw new Error("no mixer"); return sh.mix; });
    return sh.mixLoading;
  }
  // What the pages see as "the audio": the site's <audio>, or the auto-mixer while the radio is mixing. It passes on
  // the events of whichever is playing, so the player bar works the same for both. setMix(true) before a radio track.
  function mixFacade(real, silence) {
    const L = {};
    let mixing = false, active = real, engine = null, want = "";
    const types = ["play", "pause", "playing", "timeupdate", "durationchange", "loadedmetadata", "ended", "error"];
    const fire = (type, from) => {
      if (from !== active) return;
      (L[type] || []).slice().forEach((x) => {
        if (x.once) L[type] = L[type].filter((y) => y !== x);
        try { x.fn.call(f, { type }); } catch (e) { /* a page that's gone */ }
      });
    };
    types.forEach((t) => real.addEventListener(t, () => fire(t, real)));
    const useReal = (src) => {
      if (engine && active === engine) engine.stop();
      active = real;
      if (src !== undefined) real.src = src;
    };
    const f = {
      addEventListener(type, fn, opts) { (L[type] = L[type] || []).push({ fn, once: Boolean(opts && opts.once) }); },
      removeEventListener(type, fn) { L[type] = (L[type] || []).filter((x) => x.fn !== fn); },
      setMix(on) { mixing = Boolean(on); if (!mixing && active !== real) useReal(); },
      get mixing() { return active !== real; },
      get src() { return active.src; },
      set src(v) {
        if (!mixing || v === silence) { useReal(v); return; }
        want = v;
        if (!real.paused) real.pause();
        loadMix().then((e) => {
          if (!engine) {
            engine = e;
            types.concat(["mixswap"]).forEach((t) => e.on(t, () => fire(t, e)));
            e.on("loadfail", () => { if (active === e) { useReal(want); real.play().catch(() => {}); } }); // play it the usual way
          }
          if (want !== v || !mixing) return;
          active = e;
          real.removeAttribute("src"); real.load();
          e.load(v);
        }).catch(() => { if (want === v) { useReal(v); real.play().catch(() => {}); } });
      },
      play() { return active.play(); },
      pause() { return active.pause(); },
      get paused() { return active.paused; },
      get ended() { return active.ended; },
      get error() { return active.error; },
      get duration() { return active.duration; },
      get currentTime() { return active.currentTime; },
      set currentTime(v) { active.currentTime = v; },
      get preload() { return real.preload; }, set preload(v) { real.preload = v; },
      get crossOrigin() { return real.crossOrigin; }, set crossOrigin(v) { real.crossOrigin = v; },
    };
    return f;
  }
  // A tenth of a second of silence. Playing it during the tap unlocks the audio element on
  // iPads, so the real track (which arrives a moment later) can start by itself.
  function makeSilence() {
    const n = 800, b = new Uint8Array(44 + n), v = new DataView(b.buffer);
    const text = (at, t) => { for (let i = 0; i < 4; i++) b[at + i] = t.charCodeAt(i); };
    text(0, "RIFF"); v.setUint32(4, 36 + n, true); text(8, "WAVE"); text(12, "fmt ");
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true);
    v.setUint16(34, 8, true); text(36, "data"); v.setUint32(40, n, true); b.fill(128, 44);
    return URL.createObjectURL(new Blob([b], { type: "audio/wav" }));
  }
  // The Sound EQ for the player (Settings), made in the window that owns the audio.
  function eqStarter(win, audio, getCtx) {
    let chain = null;
    return function () {
      if (chain) return chain;
      try {
        const ctx = getCtx ? getCtx() : new (win.AudioContext || win.webkitAudioContext)();
        chain = win.SoundEQ.chain(ctx);
        ctx.createMediaElementSource(audio).connect(chain.input);
        chain.output.connect(ctx.destination);
        chain.ctx = ctx;
        win.addEventListener("storage", (e) => { if (e.key === "sound-eq") chain.update(win.SoundEQ.load()); });
      } catch (e) { chain = null; }
      return chain;
    };
  }
  // Links to other sites open on their own, not inside the frame.
  if (shell) document.addEventListener("click", (e) => {
    const a = e.target.closest && e.target.closest("a[href]");
    if (a && a.origin !== location.origin && !a.target) a.target = "_top";
  }, true);

  const worker = (document.body.dataset.worker || "").replace(/\/$/, "");
  const status = document.getElementById("vote-status");
  // Recently played (kept on this device): copies of the cards of the records you've played.
  const PLAYED = "played";
  const playedList = () => { try { return JSON.parse(localStorage.getItem(PLAYED) || "[]"); } catch (e) { return []; } };
  function rememberPlayed(card) {
    if (!card || card.dataset.mini || !card.dataset.key) return;
    try {
      const copy = card.cloneNode(true);
      copy.classList.remove("playing");
      copy.removeAttribute("hidden");
      ["elsewhere", "track", "retried", "noStream", "single", "radio"].forEach((k) => delete copy.dataset[k]);
      copy.querySelectorAll("a[href]").forEach((a) => a.setAttribute("href", a.href)); // links work from any page
      const list = playedList().filter((p) => p.key !== card.dataset.key);
      list.unshift({ key: card.dataset.key, at: Date.now(), html: copy.outerHTML });
      localStorage.setItem(PLAYED, JSON.stringify(list.slice(0, 150)));
    } catch (e) { /* storage full or private browsing */ }
  }
  const recentBox = document.getElementById("recent");
  if (recentBox) {
    const list = playedList();
    const day = (t) => {
      const d = new Date(t), today = new Date(); today.setHours(0, 0, 0, 0);
      const days = Math.round((today - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 864e5);
      return days <= 0 ? "Today" : days === 1 ? "Yesterday" : days < 7 ? d.toLocaleDateString("en-GB", { weekday: "long" })
        : d.toLocaleDateString("en-GB", { day: "numeric", month: "long" });
    };
    let lastDay = null, grid = null;
    list.forEach((p) => {
      const when = day(p.at);
      if (when !== lastDay) {
        lastDay = when;
        const h = document.createElement("h2");
        h.className = "recent-day";
        h.textContent = when;
        recentBox.appendChild(h);
        grid = document.createElement("div");
        grid.className = "grid";
        recentBox.appendChild(grid);
      }
      grid.insertAdjacentHTML("beforeend", p.html);
    });
    const none = document.getElementById("recent-none");
    if (none) none.hidden = list.length > 0;
    const clear = document.getElementById("recent-clear");
    if (clear) {
      clear.hidden = !list.length;
      clear.addEventListener("click", () => {
        if (!confirm("Clear the list of records you've played on this device?")) return;
        localStorage.removeItem(PLAYED);
        location.reload();
      });
    }
  }
  // The groups on a week's page in the order chosen in Settings; groups switched off are taken
  // out before anything else looks at the page (so they don't play, count or show).
  let groupsHidden = false;
  (() => {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem("groups") || "null"); } catch (e) { saved = null; }
    const groups = Array.from(document.querySelectorAll("main details.cat"));
    if (!saved || !groups.length) return;
    const id = (g) => g.id.replace(/^c-/, "");
    const order = saved.order || [];
    const rank = (g) => (order.indexOf(id(g)) + 1) || 99;
    const parent = groups[0].parentNode;
    groups.slice().sort((a, b) => rank(a) - rank(b) || groups.indexOf(a) - groups.indexOf(b)).forEach((g) => parent.appendChild(g));
    const jump = document.querySelector("nav.jump");
    if (jump) {
      const chips = Array.from(jump.querySelectorAll(".chip"));
      const crank = (c) => (order.indexOf((c.dataset.target || "").replace(/^c-/, "")) + 1) || 99;
      chips.slice().sort((a, b) => crank(a) - crank(b) || chips.indexOf(a) - chips.indexOf(b)).forEach((c) => jump.appendChild(c));
    }
    groups.forEach((g) => {
      if ((saved.hidden || []).includes(id(g))) {
        g.remove();
        groupsHidden = true;
        const chip = document.querySelector('.chip[data-target="' + g.id + '"]');
        if (chip) chip.remove();
      }
    });
  })();
  const cards = Array.from(document.querySelectorAll(".card"));
  const votes = {};

  function store(get, value) {
    try {
      if (get) return localStorage.getItem("vote-pin");
      localStorage.setItem("vote-pin", value);
    } catch (e) { return null; }
  }
  let pin = store(true);
  let votedOn = () => {}; // set in the player section: a vote on the playing release moves on
  let onPin = () => {};
  const setItems = {};            // the set crate: id -> {title, artist, release, url, n, note, bought}
  let registerCards = () => {};   // set in the player section
  let paintSetButton = () => {};
  let renderSet = null;           // set on the Set crate page
  // Shared sets carry their tracks' details: a friend's track that isn't in your crate is kept with the
  // crate's tracks (so it shows and plays in the set) but marked _shared, and left out of "All saved tracks".
  function mergeShared() {
    Object.values(setLists).forEach((l) => {
      if (!l || !l.items) return;
      Object.entries(l.items).forEach(([id, it]) => { if (!setItems[id]) setItems[id] = Object.assign({ _shared: true }, it); });
    });
  }
  const inCrate = (id) => Boolean(setItems[id] && !setItems[id]._shared);
  const crateIds = () => Object.keys(setItems).filter(inCrate);
  const setLists = {};            // named sets: id -> {name, tracks: [ids in play order]}
  const currentList = () => { const id = localStorage.getItem("set-list") || ""; return setLists[id] ? id : ""; };
  let playIn = () => {};          // play every card in a container, in order (set in the player section)
  let playAt = () => {};          // play a card from track n (set in the player section) // set further down: loads your votes once the PIN is known

  // This page's file name, e.g. "liked.html". Cloudflare serves pages without the ".html" (/liked), GitHub
  // with it: both give the same name here.
  function pageName() {
    const last = decodeURIComponent(location.pathname.split("/").pop() || "") || "index.html";
    return /\./.test(last) ? last : last + ".html";
  }

  // Mark the page you're on in the site bar (a weekly page or label page counts as its parent).
  (function markPage() {
    const path = location.pathname;
    let page = pageName();
    if (/\/(digests|labels)\//.test(path)) page = /\/digests\//.test(path) ? "archive.html" : "labels.html";
    if (page === "self-released.html") page = "index.html";
    document.querySelectorAll(".site-nav a[data-page]").forEach((a) => {
      if (a.dataset.page === page) a.setAttribute("aria-current", "page");
    });
  })();

  function say(text) { if (status) status.textContent = text; }

  function paint(card) {
    const v = votes[card.dataset.key] || 0;
    card.querySelectorAll(".vote button").forEach((b) => {
      b.setAttribute("aria-pressed", String(Number(b.dataset.vote) === v));
    });
  }

  async function call(path, options) {
    const res = await fetch(worker + path, Object.assign({
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + pin }
    }, options));
    if (res.status === 401) throw new Error("pin");
    if (!res.ok) throw new Error("http " + res.status);
    return res.json();
  }

  // One part of a signed-in person's own pages (week, backlog, taste, radio), unzipped; null if not made yet.
  async function personal(part) {
    const d = await call("/personal?part=" + part);
    if (!d || !d.zip) return null;
    const bytes = Uint8Array.from(atob(d.zip), (c) => c.charCodeAt(0));
    const text = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
    return JSON.parse(text);
  }

  // Who this device is, checked again once a day (a name or admin change since signing in shows up).
  try {
    const today = new Date().toISOString().slice(0, 10);
    if (pin && worker && localStorage.getItem("who-checked") !== today) {
      localStorage.setItem("who-checked", today);
      call("/check").then((who) => {
        localStorage.setItem("vote-user", (who && who.user) || "owner");
        localStorage.setItem("vote-admin", who && who.admin ? "1" : "");
      }).catch(() => {});
    }
  } catch (e) { /* private mode */ }

  // Checks a PIN with the vote server. iPads capitalise the first letter in a PIN box, so a PIN that isn't
  // accepted as typed is tried with that capital undone, then all in small letters. Returns {pin, user}.
  async function checkPin(entered) {
    const tries = [...new Set([entered, entered.charAt(0).toLowerCase() + entered.slice(1), entered.toLowerCase()])];
    for (const p of tries) {
      pin = p;
      try { const who = await call("/check"); return { pin: p, user: (who && who.user) || "owner", admin: Boolean(who && who.admin) }; }
      catch (e) { if (e.message !== "pin") { pin = null; throw e; } }
    }
    pin = null;
    throw new Error("pin");
  }
  const pinTrouble = (e) => (e.message === "pin" ? "That PIN wasn't accepted."
    : e.message === "http 429" ? "Too many wrong PINs from this connection: wait 15 minutes, then try again."
      : "Couldn't reach the vote server.");

  // The home page: enter your PIN, then on to the page you were going to (or the shop).
  const homeForm = document.getElementById("home-pin");
  if (homeForm) {
    const note = document.getElementById("home-note"), field = homeForm.querySelector("input");
    const onward = () => {
      let next = new URLSearchParams(location.search).get("next") || "";
      try { if (!next || new URL(next, location.href).origin !== location.origin) next = "index.html"; } catch (e) { next = "index.html"; }
      location.replace(next);
    };
    if (pin) { homeForm.hidden = true; document.getElementById("home-in").hidden = false; }
    homeForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const entered = field.value.trim();
      if (!entered) return;
      note.textContent = "Checking…";
      try {
        const ok = await checkPin(entered);
        store(false, ok.pin);
        try { localStorage.setItem("vote-user", ok.user); localStorage.setItem("vote-admin", ok.admin ? "1" : ""); } catch (err) { /* private mode */ }
        note.textContent = "In you come.";
        onward();
      } catch (err) {
        note.textContent = err.message === "pin" ? "That PIN wasn't right. Try again, or ask whoever told you about the shop." : pinTrouble(err);
      }
    });
    const chatLink = document.getElementById("home-chat");
    if (chatLink && worker) fetch(worker + "/chat-check").then((r) => r.json()).then((c) => { chatLink.hidden = !c.open; }).catch(() => {});
  }

  async function askPin() {
    const entered = window.prompt("Enter your PIN (you only need to do this once on this device):");
    if (!entered) return false;
    try {
      const who = await checkPin(entered.trim());
      store(false, who.pin);
      try { localStorage.setItem("vote-user", who.user); localStorage.setItem("vote-admin", who.admin ? "1" : ""); localStorage.removeItem("styles-done"); } catch (e) { /* private mode */ }
      say("PIN saved on this device.");
      onPin(); // fetch your votes now, so ones you've already voted on drop out
      return true;
    } catch (e) {
      pin = null;
      alert(pinTrouble(e));
      return false;
    }
  }

  // Welcome, for someone new (not the site owner): a few lines on how the site works and style ticks, which
  // start their taste off until their own likes take over. Shown until done or skipped; redone from Settings.
  const STYLES = [["house & disco", "House & disco"], ["techno & electro", "Techno & electro"], ["drum & bass", "Drum & bass"],
    ["garage & bass", "Garage, dubstep & bass"], ["breaks", "Breaks"], ["trance & hardcore", "Trance & hardcore"],
    ["ambient & downtempo", "Ambient & downtempo"], ["electronic", "Other electronic"], ["reggae", "Reggae & dub"],
    ["hip-hop/rap", "Hip-hop & rap"], ["r&b/soul", "Soul & R&B"], ["funk", "Funk"], ["jazz", "Jazz"], ["world", "World"],
    ["rock", "Rock"], ["alternative", "Alternative & indie"], ["punk", "Punk"], ["metal", "Metal"], ["pop", "Pop"],
    ["folk", "Folk"], ["experimental", "Experimental"], ["classical", "Classical"], ["soundtrack", "Soundtracks"]];
  function welcome(who, ticked, again) {
    if (document.querySelector(".welcome")) return;
    const box = document.createElement("div");
    box.className = "welcome";
    box.setAttribute("role", "dialog"); box.setAttribute("aria-modal", "true"); box.setAttribute("aria-labelledby", "welcome-h");
    box.innerHTML = `<div class="welcome-card">
      <h2 id="welcome-h">${again ? "Styles you like" : "Welcome, " + String(who).replace(/[&<>"]/g, "")}</h2>
      ${again ? "" : `<p>A record shop of about 1000 records, old and new, restocked every week. Tap 👍 or 👎 on what you hear and it
      learns your taste: the shelves put what suits you at the front and get better with every vote. Your 👍 go in
      <strong>Liked</strong>, and <strong>My Selector</strong> plays them non-stop.</p>`}
      <p>To get you started, tick the styles you like (as many as you want). Your own likes take over after a dozen or so.</p>
      <div class="welcome-styles">${STYLES.map(([v, t]) => `<button type="button" class="chip" data-style="${v}" aria-pressed="${ticked.includes(v)}">${t}</button>`).join("")}</div>
      <p class="sub">Your pages pick them up at the next hourly update.</p>
      <div class="welcome-go"><button type="button" class="btn" data-go="skip">${again ? "Cancel" : "Skip"}</button>
      <button type="button" class="btn play" data-go="save">Done</button></div></div>`;
    document.body.appendChild(box);
    box.querySelectorAll("[data-style]").forEach((b) => b.addEventListener("click", () =>
      b.setAttribute("aria-pressed", String(b.getAttribute("aria-pressed") !== "true"))));
    const close = () => { box.remove(); try { localStorage.setItem("styles-done", "1"); } catch (e) { /* private mode */ } };
    box.querySelector('[data-go="skip"]').addEventListener("click", () => {
      if (again) { box.remove(); return; }
      call("/styles", { method: "POST", body: JSON.stringify({ styles: [] }) }).catch(() => {}).finally(close);
    });
    box.querySelector('[data-go="save"]').addEventListener("click", () => {
      const styles = Array.from(box.querySelectorAll('[data-style][aria-pressed="true"]')).map((b) => b.dataset.style);
      call("/styles", { method: "POST", body: JSON.stringify({ styles }) }).then(close)
        .catch(() => alert("Couldn't reach the vote server: try again in a moment."));
    });
  }
  (function () {
    let who = null, done = false;
    try { who = localStorage.getItem("vote-pin") && localStorage.getItem("vote-user"); done = localStorage.getItem("styles-done"); } catch (e) { /* private mode */ }
    if (!who || who === "owner" || !worker) return;
    const gen = document.querySelector("#settings .gen-row");
    if (gen) {   // Settings: change them later
      const row = document.createElement("div");
      row.className = "gen-row";
      row.innerHTML = '<span>Styles you like</span><span class="sub">the start for your taste</span><button type="button" class="btn">Change…</button>';
      row.querySelector("button").addEventListener("click", () =>
        call("/styles").then((d) => welcome(who, (d && d.styles) || [], true)).catch(() => welcome(who, [], true)));
      gen.parentNode.insertBefore(row, gen.nextSibling);
    }
    if (done) return;
    call("/styles").then((d) => {
      if (d && d.at) { try { localStorage.setItem("styles-done", "1"); } catch (e) { /* private mode */ } return; }
      welcome(who, [], false);
    }).catch(() => { /* try again on the next page */ });
  })();

  // On the Liked page a 👎 (or clearing the 👍) fades the record out, with a few seconds to undo it.
  const likedPage = document.querySelector("main.liked");
  const leaving = {}; // key -> timer
  let toast = null;
  function recount() {
    document.querySelectorAll(".genre, .cat").forEach((section) => {
      const n = section.querySelectorAll(".card:not([hidden])").length;
      section.hidden = n === 0;
      const count = section.querySelector(".count");
      if (count) count.textContent = n;
      const chip = section.id && document.querySelector('.chip[data-target="' + section.id + '"]');
      if (chip) { chip.hidden = n === 0; const cn = chip.querySelector(".n"); if (cn) cn.textContent = n; }
    });
  }
  function leaveLiked(key, now) {
    const copies = cards.filter((c) => c.dataset.key === key);
    clearTimeout(leaving[key]);
    if (now === 1) { copies.forEach((c) => c.classList.remove("leaving")); delete leaving[key]; if (toast) toast.hidden = true; return; }
    copies.forEach((c) => c.classList.add("leaving"));
    const title = (copies[0] && copies[0].querySelector("h3") || {}).textContent || "That record";
    if (!toast) {
      toast = document.createElement("div");
      toast.className = "toast";
      toast.setAttribute("role", "status");
      document.body.appendChild(toast);
    }
    toast.innerHTML = "";
    toast.appendChild(document.createTextNode(title.trim() + " is leaving Liked "));
    const undo = document.createElement("button");
    undo.type = "button"; undo.className = "btn"; undo.textContent = "↶ Undo";
    undo.addEventListener("click", () => { if (copies[0]) vote(copies[0], 1); });
    toast.appendChild(undo);
    toast.hidden = false;
    leaving[key] = setTimeout(() => {
      copies.forEach((c) => { c.hidden = true; c.classList.remove("leaving"); });
      delete leaving[key];
      toast.hidden = true;
      recount();
    }, 6000);
  }

  async function vote(card, value) {
    if (!worker) { say("Voting isn't set up yet."); return; }
    if (!pin && !(await askPin())) return;
    const key = card.dataset.key;
    const next = votes[key] === value ? 0 : value; // tapping the same thumb again clears it
    const buttons = card.querySelectorAll(".vote button");
    buttons.forEach((b) => (b.disabled = true));
    try {
      const body = { key: key, vote: next };
      if (card.dataset.found) body.url = card.dataset.found;  // found on Bandcamp: the hourly update adds it to the records (under You found)
      await call("/vote", { method: "POST", body: JSON.stringify(body) });
      if (next) votes[key] = next; else delete votes[key];
      paint(card); // and every other copy of this release (the record page, the player bar)
      cards.forEach((c) => { if (c !== card && c.dataset.key === key) paint(c); });
      paintBar();
      say("Saved");
      applyFilters();
      if (likedPage) leaveLiked(key, next);
      return next;
    } catch (e) {
      if (e.message === "pin") { pin = null; say("PIN needed again — tap a thumb to enter it."); }
      else say("Couldn't save that vote — try again.");
    } finally {
      buttons.forEach((b) => (b.disabled = false));
    }
  }

  cards.forEach((card) => {
    card.querySelectorAll(".vote button").forEach((b) => {
      b.addEventListener("click", () => vote(card, Number(b.dataset.vote)).then((v) => votedOn(card, v)));
    });
  });

  // Genre buttons open their (folded) section and scroll to it.
  document.querySelectorAll(".jump .chip").forEach((chip) => {
    chip.addEventListener("click", (e) => {
      const section = document.getElementById(chip.dataset.target);
      if (!section) return;
      e.preventDefault();
      section.open = true;
      section.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  });

  // A link to a group or genre (page.html#c-self): open it and everything around it.
  if (location.hash.length > 1) {
    const target = document.getElementById(decodeURIComponent(location.hash.slice(1)));
    if (target && target.tagName === "DETAILS") {
      for (let d = target; d; d = d.parentElement.closest("details")) d.open = true;
      requestAnimationFrame(() => target.scrollIntoView({ block: "start" }));
    }
  }

  const city = document.getElementById("f-city");
  const show = document.getElementById("f-show");
  const empty = document.querySelector(".empty");
  // Settings > "Records only on Spotify: hide them": only records that play in the site's own player.
  const bcOnly = (() => { try { return localStorage.getItem("bc-only") === "on"; } catch (e) { return false; } })();
  const spotifyOnly = (c) => { const b = c.querySelector("button.play"); return !!b && /^sp:/.test(b.dataset.player || ""); };
  function applyFilters() {
    if (!city && !show && !bcOnly && !groupsHidden) return;
    let visible = 0;
    cards.forEach((c) => {
      const ok = !(bcOnly && spotifyOnly(c)) && (!city || !city.value || c.dataset.city === city.value) &&
        (!show || !show.value || (show.value === "unvoted" ? !votes[c.dataset.key]
          : show.value === "liked" ? votes[c.dataset.key] === 1 : c.dataset.pick === show.value));
      c.hidden = !ok;
      if (ok) visible++;
    });
    // Update each section's count and hide sections (and their buttons) left empty.
    document.querySelectorAll(".genre, .cat").forEach((section) => { // a group (.cat) holds genres
      const n = section.querySelectorAll(".card:not([hidden])").length;
      section.hidden = n === 0;
      const count = section.querySelector(".count"); // its own count: the first in it (label pages have none)
      if (count) count.textContent = n;
      const chip = section.id && document.querySelector('.chip[data-target="' + section.id + '"]');
      if (chip) { chip.hidden = n === 0; const cn = chip.querySelector(".n"); if (cn) cn.textContent = n; }
    });
    if (empty) empty.hidden = visible > 0;
  }
  [city, show].forEach((el) => el && el.addEventListener("change", applyFilters));
  // Remember the "Show" choice on this device (defaults to "Not voted yet").
  if (show) {
    try {
      const remembered = localStorage.getItem("show-filter");
      if (remembered !== null) show.value = remembered;
    } catch (e) { /* private browsing: use the default */ }
    show.addEventListener("change", () => {
      try { localStorage.setItem("show-filter", show.value); } catch (e) { /* ignore */ }
    });
  }
  applyFilters();
  // The counts in the page intro leave out the records only on Spotify when Settings hide them.
  if (bcOnly || groupsHidden) {
    const shown = cards.filter((c) => !(bcOnly && spotifyOnly(c)));
    document.querySelectorAll(".n-live").forEach((n) => { n.textContent = shown.length; });
    const line = document.querySelector(".count-line");
    if (line) {
      const n = {};
      shown.forEach((c) => { n[c.dataset.kind] = (n[c.dataset.kind] || 0) + 1; });
      const parts = [["new", "new releases"], ["crate", "reissues & label digs"], ["radio", "played on the radio"],
        ["shop", "new in the shops"], ["artists", "from artists you liked"], ["because", "because you liked"],
        ["daily", "from Bandcamp Daily"], ["found", "you found"], ["self", "self-released"]]
        .filter(([k]) => n[k]).map(([k, w]) => n[k] + " " + w);
      line.textContent = shown.length + " records" + (parts.length > 1 && !line.dataset.plain ? ": " + parts.join(" · ") : "") + (line.dataset.after || "");
    }
  }

  // Cards, a compact list (one line per release) or just covers, remembered on this device.
  const viewButtons = Array.from(document.querySelectorAll(".view button"));
  function setView(view) {
    document.body.classList.toggle("list", view === "list");
    document.body.classList.toggle("covers", view === "covers");
    viewButtons.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === view)));
  }
  // Covers view: tap a cover to play it (its name shows in the player bar).
  document.addEventListener("click", (e) => {
    if (!document.body.classList.contains("covers")) return;
    const art = e.target.closest && e.target.closest(".card .art");
    const play = art && art.closest(".card").querySelector("button.play");
    if (play) { e.preventDefault(); play.click(); }
  });
  viewButtons.forEach((b) => b.addEventListener("click", () => {
    setView(b.dataset.view);
    try { localStorage.setItem("view", b.dataset.view); } catch (e) { /* ignore */ }
  }));
  try { const v = localStorage.getItem("view"); if (viewButtons.length && (v === "list" || v === "covers")) setView(v); } catch (e) { /* default: cards */ }

  // --- Player bar ------------------------------------------------------
  // ▶ on a card opens a bar fixed to the bottom of the page, with previous/next release
  // and voting. Bandcamp releases play in the site's own player: one tap starts the sound,
  // the position bar can be dragged, ⏮ ⏭ skip tracks, and the last track runs on into the
  // next release. The audio links come from the vote server (/tracks), because Bandcamp's
  // expire after about a day. If that fails, and for Spotify, the service's own player is
  // loaded instead; iPads need one tap on its play button, as pages can't start it.
  const bar = document.getElementById("player");
  const box = document.getElementById("pl-audio");
  const seek = document.getElementById("au-seek");
  const audio = shell ? shell.audio : new Audio();
  // Events on the shared audio are taken off again when this page goes.
  const listen = (type, fn, opts) => {
    audio.addEventListener(type, fn, opts);
    if (shell) window.addEventListener("pagehide", () => audio.removeEventListener(type, fn, opts));
  };
  const nav = shell ? window.parent.navigator : navigator;
  const Metadata = shell ? window.parent.MediaMetadata : window.MediaMetadata;
  // Sound EQ (Settings): when on, the player's audio goes through the vote server's /audio
  // pass-through (so Web Audio may process it) and the EQ, set up on the first tap.
  const eqWanted = Boolean(window.SoundEQ && window.SoundEQ.load().on && worker);
  let eqChain = null;
  if (eqWanted) audio.crossOrigin = "anonymous";
  const eqStart = shell ? shell.startEq : eqStarter(window, audio);
  function startEq() {
    if (eqWanted && !eqChain) eqChain = eqStart();
  }
  const streamUrl = (u) => (eqWanted ? worker + "/audio?u=" + encodeURIComponent(u) : u);
  audio.preload = "auto";
  let current = null;
  let tracks = [];
  let trackNo = 0;
  let loading = 0;   // counts loads, so a slow answer for an old release is ignored
  let dragging = false;
  try { // back-catalogue tiles already found silent on this device
    const silent = JSON.parse(localStorage.getItem("silent-items") || "[]");
    document.querySelectorAll(".cat-item").forEach((c) => { if (silent.includes(c.dataset.key)) markSilent(c); });
  } catch (e) { /* ignore */ }
  const playable = cards.filter((c) => c.querySelector("button.play"));

  // A tenth of a second of silence. Playing it during the tap unlocks this audio element
  // on iPads, so the real track (which arrives a moment later) can start by itself.
  const silence = shell ? shell.silence : makeSilence();

  function dark() {
    return true; // the site is always dark
  }

  function embedFor(ref) {
    const [source, kind, id] = ref.split(":");
    if (source === "bc") {
      const colours = dark() ? "bgcol=1e1d1b/linkcol=fb923c" : "bgcol=ffffff/linkcol=c2410c";
      return { src: "https://bandcamp.com/EmbeddedPlayer/" + kind + "=" + id + "/size=large/" + colours +
        "/artwork=small/tracklist=false/transparent=true/", height: 120 };
    }
    return { src: "https://open.spotify.com/embed/" + kind + "/" + id + "?theme=" + (dark() ? "0" : "1"), height: 152 };
  }

  function clock(t) {
    t = Math.max(0, Math.floor(t || 0));
    return Math.floor(t / 60) + ":" + String(t % 60).padStart(2, "0");
  }

  function paintBar() {
    if (!current) return;
    const v = votes[current.dataset.key] || 0;
    document.getElementById("pl-up").setAttribute("aria-pressed", String(v === 1));
    document.getElementById("pl-down").setAttribute("aria-pressed", String(v === -1));
  }

  function paintToggle() {
    const button = document.getElementById("au-toggle");
    button.textContent = audio.paused ? "▶" : "⏸";
    button.setAttribute("aria-label", audio.paused ? "Play" : "Pause");
    if ("mediaSession" in nav) nav.mediaSession.playbackState = audio.paused ? "paused" : "playing";
  }

  function paintTime() {
    const length = isFinite(audio.duration) ? audio.duration : (tracks[trackNo] || {}).duration || 0;
    seek.max = String(length);
    document.getElementById("au-len").textContent = clock(length);
    if (!dragging) {
      seek.value = String(audio.currentTime || 0);
      document.getElementById("au-at").textContent = clock(audio.currentTime);
    }
    seek.style.setProperty("--done", (length ? (Number(seek.value) / length) * 100 : 0) + "%");
  }

  function showFrame(ref, why) {
    audio.pause();
    if (shell) shell.state = null; // the services' own players don't carry over to other pages
    box.hidden = true;
    tracks = [];
    paintSet();
    const embed = embedFor(ref);
    const frame = document.createElement("iframe");
    frame.src = embed.src;
    frame.style.height = embed.height + "px";
    frame.title = "Player";
    frame.allow = "autoplay; encrypted-media";
    frame.setAttribute("loading", "eager");
    const holder = document.getElementById("pl-frame");
    holder.innerHTML = "";
    if (why) { // say why the site's own player wasn't used, so a problem is easy to report
      const note = document.createElement("p");
      note.className = "au-note";
      note.textContent = "Using Bandcamp's player: " + why;
      holder.appendChild(note);
    }
    holder.appendChild(frame);
  }

  // Auto-mix: off unless switched on (version 22: each mixed track comes through the vote server, so it's
  // opt-in for members); the site owner's devices start with it on.
  const automixOn = () => {
    try { const v = localStorage.getItem("automix"); return v ? v !== "off" : (localStorage.getItem("vote-user") || "owner") === "owner" || localStorage.getItem("vote-admin") === "1"; } catch (e) { return false; }
  };
  const mixable = () => Boolean(shell && audio.setMix && worker && current && current.dataset.radio && radioState() && automixOn()
    && !(shell.mix && shell.mix.busy && shell.mix.busy()));
  function loadTrack(n) {
    trackNo = n;
    const t = tracks[n];
    if (shell && audio.setMix) audio.setMix(mixable());
    audio.src = streamUrl(t.url);
    setTimeout(paintSet, 0);
    audio.play().catch(() => paintToggle());
    paintTime();
    nowPlayingMeta();
  }
  function nowPlayingMeta() {
    const t = tracks[trackNo], artist = paintTrackName();
    if (shell && current) shell.state = { ref: currentRef, key: current.dataset.key, card: current.outerHTML, tracks, trackNo };
    if ("mediaSession" in nav && Metadata) {
      const img = current && current.querySelector("img");
      nav.mediaSession.metadata = new Metadata({
        title: t.title, artist: t.artist || artist,
        album: current ? current.querySelector("h3").textContent : "",
        artwork: img ? [{ src: img.src }] : [],
      });
    }
  }

  function paintTrackName() {
    const t = tracks[trackNo], artist = document.getElementById("pl-artist").textContent;
    document.getElementById("au-name").textContent = (tracks.length > 1 ? (trackNo + 1) + "/" + tracks.length + " · " : "") +
      t.title + (t.artist && t.artist !== artist ? " — " + t.artist : "") + (tracks.length > 1 ? "  ▾" : "");
    document.getElementById("au-prev").disabled = false;
    document.getElementById("au-next").disabled = false;
    return artist;
  }

  // A new page in the frame: show what's playing, highlighting its record if it's on this
  // page (otherwise the player keeps a copy of its card, and plays on through this page).
  function restorePlaying(s) {
    currentRef = s.ref; tracks = s.tracks; trackNo = s.trackNo;
    // The radio's own card always (it knows what comes next); otherwise this page's copy of the record if it has one.
    let card = /data-radio="1"/.test(s.card || "") ? null
      : playable.find((c) => c.dataset.key === s.key && c.querySelector("button.play").dataset.player === s.ref);
    if (!card) {
      const holder = document.createElement("div");
      holder.innerHTML = s.card;
      card = holder.firstElementChild;
      card.dataset.elsewhere = "1";
    }
    current = card;
    card.classList.add("playing");
    document.getElementById("pl-title").textContent = card.querySelector("h3").textContent;
    document.getElementById("pl-artist").textContent = card.querySelector(".artist").textContent;
    const canVote = Boolean(card.querySelector(".vote"));
    document.getElementById("pl-up").hidden = !canVote;
    document.getElementById("pl-down").hidden = !canVote;
    bar.hidden = false;
    document.body.classList.add("player-open");
    document.getElementById("pl-frame").innerHTML = "";
    box.hidden = false;
    if (eqWanted) startEq();
    paintTrackName(); paintBar(); paintToggle(); paintTime(); paintSet();
  }

  function nextTrack() {
    if (current && current.dataset.radio) { step(1, true); return; }
    if (trackNo + 1 < tracks.length) loadTrack(trackNo + 1);
    else step(1, true);
  }

  function prevTrack() {
    if (audio.currentTime > 3 || trackNo === 0) { audio.currentTime = 0; audio.play().catch(() => {}); }
    else loadTrack(trackNo - 1);
  }

  let currentRef = "";
  function play(card) {
    if (!bar || !card) return;
    const ref = card.querySelector("button.play").dataset.player;
    const startAt = card.dataset.track === "random" ? -1 : Number(card.dataset.track || 0); // set crate entries start at their own track
    if (!card.dataset.radio) radioOff(); // playing anything else ends the radio
    currentRef = ref;
    const load = ++loading;
    if (current) current.classList.remove("playing");
    rememberPlayed(card);
    current = card;
    card.classList.add("playing");
    document.getElementById("pl-title").textContent = card.querySelector("h3").textContent;
    document.getElementById("pl-artist").textContent = card.querySelector(".artist").textContent;
    const canVote = Boolean(card.querySelector(".vote")); // back-catalogue items have no votes
    document.getElementById("pl-up").hidden = !canVote;
    document.getElementById("pl-down").hidden = !canVote;
    bar.hidden = false;
    document.body.classList.add("player-open");
    for (let d = card.closest("details"); d; d = d.parentElement.closest("details")) d.open = true; // its genre and group
    card.scrollIntoView({ behavior: "smooth", block: "nearest" });
    paintBar();

    if (!ref.startsWith("bc:") || !worker) { showFrame(ref); return; }
    // Bandcamp: the site's own player.
    document.getElementById("pl-frame").innerHTML = "";
    box.hidden = false;
    tracks = [];
    startEq();
    if (eqChain) eqChain.ctx.resume();
    if (shell && shell.getCtx && card.dataset.radio && automixOn()) { try { shell.getCtx().resume(); } catch (e) { /* no Web Audio */ } }
    audio.src = silence;
    audio.play().catch(() => {}); // must happen during the tap itself
    document.getElementById("au-name").textContent = "Loading…";
    document.getElementById("au-prev").disabled = true;
    document.getElementById("au-next").disabled = true;
    fetch(worker + "/tracks?ref=" + encodeURIComponent(ref))
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error("http " + res.status))))
      .then((data) => {
        if (load !== loading) return;
        if (!data.tracks || !data.tracks.length) { notStreamable(card); return; }
        tracks = data.tracks;
        loadTrack(startAt < 0 ? Math.floor(Math.random() * tracks.length) : Math.max(0, Math.min(startAt, tracks.length - 1)));
      })
      .catch((e) => { if (load === loading) showFrame(ref, "couldn't get the tracks (" + e.message + ")"); });
  }

  // The artist has turned streaming off on Bandcamp: play it from Spotify if it's there,
  // otherwise say so and move on (Bandcamp's own player couldn't play it either).
  function markSilent(card) {
    const b = card.querySelector("button.play");
    if (b) b.remove();
    if (!card.querySelector(".silent")) {
      const note = document.createElement("span");
      note.className = "silent";
      note.textContent = "No preview: vinyl/merch only";
      (card.querySelector(".links") || card).prepend(note);
    }
  }

  function notStreamable(card) {
    const sp = card.querySelector("a.btn.sp");
    const id = sp && /\/album\/([A-Za-z0-9]+)/.exec(sp.href);
    if (id) { showFrame("sp:album:" + id[1], "it isn't streamable on Bandcamp, so it's playing from Spotify"); return; }
    card.dataset.noStream = "1";
    box.hidden = true;
    audio.pause();
    if (card.classList.contains("cat-item")) {
      // A back-catalogue tile: mark it (and remember on this device) instead of moving on.
      markSilent(card);
      try {
        const k = "silent-items", list = JSON.parse(localStorage.getItem(k) || "[]");
        const ref = card.dataset.key;
        if (ref && !list.includes(ref)) { list.push(ref); localStorage.setItem(k, JSON.stringify(list.slice(-500))); }
      } catch (e) { /* private browsing */ }
      say("“" + card.querySelector("h3").textContent + "” has no audio on Bandcamp (vinyl or merch only)");
      return;
    }
    say("“" + card.querySelector("h3").textContent + "” has nothing to play on Bandcamp yet (a pre-order, or streaming turned off) — moving on");
    const here = card;
    setTimeout(() => { if (current === here) step(1, true); }, 1500);
  }

  // Voting on the release that's playing moves on to the next one (not when clearing a vote).
  // A release playing on from another page isn't in this page's list: the vote just saves.
  votedOn = (card, v) => { if (v && card === current && (!card.dataset.elsewhere || card.dataset.radio) && localStorage.getItem("advance-vote") !== "off") step(1, true); };

  // Moves to the next (or previous) release that's showing. When the player moves on by
  // itself (a release ended, or you voted), Spotify releases are passed over: they'd stop and
  // wait for a tap, and only give previews on the iPad.
  // ▶ Play all on a section plays just that section (a playlist or mix) and stops at its end.
  let scope = null;

  function step(direction, auto) {
    if (!current) return;
    if (current.dataset.radio && radioState()) { // the radio picks what comes next
      if (direction > 0) radioAdvance();
      else { audio.currentTime = 0; audio.play().catch(() => {}); }
      return;
    }
    const list = scope ? playable.filter((c) => scope.contains(c)) : playable;
    let i = list.indexOf(current);
    for (let n = 0; n < list.length; n++) {
      if (scope && auto && i + direction >= list.length) return; // end of the playlist
      i = (i + direction + list.length) % list.length;
      const card = list[i];
      if (card.hidden || card.closest(".genre[hidden]")) continue;
      if (auto && !card.querySelector("button.play").dataset.player.startsWith("bc:")) continue;
      if (auto && (card === current || card.dataset.noStream || card.dataset.mini)) continue; // can't stream: don't come back to it
      play(card);
      return;
    }
  }

  function hookPlay(c) {
    c.querySelector("button.play").addEventListener("click", () => {
      if (scope && !scope.contains(c)) scope = null; // a record outside the playlist: play on through the page
      play(c);
    });
  }
  playable.forEach(hookPlay);
  playIn = (box) => {
    const first = playable.find((c) => box.contains(c) && !c.hidden);
    if (!first) return;
    scope = box;
    play(first);
  };
  playAt = (card, n) => { card.dataset.track = String(n); scope = null; play(card); };
  // Cards made after the page loads (the set crate) join the player here.
  registerCards = (list) => {
    for (let i = playable.length - 1; i >= 0; i--) if (!playable[i].isConnected) playable.splice(i, 1);
    list.forEach((c) => { playable.push(c); hookPlay(c); });
  };
  window.__siteCards = (list) => registerCards(list);   // the chat page's record cards play in the player too

  // --- Radio: liked records, one track at a time, each next one close in tempo and key -------
  // Its state lives with the player (in the frame around the pages), so it carries on across pages.
  const radioHome = shell || window;
  function radioState() { try { const s = JSON.parse(radioHome.__radio || "null"); return s && s.on ? s : null; } catch (e) { return null; } }
  function radioSave(s) {
    radioHome.__radio = s ? JSON.stringify(s) : "";
    if (radioPaint) radioPaint();
    if (shell && shell.mix) shell.mix.poke();
  }
  function radioOff() { const s = radioState(); if (s) { s.on = false; radioSave(s); } }
  let radioPaint = null; // set on the Radio page
  let radioData = null;
  const siteRoot = (() => { const l = document.querySelector('link[rel="stylesheet"]'); return l ? l.href.replace(/assets\/[^/]*$/, "") : ""; })();
  function loadRadioData() {
    let guest = null;
    try { guest = localStorage.getItem("vote-pin") && localStorage.getItem("vote-user"); } catch (e) { /* private mode */ }
    const source = guest && guest !== "owner" && worker
      ? personal("radio").then((d) => d || { releases: [] }).catch(() => ({ releases: [] }))   // their own likes
      : fetch(siteRoot + "radio-data.json?v=" + Math.floor(Date.now() / 3.6e6)).then((r) => (r.ok ? r.json() : { releases: [] }));
    if (!radioData) radioData = source.then((d) => {
        // One entry per track worth playing (at least a minute long); a release not read yet is one entry (a random track).
        const items = [];
        d.releases.forEach((r) => {
          const base = { k: r.k, rt: r.t, a: r.a, l: r.l, art: r.art, p: r.p, tags: r.tags || [], styles: r.s || r.tags || [] };
          const tr = (r.tr || []).filter((t) => !t[2] || t[2] >= 60);
          if (!tr.length) items.push(Object.assign({ n: -1, title: "", bpm: null, cam: null }, base));
          tr.forEach((t) => items.push(Object.assign({ n: t[0], title: t[1], bpm: t[3], cam: t[4] }, base)));
        });
        radioData.items = items;
        radioData.releases = d.releases;
        return items;
      }).catch(() => []);
    return radioData;
  }
  const camelotGap = (a, b) => {
    if (!a || !b) return 2;
    const na = parseInt(a, 10), nb = parseInt(b, 10), la = a.slice(-1), lb = b.slice(-1);
    const steps = Math.min((na - nb + 12) % 12, (nb - na + 12) % 12);
    if (la === lb) return steps === 0 ? 0 : steps === 1 ? 1 : 2 + steps;
    return steps === 0 ? 1 : 3 + steps;
  };
  // What My Selector has played lately on this device (records' keys, newest last), kept between visits, so a new
  // start doesn't go back over the same records: each start is a fresh, random order.
  const heardKey = "radio-heard";
  const heardList = () => { try { return JSON.parse(localStorage.getItem(heardKey) || "[]"); } catch (e) { return []; } };
  function heard(k) {
    if (!k) return;
    try { const l = heardList().filter((x) => x !== k); l.push(k); localStorage.setItem(heardKey, JSON.stringify(l.slice(-400))); } catch (e) { /* private mode */ }
  }
  function radioPick(s, prev) {
    const items = radioData && radioData.items || [];
    const chain = s.past.concat(s.now ? [s.now] : [], s.q); // everything played, playing and queued, in order
    const lastArtists = new Set(chain.slice(-4).map((x) => x.a.toLowerCase()));
    const lastLabels = new Set(chain.slice(-2).map((x) => (x.l || "").toLowerCase()).filter(Boolean));
    const liked = (x) => votes[x.k] !== -1 && !s.bad.includes(x.k);
    const inStyle = (x) => !s.style || s.widened || x.styles.includes(s.style);
    // No record again until about three quarters of your likes have played.
    // In a chosen style every record plays once before it moves on to the rest.
    const fresh = (filter, share) => {
      const rels = new Set(items.filter(filter).map((x) => x.k));
      const window = Math.max(1, Math.floor(rels.size * share));
      const recent = new Set(chain.slice(-window).map((x) => x.k).concat(prev ? [prev.k] : []));
      return items.filter((x) => filter(x) && !recent.has(x.k) && !lastArtists.has(x.a.toLowerCase()) && !lastLabels.has((x.l || "").toLowerCase()));
    };
    let pool = fresh((x) => liked(x) && inStyle(x), s.style && !s.widened ? 1 : 0.75);
    // Leave out what was played in earlier visits too, as long as about a quarter of the choice is left.
    const before = heardList(), recentBefore = new Set(before.slice(-Math.floor(new Set(items.map((x) => x.k)).size * 0.75)));
    const unheard = pool.filter((x) => !recentBefore.has(x.k));
    if (unheard.length >= Math.max(3, pool.length / 4)) pool = unheard;
    if (!pool.length && s.style && !s.widened) {
      // Everything in the style has played: carry on with the rest of your likes (similar tags still win, below).
      s.widened = true;
      say("Played all your “" + s.style + "” records: carrying on with similar ones from the rest of your likes.");
      pool = fresh(liked, 0.75);
    }
    if (!pool.length) {
      // Has to repeat: the records played longest ago.
      const last = {};
      chain.forEach((x, i) => { last[x.k] = i; });
      const all = items.filter((x) => liked(x) && inStyle(x) && (!prev || x.k !== prev.k));
      all.sort((a, b) => (last[a.k] ?? -1) - (last[b.k] ?? -1));
      pool = all.slice(0, Math.max(1, Math.ceil(all.length / 4)));
    }
    if (!pool.length) return null;
    let flow = "relaxed";
    try { flow = localStorage.getItem("radio-flow") || "relaxed"; } catch (e) { /* default */ }
    if (flow === "shuffle" || !prev) return pool[Math.floor(Math.random() * pool.length)]; // a start: anywhere at all
    const scored = pool.map((x) => {
      let pen = Math.random() * (flow === "tight" ? 1.5 : 6);
      if (prev && prev.bpm && x.bpm) {
        pen += Math.min(...[1, 0.5, 2].map((f) => (Math.abs(x.bpm * f - prev.bpm) / prev.bpm) * 100 + (f === 1 ? 0 : 3)));
        pen += camelotGap(prev.cam, x.cam) * 3;
      } else pen += 8;
      if (prev) pen -= 2 * Math.min(2, x.tags.filter((t) => prev.tags.includes(t)).length);
      if (s.widened && s.style && x.styles.includes(s.style)) pen -= 4;
      return [pen, x];
    }).sort((a, b) => a[0] - b[0]);
    return scored[Math.floor(Math.random() * Math.min(flow === "tight" ? 2 : 4, scored.length))][1];
  }
  function radioCard(item, onPlay) {
    const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
    const c = mk("article", "card radio-item");
    Object.assign(c.dataset, { key: item.k, track: item.n >= 0 ? String(item.n) : "random", single: "1", radio: "1", release: item.rt });
    const art = mk("div", "art");
    if (item.art) { const img = mk("img"); img.src = item.art; img.alt = ""; img.loading = "lazy"; img.referrerPolicy = "no-referrer"; art.appendChild(img); }
    c.appendChild(art);
    const body = mk("div", "body");
    const h = mk("h3"); const a = mk("a", "more", item.title || item.rt);
    a.href = siteRoot + "release.html?k=" + encodeURIComponent(item.k); h.appendChild(a); body.appendChild(h);
    body.appendChild(mk("p", "artist", item.a));
    body.appendChild(mk("p", "meta", (item.title ? "from " + item.rt + " · " : "") + (item.l || "Self-released") +
      (item.bpm ? " · " + Math.round(item.bpm) + " BPM · " + keyName(item.cam) : "")));
    const links = mk("div", "links");
    const pb = mk("button", "btn play", "▶ Play"); pb.type = "button"; pb.dataset.player = item.p;
    if (onPlay) pb.addEventListener("click", onPlay);
    links.appendChild(pb);
    body.appendChild(links);
    const vb = mk("div", "vote"); vb.setAttribute("role", "group");
    [[1, "👍", "Thumbs up"], [-1, "👎", "Thumbs down"]].forEach(([v, face, label]) => {
      const b = mk("button", "", face); b.type = "button"; b.dataset.vote = String(v); b.setAttribute("aria-label", label);
      b.addEventListener("click", () => vote(c, v).then((r) => votedOn(c, r)));
      vb.appendChild(b);
    });
    body.appendChild(vb);
    c.appendChild(body);
    paint(c);
    return c;
  }
  // Play the next pick (or `item`): what was playing goes to the history, the queue is topped up to 3.
  function radioAdvance(item) {
    const s = radioState();
    if (!s) return;
    if (!radioData || !radioData.items) { loadRadioData().then(() => radioAdvance(item)); return; }
    if (current && current.dataset.radio && current.dataset.noStream) s.bad.push(current.dataset.key);
    if (s.now) s.past.push(s.now);
    s.past = s.past.slice(-200);
    if (item) s.q = s.q.filter((x) => !(x.k === item.k && x.n === item.n));
    const next = item || s.q.shift() || radioPick(s, s.now);
    if (!next) { radioOff(); say("My Selector has nothing left to play" + (s.style ? " in “" + s.style + "”" : "") + "."); return; }
    s.now = next;
    heard(next.k);
    radioFill(s);
    radioSave(s);
    const card = radioCard(next, () => play(card));
    const spot = document.getElementById("radio-now");
    if (spot) { spot.innerHTML = ""; spot.appendChild(card); cards.push(card); } else card.dataset.elsewhere = "1";
    play(card);
  }
  // The auto-mixer has brought the next track in (halfway through the blend): it becomes what's playing, without
  // loading anything. The two tracks are kept as the last mix, for 💡 Save this mix on the Radio page.
  function mixedIn() {
    let info = null;
    try { info = JSON.parse(shell.mixSwap || "null"); } catch (e) { info = null; }
    shell.mixSwap = null;
    if (!info || !info.tracks || !info.tracks[info.n]) return;
    const from = current && tracks.length ? trackInfo(trackNo) : null;
    const tr = info.tracks[info.n];
    const item = Object.assign({}, info.item, { n: info.n, title: info.item.title || tr.title || "" });
    const s = radioState();
    if (s) {
      if (s.now) s.past.push(s.now);
      s.past = s.past.slice(-200);
      s.q = s.q.filter((x) => x.k !== item.k);
      s.now = item;
      heard(item.k);
    }
    const card = radioCard(item, () => play(card));
    const spot = document.getElementById("radio-now");
    if (spot) { spot.innerHTML = ""; spot.appendChild(card); cards.push(card); } else card.dataset.elsewhere = "1";
    if (current) current.classList.remove("playing");
    current = card; card.classList.add("playing");
    currentRef = item.p; tracks = info.tracks; trackNo = info.n;
    rememberPlayed(card);
    document.getElementById("pl-title").textContent = card.querySelector("h3").textContent;
    document.getElementById("pl-artist").textContent = card.querySelector(".artist").textContent;
    document.getElementById("pl-up").hidden = false; document.getElementById("pl-down").hidden = false;
    paintBar(); paintToggle(); paintTime(); paintSet();
    nowPlayingMeta();
    if (from) { try { shell.mixPair = JSON.stringify({ at: Date.now(), kind: info.kind, a: from, b: trackInfo(trackNo) }); } catch (e) { /* fine */ } }
    if (s) loadRadioData().then(() => { radioFill(s); radioSave(s); });
  }
  // A track as the set crate files it.
  function trackInfo(n) {
    const t = tracks[n] || {}, link = current && current.querySelector("a.btn.bc");
    return { id: setId(n), title: t.title || "", artist: t.artist || document.getElementById("pl-artist").textContent,
      release: (current && current.dataset.release) || document.getElementById("pl-title").textContent,
      rkey: (current && current.dataset.key) || "", url: link ? link.href : ((current && current.dataset.url) || ""), n };
  }
  function radioFill(s) {
    while (s.q.length < 3) { const more = radioPick(s, s.q[s.q.length - 1] || s.now); if (!more) break; s.q.push(more); }
  }
  // Start the radio: from a record (its own tracks first) or from anything in the chosen style.
  function radioStart(style, seed) {
    radioSave({ on: true, style: style || "", past: [], q: [], now: null, bad: [] });
    audio.src = silence; audio.play().catch(() => {}); // unlock the iPad's audio during the tap, before the data arrives
    const go = () => {
      let first = null;
      if (seed) {
        const own = radioData.items.filter((x) => x.k === seed.k);
        first = own.length ? own[Math.floor(Math.random() * own.length)] : seed;
      }
      radioAdvance(first || undefined);
    };
    if (radioData && radioData.items) go(); else loadRadioData().then(go);
  }

  // The Radio page: start/stop, style, what's playing, up next and what's been played.
  const radioNow = document.getElementById("radio-now");
  if (radioNow) {
    const styleSel = document.getElementById("radio-style");
    const startBtn = document.getElementById("radio-start"), stopBtn = document.getElementById("radio-stop");
    const section = (id, list, play) => {
      const box = document.getElementById(id);
      box.innerHTML = "";
      list.forEach((item) => box.appendChild(radioCard(item, play ? () => play(item) : null)));
      document.getElementById(id + "-h").hidden = !list.length;
    };
    radioPaint = () => {
      const s = radioState();
      stopBtn.hidden = !s;
      startBtn.textContent = s ? "↻ Start again" : "▶ Select for me";
      if (!s) { ["radio-now", "radio-next"].forEach((id) => section(id, [])); return; }
      if (s.style) styleSel.value = s.style;
      const playing = current && current.dataset.radio && current.dataset.key === (s.now || {}).k;
      if (!playing || !radioNow.contains(current)) {
        section("radio-now", s.now ? [s.now] : [], (item) => radioAdvance(item));
        const c = radioNow.querySelector(".card");
        if (c && playing) { current = c; c.classList.add("playing"); }
      }
      document.getElementById("radio-now-h").hidden = !s.now;
      section("radio-next", s.q, (item) => radioAdvance(item));
      section("radio-past", s.past.slice(-12).reverse(), (item) => radioAdvance(item));
    };
    // 🎚 Auto-mix (on unless switched off) and how long each track plays before the mix.
    const mixBox = document.getElementById("automix"), mixLen = document.getElementById("automix-length");
    const mixNote = document.getElementById("radio-mix"), mixSave = document.getElementById("mix-save");
    if (mixBox && shell) {
      mixBox.checked = automixOn();
      try { mixLen.value = localStorage.getItem("automix-length") || "medium"; } catch (e) { /* default */ }
      mixBox.addEventListener("change", () => {
        try { localStorage.setItem("automix", mixBox.checked ? "on" : "off"); } catch (e) { /* private mode */ }
        if (!mixBox.checked && shell.mix) shell.mix.cancel();   // this track plays to its end, then the radio carries on as before
        else if (shell.mix) shell.mix.poke();
        say(mixBox.checked ? "Auto-mix on: from the next track My Selector mixes like a DJ." : "Auto-mix off: each track plays to its end.");
      });
      mixLen.addEventListener("change", () => {
        try { localStorage.setItem("automix-length", mixLen.value); } catch (e) { /* private mode */ }
        if (shell.mix) { shell.mix.cancel(); shell.mix.poke(); }
      });
      const paintMix = () => {
        mixNote.textContent = shell.mix && radioState() ? shell.mix.status() : "";
        let pair = null;
        try { pair = JSON.parse(shell.mixPair || "null"); } catch (e) { pair = null; }
        mixSave.hidden = !pair || Date.now() - pair.at > 20 * 60000;
        if (pair && !mixSave.dataset.busy) {
          const label = "💡 Save this mix: " + pair.a.title + " → " + pair.b.title;
          if (mixSave.textContent !== label && !mixSave.dataset.done) mixSave.textContent = label;
          if (mixSave.dataset.done && mixSave.dataset.done !== String(pair.at)) { delete mixSave.dataset.done; mixSave.textContent = label; }
        }
      };
      setInterval(paintMix, 1000);
      paintMix();
      // Both tracks into the set crate (and the set you're working on, one after the other).
      mixSave.addEventListener("click", async () => {
        let pair = null;
        try { pair = JSON.parse(shell.mixPair || "null"); } catch (e) { pair = null; }
        if (!pair || mixSave.dataset.busy) return;
        if (!worker) { say("Saving tracks isn't set up yet."); return; }
        if (!pin && !(await askPin())) return;
        mixSave.dataset.busy = "1";
        try {
          for (const t of [pair.a, pair.b]) {
            if (inCrate(t.id)) continue;
            const r = await call("/set", { method: "POST", body: JSON.stringify(t) });
            setItems[t.id] = r.item;
          }
          const lid = currentList();
          if (lid) {
            const have = setLists[lid].tracks, add = [pair.a.id, pair.b.id].filter((id) => !have.includes(id));
            if (add.length) setLists[lid] = (await call("/lists", { method: "POST", body: JSON.stringify({ id: lid, tracks: have.concat(add) }) })).list;
          }
          mixSave.textContent = "✓ Saved: " + pair.a.title + " → " + pair.b.title;
          mixSave.dataset.done = String(pair.at);
          say("Both tracks are in your crate" + (lid ? " and in “" + setLists[lid].name + "”" : "") + ".");
          paintSet();
        } catch (e) {
          if (e.message === "pin") { pin = null; say("PIN needed again — tap again to enter it."); }
          else say("Couldn't save the mix just now.");
        }
        delete mixSave.dataset.busy;
      });
    } else if (mixBox) mixBox.closest("label").hidden = true;
    startBtn.addEventListener("click", () => radioStart(styleSel.value));
    stopBtn.addEventListener("click", () => { document.getElementById("pl-close").click(); radioSave(null); });
    styleSel.addEventListener("change", () => { const s = radioState(); if (s) { s.style = styleSel.value; s.widened = false; s.q = []; radioFill(s); radioSave(s); } });
    loadRadioData().then(() => {
      const counts = {};
      radioData.releases.forEach((r) => (r.s || r.tags || []).forEach((t) => { counts[t] = (counts[t] || 0) + 1; })); // the Liked page's playlists
      Object.entries(counts).filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]).slice(0, 30)
        .forEach(([t, n]) => styleSel.appendChild(new Option(t + " (" + n + " records)", t)));
      const s = radioState();
      if (s && s.style) styleSel.value = s.style;
      const total = radioData.items.length, known = radioData.items.filter((x) => x.bpm).length;
      document.getElementById("radio-progress").textContent = radioData.releases.length + " liked records, " + total + " tracks. " +
        (known < total ? "Tempo and key known for " + known + " so far: the rest are being worked out by the hourly update, " +
          "and until then they're picked at random." : "Tempo and key known for all of them.");
      radioPaint();
    });
  }

  // --- Search: every record from every week, found as you type --------------
  const searchBox = document.getElementById("search-q");
  if (searchBox) {
    const out = document.getElementById("search-results"), note = document.getElementById("search-note");
    let index = null;
    const esc = (t) => String(t || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const fold = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    function cardFor(r) { // [key, title, artist, label, art, player, week]
      const [key, title, artist, label, art, player, week] = r;
      return `<article class="card" data-key="${esc(key)}"><div class="art">${art ? `<img src="${esc(art)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '<div class="noart" aria-hidden="true">♪</div>'}</div>
        <div class="body"><h3><a class="more" href="release.html?k=${encodeURIComponent(key)}">${esc(title)}</a></h3><p class="artist">${esc(artist)}</p>
        <p class="meta">${esc(label || "Self-released")} · ${esc(week)}</p>
        <div class="links"><button type="button" class="btn play" data-player="${esc(player)}" aria-label="Play ${esc(title)}">▶ Play</button></div>
        <div class="vote" role="group" aria-label="Rate this release"><button type="button" data-vote="1" aria-label="Thumbs up" aria-pressed="false">👍</button><button type="button" data-vote="-1" aria-label="Thumbs down" aria-pressed="false">👎</button></div></div></article>`;
    }
    // Bandcamp's own search, below the site's records: for anything that never came up on a weekly page.
    const bcOut = document.getElementById("search-bc"), bcHead = document.getElementById("search-bc-h"), bcNote = document.getElementById("search-bc-note");
    let bcTimer = null, bcAsked = "";
    function bcCard(r) {
      // Bandcamp's search gives cover links without the "a" album covers need, and at thumbnail size.
      r = Object.assign({}, r, { art: (r.art || "").replace(/\/img\/a?(\d+)_\d+\.jpg$/, "/img/a$1_2.jpg") });
      return `<article class="card" data-key="bc:${esc(r.id)}" data-found="${esc(r.url)}"><div class="art">${r.art ? `<img src="${esc(r.art)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '<div class="noart" aria-hidden="true">♪</div>'}</div>
        <div class="body"><h3><a class="more" href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.title)}</a></h3><p class="artist">${esc(r.artist)}</p>
        <p class="meta">${r.kind === "track" ? "Track" + (r.album ? " from " + esc(r.album) : "") : "Album"} · on Bandcamp</p>
        <div class="links"><button type="button" class="btn play" data-player="bc:${r.kind}:${esc(r.id)}" aria-label="Play ${esc(r.title)}">▶ Play</button></div>
        <div class="vote" role="group" aria-label="Rate this release"><button type="button" data-vote="1" aria-label="Thumbs up" aria-pressed="false">👍</button><button type="button" data-vote="-1" aria-label="Thumbs down" aria-pressed="false">👎</button></div></div></article>`;
    }
    function searchBandcamp(q, known) {
      if (!bcOut || !worker) return;
      if (q.length < 3) { bcOut.innerHTML = ""; bcHead.hidden = true; bcNote.textContent = ""; bcAsked = ""; return; }
      if (q === bcAsked) return;
      bcAsked = q;
      bcHead.hidden = false;
      bcNote.textContent = "Searching Bandcamp…";
      fetch(worker + "/find?q=" + encodeURIComponent(q)).then((r) => r.json()).then((d) => {
        if (q !== bcAsked) return;  // typed on since
        const found = (d.results || []).filter((r) => !known.has("bc:" + r.id));
        bcNote.textContent = d.error ? "Bandcamp search isn't working yet (the vote server needs updating)." :
          found.length ? found.length + " on Bandcamp. 👍 one and the next hourly update adds it to your 👍 Liked." : "Nothing else on Bandcamp.";
        bcOut.innerHTML = found.map(bcCard).join("");
        const made = Array.from(bcOut.querySelectorAll(".card"));
        made.forEach((card) => {
          paint(card);
          card.querySelectorAll(".vote button").forEach((b) =>
            b.addEventListener("click", () => vote(card, Number(b.dataset.vote)).then((v) => votedOn(card, v))));
        });
        registerCards(made);
      }).catch(() => { if (q === bcAsked) bcNote.textContent = "Couldn't reach Bandcamp: try again in a moment."; });
    }
    // --- A Spotify link pasted in: find its records on Bandcamp -------------------------------------
    const SPOTIFY = /(?:open\.spotify\.com\/(?:intl-[a-z-]+\/)?|spotify:)(track|album|playlist)[\/:]([A-Za-z0-9]{22})/;
    let spAsked = "", spRun = 0;
    // Titles without the bits Bandcamp won't have: (feat. …), [Remastered], " - 2011 Remaster", " - Radio Edit".
    const clean = (t) => String(t || "").replace(/\s*[([](feat|ft|with|prod|from|remaster|explicit)[^)\]]*[)\]]/gi, "")
      .replace(/\s+-\s+(\d{4}\s+)?(remaster(ed)?|single|radio edit|edit|mono|stereo|original mix|live)\b.*$/i, "").trim();
    // The same record, not a remix or bootleg of it: the artist matches and the title is the same once
    // punctuation, "(feat. …)" and an "Artist - " in front are taken away.
    const bare = (t) => fold(clean(t)).replace(/[^a-z0-9]+/g, "");
    function bestMatch(results, title, artists, wantAlbum) {
      const t = bare(title), names = artists.map((a) => bare(a)).filter(Boolean);
      const artistOk = (r) => { const a = bare(r.artist); return names.some((n) => a === n || a.includes(n) || (a.length > 3 && n.includes(a))); };
      const titleOk = (r) => {
        let x = bare(r.title);
        names.forEach((n) => { if (x.startsWith(n) && x.length > n.length) x = x.slice(n.length); }); // "Artist - Title"
        return x === t;
      };
      const ok = results.filter((r) => artistOk(r) && titleOk(r));
      return ok.find((r) => r.kind === (wantAlbum ? "album" : "track")) || ok[0] || null;
    }
    const findOnBandcamp = (q) => fetch(worker + "/find?q=" + encodeURIComponent(q.slice(0, 80))).then((r) => r.json()).then((d) => d.results || []).catch(() => []);
    function wire(cards) {
      cards.forEach((card) => {
        paint(card);
        card.querySelectorAll(".vote button").forEach((b) =>
          b.addEventListener("click", () => vote(card, Number(b.dataset.vote)).then((v) => votedOn(card, v))));
      });
      registerCards(cards);
    }
    const spLink = (kind, id) => "https://open.spotify.com/" + kind + "/" + id;
    async function spotifyShow(link) {
      const m = SPOTIFY.exec(link);
      if (!m || m[0] === spAsked) return;
      spAsked = m[0];
      const run = ++spRun;
      bcAsked = "";
      out.innerHTML = ""; bcOut.innerHTML = ""; bcHead.hidden = false;
      bcHead.textContent = "From Spotify";
      note.textContent = "";
      bcNote.textContent = "Reading the Spotify link…";
      let d;
      try {
        d = await fetch(worker + "/spotify?u=" + encodeURIComponent(link)).then((r) => r.json());
        if (d.error) throw new Error(d.error);
      } catch (e) {
        if (run === spRun) bcNote.textContent = /not found|http|fetch/i.test(e.message) || !e.message ? "Couldn't read that Spotify link (the vote server may need updating)." : "Couldn't read that link: " + e.message;
        return;
      }
      if (run !== spRun) return;
      const by = (d.by || []).join(", ");
      bcHead.textContent = "From Spotify: " + d.name + (by && d.kind !== "playlist" ? " by " + by : "");
      if (d.kind !== "playlist") {
        // One track or album: search Bandcamp for it, the best match first.
        bcNote.textContent = "Looking on Bandcamp…";
        const results = await findOnBandcamp(((d.by || [])[0] || "") + " " + clean(d.name));
        if (run !== spRun) return;
        const best = bestMatch(results, d.name, d.by || [], d.kind === "album");
        const rest = results.filter((r) => r !== best).slice(0, 11);
        bcNote.innerHTML = best ? "Found it on Bandcamp. 👍 it and the next hourly update adds it to your 👍 Liked."
          : esc(d.name) + " doesn't seem to be on Bandcamp. " + (rest.length ? "These came up instead. " : "") +
            `<a href="${esc(d.link)}" target="_blank" rel="noopener">Open it in Spotify ↗</a>`;
        bcOut.innerHTML = (best ? [best] : []).concat(best ? [] : rest).map(bcCard).join("");
        if (best) bcOut.firstElementChild.classList.add("best-match");
        wire(Array.from(bcOut.querySelectorAll(".card")));
        return;
      }
      // A playlist: every track in turn (three at a time), each matched by artist and title.
      const list = d.tracks || [];
      const found = [], missing = [];
      let done = 0;
      const progress = () => { bcNote.textContent = "Checking Bandcamp: " + done + " of " + list.length + " · found " + found.length; };
      progress();
      let next = 0;
      async function worker1() {
        while (next < list.length && run === spRun) {
          const i = next++, t = list[i];
          const results = await findOnBandcamp(((t.artists || [])[0] || "") + " " + clean(t.title));
          if (run !== spRun) return;
          const best = bestMatch(results, t.title, t.artists || [], false);
          if (best) {
            found.push({ i, r: best, t });
            found.sort((x, y) => x.i - y.i);
            const holder = document.createElement("div");
            holder.innerHTML = bcCard(best);
            const card = holder.firstElementChild;
            card.dataset.order = String(i);
            const was = card.querySelector(".meta");
            if (was) was.insertAdjacentHTML("afterend", `<p class="meta sp-was">${i + 1}. on Spotify: ${esc(t.title)}</p>`);
            const after = Array.from(bcOut.querySelectorAll(".card")).find((c) => Number(c.dataset.order) > i);
            bcOut.insertBefore(card, after || null);
            wire([card]);
          } else missing.push({ i, t });
          done++;
          progress();
        }
      }
      await Promise.all([worker1(), worker1(), worker1()]);
      if (run !== spRun) return;
      missing.sort((x, y) => x.i - y.i);
      const tracksFound = found.filter((f) => f.r.kind === "track");
      bcNote.innerHTML = "Found " + found.length + " of " + list.length + " on Bandcamp" +
        (list.length >= 100 ? " (Spotify shows the first 100 tracks of a playlist)" : "") + ". ";
      if (tracksFound.length) {
        const copy = document.createElement("button");
        copy.type = "button"; copy.className = "btn sp-copy";
        copy.textContent = "+ Copy the " + tracksFound.length + " found into a new record bag";
        copy.addEventListener("click", () => copyToSet(d.name, tracksFound.map((f) => f.r), copy));
        bcNote.appendChild(copy);
      }
      if (missing.length) {
        const box = document.createElement("details");
        box.className = "sp-missing";
        box.innerHTML = `<summary>Not on Bandcamp (${missing.length})</summary><ol>` + missing.map(({ i, t }) =>
          `<li value="${i + 1}">${esc(t.title)} · ${esc((t.artists || []).join(", "))} <a href="${esc(spLink("track", t.id))}" target="_blank" rel="noopener">Spotify ↗</a></li>`).join("") + "</ol>";
        bcOut.after(box);
      }
    }
    // Copy found tracks into a new set (in the playlist's order). Each is added quietly, then one update
    // works out tempo and key for all of them.
    async function copyToSet(name, matches, button) {
      if (!pin && !(await askPin())) return;
      const setName = (name || "From Spotify").slice(0, 60);
      const lid = (setName.toLowerCase().normalize("NFD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "spotify") +
        "-" + Math.random().toString(36).slice(2, 5);
      button.disabled = true;
      const ids = [];
      try {
        for (const r of matches) {
          const tid = "bc:track:" + r.id + ":0";
          button.textContent = "Adding " + (ids.length + 1) + " of " + matches.length + "…";
          await call("/set", { method: "POST", body: JSON.stringify({ id: tid, title: r.title, artist: r.artist,
            release: r.album || r.title, rkey: "bc:" + r.id, url: r.url, n: 0, quiet: true }) });
          setItems[tid] = { title: r.title, artist: r.artist, release: r.album || r.title, rkey: "bc:" + r.id, url: r.url, n: 0 };
          ids.push(tid);
        }
        const res = await call("/lists", { method: "POST", body: JSON.stringify({ id: lid, name: setName, tracks: ids, run: true }) });
        setLists[lid] = res.list;
        button.textContent = "✓ Copied into the bag “" + setName + "”";
        say("Bag made: " + setName + " (" + ids.length + " tracks). Tempo and key come with the next update.");
      } catch (e) {
        button.disabled = false;
        button.textContent = "Try again (" + ids.length + " added so far)";
        say(e.message === "pin" ? "Your PIN wasn't accepted." : "Couldn't finish copying: try again.");
      }
    }

    function show() {
      const pasted = searchBox.value.trim();
      if (SPOTIFY.test(pasted)) { clearTimeout(bcTimer); spotifyShow(pasted); return; }
      if (spAsked) {  // back to typing: leave Spotify mode
        spAsked = ""; spRun++; bcHead.textContent = "On Bandcamp";
        const old = document.querySelector(".sp-missing"); if (old) old.remove();
      }
      const words = fold(searchBox.value).split(/\s+/).filter(Boolean);
      out.innerHTML = "";
      clearTimeout(bcTimer);
      if (!index || !words.length) { note.textContent = index ? index.length + " records to search." : "Loading…"; searchBandcamp("", null); return; }
      const hits = index.filter((r) => { const text = r._t || (r._t = fold(r[1] + " " + r[2] + " " + r[3])); return words.every((w) => text.includes(w)); });
      note.textContent = hits.length ? hits.length + " found" + (hits.length > 60 ? ", showing the first 60" : "") : "Nothing found.";
      out.innerHTML = hits.slice(0, 60).map(cardFor).join("");
      const made = Array.from(out.querySelectorAll(".card"));
      made.forEach((card) => {
        paint(card);
        card.querySelectorAll(".vote button").forEach((b) =>
          b.addEventListener("click", () => vote(card, Number(b.dataset.vote)).then((v) => votedOn(card, v))));
      });
      registerCards(made);
      const known = new Set(hits.map((r) => r[0]));
      bcTimer = setTimeout(() => searchBandcamp(searchBox.value.trim(), known), 600);
    }
    fetch("data/search.json").then((r) => r.json()).then((d) => { index = d; show(); }).catch(() => { note.textContent = "Couldn't load the records."; });
    let timer = null;
    searchBox.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(show, 150); });
    const asked = new URLSearchParams(location.search).get("q");
    if (asked) searchBox.value = asked;
  }

  // --- + Set: save the track that's playing to the set crate ------------
  function setId(n) { return currentRef + ":" + (n === undefined ? trackNo : n); }
  // The album's tracks, opened by tapping the track name: play any one, or + it to the set crate.
  const auList = document.getElementById("au-list"), auName = document.getElementById("au-name");
  let listFor = null;
  function paintList() {
    if (!auList) return;
    const canSet = currentRef.startsWith("bc:");
    if (tracks.length < 2) { auList.hidden = true; auName.setAttribute("aria-expanded", "false"); }
    if (auList.hidden) return;
    if (listFor !== tracks) {
      listFor = tracks;
      auList.innerHTML = "";
      tracks.forEach((t, i) => {
        const li = document.createElement("li");
        const play = document.createElement("button");
        play.type = "button"; play.className = "au-t";
        play.textContent = t.title + (t.duration ? "  " + Math.floor(t.duration / 60) + ":" + String(Math.floor(t.duration % 60)).padStart(2, "0") : "");
        play.addEventListener("click", () => loadTrack(i));
        li.appendChild(play);
        if (canSet) {
          const add = document.createElement("button");
          add.type = "button"; add.className = "au-add";
          add.addEventListener("click", () => toggleSet(i));
          li.appendChild(add);
        }
        auList.appendChild(li);
      });
    }
    Array.from(auList.children).forEach((li, i) => {
      li.classList.toggle("now", i === trackNo);
      const add = li.querySelector(".au-add");
      if (add) {
        const inSet = Boolean(setItems[setId(i)]);
        add.textContent = inSet ? "✓" : "+ Bag";
        add.setAttribute("aria-pressed", String(inSet));
        add.setAttribute("aria-label", (inSet ? "Take out of the set crate: " : "Add to the set crate: ") + tracks[i].title);
      }
    });
  }
  if (auName) auName.addEventListener("click", () => {
    if (tracks.length < 2) return;
    auList.hidden = !auList.hidden;
    auName.setAttribute("aria-expanded", String(!auList.hidden));
    paintList();
  });
  function paintSet() {
    paintList();
    const b = document.getElementById("pl-set");
    if (!b) return;
    b.hidden = !tracks.length || !currentRef.startsWith("bc:");
    mergeShared();
    const id = setId(), inSet = inCrate(id);
    const sets = Object.values(setLists).filter((l) => l.tracks.includes(id));
    b.textContent = !inSet ? "+ Bag" : sets.length === 1 ? "✓ " + sets[0].name : sets.length ? "✓ " + sets.length + " bags" : "✓ In crate";
    b.setAttribute("aria-pressed", String(inSet));
    if (setMenu && !setMenu.hidden) fillSetMenu();
  }
  paintSetButton = paintSet;
  async function toggleSet(n) {
    if (typeof n !== "number") n = trackNo;
    if (!tracks.length || !current) return;
    if (!worker) { say("Saving tracks isn't set up yet."); return; }
    if (!pin && !(await askPin())) return;
    const id = setId(n);
    const t = tracks[n];
    try {
      if (inCrate(id)) {
        await call("/set", { method: "POST", body: JSON.stringify({ id: id, remove: true }) });
        delete setItems[id];
        mergeShared();
        say("Taken out of your crate");
      } else {
        const link = current.querySelector("a.btn.bc");
        const artist = document.getElementById("pl-artist").textContent;
        const r = await call("/set", { method: "POST", body: JSON.stringify({
          id: id, title: t.title, artist: t.artist || artist,
          release: current.dataset.release || document.getElementById("pl-title").textContent,
          rkey: current.dataset.key || "", url: link ? link.href : (current.dataset.url || ""), n: n }) });
        setItems[id] = r.item;
        const lid = currentList();
        if (lid && !setLists[lid].tracks.includes(id)) {
          const res = await call("/lists", { method: "POST", body: JSON.stringify({ id: lid, tracks: setLists[lid].tracks.concat([id]) }) });
          setLists[lid] = res.list;
          say("Added to your crate and to “" + setLists[lid].name + "”: " + t.title);
        } else say("Added to your crate: " + t.title);
      }
      paintSet();
      if (renderSet) renderSet();
    } catch (e) {
      if (e.message === "pin") { pin = null; say("PIN needed again — tap again to enter it."); }
      else say("Couldn't change your crate — has the vote server been updated?");
    }
  }
  // + Set in the player: a list of tick boxes, the crate and each set, to file the playing track in several.
  const setButton = document.getElementById("pl-set");
  let setMenu = null;
  async function addToCrate(n) {
    const id = setId(n), t = tracks[n];
    if (inCrate(id)) return id;
    const link = current.querySelector("a.btn.bc");
    const artist = document.getElementById("pl-artist").textContent;
    const r = await call("/set", { method: "POST", body: JSON.stringify({
      id: id, title: t.title, artist: t.artist || artist,
      release: current.dataset.release || document.getElementById("pl-title").textContent,
      rkey: current.dataset.key || "", url: link ? link.href : (current.dataset.url || ""), n: n }) });
    setItems[id] = r.item;
    return id;
  }
  let setMenuAll = false; // "More sets…" opened
  const recentSets = () => { try { return JSON.parse(localStorage.getItem("set-recent") || "[]"); } catch (e) { return []; } };
  async function fileIn(lid, on) { // lid "" = the crate itself
    if (lid) { try { localStorage.setItem("set-recent", JSON.stringify([lid].concat(recentSets().filter((x) => x !== lid)).slice(0, 20))); } catch (e) { /* private mode */ } }
    const n = trackNo, id = setId(n), name = (tracks[n] || {}).title || "this track";
    try {
      if (!lid) {
        if (on) { await addToCrate(n); say("Added to your crate: " + name); }
        else {
          await call("/set", { method: "POST", body: JSON.stringify({ id: id, remove: true }) });
          delete setItems[id];
          for (const [l, list] of Object.entries(setLists)) {
            if (list.tracks.includes(id)) setLists[l] = (await call("/lists", { method: "POST", body: JSON.stringify({ id: l, tracks: list.tracks.filter((x) => x !== id) }) })).list;
          }
          say("Taken out of your crate and every bag");
        }
      } else {
        if (on) await addToCrate(n);
        const t = setLists[lid].tracks;
        const tracksNow = on ? (t.includes(id) ? t : t.concat([id])) : t.filter((x) => x !== id);
        setLists[lid] = (await call("/lists", { method: "POST", body: JSON.stringify({ id: lid, tracks: tracksNow }) })).list;
        say((on ? "Added to “" : "Taken out of “") + setLists[lid].name + "”");
      }
    } catch (e) {
      if (e.message === "pin") { pin = null; say("PIN needed again — tap again to enter it."); }
      else say("Couldn't change your bags — try again.");
    }
    paintSet();
    if (renderSet) renderSet();
  }
  function fillSetMenu() {
    const id = setId(), inCrate = Boolean(setItems[id]);
    setMenu.innerHTML = "";
    const head = document.createElement("p");
    head.className = "set-menu-head";
    head.textContent = (tracks[trackNo] || {}).title || "This track";
    setMenu.appendChild(head);
    const tick = (label, checked, onChange, extra) => {
      const row = document.createElement("label");
      row.className = "set-menu-row" + (extra ? " " + extra : "");
      const box = document.createElement("input");
      box.type = "checkbox"; box.checked = checked;
      box.addEventListener("change", () => { box.disabled = true; onChange(box.checked); });
      row.appendChild(box);
      row.appendChild(document.createTextNode(" " + label));
      setMenu.appendChild(row);
    };
    tick("Crate (all saved tracks)", inCrate, (on) => fileIn("", on), "crate");
    // Not every set: the ones this track is in and the 5 used last (all of them if there are only a few).
    const all = Object.entries(setLists).sort((a, b) => a[1].name.localeCompare(b[1].name));
    const recent = recentSets().filter((l) => setLists[l]).slice(0, 5);
    const shown = all.length <= 6 || setMenuAll ? all
      : all.filter(([lid, l]) => (inCrate && l.tracks.includes(id)) || recent.includes(lid));
    const rows = [];
    shown.forEach(([lid, l]) => { tick(l.name, inCrate && l.tracks.includes(id), (on) => fileIn(lid, on)); rows.push([l.name.toLowerCase(), setMenu.lastChild]); });
    if (setMenuAll && all.length > 6) {  // a box to find a set by name
      const find = document.createElement("input");
      find.type = "search"; find.className = "set-menu-find"; find.placeholder = "Find a bag…";
      find.addEventListener("input", () => { const q = find.value.trim().toLowerCase(); rows.forEach(([n, row]) => { row.hidden = Boolean(q) && !n.includes(q); }); });
      setMenu.insertBefore(find, setMenu.children[2]);
    } else if (shown.length < all.length) {
      const more = document.createElement("button");
      more.type = "button"; more.className = "btn set-menu-more"; more.textContent = "More bags (" + (all.length - shown.length) + ")…";
      more.addEventListener("click", () => { setMenuAll = true; fillSetMenu(); });
      setMenu.appendChild(more);
    }
    const foot = document.createElement("div");
    foot.className = "set-menu-foot";
    const make = document.createElement("button");
    make.type = "button"; make.className = "btn"; make.textContent = "+ New bag…";
    make.addEventListener("click", async () => {
      const name = (prompt("Name for the new record bag (e.g. Warm-up, Peak time):") || "").trim();
      if (!name) return;
      const lid = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) + "-" + Math.random().toString(36).slice(2, 6);
      try {
        setLists[lid] = (await call("/lists", { method: "POST", body: JSON.stringify({ id: lid, name: name, tracks: [] }) })).list;
        await fileIn(lid, true);
      } catch (e) { say("Couldn't make the bag — try again."); }
    });
    const done = document.createElement("button");
    done.type = "button"; done.className = "btn"; done.textContent = "Done";
    done.addEventListener("click", () => { setMenu.hidden = true; });
    foot.appendChild(make); foot.appendChild(done);
    setMenu.appendChild(foot);
  }
  if (setButton) setButton.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (!tracks.length || !current) return;
    if (!worker) { say("Saving tracks isn't set up yet."); return; }
    if (!pin && !(await askPin())) return;
    if (!setMenu) {
      setMenu = document.createElement("div");
      setMenu.className = "set-menu";
      setMenu.setAttribute("role", "dialog");
      setMenu.setAttribute("aria-label", "File this track");
      setMenu.hidden = true;
      setMenu.addEventListener("click", (ev) => ev.stopPropagation());
      document.body.appendChild(setMenu);
      document.addEventListener("click", () => { setMenu.hidden = true; });
    }
    if (!setMenu.hidden) { setMenu.hidden = true; return; }
    setMenuAll = false;
    fillSetMenu();
    setMenu.style.bottom = (bar ? bar.offsetHeight + 8 : 80) + "px";
    setMenu.hidden = false;
  });
  document.querySelectorAll("button.play-all").forEach((b) => b.addEventListener("click", (e) => {
    e.preventDefault(); // it sits in the section's heading: don't fold or unfold it
    e.stopPropagation();
    const section = b.closest("details");
    const first = playable.find((c) => section.contains(c) && !c.hidden);
    if (!first) return;
    scope = section;
    section.open = true;
    play(first);
  }));

  // The shop, Liked and My taste, for someone signed in who isn't the site owner: their own
  // versions (made each hour from their votes and saved labels, kept on the vote server) swapped in.
  const personalReady = (function () {
    let who = null;
    try { who = localStorage.getItem("vote-pin") && localStorage.getItem("vote-user"); } catch (e) { /* private mode */ }
    if (!who || who === "owner" || !worker) return Promise.resolve();
    const page = pageName();
    const kind = { "index.html": "week", "": "week", "backlog.html": "backlog", "taste.html": "taste", "liked.html": "liked" }[page];
    const main = document.querySelector("main");
    if (!kind || !main || /\/digests\//.test(location.pathname)) return Promise.resolve();
    main.style.visibility = "hidden";                         // not a flash of the owner's page first
    const show = () => { main.style.visibility = ""; };
    const giveUp = setTimeout(show, 8000);
    return personal(kind).then((part) => {
      if (!part) {
        const note = document.createElement("p");
        note.className = "guest-note";
        note.textContent = "Hi " + who + ": your own version of this page is made by the next hourly update. Until then it's the site owner's.";
        main.parentNode.insertBefore(note, main);
        return;
      }
      document.querySelectorAll(".guest-note").forEach((n) => n.remove());
      if (kind === "taste") {
        const sub = document.querySelector("header.top p.sub");
        if (sub) sub.innerHTML = part.sub;
        main.innerHTML = part.main;
        return;
      }
      if (part.subs) { const head = document.querySelector("header.top > div"); if (head) head.innerHTML = "<h1>👍 Liked</h1>" + part.subs; }
      cards.filter((c) => main.contains(c)).forEach((c) => {
        cards.splice(cards.indexOf(c), 1);
        const i = playable.indexOf(c); if (i >= 0) playable.splice(i, 1);
      });
      main.innerHTML = part.main;
      const jump = document.querySelector("nav.jump");
      if (jump) {
        jump.innerHTML = part.jump;
        jump.querySelectorAll(".chip").forEach((chip) => chip.addEventListener("click", (e) => {
          const section = document.getElementById(chip.dataset.target);
          if (!section) return;
          e.preventDefault(); section.open = true; section.scrollIntoView({ behavior: "smooth", block: "start" });
        }));
      }
      const citySel = document.getElementById("f-city");
      if (citySel && part.cities !== undefined) citySel.innerHTML = '<option value="">All</option>' + part.cities;
      const line = document.querySelector(".count-line");
      if (line && part.count) line.textContent = part.count;
      const made = Array.from(main.querySelectorAll(".card"));
      made.forEach((c) => {
        cards.push(c); paint(c);
        c.querySelectorAll(".vote button").forEach((b) => b.addEventListener("click", () => vote(c, Number(b.dataset.vote)).then((v) => votedOn(c, v))));
      });
      registerCards(made.filter((c) => c.querySelector("button.play")));
      main.querySelectorAll("button.save").forEach((b) => { saveButtons.push(b); b.addEventListener("click", () => toggleSave(b)); });
      paintSaves();
      main.querySelectorAll("button.play-all").forEach((b) => b.addEventListener("click", (e) => {
        e.preventDefault(); e.stopPropagation();
        const section = b.closest("details"), first = playable.find((c) => section.contains(c) && !c.hidden);
        if (!first) return;
        scope = section; section.open = true; play(first);
      }));
      return call("/votes").then((all) => {
        Object.keys(all).forEach((k) => (votes[k] = all[k].vote));
        made.forEach(paint);
        applyFilters();
      });
    }).catch(() => { /* keep the owner's page */ }).finally(() => { clearTimeout(giveUp); show(); });
  })();

  // Liked: anything liked since the page was last built (it's made each hour) goes at the top straight away,
  // in a "just liked" row, playable, with + Set in the player. The next hourly update files it in its playlists.
  personalReady.then(() => {
    const main = document.querySelector("main.liked");
    if (!main || !worker || !pin) return;
    const esc = (t) => String(t || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const onPage = new Set(Array.from(main.querySelectorAll(".card")).map((c) => c.dataset.key));
    call("/votes").then((mine) => {
      Object.keys(mine).forEach((k) => (votes[k] = mine[k].vote));
      const fresh = Object.keys(mine).filter((k) => mine[k].vote > 0 && !onPage.has(k))
        .sort((a, b) => String(mine[b].at || "").localeCompare(String(mine[a].at || "")));
      if (!fresh.length) return;
      const files = Array.from(new Set(fresh.map((k) => k.slice(-2))));
      return Promise.all(files.map((f) => fetch("data/r/" + encodeURIComponent(f) + ".json").then((r) => r.json()).catch(() => ({}))))
        .then((parts) => {
          const all = Object.assign({}, ...parts), found = fresh.filter((k) => all[k] && all[k].player);
          if (!found.length) return;
          const row = (k) => { const r = all[k]; return `<article class="card just" data-key="${esc(k)}" data-city="${esc(r.city || "")}"><div class="art">${r.art ? `<img src="${esc(r.art)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '<div class="noart" aria-hidden="true">♪</div>'}</div>
            <div class="body"><h3><a class="more" href="release.html?k=${encodeURIComponent(k)}">${esc(r.title)}</a></h3><p class="artist">${esc(r.artist)}</p>
            <p class="meta">${esc(r.label || "Self-released")}</p>
            <div class="links"><button type="button" class="btn play" data-player="${esc(r.player)}" aria-label="Play ${esc(r.title)}">▶ Play</button></div>
            <div class="vote" role="group" aria-label="Rate this release"><button type="button" data-vote="1" aria-label="Thumbs up" aria-pressed="false">👍</button><button type="button" data-vote="-1" aria-label="Thumbs down" aria-pressed="false">👎</button></div></div></article>`; };
          const box = document.createElement("details");
          box.className = "genre just-liked"; box.id = "g-just-liked"; box.open = true;
          box.innerHTML = `<summary><h2>just liked</h2><span class="count">${found.length}</span><button type="button" class="btn play play-all">▶ Play all</button></summary>` +
            `<p class="sub">Liked since this page was made: they join their playlists below at the next hourly update.</p>` +
            `<div class="grid">${found.map(row).join("")}</div>`;
          main.insertBefore(box, main.firstChild);
          const made = Array.from(box.querySelectorAll(".card"));
          made.forEach((c) => {
            cards.push(c); paint(c);
            c.querySelectorAll(".vote button").forEach((b) => b.addEventListener("click", () => vote(c, Number(b.dataset.vote)).then((v) => votedOn(c, v))));
          });
          registerCards(made);
          box.querySelector("button.play-all").addEventListener("click", (e) => {
            e.preventDefault(); e.stopPropagation();
            const first = playable.find((c) => box.contains(c) && !c.hidden);
            if (first) { scope = box; play(first); }
          });
        });
    }).catch(() => { /* the built page still stands */ });
  });
  if (bar) {
    document.getElementById("pl-prev").addEventListener("click", () => step(-1));
    document.getElementById("pl-next").addEventListener("click", () => step(1));
    const voteNow = (value) => {
      const card = current;
      if (card) vote(card, value).then((v) => { paintBar(); votedOn(card, v); });
    };
    document.getElementById("pl-up").addEventListener("click", () => voteNow(1));
    document.getElementById("pl-down").addEventListener("click", () => voteNow(-1));
    document.getElementById("pl-close").addEventListener("click", () => {
      radioOff();
      loading++;
      audio.pause();
      if (shell) shell.state = null;
      document.getElementById("pl-frame").innerHTML = "";
      bar.hidden = true;
      document.body.classList.remove("player-open");
      if (current) current.classList.remove("playing");
      current = null;
    });

    document.getElementById("au-toggle").addEventListener("click", () => {
      if (!tracks.length) return;
      if (audio.paused) audio.play().catch(() => {}); else audio.pause();
    });
    document.getElementById("au-prev").addEventListener("click", prevTrack);
    document.getElementById("au-next").addEventListener("click", nextTrack);
    // Dragging only moves the bar; the jump happens when you let go.
    seek.addEventListener("input", () => {
      dragging = true;
      document.getElementById("au-at").textContent = clock(Number(seek.value));
      paintTime();
    });
    seek.addEventListener("change", () => {
      dragging = false;
      if (tracks.length) audio.currentTime = Number(seek.value);
    });
    listen("timeupdate", paintTime);
    listen("durationchange", paintTime);
    listen("play", paintToggle);
    listen("pause", paintToggle);
    listen("ended", () => {
      if (!tracks.length) return;
      if (current && current.dataset.single) step(1, true); // a set: one track each, in order
      else nextTrack();
    });
    listen("playing", () => { if (current) delete current.dataset.retried; });
    listen("error", () => {
      // A link that no longer works: fall back to Bandcamp's own player for this release.
      if (tracks.length && current) {
        const code = audio.error ? audio.error.code : "?";
        const card = current, ref = currentRef, at = trackNo, pos = audio.currentTime || 0;
        if (card.dataset.retried === ref) { // fresh links didn't help either
          tracks = [];
          showFrame(ref, "the track wouldn't play (error " + code + ")");
          return;
        }
        card.dataset.retried = ref;
        document.getElementById("au-name").textContent = "Refreshing the link…";
        fetch(worker + "/tracks?fresh=1&ref=" + encodeURIComponent(ref))
          .then((res) => res.json())
          .then((data) => {
            if (current !== card) return;
            if (!data.tracks || !data.tracks.length) { notStreamable(card); return; }
            tracks = data.tracks;
            loadTrack(Math.min(at, tracks.length - 1));
            if (pos > 1) listen("loadedmetadata", () => { audio.currentTime = pos; }, { once: true });
          })
          .catch(() => { tracks = []; showFrame(ref, "the track wouldn't play (error " + code + ")"); });
      }
    });

    // Lock screen and Control Centre buttons on the iPad.
    if ("mediaSession" in nav) {
      const actions = ["play", "pause", "previoustrack", "nexttrack", "seekto"];
      const on = (action, fn) => { try { nav.mediaSession.setActionHandler(action, fn); } catch (e) { /* not supported */ } };
      on("play", () => audio.play().catch(() => {}));
      on("pause", () => audio.pause());
      on("previoustrack", () => tracks.length && prevTrack());
      on("nexttrack", () => (tracks.length ? nextTrack() : step(1)));
      on("seekto", (d) => { if (tracks.length) audio.currentTime = d.seekTime; });
      if (shell) window.addEventListener("pagehide", () => actions.forEach((a) => on(a, null)));
    }
    if (shell) listen("mixswap", mixedIn);
    // Something playing from another page: pick it up here (and a mix that swapped over while the page was changing).
    if (shell && shell.state && audio.src && !audio.ended && (shell.state.tracks || []).length) {
      restorePlaying(shell.state);
      if (shell.mixSwap) mixedIn();
    }
    // The radio's track ended while this page was loading: carry on with the next one.
    else if (shell && audio.ended && radioState()) radioAdvance();
  }

  // --- Sending to friends: 📨 in the player (a record or one track), 📨 Share on a set; 📬 Inbox ----
  const escH = (t) => String(t || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  let whoCache = null;
  const who = () => whoCache || (whoCache = call("/who").catch((e) => { whoCache = null; throw e; }));
  let sendMenu = null;
  // Copies tracks into the set crate quietly, then makes a set of them with one tempo-and-key update.
  async function copyTracksToSet(name, items, button) {
    if (!pin && !(await askPin())) return false;
    const setName = (name || "Shared bag").slice(0, 60);
    const lid = (setName.toLowerCase().normalize("NFD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "set") +
      "-" + Math.random().toString(36).slice(2, 5);
    if (button) button.disabled = true;
    const ids = [];
    try {
      for (const t of items) {
        if (button) button.textContent = "Adding " + (ids.length + 1) + " of " + items.length + "…";
        if (!setItems[t.id]) {
          await call("/set", { method: "POST", body: JSON.stringify(Object.assign({}, t, { quiet: true })) });
          setItems[t.id] = { title: t.title, artist: t.artist, release: t.release, rkey: t.rkey, url: t.url, n: t.n };
        }
        ids.push(t.id);
      }
      const res = await call("/lists", { method: "POST", body: JSON.stringify({ id: lid, name: setName, tracks: ids, run: true }) });
      setLists[lid] = res.list;
      if (button) button.textContent = "✓ In your bags as “" + setName + "”";
      say("Bag made: " + setName + " (" + ids.length + " tracks). Tempo and key come with the next update.");
      return true;
    } catch (e) {
      if (button) { button.disabled = false; button.textContent = "Try again (" + ids.length + " added so far)"; }
      say(e.message === "pin" ? "Your PIN wasn't accepted." : "Couldn't finish: try again.");
      return false;
    }
  }
  // The pop-up: who to send to (any number), what (this track or the whole record), and a note.
  async function openSend(makeItem, anchorBottom, label) {
    if (!worker) return;
    if (!pin && !(await askPin())) return;
    if (!sendMenu) {
      sendMenu = document.createElement("div");
      sendMenu.className = "set-menu send-menu";
      sendMenu.setAttribute("role", "dialog");
      sendMenu.hidden = true;
      sendMenu.addEventListener("click", (ev) => ev.stopPropagation());
      document.body.appendChild(sendMenu);
      document.addEventListener("click", () => { sendMenu.hidden = true; });
    }
    if (!sendMenu.hidden) { sendMenu.hidden = true; return; }
    sendMenu.setAttribute("aria-label", label);
    sendMenu.innerHTML = '<p class="set-menu-head">' + escH(label) + '</p><p class="sub">Loading friends…</p>';
    sendMenu.style.bottom = anchorBottom + "px";
    sendMenu.hidden = false;
    let list;
    try { list = await who(); } catch (e) {
      sendMenu.innerHTML = '<p class="sub">Sending needs the vote server updated (version 9).</p>'; return;
    }
    const choices = makeItem.choices || [];
    sendMenu.innerHTML = '<p class="set-menu-head">' + escH(label) + "</p>" +
      (choices.length > 1 ? '<div class="send-what">' + choices.map((c, i) =>
        `<label class="set-menu-row"><input type="radio" name="send-what" value="${i}"${i === 0 ? " checked" : ""}> ${escH(c.label)}</label>`).join("") + "</div>" : "") +
      (list.people.length ? list.people.map((p) =>
        `<label class="set-menu-row"><input type="checkbox" value="${escH(p.id)}"> ${escH(p.name)}</label>`).join("")
        : '<p class="sub">No one else is on the site yet: add friends in Settings → People.</p>') +
      '<input type="text" class="set-menu-find send-note" maxlength="200" placeholder="Add a note (optional)" aria-label="Note">' +
      '<div class="set-menu-foot">' + (makeItem.item && makeItem.item.url ? '<button type="button" class="btn send-chat">💬 Post in chat</button>' : "") +
      '<button type="button" class="btn send-go">📨 Send</button></div>';
    const chatBtn = sendMenu.querySelector(".send-chat");
    if (chatBtn) chatBtn.addEventListener("click", () => {  // the chat page offers it for the channel you're in
      const pickWhat = sendMenu.querySelector('input[name="send-what"]:checked');
      const item = choices.length ? choices[pickWhat ? Number(pickWhat.value) : 0].item : makeItem.item;
      try { localStorage.setItem("chat-share", JSON.stringify(item)); } catch (e) { /* private mode */ }
      sendMenu.hidden = true;
      location.href = siteRoot + "chat.html";
    });
    sendMenu.querySelector(".send-go").addEventListener("click", async () => {
      const to = Array.from(sendMenu.querySelectorAll('input[type="checkbox"]:checked')).map((x) => x.value);
      if (!to.length) { say("Tick who to send it to."); return; }
      const pickWhat = sendMenu.querySelector('input[name="send-what"]:checked');
      const item = choices.length ? choices[pickWhat ? Number(pickWhat.value) : 0].item : makeItem.item;
      const note = sendMenu.querySelector(".send-note").value.trim();
      const names = to.map((id) => (list.people.find((p) => p.id === id) || {}).name || id);
      try {
        for (const t of to) await call("/send", { method: "POST", body: JSON.stringify({ to: t, item, note }) });
        sendMenu.hidden = true;
        say("Sent to " + names.join(", ") + ".");
      } catch (e) { say("Couldn't send that: " + (e.message === "pin" ? "your PIN wasn't accepted." : "try again.")); }
    });
  }
  // 📨 in the player: the record playing, or just the track playing on it.
  const sendBtn = document.getElementById("pl-send");
  function paintSend() { if (sendBtn) sendBtn.hidden = !worker || !current || !currentRef; }
  if (sendBtn) {
    setInterval(paintSend, 1000);
    sendBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!current) return;
      const link = current.querySelector("a.btn.bc");
      const img = current.querySelector(".art img");
      const base = { ref: currentRef, key: current.dataset.key || "", title: document.getElementById("pl-title").textContent,
        artist: document.getElementById("pl-artist").textContent, art: img ? img.src : "", url: link ? link.href : (current.dataset.url || "") };
      const rec = Object.assign({ kind: "release" }, base);
      const choices = [];
      if (tracks.length > 1 && tracks[trackNo]) {
        choices.push({ label: "This track: " + tracks[trackNo].title, item: Object.assign({ kind: "track", n: trackNo, track: tracks[trackNo].title }, base) });
        choices.push({ label: "The whole record", item: rec });
      }
      openSend({ item: rec, choices }, (bar ? bar.offsetHeight + 8 : 80), "Send “" + base.title + "” to…");
    });
  }
  // 📬 on the menu: how many new things are waiting.
  function paintInboxCount(box) {
    const n = (box.items || []).filter((x) => !box.seen || x.at > box.seen).length;
    document.querySelectorAll(".nav-inbox .nav-count").forEach((c) => { c.hidden = !n; c.textContent = String(n); });
  }
  if (worker && pin && !document.querySelector("main.inbox")) call("/inbox").then(paintInboxCount).catch(() => {});
  // The Inbox page.
  const inboxList = document.getElementById("inbox-list");
  if (inboxList) {
    const ago = (at) => {
      const m = (Date.now() - Date.parse(at)) / 60000;
      return m < 2 ? "just now" : m < 60 ? Math.round(m) + " min ago" : m < 1440 ? Math.round(m / 60) + " h ago" : Math.round(m / 1440) + " days ago";
    };
    const from = (x) => `<p class="sent-from">From <strong>${escH(x.from)}</strong> · ${ago(x.at)}${x.note ? ` · “${escH(x.note)}”` : ""}</p>`;
    function renderInbox(box) {
      paintInboxCount({ items: [], seen: "" });
      const items = box.items || [];
      if (!items.length) { inboxList.innerHTML = '<p class="none">Nothing yet. When a friend sends you a record, track or record bag, it shows here.</p>'; return; }
      inboxList.innerHTML = "";
      const made = [];
      items.forEach((x) => {
        const it = x.item, isNew = !box.seen || x.at > box.seen;
        const el = document.createElement("article");
        if (it.kind === "set") {
          el.className = "card sent-set" + (isNew ? " new" : "");
          el.innerHTML = `<div class="body"><h3>🎛 ${escH(it.name)}</h3><p class="meta">A record bag of ${it.tracks.length} tracks</p>${from(x)}
            <ol class="sent-tracks">${it.tracks.slice(0, 8).map((t) => `<li>${escH(t.title)} · ${escH(t.artist)}</li>`).join("")}${it.tracks.length > 8 ? `<li class="sub">and ${it.tracks.length - 8} more</li>` : ""}</ol>
            <div class="links"><button type="button" class="btn sent-copy">+ Copy to my bags</button><button type="button" class="btn sent-remove">Remove</button></div></div>`;
          el.querySelector(".sent-copy").addEventListener("click", (e) => copyTracksToSet(it.name, it.tracks, e.currentTarget));
        } else {
          el.className = "card" + (isNew ? " new" : "");
          el.dataset.key = it.key || "";
          if (/^https:\/\/[^/]+\/(album|track)\//.test(it.url || "")) el.dataset.found = it.url;
          el.dataset.url = it.url || "";
          el.dataset.release = it.title || "";
          if (it.kind === "track") { el.dataset.track = String(it.n || 0); el.dataset.single = "1"; }
          el.innerHTML = `<div class="art">${it.art ? `<img src="${escH(it.art)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '<div class="noart" aria-hidden="true">♪</div>'}</div>
            <div class="body"><h3>${escH(it.kind === "track" ? it.track : it.title)}</h3><p class="artist">${escH(it.artist)}</p>
            <p class="meta">${it.kind === "track" ? "Track from " + escH(it.title) : "Record"}</p>${from(x)}
            <div class="links"><button type="button" class="btn play" data-player="${escH(it.ref)}" aria-label="Play">▶ Play</button>
            ${it.url ? `<a class="btn bc" href="${escH(it.url)}" target="_blank" rel="noopener">Bandcamp</a>` : ""}
            <button type="button" class="btn sent-remove">Remove</button></div>
            ${it.key ? '<div class="vote" role="group" aria-label="Rate this release"><button type="button" data-vote="1" aria-label="Thumbs up" aria-pressed="false">👍</button><button type="button" data-vote="-1" aria-label="Thumbs down" aria-pressed="false">👎</button></div>' : ""}</div>`;
          paint(el);
          el.querySelectorAll(".vote button").forEach((b) =>
            b.addEventListener("click", () => vote(el, Number(b.dataset.vote)).then((v) => votedOn(el, v))));
          made.push(el);
        }
        el.querySelector(".sent-remove").addEventListener("click", () => {
          call("/inbox", { method: "POST", body: JSON.stringify({ remove: x.id }) }).then((b) => { box.items = b.items; renderInbox(box); }).catch(() => say("Couldn't remove that."));
        });
        inboxList.appendChild(el);
      });
      registerCards(made);
    }
    if (!worker || !pin) {
      inboxList.innerHTML = '<p class="none">Sign in first: tap here to enter your PIN.</p>';
      inboxList.firstChild.addEventListener("click", () => askPin().then((ok) => { if (ok) location.reload(); }));
    } else {
      call("/inbox").then((box) => {
        renderInbox(box);
        call("/inbox", { method: "POST", body: JSON.stringify({ seen: true }) }).catch(() => {}); // they're read now
      }).catch(() => { inboxList.innerHTML = '<p class="none">The Inbox needs the vote server updated (version 9).</p>'; });
    }
  }

  // --- Set crate page ----------------------------------------------------
  // "All saved tracks" is the crate; named sets are ordered lists picked from it.
  const setList = document.getElementById("set-list");
  if (setList) {
    let analysis = {};
    const el = (tag, cls, text) => {
      const e = document.createElement(tag);
      if (cls) e.className = cls;
      if (text !== undefined) e.textContent = text;
      return e;
    };
    const button = (cls, text, fn) => { const x = el("button", "btn " + cls, text); x.type = "button"; x.addEventListener("click", fn); return x; };
    const camelotOrder = (c) => (c ? parseInt(c, 10) * 2 + (c.endsWith("B") ? 1 : 0) : 999);
    const price = (s) => { const m = /([£€$])\s?([\d.]+)/.exec(s || ""); return m ? [m[1], Number(m[2])] : null; };
    const a = (id) => analysis[id] || {};
    const save = (id, fields) => call("/set", { method: "POST", body: JSON.stringify(Object.assign({ id: id }, fields)) })
      .then((r) => { setItems[id] = r.item; renderSet(); })
      .catch(() => say("Couldn't save that — try again."));
    const pick = document.getElementById("set-pick");
    const sortBox = document.getElementById("set-sort").closest("label");

    // Keys mix on the Camelot wheel: the same key, its relative (8A/8B), or one step round (8A/9A).
    function keysMix(c1, c2) {
      const n1 = parseInt(c1, 10), n2 = parseInt(c2, 10);
      const step = Math.min((n1 - n2 + 12) % 12, (n2 - n1 + 12) % 12);
      return step === 0 || (step === 1 && c1.slice(-1) === c2.slice(-1));
    }
    // Crate tracks that would mix after this one: within 6% tempo and with a key that fits.
    function mixesFor(id) {
      const p = a(id);
      if (!p.bpm || !p.camelot) return null;
      return crateIds()
        .filter((x) => x !== id && a(x).bpm && a(x).camelot && keysMix(p.camelot, a(x).camelot))
        .map((x) => ({ x: x, d: (a(x).bpm - p.bpm) / p.bpm }))
        .filter((o) => Math.abs(o.d) <= 0.06)
        .sort((m, n) => Math.abs(m.d) - Math.abs(n.d))
        .slice(0, 8);
    }
    function toggleMixes(c, id, listId) {
      const open = c.querySelector(".mixes");
      if (open) { open.remove(); return; }
      const box = el("div", "mixes");
      const found = mixesFor(id);
      if (!found) box.appendChild(el("p", "none", "Tempo and key aren't in yet for this track."));
      else if (!found.length) box.appendChild(el("p", "none", "Nothing in your crate mixes neatly after this one yet (within 6% tempo and a matching key)."));
      else {
        box.appendChild(el("p", "mix-head", "Mixes well after this:"));
        const minis = [];
        found.forEach(({ x, d }) => {
          const item = setItems[x], info = a(x);
          const row = el("div", "card mini");
          Object.assign(row.dataset, { key: item.rkey || "", track: String(item.n || 0), url: item.url || "",
            release: item.release || "", single: "1", mini: "1" });
          const play = el("button", "btn play", "▶");
          play.type = "button";
          play.dataset.player = x.split(":").slice(0, 3).join(":");
          play.setAttribute("aria-label", "Play " + item.title);
          const names = el("div", "mini-names");
          names.appendChild(el("h3", "", item.title));
          names.appendChild(el("p", "artist", item.artist));
          const dj = el("span", "mini-dj", Math.round(info.bpm) + " BPM (" + (d >= 0 ? "+" : "") + Math.round(d * 100) + "%) · " + keyName(info.camelot));
          row.append(play, names, dj);
          if (listId) {
            row.appendChild(button("next", "Put next", () => {
              const t = setLists[listId].tracks.filter((y) => setItems[y] && y !== x);
              t.splice(t.indexOf(id) + 1, 0, x);
              saveList(listId, { tracks: t }).then(() => say("“" + item.title + "” now comes after “" + setItems[id].title + "”"));
            }));
          }
          box.appendChild(row);
          minis.push(row);
        });
        registerCards(minis);
      }
      c.querySelector(".body").appendChild(box);
    }

    // How two tracks mix: tempo change and whether the keys sit together on the Camelot wheel.
    function mixNote(x, y) {
      const p = a(x), q = a(y);
      if (!p.bpm || !q.bpm) return "";
      const d = Math.round(q.bpm - p.bpm);
      const parts = [(d > 0 ? "+" : "") + d + " BPM" + (Math.abs(q.bpm - p.bpm) / p.bpm > 0.06 ? " (big jump)" : "")];
      const fits = keysMix(p.camelot, q.camelot);
      parts.push(keyName(p.camelot) + " → " + keyName(q.camelot) + (fits ? " ✓ keys mix" : " ✗ key clash"));
      return parts.join(" · ");
    }

    function paintPick() {
      const keep = currentList();
      pick.innerHTML = "";
      mergeShared();
      pick.appendChild(new Option("All saved tracks (" + crateIds().length + ")", ""));
      Object.entries(setLists).sort((x, y) => x[1].name.localeCompare(y[1].name))
        .forEach(([id, l]) => pick.appendChild(new Option((l.shared ? "👥 " : "") + l.name + " (" + l.tracks.filter((t) => setItems[t]).length + ")", id)));
      pick.value = setLists[keep] ? keep : "";
      const inList = Boolean(pick.value);
      ["set-rename", "set-delete", "set-share", "set-collab"].forEach((x) => { const b = document.getElementById(x); if (b) b.hidden = !inList; });
      // A shared set: who's in it and who changed it last; "Delete" leaves it unless you started it.
      const l = setLists[pick.value], whoBox = document.getElementById("set-who");
      if (whoBox) {
        whoBox.hidden = !(l && l.shared);
        if (l && l.shared) whoBox.textContent = "👥 Shared: " + l.members.map((m) => m.name).join(", ") + (l.edited ? " · last change by " + l.edited.by : "");
      }
      const del = document.getElementById("set-delete"), collab = document.getElementById("set-collab");
      if (del) del.textContent = l && l.shared && !l.mine ? "Leave bag" : "Delete bag";
      if (collab) { collab.textContent = l && l.shared ? "👥 Who's in it" : "👥 Make it shared"; if (l && l.shared && !l.mine) collab.hidden = true; }
      sortBox.hidden = inList;
    }

    // 📨 Share: send a copy of the chosen set to friends (they can copy it into their own sets).
    const shareBtn = document.getElementById("set-share");
    if (shareBtn) shareBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const lid = pick.value, l = setLists[lid];
      if (!l) return;
      const tracks = l.tracks.filter((t) => setItems[t]).map((t) => {
        const x = setItems[t];
        return { id: t, title: x.title || "", artist: x.artist || "", release: x.release || "", rkey: x.rkey || "", url: x.url || "", n: x.n || 0 };
      });
      if (!tracks.length) { say("This bag is empty."); return; }
      openSend({ item: { kind: "set", name: l.name, tracks } }, 24, "Share “" + l.name + "” with…");
    });

    // 👥 Make it shared / Who's in it: tick friends who can edit this set with you.
    const collabBtn = document.getElementById("set-collab");
    if (collabBtn) collabBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const lid = pick.value, l = setLists[lid];
      if (!l) return;
      let list;
      try { list = await who(); } catch (err) { say("Shared bags need the vote server updated (version 10)."); return; }
      if (!list.people.length) { say("No one else is on the site yet: add friends in Settings → People."); return; }
      const now = new Set((l.members || []).map((m) => m.id));
      const box = document.createElement("div");
      box.className = "set-menu collab-menu";
      box.setAttribute("role", "dialog");
      box.style.bottom = "24px";
      box.innerHTML = '<p class="set-menu-head">' + (l.shared ? "Who can edit “" : "Share “") + escH(l.name) + '” with…</p>' +
        list.people.map((p) => `<label class="set-menu-row"><input type="checkbox" value="${escH(p.id)}"${now.has(p.id) ? " checked" : ""}> ${escH(p.name)}</label>`).join("") +
        '<p class="sub">They see it in their Record bags and Decks, and can add, move and take out tracks.</p>' +
        '<div class="set-menu-foot"><button type="button" class="btn collab-go">' + (l.shared ? "Save" : "👥 Share it") + '</button><button type="button" class="btn collab-no">Cancel</button></div>';
      box.addEventListener("click", (ev) => ev.stopPropagation());
      document.body.appendChild(box);
      const close = () => box.remove();
      box.querySelector(".collab-no").addEventListener("click", close);
      setTimeout(() => document.addEventListener("click", close, { once: true }), 0);
      box.querySelector(".collab-go").addEventListener("click", async () => {
        const members = Array.from(box.querySelectorAll("input:checked")).map((x) => x.value);
        if (!l.shared && !members.length) { say("Tick who to share it with."); return; }
        try {
          const r = await call("/share-set", { method: "POST", body: JSON.stringify({ id: lid, members }) });
          if (r.id !== lid) delete setLists[lid];
          setLists[r.id] = r.list;
          try { localStorage.setItem("set-list", r.id); } catch (err) { /* private mode */ }
          close();
          renderSet();
          pick.value = r.id; renderSet();
          say(l.shared ? "Saved who's in it." : "Shared: " + members.map((m) => (list.people.find((p) => p.id === m) || {}).name || m).join(", ") + " can edit it now.");
        } catch (err) { say("Couldn't share it: try again."); }
      });
    });

    function saveList(id, fields) {
      return call("/lists", { method: "POST", body: JSON.stringify(Object.assign({ id: id }, fields)) })
        .then((r) => { setLists[id] = r.list; renderSet(); })
        .catch(() => say("Couldn't save the bag — has the vote server been updated?"));
    }

    // A new order for the tracks showing; tracks hidden by the filter keep their places.
    function reorder(listId, shownOrder) {
      const all = setLists[listId].tracks.filter((x) => setItems[x]);
      const shown = new Set(shownOrder), next = shownOrder.slice();
      const tracks = all.map((x) => (shown.has(x) ? next.shift() : x));
      if (tracks.join() === all.join()) return;
      saveList(listId, { tracks: tracks });
    }

    // Dragging a track by its ☰ grip: the card moves through the list as you go (the mix notes
    // between tracks hide meanwhile), and the page scrolls by itself near the top or bottom.
    function dragTrack(e, grip, c, listId) {
      e.preventDefault();
      const who = e.pointerId; // follow this finger, even over the player bar below the page
      const hold = () => { try { grip.setPointerCapture(who); } catch (err) { /* finger already up */ } };
      hold();
      const before = c.getBoundingClientRect().top;
      setList.classList.add("sorting");
      c.classList.add("dragging");
      window.scrollBy(0, c.getBoundingClientRect().top - before); // keep it under the finger
      const start = Array.from(setList.querySelectorAll(".set-item")).map((x) => x.dataset.id).join();
      let x = e.clientX, y = e.clientY, raf = 0;
      const renumber = () => setList.querySelectorAll(".set-item").forEach((k, i) => {
        const n = k.querySelector(".set-pos"); if (n) n.textContent = String(i + 1);
      });
      const place = () => {
        c.style.pointerEvents = "none";
        const under = document.elementFromPoint(x, Math.max(10, Math.min(window.innerHeight - 10, y)));
        c.style.pointerEvents = "";
        const t = under && under.closest(".set-item");
        if (!t || t === c || t.parentNode !== setList) return;
        const cards = Array.from(setList.querySelectorAll(".set-item"));
        setList.insertBefore(c, cards.indexOf(t) < cards.indexOf(c) ? t : t.nextSibling);
        hold(); // moving the card drops the browser's hold on the finger
        renumber();
      };
      const tick = () => {
        const edge = 80, h = window.innerHeight;
        const v = y < edge ? -(edge - y) / 3 : y > h - edge ? Math.min(40, (y - (h - edge)) / 3) : 0;
        if (v) { window.scrollBy(0, v); place(); }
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
        c.classList.remove("dragging");
        setList.classList.remove("sorting");
        const order = Array.from(setList.querySelectorAll(".set-item")).map((k) => k.dataset.id);
        if (order.join() !== start) reorder(listId, order);
        else renderSet();
      };
      window.addEventListener("pointermove", move, { passive: false });
      window.addEventListener("pointerup", end);
      window.addEventListener("pointercancel", end);
    }

    function card(id, listId, pos, count) {
      const item = setItems[id], info = a(id);
      const c = el("article", "card set-item");
      c.dataset.key = item.rkey || "";
      c.dataset.track = String(item.n || 0);
      c.dataset.url = item.url || "";
      c.dataset.release = item.release || "";
      c.dataset.single = "1"; // plays just this track, then the next card
      const art = el("div", "art");
      if (info.art) {
        const img = el("img");
        img.src = info.art; img.alt = ""; img.loading = "lazy"; img.referrerPolicy = "no-referrer";
        art.appendChild(img);
      } else art.appendChild(el("div", "noart", "♪"));
      c.appendChild(art);
      const body = el("div", "body");
      const head = el("div", "set-head");
      c.dataset.id = id;
      if (listId) {
        // ☰ grip: hold and drag to move the track (only the grip drags, so the card still scrolls the page).
        const grip = el("button", "set-grip", "☰");
        grip.type = "button"; grip.setAttribute("aria-label", "Drag to move");
        grip.addEventListener("pointerdown", (e) => dragTrack(e, grip, c, listId));
        head.appendChild(grip);
        // The number: tap it to send the track to another place.
        const num = el("button", "set-pos", String(pos + 1));
        num.type = "button"; num.title = "Tap to move this track to another place";
        num.addEventListener("click", () => {
          const shown = Array.from(setList.querySelectorAll(".set-item")).map((x) => x.dataset.id);
          const to = parseInt(prompt("Move “" + item.title + "” to place (1 to " + shown.length + "):", String(pos + 1)), 10);
          if (!to || to === pos + 1) return;
          const order = shown.filter((x) => x !== id);
          order.splice(Math.max(0, Math.min(order.length, to - 1)), 0, id);
          reorder(listId, order);
        });
        head.appendChild(num);
      }
      const names = el("div", "set-names");
      names.appendChild(el("h3", "", item.title));
      names.appendChild(el("p", "artist", item.artist));
      head.appendChild(names);
      body.appendChild(head);
      const shl = listId && setLists[listId] && setLists[listId].shared ? setLists[listId] : null;
      const addedBy = shl && shl.items && shl.items[id] ? shl.items[id].by : "";
      body.appendChild(el("p", "meta", "from " + (item.release || "") + (addedBy ? " · added by " + addedBy : "")));
      body.appendChild(el("p", "dj", info.bpm ? Math.round(info.bpm) + " BPM · " + keyName(info.camelot)
        : "Tempo and key: at the next hourly update"));
      const formats = [info.digital ? "Digital " + info.digital : ""].concat(info.formats || []).filter(Boolean);
      if (formats.length) body.appendChild(el("p", "buy", formats.join(" · ")));
      const links = el("div", "links");
      const playBtn = el("button", "btn play", "▶ Play");
      playBtn.type = "button";
      playBtn.dataset.player = id.split(":").slice(0, 3).join(":");
      links.appendChild(playBtn);
      if (item.url) {
        const buy = el("a", "btn bc", item.bought ? "Bandcamp" : "Buy on Bandcamp");
        buy.href = item.url; buy.target = "_blank"; buy.rel = "noopener";
        links.appendChild(buy);
      }
      links.appendChild(button("mixes-btn", "Mixes with…", () => toggleMixes(c, id, listId)));
      body.appendChild(links);

      const row = el("div", "set-row");
      if (listId) {
        const move = (by) => {
          const t = setLists[listId].tracks.filter((x) => setItems[x]);
          const i = t.indexOf(id), j = i + by;
          if (j < 0 || j >= t.length) return;
          [t[i], t[j]] = [t[j], t[i]];
          saveList(listId, { tracks: t });
        };
        const up = button("move", "↑", () => move(-1)); up.disabled = pos === 0; up.setAttribute("aria-label", "Move up");
        const down = button("move", "↓", () => move(1)); down.disabled = pos === count - 1; down.setAttribute("aria-label", "Move down");
        row.append(up, down, button("remove", "Take out of bag",
          () => saveList(listId, { tracks: setLists[listId].tracks.filter((x) => x !== id) })));
      } else {
        const add = el("select", "add-to");
        add.appendChild(new Option("Add to a bag…", ""));
        Object.entries(setLists).forEach(([lid, l]) => add.appendChild(new Option((l.tracks.includes(id) ? "✓ " : "") + l.name, lid)));
        add.addEventListener("change", () => {
          const lid = add.value;
          if (!lid) return;
          const t = setLists[lid].tracks;
          saveList(lid, { tracks: t.includes(id) ? t.filter((x) => x !== id) : t.concat([id]) })
            .then(() => say((t.includes(id) ? "Taken out of " : "Added to ") + setLists[lid].name));
        });
        row.appendChild(add);
        const bought = el("label", "bought");
        const tick = el("input");
        tick.type = "checkbox";
        tick.checked = Boolean(item.bought);
        tick.addEventListener("change", () => save(id, { bought: tick.checked }));
        bought.append(tick, " Bought");
        row.appendChild(bought);
      }
      const note = el("input", "note");
      note.type = "text";
      note.maxLength = 200;
      note.placeholder = "Note, e.g. opener, into the dub";
      note.value = item.note || "";
      if (item._shared) { note.disabled = true; note.placeholder = "A friend's track: + Bag it to keep it in your crate"; }
      else note.addEventListener("change", () => save(id, { note: note.value }));
      row.appendChild(note);
      if (!listId) {
        row.appendChild(button("remove", "Remove", () => call("/set", { method: "POST", body: JSON.stringify({ id: id, remove: true }) })
          .then(() => { delete setItems[id]; renderSet(); paintSetButton(); }).catch(() => say("Couldn't remove that."))));
      }
      body.appendChild(row);
      c.appendChild(body);
      return c;
    }

    renderSet = () => {
      paintPick();
      const listId = pick.value;
      const sort = document.getElementById("set-sort").value;
      const show = document.getElementById("set-show").value;
      let ids;
      if (listId) ids = setLists[listId].tracks.filter((x) => setItems[x]);
      else {
        ids = crateIds();
        if (sort === "bpm") ids.sort((x, y) => (a(x).bpm || 999) - (a(y).bpm || 999));
        else if (sort === "key") ids.sort((x, y) => camelotOrder(a(x).camelot) - camelotOrder(a(y).camelot) || (a(x).bpm || 0) - (a(y).bpm || 0));
        else ids.sort((x, y) => (setItems[y].at || "").localeCompare(setItems[x].at || ""));
      }
      const toBuy = ids.filter((id) => !setItems[id].bought);
      const sums = {};
      toBuy.forEach((id) => { const p = price(a(id).digital); if (p) sums[p[0]] = (sums[p[0]] || 0) + p[1]; });
      const mins = ids.reduce((t, id) => t + (a(id).seconds || 0), 0) / 60;
      document.getElementById("set-total").textContent = ids.length + " tracks" + (mins ? " · about " + Math.round(mins) + " min" : "") +
        " · " + toBuy.length + " to buy" +
        (Object.keys(sums).length ? " (about " + Object.entries(sums).map(([c, v]) => c + v.toFixed(2)).join(" + ") + ")" : "");
      if (show === "tobuy") ids = toBuy;
      if (show === "bought") ids = ids.filter((id) => setItems[id].bought);
      setList.innerHTML = "";
      setList.classList.toggle("ordered", Boolean(listId));
      if (!ids.length) {
        const msg = !pin ? "Tap here to enter your PIN and see your record bags."
          : listId ? "This bag is empty: go to All saved tracks and use “Add to a bag…”, or tap + Bag in the player while this bag is chosen."
          : crateIds().length ? "Nothing here with this filter."
          : "Empty so far: play a Bandcamp record and tap + Bag on the track you want.";
        setList.appendChild(el("p", "none", msg));
        if (!pin) setList.firstChild.addEventListener("click", () => askPin());
      }
      const made = [];
      ids.forEach((id, i) => {
        if (listId && i > 0) {
          const note = mixNote(ids[i - 1], id);
          if (note) setList.appendChild(el("p", "mix-note" + (/✗|big jump/.test(note) ? " warn" : ""), note));
        }
        const c = card(id, listId, i, ids.length);
        setList.appendChild(c);
        made.push(c);
      });
      registerCards(made);
    };

    pick.addEventListener("change", () => { localStorage.setItem("set-list", pick.value); renderSet(); });
    ["set-sort", "set-show"].forEach((x) => document.getElementById(x).addEventListener("change", renderSet));
    document.getElementById("set-new").addEventListener("click", async () => {
      if (!pin && !(await askPin())) return;
      const name = (prompt("Name for the new record bag (e.g. Warm-up, Peak time):") || "").trim();
      if (!name) return;
      const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) + "-" + Math.random().toString(36).slice(2, 6);
      await saveList(id, { name: name, tracks: [] });
      localStorage.setItem("set-list", id);
      renderSet();
      say("Made “" + name + "”. Tap + Bag in the player to put tracks in it.");
    });
    document.getElementById("set-rename").addEventListener("click", () => {
      const id = pick.value;
      const name = (prompt("New name:", setLists[id].name) || "").trim();
      if (name) saveList(id, { name: name });
    });
    document.getElementById("set-delete").addEventListener("click", () => {
      const id = pick.value, l = setLists[id];
      const q = !l.shared ? "Delete the bag “" + l.name + "”? The tracks stay in your crate."
        : l.mine ? "Delete the shared bag “" + l.name + "” for everyone in it?" : "Leave the shared bag “" + l.name + "”? It carries on for the others.";
      if (!confirm(q)) return;
      call("/lists", { method: "POST", body: JSON.stringify({ id: id, remove: true }) })
        .then(() => { delete setLists[id]; localStorage.setItem("set-list", ""); renderSet(); });
    });
    document.getElementById("set-play").addEventListener("click", () => playIn(setList));
    fetch("set-data.json?v=" + Date.now()).then((r) => (r.ok ? r.json() : {})).then((d) => { analysis = d; renderSet(); })
      .catch(() => renderSet());
  }

  // --- Record page (release.html?k=<key>) ---------------------------------
  const record = document.getElementById("record");
  if (record) {
    const key = new URLSearchParams(location.search).get("k") || "";
    const el = (tag, cls, text) => {
      const e = document.createElement(tag);
      if (cls) e.className = cls;
      if (text !== undefined && text !== null) e.textContent = text;
      return e;
    };
    const link = (href, cls, text) => {
      const a = el("a", cls, text);
      a.href = href;
      if (/^https?:/.test(href)) { a.target = "_blank"; a.rel = "noopener"; }
      return a;
    };
    const clock2 = (t) => Math.floor(t / 60) + ":" + String(Math.floor(t % 60)).padStart(2, "0");
    fetch("data/r/" + encodeURIComponent(key.slice(-2)) + ".json").then((res) => res.json()).then((all) => {
      const r = all[key];
      record.innerHTML = "";
      if (!r) { record.appendChild(el("p", "none", "That record isn't on the weekly pages any more.")); return; }
      document.title = r.title + " — " + r.artist;
      const card = el("article", "card record-card");
      card.dataset.key = key;
      card.dataset.release = r.title || "";
      const art = el("div", "art");
      if (r.art) { const img = el("img"); img.src = r.art.replace(/_(9|2)\.jpg$/, "_10.jpg"); img.alt = ""; img.referrerPolicy = "no-referrer"; art.appendChild(img); }
      card.appendChild(art);
      const body = el("div", "body");
      body.appendChild(el("h3", "", r.title));
      body.appendChild(el("p", "artist", r.artist));
      const meta = el("p", "meta");
      if (r.label) meta.appendChild(r.label_page ? link(r.label_page, "label-link", r.label) : el("span", "", r.label));
      else meta.append("Self-released");
      meta.append(" · " + (r.city || "UK") + (r.date ? " · " + r.date : ""));
      body.appendChild(meta);
      const notes = [];
      if (r.radio && r.radio.length) notes.push("Played on the radio by " + r.radio.join(" & "));
      if (r.shop) notes.push((r.shop.pick ? "Pick of the week at " : "New in at ") + r.shop.names.join(" & "));
      if (r.crate) notes.push("Reissues & label digs");
      notes.push("On the " + r.week + " weekly page, under " + r.section);
      body.appendChild(el("p", "record-notes", notes.join(" · ")));
      if (r.shop && r.shop.review) {
        const review = el("blockquote", "shop-review", r.shop.review + (r.shop.review.length >= 400 ? "…" : ""));
        if (r.shop.url) { review.append(" "); review.appendChild(link(r.shop.url, "", "Read it at " + r.shop.names[0])); }
        body.appendChild(review);
      }
      if (r.tags.length) {
        const tags = el("ul", "tags");
        r.tags.forEach((t) => tags.appendChild(el("li", "", t)));
        body.appendChild(tags);
      }
      const links = el("div", "links");
      if (r.player) {
        const p = el("button", "btn play", "▶ Play");
        p.type = "button";
        p.dataset.player = r.player;
        links.appendChild(p);
      }
      if (r.player && r.player.startsWith("bc:") && worker) {
        const rb = el("button", "btn", "🎧 My Selector: play from this");
        rb.type = "button";
        rb.title = "Play this record, then your likes that sit close to it in tempo and key";
        rb.addEventListener("click", () => radioStart("", { k: key, n: -1, title: "", rt: r.title, a: r.artist, l: r.label || "",
          art: r.art || "", p: r.player, tags: r.tags || [], bpm: null, cam: null }));
        links.appendChild(rb);
      }
      if (r.bandcamp) links.appendChild(link(r.bandcamp, "btn bc", "Bandcamp"));
      if (r.discogs) links.appendChild(link(r.discogs, "btn dg", "Discogs"));
      if (r.spotify) links.appendChild(link(r.spotify, "btn sp", "Spotify"));
      body.appendChild(links);
      const voteBox = el("div", "vote");
      voteBox.setAttribute("role", "group");
      [[1, "👍", "Thumbs up"], [-1, "👎", "Thumbs down"]].forEach(([v, face, label]) => {
        const b = el("button", "", face);
        b.type = "button";
        b.dataset.vote = String(v);
        b.setAttribute("aria-label", label);
        b.addEventListener("click", () => vote(card, v));
        voteBox.appendChild(b);
      });
      body.appendChild(voteBox);
      if (r.save) {
        const [skey, sname, surl, skind] = r.save;
        const sb = el("button", "save");
        sb.type = "button";
        Object.assign(sb.dataset, { saveKey: skey, saveName: sname, saveUrl: surl, saveKind: skind });
        sb.addEventListener("click", () => toggleSave(sb));
        saveButtons.push(sb);
        body.appendChild(sb);
        paintSaves();
      }
      const listBox = el("section", "tracklist");
      body.appendChild(listBox);
      card.appendChild(body);
      record.appendChild(card);
      cards.push(card);
      paint(card);
      registerCards([card]);

      if (!r.player || !r.player.startsWith("bc:") || !worker) {
        if (r.player) listBox.appendChild(el("p", "none", "Tracklist: press ▶ Play to open it in Spotify's player."));
        return;
      }
      listBox.appendChild(el("p", "none", "Loading the tracklist…"));
      fetch(worker + "/tracks?ref=" + encodeURIComponent(r.player)).then((res) => res.json()).then((data) => {
        listBox.innerHTML = "";
        listBox.appendChild(el("h2", "", "Tracks"));
        const ol = el("ol", "tracks");
        (data.tracks || []).forEach((t, i) => {
          const li = el("li");
          const play = el("button", "btn play", "▶");
          play.type = "button";
          play.setAttribute("aria-label", "Play " + t.title);
          play.addEventListener("click", () => playAt(card, i));
          const name = el("span", "t-name", t.title + (t.artist && t.artist !== r.artist ? " — " + t.artist : ""));
          const len = el("span", "t-len", t.duration ? clock2(t.duration) : "");
          const add = el("button", "btn t-set");
          add.type = "button";
          const id = r.player + ":" + i;
          const paintAdd = () => { add.textContent = setItems[id] ? "✓ In set" : "+ Bag"; };
          paintAdd();
          add.addEventListener("click", async () => {
            if (!pin && !(await askPin())) return;
            try {
              if (setItems[id]) {
                await call("/set", { method: "POST", body: JSON.stringify({ id: id, remove: true }) });
                delete setItems[id];
              } else {
                const res = await call("/set", { method: "POST", body: JSON.stringify({ id: id, title: t.title,
                  artist: t.artist || r.artist, release: r.title, rkey: key, url: data.link || r.bandcamp || "", n: i }) });
                setItems[id] = res.item;
              }
              paintAdd();
              paintSetButton();
            } catch (e) { say("Couldn't change your crate — try again."); }
          });
          li.append(play, name, len, add);
          ol.appendChild(li);
        });
        listBox.appendChild(ol);
        if (data.formats && data.formats.length) {
          listBox.appendChild(el("p", "formats", "Formats: Digital, " + data.formats.join(", ")));
        }
        if (data.link || r.bandcamp) listBox.appendChild(link(data.link || r.bandcamp, "btn bc", "Buy on Bandcamp"));
      }).catch(() => { listBox.innerHTML = ""; listBox.appendChild(el("p", "none", "Couldn't load the tracklist.")); });
    }).catch(() => { record.innerHTML = '<p class="none">Couldn\'t load this record.</p>'; });
  }

  // Labels page: find a label by name.
  const search = document.getElementById("label-search");
  if (search) {
    search.addEventListener("input", () => {
      const q = search.value.trim().toLowerCase();
      document.querySelectorAll(".label-list li[data-name]").forEach((li) => {
        li.hidden = Boolean(q) && !li.dataset.name.includes(q);
      });
    });
  }

  // --- Save label / artist ---------------------------------------------
  const saved = {};
  const saveButtons = Array.from(document.querySelectorAll("button.save"));

  function paintSaves() {
    saveButtons.forEach((b) => {
      const on = Boolean(saved[b.dataset.saveKey]);
      b.setAttribute("aria-pressed", String(on));
      b.innerHTML = '<span class="star" aria-hidden="true">' + (on ? "★" : "☆") + "</span> " +
        (on ? "Saved " : "Save ") + b.dataset.saveKind;
    });
  }

  async function toggleSave(b) {
    if (!worker) { say("Saving isn't set up yet."); return; }
    if (!pin && !(await askPin())) return;
    const key = b.dataset.saveKey;
    const on = !saved[key];
    const same = saveButtons.filter((x) => x.dataset.saveKey === key);
    same.forEach((x) => (x.disabled = true));
    try {
      await call("/save", { method: "POST", body: JSON.stringify({
        key: key, name: b.dataset.saveName, url: b.dataset.saveUrl, kind: b.dataset.saveKind, save: on }) });
      if (on) saved[key] = { name: b.dataset.saveName, url: b.dataset.saveUrl, kind: b.dataset.saveKind };
      else delete saved[key];
      paintSaves();
      say(on ? "Saved " + b.dataset.saveName + " — it'll be checked every week" : "Removed " + b.dataset.saveName);
    } catch (e) {
      if (e.message === "pin") { pin = null; say("PIN needed again — tap again to enter it."); }
      else say("Couldn't save that — try again.");
    } finally {
      same.forEach((x) => (x.disabled = false));
    }
  }
  saveButtons.forEach((b) => b.addEventListener("click", () => toggleSave(b)));

  // The Labels page's "Following" list: a Remove button on each label, and Follow again on ones stopped.
  const unfollowed = {};
  function paintFollowing() {
    document.querySelectorAll("li[data-follow-key]").forEach((li) => {
      const k = li.dataset.followKey;
      const stopped = li.dataset.origin === "saved" ? !saved[k] : Boolean(unfollowed[k]);
      li.classList.toggle("stopped", stopped);
      const b = li.querySelector("button.remove");
      b.textContent = stopped ? "Follow again" : "Remove";
      li.querySelector(".state").textContent = stopped ? "stopped: from the next update" : "";
    });
  }
  document.querySelectorAll("li[data-follow-key] button.remove").forEach((b) => b.addEventListener("click", async () => {
    if (!worker) { say("Saving isn't set up yet."); return; }
    if (!pin && !(await askPin())) return;
    const li = b.closest("li");
    const k = li.dataset.followKey, name = li.dataset.name, url = li.dataset.url;
    const mine = li.dataset.origin === "saved";
    const stopping = mine ? Boolean(saved[k]) : !unfollowed[k];
    b.disabled = true;
    try {
      if (mine) {
        await call("/save", { method: "POST", body: JSON.stringify(stopping ? { key: k, save: false }
          : { key: k, name: name, url: url, kind: "label", save: true }) });
        if (stopping) delete saved[k]; else saved[k] = { name: name, url: url, kind: "label" };
      } else {
        await call("/save", { method: "POST", body: JSON.stringify(stopping
          ? { key: k, name: name, url: url.replace(/#.*$/, "") + "#unfollow", kind: "label", save: true }
          : { key: k, save: false }) });
        if (stopping) unfollowed[k] = { name: name }; else delete unfollowed[k];
      }
      paintFollowing();
      paintSaves();
      say(stopping ? "Stopped following " + name + " (from the next update)" : "Following " + name + " again");
    } catch (e) {
      if (e.message === "pin") { pin = null; say("PIN needed again — tap again to enter it."); }
      else say("Couldn't change that — try again.");
    } finally { b.disabled = false; }
  }));

  // The "My labels" page: show the live list, with a remove button on each.
  function renderSavedList() {
    ["label", "artist"].forEach((kind) => {
      const ul = document.getElementById("saved-" + kind);
      if (!ul) return;
      const items = Object.keys(saved).filter((k) => saved[k].kind === kind)
        .sort((a, b) => saved[a].name.localeCompare(saved[b].name));
      ul.innerHTML = "";
      if (!items.length) { ul.innerHTML = '<li class="none">Nothing saved yet.</li>'; return; }
      items.forEach((k) => {
        const li = document.createElement("li");
        const a = document.createElement("a");
        a.href = saved[k].url; a.target = "_blank"; a.rel = "noopener"; a.textContent = saved[k].name;
        const when = document.createElement("span");
        when.className = "when"; when.textContent = saved[k].at ? "saved " + saved[k].at.slice(0, 10) : "";
        const rm = document.createElement("button");
        rm.type = "button"; rm.className = "btn remove"; rm.textContent = "Remove";
        rm.addEventListener("click", async () => {
          rm.disabled = true;
          try {
            await call("/save", { method: "POST", body: JSON.stringify({ key: k, save: false }) });
            delete saved[k];
            renderSavedList();
          } catch (e) { rm.disabled = false; say("Couldn't remove that — try again."); }
        });
        li.append(a, " ", when, rm);
        ul.appendChild(li);
      });
    });
  }

  // --- Back where you were -------------------------------------------------
  // Leaving a page notes which sections were open, the city filter and the record at the top
  // of the screen; coming back with Back puts them back. Opening a page from the menu starts clean.
  // (Show and the view are remembered on the device anyway.)
  const placeKey = "place:" + location.pathname + location.search;
  const detailsList = () => Array.from(document.querySelectorAll("details"));
  let place = null;
  function notePlace() {
    const top = cards.find((c) => {
      if (c.hidden || !c.isConnected || !c.offsetParent) return false;
      return c.getBoundingClientRect().bottom > 0;
    });
    const sec = top && top.closest("details[id]");
    const state = {
      open: detailsList().map((d, i) => (d.open ? d.id || "#" + i : null)).filter(Boolean),
      city: city ? city.value : "",
      key: top ? top.dataset.key : "", section: sec ? sec.id : "",
      offset: top ? Math.round(top.getBoundingClientRect().top) : 0,
      y: Math.round(window.scrollY),
    };
    try { sessionStorage.setItem(placeKey, JSON.stringify(state)); } catch (e) { /* ignore */ }
  }
  window.addEventListener("pagehide", notePlace);
  function goBackToPlace() { // the record that was at the top, or failing that the same distance down
    if (!place) return;
    let card = null;
    if (place.key) {
      const sel = '.card[data-key="' + (window.CSS && CSS.escape ? CSS.escape(place.key) : place.key) + '"]';
      const box = place.section && document.getElementById(place.section);
      card = Array.from((box || document).querySelectorAll(sel)).find((c) => !c.hidden && c.offsetParent);
    }
    if (card) window.scrollBy(0, card.getBoundingClientRect().top - place.offset);
    else window.scrollTo(0, place.y);
  }
  (function () {
    let back = false;
    try { const nav = performance.getEntriesByType("navigation")[0]; back = Boolean(nav && nav.type === "back_forward"); } catch (e) { /* old browser */ }
    try {
      const saved = sessionStorage.getItem(placeKey);
      sessionStorage.removeItem(placeKey);
      if (back && saved) place = JSON.parse(saved);
    } catch (e) { place = null; }
    if (!place) return;
    const open = new Set(place.open || []);
    detailsList().forEach((d, i) => { d.open = open.has(d.id || "#" + i); });
    if (city && place.city && Array.from(city.options).some((o) => o.value === place.city)) {
      city.value = place.city;
      applyFilters();
    }
    if ("scrollRestoration" in history) history.scrollRestoration = "manual";
    requestAnimationFrame(goBackToPlace);
    // Votes arrive a moment later and can hide records above it: follow until you scroll yourself.
    const stop = () => { place = null; };
    ["touchstart", "wheel", "keydown"].forEach((t) => window.addEventListener(t, stop, { once: true, passive: true }));
    setTimeout(stop, 8000);
  })();

  // Load your votes and saved labels from the vote server (needs the PIN).
  function loadMine() {
    if (cards.length || document.getElementById("record") || current) {
      call("/votes").then((all) => {
        Object.keys(all).forEach((k) => (votes[k] = all[k].vote));
        cards.forEach(paint);
        paintBar(); // a release still playing from another page: show its vote too
        applyFilters();
        goBackToPlace();
      }).catch((e) => { if (e.message === "pin") pin = null; });
    }
    call("/saved").then((all) => {
      // An entry whose address ends "#unfollow" isn't a save: it stops following a label that the
      // site's settings follow (a reissue label or one set up for you).
      Object.keys(all).forEach((k) => {
        if (/#unfollow$/.test(all[k].url || "")) unfollowed[k] = all[k];
        else saved[k] = all[k];
      });
      paintSaves();
      renderSavedList();
      paintFollowing();
    }).catch(() => {});
    Promise.all([call("/set"), call("/lists").catch(() => ({}))]).then(([all, lists]) => {
      Object.assign(setItems, all);
      Object.assign(setLists, lists);
      mergeShared();
      paintSetButton();
      if (renderSet) renderSet();
    }).catch(() => {});
  }
  onPin = loadMine;

  if (worker && pin) loadMine();
  else if (worker && cards.some((c) => c.querySelector(".vote"))) {
    say("This device doesn't know your PIN yet, so releases you've voted on still show. Tap any 👍 or 👎 to enter it.");
  } else if (document.getElementById("saved-label")) {
    say("Enter your PIN in the shop (tap any thumb) to see changes made since Friday.");
  }
  document.addEventListener("click", (e) => {  // a shop review: tap to read it all, tap again to fold
    const r = e.target.closest(".review");
    if (r) r.classList.toggle("open");
  });
})();
