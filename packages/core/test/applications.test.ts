import { describe, expect, it } from 'vitest';
import {
  APPLICATION_RULES, APPLICATION_STATUSES, applicationButtonId, applicationChannelName, canReview, canTransition, channelBackoffMs, channelMarker, computeExpiry,
  isApplicationType, isTerminalStatus, normalizeExpiryDays, parseApplicationButtonId, parseChannelMarker,
} from '../src/index.js';

const ID = '0b6f6a52-3c1e-4c8b-9a52-0123456789ab';

describe('application state machine', () => {
  it('only a pending application can change, and never back to pending', () => {
    for (const to of APPLICATION_STATUSES) expect(canTransition('pending', to)).toBe(to !== 'pending');
    for (const from of APPLICATION_STATUSES.filter((s) => s !== 'pending')) for (const to of APPLICATION_STATUSES) expect(canTransition(from, to)).toBe(false);
  });
  it('terminal statuses', () => {
    expect(isTerminalStatus('pending')).toBe(false);
    for (const s of ['approved', 'rejected', 'expired', 'cancelled'] as const) expect(isTerminalStatus(s)).toBe(true);
  });
  it('type guard', () => {
    expect(isApplicationType('citizenship')).toBe(true); expect(isApplicationType('embassy')).toBe(true);
    expect(isApplicationType('treaty')).toBe(false); expect(isApplicationType(undefined)).toBe(false);
  });
});

describe('channel names', () => {
  it('are zero padded per type and keep growing past four digits', () => {
    expect(applicationChannelName('citizenship', 1)).toBe('citizenship-0001');
    expect(applicationChannelName('citizenship', 42)).toBe('citizenship-0042');
    expect(applicationChannelName('embassy', 9999)).toBe('embassy-9999');
    expect(applicationChannelName('embassy', 10000)).toBe('embassy-10000');
  });
  it('refuse nonsense numbers', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => applicationChannelName('citizenship', bad)).toThrow(RangeError);
  });
});

describe('expiry', () => {
  it('clamps to the allowed range and falls back to the default', () => {
    expect(normalizeExpiryDays(7)).toBe(7); expect(normalizeExpiryDays(0)).toBe(1); expect(normalizeExpiryDays(500)).toBe(APPLICATION_RULES.maxExpiryDays);
    expect(normalizeExpiryDays('14')).toBe(14);
    for (const bad of [undefined, null, 'abc', '', 2.5, Number.NaN]) expect(normalizeExpiryDays(bad)).toBe(APPLICATION_RULES.defaultExpiryDays);
  });
  it('adds whole days', () => {
    expect(computeExpiry(new Date('2026-12-01T00:00:00Z'), 7).toISOString()).toBe('2026-12-08T00:00:00.000Z');
  });
  it('back-off grows and then repeats its last value', () => {
    const t = APPLICATION_RULES.channelBackoffMs;
    expect(channelBackoffMs(1)).toBe(t[0]); expect(channelBackoffMs(3)).toBe(t[2]); expect(channelBackoffMs(99)).toBe(t[t.length - 1]); expect(channelBackoffMs(0)).toBe(t[0]);
  });
});

describe('channel marker', () => {
  it('round-trips and is found inside a longer topic', () => {
    expect(parseChannelMarker(channelMarker(ID))).toBe(ID);
    expect(parseChannelMarker(`Review of a citizenship request (${channelMarker(ID.toUpperCase())})`)).toBe(ID);
  });
  it('ignores topics that are not ours', () => {
    for (const t of [null, undefined, '', 'general chat', 'aon-app:not-a-uuid', 'aon-app:0b6f6a52']) expect(parseChannelMarker(t)).toBeNull();
  });
});

describe('reviewer authorization', () => {
  const base = { reviewerId: 'rev', applicantId: 'app', canManageGuild: false, hasTrustedRole: false };
  it('needs Manage Server / Administrator or a trusted role', () => {
    expect(canReview(base)).toEqual({ ok: false, reason: 'not_authorized' });
    expect(canReview({ ...base, canManageGuild: true })).toEqual({ ok: true });
    expect(canReview({ ...base, hasTrustedRole: true })).toEqual({ ok: true });
  });
  it('nobody reviews their own application, not even an administrator', () => {
    expect(canReview({ ...base, reviewerId: 'app', canManageGuild: true })).toEqual({ ok: false, reason: 'self_review' });
    expect(canReview({ ...base, reviewerId: 'app', hasTrustedRole: true })).toEqual({ ok: false, reason: 'self_review' });
  });
  it('being the applicant without authority is reported as not authorized', () => {
    expect(canReview({ ...base, reviewerId: 'app' })).toEqual({ ok: false, reason: 'not_authorized' });
  });
});

describe('button ids', () => {
  it('carry only the action and the application id', () => {
    expect(applicationButtonId('approve', ID)).toBe(`ap:approve:${ID}`);
    expect(parseApplicationButtonId(`ap:reject:${ID}`)).toEqual({ action: 'reject', applicationId: ID });
    expect(parseApplicationButtonId(`AP:approve:${ID}`)).toBeNull();
  });
  it('reject anything that is not exactly an action and a uuid', () => {
    for (const bad of ['', 'ap:approve:', `ap:delete:${ID}`, `ap:approve:${ID}:extra`, `ap:approve:${ID};drop`, 'vt:open', `ap:approve:123`]) expect(parseApplicationButtonId(bad)).toBeNull();
  });
});
