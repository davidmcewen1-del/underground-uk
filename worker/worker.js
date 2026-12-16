// Cloudflare Worker that stores thumbs up/down votes in Workers KV.
// Needs: a KV namespace bound as VOTES, and a secret VOTE_KEY (your voting PIN).
// Optional: a variable ALLOWED_ORIGIN, e.g. https://yourname.github.io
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

export default {
  async scheduled(event, env, ctx) {
    const hour = Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hourCycle: "h23", timeZone: "Europe/London" })
      .format(new Date()));
    if (hour >= 8) ctx.waitUntil(startRun(env, { rebuild_only: "true" }));
  },

  async fetch(request, env, ctx) {
    const cors = {
      "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, Range",
      "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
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
      const headers = { "User-Agent": "Mozilla/5.0", Referer: "https://bandcamp.com/" };
      if (request.headers.get("Range")) headers.Range = request.headers.get("Range");
      const res = await fetch(src, { headers });
      const out = new Headers(cors);
      for (const h of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"]) {
        if (res.headers.get(h)) out.set(h, res.headers.get(h));
      }
      out.set("Cache-Control", "private, max-age=3600");
      return new Response(res.body, { status: res.status, headers: out });
    }

    if (url.pathname === "/tracks" && request.method === "GET") {
      try { return reply(await bandcampTracks(url.searchParams.get("ref"), url.searchParams.has("fresh"))); }
      catch (e) { return reply({ error: String(e.message || e) }, 502); }
    }

    // Search: Bandcamp's own search box, for records that never came up on a weekly page.
    if (url.pathname === "/find" && request.method === "GET") {
      try { return reply(await bandcampFind(url.searchParams.get("q"))); }
      catch (e) { return reply({ error: String(e.message || e) }, 502); }
    }

    if (!env.VOTE_KEY || request.headers.get("Authorization") !== `Bearer ${env.VOTE_KEY}`) {
      return reply({ error: "unauthorised" }, 401);
    }

    const path = new URL(request.url).pathname;

    if (path === "/check" && request.method === "GET") return reply({ ok: true });

    // Is the GitHub key there, and does GitHub accept it? (Reads only; starts nothing.)
    if (path === "/github" && request.method === "GET") {
      const out = { version: 5, has_token: Boolean(env.GH_TOKEN), last_run: await env.VOTES.get("x:lastrun", "json") };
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

    // Votes and saved labels are read on every page, so a ready copy of each is kept under one key
    // ("x:copy:v:", "x:copy:s:"): one read instead of listing every key (the free plan allows 100,000
    // reads a day but only 1,000 lists). Each change updates the copy; it is rebuilt from the keys
    // themselves every 6 hours, and whenever it is missing, so it can never drift for long.
    const COPY_HOURS = 6;
    const readAll = async (prefix) => {
      const copy = await env.VOTES.get("x:copy:" + prefix, "json");
      if (copy && Date.now() - Date.parse(copy.built) < COPY_HOURS * 3600e3) return copy.items;
      const items = await listAll(prefix);
      await env.VOTES.put("x:copy:" + prefix, JSON.stringify({ built: new Date().toISOString(), items }));
      return items;
    };
    const changeCopy = async (prefix, id, meta) => { // meta null = removed
      const copy = await env.VOTES.get("x:copy:" + prefix, "json");
      if (!copy) return; // the next read builds it
      if (meta) copy.items[id] = meta; else delete copy.items[id];
      await env.VOTES.put("x:copy:" + prefix, JSON.stringify(copy));
    };

    if (path === "/votes" && request.method === "GET") return reply(await readAll("v:"));
    if (path === "/saved" && request.method === "GET") return reply(await readAll("s:"));

    if (path === "/save" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return reply({ error: "bad json" }, 400); }
      const { key, name, url, kind, save } = body || {};
      if (typeof key !== "string" || !/^(bc|dg):[a-z0-9.-]{1,100}$/.test(key) || typeof save !== "boolean") {
        return reply({ error: "bad save" }, 400);
      }
      if (!save) {
        await env.VOTES.delete("s:" + key);
        await changeCopy("s:", key, null);
        return reply({ ok: true });
      }
      if (typeof url !== "string" || !/^https:\/\/[^\s"<>]{1,300}$/.test(url) || !["label", "artist"].includes(kind)) {
        return reply({ error: "bad save" }, 400);
      }
      const meta = { name: String(name || key).slice(0, 200), url, kind, at: new Date().toISOString() };
      await env.VOTES.put("s:" + key, "", { metadata: meta });
      await changeCopy("s:", key, meta);
      return reply({ ok: true });
    }

    if (path === "/set" && request.method === "GET") return reply(await listAll("t:"));

    if (path === "/set" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return reply({ error: "bad json" }, 400); }
      const b = body || {};
      if (typeof b.id !== "string" || !/^bc:(album|track):\d{1,15}:\d{1,3}$/.test(b.id)) {
        return reply({ error: "bad id" }, 400);
      }
      if (b.remove) {
        await env.VOTES.delete("t:" + b.id);
        return reply({ ok: true });
      }
      const found = await env.VOTES.getWithMetadata("t:" + b.id);
      const old = found.metadata || {};
      if (!found.metadata) ctx.waitUntil(startRun(env, { set_only: "true" })); // new track: get its tempo and key now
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
      await env.VOTES.put("t:" + b.id, "", { metadata: meta });
      return reply({ ok: true, item: meta });
    }

    if (path === "/lists" && request.method === "GET") {
      const out = {};
      let cursor;
      do {
        const page = await env.VOTES.list({ prefix: "l:", cursor });
        for (const k of page.keys) {
          const value = await env.VOTES.get(k.name, "json");
          if (value) out[k.name.slice(2)] = value;
        }
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
      return reply(out);
    }

    if (path === "/lists" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return reply({ error: "bad json" }, 400); }
      const b = body || {};
      if (typeof b.id !== "string" || !/^[a-z0-9-]{1,60}$/.test(b.id)) return reply({ error: "bad id" }, 400);
      if (b.remove) {
        await env.VOTES.delete("l:" + b.id);
        return reply({ ok: true });
      }
      const old = (await env.VOTES.get("l:" + b.id, "json")) || {};
      const tracks = Array.isArray(b.tracks) ? b.tracks : (old.tracks || []);
      if (tracks.length > 300 || !tracks.every((t) => typeof t === "string" && /^bc:(album|track):\d{1,15}:\d{1,3}$/.test(t))) {
        return reply({ error: "bad tracks" }, 400);
      }
      const list = {
        name: typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 60) : (old.name || "Set"),
        tracks: [...new Set(tracks)],
        at: old.at || new Date().toISOString(),
      };
      await env.VOTES.put("l:" + b.id, JSON.stringify(list));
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
        await env.VOTES.delete("v:" + key);
        await changeCopy("v:", key, null);
      } else {
        const meta = { vote, at: new Date().toISOString() };
        // A record found with Search (not on any weekly page): its Bandcamp link, so the hourly update can add it.
        if (typeof found === "string" && /^https:\/\/[^\s"<>\/]{3,100}\/(album|track)\/[^\s"<>]{1,200}$/.test(found)) meta.url = found;
        await env.VOTES.put("v:" + key, "", { metadata: meta });
        await changeCopy("v:", key, meta);
      }
      return reply({ ok: true });
    }

    return reply({ error: "not found" }, 404);
  },
};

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
