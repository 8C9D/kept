import Foundation

/// The signed-in person's two privacy choices (2026-12-01,
/// `docs/DECISIONS.md`), as the server last confirmed them, and the two
/// gates they open.
///
/// **The server is the only source of truth.** Nothing is cached beyond
/// this object's memory, and no choice counts until a GET or a PATCH
/// response has carried it: a choice the person tapped but the server never
/// confirmed is not a choice. So the app starts every launch knowing
/// nothing, and "not loaded", "could not load" and "never asked" all leave
/// both gates closed:
///
/// - `aiParseAllowed` decides whether the capture screen asks the server
///   for its second opinion (`CaptureFlowModel.requestSecondOpinion`), which
///   is the call that sends receipt text on to Anthropic (Guideline
///   5.1.2(i): permission first).
/// - `usageDataAllowed` is pushed into `EventLogger.setRecordingAllowed`
///   every time the state changes (Guideline 5.1.1(ii)).
///
/// A closed gate never blocks capture itself, deliberately: capture is the
/// offline path, and a phone that cannot reach the server cannot learn the
/// choices either. With the gates closed nothing goes to Anthropic or into
/// the usage log, which is what the guidelines are about. What blocks
/// capture is `needsChoices` - the server saying the person has never been
/// asked - and Home sends Capture and Import to the choices screen instead.
///
/// Per person, not per phone (constraint 3's spirit): `clear()` runs on
/// every sign-out, so one account's yes can never open a gate for the next
/// account to sign in.
@MainActor
final class PrivacyChoicesStore: ObservableObject {
    enum LoadState: Equatable {
        case notLoaded
        case loading
        case loaded(PrivacyChoices)
        /// No choices are known, and this says why.
        case failed(String)
    }

    @Published private(set) var loadState: LoadState = .notLoaded {
        didSet { eventLogger.setRecordingAllowed(usageDataAllowed) }
    }
    /// A PATCH is on its way.
    @Published private(set) var isSaving = false
    /// Why the last PATCH did not take, when it did not. The choices shown
    /// are still the server's, unchanged.
    @Published private(set) var saveFailure: String?

    private let api: any KeptAPI
    private let eventLogger: EventLogger
    /// The revision an in-flight GET started under. A sign-out moves the
    /// revision on, so the next person's first read is never mistaken for a
    /// duplicate of the departed one's.
    private var refreshingRevision: Int?
    /// Bumped by every confirmed write and every sign-out, so an answer
    /// that was already on its way when either happened cannot land over
    /// it: a re-read sent before a PATCH can answer after it, and a GET for
    /// the person who just signed out can answer once the next one is in.
    private var revision = 0
    /// What the last failed save asked for, so Try again sends the same.
    private var failedRequest: (aiParse: Bool?, usageData: Bool?)?

    init(api: any KeptAPI, eventLogger: EventLogger) {
        self.api = api
        self.eventLogger = eventLogger
    }

    /// The choices the server has confirmed, when it has.
    var choices: PrivacyChoices? {
        if case .loaded(let choices) = loadState { return choices }
        return nil
    }

    /// Only a confirmed `true` opens this.
    var aiParseAllowed: Bool {
        choices?.aiParse == true
    }

    /// Only a confirmed `true` opens this.
    var usageDataAllowed: Bool {
        choices?.usageData == true
    }

    /// The server says at least one question has never been answered. False
    /// while nothing is known: an unanswered load is not a "never asked".
    var needsChoices: Bool {
        guard let choices else { return false }
        return !choices.isComplete
    }

    /// Whether a failed save is waiting for Try again.
    var canRetrySave: Bool {
        failedRequest != nil
    }

    // MARK: - Reading

    /// GET /api/me. Run when Home appears and whenever the app comes back
    /// to the foreground, which is also how a choice changed on the web
    /// reaches this phone.
    ///
    /// A re-read that fails keeps what the server already confirmed this
    /// session rather than closing gates over a network blip; one that
    /// fails with nothing confirmed says why.
    func refresh() async {
        let startedAt = revision
        guard refreshingRevision != startedAt else { return }
        refreshingRevision = startedAt
        defer {
            if refreshingRevision == startedAt {
                refreshingRevision = nil
            }
        }

        if choices == nil {
            loadState = .loading
        }
        do {
            let profile = try await api.fetchProfile()
            guard startedAt == revision else { return }
            guard let privacy = profile.privacy else {
                // A server from before the choices existed. It cannot
                // confirm anything, so nothing is open, and the choices
                // screen stays away: its Continue could only fail.
                loadState = .failed("This server doesn't record privacy choices yet.")
                return
            }
            loadState = .loaded(privacy)
            // The server's answer is now on screen, so an older "wasn't
            // saved" no longer describes anything; left up, it would also
            // keep the one-time screen from ever finishing.
            clearSaveFailure()
        } catch {
            guard startedAt == revision else { return }
            if choices == nil {
                loadState = .failed("Your privacy choices could not be loaded. \(error.localizedDescription)")
            }
        }
    }

    // MARK: - Writing

    /// PATCH /api/me with the given choices; nil leaves one as it is.
    /// Returns whether the server confirmed every choice that was sent.
    ///
    /// Nothing changes here until the response arrives, and then only to
    /// what the response says - never to what was asked for. A failure
    /// leaves the confirmed choices as they were and states why.
    @discardableResult
    func save(aiParse: Bool?, usageData: Bool?) async -> Bool {
        guard !isSaving else { return false }
        // Before the early return below too: a save with nothing in it is
        // a new attempt, and the last one's failure is not its answer.
        clearSaveFailure()
        guard aiParse != nil || usageData != nil else { return false }
        isSaving = true
        defer { isSaving = false }

        let startedAt = revision
        do {
            let profile = try await api.updatePrivacyChoices(
                aiParseAllowed: aiParse,
                usageDataAllowed: usageData
            )
            // Signed out while this was in flight: it was the previous
            // person's answer, and nothing here is theirs any more.
            guard startedAt == revision else { return false }
            guard let privacy = profile.privacy else {
                fail("This server doesn't record privacy choices yet.", aiParse: aiParse, usageData: usageData)
                return false
            }
            revision += 1
            loadState = .loaded(privacy)
            let confirmed = (aiParse == nil || privacy.aiParse == aiParse)
                && (usageData == nil || privacy.usageData == usageData)
            if !confirmed {
                // A 200 that does not carry what was sent. The screen shows
                // the server's answer; this says it is not the one asked for.
                fail("The server didn't keep that choice.", aiParse: aiParse, usageData: usageData)
            }
            return confirmed
        } catch {
            guard startedAt == revision else { return false }
            fail(error.localizedDescription, aiParse: aiParse, usageData: usageData)
            return false
        }
    }

    /// Sends the last failed save again.
    @discardableResult
    func retrySave() async -> Bool {
        guard let failedRequest else { return false }
        return await save(aiParse: failedRequest.aiParse, usageData: failedRequest.usageData)
    }

    /// The one-time screen's Continue (and its Try again): sends whichever
    /// answer differs from what the server already holds - so an answer
    /// given elsewhere keeps the moment it was given - and says whether the
    /// screen is done: both answers confirmed and nothing left to send.
    ///
    /// Nothing left to send counts as done, which matters after a failed
    /// save: if a re-read meanwhile brought the same answers back from the
    /// server, there is nothing to retry, and the screen must not wait on a
    /// save that will never run.
    func submitChoices(aiParse: Bool, usageData: Bool) async -> Bool {
        let confirmed = choices
        let aiParseChange = confirmed?.aiParse == aiParse ? nil : aiParse
        let usageDataChange = confirmed?.usageData == usageData ? nil : usageData
        if aiParseChange != nil || usageDataChange != nil {
            guard await save(aiParse: aiParseChange, usageData: usageDataChange) else { return false }
        } else {
            clearSaveFailure()
        }
        return choices?.isComplete == true
    }

    private func fail(_ reason: String, aiParse: Bool?, usageData: Bool?) {
        saveFailure = "Your choice wasn't saved. \(reason)"
        failedRequest = (aiParse, usageData)
    }

    private func clearSaveFailure() {
        saveFailure = nil
        failedRequest = nil
    }

    // MARK: - Signing out

    /// Forgets everything, closing both gates. Wired to every sign-out.
    /// Setting `loadState` is what closes the event logger's gate, which
    /// empties its queue and moves its generation on, so a batch of this
    /// person's still in flight is never put back for the next one.
    func clear() {
        revision += 1
        clearSaveFailure()
        loadState = .notLoaded
    }
}
