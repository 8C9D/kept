import Foundation

/// The two public pages the app links to (release checklist 1.1,
/// 2026-12-01): the privacy policy, reachable before sign-in and after, and
/// the support page. Both are served by the web client's Pages deploy, not
/// by the API, so they are the same in every build configuration.
enum KeptLinks {
    static let privacyPolicy = parsed("https://keptapp.net/privacy/")
    static let support = parsed("https://keptapp.net/support/")

    private static func parsed(_ literal: String) -> URL {
        guard let url = URL(string: literal) else {
            // A hardcoded literal that fails to parse is a programmer
            // error, impossible to hit with real data (ServerConfig makes
            // the same call for its base URLs).
            preconditionFailure("Link literal failed to parse: \(literal)")
        }
        return url
    }
}
