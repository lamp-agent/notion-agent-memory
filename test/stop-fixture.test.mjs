import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import { stopFixture } from './stop-fixture.mjs';

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const actions = [];
  const child = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    stdin: { end: () => actions.push('EOF') },
    kill(signal) {
      actions.push(signal);
      return true;
    },
  });
  const closed = once(child, 'close');
  return {
    actions,
    child,
    stop: (terminate) => stopFixture(child, closed, () => 'fixture log', terminate),
    close(code, signal) {
      child.exitCode = code;
      child.signalCode = signal;
      child.emit('close', code, signal);
    },
  };
}

test('a slow but clean EOF does not trigger a forced shutdown', async (t) => {
  const f = fixture(t);
  const done = f.stop();
  t.mock.timers.tick(5000);
  assert.deepEqual(f.actions, ['EOF']);
  f.close(0, null);
  await done;
  t.mock.timers.tick(10000);
  assert.deepEqual(f.actions, ['EOF']);
});

test('a hung fixture is terminated and fails even if a late close reports success', async (t) => {
  const f = fixture(t);
  const done = f.stop();
  t.mock.timers.tick(10000);
  assert.deepEqual(f.actions, ['EOF', 'SIGKILL']);
  f.close(0, null);
  await assert.rejects(done, /stdio fixture timeout after 10000 ms.*\nfixture log/);
});

test('stdio rejects a signal and preserves stderr even when the exit code is null', async (t) => {
  const f = fixture(t);
  const done = f.stop();
  f.close(null, 'SIGTERM');
  await assert.rejects(done, /unexpected exit \(code=null, signal=SIGTERM\)\nfixture log/);
});

test('shutdown does not signal an already failed process', async (t) => {
  const f = fixture(t);
  f.close(1, null);
  await assert.rejects(f.stop(true), /daemon fixture unexpected exit \(code=1, signal=null\)/);
  assert.deepEqual(f.actions, []);
});

test('a requested daemon termination can close with SIGTERM', async (t) => {
  const f = fixture(t);
  const done = f.stop(true);
  f.close(null, 'SIGTERM');
  await done;
  assert.deepEqual(f.actions, ['SIGTERM']);
});

test('a daemon already stopped by a signal cannot claim a requested termination', async (t) => {
  const f = fixture(t);
  f.close(null, 'SIGTERM');
  await assert.rejects(f.stop(true), /unexpected exit/);
  assert.deepEqual(f.actions, []);
});

test('a delayed stream close does not signal a child that has already exited', async (t) => {
  const f = fixture(t);
  const done = f.stop();
  f.child.exitCode = 0;
  t.mock.timers.tick(10000);
  f.close(0, null);
  await done;
  assert.deepEqual(f.actions, ['EOF']);
});

test('a daemon that ignores its stop signal is force-closed and fails', async (t) => {
  const f = fixture(t);
  const done = f.stop(true);
  t.mock.timers.tick(10000);
  assert.deepEqual(f.actions, ['SIGTERM', 'SIGKILL']);
  f.close(null, 'SIGKILL');
  await assert.rejects(done, /daemon fixture timeout after 10000 ms.*signal=SIGKILL/);
});
