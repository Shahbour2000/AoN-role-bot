(() => {
  const { el } = window.AON;
  const $ = (id) => document.getElementById(id);
  document.addEventListener('DOMContentLoaded', async () => {
    if (new URLSearchParams(location.search).get('error') === 'login_failed') $('login-error').hidden = false;
    // Both calls are best-effort and time-boxed: the page is fully usable (login link, dashboard link) if either fails or hangs.
    const get = (path) => fetch(path, { credentials: 'same-origin', signal: AbortSignal.timeout(8000) });
    try {
      const pub = await (await get('/api/public')).json();
      if (typeof pub.inviteUrl === 'string' && pub.inviteUrl.startsWith('https://discord.com/')) for (const id of ['add-bot', 'add-bot-2']) $(id).href = pub.inviteUrl;
    } catch { /* keep the login fallback */ }
    try {
      const me = await get('/api/session');
      if (!me.ok) return;
      // Signed in: the sign-in button becomes the account (avatar + username), linking to the dashboard. The avatar hash is
      // validated before it is put into a URL, exactly like the server icons in app.js; without one the initials stand in.
      const { user = {} } = await me.json();
      const name = String(user.username || '');
      const id = /^\d{5,25}$/.test(String(user.id)) ? String(user.id) : '';
      const hash = typeof user.avatar === 'string' && /^[a-z0-9_]{5,64}$/i.test(user.avatar) ? user.avatar : '';
      const pill = $('user-pill');
      if (id && hash) $('user-initial').replaceWith(el('img', { class: 'u-avatar img', src: `https://cdn.discordapp.com/avatars/${id}/${hash}.png?size=64`, alt: '', width: 28, height: 28 }));
      else $('user-initial').textContent = name.slice(0, 1).toUpperCase();
      $('user-name').textContent = name;
      pill.title = name; pill.hidden = false; $('login-btn').hidden = true;
      const od = $('open-dashboard'); if (od) od.hidden = true;
    } catch { /* anonymous */ }
  });
})();
