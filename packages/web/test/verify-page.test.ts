import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** Found in a real browser: reason codes reached the screen, the detail card opened off screen, and a double press repeated a page of the timeline. */
const pub = join(__dirname, '..', 'public');
const js = readFileSync(join(pub, 'app.js'), 'utf8');
const win: { I18N?: Record<'ar' | 'en', Record<string, string>> } = {};
new Function('window', readFileSync(join(pub, 'i18n.js'), 'utf8'))(win);
const sync = readFileSync(join(__dirname, '..', '..', 'sync', 'src', 'verification-log.ts'), 'utf8');


describe('verification page', () => {
  const codes = [...new Set([
    ...sync.match(/export type LogFailure = ([^;]+);/)![1]!.matchAll(/'([a-z_]+)'/g),
    ...sync.matchAll(/markEventSkipped\(deps\.db, ev, '([a-z_]+)'\)/g),
    ...sync.matchAll(/error: '([a-z_]+)', nextAttemptAt/g),
  ].map((m) => m[1]!))];
  it.each(['ar', 'en'] as const)('has words for every reason a log message is not sent (%s)', (lang) => {
    expect(codes).toEqual(expect.arrayContaining(['missing_permissions', 'log_disabled', 'no_channel', 'sink_unavailable', 'guild_missing']));
    for (const c of [...codes, 'gave_up']) expect(win.I18N![lang][`vlog_r_${c}`], c).toBeTruthy();
    for (const c of codes) expect(js).toMatch(new RegExp(`LOG_REASONS = \\[[^\\]]*'${c}'`));
  });
  it('never prints a reason code as it came', () => { expect(js).not.toMatch(/\$\{it\.delivery\.error\}|e: o\.lastError \}/); });
});
