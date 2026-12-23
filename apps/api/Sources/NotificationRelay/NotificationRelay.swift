import CloudflareWorkers
import RelayCore

@main
struct NotificationRelay: Worker {
  func maximumBodySize(for request: HTTPRequest) -> Int? { App.maximumBodySize(for: request) }

  func responseToOversizedBody(for request: HTTPRequest) -> Response { App.responseToOversizedBody(for: request) }

  func fetch(_ request: Request, env: Env, context: ExecutionContext) async throws -> Response {
    await App.handle(request, env, context)
  }
}
