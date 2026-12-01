import XCTest

/// The one-time privacy choices screen (2026-12-01), driven for real
/// through `PrivacyChoicesUITestHarness`: a full-screen cover that cannot
/// be swiped away, with no server behind it.
///
/// What it pins: nothing is preselected, Continue waits for both answers,
/// and Sign out is a way out of a screen that otherwise has none (review
/// finding, 2026-12-01).
@MainActor
final class PrivacyChoicesUITests: XCTestCase {
    private func launchChoicesScreen() -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-KeptUITestPrivacyChoices"]
        app.launch()
        return app
    }

    /// Continue sits below the fold on a 6.3-inch screen, and a Form is a
    /// collection view: a row never on screen does not exist to be read.
    private func scrollTo(_ element: XCUIElement, in app: XCUIApplication) -> XCUIElement {
        for _ in 0..<4 {
            if element.exists && element.isHittable { return element }
            app.swipeUp()
        }
        return element
    }

    func testNothingIsPreselectedAndContinueWaitsForBothAnswers() {
        let app = launchChoicesScreen()
        let aiAllow = app.buttons["privacy.aiParse.allow"]
        XCTAssertTrue(aiAllow.waitForExistence(timeout: 5))
        for identifier in ["privacy.aiParse.allow", "privacy.aiParse.decline"] {
            XCTAssertFalse(app.buttons[identifier].isSelected, "\(identifier) was preselected")
        }

        aiAllow.tap()
        XCTAssertTrue(aiAllow.isSelected)

        let usageDecline = scrollTo(app.buttons["privacy.usageData.decline"], in: app)
        XCTAssertFalse(usageDecline.isSelected, "usage data was preselected")
        XCTAssertFalse(app.buttons["privacy.usageData.allow"].isSelected, "usage data was preselected")

        let continueButton = scrollTo(app.buttons["privacy.continue"], in: app)
        XCTAssertTrue(continueButton.exists)
        XCTAssertFalse(continueButton.isEnabled, "Continue before both answers")

        usageDecline.tap()
        XCTAssertTrue(continueButton.isEnabled, "Continue stayed off with both answered")
    }

    func testSignOutIsAWayOutOfTheScreen() {
        let app = launchChoicesScreen()
        let signOut = app.buttons["privacy.signOut"]
        XCTAssertTrue(signOut.waitForExistence(timeout: 5), "the screen has no way out")
        XCTAssertTrue(signOut.isEnabled)

        signOut.tap()

        let state = app.staticTexts["harness.state"]
        XCTAssertTrue(state.waitForExistence(timeout: 5))
        XCTAssertEqual(state.label, "Signed out")
        XCTAssertFalse(app.buttons["privacy.continue"].exists, "the screen stayed up after Sign out")
    }
}
