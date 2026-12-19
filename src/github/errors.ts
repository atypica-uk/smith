/** Error codes raised by Smith's GitHub event and read-only context boundaries. */
export type GitHubErrorCode =
  | "INVALID_GITHUB_EVENT"
  | "INVALID_GITHUB_ACTION"
  | "INVALID_GITHUB_PAYLOAD"
  | "INVALID_GITHUB_POLICY"
  | "INVALID_GITHUB_CONFIG"
  | "EVENT_DENIED"
  | "EVENT_IN_PROGRESS"
  | "EVENT_DELIVERY_CONFLICT"
  | "EVENT_FAILED"
  | "EVENT_STATE_FULL"
  | "EVENT_STATE_CORRUPT"
  | "EVENT_STATE_UNAVAILABLE"
  | "INVALID_GITHUB_CONTEXT"
  | "GITHUB_CONTEXT_DENIED"
  | "GITHUB_CONTEXT_NOT_FOUND"
  | "GITHUB_CONTEXT_UNAVAILABLE"
  | "GITHUB_CONTEXT_RATE_LIMITED"
  | "GITHUB_CONTEXT_TOO_LARGE"
  | "INVALID_GITHUB_RESPONSE";

/** Fail-closed error with a stable code for GitHub host-boundary operations. */
export class GitHubError extends Error {
  readonly code: GitHubErrorCode;

  constructor(code: GitHubErrorCode, message: string) {
    super(message);
    this.name = "GitHubError";
    this.code = code;
  }
}
