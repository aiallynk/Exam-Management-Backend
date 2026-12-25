// Shared graceful stop for the standalone and supervised worker processes.
export const installGracefulStop = (label, stop) => {
  let stopping = false;
  const run = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await stop();
      process.exit(0);
    } catch (error) {
      console.error(`[${label}] graceful stop failed:`, error.message || error);
      process.exit(1);
    }
  };
  process.on('SIGTERM', run);
  process.on('SIGINT', run);
  if (process.send) {
    // Supervised: if the supervisor dies, drain and exit instead of lingering
    // as a duplicate of the worker its replacement will start.
    process.stdout.on('error', () => {});
    process.stderr.on('error', () => {});
    process.once('disconnect', run);
    if (!process.connected) void run();
  }
};
