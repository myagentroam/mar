export class ConnectorError extends Error {
  readonly code: string;
  readonly publicMessage: string;
  readonly details: Readonly<Record<string, unknown>> | undefined;
  readonly retryable: boolean;

  constructor(
    code: string,
    message: string,
    options: {
      readonly cause?: unknown;
      readonly details?: Readonly<Record<string, unknown>>;
      readonly retryable?: boolean;
    } = {}
  ) {
    super(`${code}: ${message}`, { cause: options.cause });
    this.name = 'ConnectorError';
    this.code = code;
    this.publicMessage = message;
    this.details = options.details;
    this.retryable = options.retryable ?? false;
  }
}
