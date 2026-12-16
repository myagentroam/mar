import { stat } from 'node:fs/promises';
import { createConnection } from 'node:net';

/** The store orders lifecycle changes. Only the privileged socket owner assigns XFS projects. */
export interface ConversationQuota {
  check(): Promise<void>;
  apply(userKey: string, conversationKey: string, bytes: number): Promise<void>;
}

export function conversationQuota(root: string, socketPath: string): ConversationQuota {
  const unavailable = () => new Error('CONVERSATION_HOSTING_STORAGE_UNAVAILABLE');
  async function request(args: string) {
    // Match the Node's actual mount to the helper's configured root across mount namespaces.
    const info = await stat(root, { bigint: true }).catch(() => {
      throw unavailable();
    });
    const response = await new Promise<string>((resolve, reject) => {
      const socket = createConnection(socketPath);
      let reply = '';
      socket.setEncoding('ascii');
      socket.setTimeout(5000, () => socket.destroy());
      // eslint-disable-next-line no-restricted-syntax -- Linux-only mount identity shared with quotactl_fd, never a file revision.
      socket.once('connect', () => socket.write(`${info.dev} ${info.ino}${args}\n`));
      socket.on('data', (chunk) => {
        reply += chunk;
        if (reply.length > 8) socket.destroy();
      });
      socket.once('error', () => reject(unavailable()));
      socket.once('end', () => resolve(reply));
      socket.once('close', () => reject(unavailable()));
    });
    if (response === 'FULL\n') throw new Error('CONVERSATION_QUOTA_EXCEEDED');
    if (response !== 'OK\n') throw unavailable();
  }
  return {
    check: () => request(''),
    apply: (user, key, bytes) => request(` ${user} ${key} ${bytes}`)
  };
}
