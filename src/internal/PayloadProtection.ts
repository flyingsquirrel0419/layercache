import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

const MAGIC_ENCRYPTED = Buffer.from('LCP1:')
const MAGIC_SIGNED = Buffer.from('LCS1:')
const ALGORITHM = 'aes-256-gcm'
const IV_LENGTH = 12
const AUTH_TAG_LENGTH = 16
const HMAC_LENGTH = 32

export interface PayloadProtectionOptions {
  /**
   * Key used to encrypt cached data at rest (AES-256-GCM).
   * Accepts a UTF-8 string or a Buffer. The cipher key is its SHA-256 hash.
   */
  encryptionKey?: string | Buffer
  /**
   * Key used to sign cached data (HMAC-SHA256), so changes are detected.
   * Accepts a UTF-8 string or a Buffer. The HMAC key is its SHA-256 hash.
   *
   * Ignored when `encryptionKey` is also set, because AES-GCM already detects
   * changes.
   */
  signingKey?: string | Buffer
  /**
   * Allows reading unprotected legacy payloads when a key is set. Enable it only
   * during a migration.
   */
  allowLegacyPlaintext?: boolean
}

/**
 * Encrypts or signs cached payloads.
 *
 * - With `encryptionKey`, it encrypts with AES-256-GCM, which also detects
 *   changes. This applies even if `signingKey` is set.
 * - With only `signingKey`, it signs with HMAC-SHA256.
 * - With neither, payloads pass through unchanged.
 *
 * A short header marks protected payloads, so readers can tell them from legacy
 * plaintext. The parts, in order:
 *
 * - Encrypted: `LCP1:` (5 bytes), IV (12), auth tag (16), ciphertext
 * - Signed: `LCS1:` (5 bytes), HMAC (32), plaintext
 */
export class PayloadProtection {
  private readonly encryptionKey: Buffer | undefined
  private readonly signingKey: Buffer | undefined
  private readonly allowLegacyPlaintext: boolean

  constructor(options: PayloadProtectionOptions) {
    this.allowLegacyPlaintext = options.allowLegacyPlaintext === true

    if (options.encryptionKey) {
      const raw = Buffer.isBuffer(options.encryptionKey)
        ? options.encryptionKey
        : Buffer.from(options.encryptionKey, 'utf8')
      this.encryptionKey = createHash('sha256').update(raw).digest()
    }

    if (options.signingKey && !options.encryptionKey) {
      const raw = Buffer.isBuffer(options.signingKey) ? options.signingKey : Buffer.from(options.signingKey, 'utf8')
      this.signingKey = createHash('sha256').update(raw).digest()
    }
  }

  /** Returns `true` when any protection (encryption or signing) is configured. */
  get isEnabled(): boolean {
    return this.encryptionKey !== undefined || this.signingKey !== undefined
  }

  /**
   * Applies the configured protection (encryption or signing) to a payload.
   * Returns the input unchanged when no protection is configured.
   */
  protect(payload: Buffer): Buffer {
    if (this.encryptionKey) {
      return this.encrypt(payload, this.encryptionKey)
    }
    if (this.signingKey) {
      return this.sign(payload, this.signingKey)
    }
    return payload
  }

  /**
   * Removes the protection layer from a payload.
   *
   * - It decrypts or verifies protected payloads with the configured keys.
   * - Without a key, unprotected payloads pass through unchanged.
   * - With a key, it rejects unprotected payloads unless `allowLegacyPlaintext`
   *   is enabled.
   */
  unprotect(payload: Buffer): Buffer {
    if (this.startsWith(payload, MAGIC_ENCRYPTED)) {
      if (!this.encryptionKey) {
        throw new PayloadProtectionError('Encrypted payload but no encryptionKey configured.')
      }
      return this.decrypt(payload, this.encryptionKey)
    }

    if (this.startsWith(payload, MAGIC_SIGNED)) {
      if (!this.signingKey) {
        throw new PayloadProtectionError('Signed payload but no signingKey configured.')
      }
      return this.verify(payload, this.signingKey)
    }

    if (this.isEnabled && !this.allowLegacyPlaintext) {
      throw new PayloadProtectionError(
        'Unprotected plaintext payload rejected because payload protection is configured.'
      )
    }

    return payload
  }

  private encrypt(plaintext: Buffer, key: Buffer): Buffer {
    const iv = randomBytes(IV_LENGTH)
    const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH })
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const authTag = cipher.getAuthTag()
    return Buffer.concat([MAGIC_ENCRYPTED, iv, authTag, encrypted])
  }

  private decrypt(payload: Buffer, key: Buffer): Buffer {
    const headerEnd = MAGIC_ENCRYPTED.length
    const iv = payload.subarray(headerEnd, headerEnd + IV_LENGTH)
    const authTag = payload.subarray(headerEnd + IV_LENGTH, headerEnd + IV_LENGTH + AUTH_TAG_LENGTH)
    const ciphertext = payload.subarray(headerEnd + IV_LENGTH + AUTH_TAG_LENGTH)

    try {
      const decipher = createDecipheriv(ALGORITHM, key, iv, {
        authTagLength: AUTH_TAG_LENGTH
      })
      decipher.setAuthTag(authTag)
      return Buffer.concat([decipher.update(ciphertext), decipher.final()])
    } catch {
      throw new PayloadProtectionError(
        'Decryption failed. The data may have been tampered with or the encryptionKey is incorrect.'
      )
    }
  }

  private sign(payload: Buffer, key: Buffer): Buffer {
    const hmac = createHmac('sha256', key).update(payload).digest()
    return Buffer.concat([MAGIC_SIGNED, hmac, payload])
  }

  private verify(payload: Buffer, key: Buffer): Buffer {
    const headerEnd = MAGIC_SIGNED.length
    const receivedHmac = payload.subarray(headerEnd, headerEnd + HMAC_LENGTH)
    const data = payload.subarray(headerEnd + HMAC_LENGTH)
    const expectedHmac = createHmac('sha256', key).update(data).digest()

    if (receivedHmac.length !== HMAC_LENGTH || !timingSafeEqual(receivedHmac, expectedHmac)) {
      throw new PayloadProtectionError(
        'HMAC verification failed. The data may have been tampered with or the signingKey is incorrect.'
      )
    }

    return data
  }

  private startsWith(buffer: Buffer, prefix: Buffer): boolean {
    if (buffer.length < prefix.length) {
      return false
    }
    return buffer.subarray(0, prefix.length).equals(prefix)
  }
}

/**
 * Thrown when a payload cannot be decrypted or verified, or when it should be
 * protected but is not.
 */
export class PayloadProtectionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PayloadProtectionError'
  }
}
