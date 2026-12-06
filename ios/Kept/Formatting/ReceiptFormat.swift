import Foundation

/// Every user-facing rendering of the API's raw values, in one place
/// (wave-3 kickoff §4: one formatter, one place). Money arrives as integer
/// cents and becomes a string here via Decimal - it never passes through a
/// floating-point type on the way to the screen.
///
/// Rendering uses FormatStyle rather than NSFormatter objects: the values
/// are formatted per row per render pass, and FormatStyle is the
/// allocation-free modern API for exactly that. (Wave-3 reviewer finding:
/// a NumberFormatter built per call is a known list-scrolling cost.)
enum ReceiptFormat {
    /// 11300, "CAD" → "$113.00" (in an en_CA locale). The locale parameter
    /// exists for tests, which pin one; the app always uses the user's.
    static func money(cents: Int, currency: String, locale: Locale = .autoupdatingCurrent) -> String {
        let amount = Decimal(cents) / 100
        return amount.formatted(.currency(code: currency).locale(locale))
    }

    /// "2026-01-14" → "Jan 14, 2026" (in an en_US locale). The receipt date
    /// is a calendar date with no time or zone, so both the parse and the
    /// rendering are pinned to UTC - letting the device's zone in would
    /// show the previous day west of Greenwich.
    static func purchaseDate(_ isoDate: String, locale: Locale = .autoupdatingCurrent) -> String {
        guard let date = isoDateParser.date(from: isoDate) else {
            // The API guarantees yyyy-mm-dd; if that ever breaks, showing
            // the raw value is honest and visible, where "" would hide it.
            return isoDate
        }
        let style = Date.FormatStyle(date: .abbreviated, time: .omitted, locale: locale, timeZone: utc)
        return date.formatted(style)
    }

    /// The confirm screen's date picker needs a Date; these two are the
    /// only place the yyyy-mm-dd string and Date meet, both pinned to UTC.
    /// ⚠ The round trip only holds if the DatePicker between them is ALSO
    /// pinned - via `View.receiptDatePickerPin()` in ReceiptDatePicker.swift -
    /// otherwise a Toronto evening renders March 20 as March 19 and
    /// "fixing" it saves the 21st (wave-4 reviewer pass, the wave's highest
    /// finding).
    static func pickerDate(fromIso isoDate: String) -> Date? {
        isoDateParser.date(from: isoDate)
    }

    static func isoDate(fromPicker date: Date) -> String {
        isoDateParser.string(from: date)
    }

    /// The capture day in the person's own time zone - the date they would
    /// write on the receipt, not UTC's opinion of it - and always a
    /// Gregorian one, whatever calendar the phone is set to
    /// (`LocalGregorianCalendar`, 2026-12-01: a Japanese-calendar phone
    /// used to send "0008-12-01"). (Moved from CaptureFlowModel in wave 5;
    /// the outbox builds the create request now.)
    static func calendarDate(of date: Date, deviceCalendar: Calendar = .current) -> String {
        LocalGregorianCalendar.isoDay(of: date, deviceCalendar: deviceCalendar)
    }

    /// Today as a pinned picker's Date: the person's own local calendar
    /// day (the `calendarDate(of:)` rule above), carried as the UTC
    /// midnight `pickerDate(fromIso:)` gives that day - the "start from
    /// today" a date picker offers when a bound is first set.
    ///
    /// ⚠ Not `pickerDate(fromIso: isoDate(fromPicker: Date()))`, which the
    /// date-range sheet and the export screen both used to do.
    /// `isoDate(fromPicker:)` reads its Date in UTC, which is right for a
    /// Date that came out of a pinned picker and wrong for `Date()`, the
    /// current instant: in Toronto after about 19:00 that is already
    /// tomorrow in UTC, and east of Greenwich in the early morning it is
    /// still yesterday. The day has to be read in the device's zone first
    /// and only then moved into the picker's UTC frame.
    ///
    /// `now` and `deviceCalendar` are parameters so a test can pin the
    /// instant and the zone; the app passes neither.
    static func todayPickerDate(now: Date = Date(), deviceCalendar: Calendar = .current) -> Date {
        let today = calendarDate(of: now, deviceCalendar: deviceCalendar)
        guard let date = pickerDate(fromIso: today) else {
            // `calendarDate(of:)` only ever builds a valid yyyy-mm-dd, so
            // this cannot fail; treat the impossible as impossible rather
            // than defaulting to an instant that would show the wrong day.
            preconditionFailure("Could not parse today's local date \(today)")
        }
        return date
    }

    /// The capture instant as the API's ISO 8601 timestamp.
    static func timestamp(of date: Date) -> String {
        date.formatted(.iso8601)
    }

    /// "2026-08-14" → "August 2026" - the sticky month header's label
    /// (ReceiptMonthGrouping.swift, proposal #9, 2026-08-28). Pinned
    /// UTC/POSIX like `purchaseDate` above, for the identical reason: this
    /// is a zoneless calendar date, and letting the device's zone in could
    /// put a day right at the start or end of a month under the wrong
    /// month's header. Falls back to the raw string on a parse failure,
    /// the same honesty `purchaseDate` chooses over hiding a broken value.
    static func monthHeading(_ isoDate: String, locale: Locale = .autoupdatingCurrent) -> String {
        guard let date = isoDateParser.date(from: isoDate) else {
            return isoDate
        }
        return date.formatted(
            Date.FormatStyle(date: .omitted, time: .omitted, locale: locale, timeZone: utc)
                .year()
                .month(.wide)
        )
    }

    /// "Aug 6, 2026 at 3:04 PM" - when a queued receipt was captured, for
    /// the Home outbox rows. The device's own zone on purpose: a capture
    /// is a local moment, unlike `purchasedAt`, which is a zoneless
    /// calendar date and pins UTC above.
    static func captureMoment(_ date: Date, locale: Locale = .autoupdatingCurrent) -> String {
        date.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened, locale: locale))
    }

    /// The calendar and timezone any DatePicker editing `purchasedAt` must
    /// run in, so the picker, the parser, and the formatter agree on which
    /// day an instant belongs to.
    static let utcTimeZone: TimeZone = TimeZone(identifier: "UTC") ?? .gmt

    static let utcCalendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = utcTimeZone
        return calendar
    }()

    private static var utc: TimeZone { utcTimeZone }

    /// en_US_POSIX + UTC is the standard recipe for parsing a fixed-format
    /// date: immune to the user's locale, calendar, and zone settings.
    private static let isoDateParser: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = utc
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter
    }()
}
