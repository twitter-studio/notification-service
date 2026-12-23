/// An event from the user's Worker (ADR-0009). Unknown fields are refused.
struct RelayEvent {
  enum Kind: String, CaseIterable {
    case mention, reply, quote, retweet, like, follow, dm

    var hasPost: Bool { self != .follow && self != .dm }
  }

  /// The account that caused the event, for the sender of the notification.
  struct Actor {
    let username: String
    let name, image: String?

    init(username: String, name: String?, image: String?) {
      self.username = username
      self.name = name
      self.image = image
    }

    /// Nil for another shape.
    init?(_ json: JSON) {
      guard let object = json.object, object.keys.allSatisfy({ ["username", "name", "image"].contains($0) }),
        let username = object["username"]?.string, isHandle(username),
        object["name"] == nil || object["name"]?.string.map(isDisplayName) == true,
        object["image"] == nil || object["image"]?.string.map(isProfileImage) == true
      else { return nil }
      self.init(username: username, name: object["name"]?.string, image: object["image"]?.string)
    }

    var json: JSON { ["username": .string(username), "name": name.map(JSON.string), "image": image.map(JSON.string)] }
  }

  let id, routeID: String
  let kind: Kind
  let postID, excerpt, sealedMessage: String?
  /// The author of the excerpt, or the follower.
  let actor: Actor?
  let occurredAt: Int64
  /// Reported after the check of the delivery switch.
  let mismatch: Problem?

  init(_ json: JSON) throws {
    let fields = [
      "event_id", "type", "post_id", "route_id", "preview", "follower_username", "follower_name", "follower_image",
      "dm_preview", "occurred_at",
    ]
    guard let object = json.object, object.keys.allSatisfy({ fields.contains($0) }) else { throw Problem.invalidBody }
    func optional(_ value: JSON?, _ isValid: (String) -> Bool) throws -> String? {
      guard let value else { return nil }
      guard let text = value.string, isValid(text) else { throw Problem.invalidBody }
      return text
    }
    func required(_ value: JSON?, _ isValid: (String) -> Bool) throws -> String {
      guard let text = try optional(value, isValid) else { throw Problem.invalidBody }
      return text
    }

    id = try required(object["event_id"]) {
      $0.matches(1...128) {
        isBase64URL($0) || $0 == UInt8(ascii: ".") || $0 == UInt8(ascii: ":")
      }
    }
    let kindName = try required(object["type"]) { _ in true }
    guard let kind = Kind.allCases.first(where: { $0.rawValue == kindName }) else { throw Problem.invalidBody }
    self.kind = kind
    postID = try optional(object["post_id"], Self.isPostID)
    routeID = try required(object["route_id"]) { $0.isUUID }
    let time = try required(object["occurred_at"]) { _ in true }
    guard let occurredAt = parseDateTime(time) else { throw Problem.invalidBody }
    self.occurredAt = occurredAt

    let follower = try optional(object["follower_username"], Self.isHandle)
    let followerName = try optional(object["follower_name"], isDisplayName)
    let followerImage = try optional(object["follower_image"], isProfileImage)
    let sealedMessage = try optional(object["dm_preview"], Self.isSealedMessage)
    self.sealedMessage = sealedMessage
    if let preview = object["preview"] {
      guard let object = preview.object,
        object.keys.allSatisfy({ ["author", "excerpt", "author_name", "author_image"].contains($0) })
      else { throw Problem.invalidBody }
      actor = Actor(
        username: try required(object["author"], Self.isHandle), name: try optional(object["author_name"], isDisplayName),
        image: try optional(object["author_image"], isProfileImage))
      excerpt = try required(object["excerpt"], Self.isExcerpt)
    } else {
      actor = follower.map { Actor(username: $0, name: followerName, image: followerImage) }
      excerpt = nil
    }

    func unprocessable(_ detail: String) -> Problem { Problem(422, "Unprocessable Content", detail) }
    if kind.hasPost != (postID != nil) {
      mismatch = unprocessable("The post ID does not match the type.")
    } else if excerpt != nil, !kind.hasPost {
      mismatch = unprocessable("The preview does not match the type.")
    } else if follower != nil, kind != .follow {
      mismatch = unprocessable("The follower does not match the type.")
    } else if follower == nil, followerName != nil || followerImage != nil {
      mismatch = unprocessable("A follower profile requires a username.")
    } else if sealedMessage != nil, kind != .dm || !Self.isMessageID(id) {
      mismatch = unprocessable("The encrypted preview does not match the event.")
    } else {
      mismatch = nil
    }
  }

  static func isMessageID(_ id: String) -> Bool { id.after("x2_")?.matches(43...43, isBase64URL) == true }

  static func isPostID(_ text: String) -> Bool {
    text.matches(1...19, isDigit) && text.utf8.first != UInt8(ascii: "0")
  }

  static func isSealedMessage(_ text: String) -> Bool {
    (39...3400).contains(text.utf8.count) && Base64URL.decode(text) != nil
  }

  static func isExcerpt(_ text: String) -> Bool { isDisplayable(text, maximum: 280) }

  static func isHandle(_ text: String) -> Bool {
    text.matches(1...15) { isLetterOrDigit($0) || $0 == UInt8(ascii: "_") }
  }

  /// Workers use a follow with this ID to test the connection.
  private var isPairingTest: Bool {
    guard let uuid = id.after("pairing_test_"), uuid.isUUID else { return false }
    return Array(uuid.utf8)[14] == UInt8(ascii: "4")
  }

  /// The APNs payload. It contains only these fields, so senders cannot choose other text or URLs.
  var payload: JSON {
    if kind == .follow, !isPairingTest {
      let hasProfile = actor?.name != nil || actor?.image != nil
      return [
        "aps": ["alert": Self.alert("You have a new notification."), "sound": "default", "mutable-content": 1],
        "event_type": "follow",
        "route_id": .string(routeID),
        "follower_username": (actor?.username).map(JSON.string),
        "actor": hasProfile ? actor?.json : nil,
      ]
    }
    var alert: JSON
    if sealedMessage != nil {
      alert = Self.alert("You have a new direct message.")
    } else if let excerpt, let actor {
      alert = ["title": .string("@\(actor.username)"), "body": .string(excerpt)]
    } else {
      alert = ["loc-key": kind == .dm ? "You have a new direct message." : "You have a new notification."]
    }
    // The extension decrypts messages and shows the sender. The alert remains if it does not run.
    let needsExtension = sealedMessage != nil || excerpt != nil
    return [
      "aps": ["alert": alert, "sound": "default", "mutable-content": needsExtension ? 1 : nil],
      "event_type": .string(kind.rawValue),
      "post_id": postID.map(JSON.string),
      "route_id": .string(routeID),
      "dm_preview": sealedMessage.map { ["event_id": .string(id), "sealed": .string($0)] },
      "actor": excerpt == nil ? nil : actor?.json,
    ]
  }

  private static func alert(_ key: String) -> JSON { ["title": "Tweetbox", "loc-key": .string(key)] }
}

private func isDisplayName(_ text: String) -> Bool { isDisplayable(text, maximum: 100) }

/// Not empty, not surrounded by spaces, and without characters that could disguise the text.
private func isDisplayable(_ text: String, maximum: Int) -> Bool {
  let scalars = Array(text.unicodeScalars)
  guard let first = scalars.first, let last = scalars.last, scalars.count <= maximum else { return false }
  return !first.isJavaScriptSpace && !last.isJavaScriptSpace && !scalars.contains { $0.isUnsafeToDisplay }
}

/// An avatar on X's image host. The notification extension downloads it.
private func isProfileImage(_ text: String) -> Bool {
  text.characterCount <= 512 && text.after("https://pbs.twimg.com/profile_images/") != nil
    && !text.utf8.contains(UInt8(ascii: "?")) && !text.utf8.contains(UInt8(ascii: "#"))
    && JavaScript.normalizedURL(text)?.utf8.elementsEqual(text.utf8) == true
}

extension Unicode.Scalar {
  /// JavaScript's `\s`.
  fileprivate var isJavaScriptSpace: Bool {
    switch value {
    case 0x09...0x0D, 0x20, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: true
    default: false
    }
  }

  /// Control characters, line and paragraph separators, lone surrogates, and bidirectional controls.
  fileprivate var isUnsafeToDisplay: Bool {
    switch value {
    case 0..<0x20, 0x7F..<0xA0, 0x2028, 0x2029, 0x061C, 0x200E, 0x200F, 0x202A...0x202E, 0x2066...0x2069: true
    default: self == JSON.loneSurrogate
    }
  }
}
