import XCTest
@testable import Kept

/// Release checklist 1.7 (2026-12-01): a phone set to the Japanese or
/// Buddhist calendar must still produce ISO (Gregorian) dates for the
/// capture day, the date parser's "not after the capture" bound, and the
/// export defaults.
///
/// `Calendar.current` cannot be swapped inside a running test process, so
/// each computation takes the device calendar as a parameter, defaulting to
/// `.current` in the app, and these tests hand it a Japanese or Buddhist
/// one. Before the fix every one of these read the device calendar's own
/// year: 8 (Reiwa) or 2569 (B.E.) for 2026.
final class NonGregorianCalendarTests: XCTestCase {
    /// 2026-03-31T23:33:20Z: still the 31st in Toronto, already 1 April in
    /// Tokyo, so the zone has to come from the device calendar too.
    private let instant = Date(timeIntervalSince1970: 1_775_000_000)

    private func deviceCalendar(_ identifier: Calendar.Identifier, zone: String) throws -> Calendar {
        var calendar = Calendar(identifier: identifier)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: zone))
        return calendar
    }

    /// The precondition that makes the rest worth having: these calendars
    /// really do disagree with Gregorian about the year.
    func testTheStandInCalendarsDisagreeAboutTheYear() throws {
        let japanese = try deviceCalendar(.japanese, zone: "America/Toronto")
        let buddhist = try deviceCalendar(.buddhist, zone: "America/Toronto")
        XCTAssertEqual(japanese.component(.year, from: instant), 8)
        XCTAssertEqual(buddhist.component(.year, from: instant), 2569)
    }

    // MARK: - Capture day (ReceiptFormat.calendarDate)

    func testCaptureDayIsGregorianOnAJapaneseCalendarPhone() throws {
        let japanese = try deviceCalendar(.japanese, zone: "America/Toronto")
        XCTAssertEqual(ReceiptFormat.calendarDate(of: instant, deviceCalendar: japanese), "2026-03-31")
    }

    func testCaptureDayIsGregorianOnABuddhistCalendarPhone() throws {
        let buddhist = try deviceCalendar(.buddhist, zone: "America/Toronto")
        XCTAssertEqual(ReceiptFormat.calendarDate(of: instant, deviceCalendar: buddhist), "2026-03-31")
    }

    /// The device's zone still decides which day it is.
    func testCaptureDayStillFollowsTheDeviceTimeZone() throws {
        let tokyo = try deviceCalendar(.japanese, zone: "Asia/Tokyo")
        XCTAssertEqual(ReceiptFormat.calendarDate(of: instant, deviceCalendar: tokyo), "2026-04-01")
    }

    // MARK: - The date parser's capture bound (ReceiptDateParser.bestDate)

    /// On a Japanese-calendar phone the capture day was "0008-03-31", so
    /// every reading on the receipt came after it and none was suggested.
    func testTheParserStillSuggestsADateOnAJapaneseCalendarPhone() throws {
        let japanese = try deviceCalendar(.japanese, zone: "America/Toronto")
        XCTAssertEqual(
            ReceiptDateParser.bestDate(inLines: ["2026-03-29"], capturedAt: instant, deviceCalendar: japanese),
            "2026-03-29"
        )
    }

    /// On a Buddhist-calendar phone the capture day was "2569-03-31", which
    /// made every real reading five centuries old, and the seven-year floor
    /// struck them all out. The after-the-capture bound still holds.
    func testTheParserReadsDatesAndKeepsItsCaptureBoundOnABuddhistCalendarPhone() throws {
        let buddhist = try deviceCalendar(.buddhist, zone: "America/Toronto")
        XCTAssertNil(
            ReceiptDateParser.bestDate(inLines: ["2027-01-15"], capturedAt: instant, deviceCalendar: buddhist)
        )
        XCTAssertEqual(
            ReceiptDateParser.bestDate(inLines: ["2026-03-29"], capturedAt: instant, deviceCalendar: buddhist),
            "2026-03-29"
        )
    }

    // MARK: - Export defaults (FiscalPresets.todayCalendarDate)

    func testExportTodayIsGregorianOnAJapaneseCalendarPhone() throws {
        let japanese = try deviceCalendar(.japanese, zone: "America/Toronto")
        XCTAssertEqual(
            FiscalPresets.todayCalendarDate(now: instant, deviceCalendar: japanese),
            CalendarDate(year: 2026, month: 3, day: 31)
        )
    }

    func testExportTodayIsGregorianOnABuddhistCalendarPhone() throws {
        let buddhist = try deviceCalendar(.buddhist, zone: "America/Toronto")
        XCTAssertEqual(
            FiscalPresets.todayCalendarDate(now: instant, deviceCalendar: buddhist),
            CalendarDate(year: 2026, month: 3, day: 31)
        )
    }

    /// And so the fiscal presets built on it name Gregorian years: "Last
    /// fiscal year" on a Buddhist phone asks for 2025, not 2568.
    func testFiscalPresetsNameGregorianYearsOnABuddhistCalendarPhone() throws {
        let buddhist = try deviceCalendar(.buddhist, zone: "America/Toronto")
        let today = FiscalPresets.todayCalendarDate(now: instant, deviceCalendar: buddhist)
        let resolved = resolvePreset(
            .lastFiscalYear,
            today: today,
            fiscalYearEnd: FiscalYearEnd(month: 12, day: 31)
        )
        XCTAssertEqual(resolved.request, .fiscalYear(endingIn: 2025))
        XCTAssertEqual(resolved.range.start, "2025-01-01")
        XCTAssertEqual(resolved.range.end, "2025-12-31")
    }
}
