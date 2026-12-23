package import CloudflareWorkers

/// The cron triggers in `wrangler.jsonc`.
package enum Schedule {
  package static func run(_ event: ScheduledEvent, _ env: Env) async throws {
    let time = event.scheduledTimeMilliseconds
    if event.cron == "*/5 * * * *" { return await recordQueueMetrics(env, now: time) }

    // One expression with four minutes takes only one of the five cron triggers of the Free plan.
    let cleanups: [Int64: (name: String, run: (Maintenance) async throws -> Maintenance.Result)] = [
      17: ("accepted_events", { try await $0.acceptedEvents() }),
      27: ("auth_records", { try await $0.authRecords() }),
      37: ("stale_devices", { try await $0.staleDevices() }),
      47: ("abandoned_accounts", { try await $0.abandonedAccounts() }),
    ]
    guard event.cron == "17,27,37,47 18 * * *", let cleanup = cleanups[time / 60_000 % 60] else {
      Log.text(.error, ["event": "unknown_cron"])
      throw DescribedError("unknown_cron")
    }
    do {
      let result = try await cleanup.run(Maintenance(database: env.d1(.main), now: time))
      Log.text(
        .log,
        [
          "event": "cleanup",
          "cleanup": .string(cleanup.name),
          "result": ["deleted": JSON(result.deleted), "capped": .bool(result.isCapped)],
        ])
    } catch {
      // The message of D1 may contain values.
      Log.text(.error, ["event": "cleanup_failed", "cleanup": .string(cleanup.name)])
      throw DescribedError("cleanup_failed")
    }
  }

  private static func recordQueueMetrics(_ env: Env, now: Int64) async {
    do {
      let metrics = try await env.queue(.retries).metrics()
      let valid: ClosedRange<Int64> = 0...9_007_199_254_740_991
      guard valid.contains(metrics.backlogCount), valid.contains(metrics.backlogBytes) else {
        throw WorkersError.unexpectedValue("metrics")
      }
      // The count is an estimate that can be zero while bytes remain.
      var age: Int64 = 0
      if metrics.backlogCount > 0 || metrics.backlogBytes > 0 {
        guard let oldest = metrics.oldestMessageTimestampMilliseconds, oldest > 0 else {
          throw WorkersError.unexpectedValue("metrics")
        }
        age = max(0, (now - oldest) / 1000)
      }
      Telemetry.queueState(count: metrics.backlogCount, bytes: metrics.backlogBytes, oldestAgeSeconds: age).record()
    } catch {
      Log.text(.error, ["event": "queue_metrics_unavailable"])
    }
  }
}
