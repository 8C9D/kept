import { API_ORIGIN } from "./api.js";
import type { PostEventsRequest, UserEvent } from "./types.js";

/**
 * The action-logging client for POST /api/events (the owner's 2026-08-28 ask;
 * server/src/routes/events.ts carries the endpoint's own contract, which
 * this module exists to honour on the sending side):
 *
 * 1. Fire and forget. Nothing here ever blocks a user action, retries
 *    aggressively, or lets a rejection escape into the UI - a telemetry
 *    post that makes a save feel slow, or that pops an error at someone
 *    confirming a receipt, is worse than no telemetry.
 * 2. A strict 400 is an acceptable outcome - if this client ever sends an
 *    action name an older deployed server does not know, the correct thing
 *    to lose is the telemetry, not the capture.
 * 3. No field values, ever - enforced structurally by `UserEvent`
 *    (types.ts) having no key that could carry one, not by this module
 *    remembering not to add one.
 * 4. Nothing without consent (2026-12-01). Until the signed-in person's
 *    `usageData` choice is an explicit `true`, there is no queue at all: an
 *    event is dropped where it is logged, never held for later. Withdrawing
 *    consent discards whatever was waiting, unsent.
 *
 * Split into a pure queue (`EventQueue`, transport injected), a pure
 * session-and-consent holder (`EventLogger`, transport and lifecycle
 * injected) and a thin browser-wiring layer (`attachLifecycleFlush`, the
 * module functions at the bottom) on purpose: the queue's batching and the
 * logger's consent gate are exactly the parts worth pinning with a test, and
 * a test that needs no DOM is a test that cannot rot when nobody is running
 * it against a real browser.
 */

/** The server's own cap, postEventsSchema (http/schemas.ts): 1-50 events
 * per POST. This is the hard ceiling no single request may cross - not the
 * threshold that triggers a flush, which stays well under it. */
const SERVER_BATCH_LIMIT = 50;

/**
 * Flush once this many events are queued - comfortably under
 * `SERVER_BATCH_LIMIT`, so a burst of activity (a confirm session's several
 * field_edited/suggestion_* rows landing at once) empties the queue in one
 * request instead of brushing the server's own ceiling.
 */
const DEFAULT_FLUSH_THRESHOLD = 20;

/** Flush on this interval regardless of size, so a quiet session's queue
 * does not sit unsent until something else triggers a flush. */
const DEFAULT_FLUSH_INTERVAL_MS = 15_000;

export type EventTransport = (batch: UserEvent[]) => Promise<void>;

export interface EventQueueOptions {
  flushThreshold?: number;
  flushIntervalMs?: number;
}

/**
 * A pending-events buffer with no knowledge of fetch, tokens, or the DOM -
 * `transport` is handed in, so a test can swap it for a spy or a
 * deliberately-failing stub without touching a network stack.
 */
export class EventQueue {
  private pending: UserEvent[] = [];
  private readonly flushThreshold: number;
  private readonly flushIntervalMs: number;
  private intervalHandle: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly transport: EventTransport,
    options: EventQueueOptions = {},
  ) {
    this.flushThreshold = options.flushThreshold ?? DEFAULT_FLUSH_THRESHOLD;
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  }

  /** Events queued and not yet handed to the transport. Test-only surface -
   * nothing in this module reads it for a real decision. */
  get size(): number {
    return this.pending.length;
  }

  /**
   * Add one event. Synchronous and never throws - queuing is the one
   * operation a caller (a click handler, a save path) is ever on the hook
   * for; everything past this point runs on its own.
   */
  enqueue(event: UserEvent): void {
    this.pending.push(event);
    if (this.pending.length >= this.flushThreshold) {
      void this.flush();
    }
  }

  /**
   * Drop everything waiting, unsent - for a withdrawn consent, where
   * sending the backlog would record exactly what the person just said not
   * to record.
   */
  discard(): void {
    this.pending = [];
  }

  /**
   * Drain the whole queue now, one POST per chunk of at most
   * `SERVER_BATCH_LIMIT` events - rule 2's corollary: an enqueue burst well
   * past the threshold (a slow network stalling several flushes in a row)
   * must never produce a single over-50 request, so this always chunks
   * rather than trusting the threshold alone to keep batches small.
   *
   * The queue is cleared before any `await`, so events enqueued while this
   * flush's requests are still in flight land in a fresh batch rather than
   * being lost or double-sent. Every chunk's failure is swallowed here -
   * rule 1 - so a caller (the interval timer, a lifecycle listener,
   * `enqueue`'s own threshold trigger) never has anything to catch.
   */
  async flush(): Promise<void> {
    if (this.pending.length === 0) {
      return;
    }
    const draining = this.pending;
    this.pending = [];
    for (let start = 0; start < draining.length; start += SERVER_BATCH_LIMIT) {
      const chunk = draining.slice(start, start + SERVER_BATCH_LIMIT);
      try {
        await this.transport(chunk);
      } catch {
        // Fire-and-forget, by the endpoint's own contract (routes/
        // events.ts): losing telemetry - a strict 400 on an unknown action
        // name, a dropped connection, a signed-out token - is always the
        // acceptable failure here. Not re-queued: retrying a failed batch
        // is exactly the "aggressive retry" rule 1 forbids, and every event
        // already carries its own `occurredAt`, so a lost batch is a gap in
        // the log, not corrupted data.
      }
    }
  }

  /** Idempotent: a second call while a timer is already running is a no-op,
   * so callers do not have to track whether they already started one. */
  startTimer(): void {
    if (this.intervalHandle !== null) {
      return;
    }
    this.intervalHandle = setInterval(() => void this.flush(), this.flushIntervalMs);
  }

  stopTimer(): void {
    if (this.intervalHandle !== null) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }
}

/** The subset of `Document`/`Window` this module actually touches -
 * injectable so `attachLifecycleFlush` has a test that needs neither jsdom
 * nor a real browser, matching every other test in this client. */
interface ListenerTarget {
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}
interface VisibilityDocumentLike extends ListenerTarget {
  readonly visibilityState: string;
}

/**
 * Wires a queue's flush to every signal a tab can disappear by, and starts
 * its interval timer. Two listeners, not one, because neither fires in
 * every case that loses a tab: `visibilitychange` -> "hidden" covers a tab
 * switch or a phone's browser being backgrounded, where `pagehide` may
 * never fire at all; `pagehide` covers an actual navigation or close.
 * `doc`/`win` default to the real `document`/`window` but are parameters
 * precisely so a test can hand in a recording fake instead.
 *
 * Returns a teardown that undoes all of it (both listeners, the timer) -
 * for a signed-out session ending before the tab does, so one person's
 * queue is not still wired to `document` after the logger moves on to
 * nobody, or to someone else.
 */
export function attachLifecycleFlush(
  queue: EventQueue,
  doc: VisibilityDocumentLike = document,
  win: ListenerTarget = window,
): () => void {
  const onVisibilityChange = () => {
    if (doc.visibilityState === "hidden") {
      void queue.flush();
    }
  };
  const onPageHide = () => void queue.flush();
  doc.addEventListener("visibilitychange", onVisibilityChange);
  win.addEventListener("pagehide", onPageHide);
  queue.startTimer();
  return () => {
    doc.removeEventListener("visibilitychange", onVisibilityChange);
    win.removeEventListener("pagehide", onPageHide);
    queue.stopTimer();
  };
}

/** What `EventLogger` needs from the outside world, injected for tests. */
export interface EventLoggerDeps {
  /** Sends one batch as the given session token. */
  transport: (token: string, batch: UserEvent[]) => Promise<void>;
  /** Wires a live queue to the page; returns the teardown. */
  attach: (queue: EventQueue) => () => void;
}

/** One session's token, shared by reference with that session's queue, so
 * a `renew` reaches the queue and a later session never does. */
interface SessionRef {
  token: string;
}

/**
 * The one active session's events, and the consent gate in front of them
 * (rule 4). A queue exists only while there is a session AND that person's
 * usage-data choice is `true`; in every other state `log` drops the event.
 *
 * Three ways things move, kept apart because they mean different things for
 * consent:
 * - `begin` - a different session, or none. The old queue is flushed as the
 *   old session (its events were consented to, and the `sign_out` row is
 *   usually among them), and consent resets to "not given": the next
 *   person's choice is unknown until their GET /api/me answers.
 * - `renew` - the same person, a fresh token (App.tsx's expiry banner).
 *   Consent and the queue carry over; the next flush sends the new token.
 * - `setUsageDataAllowed` - the person's own choice, loaded or changed.
 *   Withdrawing it discards the queue unsent.
 */
export class EventLogger {
  /** The token `begin` was called with - the session's identity, which a
   * `renew` does not change. `undefined` until the first `begin`. */
  private sessionStart: string | null | undefined = undefined;
  private session: SessionRef | null = null;
  private allowed = false;
  private queue: EventQueue | null = null;
  private detach: (() => void) | null = null;

  constructor(private readonly deps: EventLoggerDeps) {}

  /** Idempotent for the session already begun, so a render-time effect can
   * call it freely beside the explicit sign-out call. */
  begin(token: string | null): void {
    if (token === this.sessionStart) {
      return;
    }
    this.sessionStart = token;
    this.allowed = false;
    this.endQueue("flush");
    this.session = token === null ? null : { token };
  }

  renew(token: string): void {
    if (this.session !== null) {
      this.session.token = token;
    }
  }

  setUsageDataAllowed(allowed: boolean): void {
    if (allowed === this.allowed) {
      return;
    }
    this.allowed = allowed;
    if (allowed) {
      this.startQueue();
    } else {
      this.endQueue("discard");
    }
  }

  /** A no-op unless a queue exists: no session, or no consent. */
  log(event: UserEvent): void {
    this.queue?.enqueue(event);
  }

  /** Whether events are being recorded right now. Test-only surface. */
  get recording(): boolean {
    return this.queue !== null;
  }

  /** Events waiting to be sent. Test-only surface. */
  get pending(): number {
    return this.queue?.size ?? 0;
  }

  private startQueue(): void {
    const session = this.session;
    if (this.queue !== null || session === null) {
      return;
    }
    const queue = new EventQueue((batch) =>
      this.deps.transport(session.token, batch),
    );
    this.queue = queue;
    this.detach = this.deps.attach(queue);
  }

  private endQueue(pending: "flush" | "discard"): void {
    const queue = this.queue;
    this.detach?.();
    this.detach = null;
    this.queue = null;
    if (queue === null) {
      return;
    }
    if (pending === "flush") {
      void queue.flush();
    } else {
      queue.discard();
    }
  }
}

/**
 * The one POST this whole module makes. Deliberately not routed through
 * `KeptApi.request` (api.ts): that method ends the session on a 401 from
 * anything the person did, and the same rule its background calls follow
 * applies here - a flush discovering an expired token must never be what
 * silently signs someone out. A non-ok response (the strict 400 rule
 * 2 names, a 401, anything else) just throws, for `EventQueue.flush`'s own
 * catch to swallow; this function never touches the session.
 */
async function postEvents(token: string, events: UserEvent[]): Promise<void> {
  const response = await fetch(`${API_ORIGIN}/api/events`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ events } satisfies PostEventsRequest),
  });
  if (!response.ok) {
    throw new Error(`POST /api/events answered ${response.status}`);
  }
}

/**
 * `appVersion` for every event this client sends - the git short SHA (or a
 * build-date fallback), baked in at build time by vite.config.ts's
 * `define`. See env.d.ts for why this identifier is not a runtime lookup.
 */
const APP_VERSION = __APP_VERSION__;

/** The page's one logger. `attach` reaches the real document and window. */
const logger = new EventLogger({
  transport: postEvents,
  attach: (queue) => attachLifecycleFlush(queue),
});

/**
 * Point logging at a session, or at none. Called from App.tsx on sign-out
 * and from an effect on the session token (which covers a sign-in and a
 * session restored from storage); idempotent for the session already
 * begun. Recording stays off until `setUsageDataAllowed(true)`.
 */
export function beginEventSession(token: string | null): void {
  logger.begin(token);
}

/** The same session with a fresh token (the expiry banner's re-sign-in). */
export function renewEventSession(token: string): void {
  logger.renew(token);
}

/**
 * The signed-in person's usage-data choice: `true` only for an explicit
 * allow loaded from, or saved to, the server. Anything else - declined,
 * never asked, not loaded yet - is `false`, and nothing is recorded.
 */
export function setUsageDataAllowed(allowed: boolean): void {
  logger.setUsageDataAllowed(allowed);
}

/**
 * Record one behavioural event. `occurredAt`, `client` and `appVersion`
 * are filled in here so no call site has to know the wire format or repeat
 * it - callers name the action and whatever field-scoped detail applies.
 * A no-op while signed out, and while the person has not allowed usage
 * data: rule 1 makes "silently drop it" the correct behaviour rather than
 * an error to handle, and rule 4 makes it the only one.
 */
export function logEvent(
  event: Omit<UserEvent, "occurredAt" | "client" | "appVersion">,
): void {
  logger.log({
    ...event,
    occurredAt: new Date().toISOString(),
    client: "web",
    appVersion: APP_VERSION,
  });
}

