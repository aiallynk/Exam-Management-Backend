import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateSecurePassword, validatePasswordStrength } from '../utils/passwordValidator.js';

test('generated passwords remain valid without using Math.random', () => {
  const originalRandom = Math.random;
  Math.random = () => { throw new Error('Math.random must not generate passwords'); };
  try {
    for (let index = 0; index < 20; index += 1) {
      const password = generateSecurePassword();
      assert.equal(password.length, 12);
      assert.equal(validatePasswordStrength(password), true);
    }
  } finally {
    Math.random = originalRandom;
  }
});
