// Background transport owner. Startup configuration arrives over IPC, never argv or stdout.
import { startLocalService } from './local-service.mjs';

process.once('message', async options => {
  try {
    const service = await startLocalService(options);
    const stop = () => { void service.close().catch(() => { process.exitCode = 1; }); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    if (process.connected) process.send({ ready: true }, () => { if (process.connected) process.disconnect(); });
  } catch (error) {
    process.exitCode = 1;
    if (process.connected) process.send({ error: error.message, code: error.code }, () => { if (process.connected) process.disconnect(); });
  }
});
