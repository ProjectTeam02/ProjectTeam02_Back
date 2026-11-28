const DRAIN_MS = 55_000;
const DEADLINE_MS = 60_000;

function createShutdown(server, database, {
  stopBackgroundWork = () => {},
  exit = code => process.exit(code),
  drainMs = DRAIN_MS,
  deadlineMs = DEADLINE_MS,
  logger = console,
} = {}) {
  let stopping;

  async function shutdown() {
    let exitCode = 0;
    const deadline = setTimeout(() => exit(1), deadlineMs);
    const drain = setTimeout(() => {
      exitCode = 1;
      server.closeAllConnections();
    }, drainMs);
    try {
      stopBackgroundWork();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } catch (error) {
      exitCode = 1;
      logger.error('[shutdown] HTTP drain failed:', error.code || error.name);
    } finally {
      clearTimeout(drain);
    }

    try {
      if (database.isInitialized) await database.destroy();
    } catch (error) {
      exitCode = 1;
      logger.error('[shutdown] DB close failed:', error.code || error.name);
    } finally {
      clearTimeout(deadline);
    }
    exit(exitCode);
  }

  return () => {
    stopping ??= shutdown();
    return stopping;
  };
}

module.exports = createShutdown;
