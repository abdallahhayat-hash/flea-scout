// Flea Scout — live flea-market scanner.
// Table mode: the camera stays open; when you hold still, a frame goes to Gemini, which returns
// every item with a box and an estimated resale price. Tags are pinned on the live video and
// follow small camera moves (on-device motion tracking); a big move triggers a fresh scan.
// Item mode: hold one item up and turn it; each new side is captured automatically and the
// originality / condition scores update. Prices come from Gemini with Google Search.
const $ = (id) => document.getElementById(id);
const el = (t, p = {}, k = []) => { const e = document.createElement(t); for (const x in p) { if (x === "text") e.textContent = p[x]; else if (x === "cls") e.className = p[x]; else e.setAttribute(x, p[x]); } e.append(...k); return e; };
const num = (v) => { const n = parseFloat(String(v ?? "").replace(/[^0-9.\-]/g, "")); return isNaN(n) ? null : n; };
const money = (n) => n == null || isNaN(n) ? "—" : "$" + Math.round(n).toLocaleString("en-US");
const range = (a, b) => a == null ? "—" : (b == null || Math.round(a) === Math.round(b) ? money(a) : money(a) + "–" + Math.round(b).toLocaleString("en-US"));
const https = (u) => typeof u === "string" && /^https:\/\//i.test(u) ? u : null;
const ebay = (q, sold) => "https://www.ebay.com/sch/i.html?_nkw=" + encodeURIComponent(q) + (sold ? "&LH_Sold=1&LH_Complete=1" : "");
const show = (id) => { for (const s of ["start", "scanner", "details", "verdictScr"]) $(s).hidden = s !== id; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const store = {
  get(k, d) { try { const v = localStorage.getItem("fs2." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("fs2." + k, JSON.stringify(v)); } catch {} },
};

/* ================= Gemini ================= */
const API = "https://generativelanguage.googleapis.com/v1beta";
const diag = { model: "", status: "", t0: 0, items: null, err: "" };
const key = () => store.get("key", "");

async function listModels() {
  const cached = store.get("models2", null);
  if (cached && Date.now() - cached.t < 864e5 && cached.list.length) return cached.list;
  const r = await fetch(`${API}/models?pageSize=200`, { headers: { "x-goog-api-key": key() } });
  if (!r.ok) throw apiErr(r.status, await r.text());
  const j = await r.json();
  const list = (j.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => m.name.replace(/^models\//, ""))
    .filter((n) => /^gemini-[\d.]+-(flash|pro)/.test(n) && !/image|tts|audio|live|embed|exp|thinking|robotics|computer/.test(n));
  store.set("models2", { t: Date.now(), list });
  return list;
}
const ver = (n) => parseFloat((n.match(/gemini-([\d.]+)/) || [])[1] || 0);
// Models to try, best first. kind "fast" → Flash-Lite first (quicker, own quota); "smart" → Flash;
// "best" → Pro (real/fake verdict only). Each list continues with the other models, so when Google refuses
// one (its free quota is used up, or it has no free tier at all) the next one is tried automatically.
async function candidates(kind) {
  const forced = store.get("model", "");
  if (forced) return [forced];
  let list = [];
  try { list = await listModels(); } catch (e) { if (e.code === "key") throw e; }
  const rank = (a, b) => (/preview/.test(a) - /preview/.test(b)) || ver(b) - ver(a) || a.length - b.length;  // stable before preview
  const lite = list.filter((n) => /lite/.test(n)).sort(rank);
  const full = list.filter((n) => !/lite|-pro/.test(n)).sort(rank);
  const pro = list.filter((n) => /-pro/.test(n)).sort(rank);
  let order = kind === "best" ? [...pro, ...full, ...lite] : kind === "fast" ? [...lite, ...full] : [...full, ...lite];
  if (!order.length) order = ["gemini-2.5-flash", "gemini-2.5-flash-lite"];
  const L = store.get("lat", {});
  // fast (answered within 6 s) → ok (within 15 s) → untested → slow / never answered.
  // Within a tier the normal order stays (full Flash before Lite: it finds items more reliably).
  // For the verdict, Pro models still go first; the Flash fallbacks behind them are ranked the same way.
  const tier = (m) => kind === "best" && /-pro/.test(m) ? -1 : L[m] == null ? 2 : L[m] <= 6e3 ? 0 : L[m] <= 15e3 ? 1 : 3;
  order = order.map((m, i) => [m, i]).sort((a, b) => tier(a[0]) - tier(b[0]) || a[1] - b[1]).map((x) => x[0]);
  if (store.get("groqKey", "")) order.push("groq");          // free backup provider, always tried last
  const cool = store.get("cool", {}), now = Date.now();
  const ok = order.filter((m) => !(cool[m] > now));
  return ok.length ? ok : [order.sort((a, b) => (cool[a] || 0) - (cool[b] || 0))[0]];   // all resting → the one that frees up first
}
const model = async (kind) => (await candidates(kind))[0];
function restModel(m, status, body) {
  // Google says how long to wait ("retryDelay": "37s"); a used-up daily quota or "limit: 0" (no free tier) rests longer.
  const daily = /PerDay|per day|limit: ?0\b/i.test(body);
  const sec = num((body.match(/"retryDelay":\s*"([\d.]+)s"/) || [])[1]);
  const ms = status === 404 ? 864e5 : daily ? 3 * 36e5 : Math.max(20e3, (sec || 30) * 1000);
  const cool = store.get("cool", {}); cool[m] = Date.now() + ms; store.set("cool", cool);
  return daily;
}
function googleMsg(body) { try { return JSON.parse(body).error?.message || ""; } catch { return ""; } }
function apiErr(status, body, m) {
  const g = googleMsg(body).split(/\n|\. For more/)[0].slice(0, 140);
  const keyBad = status === 403 || (status === 400 && /API key/i.test(body));
  const e = new Error(status === 429 ? (/PerDay|per day/i.test(body) ? "Today's free Gemini limit is used up on every model. It resets daily." : "Free limit hit on every model. Waiting a bit.")
    : keyBad ? "API key not accepted. Check Settings." + (g ? " (" + g + ")" : "")
    : "Gemini error " + status + (m ? " on " + m : "") + (g ? ": " + g : ""));
  e.code = status === 429 ? "rate" : keyBad ? "key" : "api";
  return e;
}
// parts: [{img:dataUrl}|{text}]. Returns {data, sources}
// Gemini 3 thinking level per model ("minimal" is fastest); falls back if a model rejects it.
function thinkCfg(m, quick) {
  if (/-pro/.test(m)) return null;
  if (ver(m) >= 3) { const lv = store.get("tl." + m, quick ? "minimal" : "low"); const use = lv === "minimal" && !quick ? "low" : lv; return use === "off" ? null : { thinkingLevel: use }; }
  return store.get("think." + m, true) ? { thinkingBudget: 0 } : null;
}
function thinkFallback(m) {
  if (ver(m) >= 3) { const lv = store.get("tl." + m, "minimal"); store.set("tl." + m, lv === "minimal" ? "low" : "off"); }
  else store.set("think." + m, false);
}
// how fast each model answers on this key (ms to first byte); slow ones drop to the back of the queue
const lat = { get: () => store.get("lat", {}), set(m, ms) { const L = lat.get(); L[m] = L[m] ? Math.round(L[m] * 0.5 + ms * 0.5) : ms; store.set("lat", L); } };
function raceOk(calls, ms) {
  return new Promise((res) => {
    let left = calls.length; const t = setTimeout(() => res(null), ms);
    for (const c of calls) c.done.then((x) => { if (x.r?.ok) { clearTimeout(t); res(c); } else if (--left === 0) { clearTimeout(t); res(null); } });
  });
}
/* ---- Groq: free backup when Gemini is slow or out of quota (OpenAI-style API) ---- */
const GROQ = "https://api.groq.com/openai/v1";
async function groqModel() {
  const forced = store.get("groqModel", ""); if (forced) return forced;
  const c = store.get("groqModels", null);
  if (c && Date.now() - c.t < 864e5 && c.id) return c.id;
  const r = await fetch(GROQ + "/models", { headers: { authorization: "Bearer " + store.get("groqKey", "") } });
  if (!r.ok) throw Object.assign(new Error("Groq key not accepted"), { status: r.status });
  const ids = ((await r.json()).data || []).map((m) => m.id);
  // vision-capable families, best first
  const pref = [/llama-4-maverick/i, /qwen.*3\.[6-9]/i, /qwen.*vl/i, /llama-4-scout/i, /vision/i];
  let id = ""; for (const re of pref) { id = ids.find((x) => re.test(x)); if (id) break; }
  id = id || "meta-llama/llama-4-scout-17b-16e-instruct";
  store.set("groqModels", { t: Date.now(), id });
  return id;
}
function groqCall(parts, { search }) {
  const ctl = new AbortController(), t0 = Date.now();
  const c = { m: "groq", groq: true, ctl, t0, thinkSet: false, res: undefined, model: "" };
  // Groq takes at most a few images per request: keep the last 3
  const imgs = parts.filter((p) => p.img).slice(-3), texts = parts.filter((p) => !p.img);
  const content = [...imgs.map((p) => ({ type: "image_url", image_url: { url: p.img } })), ...texts.map((p) => ({ type: "text", text: p.text + (search ? "\n(You cannot browse the web: estimate from what you know and leave listings empty.)" : "") }))];
  c.done = groqModel().then((model) => {
    c.model = model;
    const send = (jsonMode) => fetch(GROQ + "/chat/completions", { method: "POST", signal: ctl.signal,
      headers: { "content-type": "application/json", authorization: "Bearer " + store.get("groqKey", "") },
      body: JSON.stringify({ model, temperature: 0.2, max_completion_tokens: 4096, messages: [{ role: "user", content }], ...(jsonMode ? { response_format: { type: "json_object" } } : {}) }) });
    return send(true).then(async (r) => r.status === 400 ? send(false) : r);
  }).then((r) => ({ r }), (err) => ({ err: err.status ? null : err, r: err.status ? new Response(JSON.stringify({ error: { message: err.message } }), { status: err.status }) : undefined }))
    .then((x) => (c.res = x.r ? { r: x.r } : { err: x.err }));
  return c;
}

// onText(textSoFar): stream the answer so the caller can show results as they arrive.
// hedge: if the first model hasn't started answering after this many ms, ask the next model too; first answer wins.
async function gem(parts, { kind = "smart", search = false, think = false, onText = null, hedge = 0, quick = false } = {}) {
  if (!key()) { const e = new Error("Add your free Gemini key in Settings."); e.code = "key"; throw e; }
  const tried = new Set();
  let last = null;
  const call = (m) => {
    if (m === "groq") return groqCall(parts, { search, think });
    const body = {
      contents: [{ role: "user", parts: parts.map((p) => p.img ? { inline_data: { mime_type: "image/jpeg", data: p.img.split(",")[1] } } : { text: p.text }) }],
      generationConfig: search ? { temperature: 0.2 } : { temperature: 0.2, responseMimeType: "application/json" },
    };
    const tc = think ? null : thinkCfg(m, quick);
    if (tc) body.generationConfig.thinkingConfig = tc;
    if (search) body.tools = [{ google_search: {} }];
    const ctl = new AbortController(), t0 = Date.now();
    const url = onText ? `${API}/models/${m}:streamGenerateContent?alt=sse` : `${API}/models/${m}:generateContent`;
    const c = { m, ctl, t0, thinkSet: !!tc, res: undefined };
    c.done = fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key() }, body: JSON.stringify(body), signal: ctl.signal })
      .then((r) => ({ r }), (err) => ({ err })).then((x) => (c.res = x));
    return c;
  };
  for (let attempt = 0; attempt < 6; attempt++) {
    const cands = (await candidates(kind)).filter((x) => !tried.has(x));
    if (!cands.length) break;
    const limit = /-pro/.test(cands[0]) || think ? 120e3 : search ? 60e3 : 40e3;
    const calls = [call(cands[0])];
    diag.model = cands[0]; diag.status = "waiting"; diag.t0 = Date.now();
    // Escalate: every `hedge` ms with no answer (or as soon as all asked models fail), also ask the next model — up to 4 at once.
    const start = Date.now();
    let win = await raceOk(calls, hedge && cands[1] ? hedge : limit);
    for (let k = 1; !win && hedge && k < Math.min(4, cands.length) && Date.now() - start < limit; k++) {
      calls.push(call(cands[k])); diag.model = calls.map((c) => c.m.replace("gemini-", "")).join(" + ");
      const left = limit - (Date.now() - start);
      win = await raceOk(calls, k + 1 < Math.min(4, cands.length) ? Math.min(hedge, left) : left);
    }
    for (const c of calls) if (c !== win && c.res === undefined) { c.ctl.abort(); lat.set(c.m, 30e3); }   // too slow: remember it
    if (!win) {
      // nothing usable: sort out why for each model we asked
      let netErr = 0, retry = false;
      for (const c of calls) {
        tried.add(c.m);
        const x = c.res;
        if (x === undefined) {                                     // never answered
          last = { status: 408, body: JSON.stringify({ error: { message: "no answer in " + Math.round((Date.now() - c.t0) / 1000) + " s" } }), m: c.m };
          if (!store.get("model", "")) { const cool = store.get("cool", {}); cool[c.m] = Date.now() + 10 * 60e3; store.set("cool", cool); }
          continue;
        }
        if (x.err) { netErr++; continue; }
        const t = await x.r.text();
        last = { status: x.r.status, body: t, m: c.m };
        if (c.thinkSet && x.r.status === 400 && /think/i.test(t)) { thinkFallback(c.m); tried.delete(c.m); retry = true; continue; }
        if (search && x.r.status === 400 && /tool|search|ground/i.test(t)) { search = false; tried.delete(c.m); retry = true; continue; }
        if (store.get("model", "")) continue;
        if (x.r.status === 429 || x.r.status === 404 || x.r.status >= 500 || (x.r.status === 400 && !/API key/i.test(t))) {
          restModel(c.m, x.r.status, t);
          if (x.r.status === 404) store.set("models2", null);
        }
      }
      diag.status = last ? (last.status === 408 ? "no answer" : "error " + last.status) : "offline";
      if (netErr === calls.length) { const e = new Error("No connection to Google. Check your signal."); e.code = "net"; throw e; }
      if (retry) { attempt--; continue; }
      if (store.get("model", "") || (last && (last.status === 403 || /API key/i.test(last.body)))) break;
      continue;
    }
    const { m, ctl, t0 } = win, r = win.res.r;
    if (win.groq) {                                    // OpenAI-style answer from Groq
      const j = await r.json();
      const text = j.choices?.[0]?.message?.content || "";
      lat.set(m, Date.now() - t0); diag.model = "groq " + win.model; diag.status = "done in " + ((Date.now() - t0) / 1000).toFixed(1) + "s";
      if (!text) { last = { status: 200, body: JSON.stringify({ error: { message: "empty answer from Groq" } }), m }; tried.add(m); continue; }
      if (onText) try { onText(text); } catch {}
      return { data: parseJson(text), sources: [], text };
    }
    lat.set(m, Date.now() - t0);
    diag.model = m; diag.status = "answering after " + ((Date.now() - t0) / 1000).toFixed(1) + "s";
    store.set("lastModel", m);
    if (onText && r.body?.getReader) {
      // Streaming: read chunks as Google writes them; give up if it goes quiet for 25 s.
      const rd = r.body.getReader(), dec = new TextDecoder();
      let buf = "", text = "", fin = "", idle = setTimeout(() => ctl.abort(), 25e3);
      try {
        for (;;) {
          const { value, done } = await rd.read();
          if (done) break;
          clearTimeout(idle); idle = setTimeout(() => ctl.abort(), 25e3);
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
            if (!line.startsWith("data:")) continue;
            let j; try { j = JSON.parse(line.slice(5)); } catch { continue; }
            const cand = j.candidates?.[0];
            text += (cand?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("");
            fin = cand?.finishReason || j.promptFeedback?.blockReason || fin;
          }
          try { onText(text); } catch {}
        }
      } catch { /* stalled: use what we have */ }
      clearTimeout(idle);
      diag.status = "done in " + ((Date.now() - t0) / 1000).toFixed(1) + "s";
      if (!text) { last = { status: 200, body: JSON.stringify({ error: { message: "empty answer (" + (fin || "stream stopped") + ")" } }), m }; tried.add(m); continue; }
      return { data: parseJson(text), sources: [], text };
    }
    const j = await r.json();
    diag.status = "done in " + ((Date.now() - t0) / 1000).toFixed(1) + "s";
    const cand = j.candidates?.[0];
    const text = (cand?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("");
    if (!text) { last = { status: 200, body: JSON.stringify({ error: { message: "empty answer (" + (cand?.finishReason || j.promptFeedback?.blockReason || "no reason") + ")" } }), m }; tried.add(m); continue; }
    const sources = (cand?.groundingMetadata?.groundingChunks || []).map((g) => g.web).filter(Boolean);
    return { data: parseJson(text), sources };
  }
  if (!last) { const e = new Error("No Gemini model available for this key."); e.code = "api"; throw e; }
  throw apiErr(last.status, last.body, last.m);
}
function parseJson(t) {
  const f = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  let s = f ? f[1] : t;
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a >= 0 && b > a) s = s.slice(a, b + 1);
  try { return JSON.parse(s); } catch { return null; }
}

/* ================= settings ================= */
async function openSettings() {
  $("apiKey").value = key(); $("groqKey").value = store.get("groqKey", ""); $("ebayUrl").value = store.get("ebayUrl", "");
  $("every").value = String(store.get("every", 5));
  $("gold").value = String(store.get("gold", 500));
  const sel = $("model"); sel.length = 1;
  try { if (key()) for (const n of (await listModels()).sort((a, b) => ver(b) - ver(a))) sel.append(el("option", { value: n, text: n })); } catch {}
  sel.value = store.get("model", "");
  $("quota").textContent = "Free tier has per-minute and per-day limits. If you hit one, the app waits and tries again.";
  $("settings").showModal();
}
$("setForm").addEventListener("submit", (e) => {
  if (e.submitter?.value !== "save") return;
  const k = $("apiKey").value.trim();
  if (k !== key() && k !== store.get("latKeyTail", "")) { store.set("models2", null); store.set("cool", {}); store.set("lat", {}); }
  store.set("key", k); store.set("model", $("model").value); store.set("every", +$("every").value); store.set("gold", +$("gold").value);
  const gk = $("groqKey").value.trim(); if (gk !== store.get("groqKey", "")) { store.set("groqModels", null); const cool = store.get("cool", {}); delete cool.groq; store.set("cool", cool); }
  store.set("groqKey", gk); store.set("ebayUrl", $("ebayUrl").value.trim().replace(/\/+$/, ""));
  keyNote();
});
$("openSet").onclick = openSettings;
// Settings → "Test my key": sends a small test picture to every model at once and times the answers.
// The timings also teach the app which models to use first.
function testPicture() {
  const c = document.createElement("canvas"); c.width = 480; c.height = 360; const x = c.getContext("2d");
  x.fillStyle = "#cfc8bb"; x.fillRect(0, 0, 480, 360);
  x.fillStyle = "#222"; x.beginPath(); x.ellipse(150, 190, 55, 95, -0.3, 0, 7); x.fill();
  x.fillStyle = "#b53"; x.fillRect(290, 120, 110, 150); x.fillStyle = "#fff"; x.font = "bold 28px sans-serif"; x.fillText("BOOK", 305, 205);
  return c.toDataURL("image/jpeg", 0.8);
}
$("testKey").onclick = async () => {
  const k = $("apiKey").value.trim(), out = $("testOut"); out.hidden = false;
  if (!k) { out.textContent = "Paste your key first."; return; }
  const prevKey = key(); store.set("key", k); store.set("models2", null); store.set("cool", {}); store.set("lat", {}); store.set("latKeyTail", k);
  out.textContent = "Checking…";
  try {
    const list = await listModels();
    if (!list.length) { out.textContent = "Key works, but Google lists no Gemini Flash models for it."; return; }
    const models = list.filter((m) => !/-pro/.test(m)).sort((a, b) => ver(b) - ver(a)).slice(0, 8);
    const img = testPicture(), rows = {};
    const show = () => { out.textContent = models.map((m) => (rows[m] || "… " + m + "  testing")).join("\n"); };
    show();
    await Promise.all(models.map(async (m) => {
      const t0 = Date.now(), ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 30e3);
      const send = () => {
        const body = { contents: [{ role: "user", parts: [{ inline_data: { mime_type: "image/jpeg", data: img.split(",")[1] } }, { text: 'List the objects in this picture. JSON: {"items":[""]}' }] }], generationConfig: { responseMimeType: "application/json" } };
        const tc = thinkCfg(m, true); if (tc) body.generationConfig.thinkingConfig = tc;
        return fetch(`${API}/models/${m}:generateContent`, { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": k }, body: JSON.stringify(body), signal: ctl.signal });
      };
      let r = null, t = "";
      try {
        r = await send(); t = r.ok ? "" : await r.text();
        if (!r.ok && r.status === 400 && /think/i.test(t)) { thinkFallback(m); r = await send(); t = r.ok ? "" : await r.text(); }
      } catch { r = null; }
      clearTimeout(to);
      const sec = ((Date.now() - t0) / 1000).toFixed(1) + "s";
      if (!r) { lat.set(m, 30e3); rows[m] = "✕ " + m + "  no answer in 30 s (skipped)"; }
      else if (r.ok) { lat.set(m, Date.now() - t0); rows[m] = "✓ " + m + "  " + sec; }
      else { restModel(m, r.status, t); rows[m] = "✕ " + m + "  " + r.status + " " + googleMsg(t).split(/\n|\. For more/)[0].slice(0, 80); }
      show();
    }));
    const good = models.filter((m) => rows[m].startsWith("✓")).sort((a, b) => lat.get()[a] - lat.get()[b]);
    out.textContent += "\n" + (good.length ? "Working: " + good.length + " model" + (good.length > 1 ? "s" : "") + ". Scans will use these and skip the ✕ ones." : "No Gemini model answered. If it says quota, the free limit is used up until tomorrow" + ($("groqKey").value.trim() ? ": scans will use Groq meanwhile." : "."));
    // Groq backup + eBay server, using what's typed in the form right now
    const gk = $("groqKey").value.trim(), eu = $("ebayUrl").value.trim().replace(/\/+$/, "");
    if (gk) {
      out.textContent += "\nTesting Groq…";
      const prevG = store.get("groqKey", ""); store.set("groqKey", gk); store.set("groqModels", null);
      const c = groqCall([{ img }, { text: 'List the objects in this picture. JSON: {"items":[""]}' }], {});
      const x = await c.done; store.set("groqKey", prevG || gk);
      const ok = x.r?.ok, t = ok ? "" : x.r ? await x.r.text() : "";
      out.textContent = out.textContent.replace(/\nTesting Groq…$/, "") + "\n" + (ok ? "✓ Groq backup (" + c.model + ")  " + ((Date.now() - c.t0) / 1000).toFixed(1) + "s"
        : "✕ Groq  " + (x.r ? x.r.status + " " + googleMsg(t).slice(0, 80) : "no connection (" + (x.err?.message || "blocked") + ")"));
    }
    if (eu) {
      out.textContent += "\nTesting eBay server…";
      const prevE = store.get("ebayUrl", ""); store.set("ebayUrl", eu); ebayCache.clear();
      const e = await ebaySearch("vintage wrist watch"); store.set("ebayUrl", prevE); ebayCache.clear();
      out.textContent = out.textContent.replace(/\nTesting eBay server…$/, "") + "\n" + (e && !e.error ? "✓ eBay server  " + e.count + " watch listings, typical " + money(e.median) : "✕ eBay server  " + (e?.error || "no answer"));
    }
  } catch (e) { out.textContent = e.message; }
  finally { store.set("key", prevKey || ""); }
};

function keyNote() { $("keyNote").textContent = key() ? "" : "First add your free Gemini key in Settings."; }
keyNote();

/* ================= camera + frame analysis ================= */
const video = $("video");
const GW = 96, GH = 72;
const gc = document.createElement("canvas"); gc.width = GW; gc.height = GH;
const gx = gc.getContext("2d", { willReadFrequently: true });
let stream = null, timer = null, prev = null, still = 0;
const mHist = [], sHist = [];

function grayFull() {
  if (!video.videoWidth) return null;
  gx.drawImage(video, 0, 0, GW, GH);
  const d = gx.getImageData(0, 0, GW, GH).data, g = new Uint8Array(GW * GH);
  for (let i = 0; i < g.length; i++) g[i] = (d[i * 4] * 77 + d[i * 4 + 1] * 150 + d[i * 4 + 2] * 29) >> 8;
  return g;
}
const mad = (a, b) => { let s = 0; for (let i = 0; i < a.length; i += 2) s += Math.abs(a[i] - b[i]); return s / (a.length / 2); };
function sharp(g) { let s = 0; for (let y = 1; y < GH - 1; y += 2) for (let x = 1; x < GW - 1; x += 2) { const i = y * GW + x; s += Math.abs(4 * g[i] - g[i - 1] - g[i + 1] - g[i - GW] - g[i + GW]); } return s / ((GW / 2 - 1) * (GH / 2 - 1)); }
// global shift of `cur` relative to `ref`, in grid cells (block matching, ±R)
function shift(ref, cur, R = 12) {
  let best = 1e9, bx = 0, by = 0;
  const m = R + 2;
  for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
    let s = 0, n = 0;
    for (let y = m; y < GH - m; y += 3) for (let x = m; x < GW - m; x += 3) { s += Math.abs(ref[y * GW + x] - cur[(y + dy) * GW + x + dx]); n++; }
    s /= n; if (s < best) { best = s; bx = dx; by = dy; }
  }
  return { dx: bx, dy: by, err: best, edge: Math.abs(bx) >= R || Math.abs(by) >= R };
}
function frameJpeg(maxEdge = 1024, crop) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const [sx, sy, sw, sh] = crop || [0, 0, vw, vh];
  const k = Math.min(1, maxEdge / Math.max(sw, sh));
  const c = document.createElement("canvas"); c.width = Math.round(sw * k); c.height = Math.round(sh * k);
  c.getContext("2d").drawImage(video, sx, sy, sw, sh, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.82);
}
// The video is sized by hand to cover the screen (iPhone Safari doesn't always honour object-fit on a
// camera stream, e.g. after the stream changes resolution), and tags use the same math.
const scr = $("scanner");
function coverBox() {
  const W = scr.clientWidth, H = scr.clientHeight, vw = video.videoWidth, vh = video.videoHeight;
  const s = Math.max(W / vw, H / vh);
  return { s, x: (W - vw * s) / 2, y: (H - vh * s) / 2, w: vw * s, h: vh * s };
}
let fitKey = "";
function fitVideo() {
  if (!video.videoWidth) return;
  const k = [scr.clientWidth, scr.clientHeight, video.videoWidth, video.videoHeight].join();
  if (k === fitKey) return;
  fitKey = k;
  const b = coverBox();
  Object.assign(video.style, { left: b.x + "px", top: b.y + "px", width: b.w + "px", height: b.h + "px" });
  placeTags?.();
}
video.addEventListener("loadedmetadata", fitVideo);
video.addEventListener("resize", fitVideo);
addEventListener("resize", () => { fitKey = ""; fitVideo(); });
function toScreen(x, y) { const b = coverBox(); return [b.x + x * b.s, b.y + y * b.s]; }

async function startStream() {
  if (stream) return true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
  } catch (e) { $("keyNote").textContent = "Camera blocked (" + (e.name || e.message) + "). Allow camera access for this site."; return false; }
  video.srcObject = stream; await video.play().catch(() => {});
  $("torch").hidden = !stream.getVideoTracks()[0].getCapabilities?.().torch;
  timer = setInterval(tick, 130);
  return true;
}
async function openCamera() {
  if (!key()) { openSettings(); return; }
  if (!(await startStream())) { show("start"); return; }
  clearStill(); show("scanner"); setMode("table");
}
function closeCamera() { clearInterval(timer); timer = null; stream?.getTracks().forEach((t) => t.stop()); stream = null; }
$("openCam").onclick = openCamera;
$("closeCam").onclick = () => { closeCamera(); show("start"); };
$("torch").onclick = async () => { const t = stream?.getVideoTracks()[0]; if (t) try { await t.applyConstraints({ advanced: [{ torch: !t.getSettings().torch }] }); } catch {} };
document.addEventListener("visibilitychange", () => { if (document.hidden && timer) { closeCamera(); show("start"); } });

let mode = "table";
// keep = return to an inspection in progress instead of starting a new one
function setMode(m, keep) {
  mode = m;
  for (const [id, k] of [["mTable", "table"], ["mItem", "item"], ["mAuth", "auth"]]) { $(id).classList.toggle("on", m === k); $(id).setAttribute("aria-selected", m === k); }
  $("modeLbl").textContent = { table: "· Market scan", item: "· Item inspect", auth: "· Real or fake?" }[m];
  $("layer").hidden = m !== "table";
  $("still").hidden = m !== "table" || !tbl.still;
  $("reticle").hidden = m === "table";
  $("itemCard").hidden = m !== "item";
  $("authCard").hidden = $("authBar").hidden = m !== "auth";
  $("galLbl").hidden = m !== "table";
  $("tagSheet").hidden = true;
  $("moreBtn").hidden = m !== "item" || !item?.info;
  $("finds").textContent = ""; $("scanTag").hidden = true; $("deal").hidden = true; clearInterval(tickIv);
  if (m === "table") { $("countLbl").textContent = tbl.items.length ? tbl.items.length + " items" : ""; msg(tbl.items.length ? "Tap any item or tag to see it" : "Hold the table in view"); }
  else if (m === "auth") { if (keep && auth) renderAuth(); else startAuth(pendingHint); }
  else startItem(pendingHint);
  pendingHint = null;
}
$("mTable").onclick = () => { if (tbl.still) { clearStill(); startStream(); } setMode("table"); };
$("mItem").onclick = () => { if (mode !== "item") setMode("item"); };
$("mAuth").onclick = () => { if (mode === "auth") return; pendingHint = mode === "item" ? hintFromItem() : null; setMode("auth"); };
function msg(t, err) { $("msg").textContent = t; $("msg").style.color = err ? "var(--red)" : ""; }
function busy(on) { document.querySelector(".dot").classList.toggle("busy", on); }

let coolUntil = 0;
function handleErr(e) {
  diag.err = (e && e.message) || String(e);
  try { clearInterval(tickIv); } catch {}
  $("scanTag").hidden = true;
  if ($("diag").hidden) showDiag();
  if (e.code === "rate") { coolUntil = Date.now() + 20000; msg(e.message + " Retrying in 20 s.", true); }
  else if (e.code === "net") { coolUntil = Date.now() + 5000; msg(e.message, true); }
  else msg(e.message || String(e), true);
}

function tick() {
  fitVideo();
  const g = grayFull(); if (!g) return;
  const motion = prev ? mad(g, prev) : 99; prev = g;
  const sh = sharp(g);
  // Hands always shake a little, so "steady" means calmer and sharper than the last ~2 s, not perfectly still.
  mHist.push(motion); if (mHist.length > 16) mHist.shift();
  sHist.push(sh); if (sHist.length > 8) sHist.shift();
  const med = mHist.slice().sort((a, b) => a - b)[mHist.length >> 1];
  const steady = sh > 5 && motion <= Math.max(6, med * 0.85) && sh >= 0.85 * Math.max(...sHist);
  still = steady ? still + 1 : 0;
  if (mode === "table") tableTick(g, steady);
  else if (mode === "auth") authTick(g, steady, sh);
  else itemTick(g, steady, sh);
}

/* ================= eBay (your own price server, optional) ================= */
// Real listing prices straight from eBay. Asking prices of items listed now, not sold prices
// (sold data is a restricted eBay product), so the app shows them next to the sold-price estimate.
const ebayCache = new Map();
const ebayOn = () => !!store.get("ebayUrl", "");
function ebayFetch(path, opts) {
  return fetch(store.get("ebayUrl", "") + path, opts).then(async (r) => {
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error(j.error || "eBay server " + r.status);
    return j;
  }).catch((e) => ({ error: e.message }));
}
function ebaySearch(q) {
  if (!ebayOn() || !q) return Promise.resolve(null);
  const k = "q:" + q.toLowerCase().trim();
  if (!ebayCache.has(k)) ebayCache.set(k, ebayFetch("/search?q=" + encodeURIComponent(q.slice(0, 100))));
  return ebayCache.get(k);
}
function ebayImage(img) {
  if (!ebayOn() || !img) return Promise.resolve(null);
  return ebayFetch("/image", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ image: img.split(",")[1] }) });
}
// No setup needed: ask Gemini to search Google for eBay sold/listed prices. Cached per name.
const webCache = new Map();
function webPrice(name) {
  if (!name) return Promise.resolve(null);
  const k = name.toLowerCase().trim();
  if (!webCache.has(k)) webCache.set(k, gem([{ text:
`Search the web for what this sells for on eBay: "${name}".
Prefer recently SOLD eBay listings, then active listings; price guides are fine as support.
Reply with ONLY a JSON object: {"low_usd":0,"high_usd":0,"typical_sold_usd":0,"demand":"high|medium|low","summary":"2 sentences","listings":[{"title":"","price_usd":0,"status":"sold|active","url":""}]}
Only include listings you actually found.` }], { search: true }).then(({ data, sources }) => data ? { ...data, sources } : null).catch((e) => { webCache.delete(k); return { error: e.message }; }));
  return webCache.get(k);
}
const webLine = (d) => {
  if (!d || d.error) return null;
  const t = num(d.typical_sold_usd), n = (d.listings || []).length, sold = (d.listings || []).filter((x) => x.status === "sold").length;
  return t == null ? null : "eBay ~" + money(t) + (num(d.low_usd) != null ? " (" + range(num(d.low_usd), num(d.high_usd)) + ")" : "") + (n ? " · " + n + " found" + (sold ? ", " + sold + " sold" : "") : "");
};
const ebayLine = (e, what) => e && !e.error && e.count ? what + ": typical " + money(e.median) + " · " + e.count + " listed" + (e.p25 != null && e.p75 != null && e.p25 !== e.p75 ? " (" + money(e.p25) + "–" + Math.round(e.p75).toLocaleString("en-US") + ")" : "") : null;

/* ================= TABLE MODE ================= */
const tbl = { items: [], ref: null, vw: 0, vh: 0, inflight: false, last: 0, off: { dx: 0, dy: 0 }, stale: true };
let pendingHint = null;

function tableTick(g, steady) {
  if (tbl.still) return;                       // scanning an uploaded photo: no live rescans
  if (!$("tagSheet").hidden) return;           // a card is open: keep the tags still under your finger
  if (tbl.ref) {
    const s = shift(tbl.ref, g);
    const lost = s.edge || s.err > 40;
    window.__err = s.err;
    if (!lost) { tbl.off = s; placeTags(); }
    tbl.stale = lost || Math.hypot(s.dx, s.dy) > 9;
    $("layer").classList.toggle("stale", tbl.stale);
    if (tbl.stale && !tbl.inflight) msg("Hold steady to rescan");
  }
  const every = store.get("every", 5) * 1000;
  const due = !tbl.ref || tbl.stale || (Date.now() - tbl.last > every && Math.hypot(tbl.off.dx, tbl.off.dy) > 3);
  if (steady && due && !tbl.inflight && Date.now() > coolUntil) scanTable(g);
  else if (!tbl.inflight && !tbl.items.length && !steady) msg("Hold still for a second…");
}

async function scanTable(g, photo) {
  tbl.inflight = true; busy(true); msg(photo ? "Scanning your photo…" : tbl.items.length ? "Updating…" : "Scanning the table…");
  const ref = photo ? null : g, vw = photo ? photo.w : video.videoWidth, vh = photo ? photo.h : video.videoHeight, img = photo ? photo.img : frameJpeg(1280);
  tbl.pendingImg = img;
  streamed = [];
  const t0 = Date.now(), base = $("msg").textContent.replace(/…$/, "");
  const iv = setInterval(() => {
    if (!(tbl.inflight && mode === "table")) return;
    const sec = Math.round((Date.now() - t0) / 1000);
    msg(base + "… " + sec + "s");
    if (sec >= 8 && $("diag").hidden) showDiag();      // slow → show what's going on without needing a tap
  }, 1000);
  try {
    const { data } = await gem([{ img }, { text:
`You are an expert flea-market reseller looking at a market stall through a phone camera.
Find every distinct object a buyer could purchase that is clearly visible (up to 30), large items included. For each: box_2d as [ymin, xmin, ymax, xmax] normalized 0-1000 drawn TIGHTLY around the whole object, short (1-3 words, brand if visible, e.g. "Tudor watch"), a fuller name guess as name, estimated eBay resale low/high in USD, the asking price if a price sticker or sign for it is readable (else null), and a 0-100 flip score (value vs typical flea-market price, brand/era cues, desirability).
Also give "value": your single best estimate of its eBay resale in USD, and for anything worth $100+ a one-line "why" (brand, model, era cues). Be realistic: most items are worth little, but do not undervalue recognizable brands (e.g. Rolex/Tudor/Omega watches, Apple laptops, designer bags).
JSON: {"category":"","items":[{"box_2d":[0,0,0,0],"short":"","name":"","low":0,"high":0,"value":0,"ask":null,"why":""}]}` }], { kind: "smart", hedge: 6000, quick: true, onText: (t) => partialItems(t, { ref, vw, vh, img, photo }) });
    const gold = store.get("gold", 500);
    let items = (data?.items || []).filter((i) => Array.isArray(i.box_2d) && i.box_2d.length === 4);
    if (!items.length && streamed.length) items = streamed;     // answer cut off: keep the items that did arrive
    diag.items = data ? items.length + "/" + (data.items || []).length + " items" : "unreadable answer";
    // Gold "CHECK THIS" = estimated resale at or above the threshold (default $500)
    for (const i of items) { i.val = num(i.value) ?? (num(i.low) != null && num(i.high) != null ? (num(i.low) + num(i.high)) / 2 : num(i.low)); i.pick = i.val != null && i.val >= gold; }
    if (mode !== "table" || (photo ? tbl.still !== photo : tbl.still)) return;
    Object.assign(tbl, { items, ref, vw, vh, img: tbl.pendingImg, last: Date.now(), off: { dx: 0, dy: 0 }, stale: false });
    $("layer").classList.remove("stale");
    buildTags(); placeTags();
    const picks = items.filter((i) => i.pick).sort((a, b) => b.val - a.val);
    $("countLbl").textContent = items.length + " items" + (picks.length ? " · " + picks.length + " to check" : "");
    const top = picks[0];
    msg(top ? "Check: " + (top.short || top.name) + " ~" + money(top.val) + (top.why ? " — " + top.why : "") : items.length ? "Tap any item or tag to see it" : photo ? "No items found in this photo" : "No items found — move closer");
  } catch (e) { handleErr(e); }
  finally { clearInterval(iv); tbl.inflight = false; busy(false); }
}
// Pull every complete item object out of a half-written JSON answer and tag it right away.
let streamed = [];
function partialItems(text, { ref, vw, vh, img, photo }) {
  if (mode !== "table" || (photo ? tbl.still !== photo : tbl.still)) return;
  const found = [];
  for (const m of text.matchAll(/\{[^{}]*"box_2d"\s*:\s*\[[^\]]*\][^{}]*\}/g)) {
    try { const i = JSON.parse(m[0]); if (Array.isArray(i.box_2d) && i.box_2d.length === 4) found.push(i); } catch {}
  }
  if (found.length <= streamed.length) return;
  const gold = store.get("gold", 500);
  for (const i of found) { i.val = num(i.value) ?? (num(i.low) != null && num(i.high) != null ? (num(i.low) + num(i.high)) / 2 : num(i.low)); i.pick = i.val != null && i.val >= gold; }
  streamed = found;
  // first items of a fresh scan replace the old tags; the camera offset is measured from this scan's frame
  Object.assign(tbl, { items: found, ref, vw, vh, img, off: { dx: 0, dy: 0 }, stale: false });
  $("layer").classList.remove("stale");
  buildTags(); placeTags();
  const picks = found.filter((i) => i.pick).length;
  $("countLbl").textContent = found.length + " items" + (picks ? " · " + picks + " to check" : "");
  diag.items = found.length + " so far";
}
let webChecks = 0;
function buildTags() {
  const L = $("layer"); L.textContent = ""; webChecks = 0;
  for (const it of tbl.items.slice().sort((a, b) => a.pick - b.pick)) {
    it.ringEl = el("div", { cls: "ring" + (it.pick ? " pick" : "") });
    const price = it.val != null ? money(it.val) : range(num(it.low), num(it.high));
    const label = it.pick ? "CHECK THIS · " + price : price + (it.ask != null ? " (ask $" + num(it.ask) + ")" : "");
    it.tagEl = el("button", { cls: "tagx" + (it.pick ? " pick" : ""), text: label, "aria-label": "Inspect " + (it.name || "item") + ", about " + price, title: it.name || "" });
    it.tagEl._it = it; it.price = price;
    if (it.pick && ebayOn()) ebaySearch(it.name || it.short).then((e) => {
      if (e && !e.error && e.count && it.tagEl?.isConnected) it.tagEl.textContent = label + " · eBay " + money(e.median);
    });
    // no eBay server: check the top gold finds through Google (max 3 per scan, cached by name)
    else if (it.pick && webChecks++ < 3) webPrice(it.name || it.short).then((d) => {
      const t = num(d?.typical_sold_usd);
      if (t != null && it.tagEl?.isConnected) it.tagEl.textContent = label + " · eBay ~" + money(t);
    });
    L.append(it.ringEl, it.tagEl);
  }
}
function placeTags() {
  const { vw, vh } = tbl; if (!vw) return;
  const off = tbl.still ? { dx: 0, dy: 0 } : tbl.off, map = tbl.still ? stillToScreen : toScreen;
  const kx = vw / GW, ky = vh / GH;
  for (const it of tbl.items) {
    const [y1, x1, y2, x2] = it.box_2d.map(Number);
    const [ax, ay] = map(x1 / 1000 * vw + off.dx * kx, y1 / 1000 * vh + off.dy * ky);
    const [bx, by] = map(x2 / 1000 * vw + off.dx * kx, y2 / 1000 * vh + off.dy * ky);
    it.rect = [ax, ay, bx, by];
    Object.assign(it.ringEl.style, { left: ax + "px", top: ay + "px", width: Math.max(8, bx - ax) + "px", height: Math.max(8, by - ay) + "px" });
    Object.assign(it.tagEl.style, { left: (ax + bx) / 2 + "px", top: ay - 3 + "px" });
  }
}
addEventListener("resize", placeTags);

/* ---- tap a tag or anywhere inside an item's box → its card ---- */
scr.addEventListener("pointerdown", (e) => {
  if (mode !== "table" || !$("scanner").contains(e.target)) return;
  const tag = e.target.closest?.(".tagx");
  let it = tag?._it;
  if (!it) {
    if (e.target.closest(".hudTop,.hudBottom,.tagSheet,button,label,a,input,dialog")) return;
    if ($("layer").classList.contains("stale")) return;
    const r = scr.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    const hits = tbl.items.filter((i) => i.rect && x >= i.rect[0] && x <= i.rect[2] && y >= i.rect[1] && y <= i.rect[3]);
    it = hits.sort((a, b) => (a.rect[2] - a.rect[0]) * (a.rect[3] - a.rect[1]) - (b.rect[2] - b.rect[0]) * (b.rect[3] - b.rect[1]))[0];
    if (!it) { if (!$("tagSheet").hidden) $("tagSheet").hidden = true; return; }    // tap on empty space closes the card
  }
  e.preventDefault();
  for (const i of tbl.items) i.ringEl?.classList.toggle("sel", i === it);
  openTagSheet(it, it.price || money(it.val));
});

/* ---- tap a tag → sheet: Inspect (real or fake) or Price & condition ---- */
let sheetHint = null;
async function openTagSheet(it, price) {
  navigator.vibrate?.(15);
  const hint = { name: it.name || it.short, ask: num(it.ask), low: num(it.low), high: num(it.high), val: it.val, crop: null };
  sheetHint = hint;
  $("tsImg").hidden = true;
  hint.cropP = cropBox(tbl.img, it.box_2d).catch(() => null).then((c) => { hint.crop = c; if (sheetHint === hint && c) { $("tsImg").src = c; $("tsImg").hidden = false; } return c; });
  $("tsName").textContent = it.name || it.short || "Item";
  $("tsVal").textContent = "Worth ~" + price + (num(it.ask) != null ? " · asking " + money(num(it.ask)) : "");
  $("tsWhy").textContent = it.why || "";
  $("tagSheet").classList.toggle("pick", !!it.pick);
  $("tagSheet").hidden = false;
  const E = $("tsEbay"), q0 = it.name || it.short;
  E.hidden = false; E.href = ebay(q0, true);                 // tap → eBay's own SOLD listings for this item
  if (!ebayOn()) {
    const mine = sheetHint;
    E.textContent = "Checking eBay prices… · tap for sold listings ↗";
    const d = await webPrice(q0);
    if (sheetHint !== mine) return;
    E.textContent = (webLine(d) || (d?.error ? "Couldn't check eBay now" : "No eBay prices found")) + " · see sold ↗";
    if (d && !d.error) mine.price = d;
    return;
  }
  {
    const q = it.name || it.short, mine = sheetHint;
    E.textContent = "eBay: checking…"; E.href = ebay(q, false);
    const [byName, byPhoto] = await Promise.all([ebaySearch(q), mine.cropP.then((c) => c ? ebayImage(c) : null)]);
    if (sheetHint !== mine) return;
    const lines = [ebayLine(byName, "eBay now"), ebayLine(byPhoto, "Look-alikes")].filter(Boolean);
    E.textContent = lines.join(" · ") || (byName?.error ? "eBay: " + byName.error : "eBay: no listings found");
    if (byName && !byName.error && byName.median != null) mine.ebay = byName;
  }
}
async function leaveTable(m) {
  if (sheetHint?.cropP) await sheetHint.cropP;              // the item photo is needed to identify it right away
  pendingHint = sheetHint; $("tagSheet").hidden = true;
  if (tbl.still) { $("still").hidden = true; startStream(); }
  setMode(m);
}
$("tsAuth").onclick = () => leaveTable("auth");
$("tsItem").onclick = () => leaveTable("item");
$("tsClose").onclick = () => { $("tagSheet").hidden = true; for (const i of tbl.items) i.ringEl?.classList.remove("sel"); };

/* ---- uploaded photo: same tags on a still picture ---- */
function stillToScreen(x, y) {
  const im = $("still"), W = im.clientWidth, H = im.clientHeight, s = Math.min(W / tbl.vw, H / tbl.vh);
  return [(W - tbl.vw * s) / 2 + x * s, (H - tbl.vh * s) / 2 + y * s];
}
function clearStill() {
  if (!tbl.still) return;
  tbl.still = null; $("still").hidden = true; $("still").removeAttribute("src");
  tbl.items = []; tbl.ref = null; tbl.vw = 0; $("layer").textContent = ""; $("countLbl").textContent = "";
}
async function loadPhoto(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: "from-image" }).catch(() => createImageBitmap(file));
  const k = Math.min(1, 1280 / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas"); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  return { img: c.toDataURL("image/jpeg", 0.85), w: c.width, h: c.height };
}
async function scanPhoto(file) {
  if (!key()) { openSettings(); return; }
  let photo;
  try { photo = await loadPhoto(file); } catch { $("keyNote").textContent = "Couldn't open that photo."; return; }
  show("scanner");
  if (mode !== "table") setMode("table");
  clearStill();
  tbl.still = photo; tbl.items = []; $("layer").textContent = ""; $("layer").classList.remove("stale");
  const im = $("still"); im.src = photo.img; im.hidden = false; await im.decode().catch(() => {});
  scanTable(null, photo);
}
for (const id of ["galIn", "galIn2"]) $(id).addEventListener("change", (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) scanPhoto(f); });
async function cropBox(dataUrl, box) {
  const im = new Image(); im.src = dataUrl; await im.decode();
  let [y1, x1, y2, x2] = box.map((v) => Number(v) / 1000);
  const px = (x2 - x1) * 0.2, py = (y2 - y1) * 0.2;
  x1 = Math.max(0, x1 - px); y1 = Math.max(0, y1 - py); x2 = Math.min(1, x2 + px); y2 = Math.min(1, y2 + py);
  const sw = (x2 - x1) * im.width, sh = (y2 - y1) * im.height, k = Math.min(1, 1024 / Math.max(sw, sh));
  const c = document.createElement("canvas"); c.width = Math.max(1, Math.round(sw * k)); c.height = Math.max(1, Math.round(sh * k));
  c.getContext("2d").drawImage(im, x1 * im.width, y1 * im.height, sw, sh, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.85);
}

/* ================= ITEM MODE ================= */
let item = null;
function startItem(hint) {
  item = { id: Date.now(), frames: [], keys: [], info: null, steps: [], orig: null, cond: null, finds: [], flags: [], price: null, sources: [], inflight: false, lastCap: 0, hint, ebay: hint?.ebay || null };
  $("iName").textContent = hint?.name ? hint.name + "?" : "Hold the item up"; $("iOrigin").textContent = "";
  for (const i of ["cOrig", "cCond", "cRes"]) $(i).textContent = "—";
  $("cAsk").textContent = hint?.ask != null ? money(hint.ask) : "—";
  $("ask").value = hint?.ask ?? "";
  if (hint?.low != null) $("cRes").textContent = range(hint.low, hint.high);
  setVerdict(); $("moreBtn").hidden = true; $("countLbl").textContent = "";
  msg("Hold the item inside the frame");
  if (hint?.crop) {
    // Start at once from the table frame; price lookup runs in parallel with identification.
    const g = grayFull(); if (g) item.keys.push(g);
    item.inflight = true; busy(true); item.lastCap = Date.now();
    if (hint.price && !hint.price.error) { item.price = hint.price; item.sources = hint.price.sources || []; item.pricedFor = hint.name; }
    else if (hint.name) getPrice(hint.name, "", hint.name);
    identify(hint.crop).catch(handleErr).finally(() => { item.inflight = false; busy(false); });
  }
}
function itemTick(g, steady, sh) {
  $("reticle").classList.toggle("steady", steady);
  if (!item || item.inflight || Date.now() < coolUntil) return;
  const total = item.steps.length ? item.steps.length + 1 : 1;
  if (item.frames.length >= Math.max(total, 1) && item.info) return;
  if (sh <= 5) { msg("Too blurry or dark — move closer"); return; }
  if (!steady) { if (item.info) msg("Turn it: show the " + (nextStep()?.label || "next side").toLowerCase()); return; }
  if (Date.now() - item.lastCap < 900) return;
  if (!item.keys.every((k) => mad(g, k) > 14)) { if (item.info) msg("Now show the " + (nextStep()?.label || "other side").toLowerCase()); return; }
  captureSide(g);
}
const nextStep = () => item.steps.find((s) => !s.done);
let tickIv = 0;
function ticking(label) {
  clearInterval(tickIv);
  const t0 = Date.now(), tag = $("scanTag"); tag.hidden = false;
  const upd = () => { tag.textContent = label + "… " + Math.round((Date.now() - t0) / 1000) + "s"; };
  upd(); tickIv = setInterval(upd, 500);
  return () => clearInterval(tickIv);
}

async function captureSide(g) {
  item.keys.push(g); item.lastCap = Date.now(); item.inflight = true; busy(true);
  const vw = video.videoWidth, vh = video.videoHeight;
  const img = frameJpeg(1024, [vw * 0.08, vh * 0.2, vw * 0.84, vh * 0.6]);
  navigator.vibrate?.(25);
  try {
    if (!item.info) await identify(img);
    else await inspect(img);
  } catch (e) { item.keys.pop(); handleErr(e); }
  finally { item.inflight = false; busy(false); }
}

async function identify(img) {
  const stop = ticking("Identifying"); msg("Keep it in view");
  const h = item.hint;
  const { data } = await gem([{ img }, { text:
`You are an expert appraiser and reseller at a flea market.${h?.name ? " The buyer thinks it may be: " + h.name + "." : ""}
Identify the item held up in this photo as precisely as possible (brand, model, line, country, era). Read visible text, logos, marks.
Plan an inspection: the 2-4 most useful extra views to judge if it's ORIGINAL (not fake, reproduction, redial or replaced parts) and its CONDITION — e.g. for a watch: case back, dial & logo close-up, crown & pushers, bracelet & clasp. Short labels.
Give initial scores from this view only (null if you can't judge yet).
JSON: {"name":"","origin":"country · era","description":"2 sentences","ebay_query":"3-7 words","asking_seen":null,"steps":[{"label":"Case back","checks":"what it verifies"}],"original_pct":null,"condition_pct":null,"findings":[{"part":"Dial","status":"ok|warn|bad","note":"2-4 words"}],"red_flags":[]}` }], { hedge: 8000 });
  if (!data?.name) throw new Error("Couldn't identify — try a closer, brighter view.");
  stop();
  item.frames.push({ img, label: "Front" });
  item.info = data; item.steps = (data.steps || []).slice(0, 4).map((s) => ({ ...s, done: false }));
  item.orig = num(data.original_pct); item.cond = num(data.condition_pct); item.finds = data.findings || []; item.flags = data.red_flags || [];
  if (data.asking_seen != null && !$("ask").value) $("ask").value = num(data.asking_seen) ?? "";
  renderItem();
  const same = (a, b) => { const w = (x) => new Set(String(x || "").toLowerCase().match(/[a-z0-9]+/g) || []); const A = w(a), B = w(b); let n = 0; A.forEach((x) => B.has(x) && n++); return n >= Math.min(A.size, B.size) * 0.5; };
  if (!item.pricedFor || !same(item.pricedFor, data.name)) getPrice();
}

async function inspect(img) {
  const step = nextStep();
  const label = step?.label || "Extra view";
  const stop = ticking("Scanning " + label.toLowerCase()); msg("Keep it in view");
  item.frames.push({ img, label });
  const frames = item.frames.slice(-6);
  const { data } = await gem([...frames.map((f) => ({ img: f.img })), { text:
`You are an expert appraiser checking a flea-market item identified as: ${item.info.name} (${item.info.origin || ""}).
The photos are, in order: ${frames.map((f, i) => `${i + 1}) ${f.label}`).join(", ")}. The newest one is meant to show the "${label}" (${step?.checks || ""}); if it shows a different part, say which.
Using ALL photos update: original_pct 0-100 (likelihood everything is original/authentic: logo font, markings, engravings, matching period-correct parts; lower it for any sign of fake, redial or replaced parts), condition_pct 0-100 (scratches, wear, damage, missing parts), findings per part so far, step_result one short line, red_flags, correct_name (same name unless the new view changed it).
JSON: {"shows":"part shown","original_pct":0,"condition_pct":0,"findings":[{"part":"","status":"ok|warn|bad","note":""}],"step_result":"","red_flags":[],"correct_name":""}` }]);
  stop();
  if (!data) return;
  if (step) { step.done = true; step.result = data.step_result; }
  item.orig = num(data.original_pct) ?? item.orig; item.cond = num(data.condition_pct) ?? item.cond;
  if (data.findings?.length) item.finds = data.findings;
  item.flags = data.red_flags || item.flags;
  const renamed = data.correct_name && data.correct_name !== item.info.name;
  if (renamed) item.info.name = data.correct_name;
  renderItem();
  if (renamed) getPrice();
}

async function getPrice(name = item.info.name, origin = item.info.origin || "", q = item.info.ebay_query || item.info.name) {
  const id = item.id; item.pricedFor = name;
  if (ebayOn()) ebaySearch(q).then((e) => { if (item?.id === id && e && !e.error) { item.ebay = e; renderItem(); calc(); } });
  try {
    const { data, sources } = await gem([{ text:
`Search the web for what this sells for on eBay: "${name}" (${origin}). Search hint: ${q}.
Prefer recently SOLD eBay listings, then active listings; price guides are fine as support. Note how condition and originality move price.
Reply with ONLY a JSON object: {"low_usd":0,"high_usd":0,"typical_sold_usd":0,"demand":"high|medium|low","summary":"2 sentences","listings":[{"title":"","price_usd":0,"status":"sold|active","url":""}]}
Only include listings you actually found.` }], { search: true });
    if (!item || item.id !== id || !data || item.pricedFor !== name) return;
    item.price = data; item.sources = sources || [];
    renderItem();
  } catch (e) { if (e.code === "rate") coolUntil = Date.now() + 20000; }
}

function pctColor(n) { return n == null ? "" : n >= 75 ? "var(--mint)" : n >= 45 ? "var(--yel)" : "var(--red)"; }
function renderItem() {
  if (mode !== "item" || !item?.info) return;
  $("iName").textContent = item.info.name; $("iOrigin").textContent = item.info.origin || "";
  $("cOrig").textContent = item.orig != null ? Math.round(item.orig) + "%" : "—"; $("cOrig").style.color = pctColor(item.orig);
  $("cCond").textContent = item.cond != null ? Math.round(item.cond) + "%" : "—"; $("cCond").style.color = pctColor(item.cond);
  const p = item.price;
  if (p) $("cRes").textContent = range(num(p.low_usd), num(p.high_usd));
  else if (item.ebay?.count) $("cRes").textContent = range(item.ebay.p25, item.ebay.p75);
  $("countLbl").textContent = item.orig != null ? Math.round(item.orig) + "% original" : "1 match";
  // findings as chips around the reticle
  const F = $("finds"); F.textContent = "";
  const pos = [[0, -70], [62, -40], [0, 40], [62, 70], [0, 110], [62, 140]];
  item.finds.slice(0, 6).forEach((f, i) => {
    const s = el("span", { cls: f.status || "ok", text: (f.part || "") + (f.note ? ": " + f.note : "") + (f.status === "bad" ? " ✕" : f.status === "warn" ? " !" : " ✓") });
    Object.assign(s.style, { [i % 2 ? "right" : "left"]: "0", top: pos[i][1] + "px" }); F.append(s);
  });
  const ns = nextStep();
  $("scanTag").hidden = false;
  $("scanTag").textContent = ns ? "Next: " + ns.label.toLowerCase() : item.orig != null ? Math.round(item.orig) + "% ORIGINAL" : "Done";
  msg(ns ? "Turn it: show the " + ns.label.toLowerCase() : "Inspection done — tap ⋯ for details");
  $("moreBtn").hidden = false;
  calc();
}

/* ================= deal ================= */
function setVerdict(t, c) { const v = $("verdict"); v.className = "verdict" + (c ? " " + c : ""); v.textContent = t || "…"; }
function calc() {
  if (!item) return;
  const ask = num($("ask").value), ship = num($("ship").value) || 0, fee = (num($("fee").value) ?? 13.6) / 100;
  $("cAsk").textContent = ask != null ? money(ask) : "—";
  // sold estimate first; otherwise ~85% of what it's listed for on eBay now (listings ask more than they sell for)
  const p = item.price, sale = p ? (num(p.typical_sold_usd) ?? num(p.low_usd)) : item.ebay?.median != null ? item.ebay.median * 0.85 : null;
  if (sale == null) { setVerdict("…"); $("deal").hidden = true; $("dealNote").textContent = "Waiting for prices…"; return; }
  const adj = sale * Math.min(1, (item.cond ?? 80) / 80) * ((item.orig ?? 90) < 60 ? 0.5 : 1);
  const net = adj - (adj + ship) * fee - 0.4 - ship;
  const d = $("deal");
  if (ask == null) {
    setVerdict("ASK?"); d.hidden = mode !== "item"; d.textContent = "Worth ~" + money(adj) + " · pay under " + money(net / 2);
    $("dealNote").textContent = "Enter the asking price. You'd net about " + money(net) + " after fees.";
    return;
  }
  const profit = net - ask, roi = ask > 0 ? profit / ask * 100 : Infinity;
  const [lab, cls] = profit >= 15 && roi >= 100 ? ["BUY", "buy"] : profit >= 5 && roi >= 40 ? ["HAGGLE", "maybe"] : ["PASS", "pass"];
  setVerdict(lab, cls);
  d.hidden = mode !== "item"; d.textContent = "Pay " + money(ask) + " · worth ~" + money(adj);
  d.style.color = d.style.borderColor = cls === "buy" ? "var(--mint)" : cls === "maybe" ? "var(--yel)" : "var(--red)";
  $("dealNote").textContent = "Profit after fees ≈ " + (profit < 0 ? "-" : "") + money(Math.abs(profit)) + (isFinite(roi) ? " (" + Math.round(roi) + "% return)" : "") + ". Resale adjusted for condition and originality.";
}
for (const i of ["ask", "ship", "fee"]) $(i).addEventListener("input", calc);

/* ================= details sheet ================= */
$("moreBtn").onclick = $("itemCard").onclick = () => { if (!item?.info) return; fillDetails(); show("details"); };
$("backBtn").onclick = () => { show("scanner"); calc(); };
$("dAuth").onclick = () => { pendingHint = hintFromItem(); show("scanner"); setMode("auth"); };
function hintFromItem() {
  if (!item?.info) return item?.hint || null;
  return { name: item.info.name, ask: num($("ask").value), low: num(item.price?.low_usd), high: num(item.price?.high_usd), crop: item.frames[0]?.img || item.hint?.crop };
}
function fillDetails() {
  $("dDesc").textContent = item.info.description || "";
  const F = $("dFinds"); F.textContent = "";
  item.finds.forEach((f) => F.append(el("li", { text: (f.part || "") + ": " + (f.note || f.status) })));
  item.steps.filter((s) => s.done && s.result).forEach((s) => F.append(el("li", { text: s.label + " — " + s.result })));
  const R = $("dFlags"); R.textContent = ""; (item.flags || []).forEach((f) => R.append(el("li", { text: f })));
  const p = item.price; $("pSum").textContent = p ? (p.summary || "") + (p.demand ? " Demand: " + p.demand + "." : "") : "Still looking up prices…";
  const L = $("pList"); L.textContent = "";
  (p?.listings || []).forEach((x) => { const u = https(x.url); const a = el(u ? "a" : "div", u ? { href: u, target: "_blank", rel: "noopener" } : {}); a.className = "li";
    a.append(el("span", { text: x.title || "Listing" }), el("span", { cls: "p", text: money(num(x.price_usd)) }), el("small", { text: x.status === "sold" ? "Sold" : x.status === "active" ? "Listed now" : "" })); L.append(a); });
  const e = item.ebay; $("ebayBox").hidden = !(e && e.count);
  if (e && e.count) {
    $("eSum").textContent = ebayLine(e, "Listed now") + ". These are asking prices; things usually sell for less.";
    const EL = $("eList"); EL.textContent = "";
    for (const x of e.items || []) { const u = https(x.url); const a = el(u ? "a" : "div", u ? { href: u, target: "_blank", rel: "noopener" } : {}); a.className = "li";
      a.append(el("span", { text: x.title || "Listing" }), el("span", { cls: "p", text: money(x.price) + (x.ship ? " +" + money(x.ship) + " ship" : "") }), el("small", { text: x.condition || "" })); EL.append(a); }
  }
  const q = item.info.ebay_query || item.info.name, K = $("pLinks"); K.textContent = "";
  K.append(el("a", { href: ebay(q, true), target: "_blank", rel: "noopener", cls: "o", text: "Sold on eBay" }), el("a", { href: ebay(q, false), target: "_blank", rel: "noopener", text: "Live listings" }));
  const S = $("srcs"); S.textContent = ""; $("srcBox").hidden = !item.sources.length;
  item.sources.slice(0, 8).forEach((s) => { const u = https(s.uri); if (u) S.append(el("a", { cls: "li", href: u, target: "_blank", rel: "noopener" }, [el("span", { text: s.title || u })])); });
  calc();
}

/* ================= STAGE 2: REAL OR FAKE ================= */
// 1) Gemini writes an expert checklist for THIS item (dial print, serial, stitching…).
// 2) You turn the item in front of the camera; every new, sharp angle is captured and
//    matched to the checklist (chips turn ✓ / ✕ / ?). Tap a chip to aim at it;
//    "motion" checkpoints (e.g. a seconds hand sweep) record a short burst.
// 3) A couple of yes/no questions for what a camera can't sense (weight, feel).
// 4) The strongest model judges all views together: Likely real / Likely fake / Can't tell.
let auth = null;
const MAXF = 16;
const ST = { genuine: ["✓", "ok"], suspicious: ["✕", "bad"], unclear: ["?", "warn"] };
const authCrop = () => { const vw = video.videoWidth, vh = video.videoHeight; return [vw * 0.05, vh * 0.12, vw * 0.9, vh * 0.76]; };
const grab = (edge = 1280) => frameJpeg(edge, authCrop());
const cut = (t, n) => (t = String(t || "")).length > n ? t.slice(0, n - 1) + "…" : t;

function startAuth(hint) {
  auth = { id: Date.now(), hint: hint || {}, name: hint?.name || "", plan: null, cps: [], seen: {}, frames: [], keys: [], pending: [],
    questions: [], answers: {}, asked: false, focus: null, next: "", planning: false, classifying: false, judging: false, burst: false,
    burstQ: null, motion: [], lastCap: 0, verdict: null };
  renderAuth();
  if (hint?.crop) makePlan(hint.crop, false);
  else msg("Hold the item close: it gets identified first");
}

function authTick(g, steady, sh) {
  $("reticle").classList.toggle("steady", steady);
  const a = auth;
  if (!a || a.burst || a.judging || Date.now() < coolUntil || !$("verdictScr").hidden) return;
  if (sh <= 5) { msg("Too blurry or dark. Move closer or use the torch"); return; }
  if (!a.plan) {
    if (!a.planning && steady && Date.now() > a.lastCap + 900) { a.lastCap = Date.now(); a.keys.push(g); makePlan(grab(), true); }
    return;
  }
  if (a.frames.length >= MAXF) return;
  if (!steady || Date.now() - a.lastCap < 700) return;
  // a new angle = different enough from every view we already have (lower bar when aiming at a checkpoint)
  const need = a.focus ? 8 : 12;
  if (!a.keys.every((k) => mad(g, k) > need)) return;
  capture(g);
}

function capture(g, manual) {
  const a = auth; if (!a?.plan || a.frames.length >= MAXF) return;
  if (g) a.keys.push(g);
  a.lastCap = Date.now();
  const f = { img: grab(), aim: a.focus, shows: [], t: Date.now() };
  a.frames.push(f); a.pending.push(f);
  navigator.vibrate?.(20);
  const r = $("reticle"); r.classList.add("snap"); setTimeout(() => r.classList.remove("snap"), 220);
  renderAuth();
  if (a.pending.length >= 2 || manual || a.focus) classify();
  else setTimeout(() => { if (auth === a && a.pending.length) classify(); }, 2500);
}
$("authShot").onclick = () => { if (video.videoWidth) capture(grayFull(), true); };

async function makePlan(img, live) {
  const a = auth; a.planning = true; busy(true); renderAuth();
  ticking("Building checklist"); msg("Working out what to check…");
  const h = a.hint;
  try {
    const { data } = await gem([{ img }, { text:
`You are a professional authenticator (watches, bags, jewelry, sneakers, clothing, electronics, collectibles, coins, art) at a flea market.${h.name ? " The buyer thinks this may be: " + h.name + "." : ""}
Identify the item as precisely as you can (brand, model/line, era). Then write the checklist an expert uses to tell a GENUINE one from a replica, fake, reproduction or frankenstein (mixed or aftermarket parts) for THIS specific item: 4-8 checkpoints the buyer can show a phone camera by turning the item, most decisive first.
For each checkpoint: id (short snake_case), label (2-4 words), look (concretely what a genuine one shows: fonts, spacing, alignment, engraving depth, serial/reference location, materials, finishing, stitching, hallmarks), how ("photo", or "motion" only for something judged while moving, e.g. a watch seconds hand: smooth sweep vs one tick per second), key (true for the 2-3 most decisive).
Also: the most common fakes of this item and their tell-tale signs; 0-3 yes/no questions about what a camera cannot capture (weight, feel, sound, smell, magnet), worded so that "yes" is what a genuine one gives; realistic eBay resale in USD if genuine and if replica.
JSON: {"name":"","origin":"brand · country · era","checkpoints":[{"id":"","label":"","look":"","how":"photo","key":false}],"common_fakes":[""],"questions":[{"id":"","q":""}],"value_if_genuine":0,"value_if_replica":0}` }], { kind: "smart" });
    if (auth !== a) return;
    if (!data?.name || !data.checkpoints?.length) throw Object.assign(new Error("Couldn't tell what this is. Hold it closer, in good light."), { code: "api" });
    clearInterval(tickIv); $("scanTag").hidden = true;
    a.plan = data; a.name = data.name;
    const ids = new Set();
    a.cps = data.checkpoints.slice(0, 8).map((c, i) => {
      let id = String(c.id || "c" + i).replace(/\W+/g, "_"); if (ids.has(id)) id += "_" + i; ids.add(id);
      return { id, label: c.label || "Detail", look: c.look || "", how: c.how === "motion" ? "motion" : "photo", key: !!c.key };
    });
    a.questions = (data.questions || []).filter((q) => q?.q).slice(0, 3).map((q, i) => ({ id: "q" + i, q: q.q }));
    navigator.vibrate?.([20, 40, 20]);
    if (live) { const f = { img, shows: [], t: Date.now() }; a.frames.push(f); a.pending.push(f); classify(); }
    renderAuth();
  } catch (e) { if (auth === a) { if (live) a.keys.pop(); a.lastCap = Date.now() + 2500; handleErr(e); } }
  finally { a.planning = false; busy(false); renderAuth(); }
}

function aimAt(c) {
  const a = auth; if (!a?.plan || a.judging) return;
  if (c.how === "motion") { recordBurst(c); return; }
  a.focus = a.focus === c.id ? null : c.id;
  renderAuth();
}

async function recordBurst(c) {
  const a = auth; if (a.burst || !video.videoWidth) return;
  a.burst = true; a.focus = c.id; renderAuth();
  msg("Hold the " + c.label.toLowerCase() + " still in the frame…");
  ticking("Recording " + c.label.toLowerCase());
  const frames = [], t0 = Date.now();
  for (let i = 0; i < 6; i++) { if (auth !== a) return; frames.push({ img: grab(800), t: Date.now() - t0 }); await sleep(450); }
  clearInterval(tickIv); $("scanTag").hidden = true;
  a.burst = false; a.lastCap = Date.now();
  a.motion.push({ id: c.id, frames });
  classify({ cp: c, frames });
}

async function classify(burst) {
  const a = auth; if (!a?.plan) return;
  if (a.classifying || Date.now() < coolUntil) {
    if (burst) a.burstQ = burst;
    if (!a.classifying) setTimeout(() => { if (auth === a) classify(); }, coolUntil - Date.now() + 200);
    return;
  }
  if (!burst && a.burstQ) { burst = a.burstQ; a.burstQ = null; }
  const batch = burst ? burst.frames : a.pending.splice(0, 3);
  if (!batch.length) return;
  a.classifying = true; busy(true); $("scanTag").hidden = false; $("scanTag").textContent = burst ? "Checking motion…" : "Checking " + batch.length + (batch.length > 1 ? " views…" : " view…");
  const open = a.cps.filter((c) => !a.seen[c.id] || a.seen[c.id].status === "unclear").map((c) => c.label).join(", ");
  const aims = batch.map((f, i) => f.aim ? ` Photo ${i} was aimed at "${a.cps.find((c) => c.id === f.aim)?.label}".` : "").join("");
  try {
    const { data } = await gem([...batch.map((f) => ({ img: f.img })), { text:
`You are an authentication expert checking whether this is genuine or a replica: ${a.name} (${a.plan.origin || ""}).
Checkpoints (id: label: what a genuine one shows):
${a.cps.map((c) => `${c.id}: ${c.label}: ${c.look}`).join("\n")}
${burst ? `These ${batch.length} photos are a burst of the "${burst.cp.label}" checkpoint taken at ${batch.map((f) => f.t + " ms").join(", ")}. Judge the motion/behaviour across frames (e.g. how far a seconds hand moves between frames).` : `These are ${batch.length} new photos, numbered from 0, of the buyer turning the item.${aims}`}
For each photo list the checkpoint ids it shows clearly enough to judge. Then for every checkpoint visible in ANY photo give status "genuine" (matches the real thing), "suspicious" (sign of fake, replica, aftermarket part, redial) or "unclear" (visible but too blurry, small or angled) with a 3-8 word note. Judge only what you can actually see.
Then one short instruction for what to show next, from: ${open || "nothing left; say so"}.
JSON: {"views":[{"index":0,"shows":[""]}],"checks":[{"id":"","status":"genuine|suspicious|unclear","note":""}],"next":""}` }], { kind: "fast" });
    if (auth !== a || !data) return;
    const valid = new Set(a.cps.map((c) => c.id));
    if (burst) { const f = batch[batch.length - 1]; f.shows = [burst.cp.id]; }
    else for (const [i, v] of (data.views || []).entries()) { const f = batch[num(v.index) ?? i]; if (f) f.shows = (v.shows || []).map(String).filter((id) => valid.has(id)); }
    for (const c of data.checks || []) {
      const id = String(c.id || ""); if (!valid.has(id) || !ST[c.status]) continue;
      const old = a.seen[id];
      if (c.status === "unclear" && old && old.status !== "unclear") continue;   // don't let a worse view erase a good one
      a.seen[id] = { status: c.status, note: c.note || "" };
    }
    a.next = data.next || "";
    if (a.focus && a.seen[a.focus] && a.seen[a.focus].status !== "unclear") a.focus = null;
    renderAuth();
  } catch (e) { if (auth === a && !burst) a.pending.unshift(...batch); if (auth === a) handleErr(e); }
  finally {
    a.classifying = false; busy(false);
    if (!a.burst && !a.judging && !a.planning) $("scanTag").hidden = true;
    if (auth === a && (a.pending.length || a.burstQ)) setTimeout(() => { if (auth === a) classify(); }, Math.max(300, coolUntil - Date.now() + 200));
  }
}

function renderAuth() {
  const a = auth; if (mode !== "auth" || !a) return;
  $("aName").textContent = a.name || (a.planning ? "Identifying…" : "Hold the item up");
  $("aSub").textContent = a.verdict ? verdictLabel(a.verdict)[0] + " · " + Math.round(num(a.verdict.confidence) ?? 0) + "%" : a.plan?.origin || "Real or fake check";
  $("aSub").className = a.verdict ? "vtag " + verdictLabel(a.verdict)[1] : "";
  const C = $("aChecks"); C.textContent = "";
  for (const c of a.cps) {
    const s = a.seen[c.id], [ic, cls] = s ? ST[s.status] : ["○", ""];
    const b = el("button", { cls: "chk " + cls + (a.focus === c.id ? " aim" : "") + (c.key ? " key" : ""),
      "aria-label": c.label + ": " + (s ? s.status + (s.note ? ", " + s.note : "") : "not checked yet") + (c.how === "motion" ? ". Tap to record motion" : ". Tap to aim at it") },
      [el("b", { text: ic }), c.label + (c.how === "motion" ? " ▶" : "")]);
    b.onclick = () => aimAt(c);
    C.append(b);
  }
  const done = a.cps.filter((c) => a.seen[c.id] && a.seen[c.id].status !== "unclear").length;
  $("aProg").style.width = (a.cps.length ? done / a.cps.length * 100 : 0) + "%";
  $("countLbl").textContent = a.cps.length ? done + "/" + a.cps.length + " checked" : "";
  const vb = $("verdictBtn");
  vb.disabled = !a.plan || a.frames.length < 3 || a.judging || a.burst;
  vb.textContent = a.judging ? "Judging…" : a.frames.length < 3 ? "Get verdict (" + a.frames.length + "/3 views)" : a.verdict ? "Verdict again" : "Get verdict";
  $("authShot").disabled = !a.plan || a.burst || a.frames.length >= MAXF;
  if (a.planning || a.burst || a.judging || !a.plan) return;
  const focus = a.cps.find((c) => c.id === a.focus);
  const nx = a.cps.find((c) => !a.seen[c.id]);
  const bad = a.cps.find((c) => a.seen[c.id]?.status === "suspicious");
  msg(focus ? "Show the " + focus.label.toLowerCase() + ": " + cut(focus.look, 80)
    : a.frames.length >= MAXF ? "That's plenty of views. Tap Get verdict"
    : bad && !a.verdict && done === a.cps.length ? "Suspicious: " + bad.label.toLowerCase() + ". Tap Get verdict"
    : a.next && nx ? cut(a.next, 90)
    : nx ? "Turn it slowly: show the " + nx.label.toLowerCase()
    : "All checkpoints seen. Tap Get verdict");
}

/* ---- questions, then verdict ---- */
$("verdictBtn").onclick = () => {
  const a = auth; if (!a?.plan || a.judging) return;
  if (a.questions.length && !a.asked) openQs(); else judge();
};
function openQs() {
  const L = $("qList"); L.textContent = "";
  for (const q of auth.questions) {
    const fs = el("fieldset", { cls: "q" }, [el("legend", { text: q.q })]);
    for (const [v, t] of [["yes", "Yes"], ["no", "No"], ["unsure", "Not sure"]]) {
      const inp = el("input", { type: "radio", name: q.id, value: v }); if (auth.answers[q.id] === v) inp.checked = true;
      fs.append(el("label", {}, [inp, el("span", { text: t })]));
    }
    L.append(fs);
  }
  $("qDlg").showModal();
}
$("qForm").addEventListener("submit", (e) => {
  const a = auth; if (!a) return;
  if (e.submitter?.value === "go") for (const q of a.questions) { const c = $("qForm").querySelector(`input[name="${q.id}"]:checked`); if (c) a.answers[q.id] = c.value; }
  a.asked = true; setTimeout(judge, 0);
});

function pickFrames(a, n) {
  const pick = new Set();
  for (const c of a.cps) { const f = [...a.frames].reverse().find((x) => x.shows.includes(c.id)); if (f) pick.add(f); }
  for (const f of [...a.frames].reverse()) { if (pick.size >= n) break; pick.add(f); }
  return [...pick].slice(0, n).sort((x, y) => x.t - y.t);
}

async function judge() {
  const a = auth; if (!a?.plan || a.judging) return;
  a.judging = true; busy(true); renderAuth();
  ticking("Judging"); msg("Comparing every view against the real thing…");
  const pics = pickFrames(a, 10);
  const lab = (f) => f.shows.length ? f.shows.map((id) => a.cps.find((c) => c.id === id)?.label).filter(Boolean).join(" + ") : "general view";
  const status = a.cps.map((c) => { const s = a.seen[c.id]; return `- ${c.label}${c.key ? " (KEY)" : ""}: ${s ? s.status + (s.note ? " (" + s.note + ")" : "") : "NOT SEEN"}. Genuine shows: ${c.look}`; }).join("\n");
  const motion = a.motion.map((m) => { const c = a.cps.find((x) => x.id === m.id); const s = a.seen[m.id]; return `- Motion burst of ${c?.label}: ${s ? s.status + " (" + s.note + ")" : "not judged"}`; }).join("\n");
  const ans = a.questions.map((q) => `- ${q.q} → ${a.answers[q.id] || "not answered"}`).join("\n");
  const ask = a.hint.ask ?? num($("ask").value);
  try {
    const { data } = await gem([...pics.map((f) => ({ img: f.img })), { text:
`You are a senior authenticator. Decide whether this flea-market item is GENUINE or a REPLICA/FAKE (reproductions, redials, and frankensteins with aftermarket or replaced parts count as not genuine).
Item: ${a.name} (${a.plan.origin || ""}).
Common fakes of it: ${(a.plan.common_fakes || []).join("; ") || "unknown"}.
The ${pics.length} photos were taken by the buyer turning the item in front of a phone camera. They show, in order: ${pics.map((f, i) => `${i + 1}) ${lab(f)}`).join(", ")}.
A quick first pass of the checklist gave (re-check everything against the photos yourself):
${status}
${motion}
The buyer's answers about what the camera can't capture:
${ans || "- none"}
${ask != null ? "Asking price: $" + ask : ""}
Rules: one clear, definite sign of a fake is enough for likely_replica. likely_genuine needs the KEY checkpoints seen clearly and everything consistent with genuine. If key checkpoints are NOT SEEN or too blurry to judge, answer inconclusive and say exactly what to show. High-grade replicas exist, so never claim certainty from photos. confidence 0-100 is how sure you are of your verdict. Be concrete about what you actually saw.
JSON: {"verdict":"likely_genuine|likely_replica|inconclusive","confidence":0,"headline":"one sentence","evidence":[{"point":"what you saw","sign":"genuine|fake|neutral"}],"red_flags":[""],"not_seen":[""],"to_confirm":["how to be sure, e.g. serial lookup, open the case back, a jeweler's test"],"value_if_genuine":0,"value_if_replica":0,"correct_name":""}` }], { kind: "best", think: true });
    if (auth !== a) return;
    if (!data?.verdict) throw new Error("No verdict came back. Try again.");
    clearInterval(tickIv); $("scanTag").hidden = true;
    a.verdict = data; a.verdictPics = pics;
    if (data.correct_name) a.name = data.correct_name;
    navigator.vibrate?.(data.verdict === "likely_replica" ? [60, 60, 60] : 40);
    fillVerdict(); show("verdictScr");
  } catch (e) { if (auth === a) handleErr(e); }
  finally { a.judging = false; busy(false); renderAuth(); }
}

function verdictLabel(v) {
  return v.verdict === "likely_genuine" ? ["LIKELY REAL", "real"] : v.verdict === "likely_replica" ? ["LIKELY FAKE", "fake"] : ["CAN'T TELL YET", "unsure"];
}
function fillVerdict() {
  const a = auth, v = a.verdict, [lab, cls] = verdictLabel(v);
  $("vBadge").className = "vBadge " + cls; $("vLab").textContent = lab;
  const conf = num(v.confidence); $("vConf").textContent = conf != null ? Math.round(conf) + "% confident" : "";
  $("vName").textContent = a.name; $("vHead").textContent = v.headline || "";
  const g = num(v.value_if_genuine) ?? num(a.plan.value_if_genuine) ?? a.hint.val, r = num(v.value_if_replica) ?? num(a.plan.value_if_replica);
  $("vReal").textContent = money(g); $("vFake").textContent = money(r);
  const ask = a.hint.ask ?? num($("ask").value);
  const net = (x) => x - x * 0.136 - 0.4;   // what you'd keep after eBay's fee
  let adv;
  if (cls === "fake") adv = r != null ? (ask != null ? (net(r) - ask >= 15 ? "Only buy it priced as a replica: at " + money(ask) + " you'd still clear about " + money(net(r) - ask) + "." : "Pass at " + money(ask) + ". As a replica it's worth about " + money(r) + ".") : "Treat it as a replica, worth about " + money(r) + ". Don't pay more than a fraction of that.") : "Treat it as a replica.";
  else if (cls === "real") adv = g != null ? (ask != null ? "If it's real, paying " + money(ask) + " leaves about " + money(net(g) - ask) + " after eBay fees." : "If it's real it resells for about " + money(g) + ". Get the asking price.") : "Looks right. Check the price next.";
  else adv = "Don't pay real-item money yet. Show the missing views below, then tap Get verdict again." + (ask != null && r != null && ask <= r ? " At " + money(ask) + " it's low-risk even if fake." : "");
  $("vAdvice").textContent = adv;
  const VE = $("vEbay"); VE.hidden = !ebayOn();
  if (ebayOn()) { VE.textContent = "eBay: checking…"; const nm = a.name; ebaySearch(nm).then((e) => { if (auth === a) VE.textContent = ebayLine(e, "Listed on eBay now") || (e?.error ? "eBay: " + e.error : "eBay: no listings found"); }); }
  const K = $("vLinks"); K.textContent = "";
  K.append(el("a", { href: ebay(a.name, true), target: "_blank", rel: "noopener", cls: "o", text: "Sold on eBay" }));
  const E = $("vEv"); E.textContent = "";
  for (const x of v.evidence || []) E.append(el("li", { cls: x.sign === "genuine" ? "g" : x.sign === "fake" ? "f" : "", text: (x.sign === "genuine" ? "✓ " : x.sign === "fake" ? "✕ " : "• ") + (x.point || "") }));
  const F = $("vFlags"); F.textContent = ""; (v.red_flags || []).filter(Boolean).forEach((t) => F.append(el("li", { text: t })));
  $("vFlagBox").hidden = !F.children.length;
  const M = $("vMiss"); M.textContent = "";
  (v.not_seen || []).filter(Boolean).forEach((t) => M.append(el("li", { text: "Not seen: " + t })));
  (v.to_confirm || []).filter(Boolean).forEach((t) => M.append(el("li", { text: t })));
  $("vMissBox").hidden = !M.children.length;
  const T = $("vThumbs"); T.textContent = "";
  (a.verdictPics || []).forEach((f) => T.append(el("img", { src: f.img, alt: "Captured view" })));
}
$("vBack").onclick = $("vMore").onclick = () => { show("scanner"); setMode("auth", true); };
$("vDone").onclick = () => { show("scanner"); setMode("table"); };

/* ---- diagnostics: tap the top bar (also shown by itself when a scan is slow or fails) ---- */
function showDiag() {
  const d = $("diag"); d.hidden = false;
  const upd = () => { if (d.hidden) return;
    const v = video.getBoundingClientRect();
    d.textContent = "v" + document.querySelector('meta[name="build"]')?.content
      + " · model " + (diag.model || "none yet") + " · " + (diag.status === "waiting" ? "waiting " + Math.round((Date.now() - diag.t0) / 1000) + "s" : diag.status || "no call yet")
      + (diag.items ? " · " + diag.items : "") + (diag.err ? " · last error: " + diag.err : "")
      + " · camera " + video.videoWidth + "×" + video.videoHeight + " · shown " + Math.round(v.width) + "×" + Math.round(v.height)
      + " · screen " + scr.clientWidth + "×" + scr.clientHeight;
    setTimeout(upd, 1000); };
  upd();
}
document.querySelector(".pillbar").addEventListener("click", () => { if ($("diag").hidden) showDiag(); else $("diag").hidden = true; });
window.__appLoaded = true;
