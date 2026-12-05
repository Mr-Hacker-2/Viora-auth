import test from 'node:test';
import assert from 'node:assert/strict';
import { generateRecoveryCodes, consumeRecoveryCode, withAccountLock } from '../recovery.js';

test('ten unique codes, hashed, single use, old set rejected after regeneration', () => {
  const a = generateRecoveryCodes(), b = generateRecoveryCodes();
  assert.equal(new Set(a.codes).size, 10);
  assert.ok(!a.hashes.includes(a.codes[0]));
  const left = consumeRecoveryCode(a.hashes, a.codes[0].toLowerCase());
  assert.equal(left.length, 9);
  assert.equal(consumeRecoveryCode(left, a.codes[0]), null);
  assert.equal(consumeRecoveryCode(b.hashes, a.codes[1]), null);
});

test('lock serialises concurrent redemption', async () => {
  const { codes, hashes } = generateRecoveryCodes();
  let stored = hashes;
  const redeem = () => withAccountLock('u', async () => {
    const left = consumeRecoveryCode(stored, codes[0]);
    await new Promise(r => setTimeout(r, 5));
    if (left) stored = left;
    return !!left;
  });
  assert.deepEqual(await Promise.all([redeem(), redeem()]), [true, false]);
});
