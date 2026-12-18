import { runAudit, morningReport } from './audit.js';
const state = await runAudit();
console.log(morningReport(state));
