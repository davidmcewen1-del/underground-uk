// The chat page (chat.html): IRC-style channels on the vote server (version 19). The crew come in with their PIN,
// under their site name; visitors pick a nickname, once the owner has opened the chat (/open on).
// Everything people type is put on the page as text (textContent), never as HTML.
(function () {
  "use strict";
  const root = document.getElementById("chat");
  if (!root) return;
  const worker = (document.body.dataset.worker || "").replace(/\/$/, "");
  const $ = (sel) => root.querySelector(sel);
  const logEl = $(".chat-log"), chansEl = $(".chat-chans"), topicEl = $(".chat-topic"), namesEl = $(".chat-names");
  const form = $(".chat-say"), input = $(".chat-say input"), statusEl = $(".chat-status"), joinSel = $(".chat-join select");
  const gate = $(".chat-gate");
  let pin = null;
  try { pin = localStorage.getItem("vote-pin"); } catch (e) { /* private mode */ }
  let ws = null, me = { nick: "", owner: false, crew: false }, current = "#lobby", tries = 0, closing = false;
  const chans = {};   // name -> { joined, topic, history: [msg], names: [], unread }
  const allChannels = [];

  function el(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; }
  function say(text) { statusEl.textContent = text; }
  const time = (at) => { const d = new Date(at); return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); };
  const mark = (m) => (m.op ? "@" : m.crew ? "+" : "");

  // Text with Bandcamp links made clickable (the room lets no other links through).
  function textWithLinks(parent, text) {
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

  function line(m) {
    const row = el("div", "chat-line" + (m.me ? " action" : "") + (m.rec ? " rec" : ""));
    row.dataset.id = m.id;
    row.appendChild(el("span", "chat-time", time(m.at)));
    if (m.me) {
      const t = el("span", "chat-text");
      t.appendChild(el("span", "chat-nick", "* " + mark(m) + m.nick + " "));
      textWithLinks(t, m.text);
      row.appendChild(t);
    } else {
      row.appendChild(el("span", "chat-nick" + (m.op ? " op" : m.crew ? " crew" : ""), "<" + mark(m) + m.nick + ">"));
      const t = el("span", "chat-text");
      if (m.text) textWithLinks(t, m.text);
      if (m.rec) {
        const r = m.rec, card = el("span", "chat-rec");
        if (r.art) { const img = el("img"); img.src = r.art; img.alt = ""; img.loading = "lazy"; img.referrerPolicy = "no-referrer"; card.appendChild(img); }
        const body = el("span", "chat-rec-body");
        body.appendChild(el("strong", "", r.title || "A record"));
        body.appendChild(el("span", "chat-rec-artist", r.artist || ""));
        if (r.track) body.appendChild(el("span", "chat-rec-track", "Track: " + r.track));
        const go = el("a", "btn play", "▶ Listen");
        if (r.key) go.href = "release.html?k=" + encodeURIComponent(r.key);
        else { go.href = r.url; go.target = "_blank"; go.rel = "noopener noreferrer"; }
        body.appendChild(go);
        card.appendChild(body);
        t.appendChild(card);
      }
      row.appendChild(t);
    }
    const tools = el("span", "chat-tools");
    if (me.owner) {
      const del = el("button", "chat-del", "✕"); del.type = "button"; del.title = "Delete this message"; del.setAttribute("aria-label", "Delete this message");
      del.addEventListener("click", () => send({ t: "say", chan: current, text: "/del " + m.id }));
      tools.appendChild(del);
    } else if (m.nick !== me.nick) {
      const rep = el("button", "chat-report", "⚑"); rep.type = "button"; rep.title = "Report this message to the operator"; rep.setAttribute("aria-label", "Report this message");
      rep.addEventListener("click", () => { if (confirm("Report this message to the operator?")) send({ t: "report", chan: current, id: m.id }); });
      tools.appendChild(rep);
    }
    row.appendChild(tools);
    return row;
  }
  function info(text, cls) {
    const row = el("div", "chat-line info " + (cls || ""));
    row.appendChild(el("span", "chat-time", time(Date.now())));
    const t = el("span", "chat-text"); t.textContent = text; t.style.whiteSpace = "pre-wrap";
    row.appendChild(t);
    return row;
  }
  function add(chan, node) {
    const c = chans[chan] || (chans[chan] = { history: [], names: [], unread: 0 });
    c.nodes = c.nodes || [];
    c.nodes.push(node);
    if (c.nodes.length > 400) c.nodes.shift();
    if (chan === current) {
      const near = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 80;
      logEl.appendChild(node);
      if (logEl.children.length > 400) logEl.firstChild.remove();
      if (near) logEl.scrollTop = logEl.scrollHeight;
    } else if (!node.classList.contains("info")) { c.unread++; paintChans(); }
  }

  function paintChans() {
    chansEl.textContent = "";
    for (const [name, c] of Object.entries(chans)) {
      if (!c.joined) continue;
      const b = el("button", "chip chat-chan", name + (c.unread ? " (" + c.unread + ")" : ""));
      b.type = "button";
      if (name === current) b.setAttribute("aria-current", "true");
      b.addEventListener("click", () => show(name));
      chansEl.appendChild(b);
    }
    joinSel.textContent = "";
    joinSel.appendChild(el("option", "", "Join a channel…")).value = "";
    for (const c of allChannels) if (!(chans[c.name] && chans[c.name].joined)) joinSel.appendChild(el("option", "", c.name)).value = c.name;
    joinSel.appendChild(el("option", "", "+ Start a new channel")).value = "+";
  }
  function paintNames() {
    const c = chans[current];
    namesEl.textContent = "";
    namesEl.appendChild(el("h2", "", "Here (" + (c ? c.names.length : 0) + ")"));
    const ul = el("ul");
    for (const n of (c ? c.names : []).slice().sort((a, b) => (b.op - a.op) || (b.crew - a.crew) || a.nick.localeCompare(b.nick)))
      ul.appendChild(el("li", n.op ? "op" : n.crew ? "crew" : "", mark(n) + n.nick));
    namesEl.appendChild(ul);
  }
  function show(name) {
    current = name;
    const c = chans[name];
    c.unread = 0;
    logEl.textContent = "";
    for (const n of c.nodes || []) logEl.appendChild(n);
    logEl.scrollTop = logEl.scrollHeight;
    topicEl.textContent = c.topic ? name + ": " + c.topic : name;
    input.placeholder = "Message " + name + ", or /help";
    paintChans(); paintNames();
    offerShare();
  }

  // A record sent here from the player's 📨 menu ("Post in chat"): offered for the channel you're in.
  function offerShare() {
    let rec = null;
    try { rec = JSON.parse(localStorage.getItem("chat-share") || "null"); } catch (e) { rec = null; }
    const box = $(".chat-share");
    if (!rec || !ws || ws.readyState !== 1) { box.hidden = true; return; }
    box.hidden = false;
    box.querySelector(".chat-share-what").textContent = "Post “" + (rec.track || rec.title) + "” by " + rec.artist + " in " + current + "?";
  }
  $(".chat-share-post").addEventListener("click", () => {
    let rec = null;
    try { rec = JSON.parse(localStorage.getItem("chat-share") || "null"); } catch (e) { rec = null; }
    if (rec) send({ t: "rec", chan: current, rec, text: input.value.trim() });
    input.value = "";
    try { localStorage.removeItem("chat-share"); } catch (e) { /* private mode */ }
    $(".chat-share").hidden = true;
  });
  $(".chat-share-no").addEventListener("click", () => {
    try { localStorage.removeItem("chat-share"); } catch (e) { /* private mode */ }
    $(".chat-share").hidden = true;
  });

  function send(m) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); else say("Not connected: trying again…"); }

  function onMessage(e) {
    let m;
    try { m = JSON.parse(e.data); } catch (err) { return; }
    switch (m.t) {
      case "hello":
        me = { nick: m.nick, owner: m.owner, crew: m.crew };
        tries = 0;
        allChannels.length = 0; allChannels.push(...m.channels);
        say("Connected as " + mark({ op: m.owner, crew: m.crew }) + m.nick + (m.owner ? (m.open ? " · the chat is open to everyone" : " · crew-only (/open on lets everyone in)") : ""));
        if (m.owner && m.reports) info("⚑ " + m.reports + " report(s) waiting: /reports");
        break;
      case "channels": allChannels.length = 0; allChannels.push(...m.channels); paintChans(); break;
      case "joined": {
        const c = chans[m.chan] = chans[m.chan] || { names: [], unread: 0 };
        c.joined = true; c.topic = m.topic; c.names = m.names; c.nodes = [];
        c.nodes.push(info("Joined " + m.chan + (m.topic ? " · topic: " + m.topic : "")));
        for (const h of m.history) c.nodes.push(line(h));
        show(m.chan);
        break;
      }
      case "parted": if (chans[m.chan]) chans[m.chan].joined = false; show("#lobby"); break;
      case "msg": add(m.msg.chan, line(m.msg)); break;
      case "del": {
        const c = chans[m.chan];
        if (c && c.nodes) c.nodes = c.nodes.filter((n) => n.dataset.id !== m.id);
        logEl.querySelectorAll(".chat-line").forEach((n) => { if (n.dataset.id === m.id) n.remove(); });
        break;
      }
      case "join": if (chans[m.chan]) { chans[m.chan].names.push({ nick: m.nick, crew: m.crew, op: m.op }); add(m.chan, info("→ " + m.nick + " joined")); if (m.chan === current) paintNames(); } break;
      case "part": if (chans[m.chan]) { chans[m.chan].names = chans[m.chan].names.filter((n) => n.nick !== m.nick); add(m.chan, info("← " + m.nick + " left")); if (m.chan === current) paintNames(); } break;
      case "nick": if (chans[m.chan]) { chans[m.chan].names.forEach((n) => { if (n.nick === m.old) n.nick = m.nick; }); add(m.chan, info(m.old + " is now " + m.nick)); if (m.chan === current) paintNames(); } break;
      case "you": me.nick = m.nick; try { localStorage.setItem("chat-nick", m.nick); } catch (err) { /* private mode */ } break;
      case "topic": if (chans[m.chan]) { chans[m.chan].topic = m.topic; add(m.chan, info(m.nick + " set the topic: " + m.topic)); if (m.chan === current) topicEl.textContent = m.chan + ": " + m.topic; } break;
      case "names": if (chans[m.chan]) { chans[m.chan].names = m.names; paintNames(); } break;
      case "notice": add(current, info(m.text, "notice")); break;
    }
  }

  function connect(nick) {
    if (!worker) { say("The chat needs the vote server."); return; }
    const q = pin ? "auth=" + encodeURIComponent(pin) : "nick=" + encodeURIComponent(nick);
    ws = new WebSocket(worker.replace(/^http/, "ws") + "/chat?" + q);
    say("Connecting…");
    ws.onmessage = onMessage;
    ws.onopen = () => { gate.hidden = true; root.classList.add("live"); };
    ws.onclose = () => {
      root.classList.remove("live");
      if (closing) return;
      if (tries++ < 6) { say("Disconnected: reconnecting…"); setTimeout(() => connect(nick), Math.min(30000, 1000 * 2 ** tries)); }
      else say("Can't reach the chat. Reload the page to try again.");
    };
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    send({ t: "say", chan: current, text });
    input.value = "";
  });
  joinSel.addEventListener("change", () => {
    let c = joinSel.value;
    if (c === "+") c = (prompt("Name the new channel (like #northern-soul):") || "").trim().toLowerCase();
    if (c) send({ t: "say", chan: current, text: "/join " + (c.startsWith("#") ? c : "#" + c) });
    joinSel.value = "";
  });
  window.addEventListener("pagehide", () => { closing = true; try { ws && ws.close(); } catch (e) { /* gone */ } });

  // The crew go straight in. A visitor is asked first whether the chat is open, then for a nickname.
  if (pin) { connect(""); return; }
  gate.hidden = false;
  const nickIn = gate.querySelector("input"), gateNote = gate.querySelector(".chat-gate-note");
  try { nickIn.value = localStorage.getItem("chat-nick") || ""; } catch (e) { /* private mode */ }
  fetch(worker + "/chat-check").then((r) => r.json()).then((s) => {
    if (!s.open) { gateNote.textContent = "The chat is crew-only for now. If you're in the crew, tap any 👍 on the shop page to enter your PIN, then come back."; gate.querySelector("form").hidden = true; }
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
