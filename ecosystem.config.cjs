// PM2 definitions for the background processes only. The API keeps its
// existing PM2 entry.
//
//   pm2 start ecosystem.config.cjs
//
// The supervisor starts and stops the knowledge and answer-script workers, so
// do not also run those two as PM2 apps.
const common = {
  cwd: __dirname,
  exec_mode: 'fork',
  instances: 1,
  env: { NODE_ENV: 'production' },
  // Give running jobs time to finish; PM2's default is 1.6 seconds.
  kill_timeout: 180000,
  exp_backoff_restart_delay: 2000,
};

module.exports = {
  apps: [
    { ...common, name: 'xamigo-worker-supervisor', script: 'workers/workerSupervisor.js' },
    // Always on: scheduled backups are cron timers inside this process.
    { ...common, name: 'xamigo-backup-worker', script: 'workers/backupWorker.js', node_args: '--max-old-space-size=512' },
  ],
};
