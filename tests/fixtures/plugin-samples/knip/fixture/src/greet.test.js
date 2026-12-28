import assert from 'node:assert/strict';
import test from 'node:test';
import { greet } from './greet.js';

test('greet', () => assert.equal(greet('Ada'), 'Hello, Ada'));
