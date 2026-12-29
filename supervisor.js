import { fork } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// At most one child at a time. Give up on repeated failures rather than looping on bad config.
export function supervise({
  env = process.env,
  onReady = () => {},
  onFailure = () => {
    process.exitCode = 1;
  },
} = {}) {
  let child,
    restart,
    heartbeat,
    failures = 0,
    stopping = false,
    started,
    last,
    done;
  const closed = new Promise((r) => (done = r));
  function start() {
    started = last = Date.now();
    child = fork(new URL('./proxy-server.js', import.meta.url), [], {
      env,
      windowsHide: true,
      execArgv: [],
    });
    child.on('message', (msg) => {
      if (msg?.ready || msg === 'alive') last = Date.now();
      if (msg?.ready) {
        child.loadLabOrigin = msg.ready;
        onReady(child);
      }
    });
    heartbeat = setInterval(() => {
      if (Date.now() - last > 15000) child.kill('SIGKILL');
    }, 3000);
    child.on('error', () => console.error('Service process error.'));
    child.once('close', () => {
      clearInterval(heartbeat);
      child = null;
      if (stopping) return done();
      if (Date.now() - started >= 60000) failures = 0;
      if (++failures > 5) {
        onFailure();
        done();
        return;
      }
      console.error('Service interrupted. Restart attempt ' + failures + ' of 5.');
      restart = setTimeout(start, 500 * 2 ** (failures - 1));
    });
  }
  start();
  return async () => {
    if (!stopping) {
      stopping = true;
      clearTimeout(restart);
      if (!child) done();
      else {
        if (child.connected) child.send('stop', () => {});
        setTimeout(() => child?.kill('SIGKILL'), 5000).unref();
      }
    }
    await closed;
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stop = supervise();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
