import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

/** A purpose-separated key from the Server application key. The context binds a
 * ciphertext to its owner, record and field even if database rows are swapped. */
export class UserFieldCipher {
  readonly #encryption: Buffer;
  constructor(
    key: Buffer,
    purpose: string,
    private readonly errors: string
  ) {
    if (key.length !== 32) throw new Error(errors + '_KEY_INVALID');
    this.#encryption = createHmac('sha256', key).update(purpose).digest();
  }
  seal(userId: number, field: string, text: string): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#encryption, nonce);
    cipher.setAAD(Buffer.from(JSON.stringify([userId, field])));
    const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), data]);
  }
  open(userId: number, field: string, data: Buffer): string {
    try {
      const cipher = createDecipheriv('aes-256-gcm', this.#encryption, data.subarray(0, 12));
      cipher.setAAD(Buffer.from(JSON.stringify([userId, field])));
      cipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8');
    } catch {
      throw new Error(this.errors + '_DECRYPTION_FAILED');
    }
  }
}
