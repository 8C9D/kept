import SwiftUI

/// The words of the two privacy questions, in one place so the one-time
/// screen and the Privacy screen cannot say different things (2026-12-01;
/// the facts are the shared contract's, and the web client says the same).
enum PrivacyCopy {
    static let aiParseTitle = "Suggestions from Anthropic's AI"
    /// ⚠ "and amounts" is load-bearing. The AI's amounts reach every
    /// receipt: on a photographed one the capture screen offers them as
    /// one-tap chips (`ConfirmReceiptModel.applyServerSuggestions`), and on
    /// one imported from a PDF they are the only amounts there are - nothing
    /// on the device or the server reads them from the text
    /// (server/src/domain/mergedSuggestions.ts, the `pdf-text` rule). It
    /// feeds every date suggestion too. Two earlier drafts understated this.
    static let aiParseExplanation = "To suggest receipt details - the vendor, payment method, date and amounts - Kept can send the text read from your receipt and the date you captured it to Anthropic, a US company that runs the Claude AI model. Your receipt images and anything you type are never sent. If you don't allow it, nothing is sent and you fill in those details yourself."

    static let usageDataTitle = "Usage data"
    static let usageDataExplanation = "Kept can record which screens and fields you use (never what you type) to see which parts of the app work. It is linked to your account and deleted with it."
}

/// One question: a title, what it means, and two explicit answers. Neither
/// answer is drawn as chosen until `selection` says so - nil shows two
/// equal, unchosen buttons, which is what "nothing preselected" looks like.
///
/// Buttons rather than a segmented `Picker`: a picker has no honest way to
/// show "neither yet", and a `Toggle` has no third state at all.
struct PrivacyChoiceSection: View {
    let title: String
    let explanation: String
    let selection: Bool?
    let isDisabled: Bool
    /// The prefix of the two buttons' accessibility identifiers.
    let identifier: String
    let onSelect: (Bool) -> Void

    var body: some View {
        Section {
            Text(explanation)
                .font(.callout)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 12) {
                answer("Allow", value: true, suffix: "allow")
                answer("Don't allow", value: false, suffix: "decline")
            }
            .disabled(isDisabled)
        } header: {
            Text(title)
        }
    }

    /// An explicit button style on each, never the default: in a `Form`
    /// row, default-styled buttons share one tap target, and a tap anywhere
    /// would fire both answers.
    @ViewBuilder
    private func answer(_ label: String, value: Bool, suffix: String) -> some View {
        let isSelected = selection == value
        let button = Button {
            onSelect(value)
        } label: {
            // Not a `Label`: inside a Form a label's icon takes the list's
            // tint, which drew the chosen answer's mark blue on its own blue
            // button - invisible. One explicit colour for mark and text.
            HStack(spacing: 6) {
                Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                    // The Selected trait below says this to VoiceOver.
                    .accessibilityHidden(true)
                Text(label)
            }
            .frame(maxWidth: .infinity)
            .foregroundStyle(isSelected ? AnyShapeStyle(.white) : AnyShapeStyle(.tint))
        }
        .accessibilityIdentifier("\(identifier).\(suffix)")
        .accessibilityAddTraits(isSelected ? .isSelected : [])

        if isSelected {
            button.buttonStyle(.borderedProminent)
        } else {
            button.buttonStyle(.bordered)
        }
    }
}

/// The one-time "Your privacy choices" screen (2026-12-01): shown after
/// sign-in whenever the server says either question has never been
/// answered, and before any capture or import can start (Home routes both
/// here while `needsChoices` holds).
///
/// Nothing is preselected and Continue waits for both answers. What a
/// person picks here is only a draft until the PATCH comes back: the screen
/// closes on the server's confirmation, never on the tap.
///
/// It cannot be swiped away, so it carries its own way out: Sign out, the
/// same act as the menu's. Without it a server that kept refusing the save
/// would leave the person with no move at all.
struct PrivacyChoicesView: View {
    @ObservedObject var store: PrivacyChoicesStore
    /// Called once the server has confirmed both answers.
    let onFinished: () -> Void
    /// The menu's Sign out (`SessionController.signOut`).
    let onSignOut: () -> Void

    @State private var aiParse: Bool?
    @State private var usageData: Bool?

    init(
        store: PrivacyChoicesStore,
        onSignOut: @escaping () -> Void,
        onFinished: @escaping () -> Void
    ) {
        self.store = store
        self.onSignOut = onSignOut
        self.onFinished = onFinished
        // A question already answered elsewhere (the web, say) shows that
        // answer: it is the person's own, not a default of this screen's.
        _aiParse = State(initialValue: store.choices?.aiParse)
        _usageData = State(initialValue: store.choices?.usageData)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("Choose for each. You can change either later in More, then Privacy.")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }

                PrivacyChoiceSection(
                    title: PrivacyCopy.aiParseTitle,
                    explanation: PrivacyCopy.aiParseExplanation,
                    selection: aiParse,
                    isDisabled: store.isSaving,
                    identifier: "privacy.aiParse"
                ) { aiParse = $0 }

                PrivacyChoiceSection(
                    title: PrivacyCopy.usageDataTitle,
                    explanation: PrivacyCopy.usageDataExplanation,
                    selection: usageData,
                    isDisabled: store.isSaving,
                    identifier: "privacy.usageData"
                ) { usageData = $0 }

                Section {
                    if let failure = store.saveFailure {
                        Label(failure, systemImage: "exclamationmark.triangle")
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                    Button {
                        Task { await continueTapped() }
                    } label: {
                        HStack(spacing: 8) {
                            if store.isSaving {
                                ProgressView()
                            }
                            // A failed save is retried by the same button,
                            // and says so.
                            Text(store.saveFailure == nil ? "Continue" : "Try again")
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(aiParse == nil || usageData == nil || store.isSaving)
                    .accessibilityIdentifier("privacy.continue")
                } footer: {
                    Link("Privacy policy", destination: KeptLinks.privacyPolicy)
                        .font(.footnote)
                        .padding(.top, 8)
                }
            }
            .navigationTitle("Your privacy choices")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    // Never disabled, a save in flight included: a save
                    // that hangs is one of the things this is a way out of,
                    // and the store discards an answer that lands after a
                    // sign-out.
                    Button("Sign out", role: .destructive, action: onSignOut)
                        .accessibilityIdentifier("privacy.signOut")
                }
            }
        }
    }

    /// The store decides what to send and whether that finished the job
    /// (`PrivacyChoicesStore.submitChoices`); this only closes the screen.
    private func continueTapped() async {
        guard let aiParse, let usageData else { return }
        if await store.submitChoices(aiParse: aiParse, usageData: usageData) {
            onFinished()
        }
    }
}

/// The Privacy screen in Home's More menu (2026-12-01): both choices,
/// changeable at any time, plus the privacy policy and support pages.
///
/// Each tap is its own PATCH, and the buttons show only what the server has
/// confirmed - a tap that fails leaves the old answer showing and says why.
struct PrivacySettingsView: View {
    @ObservedObject var store: PrivacyChoicesStore

    var body: some View {
        Form {
            switch store.loadState {
            case .notLoaded, .loading:
                Section {
                    CenteredProgressRow(label: "Loading your choices")
                }
            case .failed(let message):
                Section {
                    Label(message, systemImage: "exclamationmark.triangle")
                        .font(.footnote)
                    Button("Try again") {
                        Task { await store.refresh() }
                    }
                }
            case .loaded(let choices):
                PrivacyChoiceSection(
                    title: PrivacyCopy.aiParseTitle,
                    explanation: PrivacyCopy.aiParseExplanation,
                    selection: choices.aiParse,
                    isDisabled: store.isSaving,
                    identifier: "privacy.aiParse"
                ) { value in
                    Task { await store.save(aiParse: value, usageData: nil) }
                }

                PrivacyChoiceSection(
                    title: PrivacyCopy.usageDataTitle,
                    explanation: PrivacyCopy.usageDataExplanation,
                    selection: choices.usageData,
                    isDisabled: store.isSaving,
                    identifier: "privacy.usageData"
                ) { value in
                    Task { await store.save(aiParse: nil, usageData: value) }
                }

                if store.isSaving || store.saveFailure != nil {
                    Section {
                        if store.isSaving {
                            CenteredProgressRow(label: "Saving")
                        } else if let failure = store.saveFailure {
                            Label(failure, systemImage: "exclamationmark.triangle")
                                .font(.footnote)
                                .foregroundStyle(.red)
                            if store.canRetrySave {
                                Button("Try again") {
                                    Task { await store.retrySave() }
                                }
                            }
                        }
                    }
                }
            }

            Section {
                Link("Privacy policy", destination: KeptLinks.privacyPolicy)
                Link("Support", destination: KeptLinks.support)
            }
        }
        .navigationTitle("Privacy")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            await store.refresh()
        }
    }
}
