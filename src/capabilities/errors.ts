/** Error codes raised by Smith skill, tool and capability-policy boundaries. */
export type CapabilityErrorCode =
  | "INVALID_SKILLS_DIR"
  | "INVALID_SKILL"
  | "DUPLICATE_SKILL"
  | "SKILL_NOT_FOUND"
  | "SKILL_READ_FAILED"
  | "INVALID_TOOL"
  | "INVALID_TOOL_PROVIDER"
  | "DUPLICATE_TOOL"
  | "DUPLICATE_TOOL_PROVIDER"
  | "TOOL_NOT_FOUND"
  | "INVALID_CAPABILITY_POLICY"
  | "INVALID_CAPABILITY_CONTEXT"
  | "CAPABILITY_DENIED"
  | "INVALID_TOOL_INPUT"
  | "PATH_DENIED"
  | "TOOL_EXECUTION_FAILED"
  | "TOOL_OUTPUT_TOO_LARGE";

/** Fail-closed error with a stable code for capability registry and tool execution boundaries. */
export class CapabilityError extends Error {
  readonly code: CapabilityErrorCode;

  constructor(code: CapabilityErrorCode, message: string) {
    super(message);
    this.name = "CapabilityError";
    this.code = code;
  }
}
