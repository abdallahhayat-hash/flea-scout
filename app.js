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
const show = (id) => { for (const s of ["start", "scanner", "details"]) $(s).hidden = s !== id; };
const store = {
  get(k, d) { try { const v = localStorage.getItem("fs2." + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("fs2." + k, JSON.stringify(v)); } catch {} },
};

/* ================= Gemini ================= */
const API = "https://generativelanguage.googleapis.com/v1beta";
const key = () => store.get("key", "");

async function listModels() {
  const cached = store.get("models", null);
  if (cached && Date.now() - cached.t < 864e5 && cached.list.length) return cached.list;
  const r = await fetch(`${API}/models?pageSize=200`, { headers: { "x-goog-api-key": key() } });
  if (!r.ok) throw apiErr(r.status, await r.text());
  const j = await r.json();
  const list = (j.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => m.name.replace(/^models\//, ""))
    .filter((n) => /^gemini-[\d.]+-flash/.test(n) && !/image|tts|audio|live|embed|exp|thinking|robotics|computer/.test(n));
  store.set("models", { t: Date.now(), list });
  return list;
}
const ver = (n) => parseFloat((n.match(/gemini-([\d.]+)/) || [])[1] || 0);
// kind "fast" → newest Flash-Lite (own quota, quicker) for the table loop; "smart" → newest Flash
async function model(kind) {
  const forced = store.get("model", "");
  if (forced) return forced;
  let list = [];
  try { list = await listModels(); } catch (e) { if (e.code === "key") throw e; }
  const rank = (a, b) => ver(b) - ver(a) || (/preview/.test(a) - /preview/.test(b)) || a.length - b.length;
  const lite = list.filter((n) => /lite/.test(n)).sort(rank);
  const full = list.filter((n) => !/lite/.test(n)).sort(rank);
  if (kind === "fast" && lite.length) return lite[0];
  return full[0] || lite[0] || "gemini-2.5-flash";
}
function apiErr(status, body) {
  const e = new Error(status === 429 ? "Free limit reached for now — slowing down." : status === 400 && /API key/i.test(body) || status === 403 ? "API key not accepted. Check Settings." : "Gemini error " + status);
  e.code = status === 429 ? "rate" : (status === 403 || /API key/i.test(body)) ? "key" : "api";
  return e;
}
// parts: [{img:dataUrl}|{text}]. Returns {data, sources}
async function gem(parts, { kind = "smart", search = false } = {}) {
  if (!key()) { const e = new Error("Add your free Gemini key in Settings."); e.code = "key"; throw e; }
  const m = await model(kind);
  const body = {
    contents: [{ role: "user", parts: parts.map((p) => p.img ? { inline_data: { mime_type: "image/jpeg", data: p.img.split(",")[1] } } : { text: p.text }) }],
    generationConfig: search ? { temperature: 0.2 } : { temperature: 0.2, responseMimeType: "application/json" },
  };
  // Thinking makes Flash much slower; keep it minimal for quick answers at the stall.
  const noThink = store.get("think." + m, true);
  if (noThink) body.generationConfig.thinkingConfig = ver(m) >= 3 ? { thinkingLevel: "low" } : { thinkingBudget: 0 };
  if (search) body.tools = [{ google_search: {} }];
  const r = await fetch(`${API}/models/${m}:generateContent`, { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key() }, body: JSON.stringify(body) });
  if (!r.ok) {
    const t = await r.text();
    if (noThink && r.status === 400 && /think/i.test(t)) { store.set("think." + m, false); return gem(parts, { kind, search }); }
    if (search && r.status === 400) return gem(parts, { kind });          // search tool not available → answer without it
    if (r.status === 404) { store.set("models", null); }
    throw apiErr(r.status, t);
  }
  const j = await r.json();
  const c = j.candidates?.[0];
  const text = (c?.content?.parts || []).map((p) => p.text || "").join("");
  const sources = (c?.groundingMetadata?.groundingChunks || []).map((g) => g.web).filter(Boolean);
  return { data: parseJson(text), sources };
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
  $("apiKey").value = key();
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
  if (k !== key()) store.set("models", null);
  store.set("key", k); store.set("model", $("model").value); store.set("every", +$("every").value); store.set("gold", +$("gold").value);
  keyNote();
});
$("openSet").onclick = openSettings;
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
// map a point in video pixels to screen pixels (video is object-fit: cover)
function toScreen(x, y) {
  const W = video.clientWidth, H = video.clientHeight, vw = video.videoWidth, vh = video.videoHeight;
  const s = Math.max(W / vw, H / vh);
  return [(W - vw * s) / 2 + x * s, (H - vh * s) / 2 + y * s];
}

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
function setMode(m) {
  mode = m;
  $("mTable").classList.toggle("on", m === "table"); $("mItem").classList.toggle("on", m === "item");
  $("mTable").setAttribute("aria-selected", m === "table"); $("mItem").setAttribute("aria-selected", m === "item");
  $("modeLbl").textContent = m === "table" ? "· Market scan" : "· Item inspect";
  $("layer").hidden = m !== "table";
  $("still").hidden = m !== "table" || !tbl.still;
  $("reticle").hidden = $("itemCard").hidden = m !== "item";
  $("moreBtn").hidden = m !== "item" || !item?.info;
  $("finds").textContent = ""; $("scanTag").hidden = true; $("deal").hidden = true;
  if (m === "table") { $("countLbl").textContent = tbl.items.length ? tbl.items.length + " items" : ""; msg(tbl.items.length ? "Tap a tag to inspect it" : "Hold the table in view"); }
  else startItem(pendingHint);
  pendingHint = null;
}
$("mTable").onclick = () => { if (tbl.still) { clearStill(); startStream(); } setMode("table"); };
$("mItem").onclick = () => setMode("item");
function msg(t, err) { $("msg").textContent = t; $("msg").style.color = err ? "var(--red)" : ""; }
function busy(on) { document.querySelector(".dot").classList.toggle("busy", on); }

let coolUntil = 0;
function handleErr(e) {
  clearInterval(tickIv); $("scanTag").hidden = true;
  if (e.code === "rate") { coolUntil = Date.now() + 20000; msg("Free limit hit — pausing 20 s", true); }
  else msg(e.message || String(e), true);
}

function tick() {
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
  else itemTick(g, steady, sh);
}

/* ================= TABLE MODE ================= */
const tbl = { items: [], ref: null, vw: 0, vh: 0, inflight: false, last: 0, off: { dx: 0, dy: 0 }, stale: true };
let pendingHint = null;

function tableTick(g, steady) {
  if (tbl.still) return;                       // scanning an uploaded photo: no live rescans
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
  try {
    const { data } = await gem([{ img }, { text:
`You are an expert flea-market reseller looking at a market stall through a phone camera.
Find every distinct object a buyer could purchase that is clearly visible (up to 30), large items included. For each: box_2d as [ymin, xmin, ymax, xmax] normalized 0-1000 drawn TIGHTLY around the whole object, short (1-3 words, brand if visible, e.g. "Tudor watch"), a fuller name guess as name, estimated eBay resale low/high in USD, the asking price if a price sticker or sign for it is readable (else null), and a 0-100 flip score (value vs typical flea-market price, brand/era cues, desirability).
Also give "value": your single best estimate of its eBay resale in USD, and for anything worth $100+ a one-line "why" (brand, model, era cues). Be realistic: most items are worth little, but do not undervalue recognizable brands (e.g. Rolex/Tudor/Omega watches, Apple laptops, designer bags).
JSON: {"category":"","items":[{"box_2d":[0,0,0,0],"short":"","name":"","low":0,"high":0,"value":0,"ask":null,"why":""}]}` }], { kind: "smart" });
    const gold = store.get("gold", 500);
    const items = (data?.items || []).filter((i) => Array.isArray(i.box_2d) && i.box_2d.length === 4);
    // Gold "CHECK THIS" = estimated resale at or above the threshold (default $500)
    for (const i of items) { i.val = num(i.value) ?? (num(i.low) != null && num(i.high) != null ? (num(i.low) + num(i.high)) / 2 : num(i.low)); i.pick = i.val != null && i.val >= gold; }
    if (mode !== "table" || (photo ? tbl.still !== photo : tbl.still)) return;
    Object.assign(tbl, { items, ref, vw, vh, img: tbl.pendingImg, last: Date.now(), off: { dx: 0, dy: 0 }, stale: false });
    $("layer").classList.remove("stale");
    buildTags(); placeTags();
    const picks = items.filter((i) => i.pick).sort((a, b) => b.val - a.val);
    $("countLbl").textContent = items.length + " items" + (picks.length ? " · " + picks.length + " to check" : "");
    const top = picks[0];
    msg(top ? "Check: " + (top.short || top.name) + " ~" + money(top.val) + (top.why ? " — " + top.why : "") : items.length ? "Tap any tag to inspect it" : photo ? "No items found in this photo" : "No items found — move closer");
  } catch (e) { handleErr(e); }
  finally { tbl.inflight = false; busy(false); }
}
function buildTags() {
  const L = $("layer"); L.textContent = "";
  for (const it of tbl.items.slice().sort((a, b) => a.pick - b.pick)) {
    it.ringEl = el("div", { cls: "ring" + (it.pick ? " pick" : "") });
    const price = it.val != null ? money(it.val) : range(num(it.low), num(it.high));
    const label = it.pick ? "CHECK THIS · " + price : price + (it.ask != null ? " (ask $" + num(it.ask) + ")" : "");
    it.tagEl = el("button", { cls: "tagx" + (it.pick ? " pick" : ""), text: label, "aria-label": "Inspect " + (it.name || "item") + ", about " + price, title: it.name || "" });
    it.tagEl.onclick = async () => {
      const crop = await cropBox(tbl.img, it.box_2d).catch(() => null);
      pendingHint = { name: it.name, ask: num(it.ask), low: num(it.low), high: num(it.high), crop };
      if (tbl.still) { $("still").hidden = true; startStream(); }
      setMode("item");
    };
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
    Object.assign(it.ringEl.style, { left: ax + "px", top: ay + "px", width: Math.max(8, bx - ax) + "px", height: Math.max(8, by - ay) + "px" });
    Object.assign(it.tagEl.style, { left: (ax + bx) / 2 + "px", top: ay - 3 + "px" });
  }
}
addEventListener("resize", placeTags);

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
  item = { id: Date.now(), frames: [], keys: [], info: null, steps: [], orig: null, cond: null, finds: [], flags: [], price: null, sources: [], inflight: false, lastCap: 0, hint };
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
    if (hint.name) getPrice(hint.name, "", hint.name);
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
JSON: {"name":"","origin":"country · era","description":"2 sentences","ebay_query":"3-7 words","asking_seen":null,"steps":[{"label":"Case back","checks":"what it verifies"}],"original_pct":null,"condition_pct":null,"findings":[{"part":"Dial","status":"ok|warn|bad","note":"2-4 words"}],"red_flags":[]}` }]);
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
  const p = item.price, sale = p ? (num(p.typical_sold_usd) ?? num(p.low_usd)) : null;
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
  const q = item.info.ebay_query || item.info.name, K = $("pLinks"); K.textContent = "";
  K.append(el("a", { href: ebay(q, true), target: "_blank", rel: "noopener", cls: "o", text: "Sold on eBay" }), el("a", { href: ebay(q, false), target: "_blank", rel: "noopener", text: "Live listings" }));
  const S = $("srcs"); S.textContent = ""; $("srcBox").hidden = !item.sources.length;
  item.sources.slice(0, 8).forEach((s) => { const u = https(s.uri); if (u) S.append(el("a", { cls: "li", href: u, target: "_blank", rel: "noopener" }, [el("span", { text: s.title || u })])); });
  calc();
}
