import SwiftUI

/// The one switch between the signed-out and signed-in worlds. When
/// SessionController's state changes - a sign-in, a sign-out, a rejected
/// session mid-request - this is where the whole UI follows.
struct RootView: View {
    @EnvironmentObject private var session: SessionController
    let api: APIClient
    let options: ReceiptOptionsStore
    let privacy: PrivacyChoicesStore
    let eventLogger: EventLogger

    var body: some View {
        #if DEBUG
        if KeyboardExitUITestHarness.isRequested {
            KeyboardExitUITestHarness(api: api, eventLogger: eventLogger)
        } else if PrivacyChoicesUITestHarness.isRequested {
            PrivacyChoicesUITestHarness(api: api, eventLogger: eventLogger)
        } else {
            signedInOrOut
        }
        #else
        signedInOrOut
        #endif
    }

    @ViewBuilder
    private var signedInOrOut: some View {
        switch session.state {
        case .signedOut, .signingIn:
            SignInView()
        case .signedIn:
            HomeView(api: api, options: options, privacy: privacy, eventLogger: eventLogger)
                // Home appearing is both moments the choices have to be
                // learned: a fresh sign-in and a launch with a saved
                // session (2026-12-01). Foregrounding re-reads them too
                // (KeptApp).
                .task {
                    await privacy.refresh()
                }
        }
    }
}
