import { useCallback, useEffect, useRef, useState } from "react";
import type { KeptApi } from "../api.js";
import type { UploadGate } from "../privacy.js";
import { LatestRequest } from "../requests.js";
import {
  settleQueuedFile,
  uploadOne,
  type QueuedFile,
  type UploadOutcome,
} from "../upload.js";
import { useGuardedAction } from "../useGuardedAction.js";

/**
 * Spec §6A consequence 2: the email backlog is a folder of PDFs on a
 * laptop, so the web client takes a multi-file drop and each file becomes
 * its own pending receipt - the same create path as capture, no camera
 * code. Nothing is asked before the drop: the receipts land pending and
 * every field is confirmed in the confirm queue, with the image beside it.
 *
 * 2026-09-01: a dropped PDF now has its text layer read in the browser
 * first, so the receipts it creates arrive with suggestions rather than ten
 * empty boxes (upload.ts). That is why the outcome line below says what
 * happened to the text as well as to the receipt - "created" alone would
 * leave "the parsers had nothing to work with" indistinguishable from
 * "they did", which is the difference between a confirm that takes five
 * seconds and one that takes a minute.
 */

export interface UploadQueueHandle {
  queue: readonly QueuedFile[];
  busy: boolean;
  handleFiles: (files: File[]) => void;
}

/**
 * The batch and its results, held at the top of the app rather than in the
 * screen below (2026-10), the same placement `useReceiptOptions` has and for
 * a sharper reason: a backlog drop runs for minutes, people go and look at
 * something else meanwhile, and App renders one view at a time. In the view,
 * leaving unmounted the only record of what had failed while the loop kept
 * running with nothing to report to - and coming back showed an empty screen
 * that happily took a second batch alongside the first.
 *
 * Cleared with the session, so one person's filenames never outlive it, and
 * a batch still running then stops at the next file: it holds the old
 * session's `KeptApi`, and a sign-out should mean uploading stops.
 */
export function useUploadQueue(
  api: KeptApi | null,
  onChanged: () => void,
): UploadQueueHandle {
  const [queue, setQueue] = useState<readonly QueuedFile[]>([]);
  const { busy, run } = useGuardedAction();
  const nextId = useRef(0);
  const session = useRef(new LatestRequest());

  useEffect(() => {
    session.current.begin();
    setQueue([]);
  }, [api]);

  const handleFiles = useCallback(
    (files: File[]) => {
      if (api === null || files.length === 0) {
        return;
      }
      const ticket = session.current.current();
      run(async () => {
        const entries = files.map((file) => ({
          id: (nextId.current += 1),
          file,
        }));
        setQueue((q) => [
          ...q,
          ...entries.map(({ id, file }) => ({
            id,
            name: file.name,
            outcome: "uploading" as const,
          })),
        ]);
        // One at a time, in the order dropped: parallel uploads would race
        // the duplicate-image constraint on identical files within one drop,
        // and a backlog import is not latency-sensitive.
        for (const { id, file } of entries) {
          if (!session.current.isLatest(ticket)) {
            return;
          }
          const outcome = await uploadOne(
            api,
            { name: file.name, type: file.type, bytes: () => file.arrayBuffer() },
            new Date(),
          );
          setQueue((q) => settleQueuedFile(q, id, outcome));
          if (outcome.state === "created") {
            onChanged();
          }
        }
      });
    },
    [api, onChanged, run],
  );

  return { queue, busy, handleFiles };
}

/**
 * `gate` (2026-12-01): an upload creates receipts whose text the server may
 * send to Anthropic, so the drop zone exists only once the person's privacy
 * choices are loaded and made (privacy.ts's `uploadGate`). `aiSuggestions`
 * is whether they allowed that - it decides what this screen promises about
 * suggestions, because with it off a PDF's fields arrive empty: no parser of
 * this client's or the server's reads amounts out of PDF text without the
 * model.
 */
export function UploadView({
  uploads,
  gate,
  aiSuggestions,
  onRetryPrivacy,
}: {
  uploads: UploadQueueHandle;
  gate: UploadGate;
  aiSuggestions: boolean;
  onRetryPrivacy: () => void;
}) {
  const { queue, busy, handleFiles } = uploads;
  const created = queue.filter((f) => isOutcome(f, "created")).length;

  return (
    <section className="upload-view">
      <h2>Upload the backlog</h2>
      <p className="muted">
        Drop emailed PDFs or photos; each becomes a pending receipt to work
        through in the confirm queue.{" "}
        {aiSuggestions
          ? "A PDF with a text layer is read here in the browser, and its " +
            "text goes to Anthropic's AI for suggestions, so its vendor, " +
            "date and amounts are usually suggested for you by the time you " +
            "get to it - they are still suggestions, and nothing is saved " +
            "until you confirm."
          : "Suggestions from Anthropic's AI are off (see Privacy), so " +
            "nothing is suggested for an upload - you fill in its fields " +
            "when you confirm."}{" "}
        The purchase date is set to today - correct it when you confirm.
      </p>

      {gate.state === "open" ? (
        <Dropzone busy={busy} onFiles={handleFiles} />
      ) : (
        <UploadGateNotice gate={gate} onRetry={onRetryPrivacy} />
      )}

      {queue.length > 0 && (
        <>
          <p>
            {created} of {queue.length} became receipts.
          </p>
          <ul className="upload-queue">
            {queue.map((file) => (
              <li key={file.id} className={outcomeClass(file)}>
                <span className="filename">{file.name}</span>
                <span>{outcomeText(file)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function Dropzone({
  busy,
  onFiles,
}: {
  busy: boolean;
  onFiles: (files: File[]) => void;
}) {
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  return (
    <div
      className={`dropzone ${dragging ? "dragging" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        onFiles([...e.dataTransfer.files]);
      }}
    >
      <p>
        Drop JPEG, PNG or PDF files here, or{" "}
        <button
          className="link"
          onClick={() => fileInput.current?.click()}
          disabled={busy}
        >
          choose files
        </button>
        .
      </p>
      <input
        ref={fileInput}
        type="file"
        multiple
        accept="image/jpeg,image/png,application/pdf"
        hidden
        onChange={(e) => {
          onFiles([...(e.target.files ?? [])]);
          e.target.value = "";
        }}
      />
    </div>
  );
}

/**
 * In the drop zone's place until the privacy choices are known and made.
 * A failed load says so and offers the retry; it never falls back to an
 * open drop zone, because not knowing the choice is not having it.
 */
function UploadGateNotice({
  gate,
  onRetry,
}: {
  gate: Exclude<UploadGate, { state: "open" }>;
  onRetry: () => void;
}) {
  switch (gate.state) {
    case "waiting":
      return <p className="empty-state">Checking your privacy choices…</p>;
    case "undecided":
      return (
        <p className="empty-state">
          Make your privacy choices first, then drop files here.
        </p>
      );
    case "failed":
      return (
        <p className="error" role="alert">
          Uploading waits until your privacy choices load: {gate.detail}{" "}
          <button className="link" onClick={onRetry}>
            Try again
          </button>
        </p>
      );
  }
}

function isOutcome(file: QueuedFile, state: string): boolean {
  return file.outcome !== "uploading" && file.outcome.state === state;
}

function outcomeClass(file: QueuedFile): string {
  if (file.outcome === "uploading") {
    return "uploading";
  }
  return file.outcome.state;
}

function outcomeText(file: QueuedFile): string {
  const outcome = file.outcome;
  if (outcome === "uploading") {
    return "uploading…";
  }
  switch (outcome.state) {
    case "created":
      return `pending receipt created${pdfTextText(outcome.pdfText)}`;
    case "duplicate":
      // Round 4 §2.2's forward constraint: a duplicate here is a fact to
      // show the person, never counted as saved.
      return "already uploaded - an identical file is attached to one of your receipts";
    case "unsupported":
      return outcome.detail;
    case "failed":
      return `failed: ${outcome.detail}`;
  }
}

/**
 * The PDF half of a created file's outcome (2026-09-01). Every branch here
 * describes a receipt that EXISTS - the difference is only what the confirm
 * queue will have to work with - so none of them reads as a failure, and
 * the two that leave the fields empty say so in the words a person can act
 * on: type them.
 */
function pdfTextText(pdfText: Extract<UploadOutcome, { state: "created" }>["pdfText"]): string {
  if (pdfText === null) {
    // An image: this client runs no OCR of its own, so there was never
    // text to have an outcome about.
    return "";
  }
  switch (pdfText.state) {
    case "extracted":
      return ` - text extracted, ${pdfText.lines} ${
        pdfText.lines === 1 ? "line" : "lines"
      }${pdfText.truncated ? " (truncated at the size limit)" : ""}`;
    case "no-text-layer":
      return " - no text layer, type the fields";
    case "unreadable":
      return ` - couldn't read the PDF text (${pdfText.detail}), type the fields`;
  }
}
