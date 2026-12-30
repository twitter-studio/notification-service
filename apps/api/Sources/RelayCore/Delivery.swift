import CloudflareWorkers

/// A device that may receive notifications.
package struct DeliveryDevice {
  package let id, ciphertext, fingerprint: String
  package let binding: DeviceBinding

  /// Active and verified devices of active installations, for the configured topic.
  static func all(ofAccount accountID: String, _ database: D1Database, _ env: Env) async throws -> [DeliveryDevice] {
    guard let topic = Devices.configuredTopic(env) else { return [] }
    let result = try await database.run(
      """
      SELECT d.id, d.installation_id, d.apns_token_ciphertext, d.token_fingerprint, d.apns_environment
      FROM devices d
      INNER JOIN installations i ON i.id = d.installation_id
      INNER JOIN notification_accounts n ON n.id = i.account_id
      WHERE n.id = \(accountID) AND n.state = 'active' AND i.revoked_at IS NULL AND d.state = 'active'
        AND d.verified_at IS NOT NULL AND d.topic = \(topic)
      """)
    var devices: [DeliveryDevice] = []
    for row in result.rows {
      devices.append(
        DeliveryDevice(
          id: try row.required("id"), ciphertext: try row.required("apns_token_ciphertext"),
          fingerprint: try row.required("token_fingerprint"),
          binding: DeviceBinding(
            installationID: try row.required("installation_id"), environment: try row.required("apns_environment"),
            topic: topic)))
    }
    return devices
  }

  /// Disables the device after APNs refused its token, unless it registered again since (ADR-0011).
  func invalidate(before: Int64, _ database: D1Database) async throws {
    try await database.run(
      """
      UPDATE devices SET state = 'invalidated', updated_at = \(JavaScript.now())
      WHERE id = \(id) AND token_fingerprint = \(fingerprint)
        AND apns_token_ciphertext = \(ciphertext) AND updated_at <= \(before)
        AND apns_environment = \(binding.environment) AND topic = \(binding.topic) AND state = 'active'
      """)
  }
}
