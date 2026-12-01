import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { KeptApi } from "../api.js";
import {
  EMPTY_PRIVACY_DRAFT,
  PRIVACY_POLICY_PATH,
  SUPPORT_PATH,
  privacyChangePatch,
  privacyDraftPatch,
  readPrivacy,
  type PrivacyDraft,
  type PrivacyKey,
  type PrivacyLoad,
} from "../privacy.js";
import { LatestRequest } from "../requests.js";
import type { PrivacyPatch } from "../types.js";
import { useGuardedAction } from "../useGuardedAction.js";

/**
 * The privacy choices on the web (2026-12-01 contract): a one-time dialog
 * after sign-in while either choice is unmade, and a Privacy screen from the
 * topbar to change both afterwards. The rules live in privacy.ts; this file
 * renders them and holds the one fetch.
 */

const LOADING: PrivacyLoad = { state: "loading" };

/** What a missing or malformed `privacy` object says on screen. */
const NOT_REPORTED =
  "The server did not report your privacy choices. Try again in a few minutes.";

export interface PrivacyHandle {
  /** The signed-in person's choices; `loading` until GET /api/me answers. */
  load: PrivacyLoad;
  /** Fetch them again (the retry after a failed load). */
  reload: () => void;
  /**
   * PATCH one or both choices. Resolves once the server's answer is adopted;
   * rejects with the server's own words, for the caller to show.
   */
  save: (patch: PrivacyPatch) => Promise<void>;
}

/**
 * One fetch of the choices per signed-in session, held at the top of the app
 * like the option lists: the dialog, the upload screen, the Privacy screen
 * and the event logger all read it, and none of them owns the session.
 *
 * The held state names the `KeptApi` it belongs to, and is read as `loading`
 * under any other. A reset in an effect would land one render late, and in
 * that render the next person's session would be running on the last
 * person's choices - which for usage data means recording events they never
 * agreed to.
 */
export function usePrivacyChoices(api: KeptApi | null): PrivacyHandle {
  const [held, setHeld] = useState<{ api: KeptApi | null; load: PrivacyLoad }>(
    { api: null, load: LOADING },
  );
  const requests = useRef(new LatestRequest());

  const fetchChoices = useCallback(async () => {
    if (api === null) {
      return;
    }
    const ticket = requests.current.begin();
    setHeld({ api, load: LOADING });
    try {
      const choices = readPrivacy(await api.me());
      if (requests.current.isLatest(ticket)) {
        setHeld({
          api,
          load:
            choices === null
              ? { state: "failed", detail: NOT_REPORTED }
              : { state: "ready", choices },
        });
      }
    } catch (caught) {
      if (requests.current.isLatest(ticket)) {
        setHeld({ api, load: { state: "failed", detail: describe(caught) } });
      }
    }
  }, [api]);

  useEffect(() => {
    void fetchChoices();
  }, [fetchChoices]);

  const reload = useCallback(() => {
    void fetchChoices();
  }, [fetchChoices]);

  const save = useCallback(
    async (patch: PrivacyPatch) => {
      if (api === null) {
        throw new Error("You are signed out.");
      }
      // Supersedes a load still in flight: what the server answers to this
      // write is newer than anything that load can bring back.
      const ticket = requests.current.begin();
      const choices = readPrivacy(await api.updatePrivacy(patch));
      if (choices === null) {
        throw new Error(NOT_REPORTED);
      }
      if (requests.current.isLatest(ticket)) {
        setHeld({ api, load: { state: "ready", choices } });
      }
    },
    [api],
  );

  const load = api !== null && held.api === api ? held.load : LOADING;
  return { load, reload, save };
}

function describe(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

/**
 * The two questions, worded once for both screens. The facts are the
 * 2026-12-01 contract's, adapted to this client: the web reads no amounts
 * of its own, and for a PDF - the web's main upload - the amounts it
 * suggests come from the model's answer (server mergedSuggestions.ts, the
 * `pdf-text` rule), so the contract's "amounts are always read on your
 * device" is not true here and is not said.
 */
const CHOICE_COPY: Record<PrivacyKey, { title: string; body: string }> = {
  aiParse: {
    title: "Suggestions from Anthropic's AI",
    body:
      "To suggest the vendor, payment method and date - and, for a receipt " +
      "from a PDF, the amounts - Kept can send the text read from your " +
      "receipt and the date you captured or uploaded it to Anthropic, a US " +
      "company that runs the Claude AI model. Your receipt images and " +
      "anything you type are never sent. If you don't allow it, nothing is " +
      "sent and you fill in those details yourself.",
  },
  usageData: {
    title: "Usage data",
    body:
      "Kept can record which screens and fields you use (never what you " +
      "type) to see which parts of the app work. It is linked to your " +
      "account and deleted with it.",
  },
};

/**
 * One choice as a pair of radio buttons. Neither is checked while the value
 * is null, which is how "nothing preselected" looks.
 */
function ChoiceFieldset({
  choice,
  value,
  disabled,
  onChange,
}: {
  choice: PrivacyKey;
  value: boolean | null;
  disabled: boolean;
  onChange: (allowed: boolean) => void;
}) {
  const name = `privacy-${choice}-${useId()}`;
  const copy = CHOICE_COPY[choice];
  return (
    <fieldset className="privacy-choice" disabled={disabled}>
      <legend>{copy.title}</legend>
      <p>{copy.body}</p>
      <div className="choice-options">
        <label>
          <input
            type="radio"
            name={name}
            checked={value === true}
            onChange={() => onChange(true)}
          />
          Allow
        </label>
        <label>
          <input
            type="radio"
            name={name}
            checked={value === false}
            onChange={() => onChange(false)}
          />
          Don't allow
        </label>
      </div>
    </fieldset>
  );
}

/**
 * The privacy policy and support pages, served beside the app as static
 * files (public/). A new tab, so following a link never costs a draft.
 */
export function PolicyLinks({ support = true }: { support?: boolean }) {
  return (
    <span className="policy-links">
      <a href={PRIVACY_POLICY_PATH} target="_blank" rel="noopener">
        Privacy policy
      </a>
      {support && (
        <>
          {" · "}
          <a href={SUPPORT_PATH} target="_blank" rel="noopener">
            Support
          </a>
        </>
      )}
    </span>
  );
}

/**
 * The one-time dialog. App.tsx renders it while either choice is unmade and
 * marks the whole app `inert`, so nothing behind it - the upload screen above
 * all - can be reached until both are answered and saved. Sign out is the
 * only other way out. Portalled to <body> so that it is not itself inside
 * the subtree `inert` shuts.
 */
export function PrivacyChoicesDialog({
  onSave,
  onSignOut,
}: {
  onSave: (patch: PrivacyPatch) => Promise<void>;
  onSignOut: () => void;
}) {
  const [draft, setDraft] = useState<PrivacyDraft>(EMPTY_PRIVACY_DRAFT);
  const [error, setError] = useState<string | null>(null);
  const { busy, run } = useGuardedAction();
  const heading = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const patch = privacyDraftPatch(draft);

  useEffect(() => {
    heading.current?.focus();
  }, []);

  function submit() {
    if (patch === null) {
      return;
    }
    run(async () => {
      setError(null);
      try {
        await onSave(patch);
      } catch (caught) {
        setError(describe(caught));
      }
    });
  }

  return createPortal(
    <div className="privacy-overlay">
      <div
        className="privacy-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <h2 id={titleId} ref={heading} tabIndex={-1}>
          Your privacy choices
        </h2>
        <p className="muted">
          Two questions before you start. You can change either answer later
          under Privacy, on the web or in the app.
        </p>
        <ChoiceFieldset
          choice="aiParse"
          value={draft.aiParse}
          disabled={busy}
          onChange={(allowed) => setDraft((d) => ({ ...d, aiParse: allowed }))}
        />
        <ChoiceFieldset
          choice="usageData"
          value={draft.usageData}
          disabled={busy}
          onChange={(allowed) => setDraft((d) => ({ ...d, usageData: allowed }))}
        />
        {error !== null && (
          <p className="error" role="alert">
            Your choices were not saved: {error}
          </p>
        )}
        <div className="privacy-actions">
          <button
            className="primary"
            disabled={patch === null || busy}
            onClick={submit}
          >
            {busy ? "Saving…" : "Continue"}
          </button>
          {patch === null && (
            <span className="muted">Choose Allow or Don't allow for both.</span>
          )}
          <button className="link" onClick={onSignOut}>
            Sign out
          </button>
        </div>
        <p className="muted">
          <PolicyLinks support={false} />
        </p>
      </div>
    </div>,
    document.body,
  );
}

/**
 * The Privacy screen: both choices, each saved the moment it changes, plus
 * the policy, support, and where deletion lives.
 */
export function PrivacyView({ privacy }: { privacy: PrivacyHandle }) {
  const { load, reload, save } = privacy;
  const { busy, run } = useGuardedAction();
  const [notice, setNotice] = useState<
    { kind: "saved"; text: string } | { kind: "error"; text: string } | null
  >(null);
  // The answer being saved, shown while the PATCH is out: the radios are
  // controlled by what the server holds, and without this a click snaps
  // back until the server answers. A refused save clears it, so the radio
  // returns to what is actually stored.
  const [pending, setPending] = useState<{
    key: PrivacyKey;
    allowed: boolean;
  } | null>(null);

  function shown(key: PrivacyKey, stored: boolean | null): boolean | null {
    return pending?.key === key ? pending.allowed : stored;
  }

  function change(key: PrivacyKey, allowed: boolean) {
    run(async () => {
      setNotice(null);
      setPending({ key, allowed });
      try {
        await save(privacyChangePatch(key, allowed));
        setNotice({
          kind: "saved",
          text: `Saved: ${CHOICE_COPY[key].title} - ${
            allowed ? "allowed" : "not allowed"
          }.`,
        });
      } catch (caught) {
        setNotice({
          kind: "error",
          text: `Not saved: ${describe(caught)}`,
        });
      } finally {
        setPending(null);
      }
    });
  }

  return (
    <section className="privacy-view">
      <h2>Privacy</h2>
      <p className="muted">
        These choices belong to your account, so they apply on the web and in
        the iPhone app alike. Change either one at any time.
      </p>

      {load.state === "loading" && (
        <p className="muted">Loading your privacy choices…</p>
      )}
      {load.state === "failed" && (
        <p className="error" role="alert">
          Your privacy choices could not be loaded: {load.detail}{" "}
          <button className="link" onClick={reload}>
            Try again
          </button>
        </p>
      )}
      {load.state === "ready" && (
        <>
          <ChoiceFieldset
            choice="aiParse"
            value={shown("aiParse", load.choices.aiParse)}
            disabled={busy}
            onChange={(allowed) => change("aiParse", allowed)}
          />
          <p className="muted privacy-note">
            Turning this off stops anything more being sent. Suggestions
            already made stay with their receipts until you delete the receipt
            or your account.
          </p>
          <ChoiceFieldset
            choice="usageData"
            value={shown("usageData", load.choices.usageData)}
            disabled={busy}
            onChange={(allowed) => change("usageData", allowed)}
          />
          <p
            className={notice?.kind === "error" ? "error" : "muted"}
            role="status"
            aria-live="polite"
          >
            {busy ? "Saving…" : notice?.text ?? ""}
          </p>
        </>
      )}

      <h3>More</h3>
      <ul className="privacy-more">
        <li>
          <PolicyLinks />
        </li>
        <li>
          To keep a copy of your records, run an export from Export. To delete
          your account and everything in it, use Delete account at the top of
          the page - it happens at once and cannot be undone.
        </li>
      </ul>
    </section>
  );
}
