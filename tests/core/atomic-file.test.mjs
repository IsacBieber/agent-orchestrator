import assert from 'node:assert/strict';
import { test } from 'node:test';
import { replaceFile } from '../../src/core/atomic-file.mjs';

test('atomic rename retries only transient Windows errors without deleting the destination', async () => {
  const waits = [];
  let calls = 0;
  await replaceFile('staged', 'committed', {
    platform: 'win32', wait: async ms => { waits.push(ms); },
    renameFile: async (source, target) => {
      assert.equal(source, 'staged');
      assert.equal(target, 'committed');
      if (++calls < 4) throw Object.assign(new Error('sharing violation'), { code: ['EPERM', 'EACCES', 'EBUSY'][calls - 1] });
    },
  });
  assert.equal(calls, 4);
  assert.deepEqual(waits, [10, 20, 40]);
  for (const [platform, code, expected] of [['win32', 'EPERM', 7], ['linux', 'EPERM', 1], ['win32', 'ENOENT', 1]]) {
    calls = 0;
    await assert.rejects(replaceFile('staged', 'committed', {
      platform, wait: async () => {}, renameFile: async () => {
        calls++;
        throw Object.assign(new Error('rename failed'), { code });
      },
    }), { code });
    assert.equal(calls, expected);
  }
});
