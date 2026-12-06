/**
 * HTTP connector payload (`deskcomm` and `webhook`): destination number, message text, and original
 * call if present.
 */
export interface HttpMessage {
  to: string;
  text: string;
  callId?: string | null;
  /**
   * Goes in the `Idempotency-Key` header. The receiver can return the first delivery's receipt for
   * a repeated key to avoid sending the message twice.
   */
  idempotencyKey?: string;
}

/** POST body. Both HTTP connectors send the same format, which the operator sees at the destination. */
export function connectorBody(message: HttpMessage): string {
  return JSON.stringify({ to: message.to, text: message.text, callId: message.callId ?? null });
}

/** POST headers. The token authenticates and the idempotency key makes resending safe. */
export function connectorHeaders(token: string, message: HttpMessage): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
    ...(message.idempotencyKey !== undefined && { "Idempotency-Key": message.idempotencyKey }),
  };
}
