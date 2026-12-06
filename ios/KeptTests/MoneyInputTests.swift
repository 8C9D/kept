import XCTest
@testable import Kept

final class MoneyInputTests: XCTestCase {
    func testParsesPlainAndDecoratedAmounts() {
        XCTAssertEqual(MoneyInput.parse("45.20"), .cents(4520))
        XCTAssertEqual(MoneyInput.parse("45"), .cents(4500))
        XCTAssertEqual(MoneyInput.parse("45.2"), .cents(4520))
        XCTAssertEqual(MoneyInput.parse("$1,234.56"), .cents(123456))
        XCTAssertEqual(MoneyInput.parse(" 0.05 "), .cents(5))
    }

    func testBlankIsAbsentAndGarbageIsInvalid() {
        XCTAssertEqual(MoneyInput.parse(""), .empty)
        XCTAssertEqual(MoneyInput.parse("   "), .empty)
        XCTAssertEqual(MoneyInput.parse("abc"), .invalid)
        XCTAssertEqual(MoneyInput.parse("12.345"), .invalid)
        XCTAssertEqual(MoneyInput.parse("12."), .invalid)
    }

    func testNegativeAmountsParseBecauseRefundsAreReceipts() {
        XCTAssertEqual(MoneyInput.parse("-5.00"), .cents(-500))
        XCTAssertEqual(MoneyInput.parse("-$45.20"), .cents(-4520))
    }

    func testAmountsTooLargeForCentsAreInvalidNotACrash() {
        // Int.max dollars fits Int but overflows the cents scale-up; a
        // trap here would crash the confirm screen mid-queue.
        // `.outOfRange` since 2026-10-31 rather than `.invalid`: these are
        // well-formed amounts, and the form now says what is wrong with
        // them. The property under test is unchanged - no trap.
        XCTAssertEqual(MoneyInput.parse("9223372036854775807.00"), .outOfRange)
        XCTAssertEqual(MoneyInput.parse("999999999999999999999"), .outOfRange)
    }

    func testRoundTripsWithFieldText() {
        XCTAssertEqual(MoneyInput.text(fromCents: 4520), "45.20")
        XCTAssertEqual(MoneyInput.text(fromCents: 5), "0.05")
        XCTAssertEqual(MoneyInput.parse(MoneyInput.text(fromCents: 123456)), .cents(123456))
        // A refund prefill must not block its own confirmation.
        XCTAssertEqual(MoneyInput.parse(MoneyInput.text(fromCents: -4520)), .cents(-4520))
    }
}

/// The two things 2026-10-31 added to what a money box accepts, and the
/// line it had to keep. `MoneyInputTests` above holds the older rules.
final class MoneyInputSeparatorAndBoundTests: XCTestCase {
    // MARK: - A comma as the decimal separator

    /// How French Canadian writes money. Rejecting it left the box
    /// unreadable and the cents unsaved.
    func testACommaIsADecimalSeparatorWhereItCanOnlyBeOne() {
        XCTAssertEqual(MoneyInput.parse("12,50"), .cents(1250))
        XCTAssertEqual(MoneyInput.parse("12,5"), .cents(1250))
        XCTAssertEqual(MoneyInput.parse("0,05"), .cents(5))
        XCTAssertEqual(MoneyInput.parse("1234,56"), .cents(123456))
        XCTAssertEqual(MoneyInput.parse("-45,20"), .cents(-4520))
        XCTAssertEqual(MoneyInput.parse("$12,50"), .cents(1250))
        XCTAssertEqual(MoneyInput.parse(" 12,50 "), .cents(1250))
    }

    /// Three digits after a comma is thousands, as it has always been: a
    /// comma cannot introduce three decimals of money.
    func testACommaBeforeThreeDigitsIsStillThousands() {
        XCTAssertEqual(MoneyInput.parse("1,234"), .cents(123400))
        XCTAssertEqual(MoneyInput.parse("12,345"), .cents(1234500))
        XCTAssertEqual(MoneyInput.parse("1,234,567"), .cents(123456700))
        XCTAssertEqual(MoneyInput.parse("$1,234.56"), .cents(123456))
        XCTAssertEqual(MoneyInput.parse("1,234.50"), .cents(123450))
    }

    /// Two separators that disagree, or a shape neither reading fits, are
    /// not guessed at.
    func testAmbiguousSeparatorsAreRefused() {
        XCTAssertEqual(MoneyInput.parse("1.234,50"), .invalid)
        XCTAssertEqual(MoneyInput.parse("1,234,56"), .invalid)
        XCTAssertEqual(MoneyInput.parse("12,50.00"), .invalid)
        XCTAssertEqual(MoneyInput.parse("1,2,3"), .invalid)
        XCTAssertEqual(MoneyInput.parse(",50"), .invalid)
        XCTAssertEqual(MoneyInput.parse("12,5678"), .invalid)
    }

    /// Mid-keystroke, the same state `12.` is, and the tracking rule's
    /// suspension covers it for the same reason.
    func testATrailingCommaIsMidKeystroke() {
        XCTAssertEqual(MoneyInput.parse("12,"), .invalid)
        XCTAssertEqual(MoneyInput.parse("12."), .invalid)
    }

    // MARK: - The server's bound

    func testTheBoundIsTheServersInt4() {
        XCTAssertEqual(MoneyInput.parse("21474836.47"), .cents(2_147_483_647))
        XCTAssertEqual(MoneyInput.parse("21474836.48"), .outOfRange)
        XCTAssertEqual(MoneyInput.parse("-21474836.48"), .cents(-2_147_483_648))
        XCTAssertEqual(MoneyInput.parse("-21474836.49"), .outOfRange)
    }

    func testTheOutOfRangeReadingIsTheSameWhicheverSeparator() {
        XCTAssertEqual(MoneyInput.parse("99999999.00"), .outOfRange)
        XCTAssertEqual(MoneyInput.parse("99999999,00"), .outOfRange)
        XCTAssertEqual(MoneyInput.parse("99,999,999.00"), .outOfRange)
    }

    func testBothUnusableStatesReadAsUnusable() {
        XCTAssertTrue(MoneyInput.invalid.isUnusable)
        XCTAssertTrue(MoneyInput.outOfRange.isUnusable)
        XCTAssertFalse(MoneyInput.empty.isUnusable)
        XCTAssertFalse(MoneyInput.cents(0).isUnusable)
    }

    // MARK: - The sign toggle

    func testTogglingTheSign() {
        XCTAssertEqual(MoneyInput.togglingSign(of: "45.20"), "-45.20")
        XCTAssertEqual(MoneyInput.togglingSign(of: "-45.20"), "45.20")
        XCTAssertEqual(MoneyInput.togglingSign(of: "$45.20"), "-$45.20")
        XCTAssertEqual(MoneyInput.togglingSign(of: "12,50"), "-12,50")
        XCTAssertEqual(MoneyInput.togglingSign(of: ""), "-")
        XCTAssertEqual(MoneyInput.togglingSign(of: "-"), "")
    }

    /// Every result has to be something the parser reads as the same
    /// amount, negated - the toggle is no use otherwise.
    func testWhatTheToggleProducesParses() {
        for text in ["45.20", "12,50", "$45.20", "1,234.56"] {
            guard case .cents(let positive) = MoneyInput.parse(text) else {
                return XCTFail("\(text) did not parse")
            }
            XCTAssertEqual(MoneyInput.parse(MoneyInput.togglingSign(of: text)), .cents(-positive), text)
        }
    }
}
