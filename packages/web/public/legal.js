/* Legal pages: show the language block that matches the site's chosen language.
   The language itself is owned by common.js (localStorage "aon_lang" + the header #lang-toggle); this file only mirrors that choice
   onto <html data-legal>, which legal.css uses to show one block and hide the other. Nothing here fetches or stores anything. */
(() => {
  const apply = () => {
    const lang = (window.AON && typeof window.AON.getLang === 'function' && window.AON.getLang()) || 'ar';
    document.documentElement.setAttribute('data-legal', lang === 'en' ? 'en' : 'ar');
  };
  document.addEventListener('DOMContentLoaded', apply);
  document.addEventListener('aon:lang', apply);
})();
