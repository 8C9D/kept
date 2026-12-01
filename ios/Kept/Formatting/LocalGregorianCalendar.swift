import Foundation

/// The calendar every API-syntax date this app derives from an instant is
/// read in (release checklist 1.7, 2026-12-01): Gregorian, in the device's
/// own time zone.
///
/// `Calendar.current` is whatever the person picked in Settings. On a phone
/// set to the Japanese calendar its `.year` for 2026 is 8 (Reiwa 8), and on
/// the Buddhist calendar 2569, so a capture day built from it was
/// "0008-12-01" - a date the server would happily store - and the export
/// screen offered fiscal year 2569. The API's dates are ISO 8601, which is
/// Gregorian by definition, so the arithmetic that produces them is too.
///
/// Only the time zone is taken from the device: "today" is still the
/// person's own local day, not UTC's. Display formatting is untouched - a
/// person who reads dates in their own calendar still sees them that way;
/// this is about the strings the app sends and compares.
///
/// Plain Foundation and nothing else, so the parsing module can use it
/// without depending on the formatting layer (`ReceiptDateParser`).
enum LocalGregorianCalendar {
    /// A Gregorian calendar in `deviceCalendar`'s time zone.
    /// `deviceCalendar` is a parameter so tests can stand in a Japanese or
    /// Buddhist "current" calendar; the app always passes the real one.
    static func calendar(matching deviceCalendar: Calendar = .current) -> Calendar {
        var gregorian = Calendar(identifier: .gregorian)
        gregorian.timeZone = deviceCalendar.timeZone
        return gregorian
    }

    /// The Gregorian year, month and day of `date` in the device's zone.
    static func day(
        of date: Date,
        deviceCalendar: Calendar = .current
    ) -> (year: Int, month: Int, day: Int) {
        let parts = calendar(matching: deviceCalendar).dateComponents([.year, .month, .day], from: date)
        guard let year = parts.year, let month = parts.month, let day = parts.day else {
            // dateComponents with these units always yields them; treat the
            // impossible as impossible rather than inventing a date.
            preconditionFailure("Calendar returned no year/month/day for \(date)")
        }
        return (year, month, day)
    }

    /// `date` as the API's `yyyy-mm-dd`, assembled from explicit components:
    /// a format style's output order belongs to the locale, and this string
    /// is API syntax, not display text.
    static func isoDay(of date: Date, deviceCalendar: Calendar = .current) -> String {
        let parts = day(of: date, deviceCalendar: deviceCalendar)
        return String(format: "%04d-%02d-%02d", parts.year, parts.month, parts.day)
    }
}
