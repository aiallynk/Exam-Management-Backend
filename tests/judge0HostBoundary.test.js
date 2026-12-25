import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isRapidApiHostname } from '../services/judge0Service.js';

test('RapidAPI hostname matching accepts the real domain and rejects lookalikes', () => {
  assert.equal(isRapidApiHostname('rapidapi.com'), true);
  assert.equal(isRapidApiHostname('judge0-ce.p.rapidapi.com'), true);
  assert.equal(isRapidApiHostname('evilrapidapi.com'), false);
  assert.equal(isRapidApiHostname('rapidapi.com.evil.example'), false);
});
