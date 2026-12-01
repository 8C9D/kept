import XCTest
@testable import Kept

/// The two privacy choices (2026-12-01). What this suite pins:
///
/// - only a choice the server confirmed opens a gate, and only `true`;
/// - not loaded, could not load, never asked and declined all keep both
///   gates closed, and the usage-data gate is what the event logger obeys;
/// - "never asked" is only ever the server's answer, not a failed load;
/// - a save changes nothing until the server answers, and then only to
///   what it answered;
/// - a sign-out forgets everything, including an answer still in flight.
@MainActor
final class PrivacyChoicesStoreTests: XCTestCase {
    private var api: StubKeptAPI!
    private var logger: EventLogger!
    private var store: PrivacyChoicesStore!

    override func setUp() async throws {
        try await super.setUp()
        api = StubKeptAPI()
        logger = EventLogger(api: api, flushThreshold: 1000)
        store = PrivacyChoicesStore(api: api, eventLogger: logger)
    }

    private func profile(aiParse: Bool?, usageData: Bool?) -> Profile {
        Fixtures.profile(privacy: PrivacyChoices(aiParse: aiParse, usageData: usageData))
    }

    // MARK: - Before anything is known

    func testANewStoreKnowsNothingAndOpensNothing() {
        XCTAssertEqual(store.loadState, .notLoaded)
        XCTAssertFalse(store.aiParseAllowed)
        XCTAssertFalse(store.usageDataAllowed)
        XCTAssertFalse(store.needsChoices, "not knowing is not the same as never asked")
        XCTAssertFalse(logger.isRecordingAllowed)
    }

    // MARK: - Reading

    func testAnUnansweredAccountNeedsChoicesAndOpensNothing() async {
        api.fetchProfileHandler = { self.profile(aiParse: nil, usageData: nil) }

        await store.refresh()

        XCTAssertTrue(store.needsChoices)
        XCTAssertFalse(store.aiParseAllowed)
        XCTAssertFalse(store.usageDataAllowed)
        XCTAssertFalse(logger.isRecordingAllowed)
    }

    func testHalfAnsweredStillNeedsChoices() async {
        api.fetchProfileHandler = { self.profile(aiParse: true, usageData: nil) }

        await store.refresh()

        XCTAssertTrue(store.needsChoices)
        XCTAssertTrue(store.aiParseAllowed, "the answered half is still the person's answer")
        XCTAssertFalse(store.usageDataAllowed)
    }

    func testConfirmedYesesOpenBothGates() async {
        api.fetchProfileHandler = { self.profile(aiParse: true, usageData: true) }

        await store.refresh()

        XCTAssertFalse(store.needsChoices)
        XCTAssertTrue(store.aiParseAllowed)
        XCTAssertTrue(store.usageDataAllowed)
        XCTAssertTrue(logger.isRecordingAllowed)
    }

    func testDeclinedKeepsBothGatesClosed() async {
        api.fetchProfileHandler = { self.profile(aiParse: false, usageData: false) }

        await store.refresh()

        XCTAssertFalse(store.needsChoices)
        XCTAssertFalse(store.aiParseAllowed)
        XCTAssertFalse(store.usageDataAllowed)
        XCTAssertFalse(logger.isRecordingAllowed)
    }

    /// Offline at launch: nothing is known, so nothing opens - and the
    /// choices screen does not appear either, because a failed load is not
    /// the server saying "never asked". Capture stays available offline.
    func testAFailedFirstLoadSaysWhyAndNeitherOpensNorAsks() async {
        api.fetchProfileHandler = { throw APIError.network(URLError(.notConnectedToInternet)) }

        await store.refresh()

        guard case .failed(let message) = store.loadState else {
            return XCTFail("expected failed, got \(store.loadState)")
        }
        XCTAssertTrue(message.contains("could not be loaded"), message)
        XCTAssertFalse(store.needsChoices)
        XCTAssertFalse(store.aiParseAllowed)
        XCTAssertFalse(logger.isRecordingAllowed)
    }

    /// A re-read that fails keeps what the server already confirmed.
    func testAFailedReReadKeepsTheConfirmedChoices() async {
        api.fetchProfileHandler = { self.profile(aiParse: true, usageData: true) }
        await store.refresh()

        api.fetchProfileHandler = { throw APIError.network(URLError(.timedOut)) }
        await store.refresh()

        XCTAssertEqual(store.choices, PrivacyChoices(aiParse: true, usageData: true))
        XCTAssertTrue(logger.isRecordingAllowed)
    }

    /// A choice withdrawn on the web reaches the phone on the next read,
    /// and the logger drops what it was holding.
    func testAReReadThatWithdrawsUsageDataClosesTheLogger() async {
        api.fetchProfileHandler = { self.profile(aiParse: true, usageData: true) }
        await store.refresh()
        logger.log(.captureStarted)

        api.fetchProfileHandler = { self.profile(aiParse: true, usageData: false) }
        await store.refresh()
        logger.setRecordingAllowed(true)
        await logger.flush()

        XCTAssertTrue(api.postEventsCalls.isEmpty, "an event queued before the withdrawal was sent")
    }

    /// A server from before the choices existed confirms nothing: both
    /// gates closed, and no choices screen whose Continue could only fail.
    func testAServerWithoutPrivacyConfirmsNothing() async {
        api.fetchProfileHandler = { Fixtures.profile(privacy: nil) }

        await store.refresh()

        guard case .failed = store.loadState else {
            return XCTFail("expected failed, got \(store.loadState)")
        }
        XCTAssertFalse(store.needsChoices)
        XCTAssertFalse(store.aiParseAllowed)
    }

    // MARK: - Writing

    func testASaveAppliesOnlyWhatTheServerConfirmed() async {
        api.fetchProfileHandler = { self.profile(aiParse: nil, usageData: nil) }
        await store.refresh()
        api.updatePrivacyChoicesHandler = { aiParse, usageData in
            self.profile(aiParse: aiParse, usageData: usageData)
        }

        let saved = await store.save(aiParse: true, usageData: false)

        XCTAssertTrue(saved)
        XCTAssertEqual(api.updatePrivacyChoicesCalls.count, 1)
        XCTAssertEqual(api.updatePrivacyChoicesCalls.first?.aiParseAllowed, true)
        XCTAssertEqual(api.updatePrivacyChoicesCalls.first?.usageDataAllowed, false)
        XCTAssertEqual(store.choices, PrivacyChoices(aiParse: true, usageData: false))
        XCTAssertFalse(store.needsChoices)
        XCTAssertTrue(store.aiParseAllowed)
        XCTAssertFalse(logger.isRecordingAllowed)
        XCTAssertNil(store.saveFailure)
    }

    /// Nothing changes while the PATCH is out: a tap is not a choice.
    func testNothingOpensWhileASaveIsInFlight() async {
        api.fetchProfileHandler = { self.profile(aiParse: nil, usageData: nil) }
        await store.refresh()
        let gate = Gate()
        api.updatePrivacyChoicesHandler = { aiParse, usageData in
            await gate.wait()
            return self.profile(aiParse: aiParse, usageData: usageData)
        }

        let saving = Task { await store.save(aiParse: true, usageData: true) }
        while !(await gate.hasWaiters) {
            await Task.yield()
        }
        XCTAssertTrue(store.isSaving)
        XCTAssertFalse(store.aiParseAllowed, "a choice opened before the server confirmed it")
        XCTAssertFalse(logger.isRecordingAllowed)

        await gate.open()
        _ = await saving.value
        XCTAssertTrue(store.aiParseAllowed)
        XCTAssertTrue(logger.isRecordingAllowed)
        XCTAssertFalse(store.isSaving)
    }

    func testAFailedSaveChangesNothingSaysWhyAndCanBeRetried() async {
        api.fetchProfileHandler = { self.profile(aiParse: true, usageData: true) }
        await store.refresh()
        api.updatePrivacyChoicesHandler = { _, _ in
            throw APIError.network(URLError(.notConnectedToInternet))
        }

        let saved = await store.save(aiParse: false, usageData: nil)

        XCTAssertFalse(saved)
        XCTAssertEqual(store.choices, PrivacyChoices(aiParse: true, usageData: true), "the old answer stands")
        let failure = try? XCTUnwrap(store.saveFailure)
        XCTAssertTrue(failure?.hasPrefix("Your choice wasn't saved.") == true, failure ?? "no message")
        XCTAssertTrue(store.canRetrySave)

        // Try again sends the same request.
        api.updatePrivacyChoicesHandler = { aiParse, usageData in
            self.profile(aiParse: aiParse ?? true, usageData: usageData ?? true)
        }
        let retried = await store.retrySave()

        XCTAssertTrue(retried)
        XCTAssertEqual(api.updatePrivacyChoicesCalls.last?.aiParseAllowed, false)
        XCTAssertNil(api.updatePrivacyChoicesCalls.last?.usageDataAllowed)
        XCTAssertEqual(store.choices, PrivacyChoices(aiParse: false, usageData: true))
        XCTAssertNil(store.saveFailure)
        XCTAssertFalse(store.canRetrySave)
    }

    /// A 200 that does not carry what was sent: the screen shows the
    /// server's answer, and the store says it is not the one asked for.
    func testASaveTheServerDidNotKeepIsReportedAsNotSaved() async {
        api.fetchProfileHandler = { self.profile(aiParse: nil, usageData: nil) }
        await store.refresh()
        api.updatePrivacyChoicesHandler = { _, _ in self.profile(aiParse: nil, usageData: nil) }

        let saved = await store.save(aiParse: true, usageData: true)

        XCTAssertFalse(saved)
        XCTAssertNotNil(store.saveFailure)
        XCTAssertFalse(store.aiParseAllowed)
        XCTAssertTrue(store.needsChoices)
    }

    func testASaveWithNothingInItSendsNothing() async {
        let saved = await store.save(aiParse: nil, usageData: nil)

        XCTAssertFalse(saved)
        XCTAssertTrue(api.updatePrivacyChoicesCalls.isEmpty)
    }

    // MARK: - The stale failure (review finding, 2026-12-01)

    /// Sets up the trap: a failed Continue on an unanswered account.
    /// Returns what Continue said.
    @discardableResult
    private func failASave() async -> Bool {
        api.fetchProfileHandler = { self.profile(aiParse: nil, usageData: nil) }
        await store.refresh()
        api.updatePrivacyChoicesHandler = { _, _ in throw APIError.network(URLError(.timedOut)) }
        let finished = await store.submitChoices(aiParse: true, usageData: true)
        XCTAssertNotNil(store.saveFailure, "precondition: the save failed")
        return finished
    }

    /// A re-read that brings answers back is the server's word, and an
    /// older "wasn't saved" no longer describes anything.
    func testASuccessfulReReadClearsAnOldFailure() async {
        await failASave()

        api.fetchProfileHandler = { self.profile(aiParse: true, usageData: true) }
        await store.refresh()

        XCTAssertNil(store.saveFailure)
        XCTAssertFalse(store.canRetrySave)
    }

    /// A save with nothing in it is still a new attempt.
    func testASaveWithNothingInItClearsAnOldFailure() async {
        await failASave()

        _ = await store.save(aiParse: nil, usageData: nil)

        XCTAssertNil(store.saveFailure)
    }

    /// The trap itself: the save failed, the answers then arrived anyway
    /// (the server had them, or the web set them), and Try again has
    /// nothing to send. The screen is done; it must not wait on a save that
    /// will never run.
    func testTryAgainFinishesWhenTheServerAlreadyHoldsTheAnswers() async {
        await failASave()
        api.fetchProfileHandler = { self.profile(aiParse: true, usageData: true) }
        await store.refresh()
        let patchesSoFar = api.updatePrivacyChoicesCalls.count

        let finished = await store.submitChoices(aiParse: true, usageData: true)

        XCTAssertTrue(finished)
        XCTAssertEqual(api.updatePrivacyChoicesCalls.count, patchesSoFar, "nothing was left to send")
        XCTAssertNil(store.saveFailure)
    }

    /// The same, without the re-read in between: a failure still standing
    /// when nothing is left to send is cleared, not left to block.
    func testNothingLeftToSendFinishesEvenWithAFailureShowing() async {
        api.fetchProfileHandler = { self.profile(aiParse: false, usageData: true) }
        await store.refresh()
        api.updatePrivacyChoicesHandler = { _, _ in throw APIError.network(URLError(.timedOut)) }
        _ = await store.save(aiParse: true, usageData: nil)
        XCTAssertNotNil(store.saveFailure)

        let finished = await store.submitChoices(aiParse: false, usageData: true)

        XCTAssertTrue(finished)
        XCTAssertNil(store.saveFailure)
    }

    /// Continue sends only what differs from what the server holds, and
    /// finishes on the server's confirmation.
    func testContinueSendsOnlyTheChangedAnswerAndFinishesOnConfirmation() async {
        api.fetchProfileHandler = { self.profile(aiParse: true, usageData: nil) }
        await store.refresh()
        api.updatePrivacyChoicesHandler = { aiParse, usageData in
            self.profile(aiParse: aiParse ?? true, usageData: usageData)
        }

        let finished = await store.submitChoices(aiParse: true, usageData: false)

        XCTAssertTrue(finished)
        XCTAssertEqual(api.updatePrivacyChoicesCalls.count, 1)
        XCTAssertNil(api.updatePrivacyChoicesCalls.first?.aiParseAllowed, "the answer already held was re-sent")
        XCTAssertEqual(api.updatePrivacyChoicesCalls.first?.usageDataAllowed, false)
    }

    func testContinueDoesNotFinishWhenTheSaveFails() async {
        let finished = await failASave()

        XCTAssertFalse(finished)
        XCTAssertTrue(store.needsChoices)
    }

    /// A re-read sent before a save can answer after it; it must not put
    /// the old answer back.
    func testAReReadOverlappingASaveCannotUndoIt() async {
        api.fetchProfileHandler = { self.profile(aiParse: true, usageData: true) }
        await store.refresh()

        let gate = Gate()
        api.fetchProfileHandler = {
            await gate.wait()
            return self.profile(aiParse: true, usageData: true)
        }
        let reading = Task { await store.refresh() }
        while !(await gate.hasWaiters) {
            await Task.yield()
        }

        api.updatePrivacyChoicesHandler = { _, _ in self.profile(aiParse: false, usageData: true) }
        await store.save(aiParse: false, usageData: nil)
        await gate.open()
        await reading.value

        XCTAssertFalse(store.aiParseAllowed, "a stale read reopened a withdrawn choice")
    }

    // MARK: - Signing out

    func testClearForgetsEverythingAndClosesBothGates() async {
        api.fetchProfileHandler = { self.profile(aiParse: true, usageData: true) }
        await store.refresh()
        logger.log(.captureStarted)

        store.clear()

        XCTAssertEqual(store.loadState, .notLoaded)
        XCTAssertFalse(store.aiParseAllowed)
        XCTAssertFalse(logger.isRecordingAllowed)
        logger.setRecordingAllowed(true)
        await logger.flush()
        XCTAssertTrue(api.postEventsCalls.isEmpty, "the departed account's events were sent")
    }

    /// The departed person's read, answering after the sign-out, does not
    /// land - and does not stop the next person's first read either.
    func testAReadInFlightAcrossASignOutIsDiscarded() async {
        let gate = Gate()
        api.fetchProfileHandler = {
            await gate.wait()
            return self.profile(aiParse: true, usageData: true)
        }
        let departed = Task { await store.refresh() }
        while !(await gate.hasWaiters) {
            await Task.yield()
        }

        store.clear()
        api.fetchProfileHandler = { self.profile(aiParse: false, usageData: false) }
        await store.refresh()
        XCTAssertEqual(store.choices, PrivacyChoices(aiParse: false, usageData: false))

        await gate.open()
        await departed.value
        XCTAssertEqual(
            store.choices,
            PrivacyChoices(aiParse: false, usageData: false),
            "the previous account's yes landed on the next account"
        )
        XCTAssertFalse(logger.isRecordingAllowed)
    }
}
