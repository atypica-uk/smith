import { evaluateCorpus, P0_EVALUATION_SCENARIOS } from "../dist/index.js";

const report = await evaluateCorpus(P0_EVALUATION_SCENARIOS);
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (report.metrics.failed > 0) process.exitCode = 1;
