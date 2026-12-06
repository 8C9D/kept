import XCTest
@testable import Kept

/// Formatting at the edge: integer cents to currency strings, ISO dates to
/// display dates. Locales are pinned - these tests assert exact renderings,
/// and the device's settings must not be able to change what they mean.
final class ReceiptFormatTests: XCTestCase {
    private let enCA = Locale(identifier: "en_CA")
    private let enUS = Locale(identifier: "en_US")

    // MARK: - Money

    func testFormatsCadInCanadianEnglish() {
        XCTAssertEqual(ReceiptFormat.money(cents: 11300, currency: "CAD", locale: enCA), "$113.00")
    }

    func testFormatsCentsOnlyAmounts() {
        XCTAssertEqual(ReceiptFormat.money(cents: 5, currency: "CAD", locale: enCA), "$0.05")
    }

    func testFormatsNegativeAmounts() {
        // Refunds are real receipts (the wave-2 export carries one); the
        // sign must survive formatting.
        XCTAssertEqual(ReceiptFormat.money(cents: -2925, currency: "CAD", locale: enCA), "-$29.25")
    }

    func testForeignCurrencyIsDistinguishable() {
        // A US receipt must not render identically to a CAD one in a
        // Canadian locale; the exact marker ("US$") is locale data, so the
        // assertion is on the distinction, not the spelling.
        let cad = ReceiptFormat.money(cents: 999, currency: "CAD", locale: enCA)
        let usd = ReceiptFormat.money(cents: 999, currency: "USD", locale: enCA)
        XCTAssertNotEqual(cad, usd)
    }

    func testZeroFormatsAsMoneyNotBlank() {
        // A zero-total receipt is legal; it must render as an amount.
        XCTAssertEqual(ReceiptFormat.money(cents: 0, currency: "CAD", locale: enCA), "$0.00")
    }

    // MARK: - Dates

    func testFormatsPurchaseDateForDisplay() {
        XCTAssertEqual(ReceiptFormat.purchaseDate("2026-01-14", locale: enUS), "Jan 14, 2026")
    }

    func testPurchaseDateIsNotShiftedByTimeZone() {
        // The classic off-by-one: UTC midnight rendered in a western zone
        // shows the previous day. The formatter pins UTC on both sides, so
        // the calendar date survives regardless of device zone.
        XCTAssertEqual(ReceiptFormat.purchaseDate("2026-01-01", locale: enUS), "Jan 1, 2026")
    }

    func testUnparseableDateFallsBackToTheRawValue() {
        XCTAssertEqual(ReceiptFormat.purchaseDate("not-a-date", locale: enUS), "not-a-date")
    }

    // MARK: - Today as a picker date

    // The "start from today" default the date-range sheet and the export
    // screen hand their pinned pickers. Every case injects the instant and
    // the zone, so none of them depends on when or where the suite runs,
    // and each asserts through `isoDate(fromPicker:)` - the day the pinned
    // picker shows and the day the app would send.

    func testTodayIsTheLocalDayInATorontoEvening() throws {
        // 20:00 in Toronto on December 4 is already 01:00 on the 5th in
        // UTC; reading today in UTC defaulted the pickers to tomorrow.
        let today = ReceiptFormat.todayPickerDate(
            now: try instant("2026-12-05T01:00:00Z"),
            deviceCalendar: try deviceCalendar(in: "America/Toronto")
        )
        XCTAssertEqual(ReceiptFormat.isoDate(fromPicker: today), "2026-12-04")
    }

    func testTodayInUtcIsTheUtcDay() throws {
        let today = ReceiptFormat.todayPickerDate(
            now: try instant("2026-12-05T01:00:00Z"),
            deviceCalendar: try deviceCalendar(in: "UTC")
        )
        XCTAssertEqual(ReceiptFormat.isoDate(fromPicker: today), "2026-12-05")
    }

    func testTodayIsTheLocalDayEastOfGreenwich() throws {
        // The mirror image: 05:00 on December 5 in Tokyo is still the 4th
        // in UTC, so a UTC reading would have defaulted to yesterday.
        let today = ReceiptFormat.todayPickerDate(
            now: try instant("2026-12-04T20:00:00Z"),
            deviceCalendar: try deviceCalendar(in: "Asia/Tokyo")
        )
        XCTAssertEqual(ReceiptFormat.isoDate(fromPicker: today), "2026-12-05")
    }

    private func instant(_ iso8601: String) throws -> Date {
        try XCTUnwrap(ISO8601DateFormatter().date(from: iso8601))
    }

    /// A stand-in for `Calendar.current` on a phone in `zone`.
    private func deviceCalendar(in zone: String) throws -> Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: zone))
        return calendar
    }

    // MARK: - API-syntax timestamps (moved from CaptureFlowModel in wave 5)

    func testCalendarDateUsesLocalDayInApiOrder() {
        // Expected value built through DateFormatter - an independent
        // implementation path from the Calendar components the code uses -
        // so a wrong calendar, zone, or component order fails the test.
        let instant = Date(timeIntervalSince1970: 1_775_000_000)
        let independent = DateFormatter()
        independent.locale = Locale(identifier: "en_US_POSIX")
        independent.timeZone = .current
        independent.dateFormat = "yyyy-MM-dd"
        XCTAssertEqual(ReceiptFormat.calendarDate(of: instant), independent.string(from: instant))
    }

    func testTimestampIsIso8601Utc() {
        // The other API-syntax string the client emits; the server's
        // schema requires an offset (Z counts).
        let instant = Date(timeIntervalSince1970: 1_775_000_000)
        let rendered = ReceiptFormat.timestamp(of: instant)
        XCTAssertNotNil(rendered.wholeMatch(of: #/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/#))
        XCTAssertEqual(ISO8601DateFormatter().date(from: rendered), instant)
    }
}
