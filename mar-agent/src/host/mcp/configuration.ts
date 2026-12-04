export interface McpServerConfiguration {
  readonly name: string;
  /** Trusted publication policy, keyed by raw tool name; remote annotations never grant callers. */
  readonly allowedToolCallers?: Readonly<Record<string, readonly ('direct' | 'programmatic')[]>>;
  readonly defaultToolCallers?: readonly ('direct' | 'programmatic')[];
  readonly exposure?: 'direct' | 'deferred';
  readonly sourceIdentity?: string;
  /** Trusted non-secret Host principal; never inferred from a token value. */
  readonly authorizationIdentity?: string;
  readonly lifecycle?: 'SHARED' | 'EXECUTION';
  readonly transport: 'STDIO' | 'HTTP';
  readonly command?: string;
  readonly args?: readonly string[];
  readonly environment?: Readonly<Record<string, string>>;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** Trusted opt-in for stateless HTTP with one fixed catalog across request credentials. */
  readonly requestScopedHeaders?: true;
}
