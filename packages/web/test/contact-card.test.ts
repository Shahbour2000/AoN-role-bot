import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const pub = join(__dirname, '..', 'public');
const read = (f: string) => readFileSync(join(pub, f), 'utf8');

describe('the contact button opens a card instead of a dead profile link', () => {
  for (const page of ['landing.html', 'app.html']) {
    it(`${page}: the button is a button that controls the card`, () => {
      const html = read(page);
      expect(html).toContain('id="contact-pop"');
      expect(html).toMatch(/<button class="btn contact-btn js-contact" type="button" aria-haspopup="dialog" aria-controls="contact-pop"/);
      expect(html).toContain('id="contact-copy"');
      expect(html).toContain('id="contact-open"');
      expect(html).toContain('href="https://discord.com/users/1528418313527492658"');
      // the header button is not a link any more: a link that only reaches a login page is worse than a card
      expect(html).not.toMatch(/<a class="btn contact-btn/);
      expect(html).not.toMatch(/<a class="contact-link/);
    });
  }
  it('the card is wired up and the strings exist in both languages', () => {
    const js = read('common.js');
    expect(js).toContain('function initContact()');
    expect(js).toContain('initContact();');
    expect(js).toContain("'Escape'");
    const i18n = read('i18n.js');
    for (const k of ['contact_handle', 'contact_copy', 'contact_copied', 'contact_open', 'contact_hint']) {
      expect(i18n.split(`${k}:`).length - 1).toBe(2); // Arabic and English
    }
    expect(i18n).toContain("'@abudujana15'");
  });

  it('the footer carries only the credit, privacy and terms, and has room for a fourth link', () => {
    for (const page of ['landing.html', 'app.html']) {
      const html = read(page);
      const footer = /<footer class="footer">([\s\S]*?)<\/footer>/.exec(html)?.[1] ?? '';
      expect(footer).toContain('Developed by');
      expect(footer).toContain('href="/privacy"');
      expect(footer).toContain('href="/terms"');
      expect(footer).toContain('<nav class="footer-links"');
      expect(footer).not.toContain('js-contact');
      expect(footer).not.toContain('footer_note');
      expect(footer).not.toContain('Reads game data');
    }
  });
});
