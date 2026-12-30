// Cloudflare Worker that stores thumbs up/down votes in Workers KV.
//
// People (version 6, ready copies of sets and a wrong-PIN limit in 7): the owner's PIN is the secret VOTE_KEY and their data has no prefix, as before.
// Anyone else the owner adds gets their own PIN; the PIN alone says who is asking, and their votes,
// saved labels, set crate and sets live under "p:<name>:". The owner manages people with /people.
//   GET  /check   -> {ok, user}  ("owner" or the person's name)
//   GET  /people  -> {"Sam": {"at": "..."}, ...}                       (owner only)
//   POST /people  {"name": "Sam", "pin": "4821"} or {"name": "Sam", "remove": true}   (owner only)
//   GET  /all?what=votes|saved|set|lists -> {"owner": {...}, "people": {"Sam": {...}}}   (owner only: the hourly update)
// Needs: a KV namespace bound as VOTES, and a secret VOTE_KEY (your voting PIN).
// Optional: a variable ALLOWED_ORIGIN, e.g. https://yourname.github.io (several: separated by commas)
//
//   GET  /check  -> {ok:true} if the PIN is right
//   GET  /votes  -> {"bc:123": {"vote": 1, "at": "..."}, ...}
//   POST /vote   {"key": "bc:123", "vote": 1 | -1 | 0}   (0 clears the vote)
//   GET  /saved  -> {"bc:somelabel": {"name": "...", "url": "...", "kind": "label", "at": "..."}, ...}
//   POST /save   {"key": "bc:somelabel", "name": "...", "url": "https://...", "kind": "label" | "artist",
//                 "save": true | false}
//   GET  /set    -> {"bc:album:123:2": {"title", "artist", "release", "rkey", "url", "n", "at", "note", "bought"}, ...}
//   POST /set    {"id": "bc:album:123:2", "remove": true} or {"id": ..., "title", "artist", "release", "rkey",
//                 "url", "n", "note", "bought"} (a set crate of single tracks; posting again updates it)
//   GET  /lists  -> {"warm-up-k3x": {"name": "Warm-up", "tracks": ["bc:album:123:2", ...], "at": "..."}, ...}
//   POST /lists  {"id": "warm-up-k3x", "name": "...", "tracks": [...]} (create or update; tracks in play order)
//                or {"id": ..., "remove": true}. Named sets made from the set crate.
//
// Starting updates on GitHub (optional: needs a secret GH_TOKEN, a fine-grained GitHub token for the
// site's repository with "Actions: read and write"):
//   - adding a track to the set crate starts a quick "set only" run (tempo, key, price);
//   - a Cron Trigger (e.g. "17 * * * *") starts the hourly update 08:00-23:59 UK time, because
//     GitHub's own schedule only fires now and then.
//   GET  /audio?u=<Bandcamp stream link>  -> the audio itself, with CORS (for the Decks page). No PIN.
//   GET  /tracks?ref=bc:album:123  -> {"tracks": [{"title", "artist", "duration", "url"}, ...], "formats": [...],
//                                      "link": release page, "art": large artwork}
//        No PIN needed. Looks up a Bandcamp release's audio links for the site's own player;
//        Bandcamp's links expire after about a day, so they are fetched when you press play.

const REPO = "davidmcewen1-del/underground-uk";

async function startRun(env, inputs) {
  if (!env.GH_TOKEN) return;
  const res = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/weekly.yml/dispatches`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.GH_TOKEN}`, Accept: "application/vnd.github+json",
      "User-Agent": "underground-votes", "Content-Type": "application/json",
    },
    body: JSON.stringify({ ref: "main", inputs }),
  });
  // Keep the last answer, so GET /github can show whether starting runs works.
  await env.VOTES.put("x:lastrun", JSON.stringify({ at: new Date().toISOString(), inputs, status: res.status,
    answer: res.ok ? "" : (await res.text()).slice(0, 300) }));
}

// The site's address(es) allowed to call here: the one asking, if it's on the list.
function allowOrigin(env, request) {
  const list = String(env.ALLOWED_ORIGIN || "*").split(",").map((x) => x.trim()).filter(Boolean);
  if (list.includes("*")) return "*";
  const origin = request.headers.get("Origin") || "";
  return list.includes(origin) ? origin : list[0];
}

// The hourly rebuild only when something changed (version 22): a like, save, bag, style or person since the
// last one; and once each morning anyway. Saves GitHub's minutes (a private repository gets 2,000 a month).
const CHANGES = new Set(["/vote", "/save", "/set", "/lists", "/styles", "/share-set", "/session-set", "/people"]);
const placesRoom = (env) => env.PLACES.get(env.PLACES.idFromName("main"));
const roomAsk = async (env, body) => (await placesRoom(env).fetch(new Request("https://places/", { method: "POST", body: JSON.stringify(body) }))).json();
async function rebuildIfChanged(env, hour) {
  let due = true;
  if (env.PLACES && hour !== 8) { try { due = (await roomAsk(env, { action: "due" })).due; } catch (e) { due = true; } }
  if (!due) return;
  await startRun(env, { rebuild_only: "true" });
  if (env.PLACES) await roomAsk(env, { action: "ran" }).catch(() => {});
}

export default {
  async scheduled(event, env, ctx) {
    const hour = Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hourCycle: "h23", timeZone: "Europe/London" })
      .format(new Date()));
    const day = new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "Europe/London" }).format(new Date());
    // Friday 07:17: the new week (GitHub's own Friday timer often fires hours late; whichever comes second
    // finds the week made and only rebuilds). Every hour from 08:17: the rebuild.
    if (day === "Fri" && hour === 7) ctx.waitUntil(startRun(env, { weekly: "true" }));
    else if (hour >= 8) ctx.waitUntil(rebuildIfChanged(env, hour));
  },

  // "Busy" (version 22): when Cloudflare's daily limit is reached (a save refused) the pages get a plain
  // 503 {error: "busy"} they can explain, instead of a crash.
  async fetch(request, env, ctx) {
    try { return await this.handle(request, env, ctx); }
    catch (e) {
      if (!/limit|quota|too many/i.test(String((e && e.message) || e))) throw e;
      return new Response(JSON.stringify({ error: "busy" }), { status: 503, headers: {
        "Access-Control-Allow-Origin": allowOrigin(env, request), "Vary": "Origin", "Content-Type": "application/json" } });
    }
  },

  async handle(request, env, ctx) {
    const cors = {
      "Access-Control-Allow-Origin": allowOrigin(env, request), "Vary": "Origin",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, Range",
      "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, X-Copy",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Max-Age": "86400",
    };
    const reply = (body, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);
    // The Decks page: Bandcamp's audio passed through with CORS, so the page can put it through
    // EQ, faders and a waveform (Bandcamp's own links only allow plain playing). Stream links only.
    if (url.pathname === "/audio" && request.method === "GET") {
      const src = url.searchParams.get("u") || "";
      if (!/^https:\/\/t\d+\.bcbits\.com\/stream\/[^\s"<>]{1,400}$/.test(src)) return reply({ error: "bad link" }, 400);
      // A day-long copy (version 22), in Cloudflare's own cache: however many people play a track that day,
      // Bandcamp sends it once. Keyed by the track's own path (the link's sign-in part changes). Whole-file
      // fetches (Decks, auto-mix) fill it; the player's part-requests (Range) are answered from it when it's there.
      const range = request.headers.get("Range") || "";
      const copyKey = new Request("https://audio-copy.invalid" + new URL(src).pathname);
      const send = (res, status, extra) => {
        const out = new Headers(cors);
        for (const h of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"]) if (res.headers.get(h)) out.set(h, res.headers.get(h));
        if (extra) for (const [k, v] of Object.entries(extra)) out.set(k, v);
        out.set("Cache-Control", "private, max-age=3600");
        return new Response(res.body, { status, headers: out });
      };
      // Cloudflare's cache cuts out the part asked for by itself (no loading the whole track here).
      const copy = await caches.default.match(range ? new Request(copyKey.url, { headers: { Range: range } }) : copyKey);
      if (copy) return send(copy, copy.status, { "X-Copy": "hit" });
      const headers = { "User-Agent": "Mozilla/5.0", Referer: "https://bandcamp.com/" };
      if (range) headers.Range = range;
      const res = await fetch(src, { headers });
      if (res.status === 403 || res.status === 429 || res.status === 503) return reply({ error: "busy" }, 503);  // Bandcamp says slow down
      if (!range && res.status === 200 && res.body) {
        const [mine, keep] = res.body.tee();
        ctx.waitUntil(caches.default.put(copyKey, new Response(keep, { headers: {
          "Content-Type": res.headers.get("Content-Type") || "audio/mpeg", "Cache-Control": "public, max-age=86400" } })).catch(() => {}));
        return send(new Response(mine, { headers: res.headers }), 200, { "X-Copy": "new" });
      }
      return send(res, res.status);
    }

    if (url.pathname === "/tracks" && request.method === "GET") {
      try { return reply(await bandcampTracks(url.searchParams.get("ref"), url.searchParams.has("fresh"))); }
      catch (e) {
        if (/bandcamp (403|429|503)/.test(String(e.message))) return reply({ error: "busy" }, 503);  // Bandcamp says slow down
        return reply({ error: String(e.message || e) }, 502);
      }
    }

    // A Spotify link pasted in Search: what it is (track, album or playlist and its tracks), from Spotify's
    // public embed page. No PIN, no Spotify login.
    if (url.pathname === "/spotify" && request.method === "GET") {
      try { return reply(await spotifyLink(url.searchParams.get("u"))); }
      catch (e) { return reply({ error: String(e.message || e) }, 502); }
    }

    // Search: Bandcamp's own search box, for records that never came up on a weekly page.
    if (url.pathname === "/find" && request.method === "GET") {
      try { return reply(await bandcampFind(url.searchParams.get("q"))); }
      catch (e) { return reply({ error: String(e.message || e) }, 502); }
    }

    // The chat (version 19) for visitors without a PIN: let in only when the owner has opened it (the room decides).
    // Their address is kept only as a one-way fingerprint, for bans and the 3-connection limit.
    const chatRoom = async (params) => {
      if (request.headers.get("Upgrade") !== "websocket") return reply({ error: "needs a live connection" }, 426);
      if (!env.CHAT) return reply({ error: "the chat isn't set up" }, 501);
      const inner = new URL("https://chat/");
      for (const [k, v] of Object.entries(params)) inner.searchParams.set(k, v);
      inner.searchParams.set("ip", (await pinHash("ip:" + (request.headers.get("CF-Connecting-IP") || ""))).slice(0, 16));
      return env.CHAT.get(env.CHAT.idFromName("main")).fetch(new Request(inner, { headers: request.headers }));
    };
    if (url.pathname === "/chat" && !url.searchParams.get("auth")) return chatRoom({ crew: "0", nick: url.searchParams.get("nick") || "" });
    if (url.pathname === "/chat-check" && request.method === "GET") {  // before a visitor connects: open? that nickname free?
      if (!env.CHAT) return reply({ open: false, why: "the chat isn't set up" });
      const inner = new URL("https://chat/?check=1");
      inner.searchParams.set("nick", url.searchParams.get("nick") || "");
      inner.searchParams.set("ip", (await pinHash("ip:" + (request.headers.get("CF-Connecting-IP") || ""))).slice(0, 16));
      const r = await env.CHAT.get(env.CHAT.idFromName("main")).fetch(inner);
      return reply(await r.json());
    }

    // Who is asking: the owner (VOTE_KEY) or a person the owner added (found by their PIN).
    const auth = request.headers.get("Authorization") || "";
    // A browser can't add headers to a live (WebSocket) connection, so a session sends its PIN in the address.
    const given = auth.startsWith("Bearer ") ? auth.slice(7)
      : (url.pathname === "/session" || url.pathname === "/chat") ? (url.searchParams.get("auth") || "") : "";
    let user = null, P = "";
    // Wrong PINs: after 10 different ones from one address in 15 minutes, stop checking for a while, so
    // a PIN can't be found by trying them all. Only different PINs count: a device still holding an old
    // PIN sends the same one on every page and mustn't lock out the house. Kept in Cloudflare's cache
    // (free, no KV writes).
    const slot = new Request("https://wrong-pins.invalid/" + encodeURIComponent(request.headers.get("CF-Connecting-IP") || "unknown"));
    const seen = await caches.default.match(slot);
    const wrong = seen ? await seen.json().catch(() => []) : [];
    if (wrong.length >= 20) return reply({ error: "too many wrong PINs: wait 15 minutes" }, 429);
    if (env.VOTE_KEY && given === env.VOTE_KEY) user = "owner";
    else if (given.length >= 4 && given.length <= 40) {
      const name = await env.VOTES.get("k:" + await pinHash(given));
      if (name) { user = name; P = "p:" + name + ":"; }
    }
    if (!user) {
      if (given) {
        const h = (await pinHash(given)).slice(0, 12);
        if (!wrong.includes(h)) {
          wrong.push(h);
          ctx.waitUntil(caches.default.put(slot, new Response(JSON.stringify(wrong), { headers: { "Cache-Control": "max-age=900" } })));
        }
      }
      return reply({ error: "unauthorised" }, 401);
    }
    const owner = user === "owner";
    if (!owner) ctx.waitUntil(markSeen(env, user).catch(() => {}));
    // Co-owners ("admins", version 22): people given the owner's controls (People, the chat's host powers, Sound
    // EQ). Their own likes and bags stay their own; the first owner's PIN (VOTE_KEY) can't be changed from here.
    const admin = owner || (await adminList(env)).includes(user);

    const path = new URL(request.url).pathname;
    if (request.method === "POST" && CHANGES.has(path) && env.PLACES) ctx.waitUntil(roomAsk(env, { action: "changed" }).catch(() => {}));

    if (path === "/check" && request.method === "GET") return reply({ ok: true, user, admin });

    // Places on the decks (version 22): the Decks and auto-mix pull music through here, so only DECK_PLACES
    // devices at once; the owner and co-owners always get in. A place lapses 2 minutes after its last sign of life.
    if (path === "/place" && request.method === "POST") {
      if (!env.PLACES) return reply({ ok: true, taken: 0, max: DECK_PLACES });
      let b;
      try { b = await request.json(); } catch { return reply({ error: "bad json" }, 400); }
      const device = String((b || {}).device || "").slice(0, 40), action = (b || {}).action === "leave" ? "leave" : "take";
      if (!/^[a-z0-9]{6,40}$/.test(device)) return reply({ error: "bad device" }, 400);
      const stub = env.PLACES.get(env.PLACES.idFromName("main"));
      const res = await stub.fetch(new Request("https://places/", { method: "POST", body: JSON.stringify({
        key: user + ":" + device, user, action, kind: String(b.kind || "").slice(0, 10), boss: admin, max: DECK_PLACES }) }));
      return reply(await res.json());
    }

    // A deck session (version 11): every device in it joins one live room (a Durable Object named by the
    // session's code). The device that plays the speaker starts it ("host"); the others join ("guest").
    if (path === "/session") {
      if (request.headers.get("Upgrade") !== "websocket") return reply({ error: "needs a live connection" }, 426);
      if (!env.SESSIONS) return reply({ error: "sessions aren't set up" }, 501);
      const code = String(url.searchParams.get("code") || "").toUpperCase();
      const role = url.searchParams.get("role") === "host" ? "host" : "guest";
      if (!/^[A-Z0-9]{4,6}$/.test(code)) return reply({ error: "bad code" }, 400);
      const name = user === "owner" ? ((await env.VOTES.get("x:owner-name")) || "Site owner") : user;
      const inner = new URL("https://session/");
      inner.searchParams.set("role", role); inner.searchParams.set("name", name); inner.searchParams.set("user", user);
      const stub = env.SESSIONS.get(env.SESSIONS.idFromName(code));
      return stub.fetch(new Request(inner, { headers: request.headers }));
    }

    if (path === "/chat") {  // the crew: always in, under their site name
      const name = owner ? ((await env.VOTES.get("x:owner-name")) || "Site owner") : user;
      return chatRoom({ crew: "1", user, nick: name, admin: admin ? "1" : "0" });
    }

    // --- Sending to each other (version 9): each person's inbox is one key, "x:inbox" under their prefix.
    const prefixOf = (who) => (who === "owner" ? "" : "p:" + who + ":");
    const ownerName = async () => (await env.VOTES.get("x:owner-name")) || "Site owner";
    if (path === "/who" && request.method === "GET") {  // everyone you can send to (not you)
      const out = [];
      if (!owner) out.push({ id: "owner", name: await ownerName() });
      const people = await env.VOTES.list({ prefix: "u:" });
      for (const k of people.keys) { const n = k.name.slice(2); if (n !== user) out.push({ id: n, name: n }); }
      return reply({ me: owner ? await ownerName() : user, people: out });
    }
    if (path === "/me" && request.method === "POST") {  // the owner's name, as others see it
      if (!owner) return reply({ error: "owner only" }, 403);
      let body;
      try { body = await request.json(); } catch { return reply({ error: "bad json" }, 400); }
      const name = String((body || {}).name || "").trim().slice(0, 20);
      if (!name) return reply({ error: "give a name" }, 400);
      await env.VOTES.put("x:owner-name", name);
      return reply({ ok: true, name });
    }
    if (path === "/send" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return reply({ error: "bad json" }, 400); }
      const b = body || {};
      const to = String(b.to || "");
      if (to === user) return reply({ error: "that's you" }, 400);
      if (to !== "owner" && !(await env.VOTES.getWithMetadata("u:" + to)).metadata) {
        return reply({ error: "no one called " + to }, 400);
      }
      const item = cleanItem(b.item);
      if (!item) return reply({ error: "bad item" }, 400);
      const key = prefixOf(to) + "x:inbox";
      const box = (await env.VOTES.get(key, "json")) || { items: [], seen: "" };
      box.items.unshift({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        from: owner ? await ownerName() : user, fromId: user, note: String(b.note || "").slice(0, 200), at: new Date().toISOString(), item });
      box.items = box.items.slice(0, 100);
      await env.VOTES.put(key, JSON.stringify(box));
      return reply({ ok: true });
    }
    if (path === "/inbox" && request.method === "GET") {
      return reply((await env.VOTES.get(prefixOf(user) + "x:inbox", "json")) || { items: [], seen: "" });
    }
    if (path === "/inbox" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return reply({ error: "bad json" }, 400); }
      const b = body || {};
      const key = prefixOf(user) + "x:inbox";
      const box = (await env.VOTES.get(key, "json")) || { items: [], seen: "" };
      if (b.seen) box.seen = new Date().toISOString();
      if (typeof b.remove === "string") box.items = box.items.filter((x) => x.id !== b.remove);
      await env.VOTES.put(key, JSON.stringify(box));
      return reply(box);
    }

    // People: owner only.
    if (path === "/people" && request.method === "GET") {
      if (!admin) return reply({ error: "owner only" }, 403);
      const admins = await adminList(env);
      const out = {};
      let cursor;
      do {
        const page = await env.VOTES.list({ prefix: "u:", cursor });
        for (const k of page.keys) out[k.name.slice(2)] = { at: (k.metadata || {}).at || "", seen: (k.metadata || {}).seen || "", admin: admins.includes(k.name.slice(2)) };
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
      return reply(out);
    }
    // Change your own PIN (version 22), for anyone the owner added. (The owner's PIN is the VOTE_KEY secret.)
    if (path === "/mypin" && request.method === "POST") {
      if (owner) return reply({ error: "The owner's PIN is the vote server's VOTE_KEY: it's changed in Cloudflare, not here." }, 400);
      let b;
      try { b = await request.json(); } catch { return reply({ error: "bad json" }, 400); }
      const pin = String((b || {}).pin || "");
      if (!/^[0-9A-Za-z]{6,20}$/.test(pin)) return reply({ error: "PINs: 6 to 20 letters or numbers." }, 400);
      if (pin === env.VOTE_KEY) return reply({ error: "That PIN is taken." }, 400);
      const hash = await pinHash(pin), taken = await env.VOTES.get("k:" + hash);
      if (taken && taken !== user) return reply({ error: "That PIN is taken." }, 400);
      const old = await env.VOTES.getWithMetadata("u:" + user);
      if (old.metadata && old.metadata.hash && old.metadata.hash !== hash) await env.VOTES.delete("k:" + old.metadata.hash);
      await env.VOTES.put("k:" + hash, user);
      await env.VOTES.put("u:" + user, "", { metadata: Object.assign({}, old.metadata || {}, { hash }) });
      return reply({ ok: true });
    }
    if (path === "/people" && request.method === "POST") {
      if (!admin) return reply({ error: "owner only" }, 403);
      let body;
      try { body = await request.json(); } catch { return reply({ error: "bad json" }, 400); }
      const b = body || {};
      if (typeof b.admin === "boolean") {  // co-owners: only the site owner makes (or unmakes) them
        if (!owner) return reply({ error: "Only the site owner can make co-owners." }, 403);
        if (!(await env.VOTES.getWithMetadata("u:" + b.name)).metadata) return reply({ error: "no one called " + b.name }, 400);
        const list = (await adminList(env, true)).filter((n) => n !== b.name);
        if (b.admin) list.push(b.name);
        await env.VOTES.put("x:admins", JSON.stringify(list));
        adminCache.at = 0;
        return reply({ ok: true, admins: list });
      }
      if (b.remove && b.name === user) return reply({ error: "You can't remove yourself." }, 400);
      if (!owner && (await adminList(env)).includes(b.name) && (b.remove || typeof b.pin === "string")) {
        return reply({ error: "Only the site owner can remove a co-owner or change their PIN." }, 403);
      }
      if (typeof b.name !== "string" || !/^[A-Za-z][A-Za-z0-9 _-]{0,19}$/.test(b.name) || b.name.toLowerCase() === "owner") {
        return reply({ error: "Names: letters, numbers, spaces, - or _, up to 20, starting with a letter." }, 400);
      }
      const old = await env.VOTES.getWithMetadata("u:" + b.name);
      if (b.remove) {  // their votes and crate stay (add them again with a PIN to get it all back)
        if (old.metadata && old.metadata.hash) await env.VOTES.delete("k:" + old.metadata.hash);
        await env.VOTES.delete("u:" + b.name);
        const admins = await adminList(env, true);
        if (admins.includes(b.name)) { await env.VOTES.put("x:admins", JSON.stringify(admins.filter((n) => n !== b.name))); adminCache.at = 0; }
        return reply({ ok: true });
      }
      if (typeof b.pin !== "string" || !/^[0-9A-Za-z]{6,20}$/.test(b.pin)) return reply({ error: "PINs: 6 to 20 letters or numbers." }, 400);
      if (b.pin === env.VOTE_KEY) return reply({ error: "That PIN is taken." }, 400);
      // At most 50 members (version 22), co-owners included: Cloudflare's free lock and Bandcamp's goodwill.
      if (!old.metadata) {
        let count = 0, cursor;
        do { const page = await env.VOTES.list({ prefix: "u:", cursor }); count += page.keys.length; cursor = page.list_complete ? undefined : page.cursor; } while (cursor);
        if (count >= MEMBER_CAP) return reply({ error: "The site is full: " + MEMBER_CAP + " members. Remove someone who isn't using it to make room." }, 400);
      }
      const hash = await pinHash(b.pin);
      const taken = await env.VOTES.get("k:" + hash);
      if (taken && taken !== b.name) return reply({ error: "That PIN is taken." }, 400);
      if (old.metadata && old.metadata.hash && old.metadata.hash !== hash) await env.VOTES.delete("k:" + old.metadata.hash);
      await env.VOTES.put("k:" + hash, b.name);
      await env.VOTES.put("u:" + b.name, "", { metadata: Object.assign({}, old.metadata || {}, { hash, at: (old.metadata && old.metadata.at) || new Date().toISOString() }) });
      return reply({ ok: true });
    }

    // Is the GitHub key there, and does GitHub accept it? (Reads only; starts nothing.)
    if (path === "/github" && request.method === "GET") {
      if (!owner) return reply({ error: "owner only" }, 403);
      const out = { version: 22, has_token: Boolean(env.GH_TOKEN), last_run: await env.VOTES.get("x:lastrun", "json"),
        rebuild: env.PLACES ? await roomAsk(env, { action: "due" }).catch(() => null) : null };
      if (env.GH_TOKEN) {
        const res = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/weekly.yml`, {
          headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "underground-votes" },
        });
        out.github_status = res.status;
        if (!res.ok) out.github_answer = (await res.text()).slice(0, 300);
      }
      return reply(out);
    }

    const listAll = async (prefix) => {
      const out = {};
      let cursor;
      do {
        const page = await env.VOTES.list({ prefix, cursor });
        for (const k of page.keys) if (k.metadata) out[k.name.slice(prefix.length)] = k.metadata;
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
      return out;
    };

    // Named sets: each is its own key holding the set itself (not metadata).
    const readLists = async (prefix) => {
      const out = {};
      let cursor;
      do {
        const page = await env.VOTES.list({ prefix, cursor });
        for (const k of page.keys) {
          const value = await env.VOTES.get(k.name, "json");
          if (value) out[k.name.slice(prefix.length)] = value;
        }
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
      return out;
    };

    // Votes, saved labels, the set crate and sets are read on every page, so a ready copy of each is kept under one key
    // ("x:copy:v:", "x:copy:s:"): one read instead of listing every key (the free plan allows 100,000
    // reads a day but only 1,000 lists). Each change updates the copy; it is rebuilt from the keys
    // themselves every 6 hours, and whenever it is missing, so it can never drift for long.
    const COPY_HOURS = 6;
    const readAll = async (prefix) => {
      const copy = await env.VOTES.get("x:copy:" + prefix, "json");
      if (copy && Date.now() - Date.parse(copy.built) < COPY_HOURS * 3600e3) return copy.items;
      const items = /(^|:)l:$/.test(prefix) ? await readLists(prefix) : await listAll(prefix);
      await env.VOTES.put("x:copy:" + prefix, JSON.stringify({ built: new Date().toISOString(), items }));
      return items;
    };
    const changeCopy = async (prefix, id, meta) => { // meta null = removed
      const copy = await env.VOTES.get("x:copy:" + prefix, "json");
      if (!copy) return; // the next read builds it
      if (meta) copy.items[id] = meta; else delete copy.items[id];
      await env.VOTES.put("x:copy:" + prefix, JSON.stringify(copy));
    };

    if (path === "/votes" && request.method === "GET") return reply(await readAll(P + "v:"));
    if (path === "/saved" && request.method === "GET") return reply(await readAll(P + "s:"));

    // Everyone's data for the hourly update (owner only).
    // Decks data (version 12): each person's hot cues and beat-grid fixes, so they survive clearing the
    // browser and follow you between devices. One record a person; a POST merges track by track, the
    // newest change winning.
    if (path === "/dj" && request.method === "GET") return reply((await env.VOTES.get(P + "x:dj", "json")) || { cues: {}, grid: {} });
    if (path === "/dj" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return reply({ error: "bad json" }, 400); }
      const doc = (await env.VOTES.get(P + "x:dj", "json")) || { cues: {}, grid: {} };
      const okId = (id) => typeof id === "string" && id.length <= 200 && /^(bc:[a-z]+:\d+:\d+|file:.+)$/.test(id);
      const okCues = (v) => Array.isArray(v) && (v.length === 4 || v.length === 8) && v.every((x) => x === null || (typeof x === "number" && x >= 0 && x < 36000));
      const okGrid = (v) => v && typeof v === "object" && [0.5, 1, 2].includes(v.mult) && typeof v.shift === "number" && Math.abs(v.shift) < 5 &&
        (v.bar === null || v.bar === undefined || [0, 1, 2, 3].includes(v.bar));
      let changed = 0;
      for (const [kind, ok] of [["cues", okCues], ["grid", okGrid]]) {
        const got = body && typeof body[kind] === "object" ? body[kind] : {};
        doc[kind] = doc[kind] || {};
        for (const [id, e] of Object.entries(got).slice(0, 500)) {
          if (!okId(id) || !e || typeof e.at !== "number" || !ok(e.v)) continue;
          const have = doc[kind][id];
          if (have && have.at >= e.at) continue;
          doc[kind][id] = { v: kind === "grid" ? { mult: e.v.mult, shift: e.v.shift, bar: e.v.bar ?? null } : e.v, at: e.at };
          changed++;
        }
        const ids = Object.keys(doc[kind]);  // keep the newest 5000 a kind
        if (ids.length > 5000) ids.sort((a, b) => doc[kind][a].at - doc[kind][b].at).slice(0, ids.length - 5000).forEach((id) => delete doc[kind][id]);
      }
      if (changed) await env.VOTES.put(P + "x:dj", JSON.stringify(doc));
      return reply({ ok: true, changed });
    }

    // Each person's own pages (version 14): This week, Still to listen, My taste and Radio made for them by the
    // hourly update (the owner's key sends them all at once), read back by the person's own pages. Kept here,
    // not on the public site, so nobody's likes are published.
    // Each part arrives zipped (base64 gzip) and is only saved when it has changed, to spare the daily saves.
    const PARTS = ["week", "backlog", "taste", "radio", "liked"];
    if (path === "/personal" && request.method === "POST") {
      if (!owner) return reply({ error: "owner only" }, 403);
      let body;
      try { body = await request.json(); } catch { return reply({ error: "bad json" }, 400); }
      const people = await env.VOTES.list({ prefix: "u:" }), names = new Set(people.keys.map((k) => k.name.slice(2)));
      let saved = 0, same = 0;
      for (const [name, doc] of Object.entries(body || {})) {
        if (!names.has(name) || !doc || typeof doc !== "object") continue;
        for (const part of PARTS) {
          if (typeof doc[part] !== "string") continue;
          const key = "p:" + name + ":x:personal:" + part;
          if ((await env.VOTES.get(key)) === doc[part]) { same++; continue; }
          await env.VOTES.put(key, doc[part]);
          saved++;
        }
      }
      return reply({ ok: true, saved, same });
    }
    if (path === "/personal" && request.method === "GET") {
      const part = url.searchParams.get("part");
      if (owner || !PARTS.includes(part)) return reply({});
      const data = await env.VOTES.get(P + "x:personal:" + part);
      return reply(data ? { zip: data } : {});
    }

    // The styles someone ticked on the welcome screen (a start for their taste until their likes take over).
    if (path === "/styles" && request.method === "GET") return reply(owner ? {} : (await env.VOTES.get(P + "x:styles", "json")) || {});
    if (path === "/styles" && request.method === "POST") {
      if (owner) return reply({ error: "only for people" }, 400);
      let body;
      try { body = await request.json(); } catch { return reply({ error: "bad json" }, 400); }
      const styles = Array.isArray(body && body.styles) ? body.styles.filter((s) => typeof s === "string" && s.length <= 40).slice(0, 30) : null;
      if (!styles) return reply({ error: "bad styles" }, 400);
      await env.VOTES.put(P + "x:styles", JSON.stringify({ styles, at: new Date().toISOString() }));
      return reply({ ok: true });
    }
    if (path === "/all" && request.method === "GET" && url.searchParams.get("what") === "styles") {
      if (!owner) return reply({ error: "owner only" }, 403);
      const out = { people: {} };
      const people = await env.VOTES.list({ prefix: "u:" });
      for (const k of people.keys) out.people[k.name.slice(2)] = ((await env.VOTES.get("p:" + k.name.slice(2) + ":x:styles", "json")) || {}).styles || [];
      return reply(out);
    }
    if (path === "/all" && request.method === "GET" && url.searchParams.get("what") === "dj") {
      if (!owner) return reply({ error: "owner only" }, 403);
      const out = { owner: (await env.VOTES.get("x:dj", "json")) || {}, people: {} };
      const people = await env.VOTES.list({ prefix: "u:" });
      for (const k of people.keys) out.people[k.name.slice(2)] = (await env.VOTES.get("p:" + k.name.slice(2) + ":x:dj", "json")) || {};
      return reply(out);
    }

    if (path === "/all" && request.method === "GET") {
      if (!owner) return reply({ error: "owner only" }, 403);
      const what = { votes: "v:", saved: "s:", set: "t:", lists: "l:" }[url.searchParams.get("what")];
      if (!what) return reply({ error: "what?" }, 400);
      const read = (prefix) => readAll(prefix);
      const out = { owner: await read(what), people: {} };
      if (what === "t:" || what === "l:") {  // shared sets: their tracks (for tempo and key) and the sets themselves (backup)
        const all = await env.VOTES.list({ prefix: "c:" });
        out.shared = {};
        for (const k of all.keys) {
          const c = await env.VOTES.get(k.name, "json");
          if (!c) continue;
          if (what === "t:") Object.assign(out.shared, c.items); else out.shared["sh-" + k.name.slice(2)] = c;
        }
      }
      const people = await env.VOTES.list({ prefix: "u:" }); // one list a call; the hourly update makes 4
      for (const k of people.keys) out.people[k.name.slice(2)] = await read("p:" + k.name.slice(2) + ":" + what);
      return reply(out);
    }

    if (path === "/save" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return reply({ error: "bad json" }, 400); }
      const { key, name, url, kind, save } = body || {};
      if (typeof key !== "string" || !/^(bc|dg):[a-z0-9.-]{1,100}$/.test(key) || typeof save !== "boolean") {
        return reply({ error: "bad save" }, 400);
      }
      if (!save) {
        await env.VOTES.delete(P + "s:" + key);
        await changeCopy(P + "s:", key, null);
        return reply({ ok: true });
      }
      if (typeof url !== "string" || !/^https:\/\/[^\s"<>]{1,300}$/.test(url) || !["label", "artist"].includes(kind)) {
        return reply({ error: "bad save" }, 400);
      }
      const meta = { name: String(name || key).slice(0, 200), url, kind, at: new Date().toISOString() };
      await env.VOTES.put(P + "s:" + key, "", { metadata: meta });
      await changeCopy(P + "s:", key, meta);
      return reply({ ok: true });
    }

    if (path === "/set" && request.method === "GET") return reply(await readAll(P + "t:"));

    if (path === "/set" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return reply({ error: "bad json" }, 400); }
      const b = body || {};
      if (typeof b.id !== "string" || !/^bc:(album|track):\d{1,15}:\d{1,3}$/.test(b.id)) {
        return reply({ error: "bad id" }, 400);
      }
      if (b.remove) {
        await env.VOTES.delete(P + "t:" + b.id);
        await changeCopy(P + "t:", b.id, null);
        return reply({ ok: true });
      }
      const found = await env.VOTES.getWithMetadata(P + "t:" + b.id);
      const old = found.metadata || {};
      // A new track: get its tempo and key now (a playlist copied from Spotify sends "quiet" and asks once at the end).
      if (!found.metadata && !b.quiet) ctx.waitUntil(startRun(env, { set_only: "true" }));
      const text = (v, n, fallback) => (typeof v === "string" ? v.slice(0, n) : fallback);
      const meta = {
        title: text(b.title, 120, old.title || ""), artist: text(b.artist, 80, old.artist || ""),
        release: text(b.release, 100, old.release || ""), rkey: text(b.rkey, 40, old.rkey || ""),
        url: typeof b.url === "string" && /^https:\/\/[^\s"<>]{1,200}$/.test(b.url) ? b.url : (old.url || ""),
        n: Number.isInteger(b.n) ? b.n : (old.n || 0),
        note: text(b.note, 200, old.note || ""),
        bought: typeof b.bought === "boolean" ? b.bought : Boolean(old.bought),
        at: old.at || new Date().toISOString(),
      };
      await env.VOTES.put(P + "t:" + b.id, "", { metadata: meta });
      await changeCopy(P + "t:", b.id, meta);
      return reply({ ok: true, item: meta });
    }

    // --- Shared sets (version 10): one copy under "c:<id>" that every member can edit. To the pages they
    // look like ordinary sets with the id "sh-<id>" (so + Set, dragging and the Decks all just work),
    // plus who's in them and the details of every track (a member's tracks needn't be in your crate).
    // Each person keeps a short index of their shared sets ("x:shared" under their prefix).
    const nameOf = async (id) => (id === "owner" ? await ownerName() : id);
    const sharedIndex = async (who) => (await env.VOTES.get(prefixOf(who) + "x:shared", "json")) || [];
    const setIndex = async (who, cid, on) => {
      const list = await sharedIndex(who);
      const next = on ? [...new Set(list.concat([cid]))] : list.filter((x) => x !== cid);
      if (next.join() !== list.join()) await env.VOTES.put(prefixOf(who) + "x:shared", JSON.stringify(next));
    };
    const sharedView = async (cid, c) => ({
      name: c.name, tracks: c.tracks, at: c.at, shared: true, creator: c.creator, mine: c.creator === user, edited: c.edited || null,
      members: await Promise.all(c.members.map(async (m) => ({ id: m, name: await nameOf(m) }))), items: c.items,
    });
    const readShared = async () => {
      const out = {};
      for (const cid of await sharedIndex(user)) {
        const c = await env.VOTES.get("c:" + cid, "json");
        if (c && c.members.includes(user)) out["sh-" + cid] = await sharedView(cid, c);
      }
      return out;
    };
    const validMembers = async (ids) => {
      const out = [];
      for (const m of Array.isArray(ids) ? ids.slice(0, 10) : []) {
        if (typeof m !== "string") continue;
        if (m === "owner" || (await env.VOTES.getWithMetadata("u:" + m)).metadata) out.push(m);
      }
      return out;
    };
    // Track details for new tracks in a shared set, from the crate of whoever added them.
    const fillItems = async (c, tracks) => {
      const by = await nameOf(user);
      for (const t of tracks) {
        if (c.items[t]) continue;
        const found = await env.VOTES.getWithMetadata(P + "t:" + t);
        const m = found.metadata || {};
        c.items[t] = { title: m.title || "", artist: m.artist || "", release: m.release || "", rkey: m.rkey || "",
                       url: m.url || "", n: m.n || 0, by };
      }
      for (const t of Object.keys(c.items)) if (!tracks.includes(t)) delete c.items[t];
    };

    // Make a set shared (moving it out of your own sets), or change who's in it (whoever started it).
    if (path === "/share-set" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return reply({ error: "bad json" }, 400); }
      const b = body || {};
      const members = (await validMembers(b.members)).filter((m) => m !== user);
      if (typeof b.id === "string" && b.id.startsWith("sh-")) {
        const cid = b.id.slice(3), c = await env.VOTES.get("c:" + cid, "json");
        if (!c) return reply({ error: "no such set" }, 404);
        if (c.creator !== user) return reply({ error: "only whoever shared it can change who's in it" }, 403);
        const next = [user].concat(members);
        for (const m of c.members) if (!next.includes(m)) await setIndex(m, cid, false);
        for (const m of next) await setIndex(m, cid, true);
        c.members = next;
        await env.VOTES.put("c:" + cid, JSON.stringify(c));
        return reply({ ok: true, id: b.id, list: await sharedView(cid, c) });
      }
      if (typeof b.id !== "string" || !/^[a-z0-9-]{1,60}$/.test(b.id)) return reply({ error: "bad id" }, 400);
      if (!members.length) return reply({ error: "pick who to share it with" }, 400);
      const own = await env.VOTES.get(P + "l:" + b.id, "json");
      if (!own) return reply({ error: "no such set" }, 404);
      const cid = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const c = { name: own.name, tracks: own.tracks, items: {}, creator: user, members: [user].concat(members), at: own.at || new Date().toISOString() };
      await fillItems(c, c.tracks);
      await env.VOTES.put("c:" + cid, JSON.stringify(c));
      for (const m of c.members) await setIndex(m, cid, true);
      await env.VOTES.delete(P + "l:" + b.id);
      await changeCopy(P + "l:", b.id, null);
      return reply({ ok: true, id: "sh-" + cid, list: await sharedView(cid, c) });
    }

    // A deck session's tracklist, saved as a shared set for everyone who played (from the speaker device).
    // The tracks come from everyone's bags, so their details come with them.
    if (path === "/session-set" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return reply({ error: "bad json" }, 400); }
      const b = body || {}, str = (x, n) => (typeof x === "string" ? x.slice(0, n) : "");
      const list = (Array.isArray(b.tracks) ? b.tracks : []).slice(0, 200)
        .filter((t) => t && typeof t.id === "string" && /^[a-z]+:[a-z]+:\d+:\d+$/.test(t.id));
      if (!list.length) return reply({ error: "no tracks" }, 400);
      const c = { name: str(b.name, 80) || "B2B session", tracks: [], items: {}, creator: user,
        members: [user].concat((await validMembers(b.members)).filter((m) => m !== user)), at: new Date().toISOString() };
      for (const t of list) {
        if (c.items[t.id]) continue;
        c.tracks.push(t.id);
        c.items[t.id] = { title: str(t.title, 200), artist: str(t.artist, 200), release: str(t.release, 200), rkey: str(t.rkey, 60),
          url: /^https:\/\/[^\s"<>]+$/.test(t.url || "") ? t.url.slice(0, 300) : "", n: Number(t.n) || 0, by: str(t.by, 40) || (await nameOf(user)) };
      }
      const cid = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      await env.VOTES.put("c:" + cid, JSON.stringify(c));
      for (const m of c.members) await setIndex(m, cid, true);
      return reply({ ok: true, id: "sh-" + cid, list: await sharedView(cid, c) });
    }

    if (path === "/lists" && request.method === "GET") {
      return reply(Object.assign({}, await readAll(P + "l:"), await readShared()));
    }

    if (path === "/lists" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return reply({ error: "bad json" }, 400); }
      const b = body || {};
      if (typeof b.id !== "string" || !/^[a-z0-9-]{1,60}$/.test(b.id)) return reply({ error: "bad id" }, 400);
      if (b.id.startsWith("sh-")) {  // a shared set: any member can change it
        const cid = b.id.slice(3), c = await env.VOTES.get("c:" + cid, "json");
        if (!c || !c.members.includes(user)) return reply({ error: "not one of your sets" }, 404);
        if (b.remove) {  // whoever started it deletes it for everyone; anyone else just leaves
          if (c.creator === user) {
            for (const m of c.members) await setIndex(m, cid, false);
            await env.VOTES.delete("c:" + cid);
          } else {
            c.members = c.members.filter((m) => m !== user);
            await setIndex(user, cid, false);
            await env.VOTES.put("c:" + cid, JSON.stringify(c));
          }
          return reply({ ok: true });
        }
        const tracks = Array.isArray(b.tracks) ? b.tracks : c.tracks;
        if (tracks.length > 300 || !tracks.every((t) => typeof t === "string" && /^bc:(album|track):\d{1,15}:\d{1,3}$/.test(t))) {
          return reply({ error: "bad tracks" }, 400);
        }
        if (typeof b.name === "string" && b.name.trim()) c.name = b.name.trim().slice(0, 60);
        c.tracks = [...new Set(tracks)];
        await fillItems(c, c.tracks);
        c.edited = { by: await nameOf(user), at: new Date().toISOString() };
        await env.VOTES.put("c:" + cid, JSON.stringify(c));
        if (b.run) ctx.waitUntil(startRun(env, { set_only: "true" }));
        return reply({ ok: true, list: await sharedView(cid, c) });
      }
      if (b.remove) {
        await env.VOTES.delete(P + "l:" + b.id);
        await changeCopy(P + "l:", b.id, null);
        return reply({ ok: true });
      }
      const old = (await env.VOTES.get(P + "l:" + b.id, "json")) || {};
      const tracks = Array.isArray(b.tracks) ? b.tracks : (old.tracks || []);
      if (tracks.length > 300 || !tracks.every((t) => typeof t === "string" && /^bc:(album|track):\d{1,15}:\d{1,3}$/.test(t))) {
        return reply({ error: "bad tracks" }, 400);
      }
      const list = {
        name: typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 60) : (old.name || "Set"),
        tracks: [...new Set(tracks)],
        at: old.at || new Date().toISOString(),
      };
      await env.VOTES.put(P + "l:" + b.id, JSON.stringify(list));
      if (b.run) ctx.waitUntil(startRun(env, { set_only: "true" })); // a whole playlist added: one update for all of it
      await changeCopy(P + "l:", b.id, list);
      return reply({ ok: true, list });
    }

    if (path === "/vote" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return reply({ error: "bad json" }, 400); }
      const { key, vote, url: found } = body || {};
      if (typeof key !== "string" || !/^(bc|dg):\d{1,20}$/.test(key) || ![1, -1, 0].includes(vote)) {
        return reply({ error: "bad vote" }, 400);
      }
      if (vote === 0) {
        await env.VOTES.delete(P + "v:" + key);
        await changeCopy(P + "v:", key, null);
      } else {
        const meta = { vote, at: new Date().toISOString() };
        // A record found with Search (not on any weekly page): its Bandcamp link, so the hourly update can add it.
        if (typeof found === "string" && /^https:\/\/[^\s"<>\/]{3,100}\/(album|track)\/[^\s"<>]{1,200}$/.test(found)) meta.url = found;
        await env.VOTES.put(P + "v:" + key, "", { metadata: meta });
        await changeCopy(P + "v:", key, meta);
      }
      return reply({ ok: true });
    }

    return reply({ error: "not found" }, 404);
  },
};

// Spotify: the public embed page for a track, album or playlist holds its name, artists and (for an album or
// playlist) up to 100 tracks.
async function spotifyLink(link) {
  const m = /(?:open\.spotify\.com\/(?:intl-[a-z-]+\/)?|spotify:)(track|album|playlist)[\/:]([A-Za-z0-9]{22})/.exec(String(link || ""));
  if (!m) throw new Error("not a Spotify track, album or playlist link");
  const res = await fetch(`https://open.spotify.com/embed/${m[1]}/${m[2]}`, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; underground-uk search)", "Accept-Language": "en" },
    cf: { cacheTtl: 3600, cacheEverything: true },
  });
  if (!res.ok) throw new Error("spotify " + res.status);
  const found = /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/.exec(await res.text());
  if (!found) throw new Error("Spotify's page has changed");
  const e = ((((JSON.parse(found[1]).props || {}).pageProps || {}).state || {}).data || {}).entity;
  if (!e) throw new Error("Spotify didn't say what this is (a private playlist?)");
  const names = (t) => String(t || "").split(/,\s*/).map((x) => x.trim()).filter(Boolean);
  const pics = ((e.visualIdentity || {}).image || []).slice().sort((x, y) => (y.maxWidth || 0) - (x.maxWidth || 0));
  const art = (pics[0] || {}).url || ((((e.coverArt || {}).sources) || [])[0] || {}).url || "";
  const by = e.artists ? e.artists.map((a) => a.name) : names(e.subtitle);
  const idOf = (uri) => String(uri || "").split(":").pop();
  const tracks = m[1] === "track"
    ? [{ title: e.name || e.title || "", artists: by, id: m[2] }]
    : (e.trackList || []).map((t) => ({ title: t.title || "", artists: names(t.subtitle), id: idOf(t.uri) }));
  return { kind: m[1], id: m[2], name: e.name || e.title || "", by, art, link: `https://open.spotify.com/${m[1]}/${m[2]}`, tracks };
}

// Something sent to a friend: a record, one track of it, or a whole set (a copy of its tracks).
function cleanItem(it) {
  if (!it || typeof it !== "object") return null;
  const text = (v, n) => (typeof v === "string" ? v.slice(0, n) : "");
  const link = (v) => (typeof v === "string" && /^https:\/\/[^\s"<>]{1,300}$/.test(v) ? v : "");
  const setId = /^bc:(album|track):\d{1,15}:\d{1,3}$/;
  if (it.kind === "set") {
    const tracks = (Array.isArray(it.tracks) ? it.tracks : []).filter((t) => t && setId.test(t.id)).slice(0, 150)
      .map((t) => ({ id: t.id, title: text(t.title, 120), artist: text(t.artist, 80), release: text(t.release, 100),
                     rkey: text(t.rkey, 40), url: link(t.url), n: Number.isInteger(t.n) ? t.n : 0 }));
    if (!tracks.length) return null;
    return { kind: "set", name: text(it.name, 60) || "A set", tracks };
  }
  if (it.kind !== "release" && it.kind !== "track") return null;
  if (typeof it.ref !== "string" || !/^[a-z]{2,10}:[A-Za-z0-9:._-]{1,100}$/.test(it.ref)) return null;
  const out = { kind: it.kind, ref: it.ref, key: /^(bc|dg):\d{1,20}$/.test(it.key || "") ? it.key : "",
    title: text(it.title, 120), artist: text(it.artist, 80), art: link(it.art), url: link(it.url) };
  if (it.kind === "track") { out.n = Number.isInteger(it.n) ? it.n : 0; out.track = text(it.track, 120); }
  return out;
}

// A PIN is never stored: only this hash of it, to find whose it is.
async function pinHash(pin) {
  const data = new TextEncoder().encode("underground-votes:" + pin);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Bandcamp's search (the suggestions under its search box): albums and tracks only, up to 24.
async function bandcampFind(q) {
  q = String(q || "").trim();
  if (q.length < 2 || q.length > 80) throw new Error("bad search");
  const res = await fetch("https://bandcamp.com/api/bcsearch_public_api/1/autocomplete_elastic", {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": "Mozilla/5.0 (compatible; underground-uk search)" },
    body: JSON.stringify({ search_text: q, search_filter: "", full_page: false, fan_id: null }),
  });
  if (!res.ok) throw new Error("bandcamp " + res.status);
  const data = await res.json();
  const found = ((data.auto || {}).results || [])
    .filter((r) => (r.type === "a" || r.type === "t") && r.id && r.item_url_path)
    .slice(0, 24)
    .map((r) => ({ kind: r.type === "a" ? "album" : "track", id: String(r.id), title: r.name || "",
                   artist: r.band_name || "", url: r.item_url_path, art: r.img || "", album: r.album_name || "" }));
  return { results: found };
}

// Reads the track list from Bandcamp's own embedded player page for one release.
const MEMBER_CAP = 50;
const DECK_PLACES = 10;

// Who has a place on the decks: written down (the room is put away when nobody's asked for a while).
export class Places {
  constructor(state) { this.state = state; this.held = null; }
  async fetch(request) {
    const b = await request.json();
    const json = (o) => new Response(JSON.stringify(o), { headers: { "Content-Type": "application/json" } });
    // Also kept here: when something last changed, and when the rebuild last ran (see rebuildIfChanged).
    if (b.action === "changed") { await this.state.storage.put("changed", Date.now()); return json({ ok: true }); }
    if (b.action === "ran") { await this.state.storage.put("ran", Date.now()); return json({ ok: true }); }
    if (b.action === "due") {
      const changed = (await this.state.storage.get("changed")) || 0, ran = (await this.state.storage.get("ran")) || 0;
      return json({ due: changed > ran, changed, ran });
    }
    if (!this.held) this.held = (await this.state.storage.get("held")) || {};
    const now = Date.now();
    for (const [k, v] of Object.entries(this.held)) if (now - v.at > 120000) delete this.held[k];
    const out = (ok) => new Response(JSON.stringify({ ok, taken: Object.keys(this.held).length, max: b.max }), { headers: { "Content-Type": "application/json" } });
    if (b.action === "leave") { delete this.held[b.key]; await this.state.storage.put("held", this.held); return out(true); }
    if (!this.held[b.key] && !b.boss && Object.keys(this.held).length >= b.max) return out(false);
    this.held[b.key] = { at: now, user: b.user, kind: b.kind };
    await this.state.storage.put("held", this.held);
    return out(true);
  }
}

// The admins' names, kept a minute in this copy of the worker (one read a minute, not one a request).
const adminCache = { at: 0, list: [] };
async function adminList(env, fresh) {
  if (!fresh && Date.now() - adminCache.at < 60000) return adminCache.list;
  adminCache.list = (await env.VOTES.get("x:admins", "json")) || [];
  adminCache.at = Date.now();
  return adminCache.list;
}

// The day each person was last on (version 22), for the owner's People list: one save a day at most.
const seenHere = new Map();
async function markSeen(env, user) {
  const day = new Date().toISOString().slice(0, 10);
  if (seenHere.get(user) === day) return;
  seenHere.set(user, day);
  const u = await env.VOTES.getWithMetadata("u:" + user);
  if (!u.metadata || u.metadata.seen === day) return;
  await env.VOTES.put("u:" + user, "", { metadata: Object.assign({}, u.metadata, { seen: day }) });
}

async function bandcampTracks(ref, fresh) {
  const m = /^bc:(album|track):(\d{1,15})$/.exec(ref || "");
  if (!m) throw new Error("bad ref");
  const res = await fetch(`https://bandcamp.com/EmbeddedPlayer/${m[1]}=${m[2]}/`, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; underground-uk player)" },
    cf: fresh ? { cacheTtl: 0 } : { cacheTtl: 3600, cacheEverything: true }, // links last about a day; keep them an hour
  });
  if (!res.ok) throw new Error("bandcamp " + res.status);
  const found = /data-player-data="([^"]+)"/.exec(await res.text());
  if (!found) return { tracks: [], formats: [], link: "", art: "", noStream: true }; // streaming turned off
  const data = JSON.parse(unescapeHtml(found[1]));
  const tracks = (data.tracks || [])
    .filter((t) => t.file && t.file["mp3-128"])
    .map((t) => ({ title: t.title || "", artist: t.artist || "", duration: t.duration || 0, url: t.file["mp3-128"] }));
  const formats = [...new Set((data.packages || []).map((p) => p.type_name).filter(Boolean))];
  return { tracks, formats, link: data.linkback || "", art: data.album_art_lg || "", noStream: !tracks.length };
}

function unescapeHtml(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

// The live room for one deck session. It passes each message on to everyone else in the room, answers
// clock pings (so devices can agree on the time to a few milliseconds), keeps the host's last full
// state for anyone joining, and keeps a list of who's in. Uses hibernating WebSockets, so it costs
// nothing between messages.
export class Session {
  constructor(state, env) { this.state = state; this.env = env; this.full = null; }

  people() {
    return this.state.getWebSockets().filter((w) => w.readyState === 1).map((w) => w.deserializeAttachment() || {})
      .map((a) => ({ id: a.id, name: a.name, role: a.role, user: a.user }));
  }
  tell(msg, except) {
    const text = typeof msg === "string" ? msg : JSON.stringify(msg);
    for (const w of this.state.getWebSockets()) if (w !== except && w.readyState === 1) { try { w.send(text); } catch (e) { /* gone */ } }
  }

  async fetch(request) {
    const u = new URL(request.url);
    const role = u.searchParams.get("role");
    const hostIn = this.people().some((p) => p.role === "host");
    if (role === "guest" && !hostIn) return new Response("no session with that code", { status: 404 });
    if (role === "host" && hostIn) return new Response("that code is in use", { status: 409 });
    const [client, server] = Object.values(new WebSocketPair());
    this.state.acceptWebSocket(server);
    const me = { id: Math.random().toString(36).slice(2, 8), role, name: u.searchParams.get("name") || "Someone", user: u.searchParams.get("user") || "" };
    server.serializeAttachment(me);
    server.send(JSON.stringify({ t: "hello", you: me.id, s: Date.now() }));
    if (role === "guest" && this.full) server.send(this.full);
    this.tell({ t: "people", people: this.people() });
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, data) {
    let m;
    try { m = JSON.parse(data); } catch (e) { return; }
    if (!m || typeof m !== "object") return;
    if (m.t === "ping") { ws.send(JSON.stringify({ t: "pong", c: m.c, s: Date.now() })); return; }
    const me = ws.deserializeAttachment() || {};
    m.from = me.id; m.name = me.name; m.role = me.role;
    const text = JSON.stringify(m);
    if (m.t === "full" && me.role === "host") this.full = text;
    this.tell(text, ws);
  }

  webSocketClose(ws) { this.gone(ws); }
  webSocketError(ws) { this.gone(ws); }
  gone(ws) {
    const me = ws.deserializeAttachment() || {};
    try { ws.close(1000, "bye"); } catch (e) { /* already closed */ }
    if (me.role === "host") {  // no speaker, no session: everyone's told, and the room empties
      this.full = null;
      this.tell({ t: "end" }, ws);
      for (const w of this.state.getWebSockets()) if (w !== ws) { try { w.close(1000, "session ended"); } catch (e) { /* gone */ } }
    } else this.tell({ t: "people", people: this.people().filter((p) => p.id !== me.id) }, ws);
  }
}

// The chat (version 19): IRC-style channels in one live room. The crew (signed in with a PIN) can always come
// in; anyone else only once the owner has typed /open on, and then with a nickname and the limits below.
// The owner is the operator (@): /kick, /ban, /del, /topic, /filter, /reports, /open. Links may only point at
// Bandcamp. Each channel keeps its last 200 messages. Hibernating WebSockets: no cost between messages.
const CHAT_CHANNELS = ["#lobby", "#soul", "#jazz", "#disco", "#crate-digs", "#dnb"];
const CHAT_REACTS = ["🔥", "💿", "👍", "😍", "😂"];
const CHAT_KEEP = 200, CHAT_SEND = 100, CHAT_MAX_LEN = 400, CHAT_MAX_CHANNELS = 40;
// Nicknames a visitor can't take, so nobody can pass as the operator or the site.
const CHAT_RESERVED = /^(owner|admin|administrator|op|operator|mod|moderator|crew|server|system|crate[-_]?digging|chanserv|nickserv)$/i;
const chatClean = (s, n) => String(s || "").replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e]/g, " ").trim().slice(0, n);

// A record as the chat keeps it: Bandcamp only, every field cleaned. null if it isn't one.
function chatRecord(r) {
  r = r || {};
  const url = String(r.url || "");
  if (!/^https:\/\/([a-z0-9-]+\.)*bandcamp\.com\//i.test(url)) return null;
  const art = String(r.art || "");
  return { key: chatClean(r.key, 40), title: chatClean(r.title, 120), artist: chatClean(r.artist, 120), url,
    art: /^https:\/\/f4\.bcbits\.com\//.test(art) ? art : "", track: chatClean(r.track, 120),
    ref: /^(bc|sp):(album|track):[A-Za-z0-9]{1,40}$/.test(String(r.ref || "")) ? String(r.ref) : "",
    n: Number.isInteger(r.n) && r.n >= 0 && r.n < 200 ? r.n : undefined };
}

export class ChatRoom {
  constructor(state, env) { this.state = state; this.env = env; this.cfg = null; }

  async settings() {
    if (!this.cfg) this.cfg = (await this.state.storage.get("cfg")) || { open: false, bans: [], filter: [], topics: {}, channels: CHAT_CHANNELS, reports: [] };
    return this.cfg;
  }
  async save() { await this.state.storage.put("cfg", this.cfg); }
  socks() { return this.state.getWebSockets().filter((w) => w.readyState === 1); }
  who(ws) { return ws.deserializeAttachment() || {}; }
  send(ws, m) { try { ws.send(JSON.stringify(m)); } catch (e) { /* gone */ } }
  tell(chan, m, except) { for (const w of this.socks()) if (w !== except && (!chan || (this.who(w).chans || []).includes(chan))) this.send(w, m); }
  names(chan) { return this.socks().map((w) => this.who(w)).filter((a) => (a.chans || []).includes(chan)).map((a) => ({ nick: a.nick, crew: a.crew, op: a.owner })); }
  async history(chan) { return (await this.state.storage.get("m:" + chan)) || []; }
  async keep(chan, m) { const h = await this.history(chan); h.push(m); await this.state.storage.put("m:" + chan, h.slice(-CHAT_KEEP)); }
  notice(ws, text) { this.send(ws, { t: "notice", text }); }

  async fetch(request) {
    const u = new URL(request.url), cfg = await this.settings();
    const crew = u.searchParams.get("crew") === "1", owner = crew && (u.searchParams.get("user") === "owner" || u.searchParams.get("admin") === "1");
    const ip = u.searchParams.get("ip") || "";
    let nick = chatClean(u.searchParams.get("nick"), 16);
    const refuse = (why, status) => u.searchParams.get("check")
      ? new Response(JSON.stringify({ open: cfg.open, ok: false, why }), { headers: { "Content-Type": "application/json" } })
      : new Response(why, { status });
    if (!crew && !cfg.open) return refuse("The chat is for members only for now.", 403);
    if (!crew) {
      if (!/^[A-Za-z0-9_\-]{2,16}$/.test(nick)) return refuse("Pick a nickname: 2 to 16 letters, numbers, _ or -.", 400);
      if (CHAT_RESERVED.test(nick)) return refuse("That nickname is reserved.", 409);
      const crewNames = ((await this.state.storage.get("crew")) || []).map((n) => n.toLowerCase());
      if (crewNames.includes(nick.toLowerCase())) return refuse("That nickname belongs to a member.", 409);
      if (cfg.bans.some((b) => b.ip === ip || b.nick === nick.toLowerCase())) return refuse("You're banned from the chat.", 403);
      if (this.socks().some((w) => this.who(w).nick.toLowerCase() === nick.toLowerCase())) return refuse("That nickname is in use.", 409);
      if (this.socks().filter((w) => this.who(w).ip === ip && !this.who(w).crew).length >= 3) return refuse("Too many connections.", 429);
      if (u.searchParams.get("check")) return new Response(JSON.stringify({ open: true, ok: true }), { headers: { "Content-Type": "application/json" } });
    } else {
      const crewNames = (await this.state.storage.get("crew")) || [];
      if (!crewNames.includes(nick)) { crewNames.push(nick); await this.state.storage.put("crew", crewNames); }
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.state.acceptWebSocket(server);
    const me = { id: Math.random().toString(36).slice(2, 8), nick, crew, owner, user: u.searchParams.get("user") || "", ip, chans: [], last: 0 };
    server.serializeAttachment(me);
    this.send(server, { t: "hello", nick, crew, owner, open: cfg.open, channels: cfg.channels.map((c) => ({ name: c, topic: cfg.topics[c] || "" })),
      reports: owner ? cfg.reports.length : undefined,
      people: crew ? (await this.crewNames()).filter((n) => n !== nick) : undefined, dms: crew ? await this.dmIndex(nick) : undefined });
    await this.join(server, "#lobby");
    return new Response(null, { status: 101, webSocket: client });
  }

  async join(ws, chan) {
    const me = this.who(ws), cfg = await this.settings();
    if (!/^#[a-z0-9\-]{2,20}$/.test(chan)) { this.notice(ws, "Channel names look like #soul: 2 to 20 small letters, numbers or -."); return; }
    if (!cfg.channels.includes(chan)) {
      if (cfg.channels.length >= CHAT_MAX_CHANNELS) { this.notice(ws, "There are enough channels for now."); return; }
      cfg.channels.push(chan); await this.save();
      this.tell(null, { t: "channels", channels: cfg.channels.map((c) => ({ name: c, topic: cfg.topics[c] || "" })) });
    }
    if (!me.chans.includes(chan)) { me.chans.push(chan); ws.serializeAttachment(me); }
    this.send(ws, { t: "joined", chan, topic: cfg.topics[chan] || "", history: (await this.history(chan)).slice(-CHAT_SEND), names: this.names(chan) });
    this.tell(chan, { t: "join", chan, nick: me.nick, crew: me.crew, op: me.owner }, ws);
  }

  find(nick) { return this.socks().find((w) => this.who(w).nick.toLowerCase() === String(nick || "").toLowerCase()); }

  async webSocketMessage(ws, data) {
    let m;
    try { m = JSON.parse(data); } catch (e) { return; }
    if (!m || typeof m !== "object") return;
    const me = this.who(ws), cfg = await this.settings();
    const chan = String(m.chan || "");
    if (m.t === "report") {
      const h = await this.history(chan), msg = h.find((x) => x.id === m.id);
      if (msg) {
        cfg.reports.push({ chan, id: msg.id, nick: msg.nick, text: msg.text || (msg.rec && msg.rec.title) || "", by: me.nick, at: Date.now() });
        cfg.reports = cfg.reports.slice(-100); await this.save();
        for (const w of this.socks()) if (this.who(w).owner) this.notice(w, "⚑ " + me.nick + " reported “" + ((msg.rec && msg.rec.title) || msg.text || "") + "”, posted by " + msg.nick + " in " + chan + ". Tap it to delete it, or tap their name.");
      }
      this.notice(ws, "Thanks, the operator has been told.");
      return;
    }
    if (m.t === "react") {
      if (!CHAT_REACTS.includes(m.emoji)) return;
      const h = await this.history(chan), msg = h.find((x) => x.id === m.id);
      if (!msg) return;
      const r = msg.reacts = msg.reacts || {};
      const list = r[m.emoji] = r[m.emoji] || [];
      const at = list.indexOf(me.nick);
      if (at >= 0) list.splice(at, 1); else list.push(me.nick);
      if (!list.length) delete r[m.emoji];
      await this.state.storage.put("m:" + chan, h);
      this.tell(chan, { t: "react", chan, id: msg.id, reacts: r });
      return;
    }
    if (m.t === "dm") { await this.dm(ws, me, m); return; }
    if (m.t === "dmhist") { await this.dmHistory(ws, me, String(m.with || "")); return; }
    if (m.t !== "say" && m.t !== "rec") return;
    let text = chatClean(m.text, CHAT_MAX_LEN);
    if (m.t === "say" && text.startsWith("/")) { await this.command(ws, me, cfg, chan, text); return; }
    // The rooms are for records only (version 21): no talk to look after. Talking is in private messages, crew only.
    if (m.t === "say") { this.notice(ws, "The rooms are for records: share one with 🎵." + (me.crew ? " To talk, message another member." : "")); return; }
    if (!me.chans.includes(chan)) { this.notice(ws, "Join " + chan + " first."); return; }
    const now = Date.now(), gap = me.crew ? 1000 : 8000;
    if (now - me.last < gap) { this.notice(ws, "Slow down a little: one message every " + gap / 1000 + " seconds."); return; }
    const rec = chatRecord(m.rec);
    if (!rec) { this.notice(ws, "Only Bandcamp records can be posted."); return; }
    me.last = now; ws.serializeAttachment(me);
    const msg = { id: now.toString(36) + Math.random().toString(36).slice(2, 5), at: now, chan, nick: me.nick, crew: me.crew, op: me.owner,
      text: "", rec };
    await this.keep(chan, msg);
    this.tell(chan, { t: "msg", msg });
  }

  // Private messages (version 21): between two of the crew, kept for the two of them (last 200 each pair).
  dmKey(a, b) { return "d:" + [a.toLowerCase(), b.toLowerCase()].sort().join("|"); }
  async crewNames() { return (await this.state.storage.get("crew")) || []; }
  async dmIndex(nick) { return (await this.state.storage.get("di:" + nick.toLowerCase())) || {}; }
  async dm(ws, me, m) {
    if (!me.crew) { this.notice(ws, "Private messages are for members."); return; }
    const to = (await this.crewNames()).find((n) => n.toLowerCase() === String(m.to || "").toLowerCase());
    if (!to || to === me.nick) { this.notice(ws, "They can't be messaged here."); return; }
    const now = Date.now();
    if (now - (me.lastDm || 0) < 700) { this.notice(ws, "Slow down a little."); return; }
    const text = chatClean(m.text, 1000), rec = m.rec ? chatRecord(m.rec) : null;
    if (!text && !rec) return;
    me.lastDm = now; ws.serializeAttachment(me);
    const msg = { id: now.toString(36) + Math.random().toString(36).slice(2, 5), at: now, from: me.nick, to, text, rec: rec || undefined };
    const key = this.dmKey(me.nick, to), h = (await this.state.storage.get(key)) || [];
    h.push(msg);
    await this.state.storage.put(key, h.slice(-CHAT_KEEP));
    for (const [a, b] of [[me.nick, to], [to, me.nick]]) {
      const ix = await this.dmIndex(a);
      ix[b] = { at: now, last: (msg.from === a ? "You: " : "") + (text || "🎵 " + rec.title).slice(0, 60) };
      await this.state.storage.put("di:" + a.toLowerCase(), ix);
    }
    for (const w of this.socks()) { const a = this.who(w); if (a.crew && (a.nick === me.nick || a.nick === to)) this.send(w, { t: "dm", msg }); }
  }
  async dmHistory(ws, me, other) {
    if (!me.crew || !other) return;
    this.send(ws, { t: "dmhist", with: other, history: ((await this.state.storage.get(this.dmKey(me.nick, other))) || []).slice(-CHAT_SEND) });
  }

  async command(ws, me, cfg, chan, line) {
    const [cmd, ...rest] = line.slice(1).split(/\s+/);
    const arg = rest.join(" ");
    const op = me.owner;
    const opOnly = () => { this.notice(ws, "Only the operator can do that."); };
    switch ((cmd || "").toLowerCase()) {
      case "join": case "j": await this.join(ws, (arg.startsWith("#") ? arg : "#" + arg).toLowerCase()); return;
      case "part": case "leave": {
        const c = (arg || chan).toLowerCase();
        me.chans = me.chans.filter((x) => x !== c); ws.serializeAttachment(me);
        this.send(ws, { t: "parted", chan: c }); this.tell(c, { t: "part", chan: c, nick: me.nick });
        return;
      }
      case "me": {  // an action: "* Dave spins a record"
        await this.webSocketMessage(ws, JSON.stringify({ t: "say", chan, text: arg, me: true }));
        return;
      }
      case "nick": {
        if (me.crew) { this.notice(ws, "Members' nicknames are their site name."); return; }
        const n = chatClean(arg, 16), crewNames = ((await this.state.storage.get("crew")) || []).map((x) => x.toLowerCase());
        if (!/^[A-Za-z0-9_\-]{2,16}$/.test(n) || CHAT_RESERVED.test(n) || crewNames.includes(n.toLowerCase()) || this.find(n)) { this.notice(ws, "That nickname can't be used."); return; }
        const old = me.nick; me.nick = n; ws.serializeAttachment(me);
        this.send(ws, { t: "you", nick: n });
        for (const c of me.chans) this.tell(c, { t: "nick", chan: c, old, nick: n });
        return;
      }
      case "names": this.send(ws, { t: "names", chan, names: this.names(chan) }); return;
      case "list": this.notice(ws, "Channels: " + cfg.channels.map((c) => c + " (" + this.names(c).length + ")").join(", ")); return;
      case "topic": {
        if (!op && !me.crew) { opOnly(); return; }
        cfg.topics[chan] = chatClean(arg, 160); await this.save();
        this.tell(chan, { t: "topic", chan, topic: cfg.topics[chan], nick: me.nick });
        return;
      }
      case "kick": case "ban": {
        if (!op) { opOnly(); return; }
        const target = this.find(rest[0]);
        if (cmd.toLowerCase() === "ban") {
          const a = target ? this.who(target) : null;
          if (a && a.crew) { this.notice(ws, "Members can't be banned here: remove them in Settings → People."); return; }
          cfg.bans.push({ nick: String(rest[0] || "").toLowerCase(), ip: a ? a.ip : "", at: Date.now() }); await this.save();
        }
        if (target && !this.who(target).owner) {
          this.notice(target, cmd.toLowerCase() === "ban" ? "You've been banned from the chat." : "You've been asked to leave the chat.");
          try { target.close(1000, "bye"); } catch (e) { /* gone */ }
        }
        this.tell(null, { t: "notice", text: rest[0] + (cmd.toLowerCase() === "ban" ? " was banned." : " was asked to leave.") });
        return;
      }
      case "unban": {
        if (!op) { opOnly(); return; }
        cfg.bans = cfg.bans.filter((b) => b.nick !== String(arg).toLowerCase()); await this.save();
        this.notice(ws, arg + " can come back."); return;
      }
      case "del": {
        if (!op) { opOnly(); return; }
        const h = await this.history(chan);
        await this.state.storage.put("m:" + chan, h.filter((x) => x.id !== arg));
        this.tell(chan, { t: "del", chan, id: arg });
        return;
      }
      case "open": {
        if (!op) { opOnly(); return; }
        cfg.open = /^(on|yes|1)$/i.test(arg); await this.save();
        if (!cfg.open) for (const w of this.socks()) if (!this.who(w).crew) { this.notice(w, "The chat is for members only again."); try { w.close(1000, "closed"); } catch (e) { /* gone */ } }
        this.tell(null, { t: "notice", text: cfg.open ? "The chat is now open to everyone." : "The chat is for members only now." });
        return;
      }
      case "filter": {
        if (!op) { opOnly(); return; }
        const [what, ...w] = rest, word = w.join(" ").toLowerCase();
        if (what === "add" && word) cfg.filter = [...new Set([...cfg.filter, word])];
        else if (what === "remove") cfg.filter = cfg.filter.filter((x) => x !== word);
        await this.save();
        this.notice(ws, "Blocked words: " + (cfg.filter.length ? cfg.filter.length + " (/filter list to see them)" : "none"));
        if (what === "list") this.notice(ws, cfg.filter.join(", ") || "none");
        return;
      }
      case "reports": {
        if (!op) { opOnly(); return; }
        if (arg === "clear") { cfg.reports = []; await this.save(); this.notice(ws, "Reports cleared."); return; }
        this.notice(ws, cfg.reports.length ? cfg.reports.slice(-20).map((r) => `⚑ ${r.chan} ${r.nick}: “${r.text}” (reported by ${r.by}; /del ${r.id} in that channel)`).join("\n") : "No reports.");
        return;
      }
      case "help": default:
        this.notice(ws, "Commands: /join #name, /part, /me does something, /nick newname, /names, /list, /topic text"
          + (op ? ". Operator: /kick nick, /ban nick, /unban nick, /del id, /open on|off, /filter add|remove|list word, /reports [clear]" : ""));
    }
  }

  webSocketClose(ws) { this.gone(ws); }
  webSocketError(ws) { this.gone(ws); }
  gone(ws) {
    const me = this.who(ws);
    try { ws.close(1000, "bye"); } catch (e) { /* already closed */ }
    for (const c of me.chans || []) this.tell(c, { t: "part", chan: c, nick: me.nick }, ws);
  }
}
