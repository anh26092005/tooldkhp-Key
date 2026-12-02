/**
 * ĐKHP Web - API Client
 */

class ApiClient {
    constructor() {
        // Always use the proxy path.
        // On Localhost: Go server handles /api/...
        // On Cloudflare: functions/api/[[path]].js handles /api/...
        this.baseUrl = '/api';

        const storage = (typeof localStorage !== 'undefined') ? localStorage : null;

        // Token storage
        this.token = storage ? (storage.getItem('dkhp_token') || null) : null;
        try {
            this.studentInfo = storage ? JSON.parse(storage.getItem('dkhp_student') || 'null') : null;
        } catch (_) {
            this.studentInfo = null;
        }
        this._reloginPromise = null;
        this.licenseRequired = false;
        this._suppressRedirect = false;

        // Auto register state
        this.autoRegisterRunning = false;
        this.autoRegisterStop = false;
        this.logs = [];
    }

    // ==================== Notification & Event Parser ====================

    static decodeHtmlEntities(str) {
        if (!str || typeof str !== 'string') return '';
        return str
            .replace(/&nbsp;/gi, ' ')
            .replace(/&amp;/gi, '&')
            .replace(/&quot;/gi, '"')
            .replace(/&#39;|&apos;/gi, "'")
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&#(\d+);/g, (_, code) => {
                const n = parseInt(code, 10);
                return Number.isFinite(n) ? String.fromCodePoint(n) : _;
            })
            .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
                const n = parseInt(hex, 16);
                return Number.isFinite(n) ? String.fromCodePoint(n) : _;
            });
    }

    static stripHtmlTags(str) {
        if (!str || typeof str !== 'string') return '';
        return ApiClient.decodeHtmlEntities(str.replace(/<[^>]*>/g, ' '))
            .replace(/\s+/g, ' ')
            .trim();
    }

    static extractEventIdFromUrl(rawUrl) {
        if (!rawUrl || typeof rawUrl !== 'string') return null;
        const trimmed = rawUrl.trim();
        const pathMatch = trimmed.match(/(?:^|\/)event\/(\d+)(?:[/?#]|$)/i);
        if (pathMatch) return pathMatch[1];
        const queryMatch = trimmed.match(/[?&]eventId=(\d+)(?:[&#]|$)/i);
        if (queryMatch) return queryMatch[1];
        return null;
    }

    /**
     * Parse all open events from /notification/getNote response items without hardcoding IDs.
     * Deduplicates by eventId and strips technical IDs / HTML tags from titles.
     */
    static parseEventsFromNotes(notesInput) {
        const list = Array.isArray(notesInput)
            ? notesInput
            : (Array.isArray(notesInput?.body) ? notesInput.body : (Array.isArray(notesInput?.data) ? notesInput.data : []));

        const byId = new Map();

        const upsertEvent = (eventId, titleCandidate, noteItem) => {
            const idStr = String(eventId || '').trim();
            if (!/^\d+$/.test(idStr)) return;

            const noteCategory = ApiClient.stripHtmlTags(String(noteItem?.tieuDe || noteItem?.title || 'Ghi chú, nhắc nhở')) || 'Ghi chú, nhắc nhở';
            let cleanTitle = ApiClient.stripHtmlTags(String(titleCandidate || ''))
                .replace(/\b(?:https?:\/\/\S+|\/event\/\d+)\b/gi, '')
                .replace(/\s+/g, ' ')
                .trim();

            if (!cleanTitle) {
                cleanTitle = noteCategory !== 'Ghi chú, nhắc nhở' ? noteCategory : 'Sự kiện sinh viên UTH';
            }

            const rawPlainContent = ApiClient.stripHtmlTags(String(noteItem?.noiDung || ''))
                .replace(/\b(?:https?:\/\/\S+|\/event\/\d+)\b/gi, '')
                .replace(/\s+/g, ' ')
                .trim();

            if (!byId.has(idStr)) {
                byId.set(idStr, {
                    eventId: idStr,
                    title: cleanTitle,
                    noteTitle: noteCategory,
                    summary: rawPlainContent || cleanTitle,
                    createdAt: noteItem?.ngayTao || noteItem?.createdDate || noteItem?.createdAt || null
                });
            } else {
                const existing = byId.get(idStr);
                if ((!existing.title || existing.title === 'Sự kiện sinh viên UTH' || existing.title === existing.noteTitle) &&
                    cleanTitle && cleanTitle !== 'Sự kiện sinh viên UTH') {
                    existing.title = cleanTitle;
                }
            }
        };

        for (const item of list) {
            if (!item || typeof item !== 'object') continue;
            const htmlContent = typeof item.noiDung === 'string' ? item.noiDung : '';
            let matchedInContent = false;

            if (htmlContent) {
                const anchorRegex = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;
                let match;
                while ((match = anchorRegex.exec(htmlContent)) !== null) {
                    const href = match[1] || match[2] || match[3] || '';
                    const innerHtml = match[4] || '';
                    const idFromHref = ApiClient.extractEventIdFromUrl(href);
                    if (idFromHref) {
                        matchedInContent = true;
                        upsertEvent(idFromHref, innerHtml, item);
                    }
                }

                if (!matchedInContent) {
                    const inlineRegex = /(?:\/event\/|[?&]eventId=)(\d+)/gi;
                    let inlineMatch;
                    while ((inlineMatch = inlineRegex.exec(htmlContent)) !== null) {
                        matchedInContent = true;
                        upsertEvent(inlineMatch[1], htmlContent, item);
                    }
                }
            }

            const urlCandidate = item.url || item.link || item.duongDan || '';
            const idFromUrl = ApiClient.extractEventIdFromUrl(String(urlCandidate));
            if (idFromUrl) {
                upsertEvent(idFromUrl, matchedInContent ? '' : (htmlContent || item.tieuDe || ''), item);
            }
        }

        return Array.from(byId.values());
    }

    parseEventsFromNotes(notesInput) {
        return ApiClient.parseEventsFromNotes(notesInput);
    }

    // ==================== Credentials & Auto Re-Login ====================

    saveCredentials(username, password) {
        try {
            if (typeof localStorage === 'undefined') return;
            const data = JSON.stringify({ username, password, savedAt: Date.now() });
            const encoded = btoa(encodeURIComponent(data));
            localStorage.setItem('dkhp_credentials', encoded);
        } catch (e) {
            console.error('Không thể lưu credentials:', e);
        }
    }

    getCredentials() {
        try {
            if (typeof localStorage === 'undefined') return null;
            const encoded = localStorage.getItem('dkhp_credentials');
            if (!encoded) return null;
            const decoded = decodeURIComponent(atob(encoded));
            return JSON.parse(decoded);
        } catch (e) {
            return null;
        }
    }

    clearCredentials() {
        if (typeof localStorage !== 'undefined') {
            localStorage.removeItem('dkhp_credentials');
        }
    }

    async tryAutoRelogin() {
        if (this._reloginPromise) {
            return await this._reloginPromise;
        }

        const creds = this.getCredentials();
        if (!creds || !creds.username || !creds.password) {
            return false;
        }

        this._reloginPromise = (async () => {
            try {
                const response = await fetch(`${this.baseUrl}/user/login`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    credentials: 'include',
                    body: JSON.stringify({
                        username: creds.username,
                        password: creds.password,
                        key: this.getAccessKey(),
                        deviceId: this.getDeviceId()
                    })
                });

                if (!response.ok) {
                    return false;
                }

                const data = await response.json();
                if (data && data.success && data.token) {
                    if (typeof localStorage !== 'undefined') {
                        localStorage.setItem('dkhp_student_id', creds.username);
                        localStorage.setItem('dkhp_token', data.token);
                    }
                    this.token = data.token;
                    if (data.studentInfo) {
                        this.studentInfo = data.studentInfo;
                        if (typeof localStorage !== 'undefined') {
                            localStorage.setItem('dkhp_student', JSON.stringify(this.studentInfo));
                        }
                    }
                    return true;
                }
                return false;
            } catch (_) {
                return false;
            } finally {
                this._reloginPromise = null;
            }
        })();

        return await this._reloginPromise;
    }

    // ==================== Safe Base64 Helper ====================
    _encodePayload(obj) {
        const jsonStr = JSON.stringify(obj);
        if (typeof TextEncoder !== 'undefined' && typeof btoa === 'function') {
            const bytes = new TextEncoder().encode(jsonStr);
            let bin = '';
            for (let i = 0; i < bytes.length; i += 0x8000) {
                bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
            }
            return btoa(bin);
        }
        try {
            return btoa(unescape(encodeURIComponent(jsonStr)));
        } catch (e) {
            return Buffer.from(jsonStr, 'utf8').toString('base64');
        }
    }

    _decodePayload(str) {
        if (typeof TextDecoder !== 'undefined' && typeof atob === 'function') {
            const bin = atob(str);
            const bytes = Uint8Array.from(bin, ch => ch.charCodeAt(0));
            return JSON.parse(new TextDecoder().decode(bytes));
        }
        try {
            return JSON.parse(decodeURIComponent(escape(atob(str))));
        } catch (e) {
            return JSON.parse(Buffer.from(str, 'base64').toString('utf8'));
        }
    }

    // ==================== Unified Request Method ====================

    async request(method, endpoint, data = null, isRetry = false, signal = undefined) {
        if (signal && signal.aborted) {
            return { success: false, message: 'Đã dừng yêu cầu', isAborted: true };
        }

        // Obfuscate and route portal endpoints through /gateway
        const isPortalEndpoint =
            endpoint.startsWith('/dkhp') ||
            endpoint.startsWith('/dkhpdk') ||
            endpoint.startsWith('/eventWeb') ||
            endpoint.startsWith('/notification');

        let targetUrl = `${this.baseUrl}${endpoint}`;
        let requestMethod = method;
        let requestBody = null;

        const headers = { 'Content-Type': 'application/json' };
        if (this.token) {
            headers['Authorization'] = `Bearer ${this.token}`;
        }

        const storedStudentId = (typeof localStorage !== 'undefined') ? (localStorage.getItem('dkhp_student_id') || '') : '';

        if (isPortalEndpoint) {
            targetUrl = `${this.baseUrl}/gateway`;
            requestMethod = 'POST';
            const payload = {
                method,
                endpoint,
                data,
                token: this.token,
                key: this.getAccessKey(),
                studentId: this.studentInfo?.maSinhVien || storedStudentId
            };
            requestBody = JSON.stringify({ p: this._encodePayload(payload) });
        } else if (data && (method === 'POST' || method === 'PUT')) {
            requestBody = JSON.stringify(data);
        }

        const options = {
            method: requestMethod,
            headers,
            credentials: 'include'
        };
        if (signal) {
            options.signal = signal;
        }
        if (requestBody) {
            options.body = requestBody;
        }

        try {
            const response = await fetch(targetUrl, options);

            // A desktop license session can expire or disappear after restart.
            if (response.status === 403 && this.licenseRequired && !isRetry) {
                let errBody = null;
                try {
                    errBody = await response.clone().json();
                } catch (_) { }
                if (errBody && errBody.licenseRevoked) {
                    this.clearSession();
                    return { success: false, licenseRevoked: true, message: errBody.message || 'Key đã hết hạn hoặc bị thu hồi' };
                }
                const keyResult = await this.validateKey(this.getAccessKey(), this.studentInfo?.maSinhVien || storedStudentId || '');
                if (keyResult.allowed) return await this.request(method, endpoint, data, true, signal);
                this.clearSession();
                return { success: false, message: keyResult.message || 'Vui lòng kích hoạt key' };
            }

            // Handle 401 (Unauthorized)
            if (response.status === 401) {
                if (endpoint !== '/user/login') {
                    if (!isRetry) {
                        const relogged = await this.tryAutoRelogin();
                        if (relogged) {
                            return await this.request(method, endpoint, data, true, signal);
                        }
                    }
                    this.clearSession();
                }
                let msg = 'Tài khoản hoặc mật khẩu không chính xác';
                try {
                    const errorText = await response.text();
                    const parsed = JSON.parse(errorText);
                    if (parsed && parsed.r) {
                        const decoded = this._decodePayload(parsed.r);
                        if (decoded && decoded.message) msg = decoded.message;
                    } else if (parsed && parsed.message) {
                        msg = parsed.message;
                    }
                } catch (_) { }
                return { success: false, message: msg, isUnauthorized: true, statusCode: 401 };
            }

            // Handle 429 (Rate Limit)
            if (response.status === 429) {
                return { success: false, message: 'Gửi yêu cầu quá nhanh, đang tạm giảm tốc...', isRateLimit: true, statusCode: 429 };
            }

            // Handle 500, 502, 503, 504 (Server quá tải hoặc lỗi cổng trường)
            if (response.status >= 500) {
                let errorMsg = `Cổng trường quá tải/phản hồi lỗi (${response.status})`;
                try {
                    const errorText = await response.text();
                    const parsed = JSON.parse(errorText);
                    if (parsed.r) {
                        const decoded = this._decodePayload(parsed.r);
                        if (decoded && decoded.message) errorMsg = decoded.message;
                    } else if (parsed.message) {
                        errorMsg = parsed.message;
                    }
                } catch (_) { }
                return {
                    success: false,
                    message: errorMsg,
                    isServerError: true,
                    statusCode: response.status
                };
            }

            const text = await response.text();
            if (!text) {
                if (response.ok) {
                    return { success: true, message: 'Thành công (Không có dữ liệu trả về)' };
                }
                return { success: false, message: `Lỗi từ server (Status: ${response.status})` };
            }

            try {
                const result = JSON.parse(text);
                if (result && typeof result.r === 'string') {
                    return this._decodePayload(result.r);
                }
                if (result && result.licenseRevoked) {
                    this.clearSession();
                }
                return result;
            } catch (_) {
                return {
                    success: false,
                    message: `Lỗi dữ liệu từ server (Status ${response.status})`,
                    isServerError: response.status >= 500
                };
            }
        } catch (error) {
            if (error?.name === 'AbortError' || signal?.aborted) {
                return {
                    success: false,
                    message: 'Đã dừng yêu cầu',
                    isAborted: true
                };
            }
            return {
                success: false,
                message: `Lỗi kết nối mạng: ${error.message}`,
                isNetworkError: true
            };
        }
    }

    // ==================== Device ID & Access Key ====================

    getDeviceId() {
        if (typeof localStorage === 'undefined') return 'device_test';
        let deviceId = localStorage.getItem('dkhp_device_id');
        if (!deviceId) {
            deviceId = 'device_' + Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
            localStorage.setItem('dkhp_device_id', deviceId);
        }
        return deviceId;
    }

    getAccessKey() {
        if (typeof localStorage === 'undefined') return '';
        return localStorage.getItem('dkhp_access_key') || '';
    }

    saveAccessKey(key) {
        if (typeof localStorage === 'undefined') return;
        if (key) {
            localStorage.setItem('dkhp_access_key', key.trim().toUpperCase());
        } else {
            localStorage.removeItem('dkhp_access_key');
        }
    }

    async validateKey(key, studentId = '') {
        if (!this.licenseRequired) return { allowed: true };
        try {
            const response = await fetch('/api/license/validate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'include',
                body: JSON.stringify({ key, studentId, deviceId: this.getDeviceId() })
            });
            return await response.json();
        } catch (_) {
            return { allowed: false, message: 'Không thể kết nối máy chủ xác thực key' };
        }
    }

    // ==================== Auth ====================

    async login(username, password, remember = true) {
        if (remember) {
            this.saveCredentials(username, password);
        }

        const loginResult = await this.request('POST', '/user/login', {
            username,
            password,
            key: this.getAccessKey(),
            deviceId: this.getDeviceId()
        });

        if (loginResult.success && loginResult.token) {
            this.token = loginResult.token;
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem('dkhp_student_id', username);
                localStorage.setItem('dkhp_token', this.token);
            }

            const profileResult = await this.request('GET', '/user/getSummaryProfile');
            if (profileResult.success && profileResult.body) {
                this.studentInfo = profileResult.body;
                if (typeof localStorage !== 'undefined') {
                    localStorage.setItem('dkhp_student', JSON.stringify(this.studentInfo));
                }
            }

            return {
                success: true,
                message: 'Đăng nhập thành công',
                studentInfo: this.studentInfo
            };
        }
        return loginResult;
    }

    async loginWithToken(token) {
        this.token = token;
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem('dkhp_token', token);
        }

        const profileResult = await this.request('GET', '/user/getSummaryProfile');
        if (profileResult.success !== false && profileResult.body) {
            this.studentInfo = profileResult.body;
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem('dkhp_student', JSON.stringify(this.studentInfo));
            }
            return {
                success: true,
                message: 'Đăng nhập thành công',
                studentInfo: this.studentInfo
            };
        }

        this.token = null;
        if (typeof localStorage !== 'undefined') {
            localStorage.removeItem('dkhp_token');
        }
        return {
            success: false,
            message: profileResult.message || 'Token không hợp lệ hoặc đã hết hạn'
        };
    }

    async logout() {
        try {
            await fetch(`${this.baseUrl}/user/logout`, {
                method: 'POST',
                credentials: 'include'
            });
        } catch (_) { }
        this.clearCredentials();
        this.clearSession();
        return { success: true, message: 'Đăng xuất thành công' };
    }

    clearSession() {
        this.token = null;
        this.studentInfo = null;
        if (typeof localStorage !== 'undefined') {
            localStorage.removeItem('dkhp_token');
            localStorage.removeItem('dkhp_student');
            localStorage.removeItem('dkhp_student_id');
            localStorage.removeItem('dkhp_access_key');
            localStorage.removeItem('dkhp_credentials');
        }
        if (typeof window !== 'undefined' && window.location && !this._suppressRedirect) {
            window.location.href = '/';
        }
    }

    async validateSession() {
        if (!this.token) return { success: false, message: 'Chưa đăng nhập' };
        const result = await this.request('GET', '/dkhp/getHocPhanHocMoi?idDot=0');
        if (result.success !== false) {
            return { success: true, studentInfo: this.studentInfo };
        }
        return { success: false };
    }

    async getCurrentUser() {
        if (this.token && this.studentInfo) {
            return { success: true, studentInfo: this.studentInfo };
        }
        return { success: false };
    }

    // ==================== Notifications & Events (Portal UTH) ====================

    async getNote(signal) {
        const result = await this.request('GET', '/notification/getNote', null, false, signal);
        const list = Array.isArray(result?.body) ? result.body : (Array.isArray(result?.data) ? result.data : []);
        const isSuccess = result?.success !== false && !result?.isServerError && !result?.isNetworkError && !result?.isUnauthorized && !result?.isAborted;
        return {
            ...result,
            success: isSuccess,
            body: list,
            data: list,
            events: isSuccess ? ApiClient.parseEventsFromNotes(list) : []
        };
    }

    async getNotificationNotes(signal) {
        return await this.getNote(signal);
    }

    async getEventDetail(eventId, signal) {
        const result = await this.request('GET', `/eventWeb/getDetail/${encodeURIComponent(eventId)}`, null, false, signal);
        const isSuccess = result?.success !== false && !result?.isServerError && !result?.isNetworkError && !result?.isUnauthorized && !result?.isAborted;
        return {
            ...result,
            success: isSuccess,
            data: result?.body ?? result?.data ?? null
        };
    }

    async getEventDate(eventId, signal) {
        const result = await this.request('GET', `/eventWeb/getDate?eventId=${encodeURIComponent(eventId)}`, null, false, signal);
        const isSuccess = result?.success !== false && !result?.isServerError && !result?.isNetworkError && !result?.isUnauthorized && !result?.isAborted;
        const list = Array.isArray(result?.body) ? result.body : (Array.isArray(result?.data) ? result.data : []);
        return {
            ...result,
            success: isSuccess,
            data: list
        };
    }

    async getEventDates(eventId, signal) {
        return await this.getEventDate(eventId, signal);
    }

    async getEventObject(eventId, signal) {
        const result = await this.request('GET', `/eventWeb/getObject?eventId=${encodeURIComponent(eventId)}`, null, false, signal);
        const isSuccess = result?.success !== false && !result?.isServerError && !result?.isNetworkError && !result?.isUnauthorized && !result?.isAborted;
        const list = Array.isArray(result?.body) ? result.body : (Array.isArray(result?.data) ? result.data : []);
        return {
            ...result,
            success: isSuccess,
            data: list
        };
    }

    async getEventObjects(eventId, signal) {
        return await this.getEventObject(eventId, signal);
    }

    async getEventInfo(eventId, signal) {
        const result = await this.request('GET', `/eventWeb/getInfo?eventId=${encodeURIComponent(eventId)}`, null, false, signal);
        const isSuccess = result?.success !== false && !result?.isServerError && !result?.isNetworkError && !result?.isUnauthorized && !result?.isAborted;
        return {
            ...result,
            success: isSuccess,
            data: result?.body ?? result?.data ?? null
        };
    }

    async registerEvent(eventId, dateId = null, objectId = null, signal = undefined) {
        const url = `/eventWeb/register?eventId=${encodeURIComponent(eventId)}`;
        const payload = {};
        if (dateId !== null && dateId !== undefined && String(dateId).trim() !== '') {
            const numDate = Number(dateId);
            payload.dateId = Number.isFinite(numDate) ? numDate : dateId;
        }
        if (objectId !== null && objectId !== undefined && String(objectId).trim() !== '') {
            const numObj = Number(objectId);
            payload.objectId = Number.isFinite(numObj) ? numObj : objectId;
        }
        const bodyData = Object.keys(payload).length > 0 ? payload : null;
        const result = await this.request('POST', url, bodyData, false, signal);

        const hasExplicitBool = typeof result?.success === 'boolean';
        const msgLower = String(result?.message || '').toLowerCase();
        const hasFailPhrase = msgLower.includes('không thành công') || msgLower.includes('thất bại');
        const isSuccess = !result?.isAborted && !result?.isNetworkError && !result?.isServerError && !result?.isRateLimit && !result?.isUnauthorized &&
            (hasExplicitBool ? result.success === true : true) && !hasFailPhrase;

        return {
            ...result,
            success: isSuccess,
            message: result?.message || (isSuccess ? 'Đăng ký sự kiện thành công' : 'Đăng ký sự kiện thất bại')
        };
    }

    async cancelEvent(eventId, signal = undefined) {
        const result = await this.request('DELETE', `/eventWeb/cancel/${encodeURIComponent(eventId)}`, null, false, signal);
        const hasExplicitBool = typeof result?.success === 'boolean';
        const isSuccess = !result?.isAborted && !result?.isNetworkError && !result?.isServerError && !result?.isRateLimit && !result?.isUnauthorized &&
            (hasExplicitBool ? result.success === true : result?.success !== false);
        return {
            ...result,
            success: isSuccess,
            message: result?.message || (isSuccess ? 'Hủy đăng ký sự kiện thành công' : 'Hủy đăng ký sự kiện thất bại')
        };
    }

    // ==================== Auto Event (Backend) ====================

    async startAutoEventBackend(eventId, dateId, retries, delayMin, delayMax, targetTime, objectId = null) {
        const body = { eventId, dateId, retries, delayMin, delayMax, targetTime };
        if (objectId !== null && objectId !== undefined && String(objectId).trim() !== '') {
            body.objectId = objectId;
        }
        return await this.request('POST', '/events/auto/start', body);
    }

    async stopAutoEventBackend() {
        return await this.request('POST', '/events/auto/stop');
    }

    async getAutoEventStatus() {
        return await this.request('GET', '/events/auto/status');
    }

    // ==================== Courses ====================

    async getMainCourses(idDot) {
        const result = await this.request('GET', `/dkhp/getHocPhanHocMoi?idDot=${idDot}`);
        return { success: result.success !== false, data: result.body || [], message: result.message };
    }

    async getExtraCourses(idDot) {
        const result = await this.request('GET', `/dkhpdk/getHocPhanHocMoi?idDot=${idDot}`);
        return { success: result.success !== false, data: result.body || [], message: result.message };
    }

    async getImprovementCourses(idDot) {
        const result = await this.request('GET', `/dkhp/getHocPhanCaiThien?idDot=${idDot}`);
        return { success: result.success !== false, data: result.body || [], message: result.message };
    }

    async getRegisteredCourses(idDot) {
        const [mainResult, extraResult, improvementResult] = await Promise.all([
            this.request('GET', `/dkhp/getLHPDaDangKy?idDot=${idDot}`),
            this.request('GET', `/dkhpdk/getLHPDaDangKy?idDot=${idDot}`),
            this.request('GET', `/dkhp/getLHPCaiThienDaDangKy?idDot=${idDot}`).then(res => {
                if (!res.success && (res.message?.includes('404') || res.message?.includes('Request failed'))) {
                    return { success: true, body: [] };
                }
                return res;
            })
        ]);

        return {
            success: true,
            data: {
                main: mainResult.body || [],
                extra: extraResult.body || [],
                improvement: improvementResult.body || []
            }
        };
    }

    // ==================== Classes ====================

    async getMainClasses(idDot, maHocPhan) {
        const result = await this.request('GET', `/dkhp/getLopHocPhanChoDangKy?idDot=${idDot}&maHocPhan=${encodeURIComponent(maHocPhan)}`);
        return { success: result.success !== false, data: result.body || [], message: result.message };
    }

    async getExtraClasses(idDot, maHocPhan) {
        const result = await this.request('GET', `/dkhpdk/getLopHocPhan?idDot=${idDot}&maHocPhan=${encodeURIComponent(maHocPhan)}`);
        return { success: result.success !== false, data: result.body || [], message: result.message };
    }

    async getImprovementClasses(idDot, maHocPhan) {
        const result = await this.request('GET', `/dkhp/getLopHocPhanChoDangKy?idDot=${idDot}&maHocPhan=${encodeURIComponent(maHocPhan)}`);
        return { success: result.success !== false, data: result.body || [], message: result.message };
    }

    async getClassDetail(classId, type = 'main') {
        let endpoint = `/dkhp/getLopHocPhanDetail?idLopHocPhan=${classId}`;
        if (type === 'extra') {
            endpoint = `/dkhpdk/getLopHocPhanDetail?idLopHocPhan=${classId}`;
        }
        const result = await this.request('GET', endpoint);
        return { success: result.success !== false, data: result.body || [], message: result.message };
    }

    async getSchedule(idDangKy) {
        const result = await this.request('GET', `/dkhp/getLichHoc?idDangKy=${idDangKy}`);
        return { success: result.success !== false, data: result.body || [], message: result.message };
    }

    // ==================== Registration ====================

    async registerMainClass(classId, signal = undefined) {
        const result = await this.request('POST', `/dkhp/dangKyLopHocPhan?idLopHocPhan=${classId}`, null, false, signal);
        const isSuccess = result.success === true;
        return { ...result, success: isSuccess, message: result.message || (isSuccess ? 'Đăng ký thành công' : 'Không xác định được kết quả đăng ký') };
    }

    async registerExtraClass(classId, signal = undefined) {
        const result = await this.request('POST', `/dkhpdk/dangKyLopHocPhan?idLopHocPhan=${classId}`, null, false, signal);
        const isSuccess = result.success === true;
        return { ...result, success: isSuccess, message: result.message || (isSuccess ? 'Đăng ký thành công' : 'Không xác định được kết quả đăng ký') };
    }

    async registerImprovementClass(classId, signal = undefined) {
        const result = await this.request('POST', `/dkhp/dangKyLopHocPhan?idLopHocPhan=${classId}`, null, false, signal);
        const isSuccess = result.success === true;
        return { ...result, success: isSuccess, message: result.message || (isSuccess ? 'Đăng ký thành công' : 'Không xác định được kết quả đăng ký') };
    }

    async cancelRegistration(idDangKy) {
        const result = await this.request('DELETE', `/dkhp/huyDangKy?idDangKy=${idDangKy}`);
        return { success: result.success !== false, message: result.message || 'Hủy thành công' };
    }

    // ==================== Auto Registration (Server-Side) ====================

    async startAutoRegister(classIds, type, loop, delay, delayMax, targetTime, credentials = null, courseGroups = []) {
        const mssv = this.studentInfo ? this.studentInfo.maSinhVien : '';
        return await this.request('POST', '/registration/auto/start', {
            classIds, courseGroups, type, loop, delay, delayMax, targetTime, mssv, credentials
        });
    }

    async getAutoRegisterStatus() {
        return await this.request('GET', '/registration/auto/status');
    }

    async stopAutoRegister() {
        return await this.request('POST', '/registration/auto/stop');
    }
}

// Create global instance
const api = new ApiClient();

if (typeof globalThis !== 'undefined') {
    globalThis.ApiClient = ApiClient;
    globalThis.api = api;
}
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { ApiClient, api };
}
