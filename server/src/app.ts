import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import type { AppleTokenRevoker } from "./auth/appleTokenRevoker.js";
import type { AppleIdentityVerifier } from "./auth/appleVerifier.js";
import type { SessionTokens } from "./auth/session.js";
import type { Db } from "./db/client.js";
import { renderError } from "./http/errors.js";
import {
  markRefused,
  REFUSAL_LABELS,
  requestLog,
} from "./observability/requestLog.js";
import { authRoutes } from "./routes/auth.js";
import { eventRoutes } from "./routes/events.js";
import { exportRoutes } from "./routes/exports.js";
import { meRoutes } from "./routes/me.js";
import { receiptRoutes } from "./routes/receipts.js";
import type { ObjectStorage } from "./storage/objectStorage.js";
import type { LlmParseSweepHandle } from "./parse/llmParseSweep.js";
import type { ParseOcrText } from "./routes/receipts.js";

/**
 * Everything the app needs arrives here as a value; nothing inside reads
 * the environment. That keeps the test-mode Apple verifier structurally
 * confined: tests construct the app with a fake, the production entrypoint
 * (index.ts) always constructs the real one, and no configuration value
 * can swap them.
 */
export interface AppDependencies {
  db: Db;
  appleVerifier: AppleIdentityVerifier;
  sessionTokens: SessionTokens;
  storage: ObjectStorage;
  /**
   * When set, every request must carry this value in `x-kept-edge-secret`,
   * which a Cloudflare Transform Rule adds at the edge. This is what makes
   * the edge rate limiter (spec §4.2 / §10B) enforceable rather than
   * decorative on an origin that can be reached around the edge. Behind the
   * Cloudflare Tunnel the VM has no public HTTP port, so the tunnel is the
   * only way in and the secret stays as defence in depth; on Fly, until
   * 2026-10-02, anyone who guessed the origin's fly.dev hostname talked to
   * the origin directly and the limiter never saw them.
   * Optional so a fresh deployment works before Cloudflare is in front,
   * and absent in local development.
   */
  edgeSharedSecret?: string;
  /**
   * The server-side LLM parse sweep; the receipt routes kick it after a
   * capture lands OCR text, and `PATCH /api/me` kicks it when a person turns
   * AI suggestions on (2026-12-01). Optional because local development without an
   * ANTHROPIC_API_KEY runs heuristic-only; production always has it
   * (productionEnv.ts refuses to start without the key).
   */
  llmParseSweep?: LlmParseSweepHandle;
  /**
   * The same bound parse the sweep runs, called synchronously by
   * `POST /api/receipts/parse` (2026-09-01). Optional on exactly the sweep's
   * terms - absent without an ANTHROPIC_API_KEY, always present in
   * production - and the route answers 503 rather than pretending when it
   * is missing.
   *
   * Injected beside the sweep rather than reached through it: the sweep is
   * a fire-and-forget handle over rows, and the route needs an answer back.
   * The entrypoint binds both to one client and one model id so a person's
   * capture-time suggestion and the record the sweep later stores can never
   * come from different models.
   */
  parseOcrText?: ParseOcrText;
  /**
   * Browser origins the web client (spec §7A) is served from - exactly
   * these and no others are answered with CORS headers. Empty or absent
   * means no CORS at all: the iOS client sends no Origin and needs none,
   * so a deployment without a web client grants nothing. The list is
   * configuration the entrypoint read (WEB_ORIGIN), never request data.
   */
  webOrigins?: readonly string[];
  /**
   * Revokes a person's Sign in with Apple tokens when they delete their
   * account (`DELETE /api/me`), which Apple asks of every app offering
   * Sign in with Apple. Optional, and injected on exactly the same terms as
   * the verifier above: tests hand in a fake, the production entrypoint
   * always builds the real one, and no configuration value swaps them.
   *
   * Absent means no portal key is configured - local development, and any
   * deployment before APPLE_TEAM_ID / APPLE_SIGN_IN_KEY_ID /
   * APPLE_SIGN_IN_PRIVATE_KEY are set. Deletion then still happens (Apple's
   * own guidance: fulfil the request either way) and the route says so at
   * error level, because an app that quietly stops revoking looks exactly
   * like one that never did.
   */
  appleTokenRevoker?: AppleTokenRevoker;
}

/**
 * The largest request body any route can legitimately receive.
 *
 * Images never transit the API (spec §6: the client PUTs them straight to
 * object storage through a presigned URL), so every body here is JSON whose
 * size the schemas already bound. The create-receipt body is the biggest:
 * `ocrRawText` caps at 100 000 characters and `notes` at 5 000, with the
 * remaining strings under 1 400 together. zod counts characters, not bytes,
 * and JSON can spend six bytes on one character (`\uXXXX`), so the true
 * worst case is roughly 640 KB. One MiB clears that with room to spare and
 * still refuses anything an order of magnitude larger.
 *
 * Without this, `POST /api/auth/apple` - the one route reachable without a
 * session, by anyone holding the unlisted install link - buffers whatever
 * it is sent before verification can reject it. Measured during the August
 * 2026 security review: six concurrent 50 MB posts took the process from
 * 285 MB to 654 MB of resident memory, attacker-controlled and unbounded.
 */
const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

export function createApp(deps: AppDependencies): Hono {
  const app = new Hono();
  app.onError(renderError);

  // Outermost, so the line reports the status that actually went out -
  // including the 403 and 413 below, which answer without reaching a route.
  app.use("*", requestLog());

  // Every API response is live state and must never be served from an
  // HTTP cache. Without this header, iOS's CFNetwork heuristically cached
  // list responses and answered an OFFLINE pull-to-refresh with a stale
  // 200 - the app's failure UI never fired because, as far as the app
  // could see, the request succeeded (wave-5 device diagnostic). The
  // client also disables its cache; this states the contract at the
  // source so every future client inherits it.
  //
  // Ahead of everything that can answer without calling the next handler -
  // bodyLimit's 413 below - which would otherwise skip this and return an
  // uncacheable-by-nobody error. "Every response" has to mean the ones no
  // route ever saw. (The request log sits outside this, and sets no headers.)
  app.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });

  // The liveness check the production container's healthcheck probes
  // (ops/prod/docker-compose.prod.yml; Fly's HTTP check until 2026-10-02;
  // decision recorded 2026-08-15 in docs/DECISIONS.md). Three properties
  // are load-bearing, and each is pinned by a test:
  //
  //   - It answers WITHOUT the edge secret, so it is registered above that
  //     middleware. The healthcheck probes from inside the container and
  //     cannot carry the Cloudflare header: the compose file is committed, so
  //     putting EDGE_SHARED_SECRET in a check header would commit a secret.
  //   - It touches NO backing service. Boot already refuses to bind the port
  //     until both answered (the 2026-08-11 startup probes), and a probe
  //     that pinged the database every 30 seconds would never let Neon's
  //     autosuspend fire - the same reason the LLM sweep's interval is six
  //     hours. A restart is also not a remedy a failed database ping could
  //     buy: the machine would just refuse at boot until the database is
  //     back, which the boot probe already makes visible.
  //   - The body is a constant. An unauthenticated route must not tell an
  //     outside observer which backing service is up, so there is nothing
  //     here that could vary.
  app.get("/health", (c) => c.json({ status: "ok" }));

  // Between the cache header (which must cover this middleware's own 403)
  // and the body limit (a request refused here must be refused before its
  // body is buffered). Comparison is constant-time over digests so neither
  // length nor prefix leaks through timing.
  const edgeSecret = deps.edgeSharedSecret;
  if (edgeSecret !== undefined && edgeSecret !== "") {
    app.use("*", async (c, next) => {
      const presented = c.req.header("x-kept-edge-secret") ?? "";
      if (!digestsMatch(presented, edgeSecret)) {
        // Answers before routing, so the log would otherwise call this
        // "unmatched" - indistinguishable from a 404 in exactly the failure
        // this refusal exists to make visible (a Transform Rule that stopped
        // adding the header).
        markRefused(c, REFUSAL_LABELS.edgeSecret);
        return c.json(
          {
            error: {
              code: "forbidden",
              message: "Requests must arrive through the configured edge",
            },
          },
          403,
        );
      }
      await next();
    });
  }

  // CORS for the web client (wave 7), and only when origins are configured:
  // exact-match against the injected list, no wildcard, no reflection of an
  // unknown Origin. Below the edge secret deliberately - a preflight is a
  // request like any other and must arrive through Cloudflare, whose
  // Transform Rule stamps the header on OPTIONS too. No `credentials`: the
  // web client authenticates with the same bearer header the iOS client
  // uses, so cookies never enter it.
  const webOrigins = deps.webOrigins ?? [];
  if (webOrigins.length > 0) {
    app.use(
      "*",
      cors({
        origin: (origin) => (webOrigins.includes(origin) ? origin : null),
        // Every method any route actually uses. PUT joined the list on
        // 2026-08-28 with the first PUT route (replacing a page's image).
        // A method missing here fails at the browser's *preflight*, so the
        // request never reaches the server: the route then looks broken from
        // the web client while testing perfectly under curl, which sends no
        // preflight at all. That is exactly how this one was found.
        allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
        allowHeaders: ["Authorization", "Content-Type"],
        maxAge: 600,
      }),
    );
  }

  // Ahead of every route, so an oversized body is refused before any
  // handler, verifier, or database query does work on it.
  app.use(
    "*",
    bodyLimit({
      maxSize: MAX_REQUEST_BODY_BYTES,
      onError: (c) => {
        // Same reason as the 403 above: refused before any route matched, so
        // it names itself rather than borrowing a 404's label.
        markRefused(c, REFUSAL_LABELS.bodyLimit);
        return c.json(
          {
            error: {
              code: "request_too_large",
              message: "Request body is too large",
            },
          },
          413,
        );
      },
    }),
  );

  app.route("/api/auth", authRoutes(deps));
  app.route("/api/receipts", receiptRoutes(deps));
  app.route("/api/export", exportRoutes(deps));
  app.route("/api/me", meRoutes(deps));
  app.route("/api/events", eventRoutes(deps));

  return app;
}

/** Constant-time string comparison; hashing first makes unequal lengths
 * comparable without an early return. */
function digestsMatch(presented: string, expected: string): boolean {
  const presentedDigest = createHash("sha256").update(presented).digest();
  const expectedDigest = createHash("sha256").update(expected).digest();
  return timingSafeEqual(presentedDigest, expectedDigest);
}
