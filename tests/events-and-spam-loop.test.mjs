import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function createMemoryStorage(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        getItem(k) { return map.has(k) ? map.get(k) : null; },
        setItem(k, v) { map.set(String(k), String(v)); },
        removeItem(k) { map.delete(k); },
        clear() { map.clear(); },
        _dump() { return Object.fromEntries(map.entries()); }
    };
}

class MiniElement {
    constructor(tagName = 'div', id = '') {
        this.tagName = String(tagName).toUpperCase();
        this.id = id;
        this.value = '';
        this.disabled = false;
        this.checked = false;
        this.style = { cssText: '', display: '' };
        this.dataset = {};
        this.attributes = new Map();
        this.children = [];
        this.parentElement = null;
        this._listeners = new Map();
        this._classSet = new Set();
        this._text = '';
        this._html = '';
        this.onclick = null;
        this.scrollTop = 0;
        this.scrollHeight = 0;
    }

    get className() {
        return Array.from(this._classSet).join(' ');
    }

    set className(val) {
        this._classSet = new Set(String(val || '').split(/\s+/).filter(Boolean));
    }

    get classList() {
        const self = this;
        return {
            add(...names) { names.forEach(n => n && self._classSet.add(n)); },
            remove(...names) { names.forEach(n => self._classSet.delete(n)); },
            contains(name) { return self._classSet.has(name); },
            toggle(name, force) {
                const shouldAdd = force !== undefined ? Boolean(force) : !self._classSet.has(name);
                if (shouldAdd) self._classSet.add(name);
                else self._classSet.delete(name);
                return shouldAdd;
            }
        };
    }

    get textContent() {
        if (this.children.length > 0) {
            return this.children.map(c => c.textContent).join('');
        }
        return this._text;
    }

    set textContent(val) {
        this.children = [];
        this._html = '';
        this._text = String(val ?? '');
    }

    get innerHTML() {
        if (this._html) return this._html;
        if (this.children.length > 0) {
            return this.children.map(c => c.outerHTML).join('');
        }
        return this._text
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }

    set innerHTML(val) {
        this.children = [];
        this._text = String(val ?? '').replace(/<[^>]*>/g, '');
        this._html = String(val ?? '');
    }

    get outerHTML() {
        return `<${this.tagName.toLowerCase()}>${this.innerHTML}</${this.tagName.toLowerCase()}>`;
    }

    setAttribute(k, v) {
        this.attributes.set(k, String(v));
        if (k === 'id') this.id = String(v);
        if (k === 'class') this.className = String(v);
    }

    getAttribute(k) {
        return this.attributes.get(k) ?? null;
    }

    removeAttribute(k) {
        this.attributes.delete(k);
    }

    appendChild(child) {
        child.parentElement = this;
        this.children.push(child);
        this._html = '';
        return child;
    }

    remove() {
        if (this.parentElement) {
            this.parentElement.children = this.parentElement.children.filter(c => c !== this);
            this.parentElement = null;
        }
    }

    addEventListener(type, fn) {
        if (!this._listeners.has(type)) this._listeners.set(type, []);
        this._listeners.get(type).push(fn);
    }

    removeEventListener(type, fn) {
        if (!this._listeners.has(type)) return;
        this._listeners.set(type, this._listeners.get(type).filter(f => f !== fn));
    }

    click() {
        const ev = { preventDefault() {}, stopPropagation() {}, target: this };
        if (typeof this.onclick === 'function') this.onclick(ev);
        for (const fn of (this._listeners.get('click') || [])) {
            fn(ev);
        }
    }

    querySelector() { return null; }
    querySelectorAll() { return []; }
}

function createBrowserHarness({ localInit = {}, sessionInit = {}, fetchImpl } = {}) {
    const elementsById = new Map();
    const tabBtns = [];
    const tabContents = [];

    const registerEl = (id, tag = 'div', init = {}) => {
        const el = new MiniElement(tag, id);
        Object.assign(el, init);
        if (init.className) el.className = init.className;
        elementsById.set(id, el);
        return el;
    };

    registerEl('login-page', 'div', { className: 'page active' });
    registerEl('dashboard-page', 'div', { className: 'page' });
    registerEl('login-form', 'form');
    registerEl('login-error', 'p', { className: 'hidden' });
    registerEl('access-key-group', 'div');
    registerEl('access-key-input', 'input');
    registerEl('username-input', 'input');
    registerEl('password-input', 'input');
    registerEl('status-text', 'span', { textContent: 'Sẵn sàng' });
    registerEl('status-time', 'span');
    registerEl('toast-container', 'div');

    // Tabs
    for (const tabName of ['courses', 'register', 'events', 'future-schedule']) {
        const btn = registerEl(`tab-btn-${tabName}`, 'button', { className: tabName === 'courses' ? 'tab-btn active' : 'tab-btn' });
        btn.dataset.tab = tabName;
        tabBtns.push(btn);

        const content = registerEl(`tab-${tabName}`, 'div', { className: tabName === 'courses' ? 'tab-content active' : 'tab-content' });
        tabContents.push(content);
    }

    // Top event banner & badge
    registerEl('event-top-banner', 'div', { className: 'event-top-banner hidden' });
    registerEl('events-tab-badge', 'span', { className: 'tab-event-badge hidden' });

    // Events UI elements
    registerEl('event-notes-card', 'div', { className: 'uth-notes-card' });
    registerEl('event-notes-count-badge', 'span');
    registerEl('event-notes-list', 'div');
    registerEl('event-detail-workspace', 'div', { className: 'event-detail-workspace hidden' });
    registerEl('event-back-to-list-btn', 'button');
    registerEl('event-status-badge', 'span', { textContent: 'Đang mở đăng ký' });
    registerEl('event-detail-title', 'h3');
    registerEl('event-detail-description', 'div');
    registerEl('event-dates-section', 'div', { className: 'hidden' });
    registerEl('event-dates-grid', 'div');
    registerEl('event-objects-section', 'div', { className: 'hidden' });
    registerEl('event-objects-grid', 'div');
    registerEl('event-register-now-btn', 'button');
    registerEl('event-cancel-btn', 'button');
    registerEl('event-timer-input', 'input', { value: '' });
    registerEl('event-retry-input', 'input', { value: '0' });
    registerEl('event-delay-min-input', 'input', { value: '360' });
    registerEl('event-delay-max-input', 'input', { value: '560' });
    registerEl('event-auto-btn', 'button');
    registerEl('event-auto-stop-btn', 'button', { className: 'hidden' });
    registerEl('event-log', 'div');

    // Course registration UI elements
    registerEl('class-ids', 'textarea', { value: '' });
    registerEl('register-type', 'select', { value: 'main' });
    registerEl('register-mode', 'select', { value: 'browser' });
    registerEl('register-timer-input', 'input', { value: '' });
    registerEl('register-loop', 'input', { value: '0' });
    registerEl('register-delay', 'input', { value: '360' });
    registerEl('register-delay-max', 'input', { value: '560' });
    registerEl('start-register-btn', 'button');
    registerEl('stop-register-btn', 'button', { disabled: true });
    registerEl('register-log', 'div');

    // Step 2 modal elements
    registerEl('step2-auto-register-modal', 'div', { className: 'modal' });
    registerEl('spam-request-count', 'span', { textContent: '0' });
    registerEl('spam-courses-list', 'div');
    registerEl('spam-bottom-status', 'div');
    registerEl('step2-modal-log-box', 'div');
    registerEl('step2-modal-stop-btn', 'button');
    registerEl('step2-modal-retry-btn', 'button');
    registerEl('global-id-dot', 'input', { value: '77' });

    const studentIdSpan = new MiniElement('span');
    const bodyEl = new MiniElement('body');

    const document = {
        readyState: 'complete',
        documentElement: new MiniElement('html'),
        body: bodyEl,
        createElement(tag) { return new MiniElement(tag); },
        getElementById(id) { return elementsById.get(id) || null; },
        querySelector(sel) {
            if (sel === '.student-id') return studentIdSpan;
            return null;
        },
        querySelectorAll(sel) {
            if (sel === '.tab-btn') return tabBtns;
            if (sel === '.tab-content') return tabContents;
            return [];
        },
        addEventListener() {}
    };

    const localStorage = createMemoryStorage(localInit);
    const sessionStorage = createMemoryStorage(sessionInit);
    const confirmMessages = [];

    const context = {
        console,
        Buffer,
        URL,
        TextEncoder,
        TextDecoder,
        Uint8Array,
        AbortController,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
        atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        document,
        localStorage,
        sessionStorage,
        requestAnimationFrame: (fn) => fn(),
        confirm: (msg) => { confirmMessages.push(msg); return true; },
        fetch: fetchImpl || (async () => new Response(JSON.stringify({ success: true, body: [] }), { status: 200 }))
    };
    context.window = context;
    context.window.location = { href: 'http://localhost:3000/' };
    context.window.addEventListener = () => {};
    context.globalThis = context;

    vm.createContext(context);
    vm.runInContext(fs.readFileSync('public/js/api.js', 'utf8'), context, { filename: 'api.js' });
    vm.runInContext(fs.readFileSync('public/js/app.js', 'utf8'), context, { filename: 'app.js' });
    vm.runInContext(fs.readFileSync('public/js/events.js', 'utf8'), context, { filename: 'events.js' });
    context.api._suppressRedirect = true;

    return { context, document, elementsById, localStorage, sessionStorage, confirmMessages };
}

function decodeGatewayBody(options) {
    const outer = JSON.parse(options.body);
    return JSON.parse(Buffer.from(outer.p, 'base64').toString('utf8'));
}

function encodeGatewayResponse(obj, status = 200) {
    const r = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
    return new Response(JSON.stringify({ r }), { status, headers: { 'Content-Type': 'application/json' } });
}

test('index.html bumps cache-busters, sets 0/360/560 defaults, and hides all manual technical event IDs', () => {
    const html = fs.readFileSync('public/index.html', 'utf8');
    assert.match(html, /\/css\/style\.css\?v=8\.1/);
    assert.match(html, /\/js\/api\.js\?v=8\.1/);
    assert.match(html, /\/js\/app\.js\?v=8\.1/);
    assert.match(html, /\/js\/events\.js\?v=8\.1/);

    // No manual ID inputs, no Portal external link, no API payload preview
    assert.equal(html.includes('event-id-input'), false);
    assert.equal(html.includes('event-date-id-input'), false);
    assert.equal(html.includes('Xem trên Portal'), false);

    // Banner + workspace + defaults 0 / 360 / 560 present
    assert.equal(html.includes('id="event-top-banner"'), true);
    assert.equal(html.includes('id="events-tab-badge"'), true);
    assert.equal(html.includes('id="event-detail-workspace"'), true);
    assert.match(html, /id="register-loop"\s+value="0"\s+min="0"/);
    assert.match(html, /id="register-delay"\s+value="360"/);
    assert.match(html, /id="register-delay-max"\s+value="560"/);
    assert.match(html, /id="event-retry-input"\s+value="0"\s+min="0"/);
    assert.match(html, /id="event-delay-min-input"\s+value="360"/);
    assert.match(html, /id="event-delay-max-input"\s+value="560"/);
});

test('auto-discovers event 121 from getNote with objectId=null, shows top banner, keeps workspace collapsed until clicked, and omits objectId on register', async () => {
    const registerPayloads = [];

    const { context, elementsById, confirmMessages } = createBrowserHarness({
        localInit: { dkhp_token: 'portal-jwt-token', dkhp_access_key: 'SECRETKEY99' },
        fetchImpl: async (url, options) => {
            if (url === '/api/registration/auto/status') {
                return new Response(JSON.stringify({ success: false }), { status: 200 });
            }
            if (url === '/api/gateway') {
                const gw = decodeGatewayBody(options);
                if (gw.endpoint === '/notification/getNote') {
                    return encodeGatewayResponse({
                        success: true,
                        body: [
                            {
                                tieuDe: 'Đăng ký sự kiện sinh viên',
                                noiDung: "Mời sinh viên tham gia <a href='/event/121'>Ngày hội Việc làm &amp; Kết nối Doanh nghiệp UTH 2026</a>",
                                url: '/event/121'
                            },
                            {
                                tieuDe: 'Nhắc lại sự kiện',
                                noiDung: '<a href="https://portal.ut.edu.vn/event/121">Ngày hội Việc làm &amp; Kết nối Doanh nghiệp UTH 2026</a>',
                                url: '/event/121'
                            }
                        ]
                    });
                }
                if (gw.endpoint === '/eventWeb/getDetail/121') {
                    return encodeGatewayResponse({
                        success: true,
                        body: {
                            tenSuKien: 'Ngày hội Việc làm & Kết nối Doanh nghiệp UTH 2026',
                            noiDung: '<p>1. Đối tượng: Sinh viên toàn trường UTH</p><p>2. Thời gian: 07h30 ngày 29/11/2026</p><p>3. Địa điểm: Hội trường lớn Cơ sở 1</p><p>4. Quyền lợi: Cộng điểm rèn luyện học kỳ</p>'
                        }
                    });
                }
                if (gw.endpoint === '/eventWeb/getDate?eventId=121') {
                    return encodeGatewayResponse({
                        success: true,
                        body: [{ id: 196, date: '29/11/2026' }]
                    });
                }
                if (gw.endpoint === '/eventWeb/getObject?eventId=121') {
                    return encodeGatewayResponse({ success: true, body: null });
                }
                if (gw.endpoint === '/eventWeb/getInfo?eventId=121') {
                    return encodeGatewayResponse({ success: true, body: null });
                }
                if (gw.endpoint === '/eventWeb/register?eventId=121') {
                    registerPayloads.push(gw.data);
                    return encodeGatewayResponse({ success: true, message: 'Đăng ký tham gia thành công' });
                }
                if (gw.endpoint === '/eventWeb/cancel/121') {
                    return encodeGatewayResponse({ success: true, message: 'Hủy đăng ký thành công' });
                }
            }
            return encodeGatewayResponse({ success: true, body: [] });
        }
    });

    // Trigger dashboard load
    context.showDashboard({ maSinhVien: '2251120001' });
    await new Promise(r => setTimeout(r, 30));

    // Deduplicated to 1 open event
    assert.equal(context._portalEventsState.discoveredEvents.length, 1);
    assert.equal(context._portalEventsState.discoveredEvents[0].eventId, '121');
    assert.equal(elementsById.get('events-tab-badge').textContent, '1');
    assert.equal(elementsById.get('events-tab-badge').classList.contains('hidden'), false);
    assert.equal(elementsById.get('event-top-banner').classList.contains('hidden'), false);
    assert.match(elementsById.get('event-top-banner').textContent, /Ngày hội Việc làm & Kết nối Doanh nghiệp UTH 2026/);
    assert.equal(elementsById.get('event-top-banner').textContent.includes('121'), false);

    // Workspace MUST remain collapsed before clicking an event
    assert.equal(elementsById.get('event-detail-workspace').classList.contains('hidden'), true);

    // Clicking top banner switches to Events tab AND opens event 121 workspace
    elementsById.get('event-top-banner').click();
    await new Promise(r => setTimeout(r, 30));

    assert.equal(elementsById.get('tab-events').classList.contains('active'), true);
    assert.equal(elementsById.get('event-detail-workspace').classList.contains('hidden'), false);
    assert.equal(elementsById.get('event-detail-title').textContent, 'Ngày hội Việc làm & Kết nối Doanh nghiệp UTH 2026');

    // Description bolds 1. Đối tượng:, 2. Thời gian:, 3. Địa điểm:, 4. Quyền lợi:
    const descHtml = elementsById.get('event-detail-description').innerHTML;
    assert.match(descHtml, /<strong[^>]*>1\. Đối tượng:<\/strong>/);
    assert.match(descHtml, /<strong[^>]*>2\. Thời gian:<\/strong>/);
    assert.match(descHtml, /<strong[^>]*>3\. Địa điểm:<\/strong>/);
    assert.match(descHtml, /<strong[^>]*>4\. Quyền lợi:<\/strong>/);

    // Date card shows "29/11/2026" and "✓", NO technical ID 196; Object section stays hidden
    assert.equal(elementsById.get('event-dates-section').classList.contains('hidden'), false);
    const dateCardText = elementsById.get('event-dates-grid').textContent;
    assert.match(dateCardText, /29\/11\/2026/);
    assert.match(dateCardText, /✓/);
    assert.equal(dateCardText.includes('196'), false);
    assert.equal(elementsById.get('event-objects-section').classList.contains('hidden'), true);

    // Register sends { dateId: 196 } and omits objectId completely
    await context.handleRegisterEvent();
    assert.equal(registerPayloads.length, 1);
    assert.deepEqual(registerPayloads[0], { dateId: 196 });
    assert.equal('objectId' in registerPayloads[0], false);

    // Logs & Cancel confirmation show event title, NEVER technical ID 121/196 or secret key
    await context.handleCancelEvent();
    assert.equal(confirmMessages.length, 1);
    assert.match(confirmMessages[0], /Ngày hội Việc làm & Kết nối Doanh nghiệp UTH 2026/);
    assert.equal(confirmMessages[0].includes('121'), false);

    const logText = elementsById.get('event-log').textContent;
    assert.match(logText, /Ngày hội Việc làm & Kết nối Doanh nghiệp UTH 2026/);
    assert.equal(logText.includes('121'), false);
    assert.equal(logText.includes('196'), false);
    assert.equal(logText.includes('SECRETKEY99'), false);

    // Back button collapses workspace again
    context.hideEventDetailWorkspace();
    assert.equal(elementsById.get('event-detail-workspace').classList.contains('hidden'), true);
});

test('supports events with both getDate & getObject and runs retries=0 unlimited sniper until registered', async () => {
    const sentBodies = [];
    let registerAttempt = 0;

    const { context, elementsById } = createBrowserHarness({
        localInit: { dkhp_token: 'tok-205' },
        fetchImpl: async (url, options) => {
            if (url === '/api/gateway') {
                const gw = decodeGatewayBody(options);
                if (gw.endpoint === '/eventWeb/getDetail/205') {
                    return encodeGatewayResponse({ success: true, body: { tenSuKien: 'Hội thảo Trí tuệ Nhân tạo 2026', noiDung: '1. Đối tượng: Sinh viên CNTT' } });
                }
                if (gw.endpoint === '/eventWeb/getDate?eventId=205') {
                    return encodeGatewayResponse({
                        success: true,
                        body: [
                            { id: 301, date: '05/12/2026 (Sáng)' },
                            { id: 302, date: '05/12/2026 (Chiều)' }
                        ]
                    });
                }
                if (gw.endpoint === '/eventWeb/getObject?eventId=205') {
                    return encodeGatewayResponse({
                        success: true,
                        body: [
                            { id: 11, name: 'Sinh viên Khoa CNTT' },
                            { id: 12, name: 'Sinh viên các khoa khác' }
                        ]
                    });
                }
                if (gw.endpoint === '/eventWeb/getInfo?eventId=205') {
                    return encodeGatewayResponse({ success: true, body: null });
                }
                if (gw.endpoint === '/eventWeb/register?eventId=205') {
                    registerAttempt++;
                    sentBodies.push(gw.data);
                    if (registerAttempt < 4) {
                        return encodeGatewayResponse({ success: false, message: 'Chưa mở cổng đăng ký sự kiện' });
                    }
                    return encodeGatewayResponse({ success: true, message: 'Đăng ký vé thành công' });
                }
            }
            return encodeGatewayResponse({ success: true, body: [] });
        }
    });

    await context.selectPortalEvent('205', 'Hội thảo Trí tuệ Nhân tạo 2026');
    assert.equal(elementsById.get('event-dates-section').classList.contains('hidden'), false);
    assert.equal(elementsById.get('event-objects-section').classList.contains('hidden'), false);

    // Select 2nd date card (302) and 2nd object card (12) via UI click without exposing IDs
    elementsById.get('event-dates-grid').children[1].click();
    elementsById.get('event-objects-grid').children[1].click();
    assert.equal(elementsById.get('event-dates-grid').textContent.includes('302'), false);
    assert.equal(elementsById.get('event-objects-grid').textContent.includes('12'), false);

    // Run sniper with retries = 0 (unlimited) and fast test delay
    elementsById.get('event-retry-input').value = '0';
    elementsById.get('event-delay-min-input').value = '5';
    elementsById.get('event-delay-max-input').value = '10';

    await context.startAutoEvent();
    assert.equal(registerAttempt, 4);
    assert.deepEqual(sentBodies[0], { dateId: 302, objectId: 12 });
    assert.equal(elementsById.get('event-status-badge').textContent, '✓ Đã đăng ký tham gia');
});

test('migrates legacy drafts (10/100/150 and 50/700) to 0 / 360 / 560 and escapes HTML / redacts secrets in logs', () => {
    const { context, elementsById, localStorage, sessionStorage } = createBrowserHarness({
        localInit: {
            dkhp_token: 'super-secret-jwt-token',
            dkhp_access_key: 'MYSECRETKEY',
            dkhp_register_form_state: JSON.stringify({
                classIds: '219016',
                type: 'main',
                loop: '10',
                delay: '50',
                delayMax: '700'
            })
        },
        sessionInit: {
            dkhp_event_form_state: JSON.stringify({
                retries: '100',
                delayMin: '100',
                delayMax: '150',
                eventId: '999'
            })
        }
    });

    context.restoreRegisterFormState();
    context.restoreEventFormDraft();

    assert.equal(elementsById.get('register-loop').value, '0');
    assert.equal(elementsById.get('register-delay').value, '360');
    assert.equal(elementsById.get('register-delay-max').value, '560');

    assert.equal(elementsById.get('event-retry-input').value, '0');
    assert.equal(elementsById.get('event-delay-min-input').value, '360');
    assert.equal(elementsById.get('event-delay-max-input').value, '560');

    const migratedEvent = JSON.parse(sessionStorage.getItem('dkhp_event_form_state'));
    assert.equal('eventId' in migratedEvent, false);
    assert.equal(JSON.parse(localStorage.getItem('dkhp_register_form_state')).schemaVersion, 2);

    // Step 2 random delay defaults to [360, 560]
    for (let i = 0; i < 30; i++) {
        const d = context.getRandomSpamDelay();
        assert.equal(d >= 360 && d <= 560, true);
    }

    // XSS & secret redaction check
    context.addLog('register-log', '<img src=x onerror=alert(1)> Bearer super-secret-jwt-token key=MYSECRETKEY', 'error');
    const renderedHtml = elementsById.get('register-log').innerHTML;
    assert.equal(renderedHtml.includes('<img'), false);
    assert.equal(renderedHtml.includes('super-secret-jwt-token'), false);
    assert.equal(renderedHtml.includes('MYSECRETKEY'), false);
    assert.match(renderedHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('course spam loops (runLocalRegisterLoop & runStep2LiveAutoRegister) never stop early on "Lớp học phần không cho phép đăng ký" for class 219016 and drop sibling classes when done', async () => {
    let calls219016 = 0;
    let calls219017 = 0;

    const { context, elementsById } = createBrowserHarness({
        localInit: { dkhp_token: 'tok-spam' },
        fetchImpl: async (url, options) => {
            if (url === '/api/gateway') {
                const gw = decodeGatewayBody(options);
                if (gw.endpoint === '/dkhp/dangKyLopHocPhan?idLopHocPhan=219016') {
                    calls219016++;
                    // Return business rejections beyond old 10-loop limit
                    if (calls219016 <= 12) {
                        const msgs = [
                            'Lớp học phần không cho phép đăng ký',
                            'Lớp học phần đã đầy',
                            'Chưa đến thời gian đăng ký',
                            'Trùng lịch học'
                        ];
                        return encodeGatewayResponse({ success: false, message: msgs[(calls219016 - 1) % msgs.length] });
                    }
                    return encodeGatewayResponse({ success: false, message: 'Môn học đã được đăng ký' });
                }
                if (gw.endpoint === '/dkhp/dangKyLopHocPhan?idLopHocPhan=219017') {
                    calls219017++;
                    return encodeGatewayResponse({ success: false, message: 'Lớp học phần không cho phép đăng ký' });
                }
            }
            return encodeGatewayResponse({ success: true, body: [] });
        }
    });

    const groups = [{ maHocPhan: '010112', tenHocPhan: 'Lập trình mạng', classIds: ['219016', '219017'] }];
    elementsById.get('class-ids').value = '219016\n219017';

    // 1. Test runLocalRegisterLoop with loop=0 (unlimited)
    await context.runLocalRegisterLoop(['219016', '219017'], 'main', 0, 1, 2, groups);
    assert.equal(calls219016, 13);
    // Backup class 219017 was tried on turns 1..12, then automatically dropped in turn 13 right after 219016 reported "Môn học đã được đăng ký"
    assert.equal(calls219017, 12);
    assert.equal(elementsById.get('class-ids').value, '');

    // 2. Test runStep2LiveAutoRegister with "Lớp học phần không cho phép đăng ký" before succeeding
    let step2Calls = 0;
    context.fetch = async (url, options) => {
        if (url === '/api/gateway') {
            const gw = decodeGatewayBody(options);
            if (gw.endpoint === '/dkhp/dangKyLopHocPhan?idLopHocPhan=219016') {
                step2Calls++;
                if (step2Calls < 5) {
                    return encodeGatewayResponse({ success: false, message: 'Lớp học phần không cho phép đăng ký' });
                }
                return encodeGatewayResponse({ success: true, message: 'Đăng ký thành công' });
            }
            if (gw.endpoint === '/dkhp/dangKyLopHocPhan?idLopHocPhan=219099') {
                throw new Error('Sibling 219099 should not be called on turn 5 after 219016 succeeded');
            }
        }
        return encodeGatewayResponse({ success: true, body: [] });
    };

    // Fast delay for test
    context.setSpamDelay(80, null);
    const originalSetTimeout = context.setTimeout;
    context.setTimeout = (fn) => originalSetTimeout(fn, 0);

    context._setActiveCourseGroupsForTest([
        { maHocPhan: '010112', tenHocPhan: 'Lập trình mạng', type: 'main', classIds: ['219016', '219099'], status: 'waiting' }
    ]);
    // On turns 1..4 allow 219099 to return "Lớp học phần đã đầy", on turn 5 219016 succeeds so 219099 must be skipped!
    let backupCallsOnTurn5 = 0;
    context.fetch = async (url, options) => {
        if (url === '/api/gateway') {
            const gw = decodeGatewayBody(options);
            if (gw.endpoint === '/dkhp/dangKyLopHocPhan?idLopHocPhan=219016') {
                step2Calls++;
                if (step2Calls < 5) {
                    return encodeGatewayResponse({ success: false, message: 'Lớp học phần không cho phép đăng ký' });
                }
                return encodeGatewayResponse({ success: true, message: 'Đăng ký thành công' });
            }
            if (gw.endpoint === '/dkhp/dangKyLopHocPhan?idLopHocPhan=219099') {
                if (step2Calls >= 5) backupCallsOnTurn5++;
                return encodeGatewayResponse({ success: false, message: 'Lớp học phần đã đầy' });
            }
        }
        return encodeGatewayResponse({ success: true, body: [] });
    };
    step2Calls = 0;
    await context.runStep2LiveAutoRegister();
    assert.equal(step2Calls, 5);
    assert.equal(backupCallsOnTurn5, 0);
    assert.equal(context._getActiveCourseGroupsForTest()[0].status, 'success');
});
