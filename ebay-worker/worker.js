// Flea Scout eBay price server — a free Cloudflare Worker.
// Holds your eBay app keys (as Worker secrets) and answers the app with real eBay listing prices.
//
// Secrets / variables to set in Cloudflare (Settings → Variables and Secrets):
//   EBAY_CLIENT_ID       your eBay Production "App ID (Client ID)"        (secret)
//   EBAY_CLIENT_SECRET   your eBay Production "Cert ID (Client Secret)"   (secret)
//   ALLOW_ORIGIN         https://abdallahhayat-hash.github.io               (only your app may call it)
//   VERIFICATION_TOKEN   any 32-80 letters/digits you make up              (for eBay's account-deletion check)
//
// Routes:
//   GET  /search?q=rolex+datejust[&limit=50][&cond=used|new]  → active listings + price stats
//   POST /image   {"image":"<base64 jpeg>"}                    → listings that look like the photo (eBay image search)
//   GET  /?challenge_code=…  and POST /                        → eBay marketplace-account-deletion endpoint
const API = "https://api.ebay.com";
let token = null, tokenExp = 0;

async function appToken(env) {
  if (token && Date.now() < tokenExp - 60e3) return token;
  const r = await fetch(API + "/identity/v1/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Basic " + btoa(env.EBAY_CLIENT_ID + ":" + env.EBAY_CLIENT_SECRET) },
    body: "grant_type=client_credentials&scope=" + encodeURIComponent("https://api.ebay.com/oauth/api_scope"),
  });
  if (!r.ok) throw new Error("eBay login failed (" + r.status + "): check EBAY_CLIENT_ID / EBAY_CLIENT_SECRET");
  const j = await r.json();
  token = j.access_token; tokenExp = Date.now() + j.expires_in * 1000;
  return token;
}

// Drop listings that aren't the item itself (parts, empty boxes, bundles) before computing prices.
const JUNK = /\b(for parts|parts only|not working|broken|repair|box only|empty box|manual only|lot of|bundle of|replica|homage|fake)\b/i;
function summarize(items) {
  const rows = (items || []).map((it) => {
    const p = parseFloat(it.price?.value), ship = parseFloat(it.shippingOptions?.[0]?.shippingCost?.value || 0);
    return { title: it.title, price: p, ship: isNaN(ship) ? 0 : ship, currency: it.price?.currency, condition: it.condition || "", url: it.itemWebUrl, image: it.thumbnailImages?.[0]?.imageUrl || it.image?.imageUrl || "" };
  }).filter((x) => !isNaN(x.price) && x.currency === "USD");
  const clean = rows.filter((x) => !JUNK.test(x.title));
  const use = clean.length >= 3 ? clean : rows;
  const v = use.map((x) => x.price).sort((a, b) => a - b);
  const q = (f) => v.length ? v[Math.min(v.length - 1, Math.floor(f * (v.length - 1) + 0.5))] : null;
  return { count: use.length, median: q(0.5), p25: q(0.25), p75: q(0.75), min: v[0] ?? null, max: v[v.length - 1] ?? null,
    items: use.sort((a, b) => Math.abs(a.price - q(0.5)) - Math.abs(b.price - q(0.5))).slice(0, 10) };
}

function cors(env, req) {
  const allow = env.ALLOW_ORIGIN || "*", origin = req.headers.get("origin") || "";
  return { "access-control-allow-origin": allow === "*" ? "*" : (origin === allow ? origin : allow), "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "content-type", vary: "origin" };
}
const json = (obj, status, h) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...h } });

export default {
  async fetch(req, env) {
    const url = new URL(req.url), h = cors(env, req);
    // eBay marketplace account deletion: challenge + notifications (this server stores no eBay user data)
    if (url.searchParams.has("challenge_code")) {
      const data = new TextEncoder().encode(url.searchParams.get("challenge_code") + (env.VERIFICATION_TOKEN || "") + url.origin + url.pathname);
      const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))].map((b) => b.toString(16).padStart(2, "0")).join("");
      return json({ challengeResponse: hash }, 200, {});
    }
    if (req.method === "POST" && url.pathname === "/") return new Response(null, { status: 204 });
    if (req.method === "OPTIONS") return new Response(null, { headers: h });
    // only the app may use your eBay quota
    const origin = req.headers.get("origin");
    if (env.ALLOW_ORIGIN && env.ALLOW_ORIGIN !== "*" && origin && origin !== env.ALLOW_ORIGIN) return json({ error: "origin not allowed" }, 403, h);
    try {
      const auth = { authorization: "Bearer " + (await appToken(env)), "x-ebay-c-marketplace-id": "EBAY_US", "content-type": "application/json" };
      if (url.pathname === "/search") {
        const q = (url.searchParams.get("q") || "").slice(0, 100).trim();
        if (!q) return json({ error: "missing q" }, 400, h);
        const limit = Math.min(100, +url.searchParams.get("limit") || 50);
        const cond = url.searchParams.get("cond");
        const filter = ["buyingOptions:{FIXED_PRICE|AUCTION}", "priceCurrency:USD"];
        if (cond === "used") filter.push("conditions:{USED}"); else if (cond === "new") filter.push("conditions:{NEW}");
        const r = await fetch(`${API}/buy/browse/v1/item_summary/search?q=${encodeURIComponent(q)}&limit=${limit}&filter=${encodeURIComponent(filter.join(","))}`, { headers: auth });
        if (!r.ok) return json({ error: "eBay search " + r.status, detail: (await r.text()).slice(0, 300) }, 502, h);
        const j = await r.json();
        return json({ q, total: j.total || 0, ...summarize(j.itemSummaries) }, 200, { ...h, "cache-control": "public, max-age=1800" });
      }
      if (url.pathname === "/image" && req.method === "POST") {
        const { image } = await req.json();
        if (!image || image.length > 2_000_000) return json({ error: "image missing or too big" }, 400, h);
        const r = await fetch(`${API}/buy/browse/v1/item_summary/search_by_image?limit=30`, { method: "POST", headers: auth, body: JSON.stringify({ image: image.replace(/^data:[^,]+,/, "") }) });
        if (!r.ok) return json({ error: "eBay image search " + r.status, detail: (await r.text()).slice(0, 300) }, 502, h);
        const j = await r.json();
        return json({ total: j.total || 0, ...summarize(j.itemSummaries) }, 200, h);
      }
      return json({ ok: true, routes: ["/search?q=", "POST /image"] }, 200, h);
    } catch (e) { return json({ error: String(e.message || e) }, 500, h); }
  },
};
