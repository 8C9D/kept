# web/ - the Kept web client

Wave 7 (spec §7A): sign-in, the receipts table with inline editing and
filters, detail with the image beside the fields, the confirm queue, the
multi-file backlog upload, and the year-end export. Built and gated against
local dev 2026-08-21; production sign-in waits on the Apple Services ID
below.

## Develop

```sh
# server/, with docker compose up -d already running:
npm run dev                     # the API, CORS-granting http://localhost:5173
npm run dev:session-token       # prints a session token for the dev sign-in

# web/:
npm install
npm run dev                     # Vite on 5173 (strictPort - the API's grant names it)
npm test                        # vitest over the client's logic
npm run build                   # tsc + production bundle into dist/
```

The dev build signs in by pasting the token; the production bundle carries
Sign in with Apple and none of the dev affordance (asserted against the
built bundle at the gate, wave-6 style).

## The static pages

Two standalone pages ship beside the app, each copied verbatim from
`public/` into `dist/` by the build and served by Pages as a static asset,
ahead of the single-page fallback:

- `public/privacy/index.html`, at `/privacy/` - the privacy policy the App
  Store record requires. Its contents mirror the published App Store privacy
  label and `ios/Kept/PrivacyInfo.xcprivacy` - if either ever changes, this
  page changes in the same commit. Rewritten 2026-12-01 for the public
  listing, the Anthropic consent and immediate deletion.
- `public/support/index.html`, at `/support/` (2026-12-01) - the App Store
  support URL: how to get help, what to include, export and deletion.

Both name `privacy@keptapp.net`, forwarded to the owner's inbox by Cloudflare
Email Routing on the zone. The app links both from the sign-in screen, the
footer and the Privacy screen, and the policy from the privacy-choices
dialog.

⚠ The web client answers 200 for every path, so a 200 at `/support/` proves
nothing on its own: check that the body is the support page (its `<title>`
is `Kept Receipts — Support`), not the app shell. `npx wrangler pages dev
dist` reproduces Pages' routing locally (`/support/` the page, `/support` a
308 to it, an unknown path the app). Vite's dev server does not: it answers
`/privacy/` and `/support/` with the app, so in dev open
`/privacy/index.html` and `/support/index.html`, and the app's own links to
them land on the app.

## Putting it on keptapp.net (the owner's, in this order)

1. **Apple Services ID** (portal → Identifiers → Services IDs): create
   `com.arthurzhang.kept.web` (the id `SignIn.tsx` carries), enable Sign in
   with Apple grouped with the app id, register domain `keptapp.net` and
   return URL `https://keptapp.net/` , and complete Apple's domain
   verification.
   ✅ *Done 2026-08-21 (browser session in the owner's signed-in portal):
   Services ID `com.arthurzhang.kept.web` registered, Sign in with Apple
   enabled and grouped with `<team-id>.com.arthurzhang.kept`, domain
   `keptapp.net` and return URL `https://keptapp.net/` saved - re-read from
   the portal on a fresh page load after the save. Apple demanded no
   domain-verification file.*
2. **Server secrets:** `APPLE_WEB_CLIENT_ID="com.arthurzhang.kept.web"` and `WEB_ORIGIN="https://keptapp.net"` in `/etc/kept/kept.env` on the VM (`fly secrets set` when this ran) -
   without these the API neither accepts web sign-ins nor answers the
   browser at all (exact-origin CORS, no origin configured means none
   granted).
   ✅ *Done 2026-08-21, with the wave-7 server deployed as machine
   version 4: both secrets set, the boot log names the origin, and a live
   preflight through Cloudflare answers 204 with exactly that origin.*
3. **R2 bucket CORS on `kept`** (dashboard → R2 → kept → Settings → CORS):
   allow origin `https://keptapp.net`, methods `PUT` and `GET`, header
   `Content-Type`. The browser PUTs images to presigned URLs directly, and
   unlike MinIO's permissive default, R2 answers a cross-origin PUT only if
   the bucket says so. Without this rule every web upload fails its
   preflight while iOS keeps working (URLSession sends no Origin).
   ✅ *Done 2026-08-21 via the API (rule id `web-client-keptapp-net`,
   read back and then falsified live: R2 answers the keptapp.net preflight
   204 with the exact grant and gives any other origin nothing).*
4. **Build and deploy:** `npm run build`, then Cloudflare dashboard →
   Workers & Pages → Create → Pages → Direct upload → upload `web/dist`,
   project `keptapp-web`. Add the custom domain `keptapp.net` (and `www` if
   wanted). ⚠ Leave the `api` DNS record alone; only the apex/`www` belong
   to Pages.
   ✅ *Done 2026-08-22 via wrangler + the API: project `keptapp-web`
   deployed, apex CNAME → `keptapp-web.pages.dev` (proxied; the `api`
   records untouched), and verified live - the app and `/privacy` both
   serve from `https://keptapp.net` with the `_headers` CSP, the Apple
   sign-in script loads under it, and the contact address renders through
   Cloudflare's email obfuscation. Redeploys:
   `npx wrangler pages deploy dist --project-name=keptapp-web --branch=main`.*
5. The privacy policy URL for App Store Connect is then
   `https://keptapp.net/privacy`.

Re-uploading `dist/` is the whole deploy story. The API address is baked
into the bundle (`https://api.keptapp.net`, same ruling as the iOS
ServerEnvironment) - moving the API means rebuilding, deliberately.
