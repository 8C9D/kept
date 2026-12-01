#if DEBUG
import SwiftUI

/// Boots straight into the one-time privacy choices screen for the UI test
/// (2026-12-01), presented the way Home presents it: a full-screen cover
/// that cannot be swiped away.
///
/// No server and no session. The store never loads, so both questions open
/// unanswered - the state a new account meets - and the test never taps
/// Continue, which would need a server. Sign out here closes the cover and
/// says so, which is what the test checks: the screen has a way out.
///
/// Reached only via `-KeptUITestPrivacyChoices` in the launch arguments, and
/// compiled out of shipped builds.
struct PrivacyChoicesUITestHarness: View {
    @StateObject private var store: PrivacyChoicesStore
    @State private var isPresented = true
    @State private var signedOut = false

    init(api: any KeptAPI, eventLogger: EventLogger) {
        _store = StateObject(wrappedValue: PrivacyChoicesStore(api: api, eventLogger: eventLogger))
    }

    static var isRequested: Bool {
        ProcessInfo.processInfo.arguments.contains("-KeptUITestPrivacyChoices")
    }

    var body: some View {
        Text(signedOut ? "Signed out" : "Behind the cover")
            .accessibilityIdentifier("harness.state")
            .fullScreenCover(isPresented: $isPresented) {
                PrivacyChoicesView(
                    store: store,
                    onSignOut: {
                        signedOut = true
                        isPresented = false
                    },
                    onFinished: { isPresented = false }
                )
                .interactiveDismissDisabled()
            }
    }
}
#endif
