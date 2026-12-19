import { z } from "zod";

/** Maximum stored bytes of a captured workspace diff. */
export const MAX_WORKSPACE_DIFF_BYTES = 32_768;

/** Maximum stored bytes of workspace status output. */
export const MAX_WORKSPACE_STATUS_BYTES = 32_768;

/** Maximum changed file paths stored in a workspace state snapshot. */
export const MAX_WORKSPACE_CHANGED_FILES = 500;

/** Maximum captured stdout/stderr length in a stored check result. */
export const MAX_STORED_COMMAND_OUTPUT_CHARS = 2_048;

const IsoDateSchema = z.iso.datetime();

/** Structured result of one configured host command execution. */
export const CommandResultSchema = z
  .strictObject({
    name: z.string().min(1).max(32),
    command: z.string().min(1).max(256),
    args: z.array(z.string().max(2_048)).max(64),
    cwd: z.string().max(512),
    exitCode: z.number().int().nullable(),
    signal: z.string().max(64).nullable(),
    timedOut: z.boolean(),
    stdout: z.string().max(65_536),
    stderr: z.string().max(65_536),
    truncated: z
      .strictObject({
        stdout: z.boolean(),
        stderr: z.boolean(),
      })
      .strict(),
    durationMs: z.number().int().min(0),
    startedAt: IsoDateSchema,
  })
  .strict();
/** Validated structured host command result. */
export type CommandResult = z.infer<typeof CommandResultSchema>;

/** Bounded host-captured workspace diff/status snapshot. */
export const WorkspaceStateSchema = z
  .strictObject({
    baselineHead: z.string().regex(/^[0-9a-f]{7,64}$/),
    dirty: z.boolean(),
    status: z.string().max(MAX_WORKSPACE_STATUS_BYTES),
    changedFiles: z.array(z.string().min(1).max(1_024)).max(MAX_WORKSPACE_CHANGED_FILES),
    diff: z.string().max(MAX_WORKSPACE_DIFF_BYTES),
    truncated: z.boolean(),
  })
  .strict();
/** Validated bounded workspace state snapshot. */
export type WorkspaceState = z.infer<typeof WorkspaceStateSchema>;
