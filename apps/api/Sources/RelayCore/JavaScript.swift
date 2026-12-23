import CloudflareWorkers
import JavaScriptKit

/// Host functions looked up on every call, so nothing outlives a replaced clock or console.
package enum JavaScript {
  static func now() -> Int64 { Int64(JSObject.global.Date.object!.now!().number!) }

  /// Throws for a time that a JavaScript `Date` cannot hold. Its exception would otherwise break the
  /// whole isolate.
  static func isoString(_ milliseconds: Int64) throws -> String {
    guard milliseconds.magnitude <= 8_640_000_000_000_000 else { throw WorkersError.unexpectedValue("time") }
    return JSObject.global.Date.function!.new(Double(milliseconds)).toISOString!().string!
  }

  /// From 0 up to but not including 1. Not for secrets.
  static func random() -> Double { JSObject.global.Math.object!.random!().number! }

  package static func randomUUID() -> String { JSObject.global.crypto.object!.randomUUID!().string! }

  /// Nil if an escape is malformed or not UTF-8.
  static func decodeURI(_ text: String) -> String? {
    try? JSObject.global.decodeURI.function?.throws(text).string
  }

  /// The URL as `new URL` writes it. Nil if it is not one.
  static func normalizedURL(_ text: String) -> String? {
    try? JSObject.global.URL.function?.throws.new(text).href.string
  }

  package static func string(_ value: Double) -> String { JSObject.global.String.function!(value).string! }
}

package enum Log {
  package enum Level: String { case log, info, error }

  /// Logs JSON text.
  package static func text(_ level: Level, _ fields: JSON) { write(level, fields.text.jsValue) }

  /// Logs an object, so Workers Logs can aggregate its fields.
  package static func object(_ level: Level, _ fields: JSON) {
    write(level, JSObject.global.JSON.object!.parse!(fields.text))
  }

  private static func write(_ level: Level, _ value: JSValue) {
    _ = JSObject.global.console.object?[level.rawValue].function?(value)
  }
}
