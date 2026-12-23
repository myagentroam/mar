import { UserFieldCipher } from '../user-field-cipher.js';
/** Preserve the persisted conversation memory key domain and error contract. */
export class MemoryCipher extends UserFieldCipher {
  constructor(key: Buffer) {
    super(key, 'mar:conversation-memory:v1:encryption', 'MEMORY');
  }
}
