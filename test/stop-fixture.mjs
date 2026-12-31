import assert from 'node:assert/strict';

// 'close' includes all stdio. Register that listener at spawn, before any RPC.
// A busy runner can take longer than three seconds to finish after EOF. Give
// the process time to drain, but keep the guard below the 30 s test deadline.
export async function stopFixture(child, closed, stderr, terminate = false) {
  const running = () => child.exitCode === null && child.signalCode === null;
  let requested = false;
  if (running()) {
    if (terminate) requested = child.kill('SIGTERM');
    else child.stdin.end();
  }
  const grace = 10_000;
  let expired = false;
  const guard = setTimeout(() => {
    if (!running()) return;
    expired = true;
    child.kill('SIGKILL');
  }, grace);
  try {
    const [code, signal] = await closed;
    if (
      !expired &&
      ((code === 0 && signal === null) || (requested && code === null && signal === 'SIGTERM'))
    )
      return;
    const reason = expired ? `timeout after ${grace} ms` : 'unexpected exit';
    const mode = terminate ? 'daemon' : 'stdio';
    assert.fail(`${mode} fixture ${reason} (code=${code}, signal=${signal})\n${stderr()}`);
  } finally {
    clearTimeout(guard);
  }
}
