import Foundation

/// How many times a `@Sendable` stub ran - for asserting that a call did
/// NOT happen, which a closure that only records arguments cannot say once
/// it is handed to a nonisolated task.
actor Counter {
    private(set) var value = 0

    func increment() {
        value += 1
    }
}
