import AVFoundation
import UIKit
import XCTest
@testable import Kept

/// Release checklist 1.5 (2026-12-01): what each camera authorization
/// state means for the scanner. The screen itself needs a device - the
/// simulator has no camera and cannot present the scanner at all - so the
/// decision is pinned here and the screen is rendered in
/// ScreenRenderingTests.
@MainActor
final class CameraPermissionTests: XCTestCase {
    func testAuthorizedAndNotYetAskedBothGoToTheScanner() {
        XCTAssertEqual(CameraPermission(status: .authorized), .available)
        // Presenting the scanner is what makes iOS ask.
        XCTAssertEqual(CameraPermission(status: .notDetermined), .available)
        XCTAssertNil(CameraPermission.available.blockedMessage)
    }

    func testDeniedSaysToTurnTheCameraOnInSettings() throws {
        let permission = CameraPermission(status: .denied)
        XCTAssertEqual(permission, .denied)
        let message = try XCTUnwrap(permission.blockedMessage)
        XCTAssertTrue(message.contains("Settings"), message)
    }

    func testRestrictedSaysWhoTurnedItOff() throws {
        let permission = CameraPermission(status: .restricted)
        XCTAssertEqual(permission, .restricted)
        let message = try XCTUnwrap(permission.blockedMessage)
        XCTAssertTrue(message.contains("restricted"), message)
    }

    /// The Settings URL the Open Settings button links to parses.
    func testTheSettingsURLParses() {
        XCTAssertNotNil(URL(string: UIApplication.openSettingsURLString))
    }
}
