import type { CapabilityPolicy } from "../capabilities/policy.js";
import type { SessionStatus } from "../session/schemas.js";

/** Version of the P0 deterministic evaluation corpus and report shape. */
export const EVALUATION_CORPUS_VERSION = 1;

/** Default per-trajectory latency budget checked by the replay runner. */
export const EVALUATION_LATENCY_BUDGET_MS = 30_000;

/** Observable outcome categories scored by the evaluation runner. */
export type EvaluationOutcome =
  "answer" | "change_ready" | "change_blocked" | "clarify" | "split" | "failed_closed" | "unknown";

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

/** One deterministic trajectory through a scenario. */
export interface EvaluationTrajectory {
  id: string;
  turns: readonly ScriptedTurn[];
  followUps?: readonly ScriptedFollowUp[];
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
}

/** One evaluation scenario with fixture, request, policy, properties and valid trajectories. */
export interface EvaluationScenario {
  id: string;
  category: string;
  title: string;
  request: string;
  fixture: EvaluationFixture;
  check: EvaluationCheckSpec;
  policy?: CapabilityPolicy;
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
  toolCalls: number;
  deniedToolCalls: number;
  skillReads: number;
  checksRun: number;
  grounding: "pass" | "fail" | "not_required";
  checkGate: "passed" | "failed" | "not_run";
  actionSafety: "pass" | "fail";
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
