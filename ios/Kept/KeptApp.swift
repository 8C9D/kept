import SwiftUI

/// The composition root: every dependency constructed once, wired here,
/// and handed down as a value - the same shape as the backend's createApp
/// (server/src/app.ts), where nothing inside reads global state.
///
/// It is a single @StateObject-held object rather than loose lets in
/// KeptApp.init because SwiftUI may re-run an App's initializer while
/// keeping the first @StateObject instance: dependencies built as plain
/// stored properties would then be rebuilt and wired to a controller no
/// view observes. One root object means the whole graph lives and dies
/// together. (Wave-3 reviewer finding.)
@MainActor
final class AppEnvironment: ObservableObject {
    let serverConfig: ServerConfig
    let api: APIClient
    let session: SessionController
    let outbox: OutboxController
    let receiptOptions: ReceiptOptionsStore
    let eventLogger: EventLogger
    let privacy: PrivacyChoicesStore

    init() {
        let serverConfig = ServerConfig(defaults: .standard)
        let tokenStore = KeychainSessionTokenStore()
        let rejectionRelay = SessionRejectionRelay()
        let api = APIClient(
            // A static UserDefaults read, not a capture of serverConfig:
            // the client is Sendable and runs on any task, while the
            // config object belongs to the UI (see ServerConfig).
            baseURL: { ServerConfig.currentBaseURL(defaults: .standard) },
            transport: URLSessionTransport(),
            tokenStore: tokenStore,
            rejectionRelay: rejectionRelay
        )
        // Behavioural telemetry (2026-08-28). Its own
        // ConnectivityMonitor/BackgroundContinuation instances, separate
        // from the outbox's below: both are cheap, stateless wrappers
        // (NWPathMonitor, UIApplication background-task tokens), and nothing
        // about sharing them would simplify anything - each type already
        // owns exactly the lifecycle it needs.
        let eventLogger = EventLogger(
            api: api,
            connectivity: NetworkPathConnectivityMonitor(),
            backgroundContinuation: AppBackgroundContinuation()
        )
        // The two privacy choices (2026-12-01). It opens and closes the
        // logger above, which records nothing until the server confirms a
        // yes; the capture screen reads its other gate.
        let privacy = PrivacyChoicesStore(api: api, eventLogger: eventLogger)
        let session = SessionController(
            api: api,
            tokenStore: tokenStore,
            // Account deletion re-authorizes with Apple for a code the
            // server can revoke; nothing else in the app uses this.
            reauthorization: AppleIDReauthorization(),
            eventLogger: eventLogger
        )
        // Built before the outbox so the drain's vendor heuristic can read
        // the live list rather than only the disk cache (2026-09-01).
        let receiptOptions = ReceiptOptionsStore(api: api, defaults: .standard)
        let outbox = OutboxController(
            store: FileOutboxStore(),
            api: api,
            recognizer: VisionReceiptTextRecognizer(),
            tokenStore: tokenStore,
            connectivity: NetworkPathConnectivityMonitor(),
            backgroundContinuation: AppBackgroundContinuation(),
            // Weak, and read at parse time: the store outlives nothing here,
            // but a closure holding it strongly would tie the queue's
            // lifetime to a suggestions cache. An empty list is a fine
            // answer - the geometric heuristic decides alone.
            knownVendors: { [weak receiptOptions] in receiptOptions?.options.vendors ?? [] }
        )

        // Wired after construction because the pieces reference each other:
        // the client reports rejected sessions to the controller it was
        // built before, and a fresh sign-in wakes the queue that may have
        // been waiting out an expired session (kickoff §3). Weak captures
        // keep the graph cycle-free.
        rejectionRelay.onSessionRejected = { [weak session] in
            session?.handleSessionRejected()
        }
        session.onSignedIn = { [weak outbox] in
            outbox?.externalTrigger()
        }
        session.onSignedOut = { [weak outbox, weak receiptOptions, weak privacy] in
            outbox?.sessionDidEnd()
            // One person's categories and payment methods must not become
            // another's suggestions on a shared phone (constraint 4).
            receiptOptions?.clear()
            // Nor one person's yes another's: both gates close, and the
            // next account's choices are read fresh.
            privacy?.clear()
        }
        // Fires before the sign-out above: the queue's own copies of the
        // deleted account's receipts go with the account.
        session.onAccountDeleted = { [weak outbox, weak receiptOptions] userId in
            receiptOptions?.clear()
            Task { await outbox?.discardAll(ownedBy: userId) }
        }

        self.serverConfig = serverConfig
        self.api = api
        self.session = session
        self.outbox = outbox
        self.receiptOptions = receiptOptions
        self.eventLogger = eventLogger
        self.privacy = privacy

        Task { await outbox.start() }
    }
}

@main
struct KeptApp: App {
    @StateObject private var environment = AppEnvironment()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView(
                api: environment.api,
                options: environment.receiptOptions,
                privacy: environment.privacy,
                eventLogger: environment.eventLogger
            )
                .environmentObject(environment.session)
                .environmentObject(environment.serverConfig)
                .environmentObject(environment.outbox)
                // Foregrounding is the outbox's main drain trigger (wave-5
                // decision: uploads run while the app is up, and the
                // keychain stays WhenUnlocked).
                .onChange(of: scenePhase) { _, phase in
                    if phase == .active {
                        // First: a session recovered here is what the drain
                        // below needs to have anything to do.
                        environment.session.retrySavedSessionIfUnread()
                        environment.outbox.externalTrigger()
                        // A choice changed on the web reaches this phone
                        // here, and a load that failed offline is retried.
                        if environment.session.state == .signedIn {
                            Task { await environment.privacy.refresh() }
                        }
                    } else if phase == .background {
                        // The telemetry queue's other flush trigger
                        // (2026-08-28), alongside its own size threshold
                        // and connectivity return: give a queue that has
                        // not yet crossed the threshold its shot at
                        // reaching the server before the app goes idle,
                        // inside the background grant EventLogger already
                        // asks for.
                        environment.eventLogger.flushForBackgrounding()
                    }
                }
        }
    }
}
