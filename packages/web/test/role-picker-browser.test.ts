import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

/** Found in a real browser: arrow keys left the highlight out of sight, Tab went into the list and lost the focus, and a long warning hid the role's name. */
const PUB = join(__dirname, '..', 'public');
const read = (f: string) => readFileSync(join(PUB, f), 'utf8');

function mount() {
  const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only', url: 'https://x.test/', pretendToBeVisual: true });
  const w = dom.window as any; const followed: string[] = [];
  w.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) { followed.push(this.querySelector('.picker-name')!.textContent!); };
  for (const f of ['i18n.js', 'common.js', 'picker.js']) w.eval(read(f));
  const key = (el: Element, k: string) => el.dispatchEvent(new w.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  return { w, followed, key };
}
const roles = [0, 1, 2].map((i) => ({ id: `90000${i}`, name: `Role ${i}`, color: 0, manageable: true }));

describe('pickers with the keyboard', () => {
  it('the role list follows the highlight and is not a Tab stop', () => {
    const { w, followed, key } = mount();
    const el = w.AON.rolePicker({ roles }); w.document.body.append(el);
    const input = el.querySelector('input'); input.dispatchEvent(new w.Event('focus'));
    key(input, 'ArrowDown'); key(input, 'ArrowDown'); key(input, 'ArrowUp');
    expect(followed).toEqual(['Role 0', 'Role 1', 'Role 0']);
    expect(el.querySelector('ul').tabIndex).toBe(-1);
  });
  it('the country list already did: it still does, once per key', async () => {
    const { w, followed, key } = mount();
    const pk = w.AON.entityPicker({ type: 'country', guildId: '1', label: 'x', api: async () => ({ ok: true, data: { items: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], total: 2, verified: true } }) });
    w.document.body.append(pk.el); const input = pk.el.querySelector('input'); input.dispatchEvent(new w.Event('focus'));
    await new Promise((r) => setTimeout(r, 20));
    key(input, 'ArrowDown'); key(input, 'End');
    expect(followed).toEqual(['A', 'B']);
  });
  it('the role field has no margin inside its box, so it lines up with the fields beside it', () => {
    expect(read('app.css')).toMatch(/\.rolepick \.rp-search \{ inline-size: 100%; margin: 0; \}/);
    expect(read('app.css')).not.toMatch(/\.rp-search \{[^}]*margin-block-start/);
  });
  it('a long note wraps under the role name', () => {
    const css = read('app.css');
    expect(css).toMatch(/\.rolepick \.picker-opt \{ flex-wrap: wrap; \}/);
    expect(css).toMatch(/\.rolepick \.picker-opt \.badge \{ white-space: normal;/);
  });
});
