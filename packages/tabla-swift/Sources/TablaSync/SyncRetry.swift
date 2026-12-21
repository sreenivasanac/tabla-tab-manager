import Foundation
import TablaCore

// One schedule per backend. A manual refresh may bypass backoff, but never Retry-After.
public struct SyncRetry {
  public init() {}
  public private(set) var deadline: Date?
  public private(set) var problem: Error?
  private var failures = 0
  private var refused = 0
  private var mandatory = false

  public func ready(at now: Date, scheduled: Bool) -> Bool {
    guard let deadline else { return !scheduled }
    return now >= deadline || (!mandatory && !scheduled)
  }

  public mutating func record(_ error: Error?, now: Date = Date()) {
    problem = error
    deadline = nil
    mandatory = false
    guard let error else { self = SyncRetry(); return }
    switch error {
    case Issue.retryAfter(let seconds):
      mandatory = true
      deadline = now.addingTimeInterval(Double(seconds))
      return
    case Issue.rejected, Issue.oversize:
      refused += 1
      guard refused <= Tabla.syncInvalidStrikes else { return }
    case Issue.http(let code) where code == 429 || code >= 500: break
    case Issue.waiting, is URLError: break
    default: return
    }
    failures += 1
    let exponential = Double(Tabla.syncRetryBaseMs) * pow(2, Double(failures - 1)) * Double.random(in: 0.8...1.2)
    let backoff = failures >= Tabla.syncSlowProbeAfter
      ? Double(Tabla.syncSlowProbeMs) : min(Double(Tabla.syncRetryMaxMs), exponential)
    deadline = now.addingTimeInterval(backoff / 1000)
  }
}
