import SwiftUI

/// The capture journey, split by the wave-5 gate ratification:
///
/// - **One page**: scanner → on-device read → the §7.2 confirm screen,
///   right there, because confirming in the moment is the §1 success
///   test. Its Save is a durable disk write into the outbox (a confirmed
///   receipt; the upload happens behind Home), so nothing here ever waits
///   on the network. "Later" queues it pending instead.
/// - **A batch**: every page queues pending immediately and Home returns
///   at once; the stack is worked down through the confirm queue
///   afterwards (spec §6A).
struct CaptureFlowView: View {
    private enum Stage {
        case scanning
        case handlingPages
        /// The camera is off for Kept (2026-12-01): the scanner is never
        /// presented, and this says why.
        case cameraBlocked(String)
        /// The scanner itself failed before any page existed (2026-12-01).
        case scannerFailed(String)

        /// The scanner if the camera can be used, or the reason it cannot.
        /// Read every time the scanner would go up, Scan again included.
        static func scanningIfCameraAllowed() -> Stage {
            CameraPermission.currentBlockedMessage.map(Stage.cameraBlocked) ?? .scanning
        }
    }

    @StateObject private var captureModel: CaptureFlowModel
    /// The capture-time confirm offers whatever the last options fetch
    /// cached; this screen never asks for a fresh one (it is the offline
    /// path by design).
    @ObservedObject private var options: ReceiptOptionsStore
    private let eventLogger: EventLogger
    @State private var stage: Stage = .scanningIfCameraAllowed()

    /// Called on the way out; true when anything might have changed and
    /// Home should refresh its list.
    private let onFinished: (_ didChangeAnything: Bool) -> Void

    init(
        api: any KeptAPI,
        outbox: OutboxController,
        options: ReceiptOptionsStore,
        privacy: PrivacyChoicesStore,
        eventLogger: EventLogger,
        onFinished: @escaping (_ didChangeAnything: Bool) -> Void
    ) {
        _captureModel = StateObject(wrappedValue: CaptureFlowModel(
            outbox: outbox,
            recognizer: VisionReceiptTextRecognizer(),
            // The vendor heuristic's known-vendor pass reads the person's
            // own past names out of the same cached options this screen
            // already offers as pickable values (2026-09-01) - cached, so
            // still no network on the capture path.
            knownVendors: { [weak options] in options?.options.vendors ?? [] },
            // The server's second opinion (2026-09-01). Everything about
            // the screen still works with this returning nothing, forever:
            // see CaptureFlowModel.requestSecondOpinion.
            remoteParse: { ocrRawText, capturedAt in
                let result = try await api.parseReceiptText(ocrRawText: ocrRawText, capturedAt: capturedAt)
                return result.suggestions.asReceiptSuggestions
            },
            // Only on the person's confirmed yes (2026-12-01): this is the
            // call that sends receipt text on to Anthropic.
            allowsRemoteParse: { [weak privacy] in privacy?.aiParseAllowed ?? false }
        ))
        self.options = options
        self.eventLogger = eventLogger
        self.onFinished = onFinished
    }

    var body: some View {
        switch stage {
        case .scanning:
            DocumentScannerView { outcome in
                switch outcome {
                case .cancelled:
                    eventLogger.log(.captureCancelled)
                    onFinished(false)
                case .failed(let error):
                    // Shown, not swallowed (2026-12-01, checklist 1.5):
                    // leaving quietly made Capture look broken, with no
                    // hint why. A camera turned off since the check above
                    // gets the Settings screen; anything else is the
                    // scanner's own words and Scan again.
                    // Not `.captureCancelled` - the person did not choose
                    // this - but the vocabulary has no third outcome for
                    // "the scanner itself errored", and losing that
                    // distinction in telemetry is the accepted trade.
                    stage = CameraPermission.currentBlockedMessage.map(Stage.cameraBlocked)
                        ?? .scannerFailed(error.localizedDescription)
                case .encoding:
                    // Off the scanner straight away: "Reading receipt…"
                    // covers the encode as well as the read, and a tap on
                    // Save never sits on a frozen camera.
                    stage = .handlingPages
                case .scanned(let scan):
                    eventLogger.log(.captureCompleted, count: scan.pages.count)
                    Task {
                        await captureModel.savePages(scan.pages, scanFailureNote: scan.failureNote)
                    }
                }
            }
            .ignoresSafeArea()
            .onAppear {
                eventLogger.log(.captureStarted)
            }

        case .handlingPages:
            pagesBody

        case .cameraBlocked(let message):
            // Nothing was scanned, so Home has nothing to refresh.
            CameraBlockedView(message: message) {
                onFinished(false)
            }

        case .scannerFailed(let message):
            ScanFailedView(title: "The scanner stopped", message: message) {
                stage = .scanningIfCameraAllowed()
            } onCancel: {
                onFinished(false)
            }
        }
    }

    @ViewBuilder
    private var pagesBody: some View {
        switch captureModel.phase {
        case .choosingPageMode(let pageCount):
            ScannedPagesChoiceView(pageCount: pageCount, note: captureModel.scanFailureNote) {
                Task { await captureModel.saveScannedPagesAsSeparateReceipts() }
            } onOneReceipt: {
                Task { await captureModel.saveScannedPagesAsOneReceipt() }
            }

        case .idle, .reading:
            VStack(spacing: 12) {
                ProgressView()
                Text("Reading receipt…")
                    .font(.headline)
                Text("On this device - no connection needed.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

        case .confirming(let confirmModel):
            NavigationStack {
                ConfirmReceiptView(
                    model: confirmModel,
                    options: options,
                    eventLogger: eventLogger,
                    onSaved: {
                        // The saveAction already queued the confirmed
                        // receipt durably; straight back to Home, no
                        // success modal (§10A.1).
                        captureModel.finishSingleCapture()
                    },
                    onSetAside: {
                        await captureModel.setAsideSingleCapture()
                    }
                )
            }
            .interactiveDismissDisabled()

        case .saving:
            VStack(spacing: 12) {
                ProgressView()
                if case .saving(let pageNumber, let pageCount) = captureModel.phase {
                    Text("Saving receipt \(pageNumber) of \(pageCount)…")
                        .font(.headline)
                }
                Text("Saved on this phone; uploads on its own.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

        case .failed(let message):
            failedBody(message)

        case .scanFailed(let message):
            ScanFailedView(title: "Nothing was saved", message: message) {
                captureModel.discardFailedScan()
                stage = .scanningIfCameraAllowed()
            } onCancel: {
                // Nothing changed, so Home has nothing to refresh.
                onFinished(false)
            }

        case .saved:
            // Straight back to Home - the receipts are safe in the outbox,
            // and no success modal, ever (§10A.1).
            Color.clear.onAppear {
                onFinished(true)
            }
        }
    }

    private func failedBody(_ message: String) -> some View {
        VStack(spacing: 12) {
            Label("Save failed", systemImage: "exclamationmark.triangle")
                .font(.headline)
            Text(message)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Button("Try again") {
                Task { await captureModel.retry() }
            }
            .buttonStyle(.borderedProminent)
            Button("Give up on the rest") {
                // Pages already saved are queued in the outbox and shown
                // on Home; finishing here loses only the unsaved scans -
                // and the paper is still in hand.
                onFinished(true)
            }
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// A scan that produced no usable page at all (2026-10-31), for the two
/// flows that scan. Its own screen rather than either flow's failure screen,
/// because those offer Try again, which resumes work - and with no page to
/// resume it could only report that nothing had been done, successfully.
/// What helps is the camera, so that is what is offered.
struct ScanFailedView: View {
    let title: String
    let message: String
    let onScanAgain: () -> Void
    let onCancel: () -> Void

    init(
        title: String,
        message: String,
        onScanAgain: @escaping () -> Void,
        onCancel: @escaping () -> Void
    ) {
        self.title = title
        self.message = message
        self.onScanAgain = onScanAgain
        self.onCancel = onCancel
    }

    var body: some View {
        VStack(spacing: 12) {
            Label(title, systemImage: "exclamationmark.triangle")
                .font(.headline)
            Text(message)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Button("Scan again", action: onScanAgain)
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier("scan.again")
            Button("Cancel", role: .cancel, action: onCancel)
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// The question a multi-page scanning session has to answer before either
/// path can start (2026-09-01, the owner's decision): N separate receipts -
/// the backlog case this app was built for - or one receipt with N pages.
///
/// The scanner cannot tell them apart, and guessing either way is
/// destructive: "separate" splits a folio into halves that each look like
/// a receipt with a missing total, and "one" silently swallows a stack of
/// eighty into a single row. So the one person who knows is asked, once.
///
/// Deliberately a SCREEN rather than a `confirmationDialog`: a dialog
/// always offers Cancel, and there is no honest cancel here. The pages are
/// scanned, unsaved, and the paper may already be back in a pocket - every
/// way out of this has to end with them queued (wave-5 kickoff §1: a scan
/// is never lost to a tap).
///
/// Its own type rather than a branch inside the flow above so it can be
/// laid out and looked at without a camera; the simulator has neither one
/// nor a way to present `VNDocumentCameraViewController` at all.
struct ScannedPagesChoiceView: View {
    let pageCount: Int
    /// A page of this scan that could not be kept (2026-10-31). Said here
    /// because a batch goes straight back to Home from this screen: it is
    /// the last place the person is looking at this scan.
    let note: String?
    let onSeparateReceipts: () -> Void
    let onOneReceipt: () -> Void

    init(
        pageCount: Int,
        note: String? = nil,
        onSeparateReceipts: @escaping () -> Void,
        onOneReceipt: @escaping () -> Void
    ) {
        self.pageCount = pageCount
        self.note = note
        self.onSeparateReceipts = onSeparateReceipts
        self.onOneReceipt = onOneReceipt
    }

    var body: some View {
        VStack(spacing: 16) {
            Image(systemName: "doc.on.doc")
                .font(.largeTitle)
                .foregroundStyle(.secondary)
            Text("\(pageCount) pages scanned")
                .font(.headline)
            Text("A stack scanned back to back is several receipts. A folio or a bill that ran onto a second sheet is one.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            if let note {
                Label(note, systemImage: "exclamationmark.triangle")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            Button(action: onSeparateReceipts) {
                Text("Save as \(pageCount) separate receipts")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .accessibilityIdentifier("pages.separate")
            Button(action: onOneReceipt) {
                Text("One receipt with \(pageCount) pages")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.bordered)
            .accessibilityIdentifier("pages.oneReceipt")
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
