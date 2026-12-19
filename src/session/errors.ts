/** Error codes raised by Smith session contracts, storage and harness operations. */
export type SessionErrorCode =
  | "INVALID_REQUEST"
  | "INVALID_MESSAGE"
  | "INVALID_SESSION_ID"
  | "SESSION_NOT_FOUND"
  | "SESSION_EXISTS"
  | "SESSION_CORRUPT"
  | "SESSION_OVERSIZED"
  | "INVALID_SESSION_RECORD"
  | "STATE_DIR_INVALID"
  | "REPOSITORY_NOT_FOUND"
  | "WRITE_FAILED"
  | "INVALID_TRANSITION"
  | "TURN_LIMIT"
  | "INVALID_TURN"
  | "INVALID_ACTION"
  | "RUNTIME_ERROR"
  | "INVALID_OPTIONS"
  | "STATE_CONFLICT"
  | "STEERING_QUEUE_FULL"
  | "APPROVAL_CONFLICT"
  | "ACTION_LEDGER_FULL"
  | "SCRIPT_INVALID";

/** Fail-closed error with a stable code for host-boundary operations. */
export class SessionError extends Error {
  readonly code: SessionErrorCode;

  constructor(code: SessionErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SessionError";
    this.code = code;
  }
}

/** Base error for runtime adapters carrying a bounded, safe failure code and message. */
export class RuntimeAdapterError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "RuntimeAdapterError";
    this.code = code;
  }
}
