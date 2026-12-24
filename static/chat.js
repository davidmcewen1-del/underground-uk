// The chat page (chat.html), Messenger-style: rooms, bubbles, records you can play right here, reactions.
// The rooms are for records only (version 21); talking is in private messages between the crew ("@name" here).
// Everything is a tap: no commands to type (the room on the vote server still knows them; the buttons send them).
// The crew come in with their PIN under their site name; visitors pick a nickname once the owner has opened it.
// Everything people type goes on the page as text (textContent), never as HTML.
(function () {
  "use strict";
  const root = document.getElementById("chat");
  if (!root) return;
  const worker = (document.body.dataset.worker || "").replace(/\/$/, "");
  const $ = (sel) => root.querySelector(sel);
  const roomsEl = $(".chat-rooms"), logEl = $(".chat-log"), titleEl = $(".chat-room-name"), topicEl = $(".chat-room-topic");
  const whoBtn = $(".chat-who"), form = $(".chat-say"), input = $(".chat-say input"), statusEl = $(".chat-status");
  const gate = $(".chat-gate"), sheet = $(".chat-sheet"), openSwitch = document.querySelector(".chat-open input");
  const REACTS = ["🔥", "💿", "👍", "😍", "😂"];
  const ROOM_NAMES = { "#lobby": "The Lobby", "#soul": "Soul", "#jazz": "Jazz", "#disco": "Disco", "#crate-digs": "Crate digs", "#dnb": "Drum & bass" };
  const roomName = (c) => ROOM_NAMES[c] || c.slice(1).replace(/-/g, " ").replace(/^./, (x) => x.toUpperCase());
  let pin = null;
  try { pin = localStorage.getItem("vote-pin"); } catch (e) { /* private mode */ }
  let ws = null, me = { nick: "", owner: false, crew: false }, current = "#lobby", tries = 0, closing = false;
  const rooms = {};          // "#soul" -> { joined, topic, names: [], nodes: [], unread, msgs: {id: msg} }
  let allRooms = [];

  function el(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; }
  function say(text) { statusEl.textContent = text; }
  const time = (at) => { const d = new Date(at); return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); };
  const badge = (p) => (p.op ? " 👑" : p.crew ? " ★" : "");
  // Everyone gets their own colour, the same every time.
  function colour(nick) { let h = 0; for (const c of String(nick)) h = (h * 31 + c.charCodeAt(0)) % 360; return "hsl(" + h + " 70% 68%)"; }
  const send = (m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); else say("Not connected: trying again…"); };
  const command = (text) => send({ t: "say", chan: current, text });
  const isDm = (name) => name.charAt(0) === "@";
  const sendRecord = (rec) => send(isDm(current) ? { t: "dm", to: current.slice(1), rec } : { t: "rec", chan: current, rec });
  // When you last looked at each private conversation (this device), for the unread counts.
  const seen = (() => { try { return JSON.parse(localStorage.getItem("chat-seen") || "{}"); } catch (e) { return {}; } })();
  const markSeen = (name) => { seen[name] = Date.now(); try { localStorage.setItem("chat-seen", JSON.stringify(seen)); } catch (e) { /* private mode */ } };
  let people = [];
  function dmRoom(nick) {
    const key = "@" + nick;
    return rooms[key] || (rooms[key] = { dm: true, joined: true, names: [], nodes: [], unread: 0, msgs: {}, loaded: false, at: 0, last: "" });
  }
  function openDm(nick) {
    const r = dmRoom(nick);
    if (!r.loaded) { r.loaded = true; send({ t: "dmhist", with: nick }); }
    show("@" + nick);
  }

  function textWithLinks(parent, text) {   // only Bandcamp links get through the room, so only those become links
    const re = /(https?:\/\/(?:[a-z0-9-]+\.)*bandcamp\.com\/\S*)/gi;
    let at = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > at) parent.appendChild(document.createTextNode(text.slice(at, m.index)));
      const a = el("a", "", m[1]); a.href = m[1]; a.target = "_blank"; a.rel = "noopener noreferrer";
      parent.appendChild(a);
      at = m.index + m[1].length;
    }
    if (at < text.length) parent.appendChild(document.createTextNode(text.slice(at)));
  }

  // A record in a bubble: a real player card, so ▶ plays it here in the player bar.
  function recordCard(r) {
    const card = el("div", "card chat-card");
    if (r.key) card.dataset.key = r.key;
    if (Number.isInteger(r.n)) card.dataset.track = String(r.n);
    card.dataset.url = r.url;
    const art = el("div", "art chat-art");
    if (r.art) { const img = el("img"); img.src = r.art; img.alt = ""; img.loading = "lazy"; img.referrerPolicy = "no-referrer"; art.appendChild(img); }
    else art.appendChild(el("span", "noart", "💿"));
    card.appendChild(art);
    const body = el("div", "chat-card-body");
    body.appendChild(el("h3", "", r.title || "A record"));
    body.appendChild(el("p", "artist", r.artist || ""));
    if (r.track) body.appendChild(el("p", "chat-card-track", "♪ " + r.track));
    const row = el("div", "chat-card-btns");
    if (r.ref) {
      const play = el("button", "btn play", "▶ Play"); play.type = "button"; play.dataset.player = r.ref;
      play.setAttribute("aria-label", "Play " + (r.title || "this record"));
      row.appendChild(play);
    }
    const bc = el("a", "btn bc", "Bandcamp"); bc.href = r.url; bc.target = "_blank"; bc.rel = "noopener noreferrer";
    row.appendChild(bc);
    body.appendChild(row);
    card.appendChild(body);
    return card;
  }
  function paintReacts(box, reacts) {
    box.textContent = "";
    for (const [e, who] of Object.entries(reacts || {})) {
      const b = el("button", "chat-react" + (who.includes(me.nick) ? " mine" : ""), e + " " + who.length);
      b.type = "button"; b.title = who.join(", ");
      b.addEventListener("click", (ev) => { ev.stopPropagation(); send({ t: "react", chan: current, id: box.dataset.id, emoji: e }); });
      box.appendChild(b);
    }
  }

  function bubble(m) {
    const mine = m.nick === me.nick;
    const row = el("div", "chat-msg" + (mine ? " mine" : "") + (m.me ? " action" : ""));
    row.dataset.id = m.id;
    if (!mine) {
      const who = el("button", "chat-from", m.nick + badge(m)); who.type = "button"; who.style.color = colour(m.nick);
      who.addEventListener("click", (ev) => { ev.stopPropagation(); personSheet(m); });
      row.appendChild(who);
    }
    const b = el("div", "chat-bubble");
    if (m.text) { const t = el("p", "chat-text"); textWithLinks(t, m.me ? m.nick + " " + m.text : m.text); b.appendChild(t); }
    if (m.rec) {
      const card = recordCard(m.rec);
      b.appendChild(card);
      if (window.__siteCards && card.querySelector("button.play")) window.__siteCards([card]);
    }
    b.appendChild(el("span", "chat-time", time(m.at)));
    b.addEventListener("click", (ev) => { if (!ev.target.closest("a, button")) messageSheet(m); });
    row.appendChild(b);
    const reacts = el("div", "chat-reacts"); reacts.dataset.id = m.id;
    paintReacts(reacts, m.reacts);
    row.appendChild(reacts);
    return row;
  }
  const note = (text, cls) => el("div", "chat-note " + (cls || ""), text);

  function add(chan, node) {
    const c = rooms[chan] || (rooms[chan] = { names: [], nodes: [], unread: 0, msgs: {} });
    c.nodes.push(node);
    if (c.nodes.length > 300) c.nodes.shift();
    if (chan === current) {
      const near = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 120;
      logEl.appendChild(node);
      if (logEl.children.length > 300) logEl.firstChild.remove();
      if (near || node.classList.contains("mine")) logEl.scrollTop = logEl.scrollHeight;
    } else if (node.classList.contains("chat-msg")) { c.unread++; paintRooms(); }
  }

  // --- The rooms list --------------------------------------------------------------------------
  function paintRooms() {
    roomsEl.textContent = "";
    if (me.crew) {
      roomsEl.appendChild(el("h3", "chat-rooms-h", "Messages"));
      const dms = Object.keys(rooms).filter(isDm).sort((a, b) => rooms[b].at - rooms[a].at);
      for (const key of dms) {
        const c = rooms[key];
        const b = el("button", "chat-room dm" + (key === current ? " on" : ""));
        b.type = "button";
        const label = el("span", "chat-room-label", key.slice(1)); label.style.color = colour(key.slice(1));
        b.appendChild(label);
        if (c.unread) b.appendChild(el("span", "chat-unread", String(c.unread)));
        b.title = c.last || "";
        b.addEventListener("click", () => openDm(key.slice(1)));
        roomsEl.appendChild(b);
      }
      const nb = el("button", "chat-room new", "＋ New message"); nb.type = "button";
      nb.addEventListener("click", () => openSheet("Message someone in the crew", (box) => {
        const here = Object.values(rooms).flatMap((r) => r.names || []).filter((n) => n.crew).map((n) => n.nick);
        const list = [...new Set(people.concat(here))].filter((n) => n !== me.nick).sort((a, b) => a.localeCompare(b));
        if (!list.length) box.appendChild(el("p", "chat-sheet-note", "Nobody else in the crew has been in the chat yet."));
        for (const n of list) action(box, n, () => openDm(n));
      }));
      roomsEl.appendChild(nb);
      roomsEl.appendChild(el("h3", "chat-rooms-h", "Rooms"));
    }
    for (const { name } of allRooms) {
      const c = rooms[name] || {};
      const b = el("button", "chat-room" + (name === current ? " on" : ""));
      b.type = "button";
      b.appendChild(el("span", "chat-room-label", roomName(name)));
      if (c.unread) b.appendChild(el("span", "chat-unread", String(c.unread)));
      b.addEventListener("click", () => { if (c.joined) show(name); else command("/join " + name); });
      roomsEl.appendChild(b);
    }
    const plus = el("button", "chat-room new", "＋ New room"); plus.type = "button";
    plus.addEventListener("click", () => {
      const n = (prompt("What's the new room about? (like Northern soul)") || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 20);
      if (n.length >= 2) command("/join #" + n);
    });
    roomsEl.appendChild(plus);
  }
  function show(name) {
    current = name;
    const c = rooms[name];
    c.unread = 0;
    logEl.textContent = "";
    for (const n of c.nodes) logEl.appendChild(n);
    logEl.scrollTop = logEl.scrollHeight;
    const dm = isDm(name);
    root.classList.toggle("in-dm", dm);
    titleEl.textContent = dm ? name.slice(1) : roomName(name);
    topicEl.textContent = dm ? "Private: only the two of you see this." : c.topic || (me.crew ? "Tap ✎ to say what this room is for" : "");
    whoBtn.textContent = "👥 " + c.names.length;
    whoBtn.hidden = dm; $(".chat-topic-edit").hidden = dm;
    input.placeholder = dm ? "Message " + name.slice(1) + "…" : "";
    $(".chat-room-hint").textContent = dm ? "" : "The rooms are for records: tap 🎵 to drop in what's playing." + (me.crew ? " To talk, message someone." : "");
    if (dm) { markSeen(name); setTimeout(() => input.focus(), 0); }
    paintRooms();
    offerShare();
  }

  // --- Tap menus ---------------------------------------------------------------------------------
  function openSheet(title, build) {
    sheet.textContent = "";
    const box = el("div", "chat-sheet-box");
    box.appendChild(el("h2", "", title));
    build(box);
    const close = el("button", "btn chat-sheet-close", "Close"); close.type = "button";
    close.addEventListener("click", closeSheet);
    box.appendChild(close);
    sheet.appendChild(box);
    sheet.hidden = false;
  }
  function closeSheet() { sheet.hidden = true; sheet.textContent = ""; }
  sheet.addEventListener("click", (e) => { if (e.target === sheet) closeSheet(); });
  function action(box, label, fn, cls) { const b = el("button", "btn " + (cls || ""), label); b.type = "button"; b.addEventListener("click", () => { closeSheet(); fn(); }); box.appendChild(b); }

  function messageSheet(m) {
    if (isDm(current)) return;
    openSheet(m.nick === me.nick ? "Your message" : m.nick + "'s message", (box) => {
      const row = el("div", "chat-sheet-reacts");
      for (const e of REACTS) {
        const b = el("button", "chat-react-pick", e); b.type = "button"; b.setAttribute("aria-label", "React " + e);
        b.addEventListener("click", () => { closeSheet(); send({ t: "react", chan: current, id: m.id, emoji: e }); });
        row.appendChild(b);
      }
      box.appendChild(row);
      if (me.owner) action(box, "🗑 Delete this message", () => command("/del " + m.id), "warn");
      else if (m.nick !== me.nick) action(box, "⚑ Report to the host", () => send({ t: "report", chan: current, id: m.id }));
    });
  }
  function personSheet(p) {
    openSheet(p.nick + badge(p), (box) => {
      box.appendChild(el("p", "chat-sheet-note", p.op ? "The host of the chat." : p.crew ? "In the crew: has a PIN for the site." : "A visitor."));
      if (me.crew && p.crew && p.nick !== me.nick) action(box, "💬 Message " + p.nick, () => openDm(p.nick));
      if (me.owner && !p.op && p.nick !== me.nick) {
        action(box, "👋 Ask them to leave", () => command("/kick " + p.nick));
        if (!p.crew) action(box, "🚫 Ban from the chat", () => { if (confirm("Ban " + p.nick + "? They won't be able to come back from this address.")) command("/ban " + p.nick); }, "warn");
      }
    });
  }
  whoBtn.addEventListener("click", () => {
    const c = rooms[current];
    if (!c) return;
    openSheet("In " + roomName(current), (box) => {
      const ul = el("ul", "chat-people");
      for (const n of c.names.slice().sort((a, b) => (b.op - a.op) || (b.crew - a.crew) || a.nick.localeCompare(b.nick))) {
        const li = el("li"); const b = el("button", "chat-person", n.nick + badge(n)); b.type = "button"; b.style.color = colour(n.nick);
        b.addEventListener("click", () => personSheet(n));
        li.appendChild(b); ul.appendChild(li);
      }
      box.appendChild(ul);
      if (current !== "#lobby") action(box, "Leave this room", () => command("/part " + current));
    });
  });
  $(".chat-topic-edit").addEventListener("click", () => {
    if (!me.crew) { say("Only the crew can say what a room is for."); return; }
    const t = prompt("What's " + roomName(current) + " for?", (rooms[current] || {}).topic || "");
    if (t !== null) command("/topic " + t);
  });
  openSwitch.addEventListener("change", () => {
    if (openSwitch.checked && !confirm("Let anyone who visits the site into the chat, with a nickname?")) { openSwitch.checked = false; return; }
    command("/open " + (openSwitch.checked ? "on" : "off"));
  });

  // --- Sharing records ---------------------------------------------------------------------------
  // What's playing now, from the player (it lives in the frame around the pages).
  function nowPlaying() {
    let shell = null;
    try { shell = (window.parent && window.parent.__siteShell) || window.__siteShell; } catch (e) { shell = window.__siteShell; }
    const st = shell && shell.state;
    if (!st || !st.card || !st.ref) return null;
    const tmp = document.createElement("template"); tmp.innerHTML = st.card;
    const c = tmp.content.firstElementChild;
    if (!c) return null;
    const img = c.querySelector("img"), bc = c.querySelector("a.btn.bc");
    const many = st.tracks && st.tracks.length > 1, t = many && st.tracks[st.trackNo];
    return { ref: st.ref, key: st.key || "", title: (c.querySelector("h3") || {}).textContent || "", artist: (c.querySelector(".artist") || {}).textContent || "",
      art: img ? img.src : "", url: (bc && bc.href) || c.dataset.url || "", track: t ? t.title : "", n: t ? st.trackNo : undefined };
  }
  $(".chat-share-now").addEventListener("click", () => {
    const r = nowPlaying();
    if (!r) { say("Play something first (from the shop or anywhere), then tap 🎵 to share it."); return; }
    if (!/bandcamp\.com\//.test(r.url)) { say("Only records on Bandcamp can be shared here."); return; }
    sendRecord(r);
  });
  // A record sent here from the player's 📨 menu ("Post in chat").
  function offerShare() {
    let rec = null;
    try { rec = JSON.parse(localStorage.getItem("chat-share") || "null"); } catch (e) { rec = null; }
    const box = $(".chat-share");
    if (!rec || !ws || ws.readyState !== 1) { box.hidden = true; return; }
    box.hidden = false;
    box.querySelector(".chat-share-what").textContent = "Share “" + (rec.track || rec.title) + "” by " + rec.artist + " in " + roomName(current) + "?";
  }
  const dropShare = () => { try { localStorage.removeItem("chat-share"); } catch (e) { /* private mode */ } $(".chat-share").hidden = true; };
  $(".chat-share-post").addEventListener("click", () => {
    let rec = null;
    try { rec = JSON.parse(localStorage.getItem("chat-share") || "null"); } catch (e) { rec = null; }
    if (rec) sendRecord(rec);
    dropShare();
  });
  $(".chat-share-no").addEventListener("click", dropShare);

  // --- What the room says -------------------------------------------------------------------------
  function onMessage(e) {
    let m;
    try { m = JSON.parse(e.data); } catch (err) { return; }
    const c = rooms[m.chan];
    switch (m.t) {
      case "hello":
        me = { nick: m.nick, owner: m.owner, crew: m.crew };
        tries = 0;
        allRooms = m.channels;
        document.body.classList.toggle("chat-owner", !!m.owner);
        openSwitch.checked = m.open;
        people = m.people || [];
        for (const [nick, d] of Object.entries(m.dms || {})) {
          const r = dmRoom(nick);
          r.at = d.at; r.last = d.last;
          r.unread = d.at > (seen["@" + nick] || 0) && !/^You: /.test(d.last) ? 1 : 0;
        }
        say(m.owner && m.reports ? "⚑ " + m.reports + " report(s) waiting" : "You're " + m.nick + badge({ op: m.owner, crew: m.crew }));
        break;
      case "channels": allRooms = m.channels; paintRooms(); break;
      case "joined": {
        const r = rooms[m.chan] = { joined: true, topic: m.topic, names: m.names, nodes: [], unread: 0, msgs: {} };
        if (!m.history.length) r.nodes.push(note("Nobody's said anything here yet. Share what you're playing with 🎵"));
        for (const h of m.history) { r.msgs[h.id] = h; r.nodes.push(bubble(h)); }
        show(m.chan);
        break;
      }
      case "parted": if (c) c.joined = false; show("#lobby"); break;
      case "dm": {
        const other = m.msg.from === me.nick ? m.msg.to : m.msg.from, key = "@" + other, r = dmRoom(other);
        if (!people.includes(other)) people.push(other);
        r.at = m.msg.at; r.last = m.msg.text || "🎵";
        add(key, bubble(Object.assign({ nick: m.msg.from, crew: true }, m.msg)));
        if (current === key) markSeen(key);
        paintRooms();
        break;
      }
      case "dmhist": {
        const r = dmRoom(m.with);
        r.nodes = m.history.length ? m.history.map((h) => bubble(Object.assign({ nick: h.from, crew: true }, h)))
          : [note("Say hello, or send them a record with 🎵.")];
        r.unread = 0;
        if (current === "@" + m.with) show(current);
        break;
      }
      case "msg": if (rooms[m.msg.chan]) rooms[m.msg.chan].msgs[m.msg.id] = m.msg; add(m.msg.chan, bubble(m.msg)); break;
      case "react":
        if (c && c.msgs[m.id]) c.msgs[m.id].reacts = m.reacts;
        if (c) c.nodes.forEach((n) => { if (n.dataset.id === m.id) paintReacts(n.querySelector(".chat-reacts"), m.reacts); });
        break;
      case "del":
        if (c) c.nodes = c.nodes.filter((n) => n.dataset.id !== m.id);
        logEl.querySelectorAll(".chat-msg").forEach((n) => { if (n.dataset.id === m.id) n.remove(); });
        break;
      case "join":
        if (c) { c.names.push({ nick: m.nick, crew: m.crew, op: m.op }); add(m.chan, note("👋 " + m.nick + " walked in")); if (m.chan === current) whoBtn.textContent = "👥 " + c.names.length; }
        break;
      case "part":
        if (c) { c.names = c.names.filter((n) => n.nick !== m.nick); add(m.chan, note(m.nick + " headed out")); if (m.chan === current) whoBtn.textContent = "👥 " + c.names.length; }
        break;
      case "nick": if (c) { c.names.forEach((n) => { if (n.nick === m.old) n.nick = m.nick; }); add(m.chan, note(m.old + " is now " + m.nick)); } break;
      case "you": me.nick = m.nick; try { localStorage.setItem("chat-nick", m.nick); } catch (err) { /* private mode */ } break;
      case "topic": if (c) { c.topic = m.topic; add(m.chan, note(m.nick + " says this room is for: " + m.topic)); if (m.chan === current) topicEl.textContent = m.topic; } break;
      case "names": if (c) c.names = m.names; break;
      case "notice":
        if (/^The chat is (now open|crew-only)/.test(m.text)) openSwitch.checked = /open/.test(m.text);
        add(current, note(m.text, "notice"));
        break;
    }
  }

  function connect(nick) {
    if (!worker) { say("The chat needs the vote server."); return; }
    const q = pin ? "auth=" + encodeURIComponent(pin) : "nick=" + encodeURIComponent(nick);
    ws = new WebSocket(worker.replace(/^http/, "ws") + "/chat?" + q);
    say("Connecting…");
    ws.onmessage = onMessage;
    ws.onopen = () => { gate.hidden = true; root.classList.add("live"); };
    ws.onclose = (e) => {
      root.classList.remove("live");
      if (closing) return;
      // Closed on purpose (asked to leave, banned, or the chat went back to crew-only): the room said why; don't knock again.
      if (e.code === 1000) { say("You're out of the chat. Reload the page to try again."); return; }
      if (tries++ < 6) { say("Lost the connection: trying again…"); setTimeout(() => connect(nick), Math.min(30000, 1000 * 2 ** tries)); }
      else say("Can't reach the chat. Reload the page to try again.");
    };
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text || !isDm(current)) return;     // the rooms take records only: the box is only there in private messages
    send({ t: "dm", to: current.slice(1), text });
    input.value = "";
  });
  window.addEventListener("pagehide", () => { closing = true; try { ws && ws.close(); } catch (e) { /* gone */ } });

  // The crew go straight in. A visitor is told whether it's open, then picks a nickname.
  if (pin) { connect(""); return; }
  gate.hidden = false;
  const nickIn = gate.querySelector("input"), gateNote = gate.querySelector(".chat-gate-note");
  try { nickIn.value = localStorage.getItem("chat-nick") || ""; } catch (e) { /* private mode */ }
  fetch(worker + "/chat-check").then((r) => r.json()).then((s) => {
    if (!s.open) { gateNote.textContent = "The chat is just for the crew at the moment. In the crew? Tap any 👍 in the shop to enter your PIN, then come back."; gate.querySelector("form").hidden = true; }
  }).catch(() => { gateNote.textContent = "Can't reach the chat right now."; });
  gate.querySelector("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const nick = nickIn.value.trim();
    try {
      const s = await (await fetch(worker + "/chat-check?nick=" + encodeURIComponent(nick))).json();
      if (!s.ok) { gateNote.textContent = s.why || "That didn't work."; return; }
    } catch (err) { gateNote.textContent = "Can't reach the chat right now."; return; }
    try { localStorage.setItem("chat-nick", nick); } catch (err) { /* private mode */ }
    connect(nick);
  });
})();
