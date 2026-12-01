import AVFoundation
import SwiftUI
import UIKit

/// Whether the document scanner can be offered right now (release checklist
/// 1.5, 2026-12-01), read before every presentation of it - Capture, and
/// Add a page / Replace image.
///
/// `VNDocumentCameraViewController` does not explain a refused camera: it
/// opens onto black, or fails, and the app used to close that failure
/// silently, so a person who once tapped Don't Allow saw Capture do nothing
/// and had no way to learn why. Asked first, the answer is a screen that
/// says what is wrong and opens Settings.
///
/// Not-yet-asked is `.available` on purpose: presenting the scanner is
/// what makes iOS ask, and asking is what should happen.
enum CameraPermission: Equatable {
    case available
    /// The person turned the camera off for Kept.
    case denied
    /// Something above the person turned it off - Screen Time, a device
    /// management profile.
    case restricted

    init(status: AVAuthorizationStatus) {
        switch status {
        case .authorized, .notDetermined:
            self = .available
        case .denied:
            self = .denied
        case .restricted:
            self = .restricted
        @unknown default:
            // A state this build does not know. Let the scanner try: if it
            // fails, its failure is now shown rather than swallowed.
            self = .available
        }
    }

    /// The camera's state as iOS reports it this moment.
    static func current() -> CameraPermission {
        CameraPermission(status: AVCaptureDevice.authorizationStatus(for: .video))
    }

    /// Why the scanner cannot go up this moment, or nil when it can - what
    /// both scanning flows read before presenting it, and again when it
    /// fails, since a camera turned off mid-flow is the likeliest cause.
    static var currentBlockedMessage: String? {
        current().blockedMessage
    }

    /// What to tell the person, or nil when the scanner can go ahead.
    var blockedMessage: String? {
        switch self {
        case .available:
            return nil
        case .denied:
            return "Camera access for Kept is turned off. To scan receipts, turn on Camera for Kept in Settings."
        case .restricted:
            return "Camera access is restricted on this iPhone, for example by Screen Time or a management profile. Settings may let you change it."
        }
    }
}

/// Why a scanning flow is showing something other than the scanner
/// (2026-12-01): the camera is off for Kept, or the scanner itself failed
/// before any page existed. Shared by Capture and Add a page / Replace
/// image, which both scan.
enum ScannerUnavailable: Equatable {
    case cameraBlocked(String)
    case failed(String)

    /// Before presenting the scanner: the camera's reason not to, or nil
    /// to go ahead.
    static func beforeScanning() -> ScannerUnavailable? {
        CameraPermission.currentBlockedMessage.map(ScannerUnavailable.cameraBlocked)
    }

    /// After the scanner failed: the camera screen when the camera has been
    /// turned off - the likeliest cause - and the scanner's own words
    /// otherwise. Shown, never swallowed: leaving quietly made the button
    /// look broken.
    static func afterFailure(_ error: Error) -> ScannerUnavailable {
        beforeScanning() ?? .failed(error.localizedDescription)
    }
}

/// The stage of a flow that starts by scanning. Each flow has its own
/// stages after the scan; these two it shares, and with them the rule for
/// which comes first.
protocol ScanningFlowStage {
    static var scanning: Self { get }
    static func unavailable(_ reason: ScannerUnavailable) -> Self
}

extension ScanningFlowStage {
    /// The scanner if the camera can be used, or the reason it cannot. Read
    /// every time the scanner would go up, Scan again included.
    static func scanningIfCameraAllowed() -> Self {
        ScannerUnavailable.beforeScanning().map(Self.unavailable) ?? Self.scanning
    }

    static func afterScannerFailure(_ error: Error) -> Self {
        Self.unavailable(.afterFailure(error))
    }
}

/// What stands in for the scanner, for either reason.
struct ScannerUnavailableView: View {
    let reason: ScannerUnavailable
    /// The flow's own words for "it failed".
    let failureTitle: String
    let onScanAgain: () -> Void
    let onCancel: () -> Void

    var body: some View {
        switch reason {
        case .cameraBlocked(let message):
            CameraBlockedView(message: message, onCancel: onCancel)
        case .failed(let message):
            ScanFailedView(title: failureTitle, message: message, onScanAgain: onScanAgain, onCancel: onCancel)
        }
    }
}

/// What Capture and Add a page show instead of the scanner when the camera
/// is off for Kept: the reason, a way to Settings, and a way back.
struct CameraBlockedView: View {
    let message: String
    let onCancel: () -> Void

    var body: some View {
        VStack(spacing: 12) {
            Label("Kept can't use the camera", systemImage: "camera")
                .font(.headline)
            Text(message)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            if let settings = URL(string: UIApplication.openSettingsURLString) {
                Link("Open Settings", destination: settings)
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("camera.openSettings")
            }
            Button("Cancel", role: .cancel, action: onCancel)
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
