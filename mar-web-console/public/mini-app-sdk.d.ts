/** Browser globals injected by the MAR Mini App host, API revision 1. */
declare namespace MarMiniApp {
  type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
  interface Context {
    surface: 'widget' | 'standalone';
    mode: 'preview' | 'published';
    locale: string;
    theme: 'light' | 'dark';
    apiRevision: 1;
    storeRevision?: number;
    canDefineCollections?: boolean;
  }
  interface Change {
    type: 'change';
    key: string;
    operation: 'set' | 'delete';
    revision: number;
  }
  interface Resync {
    type: 'resync';
  }
  interface Version {
    revision: number;
    updatedAt: number | null;
  }
  interface WriteOptions {
    ifRevision: number;
  }
  interface StoreUsage {
    keys: number;
    bytes: number;
    limits: { keys: number; bytes: number };
  }
  type StoreMutation = WriteOptions & { key: string; collectionVersion?: number } & (
      | { op: 'check' | 'delete' }
      | { op: 'expire'; ttlSeconds: number }
      | { op: 'set'; value: Json; fields?: string[]; ttlSeconds?: number }
    );
  interface StoreSummary {
    key: string;
    revision: number;
    projection?: { [key: string]: Json } | null;
  }
  type StoreChanges =
    | { reset: true; revision: number; items: [] }
    | {
        reset: false;
        revision: number;
        until: number;
        usage: StoreUsage;
        items: (StoreSummary & { exists: boolean })[];
      };
  interface Receipt {
    requestId: string;
    status:
      'pending' | 'accepted' | 'success' | 'failed' | 'cancelled' | 'missing_callback' | 'unknown';
    data?: Json;
    error?: string;
  }
  interface Action {
    id: string;
    label: string;
    tone?: string;
  }
  interface Dialog {
    title: string;
    message: string;
    cancelText?: string;
    confirmText?: string;
    destructive?: boolean;
  }
  interface SDK {
    context: { get(): Promise<Context> };
    open(target: {
      path: `#/${string}`;
    }): Promise<{ status: 'navigated' | 'requested' | 'linkShown' }>;
    config: { get(key: string): Promise<string | number | boolean | null> };
    local: {
      get(key: string): Promise<{ value: Json } | null>;
      set(key: string, value: Json): Promise<void>;
      delete(key: string): Promise<void>;
    };
    store: {
      collection(name: string): {
        define(spec: {
          version: number;
          prefix: string;
          fields: Record<string, 'integer' | 'boolean' | 'string'>;
          indexes: Record<string, string[]>;
          summary: string[];
          retentionSeconds?: number;
          protectedWrites?: boolean;
        }): Promise<{ ready: boolean }>;
        query(input: {
          index: string;
          equals?: (string | number | boolean | null)[];
          range?: { gte?: string | number | boolean | null; lt?: string | number | boolean | null };
          limit?: number;
          cursor?: string;
          order?: 'asc' | 'desc';
        }): Promise<{
          version: number;
          items: (StoreSummary & { expiresAt: number | null })[];
          nextCursor: string | null;
        }>;
      };
      usage(): Promise<StoreUsage & { revision: number }>;
      batch(input: StoreMutation[]): Promise<Version[]>;
      changes(input: {
        since: number;
        until?: number;
        projection?: boolean;
      }): Promise<StoreChanges>;
      getMany(keys: string[]): Promise<{
        items: (Version & { key: string; exists: boolean; value: Json; expiresAt?: number })[];
        remaining: number;
      }>;
      get(
        key: string
      ): Promise<
        Version & { exists: boolean; value: Json; createdRevision?: number; expiresAt?: number }
      >;
      list(
        prefix?: string,
        options?: {
          limit?: number;
          order?: 'asc' | 'desc';
          cursor?: string;
          includeValues?: boolean;
          projection?: boolean;
        }
      ): Promise<{
        items: (Version & StoreSummary & { value?: Json })[];
        nextCursor: string | null;
      }>;
      set(key: string, value: Json, options: WriteOptions): Promise<Version>;
      delete(key: string, options: WriteOptions): Promise<Version>;
      watch(prefix: string, listener: (event: Change | Resync) => void): () => void;
    };
    agent: {
      subscribe(listener: (event: Receipt | Resync) => void): () => void;
      send(input: {
        text: string;
        data?: Json;
        callback: boolean;
        requestId: string;
      }): Promise<{ requestId: string; accepted: true }>;
      get(requestId: string): Promise<Receipt>;
    };
    ui: {
      confirm(options: Dialog): Promise<boolean>;
      prompt(
        options: Omit<Dialog, 'message'> & {
          message?: string;
          value?: string;
          placeholder?: string;
          maxLength?: number;
        }
      ): Promise<string | null>;
      dialog(options: Dialog & { actions?: Action[] }): Promise<string | null>;
      actionSheet(options: {
        title?: string;
        message?: string;
        actions: Action[];
        cancelText?: string;
      }): Promise<string | null>;
      toast(options: {
        message: string;
        tone?: 'info' | 'success' | 'warning' | 'error';
      }): Promise<void>;
    };
  }
}
declare const mar: { readonly app: MarMiniApp.SDK };
interface Window {
  readonly mar: typeof mar;
}
