/// A push that waits in the queue. The format is shared with the TypeScript version, because messages can
/// outlive a switch between them. It contains no token, key, or code.
struct RetryJob {
  let accountID: String
  let authority: PushAuthority
  let deviceID, fingerprint, environment, topic, eventKey, apnsID: String
  let expiresAt: Int64
  let payload: JSON

  init(_ push: Push, apnsID: String, expiresAt: Int64) {
    accountID = push.accountID
    authority = push.authority
    deviceID = push.device.id
    fingerprint = push.device.fingerprint
    environment = push.device.binding.environment
    topic = push.device.binding.topic
    eventKey = push.eventKey
    self.apnsID = apnsID
    self.expiresAt = expiresAt
    payload = push.payload
  }

  /// Nil for any other shape, so that a changed message cannot send other text.
  init?(_ json: JSON) {
    guard let object = json.object, object.keys.count == 10, let accountID = object["accountId"]?.string,
      let authority = object["authority"].flatMap(PushAuthority.init), let deviceID = object["deviceId"]?.string,
      let fingerprint = object["fingerprint"]?.string, let environment = object["environment"]?.string,
      let topic = object["topic"]?.string, let eventKey = object["eventKey"]?.string,
      let apnsID = object["apnsId"]?.string, let expiresAt = object["expiresAt"]?.integer,
      let payload = object["payload"], accountID.isUUID, deviceID.isUUID, apnsID.isUUID, expiresAt >= 0,
      fingerprint.after("f1.")?.matches(43...43, isBase64URL) == true, eventKey.matches(43...43, isBase64URL),
      environment == "sandbox" || environment == "production", topic.characterCount <= 255
    else { return nil }
    switch authority {
    case .installation: guard payload == Notifications.testPayload else { return nil }
    case .relay: guard isRelayPayload(payload) else { return nil }
    }
    self.accountID = accountID
    self.authority = authority
    self.deviceID = deviceID
    self.fingerprint = fingerprint
    self.environment = environment
    self.topic = topic
    self.eventKey = eventKey
    self.apnsID = apnsID
    self.expiresAt = expiresAt
    self.payload = payload
  }

  var json: JSON {
    [
      "accountId": .string(accountID),
      "authority": authority.json,
      "deviceId": .string(deviceID),
      "fingerprint": .string(fingerprint),
      "environment": .string(environment),
      "topic": .string(topic),
      "eventKey": .string(eventKey),
      "apnsId": .string(apnsID),
      "expiresAt": JSON(expiresAt),
      "payload": payload,
    ]
  }

  func request(_ token: DeviceToken, timeoutMilliseconds: Int64) -> APNsRequest {
    APNsRequest(
      token: token, environment: environment, topic: topic, payload: payload, kind: .alert, id: apnsID,
      expiresAt: expiresAt, collapseID: eventKey, timeoutMilliseconds: timeoutMilliseconds)
  }
}

extension PushAuthority {
  fileprivate init?(_ json: JSON) {
    guard let object = json.object, object.keys.count == 2 else { return nil }
    if object["kind"] == "relay", let id = object["credentialId"]?.string, id.isUUID {
      self = .relay(credentialID: id)
    } else if object["kind"] == "installation", let id = object["installationId"]?.string, id.isUUID {
      self = .installation(id: id)
    } else {
      return nil
    }
  }
}

/// Whether `RelayEvent.payload` can make this payload.
private func isRelayPayload(_ json: JSON) -> Bool {
  func has(_ object: JSONObject, only keys: [String]) -> Bool { object.keys.allSatisfy { keys.contains($0) } }
  guard let payload = json.object,
    has(payload, only: ["aps", "event_type", "post_id", "route_id", "dm_preview", "actor", "follower_username"]),
    let kind = RelayEvent.Kind.allCases.first(where: { .string($0.rawValue) == payload["event_type"] }),
    payload["route_id"]?.string?.isUUID == true,
    let aps = payload["aps"]?.object, has(aps, only: ["alert", "sound", "mutable-content"]), aps["sound"] == "default",
    aps["mutable-content"] == nil || aps["mutable-content"] == 1, let alert = aps["alert"]?.object
  else { return false }
  if let post = payload["post_id"] { guard post.string.map(RelayEvent.isPostID) == true else { return false } }

  // One of the fixed texts, or an excerpt under the name of its author.
  let texts: [JSON] = ["You have a new notification.", "You have a new direct message."]
  let isFixed = alert["loc-key"].map { texts.contains($0) } == true
  let isTitled = isFixed && alert.keys.count == 2 && alert["title"] == "Tweetbox"
  let author = alert["title"]?.string?.after("@").flatMap { RelayEvent.isHandle($0) ? $0 : nil }
  let isExcerpt =
    author != nil && alert.keys.count == 2 && alert["body"]?.string.map(RelayEvent.isExcerpt) == true
  guard (isFixed && alert.keys.count == 1) || isTitled || isExcerpt else { return false }

  var actor: RelayEvent.Actor?
  if let json = payload["actor"] {
    guard let value = RelayEvent.Actor(json) else { return false }
    actor = value
  }
  var follower: String?
  if let json = payload["follower_username"] {
    guard let value = json.string, RelayEvent.isHandle(value) else { return false }
    follower = value
  }
  if let json = payload["dm_preview"] {
    guard let object = json.object, object.keys.count == 2,
      object["event_id"]?.string.map(RelayEvent.isMessageID) == true,
      object["sealed"]?.string.map(RelayEvent.isSealedMessage) == true
    else { return false }
  }

  let hasMessage = payload["dm_preview"] != nil
  let needsExtension = aps["mutable-content"] != nil
  if kind == .follow, needsExtension {
    guard !hasMessage, payload["post_id"] == nil, isTitled, alert["loc-key"] == texts[0] else { return false }
    guard let actor else { return true }
    return actor.username == follower && (actor.name != nil || actor.image != nil)
  }
  guard follower == nil, (hasMessage || actor != nil) == needsExtension else { return false }
  if let actor { return !hasMessage && kind.hasPost && isExcerpt && actor.username == author }
  guard kind == .dm else { return !hasMessage }
  return isFixed && (!hasMessage || (isTitled && alert["loc-key"] == texts[1]))
}
