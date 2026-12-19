/** Error codes raised by Smith repository environment and workspace boundaries. */
export type EnvironmentErrorCode =
  | "ENVIRONMENT_CONFIG_NOT_FOUND"
  | "ENVIRONMENT_CONFIG_TOO_LARGE"
  | "INVALID_ENVIRONMENT_CONFIG"
  | "INVALID_ENVIRONMENT_PATH"
  | "WORKSPACE_PREPARE_FAILED"
  | "WORKSPACE_SETUP_FAILED"
  | "WORKSPACE_CAPTURE_FAILED"
  | "WORKSPACE_MISSING"
  | "INVALID_WORKSPACE_PATH";

/** Fail-closed error with a stable code for environment config and workspace operations. */
export class EnvironmentError extends Error {
  readonly code: EnvironmentErrorCode;

  constructor(code: EnvironmentErrorCode, message: string) {
    super(message);
    this.name = "EnvironmentError";
    this.code = code;
  }
}
