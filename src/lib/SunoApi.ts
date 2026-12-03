import axios, { AxiosInstance } from 'axios';
import UserAgent from 'user-agents';
import pino from 'pino';
import yn from 'yn';
import { isPage, sleep, waitForRequests } from '@/lib/utils';
import { record, settle } from '@/lib/activity';
import * as cookie from 'cookie';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleepMs } from 'node:timers/promises';
import { Solver } from '@2captcha/captcha-solver';
import { paramsCoordinates } from '@2captcha/captcha-solver/dist/structs/2captcha';
import { BrowserContext, Page, Locator, chromium, firefox } from 'rebrowser-playwright-core';
import { createCursor, Cursor } from 'ghost-cursor-playwright';
import { promises as fs } from 'fs';
import path from 'node:path';
import { rawPathError } from './rawPath.mjs';
import { closeOnThrow } from './closeOnThrow.mjs';
import { createWriteQueue } from './writeQueue.mjs';
import { buildRemasterPayload } from './remaster.mjs';

// The AbortSignal of the queued write now running. The write queue fires it at
// the run cap; launchBrowser and the axios client read it so the browser and the
// Suno call stop with the write instead of outliving it.
const writeSignal = new AsyncLocalStorage<AbortSignal>();

/** Throw the release reason if the running write was released by the run cap. */
function throwIfWriteAborted() {
  writeSignal.getStore()?.throwIfAborted();
}

// sunoApi instance caching
const globalForSunoApi = global as unknown as { sunoApiCache?: Map<string, SunoApi> };
const cache = globalForSunoApi.sunoApiCache || new Map<string, SunoApi>();
globalForSunoApi.sunoApiCache = cache;

const logger = pino();
/**
 * Suno's internal `mv` model identifier, sent on every /api/generate/v2 call.
 *
 * Upstream pinned this to 'chirp-v3-5' (Suno v3.5, ~2024) and never moved it.
 * Known codenames, oldest → newest:
 *   chirp-v3-0     Suno v3
 *   chirp-v3-5     Suno v3.5
 *   chirp-v4       Suno v4
 *   chirp-auk      Suno v4.5
 *   chirp-bluejay  Suno v4.5+
 *   chirp-crow     Suno v5.0
 *   chirp-fenix    Suno v5.5
 *   chirp-hawk     Suno v6.0 "v6 Pro"   (captured live 2026-09-13, current default)
 *
 * v6 is a FAMILY, not one model. Suno's create-menu screen (2026-09-13) shows
 * three tiers: "v6 Pro" (checked/default), "v6-wild" (labelled for
 * experimental ideas), and "v6-mini" (free, lighter). Only "v6 Pro" has a
 * confirmed `mv` value so far — `chirp-hawk`, from a real capture. The
 * `mv` codenames for v6-wild and v6-mini are UNKNOWN; they must be picked in
 * the UI and captured the same way before this fork can target them.
 *
 * chirp-fenix, chirp-crow, chirp-bluejay and chirp-goose (the earlier,
 * early-access v6 codename) no longer show up in `GET /api/session`'s
 * `models[]` list. That list now shows only legacy fallback models, v4.5 and
 * below. Suno picks the live model a different way and reports it back as
 * `major_model_version` on the clip. So `chirp-fenix` as a per-request `mv`
 * value is UNVERIFIED against the current API. It may still work. It may
 * fail. Test it before you trust it.
 *
 * Override without a rebuild by setting SUNO_MODEL in .env — Suno ships new
 * codenames faster than this fork gets updated, and an unrecognised `mv` is
 * rejected by the API rather than silently downgraded. Per-request `model`
 * still wins over this default.
 */
export const DEFAULT_MODEL = process.env.SUNO_MODEL || 'chirp-hawk';

export interface AudioInfo {
  id: string; // Unique identifier for the audio
  title?: string; // Title of the audio
  image_url?: string; // URL of the image associated with the audio
  lyric?: string; // Lyrics of the audio
  audio_url?: string; // URL of the audio file
  video_url?: string; // URL of the video associated with the audio
  created_at: string; // Date and time when the audio was created
  model_name: string; // Name of the model used for audio generation
  gpt_description_prompt?: string; // Prompt for GPT description
  prompt?: string; // Prompt for audio generation
  status: string; // Status
  type?: string;
  tags?: string; // Genre of music.
  negative_tags?: string; // Negative tags of music.
  duration?: string; // Duration of the audio
  error_message?: string; // Error message if any
}

interface PersonaResponse {
  persona: {
    id: string;
    name: string;
    description: string;
    image_s3_id: string;
    root_clip_id: string;
    clip: any; // You can define a more specific type if needed
    user_display_name: string;
    user_handle: string;
    user_image_url: string;
    persona_clips: Array<{
      clip: any; // You can define a more specific type if needed
    }>;
    is_suno_persona: boolean;
    is_trashed: boolean;
    is_owned: boolean;
    is_public: boolean;
    is_public_approved: boolean;
    is_loved: boolean;
    upvote_count: number;
    clip_count: number;
  };
  total_results: number;
  current_page: number;
  is_following: boolean;
}

/**
 * Extra conditions on a custom-mode generation.
 *
 * Inspo ("Take loose inspiration" in the Advanced form's Audio panel) is how a
 * new song borrows the sound of 1-4 existing clips while keeping its OWN lyrics,
 * style and title. It is NOT a cover: a cover (task "cover", cover_clip_id)
 * re-records the source's melody and structure. Payload shape from the web
 * client, confirmed on Grand Ole Burrow, Sun Breaks & Sourdough and The Devil's
 * Trill (clip metadata shows task "playlist_condition" and the audio weight):
 *   task: "playlist_condition", playlist_id: "inspiration",
 *   playlist_clip_ids: [ids], metadata.control_sliders.audio_weight
 * Suno's official API/MCP has no equivalent in custom mode (its
 * reference_audio_ids only works in simple mode, where Suno rewrites the lyrics
 * and style), which is why this lives here.
 */
export interface GenerateExtras {
  /** 1-4 finished clip ids to take loose inspiration from. */
  inspiration_clip_ids?: string[];
  /** Audio Influence for the inspiration, 0-1. The web client defaults to 0.25. */
  audio_weight?: number;
  /** suno.com Max Mode (metadata.is_max_mode). Costs more credits. */
  max_mode?: boolean;
  /** Target length in seconds. Top-level duration in the web client payload (read from its bundle 2026-11-22). */
  duration?: number;
}

class SunoApi {
  private static BASE_URL: string = 'https://studio-api.prod.suno.com';
  private static CLERK_BASE_URL: string = 'https://auth.suno.com';
  private static CLERK_VERSION = '5.117.0';

  private readonly client: AxiosInstance;
  // Calls that create or change clips run one at a time, in order. Reads skip it.
  private readonly writes = createWriteQueue();
  private sid?: string;
  private currentToken?: string;
  private deviceId?: string;
  private userAgent?: string;
  private cookies: Record<string, string | undefined>;
  private solver = new Solver(process.env.TWOCAPTCHA_KEY + '');
  private ghostCursorEnabled = yn(process.env.BROWSER_GHOST_CURSOR, { default: false });
  private cursor?: Cursor;

  /**
   * Seconds to wait for Suno's captcha requirement to relax before escalating
   * to a solver or a human. Suno raises the challenge when a client generates
   * too fast, and drops it again on its own — so waiting is usually the whole
   * fix. Set CAPTCHA_WAIT_MAX_S=0 to disable and escalate immediately.
   */
  private static CAPTCHA_WAIT_MAX_S = Number(process.env.CAPTCHA_WAIT_MAX_S ?? 600);
  /**
   * Hard cap on the automatic flow, kept SEPARATE from the idle wait above.
   *
   * These were one variable, and the overload was a trap: the auto flow read
   * `Math.max(60, CAPTCHA_WAIT_MAX_S)`, so setting `CAPTCHA_WAIT_MAX_S=0` to
   * mean "don't sit and wait, escalate now" silently also meant "give the auto
   * flow 60 seconds" — barely enough to load the Suno UI, never mind reach a
   * solver. It then failed, fell through to manual, and asked a human. Two
   * knobs, because they answer two different questions.
   */
  private static CAPTCHA_FLOW_MAX_S = Number(process.env.CAPTCHA_FLOW_MAX_S ?? 600);
  /**
   * Hard cap on the manual flow. It waits on a person, so this is generous —
   * but it is not absent. With no cap at all a browser that closed without its
   * context emitting `close` left the promise pending forever, which is how
   * four requests ended up in-flight for seven hours reporting nothing.
   */
  private static CAPTCHA_MANUAL_MAX_S = Number(process.env.CAPTCHA_MANUAL_MAX_S ?? 900);
  /** hCaptcha tokens are short-lived; keep well inside their validity. */
  private static TOKEN_REUSE_MS = 100_000;
  private capturedToken?: { token: string; at: number };
  /**
   * Suno's current verification credential, lifted from the `browser-token`
   * header of a real web-client generate request. The body's `token` field
   * still exists but arrives empty — the header is the live mechanism, and
   * `token_provider` names whatever minted it.
   */
  private browserToken?: string;
  private tokenProvider?: string;
  /** When the held browser-token arrived, how many generates have used it, and
   *  when Suno last refused it ("We couldn't verify your request"). Lets the
   *  token-bridge extension and scripts tell a stale token from a fresh one. */
  private browserTokenAt?: number;
  private browserTokenUses = 0;
  private browserTokenRejectedAt?: number;

  constructor(cookies: string) {
    this.userAgent = new UserAgent(/Macintosh/).random().toString(); // Usually Mac systems get less amount of CAPTCHAs
    this.cookies = cookie.parse(cookies);
    this.deviceId = this.cookies.ajs_anonymous_id || randomUUID();
    /**
     * Identify as the WEB client, not the Android app.
     *
     * Upstream sent `x-suno-client: Android …` + `X-Requested-With:
     * com.suno.android`, and Suno answers that identity with
     * `captcha_version: 1`. Probed 2026-08-04 with one cookie and one bearer
     * against both hosts: the android headers return v1, web-like headers
     * return v2, and the endpoint makes no difference — the CLIENT picks the
     * scheme.
     *
     * That split was incoherent here. The captcha flows solve a challenge in a
     * real Chromium, which Suno has on v2, and then replay what they harvest
     * through THIS client, which Suno had on v1 — a credential minted under one
     * scheme presented under the other. Both sides now sit on v2.
     *
     * The Mac user-agent stays: it is a desktop browser UA, which is what a web
     * client should look like, and upstream's note that Mac draws fewer
     * challenges costs nothing to keep.
     */
    this.client = axios.create({
      withCredentials: true,
      headers: {
        'Affiliate-Id': 'undefined',
        'Device-Id': `"${this.deviceId}"`,
        'Origin': 'https://suno.com',
        'Referer': 'https://suno.com/',
        'sec-ch-ua': '"Chromium";v="130", "Not?A_Brand";v="99"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"macOS"',
        'User-Agent': this.userAgent
      }
    });
    this.client.interceptors.request.use(config => {
      const sig = writeSignal.getStore();
      if (sig && !config.signal) config.signal = sig;
      if (this.currentToken && !config.headers.Authorization)
        config.headers.Authorization = `Bearer ${this.currentToken}`;
      // Verification now rides in a header, not the body. Without it Suno
      // answers "We couldn't verify your request" even with a valid session.
      if (this.browserToken && !config.headers['browser-token']) {
        config.headers['browser-token'] = this.browserToken;
        if (/\/api\/generate\//.test(String(config.url ?? ''))) this.browserTokenUses++;
      }
      const cookiesArray = Object.entries(this.cookies).map(([key, value]) => 
        cookie.serialize(key, value as string)
      );
      config.headers.Cookie = cookiesArray.join('; ');
      return config;
    });
    this.client.interceptors.response.use(resp => {
      const setCookieHeader = resp.headers['set-cookie'];
      if (Array.isArray(setCookieHeader)) {
        const newCookies = cookie.parse(setCookieHeader.join('; '));
        for (const [key, value] of Object.entries(newCookies)) {
          this.cookies[key] = value;
        }
      }
      this.noteVerifyFailure(resp?.status, resp?.data);
      return resp;
    }, err => {
      this.noteVerifyFailure(err?.response?.status, err?.response?.data);
      return Promise.reject(err);
    })
  }

  /** Suno answers an expired or missing browser-token with 422 + "couldn't verify". */
  private noteVerifyFailure(status?: number, data?: unknown): void {
    if (status !== 422) return;
    let text = '';
    try { text = typeof data === 'string' ? data : JSON.stringify(data ?? ''); } catch { /* ignore */ }
    if (/verify/i.test(text)) {
      this.browserTokenRejectedAt = Date.now();
      logger.warn('Suno rejected the held browser-token (couldn\'t verify). A fresh one is needed.');
    }
  }

  public async init(): Promise<SunoApi> {
    //await this.getClerkLatestVersion();
    const captchaMode = (process.env.MANUAL_CAPTCHA || '').toLowerCase().trim();
    if (captchaMode === 'true' || captchaMode === '1' || captchaMode === 'yes') {
      logger.info('CAPTCHA mode: MANUAL — every captcha will open a visible browser for human solving');
    } else if (captchaMode === 'fallback') {
      logger.info('CAPTCHA mode: FALLBACK — automatic first, manual on error');
    }
    await this.getAuthToken();
    await this.keepAlive();
    return this;
  }

  /**
   * Get the clerk package latest version id.
   * This method is commented because we are now using a hard-coded Clerk version, hence this method is not needed.
   
  private async getClerkLatestVersion() {
    // URL to get clerk version ID
    const getClerkVersionUrl = `${SunoApi.JSDELIVR_BASE_URL}/v1/package/npm/@clerk/clerk-js`;
    // Get clerk version ID
    const versionListResponse = await this.client.get(getClerkVersionUrl);
    if (!versionListResponse?.data?.['tags']['latest']) {
      throw new Error(
        'Failed to get clerk version info, Please try again later'
      );
    }
    // Save clerk version ID for auth
    SunoApi.clerkVersion = versionListResponse?.data?.['tags']['latest'];
  }
  */

  /**
   * Get the session ID and save it for later use.
   */
  private async getAuthToken() {
    logger.info('Getting the session ID');
    // URL to get session ID
    const getSessionUrl = `${SunoApi.CLERK_BASE_URL}/v1/client?__clerk_api_version=2025-11-10&_clerk_js_version=${SunoApi.CLERK_VERSION}`;
    // Get session ID
    const sessionResponse = await this.client.get(getSessionUrl, {
      headers: { Authorization: this.cookies.__client }
    });
    if (!sessionResponse?.data?.response?.last_active_session_id) {
      throw new Error(
        'Failed to get session id, you may need to update the SUNO_COOKIE'
      );
    }
    // Save session ID for later use
    this.sid = sessionResponse.data.response.last_active_session_id;
  }

  /**
   * Keep the session alive.
   * @param isWait Indicates if the method should wait for the session to be fully renewed before returning.
   */
  public async keepAlive(isWait?: boolean): Promise<void> {
    if (!this.sid) {
      throw new Error('Session ID is not set. Cannot renew token.');
    }
    // URL to renew session token
    const renewUrl = `${SunoApi.CLERK_BASE_URL}/v1/client/sessions/${this.sid}/tokens?__clerk_api_version=2025-11-10&_clerk_js_version=${SunoApi.CLERK_VERSION}`;
    // Renew session token
    logger.info('KeepAlive...\n');
    const renewResponse = await this.client.post(renewUrl, {}, {
      headers: { Authorization: this.cookies.__client }
    });
    if (isWait) {
      await sleep(1, 2);
    }
    const newToken = renewResponse.data.jwt;
    // Update Authorization field in request header with the new JWT token
    this.currentToken = newToken;
  }

  /**
   * Get the session token (not to be confused with session ID) and save it for later use.
   */
  private async getSessionToken() {
    const tokenResponse = await this.client.post(
      `${SunoApi.BASE_URL}/api/user/create_session_id/`,
      {
        session_properties: JSON.stringify({ deviceId: this.deviceId }),
        session_type: 1
      }
    );
    return tokenResponse.data.session_id;
  }

  private async captchaRequired(): Promise<boolean> {
    const resp = await this.client.post(`${SunoApi.BASE_URL}/api/c/check`, {
      ctype: 'generation'
    });
    logger.info(resp.data);
    return resp.data.required;
  }

  /**
   * Return the first of `selectors` that actually becomes visible.
   *
   * The captcha flow has to drive Suno's web UI, and Suno redesigns it without
   * notice — betting the whole flow on one hardcoded class name is how this
   * fork ended up broken for five months. Trying candidates in order means a
   * redesign costs one new entry in a list rather than a dead feature.
   *
   * @param label used in the error, so a failure says WHICH element was missing
   */
  private async firstVisible(page: Page, selectors: string[], label: string, timeoutMs = 20000): Promise<Locator> {
    const deadline = Date.now() + timeoutMs;
    let lastErr = '';
    while (Date.now() < deadline) {
      for (const sel of selectors) {
        try {
          const loc = page.locator(sel).first();
          if (await loc.isVisible({ timeout: 500 })) {
            logger.info(`matched ${label} via "${sel}"`);
            return loc;
          }
        } catch (e: any) { lastErr = e?.message ?? String(e); }
      }
      await sleep(0.5);
    }
    throw new Error(
      `Could not find the ${label} — tried: ${selectors.join(', ')}. ` +
      `Suno has probably changed its UI again; add the new selector to this list. ${lastErr}`
    );
  }

  /**
   * Clicks on a locator or XY vector. This method is made because of the difference between ghost-cursor-playwright and Playwright methods
   */
  private async click(target: Locator|Page, position?: { x: number, y: number }): Promise<void> {
    if (this.ghostCursorEnabled) {
      let pos: any = isPage(target) ? { x: 0, y: 0 } : await target.boundingBox();
      if (position) 
        pos = {
          ...pos,
          x: pos.x + position.x,
          y: pos.y + position.y,
          width: null,
          height: null,
        };
      return this.cursor?.actions.click({
        target: pos
      });
    } else {
      if (isPage(target))
        return target.mouse.click(position?.x ?? 0, position?.y ?? 0);
      else
        return target.click({ force: true, position });
    }
  }

  /**
   * Get the BrowserType from the `BROWSER` environment variable.
   * @returns {BrowserType} chromium, firefox or webkit. Default is chromium
   */
  private getBrowserType() {
    const browser = process.env.BROWSER?.toLowerCase();
    switch (browser) {
      case 'firefox':
        return firefox;
      /*case 'webkit': ** doesn't work with rebrowser-patches
      case 'safari':
        return webkit;*/
      default:
        return chromium;
    }
  }

  /**
   * Launches a browser with the necessary cookies
   * @returns {BrowserContext}
   */
  private async launchBrowser(): Promise<BrowserContext> {
    const args = [
      '--disable-blink-features=AutomationControlled',
      '--disable-web-security',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-features=site-per-process',
      '--disable-features=IsolateOrigins',
      '--disable-extensions',
      '--disable-infobars'
    ];
    // Check for GPU acceleration, as it is recommended to turn it off for Docker
    if (yn(process.env.BROWSER_DISABLE_GPU, { default: false }))
      args.push('--enable-unsafe-swiftshader',
        '--disable-gpu',
        '--disable-setuid-sandbox');
    const browser = await this.getBrowserType().launch({
      args,
      headless: yn(process.env.BROWSER_HEADLESS, { default: true })
    });
    const sig = writeSignal.getStore();
    const closeBrowser = () => { try { browser.close().catch(() => {}); } catch { /* already gone */ } };
    if (sig) {
      if (sig.aborted) { closeBrowser(); throw new Error('Write aborted before the browser started'); }
      sig.addEventListener('abort', closeBrowser, { once: true });
      browser.on('disconnected', () => sig.removeEventListener('abort', closeBrowser));
    }
    return closeOnThrow(() => browser.close(), async () => {
      const context = await browser.newContext({ userAgent: this.userAgent, locale: process.env.BROWSER_LOCALE, viewport: null });
      const cookies = [];
      const lax: 'Lax' | 'Strict' | 'None' = 'Lax';
      cookies.push({
        name: '__session',
        value: this.currentToken+'',
        domain: '.suno.com',
        path: '/',
        sameSite: lax
      });
      for (const key in this.cookies) {
        cookies.push({
          name: key,
          value: this.cookies[key]+'',
          domain: '.suno.com',
          path: '/',
          sameSite: lax
        })
      }
      await context.addCookies(cookies);
      return context;
    });
  }

  /**
   * Manual CAPTCHA mode: opens a visible browser, lets the human user fill the Suno
   * web UI and click Create themselves. We just hijack the /api/generate/v2 request
   * to steal the hCaptcha token from it. Works with any Suno UI version (no DOM
   * selectors needed). Triggered by env var MANUAL_CAPTCHA=true.
   */
  public async getCaptchaManual(): Promise<string|null> {
    if (!await this.captchaRequired())
      return null;

    logger.info('CAPTCHA required. Opening VISIBLE browser for manual solve...');
    // Force the browser to be visible even if BROWSER_HEADLESS=true is set.
    const prevHeadless = process.env.BROWSER_HEADLESS;
    process.env.BROWSER_HEADLESS = 'false';
    let browser: BrowserContext;
    try {
      browser = await this.launchBrowser();
    } finally {
      // Restore even when the launch throws (an aborted write), or every later
      // browser opens visible.
      process.env.BROWSER_HEADLESS = prevHeadless;
    }

    // A throw here would leave the visible browser running: nothing else owns it yet.
    const page = await closeOnThrow(() => browser.browser()?.close(), async () => {
      const p = await browser.newPage();
      await p.goto('https://suno.com/create', { waitUntil: 'domcontentloaded', timeout: 0 });
      try { await p.bringToFront(); } catch {} // force window to front on macOS
      return p;
    });

    logger.info('=================================================================');
    logger.info('ACTION REQUIRED IN THE BROWSER:');
    logger.info('  1. Fill the Suno UI (anything: description, lyrics, style, ...)');
    logger.info('  2. Click the "Create" button');
    logger.info('  3. Solve any hCaptcha that appears');
    logger.info('The browser will close automatically once the token is captured.');
    logger.info('=================================================================');

    return new Promise<string | null>((resolve, reject) => {
      let captured = false;
      const settled = { done: false };
      const sig = writeSignal.getStore();
      const onAbort = () => finish(reject, sig!.reason);
      const finish = (fn: Function, v?: any) => {
        if (settled.done) return;
        settled.done = true;
        clearInterval(poll);
        clearTimeout(cap);
        sig?.removeEventListener('abort', onAbort);
        try { browser.browser()?.close(); } catch { /* already gone */ }
        fn(v);
      };

      // Regex, not a glob: the real URL ends at "/api/generate/v2-web/" with
      // nothing after the trailing slash, so a glob ending in "/**" never
      // matches it. This also covers both /v2/ and /v2-web/.
      page.route(/\/api\/generate\/v2/, async (route: any) => {
        if (captured) {
          try { await route.continue(); } catch {}
          return;
        }
        try {
          const request = route.request();
          const auth = request.headers().authorization;
          if (auth) this.currentToken = auth.split('Bearer ').pop();
          const body = request.postDataJSON();
          /**
           * The token has not always lived in `body.token`.
           *
           * A real run intercepted a perfectly good generate request whose body
           * simply had no `token` key, and the old code rejected outright —
           * blaming the captcha, the solver and the session in turn, when the
           * actual problem was reading one hardcoded field name.
           *
           * Look through the plausible carriers, and if none of them holds
           * anything, log the shape we DID get so the next change is a
           * five-minute fix instead of another archaeology session.
           */
          const headers = request.headers();
          /**
           * `browser-token` first: that is where Suno actually carries it now.
           *
           * A live payload still has a `token` key in the body, but it is
           * empty — a vestige of the old scheme. Verification moved to the
           * header, paired with a `token_provider` field. Reading the body key
           * therefore finds something that looks right and is worthless, which
           * is worse than finding nothing.
           */
          const candidates: Record<string, any> = {
            'header.browser-token': headers['browser-token'],
            'body.token': body?.token,
            'body.captcha_token': body?.captcha_token,
            'body.hcaptcha_token': body?.hcaptcha_token,
            'body.h_captcha_token': body?.h_captcha_token,
            'body.captcha': typeof body?.captcha === 'string' ? body.captcha : undefined,
            'header.x-captcha-token': headers['x-captcha-token'],
            'header.x-hcaptcha-token': headers['x-hcaptcha-token'],
            'header.captcha-token': headers['captcha-token']
          };
          // Suno pairs the token with the provider that minted it; sending one
          // without the other is rejected the same as sending neither.
          if (headers['browser-token']) {
            this.browserToken = headers['browser-token'];
            this.tokenProvider = body?.token_provider;
            this.browserTokenAt = Date.now();
            this.browserTokenUses = 0;
            this.browserTokenRejectedAt = undefined;
            logger.info(`browser-token captured (provider=${this.tokenProvider ?? 'none'})`);
          }
          const hit = Object.entries(candidates).find(([, v]) => typeof v === 'string' && v.length > 0);
          const token = hit?.[1];
          if (hit) {
            logger.info(`hCaptcha token captured from ${hit[0]} (length=${token.length}). Closing browser.`);
          } else {
            logger.warn(
              'Intercepted a generate request with no recognisable captcha token.\n' +
              `  body keys   : ${body ? Object.keys(body).join(', ') : '(no JSON body)'}\n` +
              `  header keys : ${Object.keys(headers).filter((h) => /captcha|token|auth/i.test(h)).join(', ') || '(none matching)'}`
            );
          }
          /**
           * LET IT THROUGH. This used to `route.abort()`, and that abort was
           * the whole reason solving by hand appeared to do nothing.
           *
           * The thing that actually clears Suno's wall is a REAL web-UI
           * generation completing — the automatic flow says so in as many
           * words further down. Aborting killed the one request that would
           * have done it, so the human solved a challenge, watched the browser
           * vanish, and got asked again on the very next call. A solve that
           * changes nothing is a loop, and this was its source.
           *
           * Continuing costs a few credits for a throwaway song. That is the
           * price of clearing the wall, and it is cheaper than another round.
           */
          try { await route.continue(); } catch { /* page may be closing */ }

          /**
           * No token is not fatal, but it is also not a reason to stop
           * watching. Suno fires a generate BEFORE the challenge as well as
           * after it, and treating the first one as the answer meant closing
           * the browser on a request that never had a token in it. Only a real
           * credential ends this; anything else leaves the listener armed for
           * the post-solve request.
           */
          if (!token && !this.browserToken) {
            logger.info('No verification on this request — leaving the browser open for the post-solve one.');
            return;
          }
          captured = true;
          logger.info('Verification captured. Letting the generation finish, then closing.');
          // Give the continued request a moment to reach Suno, so the wall
          // clears too rather than only the token being harvested.
          await sleep(3);
          finish(resolve, token ?? null);
        } catch (err: any) {
          finish(reject, err);
        }
      });

      /**
       * Exit 2 — the wall came down because the human's generation landed.
       * That is a success even with no token in hand, and without this the
       * flow would keep a browser open waiting for a challenge that the fix
       * already made unnecessary.
       */
      const poll = setInterval(async () => {
        if (settled.done) return;
        try {
          if (!await this.captchaRequired()) {
            logger.info('CAPTCHA no longer required — the manual generation cleared it.');
            finish(resolve, null);
          }
        } catch { /* transient; keep waiting */ }
      }, 10_000);

      // Exit 3 — a person may be slow, but they are not infinite. Without a
      // cap, a browser that died without its context emitting `close` left
      // this pending forever and wedged the request behind it.
      const cap = setTimeout(() => {
        finish(reject, new Error(
          `Manual CAPTCHA timed out after ${SunoApi.CAPTCHA_MANUAL_MAX_S}s with no verification captured. ` +
          `Clear it directly by generating one song at suno.com in your normal browser, ` +
          `or raise CAPTCHA_MANUAL_MAX_S.`));
      }, SunoApi.CAPTCHA_MANUAL_MAX_S * 1000);

      // Detect the human closing the window as a cancel. Listen on the browser
      // too: killing the process does not always emit `close` on the context,
      // which is precisely how this hung instead of failing.
      browser.on('close', () => {
        if (!captured) finish(reject, new Error('Browser closed by user before captcha solved'));
      });
      browser.browser()?.on('disconnected', () => {
        if (!captured) finish(reject, new Error('Browser disconnected before captcha solved'));
      });

      // Exit 4 — the run cap released this write. Settle with its reason. This
      // runs in the abort dispatch itself, before the browser's async 'close'
      // event, so the cause is not reported as a user cancel. Armed last so
      // finish() sees poll and cap initialised.
      if (sig?.aborted) onAbort();
      else sig?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Capture a browser-token on its own, decoupled from any render.
   *
   * Welding the capture to a generation meant the browser opened mid-render
   * and a human had to be watching at that exact moment; miss it and a 25
   * minute client timeout burned for nothing. Three runs died that way.
   *
   * Called on its own, the browser can sit open until it is convenient. Once a
   * token lands it is held on this instance and getCaptcha short-circuits, so
   * one capture covers every later call.
   */
  public async captureBrowserToken(): Promise<{ captured: boolean; provider?: string }> {
    if (this.browserToken) return { captured: true, provider: this.tokenProvider };
    try {
      await this.getCaptchaManual();
    } catch (e: any) {
      logger.warn(`Token capture ended without a token: ${e?.message ?? e}`);
    }
    return { captured: !!this.browserToken, provider: this.tokenProvider };
  }

  /** Whether a verification token is currently held. */
  /**
   * Accept a verification token captured from the user's OWN browser.
   *
   * The automation's browser is the wrong place to get one. It runs a separate
   * session that Suno challenges harder — a real hCaptcha appears, solving it
   * does not land a token, and it simply reappears. Meanwhile the user's normal
   * signed-in tab generates songs without being challenged at all.
   *
   * So take it from there instead. A console snippet lifts the `browser-token`
   * header off a real generate request and posts it straight here, which means
   * the credential goes browser -> localhost and never through a transcript.
   */
  public setBrowserToken(token: string, provider?: string): void {
    this.browserToken = token;
    if (provider) this.tokenProvider = provider;
    this.browserTokenAt = Date.now();
    this.browserTokenUses = 0;
    this.browserTokenRejectedAt = undefined;
    logger.info(`browser-token accepted from client (${token.length} chars, provider=${provider ?? 'none'})`);
  }

  public hasBrowserToken(): boolean {
    return !!this.browserToken;
  }

  /** Token health for the bridge extension. Never includes the token itself. */
  public browserTokenStatus() {
    const now = Date.now();
    const rejected = !!this.browserTokenRejectedAt &&
      (!this.browserTokenAt || this.browserTokenRejectedAt >= this.browserTokenAt);
    return {
      held: !!this.browserToken,
      provider: this.tokenProvider ?? null,
      capturedAt: this.browserTokenAt ?? null,
      ageMin: this.browserTokenAt ? Math.round((now - this.browserTokenAt) / 60000) : null,
      uses: this.browserTokenUses,
      rejected,
      rejectedAt: this.browserTokenRejectedAt ?? null,
    };
  }

  /**
   * Public CAPTCHA dispatcher. Routes to the automatic flow, the manual flow, or
   * the fallback flow (try auto, on error use manual) based on MANUAL_CAPTCHA.
   *
   *   MANUAL_CAPTCHA unset / false → automatic only (original gcui-art behavior)
   *   MANUAL_CAPTCHA=true          → manual only (skip auto entirely)
   *   MANUAL_CAPTCHA=fallback      → try auto, fall back to manual on any error
   */
  public async getCaptcha(): Promise<string|null> {
    /**
     * A held browser-token satisfies verification on its own.
     *
     * It rides on every request via the interceptor and does not expire the
     * way the old hCaptcha token did, so once one is captured there is nothing
     * left to solve. Without this check each call re-ran the whole ladder and
     * re-opened a browser at a human, which made a captured token worth almost
     * nothing.
     */
    if (this.browserToken) {
      record('captcha', 'browser-token held', 'ok');
      return null;
    }
    if (!await this.captchaRequired()) {
      record('captcha', 'not required', 'ok');
      return null;
    }
    const evId = record('captcha', 'challenge raised by Suno', 'pending');
    try {
      const tok = await this.resolveCaptcha(evId);
      settle(evId, 'ok', tok ? 'token obtained' : 'cleared without a token');
      return tok;
    } catch (e: any) {
      settle(evId, 'error', e?.message ?? String(e));
      throw e;
    }
  }

  /** The actual escalation ladder, split out so getCaptcha can report on it. */
  private async resolveCaptcha(evId: number): Promise<string|null> {

    // A token we already captured beats asking for another one. hCaptcha
    // tokens are short-lived, but a generate and its follow-up extend land
    // well inside the window, which turns 2-3 interruptions per track into 1.
    if (this.capturedToken && Date.now() - this.capturedToken.at < SunoApi.TOKEN_REUSE_MS) {
      logger.info('Reusing the CAPTCHA token captured moments ago');
      return this.capturedToken.token;
    }

    // Suno demands a captcha when a client has been impatient, and stops once
    // the rate limit relaxes. Waiting costs nothing; solving costs money and
    // prompting costs a human. So wait first, and only escalate if it sticks.
    const budgetS = SunoApi.CAPTCHA_WAIT_MAX_S;
    if (budgetS > 0) {
      logger.info(`CAPTCHA required — waiting up to ${budgetS}s for the rate limit to relax before escalating`);
      if (await this.waitForCaptchaClear(budgetS)) {
        logger.info('CAPTCHA no longer required — continuing without solving one');
        return null;
      }
      logger.warn(`CAPTCHA still required after ${budgetS}s`);
    }

    const mode = (process.env.MANUAL_CAPTCHA || '').toLowerCase().trim();
    const hasSolverKey = Boolean((process.env.TWOCAPTCHA_KEY ?? '').trim());

    if (mode === 'true' || mode === '1' || mode === 'yes') {
      return this.rememberToken(await this.getCaptchaManual());
    }

    // Without a 2captcha key the automatic flow CANNOT succeed — it drives the
    // page and then hands the challenge to a solver that isn't configured.
    // Attempting it anyway burns ~30s per prompt launching a browser and
    // waiting on a selector Suno removed in v5.5. Skip straight to the human.
    if (!hasSolverKey) {
      if (mode === 'fallback') {
        logger.info('No TWOCAPTCHA_KEY set — skipping the automatic attempt, which cannot succeed without it');
        return this.rememberToken(await this.getCaptchaManual());
      }
      throw new Error(
        'CAPTCHA required but TWOCAPTCHA_KEY is not set. Set MANUAL_CAPTCHA=fallback to solve it by hand, ' +
        'or raise CAPTCHA_WAIT_MAX_S to wait longer for the rate limit to clear.'
      );
    }

    if (mode === 'fallback') {
      try {
        return this.rememberToken(await this.getCaptchaAuto());
      } catch (e: any) {
        throwIfWriteAborted(); // released by the run cap: do not open a second browser
        logger.warn({ err: e?.message ?? String(e) },
          'Automatic CAPTCHA failed — falling back to MANUAL mode');
        return this.rememberToken(await this.getCaptchaManual());
      }
    }
    return this.rememberToken(await this.getCaptchaAuto());
  }

  /**
   * Poll /api/c/check until Suno stops demanding a captcha, or the budget runs
   * out. Backs off gradually so a long wait isn't also a busy one.
   *
   * @returns true if the requirement cleared, false if it outlasted the budget.
   */
  private async waitForCaptchaClear(maxSeconds: number): Promise<boolean> {
    const deadline = Date.now() + maxSeconds * 1000;
    let delayMs = 15_000;
    while (Date.now() < deadline) {
      // Milliseconds here (sleepMs), unlike sleep(), which takes SECONDS.
      // Abortable: a released write wakes now, not after up to 60s of backoff.
      await sleepMs(Math.min(delayMs, Math.max(0, deadline - Date.now())),
        undefined, { signal: writeSignal.getStore() }).catch(() => {});
      // A released write must stop here, not retry its cancelled check until
      // the budget runs out and then escalate into a browser.
      throwIfWriteAborted();
      if (Date.now() > deadline) break;
      try {
        if (!await this.captchaRequired()) return true;
      } catch (e: any) {
        throwIfWriteAborted();
        // A transient failure of the check shouldn't abandon the wait.
        logger.warn({ err: e?.message ?? String(e) }, 'captcha check failed during wait; retrying');
      }
      const waitedS = Math.round((maxSeconds * 1000 - (deadline - Date.now())) / 1000);
      logger.info(`still rate-limited after ${waitedS}s...`);
      delayMs = Math.min(delayMs * 1.5, 60_000);
    }
    return false;
  }

  /** Cache a freshly captured token so the next call in this run can reuse it. */
  private rememberToken(token: string | null): string | null {
    if (token) this.capturedToken = { token, at: Date.now() };
    return token;
  }

  /**
   * Automated CAPTCHA flow: launches a headless browser, navigates the Suno web UI,
   * and uses 2Captcha to solve any hCaptcha challenge. Fragile to UI changes —
   * known to break against Suno v5.5+ where `.custom-textarea` no longer exists.
   * Use MANUAL_CAPTCHA=true or MANUAL_CAPTCHA=fallback to opt into the manual flow.
   *
   * @returns {string|null} hCaptcha token. If no verification is required, returns null.
   */
  private async getCaptchaAuto(): Promise<string|null> {
    if (!await this.captchaRequired())
      return null;

    logger.info('CAPTCHA required. Launching browser...')
    const browser = await this.launchBrowser();
    // Any throw before the solver loop below owns the browser must close it.
    let page: Page;
    let createButton: Locator;
    await closeOnThrow(() => browser.browser()?.close(), async () => {
      page = await browser.newPage();
      await page.goto('https://suno.com/create', { referer: 'https://www.google.com/', waitUntil: 'domcontentloaded', timeout: 0 });

      logger.info('Waiting for Suno interface to load');
      // await page.locator('.react-aria-GridList').waitFor({ timeout: 60000 });
      await page.waitForResponse('**/api/project/**\\?**', { timeout: 60000 }); // wait for song list API call

      if (this.ghostCursorEnabled)
        this.cursor = await createCursor(page);
    
      logger.info('Triggering the CAPTCHA');
      try {
        await page.getByLabel('Close').click({ timeout: 2000 }); // close all popups
        // await this.click(page, { x: 318, y: 13 });
      } catch(e) {}

      // Suno removed `.custom-textarea` in the v5.5 UI redesign, which is what
      // upstream issue #263 is: the flow times out here, 30s BEFORE it ever
      // reaches the solver — so a funded TWOCAPTCHA_KEY changes nothing on its
      // own. Try a list of candidates instead of betting on one class name.
      const textarea = await this.firstVisible(page, [
        '.custom-textarea',
        'textarea[placeholder*="song" i]',
        'textarea[placeholder*="describe" i]',
        'textarea[placeholder*="lyric" i]',
        '[data-testid*="prompt" i] textarea',
        '[contenteditable="true"]',
        'textarea'
      ], 'prompt input');
      await this.click(textarea);
      await textarea.pressSequentially('Lorem ipsum', { delay: 80 });

      createButton = await this.firstVisible(page, [
        'button[aria-label="Create"]',
        'button:has-text("Create")',
        '[data-testid*="create" i]',
        'button[type="submit"]'
      ], 'Create button');
      // The original clicked an inner div.flex; go for that when it exists,
      // since clicking the button's padding is sometimes a no-op.
      const inner = createButton.locator('div.flex');
      this.click((await inner.count()) > 0 ? inner.first() : createButton);

    });
    const controller = new AbortController();
    new Promise<void>(async (resolve, reject) => {
      const frame = page.frameLocator('iframe[title*="hCaptcha"]');
      const challenge = frame.locator('.challenge-container');
      try {
        let wait = true;
        while (true) {
          if (wait)
            await waitForRequests(page, controller.signal);
          const drag = (await challenge.locator('.prompt-text').first().innerText()).toLowerCase().includes('drag');
          let captcha: any;
          for (let j = 0; j < 3; j++) { // try several times because sometimes 2Captcha could return an error
            try {
              logger.info('Sending the CAPTCHA to 2Captcha');
              const payload: paramsCoordinates = {
                body: (await challenge.screenshot({ timeout: 5000 })).toString('base64'),
                lang: process.env.BROWSER_LOCALE
              };
              if (drag) {
                // Say to the worker that he needs to click
                payload.textinstructions = 'CLICK on the shapes at their edge or center as shown above—please be precise!';
                payload.imginstructions = (await fs.readFile(path.join(process.cwd(), 'public', 'drag-instructions.jpg'))).toString('base64');
              }
              captcha = await this.solver.coordinates(payload);
              break;
            } catch(err: any) {
              logger.info(err.message);
              if (j != 2)
                logger.info('Retrying...');
              else
                throw err;
            }
          } 
          if (drag) {
            const challengeBox = await challenge.boundingBox();
            if (challengeBox == null)
              throw new Error('.challenge-container boundingBox is null!');
            if (captcha.data.length % 2) {
              logger.info('Solution does not have even amount of points required for dragging. Requesting new solution...');
              this.solver.badReport(captcha.id);
              wait = false;
              continue;
            }
            for (let i = 0; i < captcha.data.length; i += 2) {
              const data1 = captcha.data[i];
              const data2 = captcha.data[i+1];
              logger.info(JSON.stringify(data1) + JSON.stringify(data2));
              await page.mouse.move(challengeBox.x + +data1.x, challengeBox.y + +data1.y);
              await page.mouse.down();
              await sleep(1.1); // wait for the piece to be 'unlocked'
              await page.mouse.move(challengeBox.x + +data2.x, challengeBox.y + +data2.y, { steps: 30 });
              await page.mouse.up();
            }
            wait = true;
          } else {
            for (const data of captcha.data) {
              logger.info(data);
              await this.click(challenge, { x: +data.x, y: +data.y });
            };
          }
          this.click(frame.locator('.button-submit')).catch(e => {
            if (e.message.includes('viewport')) // when hCaptcha window has been closed due to inactivity,
              this.click(createButton); // click the Create button again to trigger the CAPTCHA
            else
              throw e;
          });
        }
      } catch(e: any) {
        if (e.message.includes('been closed') // catch error when closing the browser
          || e.message == 'AbortError') // catch error when waitForRequests is aborted
          resolve();
        else
          reject(e);
      }
    }).catch(e => {
      browser.browser()?.close();
      throw e;
    });
    /**
     * Three ways out, not one.
     *
     * The only exit used to be the route interception below: the browser had
     * to fire a generate request for a token to be lifted from. When it never
     * fired — a blocked browser session, a click that missed, a modal in the
     * way — this waited forever. A real run sat here for 25 minutes and
     * reported nothing but a client-side curl timeout, which points the blame
     * at Suno instead of at this function.
     *
     * The second exit matters because of what the trigger above actually does:
     * it types a throwaway prompt and clicks Create, which IS a real web-UI
     * generation, and a real web-UI generation is the very thing that clears
     * the anti-automation flag. So the fix can arrive without any challenge
     * ever appearing. Poll for that and finish with no token rather than wait
     * for a captcha the fix made unnecessary.
     */
    const settled = { done: false };

    /**
     * Cleanup belongs in finish(), not at each call site.
     *
     * Every exit used to call cleanup() by hand, so the paths that did not —
     * the catch below, and anything settling before reaching one — left a
     * Chromium running. Nineteen orphans accumulated over two days, and they
     * came in PAIRS: the auto flow leaked one, then the fallback to manual
     * opened a second.
     *
     * Declared before the promise so the interval and timeout handles below are
     * in scope by the time it runs.
     */
    let poll: any;
    let cap: any;
    let onAbort: (() => void) | undefined;
    const sig = writeSignal.getStore();
    const cleanup = () => {
      try { clearInterval(poll); } catch { /* not armed yet */ }
      try { clearTimeout(cap); } catch { /* not armed yet */ }
      if (onAbort) sig?.removeEventListener('abort', onAbort);
      try { browser.browser()?.close(); } catch { /* already gone */ }
      try { controller.abort(); } catch { /* already aborted */ }
    };
    const finish = (fn: Function, v?: any) => {
      if (settled.done) return;
      settled.done = true;
      cleanup();
      fn(v);
    };

    return (new Promise((resolve, reject) => {

      // Regex, not a glob: the real URL ends at "/api/generate/v2-web/" with
      // nothing after the trailing slash, so a glob ending in "/**" never
      // matches it. This also covers both /v2/ and /v2-web/.
      page.route(/\/api\/generate\/v2/, async (route: any) => {
        try {
          logger.info('hCaptcha token received. Closing browser');
          route.abort();
          cleanup();
          const request = route.request();
          this.currentToken = request.headers().authorization.split('Bearer ').pop();
          finish(resolve, request.postDataJSON().token);
        } catch(err) {
          finish(reject, err);
        }
      });

      // Exit 2 — the wall came down on its own (usually because the trigger
      // generation above cleared it). No token is needed in that case.
      const pollMs = 10_000;
      poll = setInterval(async () => {
        if (settled.done) { clearInterval(poll); return; }
        try {
          const { data } = await this.client.post(`${SunoApi.BASE_URL}/api/c/check`, { ctype: 'generation' });
          if (data?.required === false) {
            clearInterval(poll);
            logger.info('CAPTCHA no longer required — the trigger generation cleared it. Continuing without a token.');
            cleanup();
            finish(resolve, undefined);
          }
        } catch { /* transient; keep waiting */ }
      }, pollMs);

      // Exit 3 — give up loudly rather than hang. Anything past this is a
      // broken flow, and a clear error beats a silent client-side timeout.
      const capMs = Math.max(60, SunoApi.CAPTCHA_FLOW_MAX_S) * 1000;
      cap = setTimeout(() => {
        if (settled.done) return;
        clearInterval(poll);
        cleanup();
        finish(reject, new Error(
          `CAPTCHA flow timed out after ${Math.round(capMs / 1000)}s without the browser issuing a generate ` +
          `request and without the requirement clearing. The solver was never reached, so a 2Captcha key ` +
          `cannot help here. Clear it by running one generation manually at suno.com.`));
      }, capMs);

      // Exit 4 — the run cap released this write. Closing the browser alone
      // left this flow waiting on its poll until the cap above.
      onAbort = () => finish(reject, sig!.reason);
      if (sig?.aborted) onAbort();
      else sig?.addEventListener('abort', onAbort, { once: true });
    }));
  }

  /**
   * Imitates Cloudflare Turnstile loading error. Unused right now, left for future
   */
  private async getTurnstile() {
    return this.client.post(
      `${SunoApi.CLERK_BASE_URL}/v1/client?__clerk_api_version=2021-02-05&_clerk_js_version=${SunoApi.CLERK_VERSION}&_method=PATCH`,
      { captcha_error: '300030,300030,300030' },
      { headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  }

  /**
   * Generate a song based on the prompt.
   * @param prompt The text prompt to generate audio from.
   * @param make_instrumental Indicates if the generated audio should be instrumental.
   * @param wait_audio Indicates if the method should wait for the audio file to be fully generated before returning.
   * @returns
   */
  public async generate(
    prompt: string,
    make_instrumental: boolean = false,
    model?: string,
    wait_audio: boolean = false
  ): Promise<AudioInfo[]> {
    await this.keepAlive(false);
    const startTime = Date.now();
    const audios = await this.generateSongs(
      prompt,
      false,
      undefined,
      undefined,
      make_instrumental,
      model,
      wait_audio
    );
    const costTime = Date.now() - startTime;
    logger.info('Generate Response:\n' + JSON.stringify(audios, null, 2));
    logger.info('Cost time: ' + costTime);
    return audios;
  }

  /**
   * Calls the concatenate endpoint for a clip to generate the whole song.
   * @param clip_id The ID of the audio clip to concatenate.
   * @returns A promise that resolves to an AudioInfo object representing the concatenated audio.
   * @throws Error if the response status is not 200.
   */
  /** @internal Unqueued. Call `concatenate` instead; calling this inside a queued task would deadlock. */
  async concatenateNow(clip_id: string, project_id?: string): Promise<AudioInfo> {
    await this.keepAlive(false);
    const payload: any = { clip_id: clip_id };
    // Without this the concat lands in the default workspace even when the
    // halves it was built from were filed elsewhere — leaving the fragments
    // in the project and the finished track outside it.
    if (project_id) payload.project_id = project_id;

    const response = await this.client.post(
      `${SunoApi.BASE_URL}/api/generate/concat/v2/`,
      payload,
      {
        timeout: 10000 // 10 seconds timeout
      }
    );
    if (response.status !== 200) {
      throw new Error('Error response:' + response.statusText);
    }
    return response.data;
  }

  /**
   * Generates custom audio based on provided parameters.
   *
   * @param prompt The text prompt to generate audio from.
   * @param tags Tags to categorize the generated audio.
   * @param title The title for the generated audio.
   * @param make_instrumental Indicates if the generated audio should be instrumental.
   * @param wait_audio Indicates if the method should wait for the audio file to be fully generated before returning.
   * @param negative_tags Negative tags that should not be included in the generated audio.
   * @returns A promise that resolves to an array of AudioInfo objects representing the generated audios.
   */
  public async custom_generate(
    prompt: string,
    tags: string,
    title: string,
    make_instrumental: boolean = false,
    model?: string,
    wait_audio: boolean = false,
    negative_tags?: string,
    project_id?: string,
    persona_id?: string,
    style_weight?: number,
    weirdness?: number,
    extras?: GenerateExtras
  ): Promise<AudioInfo[]> {
    const startTime = Date.now();
    const audios = await this.generateSongs(
      prompt,
      true,
      tags,
      title,
      make_instrumental,
      model,
      wait_audio,
      negative_tags,
      undefined,
      undefined,
      undefined,
      project_id,
      persona_id,
      style_weight,
      weirdness,
      extras
    );
    const costTime = Date.now() - startTime;
    logger.info(
      'Custom Generate Response:\n' + JSON.stringify(audios, null, 2)
    );
    logger.info('Cost time: ' + costTime);
    return audios;
  }

  /**
   * Generates songs based on the provided parameters.
   *
   * @param prompt The text prompt to generate songs from.
   * @param isCustom Indicates if the generation should consider custom parameters like tags and title.
   * @param tags Optional tags to categorize the song, used only if isCustom is true.
   * @param title Optional title for the song, used only if isCustom is true.
   * @param make_instrumental Indicates if the generated song should be instrumental.
   * @param wait_audio Indicates if the method should wait for the audio file to be fully generated before returning.
   * @param negative_tags Negative tags that should not be included in the generated audio.
   * @param task Optional indication of what to do. Enter 'extend' if extending an audio, otherwise specify null.
   * @param continue_clip_id 
   * @returns A promise that resolves to an array of AudioInfo objects representing the generated songs.
   */
  /** @internal Unqueued. Call `generateSongs` instead; calling this inside a queued task would deadlock. */
  async generateSongsNow(
    prompt: string,
    isCustom: boolean,
    tags?: string,
    title?: string,
    make_instrumental?: boolean,
    model?: string,
    wait_audio: boolean = false,
    negative_tags?: string,
    task?: string,
    continue_clip_id?: string,
    continue_at?: number,
    /**
     * Suno "workspace" to file the result under. Observed on the web client's
     * generate payload; without it clips land in the default workspace.
     * Find ids by reading `project.id` off any clip via /api/feed/v3.
     */
    project_id?: string,
    /**
     * Persona to sing this, from POST /api/persona/create/ ("Voice" in the UI).
     *
     * Generating fresh rolls a new singer every time, so a re-recorded track
     * comes back in a different voice than the take it replaces. A persona
     * pins the voice across generations, which is the only way to fix a lyric
     * without losing the performance.
     */
    persona_id?: string,
    /** metadata.control_sliders.style_weight — how hard the style prompt is obeyed. */
    style_weight?: number,
    /** metadata.control_sliders.weirdness_constraint — competes with specificity. */
    weirdness?: number,
    extras?: GenerateExtras
  ): Promise<AudioInfo[]> {
    await this.keepAlive();
    const payload: any = {
      make_instrumental: make_instrumental,
      mv: model || DEFAULT_MODEL,
      prompt: '',
      generation_type: 'TEXT',
      continue_at: continue_at,
      continue_clip_id: continue_clip_id,
      task: task,
      token: await this.getCaptcha()
    };
    if (isCustom) {
      payload.tags = tags;
      payload.title = title;
      payload.negative_tags = negative_tags;
      payload.prompt = prompt;
    } else {
      payload.gpt_description_prompt = prompt;
    }
    if (project_id) payload.project_id = project_id;
    if (persona_id) payload.persona_id = persona_id;
    /**
     * Style weight and weirdness, nested inside `metadata` exactly as the web
     * client sends them. Top-level would be accepted and silently ignored —
     * the generation succeeds and the sliders do nothing, which is the worst
     * kind of failure to notice.
     *
     * This fork sent neither until now, so every render here used Suno's
     * defaults while hand-made takes used 0.9 / 0.2. High style weight matters
     * when the style prompt carries section-level arrangement instructions
     * ("verses have no drums"), because a low weight means Suno ignores them.
     * Low weirdness matters when the structure is already unusual — weirdness
     * and specificity compete for the same territory.
     */
    if (style_weight !== undefined || weirdness !== undefined) {
      payload.metadata = payload.metadata ?? {};
      payload.metadata.control_sliders = {
        ...(style_weight !== undefined ? { style_weight: Number(style_weight) } : {}),
        ...(weirdness !== undefined ? { weirdness_constraint: Number(weirdness) } : {})
      };
    }
    if (extras?.inspiration_clip_ids?.length) {
      const ids = extras.inspiration_clip_ids;
      if (!isCustom) throw new Error('Inspo needs custom mode (lyrics/style), not a description.');
      if (ids.length > 4) throw new Error('Inspo takes at most 4 clips.');
      const w = extras.audio_weight ?? 0.25;
      if (!(w >= 0 && w <= 1)) throw new Error('audio_weight must be between 0 and 1.');
      payload.task = 'playlist_condition';
      payload.playlist_id = 'inspiration';
      payload.playlist_clip_ids = ids;
      payload.cover_clip_id = null; // never a cover
      payload.metadata = payload.metadata ?? {};
      payload.metadata.create_mode = 'custom';
      payload.metadata.control_sliders = { ...(payload.metadata.control_sliders ?? {}), audio_weight: Number(w) };
    }
    if (extras?.duration) {
      const d = Number(extras.duration);
      if (!(d >= 15 && d <= 480)) throw new Error('duration must be 15-480 seconds.');
      payload.duration = d;
    }
    if (extras?.max_mode) {
      payload.metadata = payload.metadata ?? {};
      payload.metadata.is_max_mode = true;
    }
    // Paired with the browser-token header; Suno rejects one without the other.
    if (this.tokenProvider) payload.token_provider = this.tokenProvider;
    logger.info(
      'generateSongs payload:\n' +
        JSON.stringify(
          {
            prompt: prompt,
            isCustom: isCustom,
            tags: tags,
            title: title,
            make_instrumental: make_instrumental,
            wait_audio: wait_audio,
            negative_tags: negative_tags,
            payload: payload
          },
          null,
          2
        )
    );
    const response = await this.client.post(
      `${SunoApi.BASE_URL}/api/generate/v2/`,
      payload,
      {
        timeout: 10000 // 10 seconds timeout
      }
    );
    if (response.status !== 200) {
      throw new Error('Error response:' + response.statusText);
    }
    const songIds = response.data.clips.map((audio: any) => audio.id);
    //Want to wait for music file generation
    if (wait_audio) {
      const startTime = Date.now();
      let lastResponse: AudioInfo[] = [];
      await sleep(5, 5);
      while (Date.now() - startTime < 100000) {
        const response = await this.get(songIds);
        const allCompleted = response.every(
          (audio) => audio.status === 'streaming' || audio.status === 'complete'
        );
        const allError = response.every((audio) => audio.status === 'error');
        if (allCompleted || allError) {
          return response;
        }
        lastResponse = response;
        await sleep(3, 6);
        await this.keepAlive(true);
      }
      return lastResponse;
    } else {
      return response.data.clips.map((audio: any) => ({
        id: audio.id,
        title: audio.title,
        image_url: audio.image_url,
        lyric: audio.metadata.prompt,
        audio_url: audio.audio_url,
        video_url: audio.video_url,
        created_at: audio.created_at,
        model_name: audio.model_name,
        status: audio.status,
        gpt_description_prompt: audio.metadata.gpt_description_prompt,
        prompt: audio.metadata.prompt,
        type: audio.metadata.type,
        tags: audio.metadata.tags,
        negative_tags: audio.metadata.negative_tags,
        duration: audio.metadata.duration
      }));
    }
  }

  /**
   * Generates lyrics based on a given prompt.
   * @param prompt The prompt for generating lyrics.
   * @returns The generated lyrics text.
   */
  public async generateLyrics(prompt: string): Promise<string> {
    await this.keepAlive(false);
    // Initiate lyrics generation
    const generateResponse = await this.client.post(
      `${SunoApi.BASE_URL}/api/generate/lyrics/`,
      { prompt }
    );
    const generateId = generateResponse.data.id;

    // Poll for lyrics completion
    let lyricsResponse = await this.client.get(
      `${SunoApi.BASE_URL}/api/generate/lyrics/${generateId}`
    );
    while (lyricsResponse?.data?.status !== 'complete') {
      await sleep(2); // Wait for 2 seconds before polling again
      lyricsResponse = await this.client.get(
        `${SunoApi.BASE_URL}/api/generate/lyrics/${generateId}`
      );
    }

    // Return the generated lyrics text
    return lyricsResponse.data;
  }

  /**
   * Extends an existing audio clip by generating additional content based on the provided prompt.
   *
   * @param audioId The ID of the audio clip to extend.
   * @param prompt The prompt for generating additional content.
   * @param continueAt Extend a new clip from a song at mm:ss(e.g. 00:30). Default extends from the end of the song.
   * @param tags Style of Music.
   * @param title Title of the song.
   * @returns A promise that resolves to an AudioInfo object representing the extended audio clip.
   */
  public async extendAudio(
    audioId: string,
    prompt: string = '',
    continueAt: number,
    tags: string = '',
    negative_tags: string = '',
    title: string = '',
    model?: string,
    wait_audio?: boolean,
    project_id?: string,
    persona_id?: string,
    style_weight?: number,
    weirdness?: number
  ): Promise<AudioInfo[]> {
    return this.generateSongs(prompt, true, tags, title, false, model, wait_audio, negative_tags, 'extend', audioId, continueAt, project_id, persona_id, style_weight, weirdness);
  }

  /**
   * Generate stems for a song.
   * @param song_id The ID of the song to generate stems for.
   * @returns A promise that resolves to an AudioInfo object representing the generated stems.
   */
  /** @internal Unqueued. Call `generateStems` instead; calling this inside a queued task would deadlock. */
  async generateStemsNow(song_id: string): Promise<AudioInfo[]> {
    await this.keepAlive(false);
    const response = await this.client.post(
      `${SunoApi.BASE_URL}/api/edit/stems/${song_id}`, {}
    );

    console.log('generateStems response:\n', response?.data);
    return response.data.clips.map((clip: any) => ({
      id: clip.id,
      status: clip.status,
      created_at: clip.created_at,
      title: clip.title,
      stem_from_id: clip.metadata.stem_from_id,
      duration: clip.metadata.duration
    }));
  }


  /**
   * Get the lyric alignment for a song.
   * @param song_id The ID of the song to get the lyric alignment for.
   * @returns A promise that resolves to an object containing the lyric alignment.
   */
  public async getLyricAlignment(song_id: string): Promise<object> {
    await this.keepAlive(false);
    const response = await this.client.get(`${SunoApi.BASE_URL}/api/gen/${song_id}/aligned_lyrics/v2/`);

    console.log(`getLyricAlignment ~ response:`, response.data);
    return response.data?.aligned_words.map((transcribedWord: any) => ({
      word: transcribedWord.word,
      start_s: transcribedWord.start_s,
      end_s: transcribedWord.end_s,
      success: transcribedWord.success,
      p_align: transcribedWord.p_align
    }));
  }

  /**
   * Processes the lyrics (prompt) from the audio metadata into a more readable format.
   * @param prompt The original lyrics text.
   * @returns The processed lyrics text.
   */
  private parseLyrics(prompt: string): string {
    // Assuming the original lyrics are separated by a specific delimiter (e.g., newline), we can convert it into a more readable format.
    // The implementation here can be adjusted according to the actual lyrics format.
    // For example, if the lyrics exist as continuous text, it might be necessary to split them based on specific markers (such as periods, commas, etc.).
    // The following implementation assumes that the lyrics are already separated by newlines.

    // Split the lyrics using newline and ensure to remove empty lines.
    const lines = prompt.split('\n').filter((line) => line.trim() !== '');

    // Reassemble the processed lyrics lines into a single string, separated by newlines between each line.
    // Additional formatting logic can be added here, such as adding specific markers or handling special lines.
    return lines.join('\n');
  }

  /**
   * Retrieves audio information for the given song IDs.
   * @param songIds An optional array of song IDs to retrieve information for.
   * @param page An optional page number to retrieve audio information from.
   * @returns A promise that resolves to an array of AudioInfo objects.
   */
  public async get(
    songIds?: string[],
    page?: string | null
  ): Promise<AudioInfo[]> {
    await this.keepAlive(false);
    let url = new URL(`${SunoApi.BASE_URL}/api/feed/v2`);
    if (songIds) {
      url.searchParams.append('ids', songIds.join(','));
    }
    if (page) {
      url.searchParams.append('page', page);
    }
    logger.info('Get audio status: ' + url.href);
    const response = await this.client.get(url.href, {
      // 10 seconds timeout
      timeout: 10000
    });

    const audios = response.data.clips;

    return audios.map((audio: any) => ({
      id: audio.id,
      title: audio.title,
      image_url: audio.image_url,
      lyric: audio.metadata.prompt
        ? this.parseLyrics(audio.metadata.prompt)
        : '',
      audio_url: audio.audio_url,
      video_url: audio.video_url,
      created_at: audio.created_at,
      model_name: audio.model_name,
      status: audio.status,
      gpt_description_prompt: audio.metadata.gpt_description_prompt,
      prompt: audio.metadata.prompt,
      type: audio.metadata.type,
      tags: audio.metadata.tags,
      duration: audio.metadata.duration,
      error_message: audio.metadata.error_message
    }));
  }

  /**
   * Retrieves information for a specific audio clip.
   * @param clipId The ID of the audio clip to retrieve information for.
   * @returns A promise that resolves to an object containing the audio clip information.
   */
  public async getClip(clipId: string): Promise<object> {
    await this.keepAlive(false);
    const response = await this.client.get(
      `${SunoApi.BASE_URL}/api/clip/${clipId}`
    );
    return response.data;
  }

  public async get_credits(): Promise<object> {
    await this.keepAlive(false);
    const response = await this.client.get(
      `${SunoApi.BASE_URL}/api/billing/info/`
    );
    return {
      credits_left: response.data.total_credits_left,
      period: response.data.period,
      monthly_limit: response.data.monthly_limit,
      monthly_usage: response.data.monthly_usage
    };
  }

  public async getPersonaPaginated(personaId: string, page: number = 1): Promise<PersonaResponse> {
    await this.keepAlive(false);
    
    const url = `${SunoApi.BASE_URL}/api/persona/get-persona-paginated/${personaId}/?page=${page}`;
    
    logger.info(`Fetching persona data: ${url}`);
    
    const response = await this.client.get(url, {
      timeout: 10000 // 10 seconds timeout
    });

    if (response.status !== 200) {
      throw new Error('Error response: ' + response.statusText);
    }

    return response.data;
  }

  /**
   * Replace a section of an existing clip ("Replace Section" / inpainting).
   *
   * Suno models this as a generation CONDITION named infill, not a separate
   * endpoint, which is why it never appears in a clip's action_config.
   *
   * The payload below was captured from Suno's own web client, so the field
   * names and their nesting are observed rather than inferred. Two details are
   * easy to get wrong and were wrong in this fork's first attempt:
   *
   *   - the source clip is `continue_clip_id`, NOT `clip_id`/`edited_clip_id`
   *     (`edited_clip_id` only comes back on the RESPONSE metadata)
   *   - `infill_lyrics` and `lyrics_updated` live inside `metadata`, while the
   *     `infill_*_s` window fields are top-level
   *
   * The window is `infill_start_s`..`infill_end_s`. The model additionally
   * *hears* `infill_context_start_s`..`infill_context_end_s` so the new audio
   * matches its surroundings, and `include_history_s`/`include_future_s`
   * preserve a couple of seconds either side so the seams are not abrupt.
   *
   * Studio's per-stem variant ("add Drums", "add Vocals") sets task
   * `stem_condition_infill` and the `stem_*` fields; a plain whole-song replace
   * uses task `infill` and omits them.
   */
  /** @internal Unqueued. Call `generateInfill` instead; calling this inside a queued task would deadlock. */
  async generateInfillNow(opts: {
    /** Clip to edit. Sent as `continue_clip_id`. */
    continue_clip_id: string;
    infill_start_s: number;
    infill_end_s: number;
    /** New words for the window. Blank keeps the existing vocal line. */
    lyrics?: string;
    context_start_s?: number;
    context_end_s?: number;
    include_history_s?: number;
    include_future_s?: number;
    /** 'infill' for a whole-song replace, 'stem_condition_infill' for a stem. */
    task?: string;
    /** Number of variants to return. Suno's client sends 2. */
    batch_size?: number;
    tags?: string;
    negative_tags?: string;
    title?: string;
    model?: string;
    project_id?: string;
    /** Per-stem infill: the rendered stem clip and what to do to it. */
    stem_condition_clip_id?: string;
    stem_control_tags?: string;
    /** Full-mix clip supplying context either side of the window. */
    override_history_clip_id?: string;
    override_history_end_seconds?: number;
    override_future_clip_id?: string;
    override_future_start_seconds?: number;
    from_studio_project_id?: string;
    vocal_gender?: string;
    endpoint?: string;
  }): Promise<AudioInfo[]> {
    await this.keepAlive(false);

    const {
      continue_clip_id,
      infill_start_s,
      infill_end_s,
      lyrics = '',
      include_history_s = 2,
      include_future_s = 2,
      task = 'infill',
      batch_size = 2,
      tags = '',
      negative_tags = '',
      title = '',
      model,
      project_id,
      stem_condition_clip_id,
      stem_control_tags,
      override_history_clip_id,
      override_history_end_seconds,
      override_future_clip_id,
      override_future_start_seconds,
      from_studio_project_id,
      vocal_gender = 'unspecified',
      // Suno's web client posts here. /api/generate/v2/ also works for the
      // plain generate/extend paths this fork already used.
      endpoint = '/api/generate/v2-web/'
    } = opts;

    if (!(infill_end_s > infill_start_s)) {
      throw new Error(
        `infill_end_s (${infill_end_s}) must be greater than infill_start_s (${infill_start_s})`
      );
    }
    if (infill_start_s < 0) throw new Error('infill_start_s must be >= 0');

    // Suno's client pads the context window well past the edit window so the
    // model hears where the section sits musically.
    const context_start_s = opts.context_start_s ?? Math.max(0, infill_start_s - 15);
    const context_end_s = opts.context_end_s ?? infill_end_s + 15;

    const metadata: any = {
      is_mumble: true,
      create_mode: 'custom',
      disable_volume_normalization: true,
      vocal_gender,
      infill_lyrics: lyrics,
      lyrics_updated: Boolean(lyrics),
      is_remix: true
    };
    if (from_studio_project_id) metadata.from_studio_project_id = from_studio_project_id;
    if (override_history_clip_id) {
      metadata.override_history_clip_id = override_history_clip_id;
      metadata.override_history_end_seconds = override_history_end_seconds;
    }
    if (override_future_clip_id) {
      metadata.override_future_clip_id = override_future_clip_id;
      metadata.override_future_start_seconds = override_future_start_seconds;
    }

    const payload: any = {
      project_id: project_id ?? null,
      token: await this.getCaptcha(),
      task,
      generation_type: 'TEXT',
      title,
      tags,
      negative_tags,
      mv: model || DEFAULT_MODEL,
      prompt: '',
      metadata,
      override_fields: [],
      cover_clip_id: null,
      cover_start_s: null,
      cover_end_s: null,
      persona_id: null,
      artist_clip_id: null,
      artist_start_s: null,
      artist_end_s: null,
      continue_clip_id,
      continued_aligned_prompt: '',
      continue_at: null,
      infill_context_start_s: context_start_s,
      infill_context_end_s: context_end_s,
      infill_start_s,
      infill_end_s,
      infill_dur_s: infill_end_s - infill_start_s,
      transaction_uuid: randomUUID(),
      // Paired with the browser-token header, same as generateSongs — Suno
      // rejects one without the other. This used to be hardcoded `null`,
      // which silently dropped the pairing for every infill call made while
      // a captured browser-token was held.
      token_provider: this.tokenProvider ?? null,
      batch_size,
      include_history_s,
      include_future_s
    };

    if (stem_condition_clip_id) {
      payload.stem_condition_clip_id = stem_condition_clip_id;
      payload.stem_control_tags = stem_control_tags ?? '';
      payload.stem_condition_start_s = infill_start_s;
      payload.stem_condition_end_s = infill_end_s;
    }

    logger.info(
      'generateInfill payload:\n' +
        JSON.stringify(
          {
            ...payload,
            token: payload.token ? '<captcha>' : null,
            metadata: { ...metadata, infill_lyrics: `<${lyrics.length} chars>` }
          },
          null,
          2
        )
    );

    const response = await this.client.post(`${SunoApi.BASE_URL}${endpoint}`, payload, {
      timeout: 30000
    });

    if (response.status !== 200) {
      throw new Error('Error response: ' + response.statusText);
    }

    const clips = response.data?.clips ?? [];
    return clips.map((audio: any) => ({
      id: audio.id,
      title: audio.title,
      image_url: audio.image_url,
      lyric: audio.metadata?.prompt ? this.parseLyrics(audio.metadata.prompt) : '',
      audio_url: audio.audio_url,
      video_url: audio.video_url,
      created_at: audio.created_at,
      model_name: audio.model_name,
      status: audio.status,
      gpt_description_prompt: audio.metadata?.gpt_description_prompt,
      prompt: audio.metadata?.prompt,
      type: audio.metadata?.type,
      tags: audio.metadata?.tags,
      duration: audio.metadata?.duration
    }));
  }

  /**
   * Run `fn` on the write queue with the queue's AbortSignal as the ambient
   * write signal, so launchBrowser, the axios client and the captcha flows stop
   * when the run cap releases the write. Every queued write must go through here.
   */
  private queued<T>(fn: () => Promise<T>): Promise<T> {
    return this.writes.run((signal: AbortSignal) => writeSignal.run(signal, fn));
  }

  /** Queued: runs after earlier writes finish. See {@link generateSongsNow}. */
  private generateSongs(...args: Parameters<SunoApi['generateSongsNow']>) {
    return this.queued(() => this.generateSongsNow(...args));
  }

  /** Queued: runs after earlier writes finish. See {@link concatenateNow}. */
  public concatenate(...args: Parameters<SunoApi['concatenateNow']>) {
    return this.queued(() => this.concatenateNow(...args));
  }

  /** Queued: runs after earlier writes finish. See {@link generateStemsNow}. */
  public generateStems(...args: Parameters<SunoApi['generateStemsNow']>) {
    return this.queued(() => this.generateStemsNow(...args));
  }

  /** Queued: runs after earlier writes finish. See {@link generateInfillNow}. */
  public generateInfill(...args: Parameters<SunoApi['generateInfillNow']>) {
    return this.queued(() => this.generateInfillNow(...args));
  }

  /** @internal Unqueued. Call `remaster` instead; calling this inside a queued task would deadlock. */
  async remasterNow(clipId: string, model?: string): Promise<AudioInfo[]> {
    await this.keepAlive(false);
    const payload = buildRemasterPayload({
      clipId,
      model: model || DEFAULT_MODEL,
      token: await this.getCaptcha(),
      tokenProvider: this.tokenProvider ?? null,
      uuid: randomUUID()
    });
    const response = await this.client.post(`${SunoApi.BASE_URL}/api/generate/v2-web/`, payload, {
      timeout: 30000
    });
    if (response.status !== 200) {
      throw new Error('Error response: ' + response.statusText);
    }
    return (response.data?.clips ?? []).map((audio: any) => ({
      id: audio.id,
      title: audio.title,
      image_url: audio.image_url,
      lyric: audio.metadata?.prompt ? this.parseLyrics(audio.metadata.prompt) : '',
      audio_url: audio.audio_url,
      video_url: audio.video_url,
      created_at: audio.created_at,
      model_name: audio.model_name,
      status: audio.status,
      gpt_description_prompt: audio.metadata?.gpt_description_prompt,
      prompt: audio.metadata?.prompt,
      type: audio.metadata?.type,
      tags: audio.metadata?.tags,
      duration: audio.metadata?.duration
    }));
  }

  /** Queued: runs after earlier writes finish. See {@link remasterNow}. */
  public remaster(...args: Parameters<SunoApi['remasterNow']>) {
    return this.queued(() => this.remasterNow(...args));
  }

  /**
   * Authenticated passthrough to any Suno API path.
   *
   * Suno ships endpoints far faster than this wrapper gains routes for them —
   * Studio, the v3 song editor, covers, hooks and personas all live on paths
   * with no typed method here. Rather than guess at payloads and add a
   * half-verified route per feature, this exposes the authenticated client
   * directly so an unwrapped endpoint can be called (and discovered) without a
   * code change.
   *
   * Hardening: the host is fixed to BASE_URL and the path must begin with
   * `/api/`. The caller supplies only a path, never a URL, so this cannot be
   * pointed at an arbitrary host — it is not an open proxy.
   *
   * @param path   Suno API path, e.g. '/api/project/default'
   * @param method HTTP method. Defaults to GET.
   * @param body   JSON body, for non-GET methods.
   */
  public async raw(
    path: string,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' = 'GET',
    body?: any
  ): Promise<{ status: number; data: any }> {
    // Only GET is a read; any other method may change clips, so it queues.
    if (method !== 'GET') return this.queued(() => this.rawNow(path, method, body));
    return this.rawNow(path, method, body);
  }

  private async rawNow(
    path: string,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    body?: any
  ): Promise<{ status: number; data: any }> {
    await this.keepAlive(false);

    const pathError = rawPathError(path);
    if (pathError) {
      throw new RawPathError(pathError);
    }

    const url = `${SunoApi.BASE_URL}${path}`;
    logger.info(`raw ${method} ${url}`);

    const response = await this.client.request({
      url,
      method,
      data: body,
      timeout: 30000,
      // Report Suno's status rather than throwing, so callers can see 404/403
      // while probing which endpoints exist.
      validateStatus: () => true
    });

    return { status: response.status, data: response.data };
  }
}

export class RawPathError extends Error {}

export const sunoApi = async (cookie?: string) => {
  const resolvedCookie = cookie && cookie.includes('__client') ? cookie : process.env.SUNO_COOKIE; // Check for bad `Cookie` header (It's too expensive to actually parse the cookies *here*)
  if (!resolvedCookie) {
    logger.info('No cookie provided! Aborting...\nPlease provide a cookie either in the .env file or in the Cookie header of your request.')
    throw new Error('Please provide a cookie either in the .env file or in the Cookie header of your request.');
  }

  // Check if the instance for this cookie already exists in the cache
  const cachedInstance = cache.get(resolvedCookie);
  if (cachedInstance)
    return cachedInstance;

  // If not, create a new instance and initialize it
  const instance = await new SunoApi(resolvedCookie).init();
  // Cache the initialized instance
  cache.set(resolvedCookie, instance);

  return instance;
};