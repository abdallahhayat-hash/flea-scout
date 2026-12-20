# Flea Scout

A free phone web app for flea markets.

- **Table mode:** keep the camera on a stall. Every few seconds the app sends a frame to Google Gemini,
  which returns each item's position and estimated eBay resale price. Tags are pinned on the live video,
  follow small camera moves (on-device motion tracking), and the 1–3 best finds light up "CHECK THIS ONE".
  Tap a tag to inspect that item.
- **Item mode:** hold one item up and turn it. Each new side is captured automatically; Gemini plans
  which sides to show (e.g. case back, dial & logo, clasp) and updates originality and condition scores.
  Resale comes from Gemini with Google Search, and you get BUY / HAGGLE / PASS for the asking price.

- **Real or fake? (Stage 2):** tap any price tag → **Inspect**. Gemini writes an expert checklist for that
  exact item (e.g. dial print, case back, crown logo, clasp stamp, seconds-hand sweep). Turn the item in front of
  the camera: each new sharp angle is captured and matched to the checklist (✓ / ✕ / ?). Tap a checkpoint to aim
  at it; motion checkpoints record a short burst. After a few yes/no questions (weight, feel), the strongest
  available model (Gemini Pro, else Flash with full reasoning) gives **Likely real / Likely fake / Can't tell yet**
  with confidence, evidence, red flags, and value if real vs. if fake. It's an AI judgment from photos, not
  professional authentication.

- **Real eBay prices (optional):** connect your own free [eBay price server](ebay-worker/README.md) and every gold
  tag, tag card, item and verdict shows what it's listed for on eBay right now, by name and by photo.
- **Groq backup (optional):** add a free Groq key in Settings; when Gemini is slow or out of quota, scanning
  continues on Groq.

## Cost: $0
- Hosting: any static HTTPS host, e.g. GitHub Pages (camera access requires HTTPS).
- AI: a free Gemini API key from https://aistudio.google.com (no card). The free tier has per-minute and
  per-day limits; the app pauses and retries when it hits one. On the free tier Google may use requests
  to improve its products.

Scores are an AI's judgment from camera frames, not professional authentication.
