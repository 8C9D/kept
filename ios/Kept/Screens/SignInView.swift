import AuthenticationServices
import SwiftUI

/// One Sign in with Apple button, per spec §7.1. The completion goes
/// straight to SessionController; nothing is decided here.
struct SignInView: View {
    @EnvironmentObject private var session: SessionController
    @Environment(\.colorScheme) private var colorScheme
    #if DEBUG
    @State private var showServerSettings = false
    #endif

    var body: some View {
        VStack(spacing: 16) {
            Spacer()

            Image(systemName: "doc.text.viewfinder")
                .font(.system(size: 56))
                .foregroundStyle(.tint)
            Text("Kept")
                .font(.largeTitle.bold())
            Text("Capture a receipt once. Never think about it again.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)

            Spacer()

            if let message = session.signInMessage {
                Text(message)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .multilineTextAlignment(.center)
            }

            SignInWithAppleButton(.signIn) { request in
                // Name and email arrive only on the very first
                // authorization; the name is passed to the backend, which
                // stores it nullable for the same reason (spec §5).
                request.requestedScopes = [.fullName, .email]
            } onCompletion: { result in
                Task { await session.handleSignInWithApple(result) }
            }
            .signInWithAppleButtonStyle(colorScheme == .dark ? .white : .black)
            .frame(height: 50)
            .disabled(session.state == .signingIn)
            .overlay {
                if session.state == .signingIn {
                    ProgressView()
                }
            }

            // Before an account exists, too (Guideline 5.1.1(i), release
            // checklist 1.1). In every build: this is the shipped one.
            Link("Privacy policy", destination: KeptLinks.privacyPolicy)
                .font(.footnote)
                .accessibilityIdentifier("signIn.privacyPolicy")

            // Development only. A shipped build reaches exactly one
            // address (see ServerEnvironment); a control that redirects an
            // installed app - and the bearer token it sends - has no place
            // behind an unlisted link anyone can install from.
            #if DEBUG
            Button("Server settings") {
                showServerSettings = true
            }
            .font(.footnote)
            #endif
        }
        .padding(24)
        #if DEBUG
        .sheet(isPresented: $showServerSettings) {
            ServerSettingsView()
        }
        #endif
    }
}
