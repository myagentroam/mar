import type { RowDataPacket } from 'mysql2/promise';
import { notificationPreferencesSchema, type NotificationPreferences } from '@myagentroam/protocol';
import type { NotificationStore } from './notification-contracts.js';

const defaults: NotificationPreferences = { email: false, push: false };

/** Owns the account's offline channel, not browser subscription or administrator configuration. */
export class NotificationPreferenceStore {
  constructor(private readonly database: NotificationStore) {}

  async read(userId: number): Promise<NotificationPreferences> {
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      'SELECT notification_preferences FROM users WHERE id=? AND enabled=TRUE AND must_change_password=FALSE',
      [userId]
    );
    const raw: unknown = rows[0]?.notification_preferences;
    const value: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
    // Keep Push for previously dual-enabled accounts without granting a new opt-in.
    if (
      typeof value === 'object' &&
      value !== null &&
      'email' in value &&
      value.email === true &&
      'push' in value &&
      value.push === true
    )
      return { email: false, push: true };
    const parsed = notificationPreferencesSchema.safeParse(value);
    return parsed.success ? parsed.data : defaults;
  }

  async write(userId: number, preferences: NotificationPreferences): Promise<void> {
    await this.database.raw.execute(
      'UPDATE users SET notification_preferences=? WHERE id=? AND enabled=TRUE AND must_change_password=FALSE',
      [JSON.stringify(preferences), userId]
    );
  }
}
