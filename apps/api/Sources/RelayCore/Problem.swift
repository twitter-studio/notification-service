package import CloudflareWorkers

/// An error response in the form of RFC 9457 (design §4).
package struct Problem: Error {
  package let status: Int
  package let title: String
  package let detail: String?
  package let headers: HTTPFields

  package init(_ status: Int, _ title: String, _ detail: String? = nil, headers: HTTPFields = [:]) {
    self.status = status
    self.title = title
    self.detail = detail
    self.headers = headers
  }

  func response(requestID: String) -> Response {
    let body: JSON = [
      "type": "about:blank",
      "title": .string(title),
      "status": JSON(status),
      "detail": detail.map(JSON.string),
      "request_id": .string(requestID),
    ]
    var headers = headers
    headers[.contentType] = "application/problem+json"
    return Response(status: .init(code: status), headers: headers, body: Array(body.text.utf8))
  }
}
