import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../functions/api/[[path]].js', import.meta.url), 'utf8');
const { onRequest } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

function gatewayRequest(payload) {
    const p = Buffer.from(JSON.stringify(payload)).toString('base64');
    return new Request('https://example.pages.dev/api/gateway', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ p })
    });
}

test('gateway forwards allowed request and preserves UTF-8 response', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
        assert.equal(url, 'https://portal.ut.edu.vn/api/v1/dkhp/test?id=1');
        assert.equal(options.headers.get('Authorization'), 'Bearer example');
        return new Response(JSON.stringify({ success: true, message: 'Đăng ký thành công' }), { status: 200 });
    };
    try {
        const request = gatewayRequest({ method: 'GET', endpoint: '/dkhp/test?id=1', token: 'example', key: 'VALID', studentId: 'S1' });
        const env = { DKHP_KEYS: { get: async key => key === 'VALID' ? JSON.stringify({ keyType: 'shared' }) : null } };
        const response = await onRequest({ request, params: { path: ['gateway'] }, env });
        const body = await response.json();
        assert.equal(JSON.parse(Buffer.from(body.r, 'base64').toString('utf8')).message, 'Đăng ký thành công');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('gateway forwards /notification/getNote and blocks notification path traversal', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
        assert.equal(url, 'https://portal.ut.edu.vn/api/v1/notification/getNote');
        assert.equal(options.method, 'GET');
        assert.equal(options.headers.get('Authorization'), 'Bearer tok-121');
        return new Response(JSON.stringify({
            success: true,
            body: [{ tieuDe: 'Nhắc nhở sự kiện', noiDung: "<a href='/event/121'>Ngày hội UTH 2026</a>", url: '/event/121' }]
        }), { status: 200 });
    };
    try {
        const env = { DKHP_KEYS: { get: async key => key === 'VALID' ? JSON.stringify({ keyType: 'shared' }) : null } };
        const okReq = gatewayRequest({ method: 'GET', endpoint: '/notification/getNote', token: 'tok-121', key: 'VALID', studentId: 'SV1' });
        const okRes = await onRequest({ request: okReq, params: { path: ['gateway'] }, env });
        assert.equal(okRes.status, 200);
        const decoded = JSON.parse(Buffer.from((await okRes.json()).r, 'base64').toString('utf8'));
        assert.equal(decoded.body[0].url, '/event/121');

        const badReq = gatewayRequest({ method: 'GET', endpoint: '/notification/../user/login', token: 'tok-121', key: 'VALID', studentId: 'SV1' });
        assert.equal((await onRequest({ request: badReq, params: { path: ['gateway'] }, env })).status, 400);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('gateway rejects invalid paths and malformed bodies', async () => {
    const request = gatewayRequest({ method: 'GET', endpoint: '/user/login' });
    assert.equal((await onRequest({ request, params: { path: ['gateway'] }, env: {} })).status, 400);
    const malformed = new Request('https://example.pages.dev/api/gateway', { method: 'POST', body: '{}' });
    assert.equal((await onRequest({ request: malformed, params: { path: ['gateway'] }, env: {} })).status, 400);
    for (const endpoint of ['/dkhp/../user/login', '/dkhp/%2e%2e/user/login']) {
        const invalid = gatewayRequest({ method: 'GET', endpoint });
        assert.equal((await onRequest({ request: invalid, params: { path: ['gateway'] }, env: {} })).status, 400);
    }
});

test('login validates the bound student key and sends browser-like Portal headers', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
        assert.equal(url, 'https://portal.ut.edu.vn/api/v1/user/login');
        assert.match(options.headers['User-Agent'], /Chrome/);
        assert.equal(options.headers['Accept-Language'], 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7');
        assert.deepEqual(JSON.parse(options.body), { username: 'SV001', password: 'portal-password' });
        return new Response(JSON.stringify({ success: true, token: 'portal-token' }), { status: 200 });
    };
    try {
        const request = new Request('https://example.pages.dev/api/user/login', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username: 'SV001', password: 'portal-password', key: 'BOUND', deviceId: 'test-device' })
        });
        const env = { DKHP_KEYS: { get: async () => JSON.stringify({ keyType: 'regular', binding: 'student', studentId: 'SV001', boundAt: '2026-10-29T00:00:00Z', expiresAt: null }) } };
        const response = await onRequest({ request, params: { path: ['user', 'login'] }, env });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { success: true, token: 'portal-token' });
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('browser license endpoint validates a key in KV instead of forwarding to Portal', async () => {
    const saved = new Map([['KEY', JSON.stringify({ key: 'KEY', keyType: 'regular', binding: 'student', duration: '7days', expiresAt: null })]]);
    const env = { DKHP_KEYS: { get: async key => saved.get(key), put: async (key, value) => saved.set(key, value) } };
    const request = new Request('https://example.pages.dev/api/license/validate', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'KEY', studentId: 'SV001' })
    });
    const response = await onRequest({ request, params: { path: ['license', 'validate'] }, env });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.allowed, true);
    assert.equal(body.binding, 'student');
    assert.equal(JSON.parse(saved.get('KEY')).studentId, 'SV001');
});

test('admin generate, stats, and reset support both student and device keys cleanly', async () => {
    const saved = new Map();
    const env = {
        ADMIN_PASSWORD: 'secret-admin-pass',
        DKHP_KEYS: {
            get: async key => saved.get(key) ?? null,
            put: async (key, value) => saved.set(key, value),
            list: async () => ({ keys: Array.from(saved.keys()).map(name => ({ name })) })
        }
    };
    const authHeaders = { 'content-type': 'application/json', Authorization: 'Bearer secret-admin-pass' };

    // Generate device-bound key
    const genRes = await onRequest({
        request: new Request('https://example.pages.dev/api/keys/admin/keys/generate', {
            method: 'POST', headers: authHeaders,
            body: JSON.stringify({ keyType: 'regular', binding: 'device', duration: '7days', customKey: 'EXE-DEV-1' })
        }),
        params: { path: ['keys', 'admin', 'keys', 'generate'] },
        env
    });
    assert.equal(genRes.status, 200);
    const genData = await genRes.json();
    assert.equal(genData.success, true);
    assert.equal(genData.key.binding, 'device');

    // Validate binds deviceId and returns binding
    const valRes = await onRequest({
        request: new Request('https://example.pages.dev/api/keys/validate', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ key: 'EXE-DEV-1', deviceId: 'machine-guid-1' })
        }),
        params: { path: ['keys', 'validate'] },
        env
    });
    const valData = await valRes.json();
    assert.equal(valData.allowed, true);
    assert.equal(valData.binding, 'device');

    // Stats counts bound properly
    const statsRes = await onRequest({
        request: new Request('https://example.pages.dev/api/keys/admin/stats', { method: 'GET', headers: authHeaders }),
        params: { path: ['keys', 'admin', 'stats'] },
        env
    });
    const statsData = await statsRes.json();
    assert.equal(statsData.stats.bound, 1);

    // Mismatch rejects the other device WITHOUT revoking the key; original device still works
    const badRes = await onRequest({
        request: new Request('https://example.pages.dev/api/keys/validate', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ key: 'EXE-DEV-1', deviceId: 'other-machine' })
        }),
        params: { path: ['keys', 'validate'] },
        env
    });
    const badData = await badRes.json();
    assert.equal(badData.allowed, false);
    assert.notEqual(badData.revoked, true);
    assert.notEqual(JSON.parse(saved.get('EXE-DEV-1')).revoked, true);

    const ownerAgain = await onRequest({
        request: new Request('https://example.pages.dev/api/keys/validate', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ key: 'EXE-DEV-1', deviceId: 'machine-guid-1' })
        }),
        params: { path: ['keys', 'validate'] },
        env
    });
    assert.equal((await ownerAgain.json()).allowed, true);

    // Student-bound key blocks a different MSSV without revoking, and original MSSV still works
    saved.set('STU-KEY-1', JSON.stringify({ key: 'STU-KEY-1', keyType: 'regular', binding: 'student', duration: '7days', expiresAt: null }));
    const firstStu = await onRequest({
        request: new Request('https://example.pages.dev/api/keys/validate', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ key: 'STU-KEY-1', studentId: 'SV001' })
        }),
        params: { path: ['keys', 'validate'] },
        env
    });
    assert.equal((await firstStu.json()).allowed, true);

    const otherStu = await onRequest({
        request: new Request('https://example.pages.dev/api/keys/validate', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ key: 'STU-KEY-1', studentId: 'SV002' })
        }),
        params: { path: ['keys', 'validate'] },
        env
    });
    const otherStuData = await otherStu.json();
    assert.equal(otherStuData.allowed, false);
    assert.notEqual(otherStuData.revoked, true);
    assert.notEqual(JSON.parse(saved.get('STU-KEY-1')).revoked, true);

    const firstStuAgain = await onRequest({
        request: new Request('https://example.pages.dev/api/keys/validate', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ key: 'STU-KEY-1', studentId: 'SV001' })
        }),
        params: { path: ['keys', 'validate'] },
        env
    });
    assert.equal((await firstStuAgain.json()).allowed, true);

    const resetRes = await onRequest({
        request: new Request('https://example.pages.dev/api/keys/admin/keys/EXE-DEV-1/reset', {
            method: 'POST', headers: authHeaders
        }),
        params: { path: ['keys', 'admin', 'keys', 'EXE-DEV-1', 'reset'] },
        env
    });
    assert.equal((await resetRes.json()).success, true);
    const resetKeyData = JSON.parse(saved.get('EXE-DEV-1'));
    assert.equal(resetKeyData.revoked, false);
    assert.equal(resetKeyData.deviceId, null);
    assert.equal(resetKeyData.studentId, null);
    assert.equal(resetKeyData.boundAt, null);
});
