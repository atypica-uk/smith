/** Error codes raised by Smith's Foundry runtime adapter and config builder. */
export type FoundryAdapterErrorCode =
  | "INVALID_FOUNDRY_OPTIONS"
  | "INVALID_MODEL_CONFIG"
  | "INVALID_BUDGET"
  | "MISSING_CAPABILITIES"
  | "ENGINE_BOOT_FAILED"
  | "ENGINE_RUN_FAILED"
  | "ENGINE_CLOSE_FAILED"
  | "INVALID_FOUNDRY_OUTPUT";

import { RuntimeAdapterError } from "../session/errors.js";

/** Fail-closed error for Smith's Foundry adapter boundary. */
export class FoundryAdapterError extends RuntimeAdapterError {
  override readonly code: FoundryAdapterErrorCode;

  constructor(code: FoundryAdapterErrorCode, message: string) {
    super(code, message);
    this.name = "FoundryAdapterError";
    this.code = code;
  }
}
