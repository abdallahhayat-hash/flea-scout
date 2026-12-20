# eBay price server for Flea Scout (free)

Flea Scout shows real eBay prices through this small server. It runs free on Cloudflare Workers
(100,000 requests a day) and keeps your eBay keys secret. The app itself is a public page, so the keys
can't live there. About 20 minutes, once.

What you get: **prices of items listed on eBay right now** (by name, and "look-alikes" by photo).
Sold prices come from a restricted eBay product, so the app still estimates those separately.

## 1. eBay developer keys
1. Go to https://developer.ebay.com → **Join** (free) and sign in. Approval of the account can take up to a day.
2. **Application Keys** → create a keyset in **Production**. Copy the **App ID (Client ID)** and **Cert ID (Client Secret)**.
3. eBay asks production apps to handle "Marketplace Account Deletion" notices. Either:
   - choose **"I do not persist eBay data" (exemption)**: this server stores nothing, or
   - after step 2 below, enter `https://<your-worker>.workers.dev/` as the endpoint and the same
     `VERIFICATION_TOKEN` you set in Cloudflare. This server answers eBay's check automatically.

## 2. Cloudflare Worker
1. Sign up free at https://dash.cloudflare.com → **Workers & Pages** → **Create** → **Create Worker**.
   Name it e.g. `flea-ebay` → **Deploy**.
2. **Edit code** → delete everything → paste all of [`worker.js`](worker.js) → **Deploy**.
3. Worker **Settings → Variables and Secrets** → add:
   | Name | Type | Value |
   |---|---|---|
   | `EBAY_CLIENT_ID` | Secret | your App ID |
   | `EBAY_CLIENT_SECRET` | Secret | your Cert ID |
   | `ALLOW_ORIGIN` | Text | `https://abdallahhayat-hash.github.io` |
   | `VERIFICATION_TOKEN` | Secret | 32–80 random letters/digits you make up |
4. Copy the Worker's address (like `https://flea-ebay.yourname.workers.dev`).

## 3. Connect the app
Flea Scout → **Settings → eBay price server** → paste the address → **Test my key** should show
`✓ eBay server  … watch listings, typical $…` → **Save**.

## Notes
- Search by photo is marked experimental by eBay and may return nothing for some keysets; search by name still works.
- Your keys never reach the phone or the app's code. Only `ALLOW_ORIGIN` (your app) can use the server.
- eBay's daily call limit for the Browse API applies to your keyset (see eBay's API Call Limits page).
