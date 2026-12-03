# Suno Token Bridge

Chrome extension that keeps the homelab suno-api on the Dell (`studio-suno-api`, http://10.0.0.100:3060) supplied with Suno's `browser-token`, and tells you when it has expired.

## Why

Suno verifies every generate request with a `browser-token` header that only a real signed-in browser can mint. suno-api replays it, but Suno expires it after some hours or uses and then answers `422 We couldn't verify your request`. The old fix was pasting `scripts/capture-browser-token.js` into the console each time.

## What it does

- Watches your own suno.com tabs and lifts the token from **every** generation you make, so normal Suno use keeps suno-api fresh. Nothing is printed or stored in the page.
- Posts it to `POST /api/browser_token` from the extension's background worker (no CORS or console needed).
- Polls `GET /api/browser_token` every minute. The toolbar badge shows:
  - **OK** green: token held and working
  - **EXP** red: Suno rejected it. A desktop notification fires once; clicking it opens suno.com/create
  - **—** grey: no token yet
  - **OFF** orange: the Dell suno-api is not reachable
- The popup shows token age, how many API generations have used it, and when it was last refreshed.

## Server side

`GET /api/browser_token` now returns `{held, provider, capturedAt, ageMin, uses, rejected, rejectedAt}` (never the token). SunoApi marks the token rejected when Suno answers 422 "couldn't verify". `scripts/inspo-build.py` checks this before submitting and stops with a clear message instead of failing mid-batch.

## Install

1. Chrome → `chrome://extensions` → turn on **Developer mode** (top right).
2. **Load unpacked** → choose this `tools/suno-token-bridge` folder.
3. Pin it to the toolbar. Reload any open suno.com tab.
4. Make one generation on suno.com. The badge turns **OK**.

Suno can't be refreshed without a real generation, so the extension never generates on its own (that would spend credits silently). It just catches the ones you make.

## Refresh button (v1.1)

**Refresh token** in the popup (also offered as a button on the "token expired" notification) does the one generation for you:

1. Finds an open suno.com/create tab, or opens one.
2. Switches to Advanced if needed, saves your current Styles, title and lyrics.
3. Fills `short solo felt piano sketch, instrumental`, title `token refresh`, lyrics `[Instrumental]`, presses **Create song**.
4. The token rides on that request and goes to suno-api. Your form is put back.

Cost: one generation (two short clips, about 10 credits), only when you press it. The clips land in whichever workspace is selected; dislike or delete them if they clutter. If Suno shows a "verify you are human" check in that tab, tick it and the refresh completes; after 30 s with no token the popup reports why it failed.

Selectors were checked on suno.com/create on 2026-11-23 (`textarea[aria-label="Styles"]`, `input[placeholder="Song Title (Optional)"]`, `[aria-label="Lyrics editor"]`, button `Create song`). If Suno changes its layout the refresh reports "Create form not found" rather than doing anything else.
