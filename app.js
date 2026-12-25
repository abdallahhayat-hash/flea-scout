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
const show = (id) => { for (const s of ["start", "scanner", "details", "verdictScr", "amberScr"]) $(s).hidden = s !== id; };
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
// Every request gets a hard deadline, so nothing in the app can wait forever.
function gem(parts, opts = {}) {
  const st = { dead: false, ctls: [] };
  const ms = opts.think || opts.kind === "best" ? 170e3 : opts.search ? 100e3 : 80e3;
  let to;
  return Promise.race([
    gemRun(parts, opts, st).then((x) => { backoff = 0; errText = ""; return x; }),
    new Promise((_, rej) => { to = setTimeout(() => { st.dead = true; st.ctls.forEach((c) => c.abort()); rej(Object.assign(new Error("Google took too long to answer."), { code: "net" })); }, ms); }),
  ]).finally(() => clearTimeout(to));
}
async function gemRun(parts, { kind = "smart", search = false, think = false, onText = null, hedge = 0, quick = false } = {}, st = { ctls: [] }) {
  if (!key()) { const e = new Error("Add your free Gemini key in Settings."); e.code = "key"; throw e; }
  const tried = new Set();
  let last = null;
  const call = (m) => {
    if (m === "groq") { const g = groqCall(parts, { search, think }); st.ctls.push(g.ctl); return g; }
    const body = {
      contents: [{ role: "user", parts: parts.map((p) => p.img ? { inline_data: { mime_type: "image/jpeg", data: p.img.split(",")[1] } } : { text: p.text }) }],
      generationConfig: search ? { temperature: 0.2 } : { temperature: 0.2, responseMimeType: "application/json" },
    };
    const tc = think ? null : thinkCfg(m, quick);
    if (tc) body.generationConfig.thinkingConfig = tc;
    if (search) body.tools = [{ google_search: {} }];
    const ctl = new AbortController(), t0 = Date.now();
    const url = onText ? `${API}/models/${m}:streamGenerateContent?alt=sse` : `${API}/models/${m}:generateContent`;
    const c = { m, ctl, t0, thinkSet: !!tc, res: undefined }; st.ctls.push(ctl);
    c.done = fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key() }, body: JSON.stringify(body), signal: ctl.signal })
      .then((r) => ({ r }), (err) => ({ err })).then((x) => (c.res = x));
    return c;
  };
  for (let attempt = 0; attempt < 6; attempt++) {
    if (st.dead) throw new Error("stopped");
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
          if (!st.dead) try { onText(text); } catch {}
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
  coolUntil = 0; backoff = 0; errText = "";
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

let starting = null, wake = null, resumeCam = false;
function startStream() { return (starting ||= doStart().finally(() => { starting = null; })); }
async function doStart() {
  if (stream && stream.getVideoTracks()[0]?.readyState === "live") {
    if (video.paused) await video.play().catch(() => {});
    if (!timer) timer = setInterval(tick, 130);
    return true;
  }
  stream?.getTracks().forEach((t) => t.stop()); stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
  } catch (e) { $("keyNote").textContent = "Camera blocked (" + (e.name || e.message) + "). Allow camera access for this site."; return false; }
  const tr = stream.getVideoTracks()[0];
  // iOS can stop the camera on its own (a call, another app using it): start it again
  tr.addEventListener("ended", () => {
    if (stream?.getVideoTracks()[0] !== tr) return;
    clearInterval(timer); timer = null; stream = null;
    if (!document.hidden && !$("scanner").hidden) startStream().then((ok) => ok || camLost());
  });
  video.srcObject = stream; await video.play().catch(() => {});
  $("torch").hidden = !tr.getCapabilities?.().torch;
  clearInterval(timer); timer = setInterval(tick, 130);
  fitKey = ""; keepAwake();
  return true;
}
// keep the screen on while scanning (a locked screen would stop the camera)
async function keepAwake() { try { if ("wakeLock" in navigator && !wake && !document.hidden) { wake = await navigator.wakeLock.request("screen"); wake.addEventListener("release", () => { wake = null; }); } } catch {} }
function camLost() {
  msg("Camera stopped. Tap the screen to turn it back on.", true);
  scr.addEventListener("pointerdown", () => startStream().then((ok) => ok ? msg("Camera back on") : camLost()), { once: true });
}
async function openCamera() {
  if (!key()) { openSettings(); return; }
  if (!(await startStream())) { show("start"); return; }
  clearStill(); resetTable(); show("scanner"); setMode("table");
}
function closeCamera() { clearInterval(timer); timer = null; stream?.getTracks().forEach((t) => t.stop()); stream = null; wake?.release().catch(() => {}); wake = null; resumeCam = false; }
$("openCam").onclick = openCamera;
$("closeCam").onclick = () => { closeCamera(); show("start"); };
$("torch").onclick = async () => { const t = stream?.getVideoTracks()[0]; if (t) try { await t.applyConstraints({ advanced: [{ torch: !t.getSettings().torch }] }); } catch {} };
// Leaving the app (e.g. opening eBay) pauses the camera; coming back picks up right where you were.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { if (stream) { clearInterval(timer); timer = null; stream.getTracks().forEach((t) => t.stop()); stream = null; resumeCam = true; } }
  else if (resumeCam) { resumeCam = false; startStream().then((ok) => { if (!ok) camLost(); }); }
});

let mode = "table";
// keep = return to an inspection in progress instead of starting a new one
function setMode(m, keep) {
  mode = m;
  for (const [id, k] of [["mTable", "table"], ["mItem", "item"], ["mAuth", "auth"], ["mAmber", "amber"]]) { $(id).classList.toggle("on", m === k); $(id).setAttribute("aria-selected", m === k); }
  $("modeLbl").textContent = { table: "· Market scan", item: "· Item inspect", auth: "· Real or fake?", amber: "· Amber test" }[m];
  $("amberCard").hidden = $("amberBar").hidden = m !== "amber";
  if (m !== "amber") setTorch(false);
  $("layer").hidden = m !== "table";
  $("still").hidden = m !== "table" || !tbl.still;
  $("reticle").hidden = m === "table";
  $("itemCard").hidden = m !== "item";
  $("authCard").hidden = $("authBar").hidden = m !== "auth";
  $("galLbl").hidden = m !== "table";
  $("tagSheet").hidden = true;
  $("moreBtn").hidden = m !== "item" || !item?.info;
  $("finds").textContent = ""; $("scanTag").hidden = true; $("deal").hidden = true; clearInterval(tickIv);
  if (m === "table") { selIt = null; for (const i of tbl.items) i.ringEl.classList.remove("sel"); countLine(); fitKey = ""; placeTags(); msg(tbl.items.length ? "Tap any item or tag to see it" : "Hold the table in view"); }
  else if (m === "auth") { if (keep && auth) renderAuth(); else startAuth(pendingHint); }
  else if (m === "amber") { if (keep && amb) renderAmber(); else startAmber(pendingHint); }
  else startItem(pendingHint);
  pendingHint = null;
}
$("mTable").onclick = () => { if (tbl.still) { clearStill(); startStream(); } setMode("table"); };
$("mItem").onclick = () => { if (mode !== "item") setMode("item"); };
$("mAmber").onclick = () => { if (mode === "amber") return; pendingHint = mode === "item" ? hintFromItem() : null; setMode("amber"); };
$("mAuth").onclick = () => { if (mode === "auth") return; pendingHint = mode === "item" ? hintFromItem() : null; setMode("auth"); };
function msg(t, err) { $("msg").textContent = t; $("msg").style.color = err ? "var(--red)" : ""; }
function busy(on) { document.querySelector(".dot").classList.toggle("busy", on); }

// After an error: wait 4 s, then 8, 16… up to 60 s before calling Google again (any success resets it).
// A bad key stops calls until Settings are saved.
let coolUntil = 0, backoff = 0, errText = "", errKey = false;
const canCall = () => Date.now() > coolUntil && navigator.onLine !== false;
function handleErr(e) {
  const m = (e && e.message) || String(e);
  diag.err = m;
  try { clearInterval(tickIv); } catch {}
  $("scanTag").hidden = true;
  const hasTags = mode === "table" && tbl.items.length > 0;
  if ($("diag").hidden && !hasTags) showDiag(true);     // tags on screen: don't cover them, details stay one tap away
  errText = m.replace(/\s*Waiting a bit\.?$/, ""); errKey = e?.code === "key";
  if (errKey) { coolUntil = Date.now() + 864e5; msg(m, true); return; }
  backoff = Math.min(60e3, backoff ? backoff * 2 : 4e3);
  const wait = e?.code === "rate" ? Math.max(20e3, backoff) : backoff;
  coolUntil = Date.now() + wait;
  if (hasTags) msg("Couldn't refresh just now" + (e?.code === "rate" ? " (free limit)" : e?.code === "net" ? " (connection)" : "") + ". Your tags are still good. Retrying in " + Math.round(wait / 1000) + " s. Tap the top bar for details.");
  else msg(m.replace(/\s*Waiting a bit\.?$/, "") + " Trying again in " + Math.round(wait / 1000) + " s.", true);
}
addEventListener("online", () => { coolUntil = 0; backoff = 0; });

let calmN = 0, kick = false;
function tick() {
  if ($("scanner").hidden || document.hidden) return;        // details / verdict page open: no background captures
  if (video.paused && stream && !kick) { kick = true; video.play().catch(() => {}).finally(() => { kick = false; }); }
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
  calmN = motion <= 5 ? calmN + 1 : 0;
  if (mode === "table") tableTick(g, steady, calmN);
  else if (mode === "auth") authTick(g, steady, sh);
  else if (mode === "amber") amberTick(g, steady, sh);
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
const webKey = (name, tech) => (tech ? "t:" : "") + String(name || "").toLowerCase().trim();
const TECH_ASK = `This is electronics and many sold second-hand don't work. Give prices for WORKING units (low_usd/high_usd/typical_sold_usd) and, separately, for units sold "for parts or not working" (parts_low_usd/parts_high_usd/parts_typical_usd). Also "checks": 2-3 quick ways to judge at a flea-market stall, without plugging it in, whether it likely works (e.g. bent or burnt pins, bulging capacitors, burn marks or smell, cracked board, missing parts, tampered stickers), plus "test": the best way to actually test it if the seller has power.`;
function webPrice(name, tech) {
  if (!name) return Promise.resolve(null);
  const k = webKey(name, tech);
  if (!webCache.has(k)) webCache.set(k, gem([{ text:
`Search the web for what this sells for on eBay: "${name}".
Prefer recently SOLD eBay listings, then active listings; price guides are fine as support.${tech ? "\n" + TECH_ASK : ""}
Reply with ONLY a JSON object: {"low_usd":0,"high_usd":0,"typical_sold_usd":0,${tech ? '"parts_low_usd":0,"parts_high_usd":0,"parts_typical_usd":0,"checks":[""],"test":"",' : ""}"demand":"high|medium|low","summary":"2 sentences","listings":[{"title":"","price_usd":0,"status":"sold|active|parts","url":""}]}
Only include listings you actually found.` }], { search: true }).then(({ data, sources }) => data ? { ...data, sources } : null).catch((e) => { webCache.delete(k); return { error: e.message }; }));
  return webCache.get(k);
}
const webLine = (d) => {
  if (!d || d.error) return null;
  const t = num(d.typical_sold_usd), n = (d.listings || []).length, sold = (d.listings || []).filter((x) => x.status === "sold").length;
  const pt = partsOf(d);
  return t == null ? null : "eBay ~" + money(t) + (pt != null ? " working · ~" + money(pt) + " broken" : num(d.low_usd) != null ? " (" + range(num(d.low_usd), num(d.high_usd)) + ")" : "") + (n ? " · " + n + " found" + (sold ? ", " + sold + " sold" : "") : "");
};
const partsOf = (d) => d ? num(d.parts_typical_usd) ?? (num(d.parts_low_usd) != null ? (num(d.parts_low_usd) + (num(d.parts_high_usd) ?? num(d.parts_low_usd))) / 2 : null) : null;
const ebayParts = (q) => ebay(q, true) + "&LH_ItemCondition=7000";     // eBay: sold, "for parts or not working"
const ebayLine = (e, what) => e && !e.error && e.count ? what + ": typical " + money(e.median) + " · " + e.count + " listed" + (e.p25 != null && e.p75 != null && e.p25 !== e.p75 ? " (" + money(e.p25) + "–" + Math.round(e.p75).toLocaleString("en-US") + ")" : "") : null;

/* ================= TABLE MODE ================= */
// Every item lives in "world" coordinates: video pixels relative to where the camera pointed when tracking
// started. The camera's offset (tbl.cam) is tracked on the phone frame by frame, so tags stay pinned while
// you pan, and items from earlier scans come back when you pan back. Rescans MERGE into what's on screen
// (same item → same tag, updated in place) instead of wiping it, so nothing blinks.
const tbl = { items: [], key: null, keyCam: { x: 0, y: 0 }, cam: { x: 0, y: 0 }, lastCam: { x: 0, y: 0 }, lost: false, vw: 0, vh: 0, inflight: false, last: 0, scanId: 0, still: null };
let pendingHint = null, selIt = null, tagSeq = 0;

function resetTable() {
  tbl.scanId++; tbl.inflight = false; busy(false);
  Object.assign(tbl, { items: [], key: null, keyCam: { x: 0, y: 0 }, cam: { x: 0, y: 0 }, lastCam: { x: 0, y: 0 }, lost: false, vw: 0, vh: 0, last: 0 });
  selIt = null; $("layer").textContent = ""; $("layer").classList.remove("lost"); $("countLbl").textContent = "";
}

function tableTick(g, steady, calm) {
  if (tbl.still) return;                       // showing an uploaded photo: no live tracking or rescans
  const vw = video.videoWidth, vh = video.videoHeight, kx = vw / GW, ky = vh / GH;
  if (tbl.vw && (vw !== tbl.vw || vh !== tbl.vh)) resetTable();     // camera switched resolution or rotated
  if (tbl.key) {
    const s = shift(tbl.key, g);
    const lost = s.edge || s.err > 40;
    tbl.err = s.err; tbl.lostN = lost ? (tbl.lostN || 0) + 1 : 0;
    if (!lost) {
      tbl.cam = { x: tbl.keyCam.x + s.dx * kx, y: tbl.keyCam.y + s.dy * ky };
      // re-anchor on the current frame after a bigger move or when the match gets weaker (light, blur),
      // so long pans keep tracking
      if (Math.abs(s.dx) > 6 || Math.abs(s.dy) > 6 || s.err > 16) { tbl.key = g; tbl.keyCam = { ...tbl.cam }; }
      placeTags();
    }
    if (lost !== tbl.lost) { tbl.lost = lost; $("layer").classList.toggle("lost", lost); }
  }
  if (!$("tagSheet").hidden || tbl.inflight) return;     // a card is open, or a scan is running
  if (!canCall()) {
    if (navigator.onLine === false) msg("You're offline. Tags stay; scanning resumes when you're back online.", true);
    else if (!tbl.items.length && errText) msg(errText + (errKey ? "" : " Trying again in " + Math.ceil((coolUntil - Date.now()) / 1000) + " s."), true);
    return;
  }
  const moved = Math.hypot((tbl.cam.x - tbl.lastCam.x) / kx, (tbl.cam.y - tbl.lastCam.y) / ky);   // grid cells ≈ 1% of the view
  const since = Date.now() - tbl.last, every = store.get("every", 5) * 1000;
  const due = !tbl.last || (tbl.lost && since > 2000) || (!tbl.items.length && since > every)
    || (moved > 14 && since > 2500) || (moved > 6 && since > every);
  const ready = steady || calm > 18;           // low-contrast scenes never look "sharp": calm for ~2 s is enough
  if (due && ready) scanTable(g);
  else if (!tbl.items.length && !ready) msg("Hold still for a second…");
  else if (tbl.lost && !ready) msg("Hold steady to rescan");
}

// box_2d → clean [ymin,xmin,ymax,xmax] in 0-1000, or null (also accepts 0-1 boxes and swapped corners)
function cleanBox(b) {
  if (!Array.isArray(b) || b.length !== 4) return null;
  let v = b.map(Number); if (v.some((x) => !isFinite(x))) return null;
  if (v.every((x) => x >= 0 && x <= 1.5)) v = v.map((x) => x * 1000);
  v = v.map((x) => Math.min(1000, Math.max(0, x)));
  const [y1, y2] = v[0] <= v[2] ? [v[0], v[2]] : [v[2], v[0]], [x1, x2] = v[1] <= v[3] ? [v[1], v[3]] : [v[3], v[1]];
  return x2 - x1 < 6 || y2 - y1 < 6 ? null : [y1, x1, y2, x2];
}
const iou = (a, b) => {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]), h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return 0;
  const i = w * h; return i / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - i);
};
// every complete item object in a (possibly half-written) JSON answer
function extractItems(text) {
  const out = [];
  for (const m of text.matchAll(/\{[^{}]*"box_2d"\s*:\s*\[[^\]]*\][^{}]*\}/g)) { try { out.push(JSON.parse(m[0])); } catch {} }
  return out;
}

async function scanTable(g, photo) {
  const id = ++tbl.scanId, first = !tbl.items.length;
  tbl.inflight = true; tbl.last = Date.now(); busy(true);
  const vw = photo ? photo.w : video.videoWidth, vh = photo ? photo.h : video.videoHeight;
  const scan = { id, g, vw, vh, photo, img: photo ? photo.img : frameJpeg(1280), cam: photo ? { x: 0, y: 0 } : { ...tbl.cam },
    fresh: !!photo || tbl.lost || !tbl.key, map: [], started: false, checks: 0 };
  if (first || photo) msg(photo ? "Scanning your photo…" : "Scanning the table…");
  else $("countLbl").textContent = tbl.items.length + " items · updating";       // quiet refresh: tags stay put
  const t0 = Date.now(), base = $("msg").textContent.replace(/…$/, "");
  const iv = setInterval(() => {
    if (tbl.scanId !== id || mode !== "table") return;
    const sec = Math.round((Date.now() - t0) / 1000);
    const resting = Object.values(store.get("cool", {})).filter((t) => t > Date.now()).length;
    if ((first || photo) && !tbl.items.length) msg(base + "… " + sec + "s" + (sec >= 8 && resting ? " (fast models hit today's free limit, using slower ones)" : ""));
    if (sec >= 10 && $("diag").hidden && !tbl.items.length) showDiag(true);  // slow first scan → show what's going on without needing a tap
  }, 1000);
  const live = () => tbl.scanId === id && mode === "table" && (photo ? tbl.still === photo : !tbl.still);
  try {
    const { data } = await gem([{ img: scan.img }, { text:
`You are an expert flea-market reseller looking at a market stall through a phone camera.
Find every distinct object a buyer could purchase that is clearly visible (up to 30), large items included. List each object ONCE. For each: box_2d as [ymin, xmin, ymax, xmax] normalized 0-1000 drawn TIGHTLY around the whole object, short (1-3 words, brand if visible, e.g. "Tudor watch"), a fuller name guess as name, estimated eBay resale low/high in USD, the asking price if a price sticker or sign for it is readable (else null).
Also give "value": your single best estimate of its eBay resale in USD, and for anything worth $100+ a one-line "why" (brand, model, era cues). Be realistic: most items are worth little, but do not undervalue recognizable brands (e.g. Rolex/Tudor/Omega watches, Apple laptops, designer bags).
ELECTRONICS (graphics cards, RAM/DDR sticks, CPUs, motherboards, phones, consoles, laptops, cameras, audio gear…): many at flea markets don't work, so add "tech":true, use "value" for a WORKING one and "parts" for one sold "for parts or not working" (USD), and name the exact model if readable (e.g. "GTX 1080 Ti", "DDR4 16GB 3200").
BEADS & JEWELRY PILES: most are plastic or glass, but look hard. Any bead, strand or piece that could be genuine amber (warm honey, cognac, cherry or opaque butterscotch/egg-yolk; translucent with bubbles or inclusions; slightly irregular hand-polished shapes), coral, turquoise, jade, pearl, silver or gold gets its OWN item with a tight box: "maybe":true, short like "Maybe amber", value = USD if genuine, "chance" 0-100, why = the visual cue. On the pile itself set "closer" to what might hide in it (2-4 words, e.g. "possible amber beads").
Leave out tech/parts/maybe/chance/closer when they don't apply.
JSON: {"category":"","items":[{"box_2d":[0,0,0,0],"short":"","name":"","low":0,"high":0,"value":0,"ask":null,"why":"","tech":false,"parts":null,"maybe":false,"chance":null,"closer":""}]}` }],
      { kind: "fast", hedge: 6000, quick: true, onText: (t) => { if (live()) mergeItems(scan, extractItems(t), false); } });
    if (!live()) return;
    const list = Array.isArray(data?.items) ? data.items : null;
    mergeItems(scan, list || [], true, !list);
    diag.items = list ? tbl.items.length + " on screen, " + list.length + " in this scan" : "unreadable answer";
    if (diagAuto) $("diag").hidden = true;
    const picks = tbl.items.filter((i) => i.pick).sort((a, b) => b.val - a.val);
    countLine();
    const top = picks[0], mb = tbl.items.filter((i) => i.maybe).sort((a, b) => (b.chance ?? 0) - (a.chance ?? 0))[0];
    const lot = tbl.items.find((i) => i.closer);
    if (!top && (mb || lot)) msg(mb ? (mb.short || "Maybe gem") + "? ~" + money(mb.val) + " if real — tap it to check" : "Tap the " + (lot.short || "pile") + " and Hunt: " + lot.closer);
    else msg(top ? "Check: " + (top.short || top.name) + " ~" + money(top.val) + (top.why ? " — " + top.why : "") : tbl.items.length ? "Tap any item or tag to see it" : photo ? "No items found in this photo" : "No items found — move closer");
  } catch (e) { if (tbl.scanId === id) { countLine(); handleErr(e); } }
  finally { clearInterval(iv); if (tbl.scanId === id) { tbl.inflight = false; busy(false); } }
}
function countLine() {
  const n = tbl.items.length, p = tbl.items.filter((i) => i.pick).length, m = tbl.items.filter((i) => i.maybe).length;
  $("countLbl").textContent = n ? n + " items" + (p ? " · " + p + " to check" : "") + (m ? " · " + m + " maybe" : "") : "";
}

// Merge one scan's items into what's on screen. Called again and again while the answer streams in
// (the k-th item of the answer always maps to the same tag), and once more at the end (final=true).
function mergeItems(scan, raws, final, broken) {
  const gold = store.get("gold", 500);
  const fresh = [];
  for (const r of raws) {
    const box = cleanBox(r?.box_2d); if (!box) { fresh.push(null); continue; }
    const val = num(r.value) ?? (num(r.low) != null && num(r.high) != null ? (num(r.low) + num(r.high)) / 2 : num(r.low));
    fresh.push({ ...r, box_2d: box, val, pick: val != null && val >= gold });
  }
  if (!scan.started && fresh.some(Boolean)) {
    scan.started = true;
    if (scan.fresh) {                                      // lost tracking / new photo: start over from this frame
      for (const it of tbl.items) { it.ringEl.remove(); it.tagEl.remove(); }
      tbl.items = []; selIt = null;
      Object.assign(tbl, { key: scan.g, keyCam: { x: 0, y: 0 }, cam: { x: 0, y: 0 }, lost: false });
      scan.cam = { x: 0, y: 0 }; $("layer").classList.remove("lost");
    }
    tbl.vw = scan.vw; tbl.vh = scan.vh;
  }
  if (!scan.started) return;
  const claimed = new Set(scan.map.filter(Boolean));
  fresh.forEach((n, i) => {
    if (!n) return;
    const w = [n.box_2d[1] / 1000 * scan.vw - scan.cam.x, n.box_2d[0] / 1000 * scan.vh - scan.cam.y, n.box_2d[3] / 1000 * scan.vw - scan.cam.x, n.box_2d[2] / 1000 * scan.vh - scan.cam.y];
    let it = scan.map[i];
    if (!it) {
      // same object as one already on screen? (overlapping box, or loosely overlapping with the same name)
      let best = null, bs = 0;
      for (const o of tbl.items) {
        if (o.gem) continue;                                  // finds from "Hunt for amber" are kept as they are
        const s = iou(o.w, w), same = String(o.short || "").toLowerCase() === String(n.short || "").toLowerCase();
        // already matched in this answer → only a true duplicate (same name, or practically the same box)
        const score = claimed.has(o) ? ((same && s > 0.5) || s > 0.92 ? s : 0) : s > 0.3 || (same && s > 0.08) ? s + (same ? 0.3 : 0) : 0;
        if (score > bs) { bs = score; best = o; }
      }
      if (best && claimed.has(best)) { scan.map[i] = best; return; }      // a duplicate in this same answer
      it = best;
      if (!it) it = newTagItem();
      scan.map[i] = it; claimed.add(it);
    }
    if (it.name !== n.name) { it.ebayTxt = ""; it.asked = null; it.works = null; }
    n.tech = n.tech === true || n.tech === "true"; n.maybe = n.maybe === true || n.maybe === "true";
    n.parts = n.tech ? num(n.parts) : null; n.chance = num(n.chance);
    if (n.maybe && !/^maybe/i.test(n.short || "")) n.short = "Maybe " + (n.short || "gem");
    Object.assign(it, n, { w, img: scan.img, scan: scan.id });
    setTag(it, scan);
  });
  if (final && !broken && claimed.size) {
    // old tags inside this view that the new scan didn't find again → gone; ones outside the view stay
    tbl.items = tbl.items.filter((o) => {
      if (claimed.has(o) || (o.gem && tbl.items.length <= 60)) return true;
      const cx = (o.w[0] + o.w[2]) / 2 + scan.cam.x, cy = (o.w[1] + o.w[3]) / 2 + scan.cam.y;
      const inView = cx > scan.vw * 0.04 && cx < scan.vw * 0.96 && cy > scan.vh * 0.04 && cy < scan.vh * 0.96;
      if (inView || tbl.items.length > 60) { o.ringEl.remove(); o.tagEl.remove(); if (o === selIt) selIt = null; return false; }
      return true;
    });
  }
  if (final) tbl.lastCam = { ...scan.cam };
  placeTags(); countLine();
  diag.items = tbl.items.length + (final ? " items" : " so far");
}
function newTagItem() {
  const it = { seq: ++tagSeq, ringEl: el("div", { cls: "ring" }), tagEl: el("button", { cls: "tagx" }) };
  it.tagEl._it = it; $("layer").append(it.ringEl, it.tagEl); tbl.items.push(it);
  return it;
}
const techSplit = (it) => it.tech && it.parts != null;
// the value that counts: for electronics you've marked broken, the for-parts price
const effVal = (it) => techSplit(it) && it.works === "no" ? it.parts : it.val;
function tagText(it) {
  const price = it.val != null ? money(it.val) : range(num(it.low), num(it.high));
  it.price = price;
  const ask = num(it.ask) != null ? " (ask $" + num(it.ask) + ")" : "";
  let t;
  if (it.maybe) t = String(it.short || "Maybe gem").toUpperCase() + " · " + price + " if real";
  else if (techSplit(it)) t = it.works === "no" ? (it.pick ? "CHECK THIS · " : "") + "BROKEN · " + money(it.parts) + ask
    : (it.pick ? "CHECK THIS · " : "") + price + (it.works === "yes" ? " ✓ works" : " · parts " + money(it.parts)) + ask;
  else t = it.pick ? "CHECK THIS · " + price : price + ask;
  return t + (it.closer && !it.maybe ? " · 🔍" : "") + (it.ebayTxt || "");
}
function setTag(it, scan) {
  const ev = effVal(it);
  it.pick = !it.maybe && ev != null && ev >= store.get("gold", 500);
  const t = tagText(it);
  if (it.tagEl.textContent !== t) { it.tagEl.textContent = t; it._w = 0; }
  it.tagEl.className = "tagx" + (it.pick ? " pick" : "") + (it.maybe ? " maybe" : "");
  it.ringEl.className = "ring" + (it.pick ? " pick" : "") + (it.maybe ? " maybe" : "") + (it === selIt ? " sel" : "");
  it.tagEl.setAttribute("aria-label", "Open " + (it.name || "item") + ", about " + it.price);
  it.tagEl.title = it.name || "";
  // gold finds: check real eBay prices (own eBay server, else a Google search) — max 3 new checks per scan, cached by name
  const q = it.name || it.short;
  if (!it.pick || !q || it.asked === q || (scan && scan.checks >= 3)) return;
  it.asked = q; if (scan) scan.checks++;
  const done = (txt) => { if (it.asked === q && txt && it.tagEl.isConnected) { it.ebayTxt = txt; setTag(it); placeTags(); } };
  if (ebayOn()) ebaySearch(q).then((e) => done(e && !e.error && e.count ? " · eBay " + money(e.median) : ""));
  else webPrice(q, it.tech).then((d) => { const t = num(d?.typical_sold_usd); done(t != null ? " · eBay ~" + money(t) : ""); });
}
function placeTags() {
  if (!tbl.vw || !tbl.items.length || $("layer").hidden) return;
  const W = scr.clientWidth, H = scr.clientHeight, sr = scr.getBoundingClientRect();
  const topLim = Math.max(4, document.querySelector(".hudTop").getBoundingClientRect().bottom - sr.top + 6);   // below the bar (and diagnostics, if open)
  const botLim = Math.min(H - 4, document.querySelector(".hudBottom").getBoundingClientRect().top - sr.top - 4);
  const map = tbl.still ? stillToScreen : toScreen, cx = tbl.still ? 0 : tbl.cam.x, cy = tbl.still ? 0 : tbl.cam.y;
  const vis = [];
  for (const it of tbl.items) {
    const [ax, ay] = map(it.w[0] + cx, it.w[1] + cy), [bx, by] = map(it.w[2] + cx, it.w[3] + cy);
    const on = bx > 8 && ax < W - 8 && by > 8 && ay < H - 8;
    it.ringEl.hidden = it.tagEl.hidden = !on;
    it.rect = on ? [ax, ay, bx, by] : null;
    if (!on) continue;
    const s = it.ringEl.style;
    s.left = ax + "px"; s.top = ay + "px"; s.width = Math.max(8, bx - ax) + "px"; s.height = Math.max(8, by - ay) + "px";
    vis.push(it);
  }
  for (const it of vis) if (!it._w) { it._w = it.tagEl.offsetWidth; it._h = it.tagEl.offsetHeight; }
  // gold tags first, then oldest first (a fixed order, so tags never swap places from frame to frame);
  // a tag that would cover another slides below it, and stays on screen
  vis.sort((a, b) => b.pick - a.pick || a.seq - b.seq);
  const placed = [];
  for (const it of vis) {
    const w = it._w || 60, h = it._h || 24, [ax, ay, bx] = it.rect;
    const x = Math.min(Math.max(4, (ax + bx) / 2 - w / 2), W - 4 - w);
    let y = ay - 4 - h;
    if (y < topLim) y = Math.max(topLim, ay + 4);        // no room above the box: just inside its top edge
    for (let k = 0; k < 8; k++) {
      const hit = placed.find((p) => x < p[2] + 2 && x + w > p[0] - 2 && y < p[3] + 2 && y + h > p[1] - 2);
      if (!hit) break;
      y = hit[3] + 3;
    }
    y = Math.max(topLim, Math.min(y, botLim - h));
    placed.push([x, y, x + w, y + h]);
    it.tagEl.style.left = x + "px"; it.tagEl.style.top = y + "px";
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
    const r = scr.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    // a finger landing just next to a (moving) tag still counts as that tag
    let near = 14;
    for (const i of tbl.items) {
      if (i.tagEl.hidden) continue;
      const b = i.tagEl.getBoundingClientRect();
      const d = Math.hypot(Math.max(b.left - e.clientX, 0, e.clientX - b.right), Math.max(b.top - e.clientY, 0, e.clientY - b.bottom));
      if (d < near) { near = d; it = i; }
    }
    if (!it) {     // otherwise: the smallest item box containing the point
      const hits = tbl.items.filter((i) => i.rect && x >= i.rect[0] && x <= i.rect[2] && y >= i.rect[1] && y <= i.rect[3]);
      it = hits.sort((a, b) => (a.rect[2] - a.rect[0]) * (a.rect[3] - a.rect[1]) - (b.rect[2] - b.rect[0]) * (b.rect[3] - b.rect[1]))[0];
    }
    if (!it) { if (!$("tagSheet").hidden) closeSheet(); return; }    // tap on empty space closes the card
  }
  e.preventDefault();
  sheetAt = Date.now(); sheetXY = [e.clientX, e.clientY];
  selIt = it;
  for (const i of tbl.items) i.ringEl.classList.toggle("sel", i === it);
  openTagSheet(it, it.price || money(it.val));
});
// The card opens under your finger on touch-down; the phone's "click" that follows must not press a card button.
let sheetAt = 0, sheetXY = [0, 0];
$("tagSheet").addEventListener("click", (e) => {
  const ghost = Date.now() - sheetAt < 450 && Math.hypot(e.clientX - sheetXY[0], e.clientY - sheetXY[1]) < 30;
  if (ghost && e.target.closest("button,a")) { e.preventDefault(); e.stopPropagation(); }
}, true);
function closeSheet() { $("tagSheet").hidden = true; sheetHint = null; selIt = null; for (const i of tbl.items) i.ringEl.classList.remove("sel"); }

/* ---- tap a tag → sheet: Inspect (real or fake) or Price & condition ---- */
let sheetHint = null;
let sheetIt = null;
function sheetVal(it) {
  const ask = num(it.ask) != null ? " · asking " + money(num(it.ask)) : "";
  if (it.maybe) return "If real ~" + money(it.val) + (it.chance != null ? " · " + Math.round(it.chance) + "% chance it's real" : "") + ask;
  if (techSplit(it)) return (it.works === "no" ? "Broken ~" + money(it.parts) + " · working ~" + money(it.val) : "Working ~" + money(it.val) + " · broken ~" + money(it.parts)) + ask;
  return "Worth ~" + (it.price || money(it.val)) + ask;
}
const huntable = (it) => !it.gem && (it.maybe || !!it.closer || /bead|jewel|necklace|bracelet|bangle|brooch|pendant|rosary|button|stone|amber|coral|pearl|turquoise|jade|trinket|charm|earring|cufflink|coins?\b/i.test((it.name || "") + " " + (it.short || "")));
function paintSeg(seg, w) { for (const b of seg.querySelectorAll("button")) b.classList.toggle("on", b.dataset.w === (w || "?")); }
async function openTagSheet(it, price) {
  navigator.vibrate?.(15);
  const hint = { name: it.name || it.short, ask: num(it.ask), low: num(it.low), high: num(it.high), val: it.val, crop: null,
    tech: !!it.tech, parts: it.parts ?? null, works: it.works || null, maybe: !!it.maybe, chance: it.chance ?? null };
  sheetHint = hint; sheetIt = it;
  $("tsImg").hidden = true;
  hint.cropP = cropBox(it.img, it.box_2d).catch(() => null).then((c) => { hint.crop = c; if (sheetHint === hint && c) { $("tsImg").src = c; $("tsImg").hidden = false; } return c; });
  $("tsName").textContent = it.name || it.short || "Item";
  $("tsVal").textContent = sheetVal(it);
  $("tsWhy").textContent = (it.why || "") + (it.test ? (it.why ? " · " : "") + "Test: " + it.test : "") + (it.closer && !it.maybe ? (it.why || it.test ? " · " : "") + "Might hide: " + it.closer : "");
  $("tsTests").hidden = true; $("tsEbay2").hidden = true;
  $("tsWorks").hidden = !it.tech; paintSeg($("tsWorks"), it.works);
  $("tsHuntBox").hidden = !huntable(it); $("tsHuntView").hidden = true; $("tsGems").textContent = ""; $("tsHuntNote").textContent = "";
  $("tsHunt").disabled = false; $("tsHunt").firstChild.textContent = it.closer ? "🔍 Hunt: " + it.closer : "🔍 Hunt for amber & gems";
  sheetAmber = isAmberish(it);
  $("tsAuth").firstChild.textContent = sheetAmber ? "Amber test" : it.maybe ? "Is it real?" : "Inspect";
  $("tsAuth").lastChild.textContent = sheetAmber ? "real amber or plastic?" : "real or fake?";
  $("tagSheet").classList.toggle("pick", !!it.pick);
  $("tagSheet").classList.toggle("maybe", !!it.maybe);
  $("tagSheet").hidden = false; $("tagSheet").scrollTop = 0;
  const E = $("tsEbay"), q0 = it.name || it.short;
  E.hidden = false; E.href = ebay(q0, true);                 // tap → eBay's own SOLD listings for this item
  if (it.tech) { const E2 = $("tsEbay2"); E2.hidden = false; E2.href = ebayParts(q0); E2.textContent = "Broken ones sold on eBay ↗"; }
  if (!ebayOn() || it.tech) {
    const mine = sheetHint;
    E.textContent = "Checking eBay prices… · tap for sold listings ↗";
    const d = await webPrice(q0, it.tech);
    if (d && !d.error) mine.price = d;            // kept even if the card closed meanwhile: Details reuses it
    if (sheetHint !== mine) return;
    E.textContent = (webLine(d) || (d?.error ? "Couldn't check eBay now" : "No eBay prices found")) + " · see sold ↗";
    const checks = [...(d?.checks || []), d?.test ? "Best test: " + d.test : ""].filter(Boolean);
    if (it.tech && checks.length) { $("tsTests").textContent = "Check before paying: " + checks.join(" · "); $("tsTests").hidden = false; }
    if (it.tech && partsOf(d) != null && it.parts == null) { it.parts = partsOf(d); mine.parts = it.parts; setTag(it); placeTags(); $("tsVal").textContent = sheetVal(it); }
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
  pendingHint = sheetHint; closeSheet();
  if (tbl.still) { $("still").hidden = true; startStream(); }
  setMode(m);
}
let sheetAmber = false;
$("tsAuth").onclick = () => leaveTable(sheetAmber ? "amber" : "auth");
$("tsItem").onclick = () => leaveTable("item");
$("tsClose").onclick = closeSheet;
$("tsHunt").onclick = () => { if (sheetIt) huntGems(sheetIt); };

/* ---- "Does it work?" — on the card, the item card and the details page ---- */
document.addEventListener("click", (e) => {
  const b = e.target.closest?.(".worksSeg button"); if (!b) return;
  e.preventDefault(); e.stopPropagation();          // don't also open the details page behind it
  const w = b.dataset.w === "?" ? null : b.dataset.w, seg = b.parentElement;
  navigator.vibrate?.(10);
  if (seg.dataset.for === "sheet") {
    const it = sheetIt; if (!it) return;
    it.works = w; if (sheetHint) sheetHint.works = w;
    paintSeg(seg, w); setTag(it); placeTags(); countLine(); $("tsVal").textContent = sheetVal(it);
  } else if (item) {
    item.works = w; for (const id of ["iWorks", "dWorks"]) paintSeg($(id), w);
    renderItem(); calc();
  }
}, true);

/* ---- Hunt for amber & gems: zoom into a bead / jewelry pile at full camera resolution ---- */
async function huntGems(it) {
  if (it.hunting) return;
  const mine = sheetHint, B = $("tsHunt"), note = $("tsHuntNote");
  const [x1, y1, x2, y2] = it.w, px = (x2 - x1) * 0.12, py = (y2 - y1) * 0.12;
  let img, base, cam = { x: 0, y: 0 };
  const clampB = (a, b, c, d, W, H) => { a = Math.max(0, a); b = Math.max(0, b); c = Math.min(W, c); d = Math.min(H, d); return [a, b, c - a, d - b]; };
  try {
    if (tbl.still) {
      base = clampB(x1 - px, y1 - py, x2 + px, y2 + py, tbl.vw, tbl.vh);
      const im = new Image(); im.src = tbl.still.img; await im.decode();
      const c = document.createElement("canvas"); c.width = Math.round(base[2]); c.height = Math.round(base[3]);
      c.getContext("2d").drawImage(im, base[0], base[1], base[2], base[3], 0, 0, c.width, c.height);
      img = c.toDataURL("image/jpeg", 0.9);
    } else {
      if (!video.videoWidth) throw new Error("Camera isn't on.");
      cam = { ...tbl.cam };
      base = clampB(x1 + cam.x - px, y1 + cam.y - py, x2 + cam.x + px, y2 + cam.y + py, video.videoWidth, video.videoHeight);
      img = frameJpeg(1600, base);
    }
    if (base[2] < 24 || base[3] < 24) throw new Error("That pile is out of view. Point the camera at it and try again.");
  } catch (e) { note.textContent = e.message; return; }
  it.hunting = true; B.disabled = true;
  const t0 = Date.now(), lab = B.firstChild, old = lab.textContent;
  const iv = setInterval(() => { lab.textContent = "Looking closely… " + Math.round((Date.now() - t0) / 1000) + "s"; }, 500);
  note.textContent = "Hold the camera still on the pile.";
  try {
    const { data } = await gem([{ img }, { text:
`Close-up from a flea-market stall: ${it.name || it.short || "a pile of beads / jewelry"}. Most beads in piles like this are plastic or glass.
Find every individual bead, strand, cabochon or piece in THIS photo that could be genuinely valuable: amber (Baltic amber: warm honey, cognac, cherry-red or opaque butterscotch / egg-yolk; translucent with natural bubbles or inclusions; slightly irregular hand-polished shapes; older pieces matte or crazed), coral, turquoise, jade, natural pearl, carnelian, garnet, lapis, silver or gold (hallmarks, tarnish), antique glass trade beads.
Skip what is clearly plastic: perfectly uniform, too bright or glossy, molded seams, many identical copies.
For each candidate: box_2d [ymin,xmin,ymax,xmax] 0-1000 tight on THIS photo, kind (amber|coral|turquoise|jade|pearl|silver|gold|gemstone|trade bead), short (2-4 words), chance 0-100 that it's genuine, value_if_real in USD for that piece or strand on eBay, cue (what you see, 4-10 words), test (one quick test at the stall that doesn't damage it).
Best candidates first, up to 12. If nothing looks promising, return no finds and say why in note.
JSON: {"note":"","finds":[{"box_2d":[0,0,0,0],"kind":"","short":"","chance":0,"value_if_real":0,"cue":"","test":""}]}` }], { kind: "smart" });
    const finds = (data?.finds || []).map((f) => ({ ...f, box: cleanBox(f.box_2d) })).filter((f) => f.box).slice(0, 12);
    // replace earlier finds from this pile with the new ones, as live tags
    for (const k of it.gemKids || []) { k.ringEl.remove(); k.tagEl.remove(); }
    tbl.items = tbl.items.filter((k) => !(it.gemKids || []).includes(k));
    it.gemKids = finds.map((f) => {
      const g = newTagItem(), kind = String(f.kind || "gem").toLowerCase();
      const vx = (v) => base[0] + v / 1000 * base[2] - cam.x, vy = (v) => base[1] + v / 1000 * base[3] - cam.y;
      Object.assign(g, { gem: true, maybe: true, short: "Maybe " + kind, name: (f.short || "Possible " + kind) + (/(amber|coral|turquoise|jade|pearl)/i.test(f.short || "") ? "" : " (" + kind + ")"),
        val: num(f.value_if_real), chance: num(f.chance), why: f.cue || "", test: f.test || "", img, box_2d: f.box,
        w: [vx(f.box[1]), vy(f.box[0]), vx(f.box[3]), vy(f.box[2])] });
      setTag(g);
      return g;
    });
    placeTags(); countLine();
    if (sheetHint !== mine) return;
    // show the close-up with numbered finds inside the card
    const V = $("tsHuntView"); V.querySelectorAll(".hb").forEach((x) => x.remove());
    $("tsHuntImg").src = img; V.hidden = !finds.length;
    const L = $("tsGems"); L.textContent = "";
    it.gemKids.forEach((g, i) => {
      const b = g.box_2d, mk = el("button", { cls: "hb", "aria-label": "Find " + (i + 1) + ": " + g.name }, [el("i", { text: String(i + 1) })]);
      Object.assign(mk.style, { left: b[1] / 10 + "%", top: b[0] / 10 + "%", width: (b[3] - b[1]) / 10 + "%", height: (b[2] - b[0]) / 10 + "%" });
      const li = el("li", {}, [el("button", { cls: "gemRow" }, [el("b", { text: (i + 1) + ". " + g.name }), el("span", { text: (g.chance != null ? Math.round(g.chance) + "% · " : "") + money(g.val) + " if real" }), el("small", { text: [g.why, g.test && "Test: " + g.test].filter(Boolean).join(" · ") })])]);
      const open = () => { selIt = g; for (const x of tbl.items) x.ringEl.classList.toggle("sel", x === g); openTagSheet(g, money(g.val)); };
      mk.onclick = open; li.firstChild.onclick = open;
      V.append(mk); L.append(li);
    });
    note.textContent = finds.length ? finds.length + " possible find" + (finds.length > 1 ? "s" : "") + " (orange tags). Tap one to test it." : (data?.note || "Nothing here looks like amber or gems. Mostly plastic or glass.");
    navigator.vibrate?.(finds.length ? [20, 40, 20] : 15);
  } catch (e) { if (sheetHint === mine) note.textContent = e.message; }
  finally { clearInterval(iv); it.hunting = false; if (sheetHint === mine) { B.disabled = false; lab.textContent = old; } }
}

/* ---- uploaded photo: same tags on a still picture ---- */
function stillToScreen(x, y) {
  const im = $("still"), W = im.clientWidth, H = im.clientHeight, s = Math.min(W / tbl.vw, H / tbl.vh);
  return [(W - tbl.vw * s) / 2 + x * s, (H - tbl.vh * s) / 2 + y * s];
}
function clearStill() {
  if (!tbl.still) return;
  tbl.still = null; $("still").hidden = true; $("still").removeAttribute("src");
  resetTable();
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
  resetTable(); tbl.still = photo;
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
  item = { id: Date.now(), frames: [], keys: [], info: null, steps: [], orig: null, cond: null, finds: [], flags: [], price: null, sources: [], inflight: false, lastCap: 0, hint, ebay: hint?.ebay || null,
    tech: !!hint?.tech, works: hint?.works || null };
  $("iWorks").hidden = !item.tech; paintSeg($("iWorks"), item.works);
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
    const useP = (d) => { item.price = d; item.sources = d.sources || []; item.pricedFor = hint.name; };
    const pending = hint.name && webCache.get(webKey(hint.name, hint.tech));
    if (hint.price && !hint.price.error) useP(hint.price);
    else if (pending) {                          // the card's price check is still on its way: wait for it, don't ask twice
      const id = item.id; item.pricedFor = hint.name;
      pending.then((d) => { if (item?.id !== id || item.price) return; if (d && !d.error) { useP(d); renderItem(); } else getPrice(hint.name, "", hint.name); });
    }
    else if (hint.name) getPrice(hint.name, "", hint.name);
    identify(hint.crop).catch(handleErr).finally(() => { item.inflight = false; busy(false); });
  }
}
function itemTick(g, steady, sh) {
  $("reticle").classList.toggle("steady", steady);
  if (!item || item.inflight || !canCall()) return;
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
If it's electronics (graphics card, RAM, CPU, phone, console, laptop, camera, audio…), set tech true and give test_tips: 2-3 quick ways to tell at the stall whether it works (bent/burnt pins, bulging capacitors, burn smell, damage, power-on test if the seller has power).
JSON: {"name":"","origin":"country · era","description":"2 sentences","ebay_query":"3-7 words","tech":false,"test_tips":[""],"asking_seen":null,"steps":[{"label":"Case back","checks":"what it verifies"}],"original_pct":null,"condition_pct":null,"findings":[{"part":"Dial","status":"ok|warn|bad","note":"2-4 words"}],"red_flags":[]}` }], { hedge: 8000 });
  if (!data?.name) throw new Error("Couldn't identify — try a closer, brighter view.");
  stop();
  item.frames.push({ img, label: "Front" });
  item.info = data; item.steps = (data.steps || []).slice(0, 4).map((s) => ({ ...s, done: false }));
  if ((data.tech === true || data.tech === "true") && !item.tech) { item.tech = true; $("iWorks").hidden = false; paintSeg($("iWorks"), item.works); if (item.price && partsOf(item.price) == null) getPrice(); }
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
Prefer recently SOLD eBay listings, then active listings; price guides are fine as support. Note how condition and originality move price.${item.tech ? "\n" + TECH_ASK : ""}
Reply with ONLY a JSON object: {"low_usd":0,"high_usd":0,"typical_sold_usd":0,${item.tech ? '"parts_low_usd":0,"parts_high_usd":0,"parts_typical_usd":0,"checks":[""],"test":"",' : ""}"demand":"high|medium|low","summary":"2 sentences","listings":[{"title":"","price_usd":0,"status":"sold|active|parts","url":""}]}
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
  const p = item.price, pv = itemParts();
  if (item.tech && pv != null && item.works !== "yes") {
    const w = p ? num(p.typical_sold_usd) ?? num(p.low_usd) : item.hint?.val;
    $("cRes").textContent = item.works === "no" ? (p && num(p.parts_low_usd) != null ? range(num(p.parts_low_usd), num(p.parts_high_usd)) : money(pv)) : money(w) + " / " + money(pv);
  }
  else if (p) $("cRes").textContent = range(num(p.low_usd), num(p.high_usd));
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
const itemParts = () => item?.tech ? partsOf(item.price) ?? item.hint?.parts ?? null : null;
function verdictFor(profit, roi) { return profit >= 15 && roi >= 100 ? ["BUY", "buy"] : profit >= 5 && roi >= 40 ? ["HAGGLE", "maybe"] : ["PASS", "pass"]; }
const vColor = (cls) => cls === "buy" ? "var(--mint)" : cls === "maybe" ? "var(--yel)" : "var(--red)";
function calc() {
  if (!item) return;
  const ask = num($("ask").value), ship = num($("ship").value) || 0, fee = (num($("fee").value) ?? 13.6) / 100;
  $("cAsk").textContent = ask != null ? money(ask) : "—";
  // sold estimate first; otherwise ~85% of what it's listed for on eBay now (listings ask more than they sell for)
  const p = item.price;
  const work = p ? (num(p.typical_sold_usd) ?? num(p.low_usd)) : item.ebay?.median != null ? item.ebay.median * 0.85 : item.tech ? item.hint?.val ?? null : null;
  const parts = itemParts(), split = item.tech && parts != null;
  const d = $("deal");
  if (work == null && !split) { setVerdict("…"); d.hidden = true; $("dealNote").textContent = "Waiting for prices…"; return; }
  // condition/originality only matter for a working item; a broken one sells at the for-parts price
  const deal = (sale, cond) => { const adj = sale * (cond ? Math.min(1, (item.cond ?? 80) / 80) : 1) * ((item.orig ?? 90) < 60 ? 0.5 : 1); return { adj, net: adj - (adj + ship) * fee - 0.4 - ship }; };
  const W = work != null ? deal(work, true) : null, Bk = split ? deal(parts, false) : null;
  const unknown = split && !item.works && W;
  const cur = split && (item.works === "no" || !W) ? Bk : W;
  const pm = (x) => (x < 0 ? "-" : "") + money(Math.abs(x));
  if (ask == null) {
    setVerdict("ASK?"); d.hidden = mode !== "item"; d.style.color = d.style.borderColor = "";
    if (unknown) {
      d.textContent = "Works ~" + money(W.adj) + " · broken ~" + money(Bk.adj);
      $("dealNote").textContent = "Enter the asking price. If it works you'd net about " + money(W.net) + "; if it's broken about " + money(Bk.net) + ". Unless you can test it, pay under " + money(Bk.net / 2) + ".";
    } else {
      d.textContent = (split && item.works === "no" ? "Broken: worth ~" : "Worth ~") + money(cur.adj) + " · pay under " + money(cur.net / 2);
      $("dealNote").textContent = "Enter the asking price. You'd net about " + money(cur.net) + " after fees.";
    }
    return;
  }
  const judge = (x) => { const profit = x.net - ask, roi = ask > 0 ? profit / ask * 100 : Infinity; return { profit, roi, v: verdictFor(profit, roi) }; };
  if (unknown) {
    const w = judge(W), b = judge(Bk), same = w.v[0] === b.v[0];
    const [lab, cls] = same ? w.v : ["TEST IT", "maybe"];
    setVerdict(lab, cls);
    d.hidden = mode !== "item"; d.textContent = "Pay " + money(ask) + " · works ~" + money(W.adj) + " / broken ~" + money(Bk.adj);
    d.style.color = d.style.borderColor = vColor(cls);
    const tips = [...(item.info?.test_tips || []), ...(item.price?.checks || [])].filter(Boolean).slice(0, 3);
    $("dealNote").textContent = "If it works: profit ≈ " + pm(w.profit) + " (" + w.v[0] + "). If it's broken: ≈ " + pm(b.profit) + " (" + b.v[0] + ")."
      + (same ? "" : " Ask to test it, then tap Works or Broken.") + (tips.length ? " Check: " + tips.join(" · ") + "." : "");
    return;
  }
  const { profit, roi, v: [lab, cls] } = judge(cur);
  setVerdict(lab, cls);
  d.hidden = mode !== "item"; d.textContent = "Pay " + money(ask) + " · " + (split && item.works === "no" ? "broken, worth ~" : "worth ~") + money(cur.adj);
  d.style.color = d.style.borderColor = vColor(cls);
  $("dealNote").textContent = "Profit after fees ≈ " + pm(profit) + (isFinite(roi) ? " (" + Math.round(roi) + "% return)" : "") + "." + (split ? (item.works === "no" ? " Priced as broken / for parts." : " Priced as working.") : " Resale adjusted for condition and originality.");
}
for (const i of ["ask", "ship", "fee"]) $(i).addEventListener("input", calc);

/* ================= details sheet ================= */
$("moreBtn").onclick = $("itemCard").onclick = () => { if (!item?.info) return; fillDetails(); show("details"); };
$("backBtn").onclick = () => { show("scanner"); calc(); };
$("dAuth").onclick = () => { pendingHint = hintFromItem(); show("scanner"); setMode("auth"); };
function hintFromItem() {
  if (!item?.info) return item?.hint || null;
  return { name: item.info.name, ask: num($("ask").value), low: num(item.price?.low_usd), high: num(item.price?.high_usd), crop: item.frames[0]?.img || item.hint?.crop, tech: item.tech, works: item.works, parts: itemParts() };
}
function fillDetails() {
  $("dDesc").textContent = item.info.description || "";
  const F = $("dFinds"); F.textContent = "";
  item.finds.forEach((f) => F.append(el("li", { text: (f.part || "") + ": " + (f.note || f.status) })));
  item.steps.filter((s) => s.done && s.result).forEach((s) => F.append(el("li", { text: s.label + " — " + s.result })));
  const R = $("dFlags"); R.textContent = ""; (item.flags || []).forEach((f) => R.append(el("li", { text: f })));
  const p = item.price, pv = itemParts();
  $("pSum").textContent = p ? (p.summary || "") + (p.demand ? " Demand: " + p.demand + "." : "") + (pv != null ? " Broken / for parts: " + (num(p.parts_low_usd) != null ? range(num(p.parts_low_usd), num(p.parts_high_usd)) : "~" + money(pv)) + "." : "") : "Still looking up prices…";
  $("dWorks").hidden = !item.tech; paintSeg($("dWorks"), item.works);
  const tips = [...(item.info.test_tips || []), ...(p?.checks || []), p?.test ? "Best test: " + p.test : ""].filter(Boolean);
  const T = $("dTests"); T.textContent = ""; tips.forEach((t) => T.append(el("li", { text: t }))); $("testBox").hidden = !(item.tech && tips.length);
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
  if (item.tech) K.append(el("a", { href: ebayParts(q), target: "_blank", rel: "noopener", text: "Sold broken / for parts" }));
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
  if (!a || a.burst || a.judging || !canCall() || !$("verdictScr").hidden) return;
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
Also: the most common fakes of this item and their tell-tale signs; 0-4 yes/no questions about what a camera cannot capture (weight, feel, sound, smell, magnet), worded so that "yes" is what a genuine one gives; realistic eBay resale in USD if genuine and if replica.
For AMBER (the commonest fakes are plastic, resin, glass, copal and pressed amber): checkpoints for colour and translucency, natural inclusions vs perfectly round bubbles or too-perfect "insects", flow lines, surface crazing and wear, drill holes, uniformity of the strand. Questions should be simple stall tests that don't damage it: Does it feel warm and very light, not cold or heavy? Does it float in a glass of very salty water? After rubbing it fast on cloth, does it pick up bits of paper or hair? Does it glow bluish-white under a UV light (phone UV / keyring UV torch)? For coral, turquoise, jade, pearls and silver use the matching tests (e.g. pearls feel gritty on the teeth, silver is not magnetic and has a hallmark).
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
    a.questions = (data.questions || []).filter((q) => q?.q).slice(0, 4).map((q, i) => ({ id: "q" + i, q: q.q }));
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

/* ================= AMBER SCANNER ================= */
// Plastic, resin, glass and copal can look exactly like amber in a photo, so no single look decides it.
// This runs the tests an amber dealer can do at a stall without water: close-up, light shining through it,
// UV glow, and what your hands, ears and nose tell you. Each result is weighed by how strongly it separates
// real amber from look-alikes (a likelihood ratio, from gemology), and the phone combines them into one
// probability, so you can see exactly what each test contributed instead of trusting one AI guess.
const AMBER_STEPS = [
  { id: "close", label: "Close-up", need: 2, tip: "Hold the bead or strand 8–12 cm from the camera in daylight, torch off. Turn it a little between shots." },
  { id: "light", label: "Light through", need: 2, skip: true, tip: "Hold it up between the camera and a bright light (sky, window, lamp, or a friend's phone torch) so light shines THROUGH it." },
  { id: "uv", label: "UV glow", need: 2, skip: true, tip: "In shade, shine a UV torch (365 nm) on it from about 5 cm, phone torch off, then tap Snap. Real amber glows milky blue-white." },
  { id: "ask", label: "Hands & nose" },
];
// [likelihood ratio (real amber vs look-alike), what it means]
const AMBER_LR = {
  uv: { blue_white: [8, "milky blue-white glow, typical of Baltic amber"], bright_white: [2, "bright chalky glow: amber, but also copal"], green_yellow: [1.5, "greenish-yellow glow: some amber, also some resins"], none_violet: [0.12, "no glow, only the torch's purple: typical of plastic and glass"] },
  inclusions: { natural: [3, "irregular natural inclusions or flow layers"], spangles: [1.6, "sun-spangle flakes (heat-treated amber, sometimes imitated)"], clean: [1, "clear, nothing inside"], round_bubbles: [0.3, "perfectly round bubbles: poured resin or plastic"], swirl_lines: [0.25, "pour swirls or streaks: cast resin or plastic"] },
  glow: { warm_internal_glow: [1.6, "light goes in and it glows from inside"], dull_uniform: [0.6, "dull, evenly coloured all through"] },
  uniformity: { natural_variation: [1.8, "beads vary in size, shape and colour"], identical: [0.3, "beads identical, like they came from one mold"] },
  seams: { seen: [0.05, "mold seam or casting line"], not_seen: [1.1, "no mold seams"] },
  holes: { hand_drilled: [1.6, "drill holes slightly uneven or chipped"], molded_smooth: [0.4, "holes smooth or flared, molded in"] },
  surface: { crazed_or_oxidized: [2.5, "fine crazing or darker aged patina"], fresh_polish: [1, "freshly polished"], plastic_sheen: [0.4, "wet-looking plastic sheen, soft edges"] },
  temp: { warm: [1.3, "feels warm, not cold"], cold: [0.08, "feels cold like glass or stone"] },
  weight: { very_light: [1.4, "very light for its size"], heavy: [0.25, "heavy like glass or stone"] },
  smell: { pine: [4, "faint pine / resin smell after rubbing"], chemical: [0.1, "chemical or burnt-plastic smell"], nothing: [0.8, "no smell after rubbing"] },
  static: { yes: [1.4, "picks up hair or paper after rubbing"], no: [0.5, "no static after rubbing"] },
  sound: { soft: [1.4, "soft, muffled sound when knocked together"], sharp: [0.7, "sharp plastic click"], glassy: [0.15, "high glassy clink"] },
};
const AMBER_NAMES = { uv: "UV glow", inclusions: "Inside, with light through it", glow: "How light passes through", uniformity: "Strand uniformity", seams: "Mold seams", holes: "Drill holes", surface: "Surface", temp: "Feel (warm or cold)", weight: "Weight", smell: "Smell after rubbing", static: "Static", sound: "Sound when knocked" };
const AMBER_Q = [
  { id: "temp", q: "Touch it to your lip or cheek for 3 seconds. It feels…", a: [["warm", "Warm-ish, not cold"], ["cold", "Cold like glass or stone"]] },
  { id: "weight", q: "For its size it feels…", a: [["very_light", "Very light, almost nothing"], ["heavy", "Heavy, like glass or stone"]] },
  { id: "smell", q: "Rub it hard on your sleeve for 20 seconds, then smell it right away:", a: [["pine", "Faint pine / resin / incense"], ["chemical", "Chemical or burnt plastic"], ["nothing", "Nothing"]] },
  { id: "static", q: "Right after rubbing, hold it just above a hair or a tiny bit of paper. Does it lift it?", a: [["yes", "Yes"], ["no", "No"]] },
  { id: "sound", q: "Gently knock two beads together. The sound is…", a: [["soft", "Soft, muffled \"tock\""], ["sharp", "Sharp plastic click"], ["glassy", "High glassy clink"]] },
];
let amb = null;
const isAmberish = (it) => /amber|copal|bead/i.test((it?.name || "") + " " + (it?.short || ""));

function startAmber(hint) {
  amb = { id: Date.now(), hint: hint || {}, name: hint?.name || "", step: 0, frames: [], keys: [], lastCap: 0, answers: {}, skipped: {}, result: null, busy: false };
  if (hint?.crop) amb.frames.push({ step: "close", img: hint.crop, stats: null, t: Date.now() });   // the photo from the table counts as the first close-up
  setTorch(false);
  renderAmber();
}
const ambStep = () => AMBER_STEPS[amb.step];
const ambCount = (id) => amb.frames.filter((f) => f.step === id).length;
function setTorch(on) { const t = stream?.getVideoTracks()[0]; if (t?.getCapabilities?.().torch) t.applyConstraints({ advanced: [{ torch: on }] }).catch(() => {}); }

// colour of the centre of the view: mean R,G,B and the share of blue-white (amber-like UV glow) and violet (reflected UV) pixels
function ambStats(crop) {
  const c = document.createElement("canvas"); c.width = 64; c.height = 48;
  const x = c.getContext("2d", { willReadFrequently: true }); x.drawImage(video, crop[0] + crop[2] * 0.25, crop[1] + crop[3] * 0.25, crop[2] * 0.5, crop[3] * 0.5, 0, 0, 64, 48);
  const d = x.getImageData(0, 0, 64, 48).data; let R = 0, G = 0, B = 0, bw = 0, vi = 0; const n = d.length / 4;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i], g = d[i + 1], b = d[i + 2]; R += r; G += g; B += b;
    if (b > r + 12 && g > r && Math.abs(g - b) < 55 && (r + g + b) / 3 > 70) bw++;
    if (b > g + 25 && r > g + 5) vi++;
  }
  return { r: Math.round(R / n), g: Math.round(G / n), b: Math.round(B / n), blueWhite: Math.round(bw / n * 100), violet: Math.round(vi / n * 100) };
}
function amberCapture(g) {
  const a = amb, st = ambStep(); if (!a || !st.need || a.busy || !video.videoWidth) return;
  const vw = video.videoWidth, vh = video.videoHeight, crop = [vw * 0.15, vh * 0.2, vw * 0.7, vh * 0.6];
  if (g) a.keys.push(g);
  a.lastCap = Date.now();
  a.frames.push({ step: st.id, img: frameJpeg(1280, crop), stats: ambStats(crop), t: Date.now() });
  navigator.vibrate?.(20);
  const r = $("reticle"); r.classList.add("snap"); setTimeout(() => r.classList.remove("snap"), 220);
  if (ambCount(st.id) >= st.need) setTimeout(() => { if (amb === a && ambStep() === st) ambNext(); }, 500);
  renderAmber();
}
function ambNext() {
  const a = amb; a.step = Math.min(a.step + 1, AMBER_STEPS.length - 1); a.keys = []; a.stepAt = Date.now();
  if (ambStep().id === "uv") setTorch(false);
  if (ambStep().id === "ask") openAmberQs();
  renderAmber();
}
function amberTick(g, steady, sh) {
  $("reticle").classList.toggle("steady", steady);
  const a = amb, st = a && ambStep();
  if (!st?.need || a.busy || !$("amberScr").hidden) return;
  if (ambCount(st.id) >= st.need) return;
  if (st.id === "uv") { msg("Shine the UV torch on it, then tap Snap (twice, from two angles)"); return; }   // never auto: a daylight shot would read as "no glow"
  const minSharp = st.id === "uv" ? 1.5 : st.id === "light" ? 3 : 4.5;      // UV and backlit shots are dark: allow softer frames
  if (sh <= minSharp) { msg(st.id === "uv" ? "Darker spot, UV torch closer" : "Too blurry. Hold it a bit further away"); return; }
  if (!steady || Date.now() - a.lastCap < 900) return;
  if (!a.keys.every((k) => mad(g, k) > 8)) { msg("Turn it a little for the next shot"); return; }
  amberCapture(g);
}
// a tap that lands just after the step changed was meant for the previous step: ignore it
$("ambShot").onclick = () => { if (amb && ambStep().need && Date.now() - (amb.stepAt || 0) > 800) amberCapture(grayFull()); };
$("ambSkip").onclick = () => {
  if (!amb) return; const st = ambStep();
  if (!st.need) { openAmberQs(); return; }
  if (st.id === "uv") amb.frames = amb.frames.filter((f) => f.step !== "uv");      // "No UV light": drop any stray shots
  if (!ambCount(st.id)) amb.skipped[st.id] = true;
  ambNext();
};
$("ambGo").onclick = () => { if (amb && ambCount("close")) { if (ambStep().id !== "ask") { amb.step = AMBER_STEPS.length - 1; } openAmberQs(); } };

function renderAmber() {
  const a = amb; if (mode !== "amber" || !a) return;
  $("ambName").textContent = a.name || "Amber test";
  const C = $("ambSteps"); C.textContent = "";
  AMBER_STEPS.forEach((s, i) => {
    const n = s.need ? ambCount(s.id) : Object.keys(a.answers).length, done = s.need ? n >= s.need : n > 0;
    const b = el("button", { cls: "chk" + (done ? " ok" : a.skipped[s.id] ? " warn" : "") + (i === a.step ? " aim" : ""), type: "button" },
      [el("b", { text: done ? "✓" : a.skipped[s.id] ? "–" : String(i + 1) }), s.label + (s.need && !done ? " " + n + "/" + s.need : "")]);
    b.onclick = () => { if (s.id === "ask") { a.step = i; openAmberQs(); } else { a.step = i; a.keys = []; a.stepAt = Date.now(); delete a.skipped[s.id]; if (s.id === "uv") setTorch(false); renderAmber(); } };
    C.append(b);
  });
  const st = ambStep();
  $("ambSkip").textContent = st.id === "uv" ? "No UV light" : st.id === "light" ? "Skip" : st.id === "close" ? "Next" : "Questions";
  $("ambSkip").disabled = st.id === "close" && !ambCount("close");
  $("ambShot").disabled = !st.need || a.busy;
  $("ambGo").disabled = !ambCount("close") || a.busy;
  $("ambGo").textContent = a.busy ? "Analyzing…" : a.result ? "Analyze again" : "Analyze";
  $("countLbl").textContent = a.frames.length + " photo" + (a.frames.length === 1 ? "" : "s");
  if (!a.busy) msg(st.tip || "Answer the quick questions, then Analyze");
}

function openAmberQs() {
  const L = $("aqList"); L.textContent = "";
  for (const q of AMBER_Q) {
    const fs = el("fieldset", { cls: "q" }, [el("legend", { text: q.q })]);
    for (const [v, t] of [...q.a, ["skip", "Didn't try"]]) {
      const inp = el("input", { type: "radio", name: "aq_" + q.id, value: v }); if ((amb.answers[q.id] || "skip") === v) inp.checked = true;
      fs.append(el("label", {}, [inp, el("span", { text: t })]));
    }
    L.append(fs);
  }
  $("aqDlg").showModal();
}
$("aqForm").addEventListener("submit", (e) => {
  const a = amb; if (!a) return;
  for (const q of AMBER_Q) { const c = $("aqForm").querySelector(`input[name="aq_${q.id}"]:checked`); if (c && c.value !== "skip") a.answers[q.id] = c.value; else delete a.answers[q.id]; }
  renderAmber();
  if (e.submitter?.value === "go") setTimeout(analyzeAmber, 0);
});

// naive-Bayes combination, tempered (×0.8 in log space) because the tests aren't fully independent
function amberScore(obs, answers, prior) {
  let lo = Math.log(prior / (1 - prior));
  const rows = [];
  for (const k of Object.keys(AMBER_LR)) {
    const v = answers[k] ?? obs?.[k], e = AMBER_LR[k][v];
    if (e) lo += 0.8 * Math.log(e[0]);
    rows.push({ k, v: v || "", lr: e ? e[0] : 1, text: e ? e[1] : v === "unclear" ? "couldn't tell from the photos" : "not tested" });
  }
  let p = 1 / (1 + Math.exp(-lo));
  const uvDone = !!AMBER_LR.uv[obs?.uv], smellDone = !!AMBER_LR.smell[answers.smell];
  const cap = uvDone || smellDone ? 0.98 : 0.9;                           // without a UV or smell test, never claim more than 90%
  p = Math.min(cap, Math.max(0.01, p));
  return { p, rows, capped: p === cap && cap < 0.98 };
}

async function analyzeAmber() {
  const a = amb; if (!a || a.busy || !ambCount("close")) return;
  a.busy = true; busy(true); renderAmber();
  const stop = ticking("Weighing the evidence"); msg("Checking every photo against real amber and its look-alikes…");
  const pics = [...a.frames.filter((f) => f.step === "close").slice(-3), ...a.frames.filter((f) => f.step === "light").slice(-3), ...a.frames.filter((f) => f.step === "uv").slice(-3)];
  const lab = { close: "close-up in normal light", light: "light shining THROUGH it", uv: "under a UV torch" };
  const stats = pics.map((f, i) => f.stats ? `${i + 1}) R${f.stats.r} G${f.stats.g} B${f.stats.b}, blue-white ${f.stats.blueWhite}%, violet ${f.stats.violet}%` : "").filter(Boolean).join("; ");
  try {
    const { data } = await gem([...pics.map((f) => ({ img: f.img })), { text:
`You are a gemologist specialising in amber, checking a bead, strand or piece at a flea market${a.name ? " (the buyer thinks: " + a.name + ")" : ""}.
Plastic (acrylic, polyester, phenolic/bakelite, celluloid), cast resin, glass, copal and pressed amber are the common look-alikes, and good ones look identical in photos. Judge ONLY what you can actually see; answer "unclear" when you can't. Do not guess towards amber.
The ${pics.length} photos are, in order: ${pics.map((f, i) => `${i + 1}) ${lab[f.step]}`).join(", ")}.${a.skipped.uv || !pics.some((f) => f.step === "uv") ? " No UV photo was taken: uv must be not_tested." : ""}
Camera colour measurements of the centre of the photos: ${stats || "none"}. If the photos labelled UV don't look like they were taken under a UV torch (no violet cast, ordinary daylight colours), answer uv: unclear — never treat a normal-light photo as "no glow". Under a 365 nm UV torch, Baltic amber usually glows milky blue-white (greenish on oxidised surfaces, brightest on fresh chips and drill holes); copal glows bright chalky white; most plastics and glass show only the torch's violet reflection, though some plastics glow too.
Report for the SAME piece across the photos:
uv: blue_white | bright_white | green_yellow | none_violet | not_tested | unclear
inclusions (light-through photos): natural (irregular plant bits, irregular or elongated bubbles, flow layers) | spangles (disc-shaped "sun spangle" flakes) | clean | round_bubbles (perfectly spherical bubbles) | swirl_lines (pour swirls or streaks) | unclear
glow (light-through photos): warm_internal_glow | dull_uniform | unclear
uniformity: natural_variation | identical (beads identical in size, shape and colour) | single_piece | unclear
seams: seen | not_seen | unclear
holes: hand_drilled (slightly off-centre, chipped edges) | molded_smooth (perfectly smooth or flared) | not_visible
surface: crazed_or_oxidized (fine crazing, darker reddish patina) | fresh_polish | plastic_sheen (wet-looking, soft-edged, too even) | unclear
Also: what (amber|pressed_amber|copal|plastic|glass|other|unclear), copal_risk (true if copal is a real possibility), evidence: 3-6 concrete observations with sign amber|fake|neutral, value_if_real and value_if_fake in USD for this piece on eBay, best_next_test: the single most useful extra test that is non-destructive and doable at a stall without water.
JSON: {"what":"","uv":"","inclusions":"","glow":"","uniformity":"","seams":"","holes":"","surface":"","copal_risk":false,"evidence":[{"point":"","sign":"amber|fake|neutral"}],"value_if_real":0,"value_if_fake":0,"best_next_test":""}` }], { kind: "best", think: true });
    if (amb !== a) return;
    if (!data || !data.what) throw new Error("No answer came back. Try Analyze again.");
    const prior = Math.min(0.5, Math.max(0.05, (num(a.hint.chance) ?? 20) / 100));   // most amber-looking beads at markets aren't amber
    // on-device check: "UV" shots that are bright, with no violet and no blue-white at all, weren't really UV-lit
    const uvF = pics.filter((f) => f.step === "uv" && f.stats);
    if (data.uv === "none_violet" && uvF.length && uvF.every((f) => f.stats.violet < 3 && f.stats.blueWhite < 3 && (f.stats.r + f.stats.g + f.stats.b) / 3 > 110)) { data.uv = "unclear"; a.uvDoubt = true; }
    a.result = { obs: data, ...amberScore(data, a.answers, prior), pics };
    stop(); $("scanTag").hidden = true;
    navigator.vibrate?.(a.result.p >= 0.7 ? 40 : [60, 60, 60]);
    fillAmber(); show("amberScr");
  } catch (e) { if (amb === a) handleErr(e); }
  finally { stop(); a.busy = false; busy(false); renderAmber(); }
}

function amberLabel(p) {
  return p >= 0.9 ? ["VERY LIKELY AMBER", "real"] : p >= 0.7 ? ["PROBABLY AMBER", "real"] : p >= 0.4 ? ["CAN'T TELL YET", "unsure"] : p >= 0.15 ? ["PROBABLY NOT AMBER", "fake"] : ["ALMOST CERTAINLY FAKE", "fake"];
}
function fillAmber() {
  const a = amb, R = a.result, o = R.obs, [lab, cls] = amberLabel(R.p);
  $("amBadge").className = "vBadge " + cls; $("amPct").textContent = Math.round(R.p * 100) + "%"; $("amLab").textContent = lab; $("amName").textContent = a.name || "Amber test";
  const what = { amber: "Looks like amber", pressed_amber: "Looks like pressed amber (real amber, lower value)", copal: "Looks like copal (young resin, worth much less)", plastic: "Looks like plastic", glass: "Looks like glass", other: "Looks like something else" }[o.what] || "";
  $("amHead").textContent = (what ? what + ". " : "") + (R.capped ? "Capped at 90% until you do the UV or smell test." : "");
  const W = $("amWarn"); W.textContent = "";
  if (o.copal_risk || o.uv === "bright_white" || o.what === "copal") W.append(el("li", { text: "Could be copal: young tree resin that looks and glows like amber but is worth a fraction. A drop of acetone makes copal sticky (ask before testing)." }));
  if (o.what === "pressed_amber") W.append(el("li", { text: "Pressed amber is real amber chips fused together: genuine, but worth less than solid amber." }));
  $("amWarnBox").hidden = !W.children.length;
  const real = num(o.value_if_real) ?? a.hint.val ?? null, fake = num(o.value_if_fake) ?? 3;
  $("amReal").textContent = money(real); $("amFake").textContent = money(fake);
  const ev = real != null ? R.p * real + (1 - R.p) * fake : null, net = (x) => x - x * 0.136 - 0.4, ask = a.hint.ask;
  $("amAdvice").textContent = ev == null ? "" : "On average it's worth about " + money(ev) + " to you at " + Math.round(R.p * 100) + "%. "
    + (ask != null ? (net(ev) - ask >= 10 ? "At " + money(ask) + " the odds are on your side." : "At " + money(ask) + " it's a gamble: offer under " + money(Math.max(1, net(ev) * 0.5)) + ".") : "Pay under " + money(Math.max(1, net(ev) * 0.5)) + " unless a stronger test pushes it higher.");
  const K = $("amLinks"); K.textContent = ""; const q = a.name && !/maybe/i.test(a.name) ? a.name : "baltic amber beads";
  K.append(el("a", { href: ebay(q, true), target: "_blank", rel: "noopener", cls: "o", text: "Sold on eBay" }));
  // how each test counted
  const L = $("amRows"); L.textContent = "";
  for (const r of R.rows.filter((x) => x.lr !== 1 || x.text !== "not tested").concat(R.rows.filter((x) => x.lr === 1 && x.text === "not tested"))) {
    const s = Math.log(r.lr), w = Math.min(100, Math.abs(s) / Math.log(10) * 100);
    L.append(el("li", { cls: r.lr > 1 ? "g" : r.lr < 1 ? "f" : "n" }, [
      el("b", { text: AMBER_NAMES[r.k] }),
      el("span", { text: r.lr === 1 ? r.text : r.text + (r.lr > 1 ? " · ×" + r.lr + " toward amber" : " · ×" + Math.round(1 / r.lr) + " toward fake") }),
      el("i", { style: `width:${w}%` })]));
  }
  // what would settle it
  const N = $("amNext"); N.textContent = "";
  if (!AMBER_LR.uv[o.uv]) N.append(el("li", { text: "UV torch (365 nm, about $5–10 on a keyring): the strongest test you can do at a stall. Real amber glows milky blue-white; plastic and glass just look purple." }));
  if (!a.answers.smell) N.append(el("li", { text: "Rub it hard on your sleeve for 20 s and smell: pine/resin is a strong sign of amber, a chemical smell means plastic." }));
  if (!ambCount("light")) N.append(el("li", { text: "Hold it up to the sky or a lamp: real amber shows natural, irregular inclusions; perfectly round bubbles or swirls mean resin or plastic." }));
  if (!a.answers.temp) N.append(el("li", { text: "Touch it to your lip: cold means glass or stone." }));
  if (a.uvDoubt) N.prepend(el("li", { text: "Your UV photos looked like normal light, so they weren't counted. Shine the UV torch close, in shade, and snap again." }));
  if (o.best_next_test && !(/uv/i.test(o.best_next_test) && !AMBER_LR.uv[o.uv])) N.append(el("li", { text: o.best_next_test }));
  $("amNextBox").hidden = !N.children.length;
  const E = $("amEv"); E.textContent = "";
  for (const x of o.evidence || []) E.append(el("li", { cls: x.sign === "amber" ? "g" : x.sign === "fake" ? "f" : "", text: (x.sign === "amber" ? "✓ " : x.sign === "fake" ? "✕ " : "• ") + (x.point || "") }));
  const T = $("amThumbs"); T.textContent = ""; R.pics.forEach((f) => T.append(el("img", { src: f.img, alt: f.step + " photo" })));
}
$("amBack").onclick = $("amMore").onclick = () => { show("scanner"); setMode("amber", true); };
$("amDone").onclick = () => { show("scanner"); setMode("table"); };

/* ---- diagnostics: tap the top bar (also shown by itself when a scan is slow or fails) ---- */
let diagAuto = false;
function showDiag(auto) {
  const d = $("diag"); d.hidden = false; diagAuto = !!auto;
  const upd = () => { if (d.hidden) return;
    const v = video.getBoundingClientRect();
    d.textContent = "v" + document.querySelector('meta[name="build"]')?.content
      + " · model " + (diag.model || "none yet") + " · " + (diag.status === "waiting" ? "waiting " + Math.round((Date.now() - diag.t0) / 1000) + "s" : diag.status || "no call yet")
      + (diag.items ? " · " + diag.items : "") + (diag.err ? " · last error: " + diag.err : "")
      + (() => { const c = store.get("cool", {}), now = Date.now(), r = Object.entries(c).filter(([, t]) => t > now).map(([m, t]) => m.replace("gemini-", "") + " " + (t - now > 36e5 ? Math.round((t - now) / 36e5) + "h" : Math.ceil((t - now) / 6e4) + "m"));
        return r.length ? " · resting (free limit): " + r.join(", ") : ""; })()
      + " · camera " + video.videoWidth + "×" + video.videoHeight + " · shown " + Math.round(v.width) + "×" + Math.round(v.height)
      + " · screen " + scr.clientWidth + "×" + scr.clientHeight;
    setTimeout(upd, 1000); };
  upd();
}
document.querySelector(".pillbar").addEventListener("click", () => { if ($("diag").hidden) showDiag(false); else $("diag").hidden = true; });
window.__fs = { tbl };          // for automated tests
window.__appLoaded = true;
