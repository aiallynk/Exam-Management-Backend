import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const result = spawnSync('npm', ['audit', '--omit=dev', '--json'], {
  encoding: 'utf8',
  env: process.env,
});

let report;
try {
  report = JSON.parse(result.stdout);
} catch {
  console.error('Production dependency audit did not return valid JSON.');
  process.exit(2);
}

const counts = report.metadata?.vulnerabilities || {};
const critical = Number(counts.critical || 0);
const high = Number(counts.high || 0);
const moderate = Number(counts.moderate || 0);
const low = Number(counts.low || 0);
console.log(`Production dependency audit: critical=${critical}, high=${high}, moderate=${moderate}, low=${low}`);

// CI can retain this non-secret report as an artifact. Do not write it unless
// the caller deliberately supplies a path; local validation remains read-only.
if (process.env.XAMIGO_AUDIT_REPORT_PATH) {
  mkdirSync(dirname(process.env.XAMIGO_AUDIT_REPORT_PATH), { recursive: true });
  writeFileSync(process.env.XAMIGO_AUDIT_REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
}

if (critical > 0 || high > 0) {
  console.error('BLOCKED: production dependency audit found Critical or High vulnerabilities.');
  process.exit(1);
}

if (result.error || (result.status !== 0 && !report.metadata)) {
  console.error('Production dependency audit could not complete reliably.');
  process.exit(2);
}

// Moderate and Low findings are intentionally reported, never suppressed.
process.exit(0);
