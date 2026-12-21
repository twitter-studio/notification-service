declare const ciphertextBrand: unique symbol;
declare const fingerprintBrand: unique symbol;
declare const bearerHashBrand: unique symbol;

/**
 * Encrypted device token (`v1.<key ID>.<IV>.<ciphertext>`). Use a distinct type to keep plaintext
 * strings out of the database. Only `sealDeviceToken` in apps/api may construct one (ADR-0005).
 */
export type DeviceTokenCiphertext = string & { readonly [ciphertextBrand]: true };

/**
 * Device token fingerprint (`f1.<HMAC>`). Only the fingerprint function in apps/api may construct
 * one (ADR-0005).
 */
export type DeviceTokenFingerprint = string & { readonly [fingerprintBrand]: true };

/**
 * Session or relay credential hash (SHA-256 encoded as Base64URL). Use a distinct type to keep
 * plaintext strings out of the database. Only `hashBearerToken` in apps/api may construct one
 * (ADR-0006).
 */
export type BearerTokenHash = string & { readonly [bearerHashBrand]: true };
