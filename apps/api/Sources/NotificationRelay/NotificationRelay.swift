import CloudflareWorkers
import RelayCore

@main
struct NotificationRelay: Worker {
  func maximumBodySize(for request: HTTPRequest) -> Int? { App.maximumBodySize(for: request) }

  func responseToOversizedBody(for request: HTTPRequest) -> Response { App.responseToOversizedBody(for: request) }

  /// Leaves the runtime's message out of the log.
  func responseToUnreadableBody(for request: HTTPRequest, error: WorkersError) -> Response {
    App.responseToUnreadableBody(for: request)
  }

  func fetch(_ request: Request, env: Env, context: ExecutionContext) async throws -> Response {
    await App.handle(request, env, context, .live, .apple)
  }

  func queue(_ batch: MessageBatch, env: Env, context: ExecutionContext) async throws {
    try await RetryQueue.consume(batch, env)
  }

  func scheduled(_ event: ScheduledEvent, env: Env, context: ExecutionContext) async throws {
    try await Schedule.run(event, env)
  }
}
