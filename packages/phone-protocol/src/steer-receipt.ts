/** `WireMessage` fields of a line sent into a running turn. */
export interface SteerReceiptFields {
  /** user messages sent INTO a running turn (capabilities.queueing). */
  steered?: boolean;
  /** A steer with no acknowledgement may already have run. Never replay it automatically. */
  steerUnconfirmed?: true;
}
