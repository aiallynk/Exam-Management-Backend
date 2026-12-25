// LOCAL DEVELOPMENT CONVENIENCE ONLY.
//
// Runs the knowledge worker (question generation + content ingestion) and the
// answer-script worker side by side with prefixed output. If EITHER worker
// exits, the other is stopped and this process exits non-zero — a failure is
// never hidden. For normal development prefer separate terminals so each
// worker's logs and lifecycle are independent (see docs/LOCAL_REDIS_DEVELOPMENT.md).
//
//   npm run dev:queues
import { spawn } from 'child_process';
import process from 'process';

const targets = [
  { name: 'knowledge', script: 'workers/knowledgeWorker.js' },
  { name: 'answer-script', script: 'workers/answerScriptWorker.js' },
];

const children = [];
let stopping = false;

const stopAll = (code) => {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    if (!child.killed) child.kill('SIGINT');
  }
  setTimeout(() => process.exit(code), 800).unref();
};

for (const target of targets) {
  const child = spawn(process.execPath, [target.script], {
    stdio: ['inherit', 'pipe', 'pipe'],
    env: process.env,
  });
  children.push(child);
  const prefix = `[${target.name}] `;
  child.stdout.on('data', (data) => process.stdout.write(data.toString().replace(/^/gm, prefix)));
  child.stderr.on('data', (data) => process.stderr.write(data.toString().replace(/^/gm, prefix)));
  child.on('exit', (code, signal) => {
    console.error(`${prefix}exited (code=${code ?? 'null'}, signal=${signal ?? 'null'}) — stopping the other worker`);
    stopAll(code != null ? code : 1);
  });
  child.on('error', (error) => {
    console.error(`${prefix}failed to start: ${error.message}`);
    stopAll(1);
  });
}

process.on('SIGINT', () => stopAll(0));
process.on('SIGTERM', () => stopAll(0));

console.log('[dev:queues] started knowledge + answer-script workers — Ctrl+C stops both');
