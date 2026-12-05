// Costco.com Pokémon TCG drop watcher.
// Run by .github/workflows/costco-watch.yml every ~10 minutes.
// Looks at Costco's search results, remembers what it has seen (in STATE_FILE),
// and sends a text when a new Pokémon TCG item shows up or one comes back in stock.
//
// Ways to get the text (set as GitHub repository secrets, any one is enough):
//   Email-to-text (free): GMAIL_USER, GMAIL_APP_PASSWORD, SMS_EMAIL (e.g. 5551234567@tmomail.net)
//   Twilio (paid):        TWILIO_SID, TWILIO_TOKEN, TWILIO_FROM, TWILIO_TO
//   ntfy app push (free): NTFY_TOPIC
//
// Env: STATE_FILE (default .costco-watch/state.json), TEST=1 sends a test text only,
//      SEARCH_TERMS (comma-separated, default "pokemon cards,pokemon tcg"), DRY_RUN=1 prints instead of sending,
//      HTML_FILE (parse this saved page instead of fetching; for testing).

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const env = process.env;
const STATE_FILE = env.STATE_FILE || ".costco-watch/state.json";
const TERMS = (env.SEARCH_TERMS || "pokemon cards,pokemon tcg").split(",").map(s => s.trim()).filter(Boolean);
const BLOCKED_ALERT_AFTER = 18; // failed checks in a row (~3 hours) before texting "Costco is blocking me"

// Pokémon, and something that sounds like trading cards (not plush, pajamas, video games…).
const POKEMON = /pok[eé]mon/i;
const TCG = /\b(tcg|trading card|cards?|booster|elite trainer|etb|collection|tin|bundle|blister|premium|box|deck|binder)\b/i;
const NOT_TCG = /\b(plush|pajama|costume|hoodie|shirt|switch|nintendo|video game|lego|figure|backpack|blanket|slipper|sock)\b/i;
export const isTcg = name => POKEMON.test(name) && TCG.test(name) && !NOT_TCG.test(name);

// ---------- reading Costco's pages ----------

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

async function fetchPage(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, "Accept": "text/html,application/json;q=0.9,*/*;q=0.8", "Accept-Language": "en-US,en;q=0.9" },
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  const blocked = res.status === 403 || res.status === 429 || /access denied|pardon our interruption|are you a robot/i.test(text.slice(0, 5000));
  return { ok: res.ok && !blocked, status: res.status, text };
}

const clean = s => String(s || "").replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
  .replace(/&#x27;/g, "'").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();

// Costco product links: /some-name.product.4000123456.html (older site) or /p/-/some-name/4000123456 (newer).
const LINK = /href="((?:https:\/\/www\.costco\.com)?\/(?:[^"]*?\.product\.(\d{6,})\.html|p\/-\/[^"\/]+\/(\d{6,}))[^"]*)"[^>]*>([\s\S]{0,600}?)<\/a>/gi;
const OUT = /out of stock|sold out|unavailable|OUT_OF_STOCK|notAvailable/i;

// Finds products in a page: from embedded JSON (any shape) and from product links.
export function extractItems(text) {
  const items = new Map();
  const add = (id, name, url, inStock) => {
    id = String(id); name = clean(name);
    if (!id || !name) return;
    const old = items.get(id);
    if (old) { if (inStock === false) old.inStock = false; if (!old.url && url) old.url = url; return; }
    items.set(id, { id, name, url: url || "", inStock: inStock !== false });
  };

  // 1) JSON: a whole JSON answer, __NEXT_DATA__, ld+json, or other inline JSON blobs.
  const blobs = [];
  const t = text.trim();
  if (t.startsWith("{") || t.startsWith("[")) blobs.push(t);
  for (const m of text.matchAll(/<script[^>]*type="application\/(?:ld\+)?json"[^>]*>([\s\S]*?)<\/script>/gi)) blobs.push(m[1]);
  for (const blob of blobs) {
    let data; try { data = JSON.parse(blob); } catch { continue; }
    walk(data, 0);
  }
  function walk(o, depth) {
    if (!o || typeof o !== "object" || depth > 40) return;
    if (Array.isArray(o)) { o.forEach(x => walk(x, depth + 1)); return; }
    const name = pickStr(o, ["name", "item_product_name", "productName", "title", "displayName", "item_name"]);
    const id = pickStr(o, ["item_number", "itemNumber", "productId", "partNumber", "sku", "item_id", "itemId", "id"]);
    const url = pickStr(o, ["url", "item_url", "productUrl", "pdpUrl", "href"]);
    if (name && (id || url) && POKEMON.test(name)) {
      const blob = JSON.stringify(o).slice(0, 4000);
      const idFromUrl = url && (url.match(/\.product\.(\d+)\.html/) || url.match(/\/(\d{6,})(?:[/?#]|$)/));
      add(id || (idFromUrl && idFromUrl[1]) || url, name, absUrl(url), OUT.test(blob) ? false : undefined);
    }
    for (const v of Object.values(o)) walk(v, depth + 1);
  }

  // 2) Plain product links in the HTML.
  const links = [...text.matchAll(LINK)];
  links.forEach((m, i) => {
    const [, url, id1, id2, inner] = m;
    // Only look at this product's own tile: up to the next product link.
    const near = text.slice(m.index, Math.min(links[i + 1]?.index ?? Infinity, m.index + 1500)).replace(/<script[\s\S]*?(<\/script>|$)/gi, "");
    add(id1 || id2, inner || url.split("/").pop().replace(/[-.]/g, " "), absUrl(url), OUT.test(near) ? false : undefined);
  });
  return [...items.values()]; // every Pokémon item; main() keeps the trading-card ones

}
const pickStr = (o, keys) => { for (const k of keys) { const v = o[k]; if (typeof v === "string" && v.trim()) return v.trim(); if (typeof v === "number") return String(v); if (Array.isArray(v) && typeof v[0] === "string") return v[0]; } return ""; };
const absUrl = u => !u ? "" : u.startsWith("http") ? u : "https://www.costco.com" + (u.startsWith("/") ? u : "/" + u);

// ---------- sending the text ----------

async function notify(message) {
  console.log("\n--- TEXT ---\n" + message + "\n------------");
  if (env.DRY_RUN === "1") return true;
  let sent = false;
  if (env.GMAIL_USER && env.GMAIL_APP_PASSWORD && env.SMS_EMAIL) {
    try {
      const mail = `From: ${env.GMAIL_USER}\r\nTo: ${env.SMS_EMAIL}\r\nSubject: Costco Pokemon\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${message}\r\n`;
      await writeFile("/tmp/costco-mail.txt", mail);
      const rcpts = env.SMS_EMAIL.split(",").flatMap(a => ["--mail-rcpt", a.trim()]);
      await run("curl", ["-sS", "--ssl-reqd", "smtps://smtp.gmail.com:465", "--user", `${env.GMAIL_USER}:${env.GMAIL_APP_PASSWORD}`,
        "--mail-from", env.GMAIL_USER, ...rcpts, "--upload-file", "/tmp/costco-mail.txt"]);
      console.log("Sent by email-to-text."); sent = true;
    } catch (e) { console.log("::warning::Email-to-text failed: " + (e.stderr || e.message)); }
  }
  if (env.TWILIO_SID && env.TWILIO_TOKEN && env.TWILIO_FROM && env.TWILIO_TO) {
    try {
      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_SID}/Messages.json`, {
        method: "POST",
        headers: { Authorization: "Basic " + Buffer.from(`${env.TWILIO_SID}:${env.TWILIO_TOKEN}`).toString("base64") },
        body: new URLSearchParams({ From: env.TWILIO_FROM, To: env.TWILIO_TO, Body: message }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
      console.log("Sent by Twilio."); sent = true;
    } catch (e) { console.log("::warning::Twilio failed: " + e.message); }
  }
  if (env.NTFY_TOPIC) {
    try {
      const res = await fetch(`https://ntfy.sh/${encodeURIComponent(env.NTFY_TOPIC)}`, {
        method: "POST", body: message, headers: { Title: "Costco Pokemon drop", Priority: "high" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      console.log("Sent by ntfy."); sent = true;
    } catch (e) { console.log("::warning::ntfy failed: " + e.message); }
  }
  if (!sent) console.log("::warning::No text was sent: no notification secrets are set up (or all failed).");
  return sent;
}

// ---------- main ----------

async function main() {
  if (env.TEST === "1") {
    const ok = await notify("Test from your Costco Pokemon watcher. If you got this, texts work!");
    process.exit(ok ? 0 : 1);
  }

  let state = { items: {}, failures: 0, blockedNoticeSent: false, started: false };
  try { state = { ...state, ...JSON.parse(await readFile(STATE_FILE, "utf8")) }; } catch {}

  // Gather items from every search page that answers.
  const found = new Map();
  let anyOk = false;
  const pages = env.HTML_FILE ? [{ ok: true, status: 200, text: await readFile(env.HTML_FILE, "utf8"), url: env.HTML_FILE }]
    : await Promise.all(TERMS.map(async term => {
        const url = `https://www.costco.com/s?keyword=${encodeURIComponent(term)}`;
        try { return { ...(await fetchPage(url)), url }; } catch (e) { return { ok: false, status: e.name, text: "", url }; }
      }));
  for (const p of pages) {
    console.log(`${p.url}: ${p.status}${p.ok ? "" : " (blocked or failed)"}`);
    if (!p.ok) continue;
    const all = extractItems(p.text);
    // A search for "pokemon" always lists something; nothing at all means the page didn't load properly
    // (a robot check, or Costco changed its layout and this script needs updating).
    if (!all.length) { console.log("  …but no Pokémon products were on the page."); continue; }
    anyOk = true;
    for (const it of all) if (isTcg(it.name)) found.set(it.id, it);
  }

  if (!anyOk) {
    state.failures++;
    console.log(`::warning::Couldn't read Costco (${state.failures} times in a row).`);
    if (state.failures >= BLOCKED_ALERT_AFTER && !state.blockedNoticeSent) {
      await notify("Heads up: Costco.com has been blocking your Pokemon drop watcher for a few hours, so it can't see new drops right now. It keeps trying.");
      state.blockedNoticeSent = true;
    }
    await save(state);
    return;
  }
  if (state.blockedNoticeSent) await notify("Your Costco Pokemon watcher can read Costco.com again.");
  state.failures = 0; state.blockedNoticeSent = false;
  console.log(`Found ${found.size} Pokémon TCG item(s):`);
  for (const it of found.values()) console.log(`  ${it.inStock ? "IN " : "OUT"} ${it.id}  ${it.name}`);

  const now = new Date().toISOString();
  const news = [], back = [];
  for (const it of found.values()) {
    const old = state.items[it.id];
    if (!old) news.push(it);
    else if (it.inStock && old.inStock === false) back.push(it);
    state.items[it.id] = { name: it.name, url: it.url, inStock: it.inStock, firstSeen: old?.firstSeen || now, lastSeen: now };
  }

  if (!state.started) {
    // First run: remember what's already there instead of texting about all of it.
    state.started = true;
    await notify(`Costco Pokemon watcher is on. It sees ${found.size} Pokemon TCG item(s) right now and will text you when a new one appears or one comes back in stock.`);
  } else {
    const lines = [
      ...news.filter(i => i.inStock).map(i => `NEW: ${i.name}\n${i.url}`),
      ...back.map(i => `BACK IN STOCK: ${i.name}\n${i.url}`),
    ];
    if (lines.length) await notify(`Costco Pokemon drop!\n\n${lines.slice(0, 4).join("\n\n")}${lines.length > 4 ? `\n\n+${lines.length - 4} more` : ""}`);
    else console.log("Nothing new.");
  }
  await save(state);
}

async function save(state) {
  await mkdir(dirname(STATE_FILE), { recursive: true });
  await writeFile(STATE_FILE, JSON.stringify(state, null, 1));
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e); process.exit(1); });
