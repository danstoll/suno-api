# Suno's official API and MCP, and what this fork adds on top

Written 2026-11-22.

## How the official MCP works

Suno's MCP server is `https://api.suno.com/mcp`. Each MCP tool is a thin wrapper over a REST endpoint under `https://api.suno.com/v0/`. The tool descriptions name some of them, for example `GET /v0/audio/{id}`, `GET /v0/library`, `GET /v0/account/usage` and `POST /v0/midi/uploads`.

Auth comes from the MCP server's 401 responses:

- A request to `/v0/*` without auth returns `401 {"error":"missing API key"}`. API keys exist, but several tools refuse them ("an API key gets 403"); the features we want need a suno.com sign-in.
- `https://api.suno.com/.well-known/oauth-protected-resource` names the authorization server `https://studio-api-prod.suno.com/api/v2/external/oauth`. Its advertised scopes are `api:v0 credits:spend download library:read library:search library:write offline_access profile:read`.
- That server supports dynamic client registration (`/register/`), authorization code with PKCE S256, public clients (`token_endpoint_auth_method: none`) and refresh tokens. So this fork can sign in as Dan exactly the way the MCP does, with no captcha and no browser cookie.

Signed in and verified 2026-11-22: `/v0/account/usage`, `/v0/audio/{id}` and `/v0/library` answer through the pass-through. Suno also granted the `visuals` scope.

## What this fork now has

| Route | What it does |
|---|---|
| `GET /api/official/auth/start` | Registers the app (first time only) and redirects to Suno's sign-in and consent page. Add `?json=1` to get the URL instead |
| `GET /api/official/auth/callback` | Suno redirects here; stores the tokens in `.suno-profile/official-oauth.json` (gitignored) |
| `GET /api/official/status` | Signed in or not, expiry, scopes. No secrets |
| `ANY /api/official/v0/<path>` | Pass-through to `https://api.suno.com/v0/<path>` as Dan, with auto-refresh. Forwards the query string, the JSON body and `Idempotency-Key` |
| `POST /api/custom_generate` + `inspiration_clip_ids`, `audio_weight`, `max_mode` | **Custom-mode Inspo** on the internal API (see below) |

Code: `src/lib/SunoOfficial.ts` (official client) and `GenerateExtras` in `src/lib/SunoApi.ts` (Inspo).

## Inspo vs cover (why the internal API is still needed)

- **Cover** (`task: "cover"`, `cover_clip_id`; MCP `audio-covers-create`) re-records the source song: same melody and structure in a new style. That is why covered tracks sound like the original.
- **Inspo** (`task: "playlist_condition"`, `playlist_id: "inspiration"`, `playlist_clip_ids: [1-4 ids]`, `metadata.control_sliders.audio_weight`) keeps the new song's own lyrics, style and title and borrows only the sound of the references, as strongly as the audio weight says. The albums built this way used 0.15-0.45.
- The official API has no custom-mode Inspo. Its `reference_audio_ids` on `audio-create` works only in simple mode, where Suno writes the lyrics, style and title itself.

Verified 2026-11-22: a test Create ("Inspo Test 1", clips 53560e96 and 7f04d743, referencing The Quiet Burrow track 02 at 0.25) came back with `task: playlist_condition`, `is_remix: false`, no cover source and `audio_weight: 0.25`.

Check after every Inspo Create: `GET /api/clip/{id}` should show `metadata.task == "playlist_condition"`, the audio weight in `control_sliders`, and no cover source.

## What the official API covers, and the gaps

| Need | Official API / MCP | This fork |
|---|---|---|
| Custom generate (lyrics, style, sliders, duration, max mode, workspace) | yes (`audio-create`) | yes |
| **Custom-mode Inspo** | **no** (simple mode only) | **yes, new** |
| Cover, extend, full song, mashup | yes | partly |
| Replace a section with exact lyrics (infill) | no (edit by description only) | yes (`/api/replace_section`) |
| Title, lyrics, caption | yes (`audio-edit`) | via `/api/raw` |
| **Style summary** shown on the song page (`set_display_tags`) | **no** | via `/api/raw`; needs a route |
| **Song cover image** | **no** | browser only today; needs capture of the image-upload calls |
| Publish / private, remix permission | yes (`audio-settings`) | no |
| Like / unlike | yes | no |
| **Dislike, trash, pin to workspace** | **no** | reaction endpoint known; pin endpoint unknown, needs capture |
| **Crop / fade an ending** | **no** | `scripts/fade-out.mjs` works on WAV; Suno-side crop needs capture |
| Playlists: list, create, add or remove songs | yes | partly |
| **Playlist rename, description, cover** | **no** | browser only; needs capture |
| Workspaces: list, create, move songs | yes | yes |
| Download MP3 or WAV | yes (download credits rules) | WAV via `convert_wav` |
| Stems, MIDI, analysis, lyric alignment, listen | yes | stems and alignment |
| Personas from a clip | voices only via suno.com page | yes (`/api/persona`) |
| Visuals (images, video, music-video sequences) | yes | no |

## Next tools to build (proposed)

1. **Inspo build runner**: read a track sheet and call `custom_generate` with the sheet's Inspo references and audio weight, then verify the clip metadata as above. This replaces the browser form for album builds.
2. **`/api/song/details`**: set caption (official `audio-edit`) and style summary (`set_display_tags`) in one call.
3. **Capture, then add routes for**: song cover image upload, pin to workspace, crop, and playlist rename, description and cover. Capture first (see CAPABILITIES.md); don't guess paths.
4. **A local MCP server ("suno-plus")** in this repo that exposes only the gap tools above, so Claude uses Suno's official MCP for everything it covers and this fork only for what it can't do.
