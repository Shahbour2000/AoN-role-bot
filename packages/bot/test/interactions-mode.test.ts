import { describe, expect, it } from 'vitest';
import { parseInteractionsMode } from '../src/config.js';

describe('AON_INTERACTIONS (the switch that lets exactly one instance answer interactions)', () => {
  it('on by default; off disables; anything else is a startup error, never a silent default', () => {
    expect(parseInteractionsMode(undefined)).toBe(true); expect(parseInteractionsMode(' ON ')).toBe(true); expect(parseInteractionsMode('off')).toBe(false);
    expect(() => parseInteractionsMode('false')).toThrow(/on or off/); expect(() => parseInteractionsMode('')).toThrow(/on or off/);
  });
});
