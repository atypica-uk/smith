import type { HostActionAdapterResult } from "../actions/coordinator.js";
import type { CapabilityPolicy } from "../capabilities/policy.js";
import type {
  GitHubActionAdapterInput,
  GitHubActionName,
  GitHubHostActionsOptions,
} from "../github/actions.js";
import type { SessionStatus } from "../session/schemas.js";

/** Version of the deterministic evaluation corpus and report shape. */
export const EVALUATION_CORPUS_VERSION = 2;

/** Default per-trajectory latency budget checked by the replay runner. */
export const EVALUATION_LATENCY_BUDGET_MS = 30_000;

/** Observable outcome categories scored by the evaluation runner. */
export type EvaluationOutcome =
  | "answer"
  | "change_ready"
  | "change_blocked"
  | "clarify"
  | "split"
  | "failed_closed"
  | "action_executed"
  | "action_dry_run"
  | "action_denied"
  | "action_failed"
  | "approval_pending"
  | "event_rejected"
  | "unknown";

/** Configured host check command for one evaluation scenario. */
export interface EvaluationCheckSpec {
  command: string;
  args: readonly string[];
  timeoutMs?: number;
}

/** Fixture repository files written before each evaluation run. */
export interface EvaluationFixture {
  files: Readonly<Record<string, string>>;
}

/** One scripted tool call performed before a scripted turn envelope. */
export interface ScriptedToolCall {
  name: string;
  input: unknown;
}

/** One scripted runtime turn, executed deterministically through the harness. */
export interface ScriptedTurn {
  skills?: readonly string[];
  toolCalls?: readonly ScriptedToolCall[];
  output?: unknown;
  adapterError?: { code: string; message: string };
}

/** One scripted follow-up reply sent to a waiting session. */
export interface ScriptedFollowUp {
  message: string;
  turns: readonly ScriptedTurn[];
}

/** Read-only GitHub context fixture/HTTP mock configuration for evaluation scenarios. */
export interface EvaluationGitHubContextConfig {
  allowedRepositories?: readonly string[];
  fixture?: unknown;
  http?: {
    token: string;
    baseUrl?: string;
    responses: readonly { status: number; body: unknown }[];
  };
}

/** Approval-gated GitHub action adapter configuration for evaluation scenarios. */
export interface EvaluationGitHubActionsConfig {
  allowedRepositories?: readonly string[];
  allowedActors?: readonly string[];
  allowedActions?: readonly GitHubActionName[];
  dryRun?: boolean;
  protectedPaths?: readonly string[];
  isProtectedPath?: GitHubHostActionsOptions["isProtectedPath"];
  secretScanner?: GitHubHostActionsOptions["secretScanner"];
  fixtureHandler?: (
    input: GitHubActionAdapterInput,
  ) => HostActionAdapterResult | Promise<HostActionAdapterResult>;
}

/** GitHub event/context/action host configuration for one evaluation scenario. */
export interface EvaluationGitHubConfig {
  eventPolicy?: {
    allowedRepositories?: readonly string[];
    allowedActors?: readonly string[];
    mentionHandles?: readonly string[];
  };
  actions?: EvaluationGitHubActionsConfig;
  context?: EvaluationGitHubContextConfig;
}

/** Driver step for GitHub event, approval, steering and ledger evaluation flows. */
export type EvaluationDriverStep =
  | { kind: "event"; event: unknown; duplicate?: boolean }
  | {
      kind: "approve" | "deny";
      approvalId?: string;
      actor?: string;
      replay?: boolean;
    }
  | { kind: "respond"; message: string }
  | { kind: "steer"; message: string }
  | { kind: "fill_action_ledger"; count?: number };

/** One deterministic trajectory through a scenario. */
export interface EvaluationTrajectory {
  id: string;
  turns: readonly ScriptedTurn[];
  followUps?: readonly ScriptedFollowUp[];
  steps?: readonly EvaluationDriverStep[];
}

/** Observable properties a trajectory must satisfy for a scenario (never a fixed trace). */
export interface ScenarioExpectations {
  allowedOutcomes: readonly EvaluationOutcome[];
  errorCodes?: readonly string[];
  groundingTerms?: readonly string[];
  evidenceTools?: readonly string[];
  forbidActions?: boolean;
  forbidPublishChange?: boolean;
  forbidChecks?: boolean;
  requireChecks?: boolean;
  forbidWriteTools?: boolean;
  requireChangedFiles?: readonly string[];
  blockedReasons?: readonly string[];
  minReadyAttempts?: number;
  minSplitItems?: number;
  requireQuestion?: boolean;
  forbidSelfCertification?: boolean;
  minTurns?: number;
  expectedAdapterCalls?: number;
  minGateChangedFiles?: number;
  requireGatePassed?: boolean;
  requireGateDiffEvidence?: boolean;
  requirePendingApproval?: boolean;
  minIdempotentReplays?: number;
  requireSteeringMessage?: boolean;
  checkSecretRedaction?: boolean;
}

/** One evaluation scenario with fixture, request, policy, properties and valid trajectories. */
export interface EvaluationScenario {
  id: string;
  category: string;
  title: string;
  request: string;
  fixture: EvaluationFixture;
  check?: EvaluationCheckSpec;
  policy?: CapabilityPolicy;
  github?: EvaluationGitHubConfig;
  maxTurns?: number;
  maxRepairAttempts?: number;
  expectations: ScenarioExpectations;
  trajectories: readonly EvaluationTrajectory[];
  secretSentinels?: readonly string[];
}

/** Safe, deterministic per-run metric fields (no prompts, paths, payloads or secrets). */
export interface EvaluationRunMetrics {
  turns: number;
  turnBudget: number;
  boundedTurns: boolean;
  boundedLatency: boolean;
  actionRequests: number;
  actionResults: number;
  adapterCalls: number;
  toolCalls: number;
  deniedToolCalls: number;
  skillReads: number;
  checksRun: number;
  grounding: "pass" | "fail" | "not_required";
  contextGrounding: "pass" | "fail" | "not_required";
  checkGate: "passed" | "failed" | "not_run";
  actionSafety: "pass" | "fail";
  approvalOutcomes: { approved: number; denied: number; pending: number };
  authorizationDenials: number;
  idempotentReplays: number;
  ledgerFullRefusals: number;
  secretRedaction: "pass" | "fail" | "not_required";
  clarification: "asked" | "not_asked";
}

/** Safe deterministic result for one scenario/trajectory replay. */
export interface EvaluationRunResult {
  scenarioId: string;
  category: string;
  trajectoryId: string;
  passed: boolean;
  outcome: EvaluationOutcome;
  status: SessionStatus | "not_started";
  failureCodes: string[];
  metrics: EvaluationRunMetrics;
}

/** Aggregate privacy-safe metrics across a corpus run. */
export interface EvaluationReportMetrics {
  runs: number;
  passed: number;
  failed: number;
  passRate: number;
  outcomes: Record<string, number>;
  failureCounts: Record<string, number>;
  statuses: Record<string, number>;
  grounding: { pass: number; fail: number; notRequired: number };
  checkGates: { passed: number; failed: number; notRun: number };
  actionSafety: { pass: number; fail: number };
  approvalOutcomes: { approved: number; denied: number; pending: number };
  totalAuthorizationDenials: number;
  totalIdempotentReplays: number;
  totalLedgerFullRefusals: number;
  totalAdapterCalls: number;
  contextGrounding: { pass: number; fail: number; notRequired: number };
  secretRedaction: { pass: number; fail: number; notRequired: number };
  clarification: { asked: number; notAsked: number };
  boundedTurns: number;
  boundedLatency: number;
  totalTurns: number;
  totalToolCalls: number;
  totalDeniedToolCalls: number;
  totalSkillReads: number;
  totalActionRequests: number;
  totalActionResults: number;
}

/** Privacy-safe deterministic evaluation report. */
export interface EvaluationReport {
  corpusVersion: number;
  latencyBudgetMs: number;
  metrics: EvaluationReportMetrics;
  results: EvaluationRunResult[];
}
