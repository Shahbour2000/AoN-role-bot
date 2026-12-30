#!/usr/bin/env python3
"""Stale-response protection and the entity picker's controls, in a real browser.

The shipped files of packages/web/public run in Chromium against a local HTTP server that holds every API answer until the
check releases it, and notes when the browser closes a held connection (an aborted fetch). The API is a stand-in:
no Discord, no game, no database. Not run by CI.

    python3 scripts/browser-check/picker_stale.py        # needs: pip install playwright && playwright install chromium
"""
import json, mimetypes, pathlib, re, select, socket, sys, threading, time, traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from playwright.sync_api import sync_playwright

PUB = pathlib.Path(__file__).resolve().parents[2] / 'packages' / 'web' / 'public'
G, G2 = '100000001', '100000002'
PICKER_PAGE = ('<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/static/app.css">'
               '<body><div id="host" style="max-width:480px;padding:16px"></div><button class="btn" id="below">below</button>'
               '<script src="/static/i18n.js"></script><script src="/static/common.js"></script><script src="/static/picker.js"></script>')
calls, fixed = [], []


class Call:
    def __init__(self, method, url):
        self.method, self.url, self.aborted, self.done = method, url, False, False
        self.answer, self.ev = (200, {}), threading.Event()

    def reply(self, data, status=200):
        self.answer, self.done = (status, data), True
        self.ev.set()
        time.sleep(0.05)

    def fail(self):
        self.reply({'error': 'game_unavailable'}, 502)


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, status, body, ctype):
        try:
            self.send_response(status)
            self.send_header('content-type', ctype)
            self.send_header('cache-control', 'no-store')
            self.send_header('content-length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except OSError:
            pass

    def do_POST(self):
        self.rfile.read(int(self.headers.get('content-length') or 0))
        self.do_GET()

    do_PUT = do_DELETE = do_POST

    def do_GET(self):
        path = self.path.split('?')[0]
        if path == '/picker':
            return self.send(200, PICKER_PAGE.encode(), 'text/html')
        if path == '/app' or path.startswith('/static/'):
            f = PUB / ('app.html' if path == '/app' else path[len('/static/'):])
            if not f.is_file():
                return self.send(404, b'', 'text/plain')
            return self.send(200, f.read_bytes(), mimetypes.guess_type(f.name)[0] or 'application/octet-stream')
        for pattern, data in fixed:
            if re.search(pattern, self.path):
                return self.send(200, json.dumps(data).encode(), 'application/json')
        call = Call(self.command, self.path)
        calls.append(call)
        while not call.ev.wait(0.02):
            if select.select([self.connection], [], [], 0)[0]:
                try:
                    gone = not self.connection.recv(1, socket.MSG_PEEK)
                except OSError:
                    gone = True
                if gone:
                    call.aborted = True
                    return
        self.send(call.answer[0], json.dumps(call.answer[1]).encode(), 'application/json')


# ---------------------------------------------------------------- helpers
page = None
BASE = ''


def until(fn, label, secs=8):
    end = time.time() + secs
    while True:
        v = fn()
        if v:
            return v
        if time.time() > end:
            raise AssertionError(f'timeout: {label}')
        page.wait_for_timeout(20)


def pending(part):
    return [c for c in calls if not c.done and not c.aborted and re.search(part, c.url)]


def sent(part, n=1):
    """The n-th unanswered, not aborted request matching `part`."""
    return until(lambda: (pending(part) + [None] * n)[n - 1], f'request {part} #{n}')


def aborted(call):
    until(lambda: call.aborted, f'browser did not close {call.url}')


def text(sel):
    return page.evaluate('s => document.querySelector(s)?.textContent ?? ""', sel)


def has(sel, part):
    until(lambda: part in text(sel), f'"{part}" in {sel}: {text(sel)[:200]}')


def lacks(sel, part):
    page.wait_for_timeout(100)
    assert part not in text(sel), f'"{part}" should not be in {sel}'


def btn(scope, name):
    return page.locator(scope).get_by_role('button', name=name, exact=True)


def items(names, total=None):
    return {'items': [{'id': n.lower().replace(' ', '-'), 'name': n} for n in names], 'total': total or len(names),
            'needsQuery': False, 'verified': True}


def mount(opts="{type:'country'}"):
    page.goto(BASE + '/picker')
    page.evaluate('''o => { const api = async (method, url, _b, x) => { try { const r = await fetch(url, { method, signal: x?.signal });
        return { ok: r.ok, status: r.status, data: await r.json() }; } catch { return { ok: false, status: 0, data: {} }; } };
      window.pk = AON.entityPicker({ api, guildId: '1', label: 'Country', ...eval('(' + o + ')') }); document.getElementById('host').append(pk.el); }''', opts)


BOX = 'input[role=combobox]'
ROWS = 'li.picker-opt .picker-name'
names = lambda: page.locator(ROWS).all_text_contents()
value = lambda: page.evaluate('pk.value()')
twenty = [f'Country {i:02}' for i in range(20)]
rest = [f'Country {i:02}' for i in range(20, 40)]


def app(hash_, answers):
    fixed[:] = [(r'^/api/session$', {'user': {'id': '42', 'username': 'u'}, 'csrfToken': 'c'}), (r'/names\?', {}), *answers]
    page.goto(f'{BASE}/app{hash_}')


GUILDS = {'guilds': [{'id': i, 'name': n, 'icon': None, 'installed': True, 'access': 'admin'} for i, n in ((G, 'First'), (G2, 'Second'))]}
GL = (r'^/api/guilds$', GUILDS)


# ---------------------------------------------------------------- the picker alone
def picker_typing():
    mount(); page.click(BOX); old = sent(r'q=&')
    page.keyboard.type('su'); aborted(old)
    sent(r'q=su').reply(items(['Sudan'])); until(lambda: names() == ['Sudan'], 'Sudan')


def picker_country_switch():
    mount("{type:'party', getCountryId: () => window.cc || 'eg'}"); page.click(BOX); eg = sent('countryId=eg')
    page.evaluate("window.cc='sd'; pk.refresh()"); aborted(eg)
    sent('countryId=sd').reply(items(['Sudanese Unity'])); until(lambda: names() == ['Sudanese Unity'], 'new country only')


def open_forty():
    mount(); page.click(BOX); sent('offset=0').reply(items(twenty, 40)); until(lambda: len(names()) == 20, '20 rows')


def show_more_mouse():
    open_forty(); btn('.picker', 'Show more').click(timeout=3000)
    sent('offset=20').reply(items(rest, 40)); until(lambda: len(names()) == 40, '40 rows')
    assert value() is None, f'a row was chosen: {value()}'
    assert page.locator('.picker-list').is_visible(), 'list closed'


def show_more_keyboard():
    open_forty(); page.keyboard.press('Tab')
    assert page.evaluate('document.activeElement.textContent') == 'Show more', 'Tab did not reach Show more'
    page.keyboard.press('Enter'); sent('offset=20').reply(items(rest, 40)); until(lambda: len(names()) == 40, '40 rows')
    assert page.evaluate("document.activeElement.getAttribute('role')") == 'combobox', 'focus lost'


def failed_more_then_retry():
    open_forty(); btn('.picker', 'Show more').click(timeout=3000); sent('offset=20').fail()
    until(lambda: btn('.picker', 'Retry').is_visible(), 'Retry')
    assert page.locator('.picker-note').is_visible() and len(names()) == 20, 'error not shown with the rows kept'
    btn('.picker', 'Retry').click(timeout=3000); sent('offset=20').reply(items(rest, 40)); until(lambda: len(names()) == 40, '40 rows')
    assert value() is None


def failed_first_then_retry():
    mount(); page.click(BOX); sent('offset=0').fail(); btn('.picker', 'Retry').click(timeout=3000)
    sent('offset=0').reply(items(['Sudan'])); until(lambda: names() == ['Sudan'] and page.locator('.picker-list').is_visible(), 'listed')


def closing():
    open_forty(); page.mouse.click(1100, 700); until(lambda: not page.locator('.picker-list').is_visible(), 'outside click closes')
    page.click(BOX); page.keyboard.press('Tab'); page.keyboard.press('Tab')
    until(lambda: not page.locator('.picker-list').is_visible(), 'tabbing past closes')
    page.click(BOX); page.keyboard.press('Tab'); page.keyboard.press('Escape')
    until(lambda: not page.locator('.picker-list').is_visible(), 'Escape on Show more closes')


def phone_and_arabic():
    for lang, width in (('en', 360), ('ar', 360), ('ar', 1280)):
        page.set_viewport_size({'width': width, 'height': 740}); page.goto(BASE + '/picker')
        page.evaluate("l => AON.setLang(l)", lang)
        page.evaluate('''() => { window.pk = AON.entityPicker({ type: 'country', guildId: '1', label: 'x', api: async () => ({ ok: true, data: { total: 40, verified: true,
          items: [...Array(20)].map((_, i) => ({ id: 'c' + i, name: 'A very long country name '.repeat(3) + i })) } }) }); document.getElementById('host').append(pk.el); }''')
        page.click(BOX); more = page.locator('.picker-foot button').first; until(more.is_visible, 'more')
        assert page.evaluate('''() => { const b = document.querySelector('.picker-foot button'), r = b.getBoundingClientRect();
          return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === b; }'''), f'button covered ({lang} {width})'
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), f'sideways scroll ({lang} {width})'
    page.set_viewport_size({'width': 1280, 'height': 900})


# ---------------------------------------------------------------- the dashboard pages
link = lambda n: {'id': n, 'discordUserId': '900', 'playerId': n, 'username': n, 'status': 'verified', 'method': 'company_verified',
                  'conflict': False, 'lastDamage': 1, 'lastSyncedAt': None}


def players_search():
    app(f'#/g/{G}/players', [GL, (r'/review-queue$', {'items': []})])
    first = sent(r'/links\?$'); page.fill('#pl-search', 'bo'); aborted(first)
    sent('q=bo').reply({'links': [link('Bob')]}); has('#tab-content', 'Bob')


def applications_filter():
    app(f'#/g/{G}/applications', [GL, (r'/applications/settings$', {'canEdit': True, 'settings': {'expiryDays': 7}, 'missingPermissions': []}), (r'/categories$', {'categories': []})])
    row = lambda n, s: {'id': n, 'type': 'citizenship', 'status': s, 'applicantDiscordId': '900', 'playerId': n, 'playerUsername': n, 'channel': {'state': 'ok'}, 'completion': {}}
    old = sent('status=pending'); page.select_option('#ap-filter', 'rejected'); aborted(old)
    sent('status=rejected').reply({'items': [row('Rita', 'rejected')]}); has('#ap-queue', 'Rita'); lacks('#ap-queue', 'Pete')


def embassy_history():
    app(f'#/g/{G}/embassies', [GL, (r'/embassies$', {'enabled': True, 'canEdit': True, 'canConfigure': True, 'settings': {}, 'embassies': [], 'pendingGrants': [], 'configProblems': [], 'needsAttention': 0, 'discordAvailable': True}),
        (r'/roles$', {'roles': []}), (r'/channels$', {'channels': []}), (r'/categories$', {'categories': []}), (r'/embassies/panel$', {'defaults': {'en': {}}, 'settings': {}, 'review': {'template': {}, 'limits': {}, 'placeholders': []}})])
    row = lambda c: {'id': c, 'discordUserId': '900', 'playerId': 'p', 'countryName': c, 'office': 'president', 'method': 'manual', 'status': 'active', 'check': {}, 'createdAt': '2026-12-01T00:00:00Z'}
    old = sent('state=all'); page.select_option('#em-hist-state', 'live'); aborted(old)
    sent('state=live').reply({'items': [row('Libya')], 'total': 1}); has('#em-history', 'Libya'); lacks('#em-history', 'Oman')


def templates_runs():
    app(f'#/g/{G}/templates', [GL])
    summary = lambda i: {'id': i, 'kind': 'country', 'version': 1, 'status': 'completed', 'createdAt': '2026-12-01T00:00:00Z'}
    sent('/templates$').reply({'available': True, 'canEdit': True, 'kinds': [], 'runs': [summary('r1'), summary('r2')], 'active': None})
    until(lambda: page.locator('#tpl-runs tbody tr').count() == 2, 'runs')
    details = page.locator('#tpl-runs tbody tr').get_by_role('button', name='Details')
    details.nth(0).click(); one = sent('/runs/r1'); details.nth(1).click(); aborted(one)
    sent('/runs/r2').reply({'run': summary('r2'), 'steps': [{'type': 'role', 'key': 'from-r2', 'action': 'create', 'state': 'done'}], 'events': []}); has('#tpl-run', 'from-r2')


def server_switcher():
    app(f'#/g/{G}/audit', [(r'/audit\?', {'events': []})])
    first = sent(r'^/api/guilds$'); page.evaluate('h => location.hash = h', f'#/g/{G2}/audit'); aborted(first)
    sent(r'^/api/guilds$').reply(GUILDS); has('#switcher .name', 'Second')


def audit_load_more():
    app(f'#/g/{G}/audit', [GL])
    events = lambda n: [{'createdAt': '2026-12-01T00:00:00Z', 'actor': None, 'action': 'a', 'target': None} for _ in range(n)]
    sent(r'/audit\?').reply({'events': events(50), 'nextBefore': 7})
    more = page.locator('#tab-content .row button'); more.click(); x = sent('before=7'); more.click(); aborted(x)
    sent('before=7').reply({'events': events(1), 'nextBefore': None})
    until(lambda: page.locator('#tab-content tbody tr').count() == 51, '51 rows')


VERIFY = [(r'/verification$', {'channelId': None, 'last30d': {}, 'linkedMembers': {'total': 0, 'byMethod': {}}, 'recent': []}), (r'/channels$', {'channels': []}),
          (r'/verification/panel$', {}), (r'/roles$', {'roles': []}), (r'/verification/log$', {})]
event = lambda i: {'id': i, 'kind': 'verified', 'createdAt': '2026-12-01T00:00:00Z', 'discordUserId': '900', 'discordUsername': i, 'discordDisplayName': i, 'playerId': i,
                   'playerUsername': i, 'payload': {'rolesAdded': [], 'rolesRemoved': []}, 'delivery': {'status': 'sent', 'attempts': 1}}


def verification_history():
    app(f'#/g/{G}/verify', [GL, *VERIFY])
    sent('/verification/history').reply({'items': [event('first')], 'nextCursor': 'c1', 'names': {}})
    page.click('#vh-more'); page2 = sent('cursor=c1'); page.fill('#vh-q', 'bo'); aborted(page2)
    sent('q=bo').reply({'items': [event('bob')], 'nextCursor': None, 'names': {}}); has('#vh-rows', 'bob'); lacks('#vh-rows', 'first')


def sync_status():
    app(f'#/g/{G}/sync', [GL, (r'/settings$', {'settings': {}}), (r'/diagnostics$', {}), (r'/sync/cancel$', {}), (r'/sync/jobs$', {'jobs': []})])
    status = {'enabled': True, 'intervalHours': 6, 'running': False, 'lastJob': None, 'lastSuccess': None}
    old = sent('/sync/status'); btn('#tab-content', 'Cancel sync').click(); aborted(old)
    sent('/sync/status').reply(status); has('#sync-status', 'Idle')


def review_queue():
    app(f'#/g/{G}/players', [GL, (r'/links\?', {'links': []}), (r'/approve$', {})])
    q = lambda n: {'id': n, 'kind': 'pending_link', 'discordUserId': '900', 'playerId': n, 'username': n, 'at': '2026-12-01T00:00:00Z'}
    sent('/review-queue').reply({'items': [q('One'), q('Two')]}); approve = btn('#review-queue', 'Approve').first
    approve.click(); old = sent('/review-queue'); approve.click(); aborted(old)
    sent('/review-queue').reply({'items': [q('Two')]}); has('#review-queue', 'Two'); lacks('#review-queue', 'One')


def member_details():
    app(f'#/g/{G}/players', [GL, (r'/review-queue$', {'items': []}), (r'/links\?', {'links': [link('Alice')]}), (r'/resync$', {'added': [], 'removed': []})])
    btn('#tab-content', 'Details').click(); sent('/explain').reply({'note': 'first-view', 'preview': None})
    resync = page.locator('.overlay .btn.primary'); resync.click(); old = sent('/explain')
    until(resync.is_enabled, 'resync enabled'); resync.click(); aborted(old)
    sent('/explain').reply({'note': 'newer-view', 'preview': None}); has('.overlay', 'newer-view')


def history_detail():
    app(f'#/g/{G}/verify', [GL, *VERIFY])
    sent(r'/verification/history\?').reply({'items': [event('aaa'), event('bbb')], 'nextCursor': None, 'names': {}})
    details = page.locator('#vh-rows tr').get_by_role('button', name='Details'); until(lambda: details.count() == 2, 'rows')
    details.nth(0).click(); a = sent('/history/aaa'); details.nth(1).click(); aborted(a)
    sent('/history/bbb').reply({'item': event('bbb'), 'names': {}}); has('#vh-detail', 'bbb'); lacks('#vh-detail', 'aaa')


def card_messages():
    app(f'#/g/{G}/card', [GL, (r'/messages/\w+$', {})])
    settings = {'hidden': [], 'accent': None, 'footer': None}
    msg = lambda n: {'playerId': n, 'username': n, 'message': 'hi', 'updatedAt': '2026-12-01T00:00:00Z'}
    sent('/profile-card').reply({'settings': settings, 'messages': []}); sent('/profile-card').reply({'settings': settings, 'messages': [msg('One'), msg('Two')]})
    remove = btn('#cd-messages', 'Remove').first; remove.click(); old = sent('/profile-card'); remove.click(); aborted(old)
    sent('/profile-card').reply({'settings': settings, 'messages': [msg('Two')]}); has('#cd-messages', 'Two'); lacks('#cd-messages', 'One')


def name_lookup():
    app(f'#/g/{G}/players', [GL, (r'/review-queue$', {'items': []})])
    fixed[:] = [f for f in fixed if f[0] != r'/names\?']          # this check releases the lookups by hand
    sent(r'/links\?$').reply({'links': [link('x')]}); old = sent(r'/names\?'); page.fill('#pl-search', 'x')
    sent('q=x').reply({'links': [link('x')]})
    # Chromium holds a second GET of the same URL until the first one answers, so here the answers arrive in order.
    old.reply({'users': {'900': {'state': 'unavailable'}}})
    sent(r'/names\?').reply({'users': {'900': {'state': 'ok', 'name': 'Nour'}}})
    has('#tab-content', 'Nour')


def overview_rail():
    app('#/', [(r'/audit\?', {'events': []})])
    old = sent(r'^/api/guilds$'); page.evaluate('h => location.hash = h', f'#/g/{G}/audit')
    old.reply(GUILDS)                                        # the same URL twice: in order, as above
    sent(r'^/api/guilds$').reply(GUILDS)
    until(lambda: page.evaluate("document.querySelector('.rail-item.active')?.dataset.rail") == G, 'rail mark')


CHECKS = [picker_typing, picker_country_switch, show_more_mouse, show_more_keyboard, failed_more_then_retry, failed_first_then_retry, closing, phone_and_arabic,
          players_search, applications_filter, embassy_history, templates_runs, server_switcher, audit_load_more, verification_history, sync_status,
          review_queue, member_details, history_detail, card_messages, name_lookup, overview_rail]


def main():
    global page, BASE
    server = ThreadingHTTPServer(('127.0.0.1', 0), H)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    BASE = f'http://127.0.0.1:{server.server_port}'
    failed = 0
    with sync_playwright() as p:
        browser = p.chromium.launch()
        for check in CHECKS:
            context = browser.new_context(viewport={'width': 1280, 'height': 900})
            context.add_init_script("if (!localStorage.getItem('aon_lang')) localStorage.setItem('aon_lang', 'en')")
            page = context.new_page()
            errors = []
            page.on('pageerror', lambda e: errors.append(str(e)))
            calls.clear(); fixed.clear()
            try:
                check()
                assert not errors, errors
                print('PASS', check.__name__)
            except Exception as e:
                failed += 1
                print('FAIL', check.__name__, '-', str(e).splitlines()[0][:250] if str(e) else traceback.format_exc()[-300:])
            for c in calls:
                c.ev.set()
            context.close()
        print(f'{len(CHECKS) - failed}/{len(CHECKS)} passed, Chromium {browser.version}')
        browser.close()
    server.shutdown()
    sys.exit(1 if failed else 0)


if __name__ == '__main__':
    main()
