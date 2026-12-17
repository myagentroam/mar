import { publicErrorMessage, type NodeResponseErrorPayload } from '@myagentroam/protocol';

/** A structured failure returned by the currently authenticated Node request channel. */
export class NodeRequestError extends Error {
  readonly code: string;
  readonly publicMessage: string;
  readonly publicDetails: string | undefined;
  readonly publicParameters: Readonly<Record<string, string | number>> | undefined;
  readonly upstreamRequestId: string;

  constructor(
    failure: NodeResponseErrorPayload,
    upstreamRequestId: string,
    readonly source: 'node' | 'transport' = 'transport'
  ) {
    super(failure.error);
    this.name = 'NodeRequestError';
    this.code = failure.error;
    this.publicMessage = failure.message ?? publicErrorMessage(failure.error);
    this.publicDetails = failure.details;
    this.publicParameters = failure.parameters;
    this.upstreamRequestId = upstreamRequestId;
  }
  /** Preserve the upstream diagnostic when a dispatched write loses its receipt. */
  unconfirmedWrite(
    code:
      | 'MESSAGE_INPUT_NOT_CONFIRMED'
      | 'REMOTE_OPERATION_OUTCOME_UNKNOWN'
      | 'APPROVAL_DECISION_OUTCOME_UNKNOWN'
  ) {
    if (this.source !== 'transport' || this.code === code) return this;
    return new NodeRequestError(
      {
        error: code,
        message: publicErrorMessage(code),
        details: [this.publicMessage, this.publicDetails].filter(Boolean).join('\n'),
        ...(this.publicParameters === undefined ? {} : { parameters: this.publicParameters })
      },
      this.upstreamRequestId
    );
  }
}

/** A request rejected before it was dispatched to the Node. */
export class NodeRequestAdmissionError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'NodeRequestAdmissionError';
  }
}

export function definiteNodeRejection(error: unknown): string | undefined {
  if (error instanceof NodeRequestAdmissionError) return error.code;
  if (error instanceof NodeRequestError && error.source === 'node') return error.code;
  return undefined;
}
