/**
 * ĐKHP Web - Portal UTH Events Module
 * Auto-discovers open events via /notification/getNote, renders Portal UTH UI (#008689),
 * hides all technical IDs from UI/logs/confirmations, and runs serialized resilient ticket sniping.
 */

const EVENT_SCHEMA_VERSION = 2;
const DEFAULT_SNIPER_RETRIES = 0; // 0 = unlimited until registered
const DEFAULT_DELAY_MIN_MS = 360;
const DEFAULT_DELAY_MAX_MS = 560;
const EVENT_DRAFT_KEY = 'dkhp_event_form_state';
const REGISTER_DRAFT_KEY = 'dkhp_register_form_state';

const _portalEventsState = {
    discoveredEvents: [], // [{ eventId, title, noteTitle, summary, createdAt }]
    selectedEventId: null,
    selectedEventTitle: '',
    detailLoadingToken: 0,
    dates: [],            // [{ id, label }]
    selectedDateIndex: -1,
    objects: [],          // [{ id, label }]
    selectedObjectIndex: -1,
    isRegistered: false,
    actionBusy: false,
    autoRun: null         // { active, abortController, timerId, snapshot }
};

// ==================== Security & Formatting Helpers ====================

function escapeEventHtml(input) {
    return String(input ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function redactEventSecrets(input) {
    let text = String(input ?? '');
    text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
    text = text.replace(/(["']?(?:password|token|accessKey|key)["']?\s*[:=]\s*["']?)([^"',\s}]+)/gi, '$1[REDACTED]');
    try {
        if (typeof api !== 'undefined' && api) {
            if (api.token && api.token.length >= 6) {
                text = text.split(api.token).join('[REDACTED]');
            }
            const accessKey = typeof api.getAccessKey === 'function' ? api.getAccessKey() : '';
            if (accessKey && accessKey.length >= 4) {
                text = text.split(accessKey).join('[REDACTED]');
            }
        }
    } catch (_) { }
    return text;
}

function stripTechnicalIdsFromMessage(message, eventTitle = '') {
    let clean = redactEventSecrets(message);
    // Strip accidental raw query strings or JSON payloads
    clean = clean.replace(/\?eventId=\d+/gi, '');
    clean = clean.replace(/\b(?:eventId|dateId|objectId)\s*[:=]\s*\d+/gi, '').trim();
    if (!clean && eventTitle) {
        return eventTitle;
    }
    return clean;
}

function isEventAlreadyRegisteredMessage(message) {
    if (!message || typeof message !== 'string') return false;
    const norm = message.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
    if (!norm) return false;
    if (
        norm.includes('không cho phép') ||
        norm.includes('chưa cho phép') ||
        norm.includes('chưa mở') ||
        norm.includes('chưa đến thời gian') ||
        norm.includes('hết thời gian') ||
        norm.includes('hết chỗ') ||
        norm.includes('đã đầy') ||
        norm.includes('đủ số lượng') ||
        norm.includes('quá số lượng') ||
        norm.includes('không thành công') ||
        norm.includes('chưa đăng ký') ||
        norm.includes('hủy đăng ký')
    ) {
        return false;
    }
    return (
        /(?:sự kiện|sinh viên|bạn)\s+(?:này\s+)?đã\s+(?:được\s+)?đăng ký/.test(norm) ||
        /^đã\s+(?:được\s+)?đăng ký(?:\s+tham gia|\s+sự kiện|\s+trước đó)?\b/.test(norm) ||
        norm.includes('already registered')
    );
}

function isEventRegisteredFromInfo(infoData) {
    if (!infoData) return { registered: false, dateId: null, objectId: null };
    const record = Array.isArray(infoData) ? infoData[0] : infoData;
    if (!record || typeof record !== 'object') {
        return { registered: false, dateId: null, objectId: null };
    }
    if (
        record.isRegistered === false ||
        record.registered === false ||
        record.daDangKy === false ||
        record.isCancel === true ||
        record.cancelled === true ||
        record.daHuy === true
    ) {
        return { registered: false, dateId: null, objectId: null };
    }
    const hasPositiveFlag =
        record.isRegistered === true ||
        record.registered === true ||
        record.daDangKy === true ||
        record.trangThai === 1 ||
        record.status === 1 ||
        record.status === 'REGISTERED';
    const hasRegistrationRecord =
        record.id != null ||
        record.idDangKy != null ||
        record.dateId != null ||
        record.idNgay != null ||
        record.ngayDangKy != null;

    return {
        registered: Boolean(hasPositiveFlag || hasRegistrationRecord),
        dateId: record.dateId ?? record.idNgay ?? null,
        objectId: record.objectId ?? record.idDoiTuong ?? null
    };
}

/**
 * Formats event description HTML/text into clean paragraphs and bolds numbered headings
 * such as "1. Đối tượng:", "2. Thời gian:", "3. Địa điểm:", "4. Quyền lợi:".
 */
function formatEventDescriptionHtml(rawDescription) {
    if (!rawDescription || typeof rawDescription !== 'string') {
        return '<p class="uth-desc-empty">Thông tin chi tiết sự kiện đang được nhà trường cập nhật.</p>';
    }

    const decodeEntities = (typeof ApiClient !== 'undefined' && ApiClient.decodeHtmlEntities)
        ? ApiClient.decodeHtmlEntities
        : (s => s);

    let text = rawDescription
        .replace(/<\s*br\s*\/?>/gi, '\n')
        .replace(/<\/\s*(?:p|div|li|tr|h[1-6])\s*>/gi, '\n')
        .replace(/<\s*li\b[^>]*>/gi, '• ')
        .replace(/<[^>]*>/g, '');

    text = decodeEntities(text)
        .replace(/\r\n?/g, '\n')
        // Ensure inline numbered headings like "1. Đối tượng: ... 2. Thời gian: ..." break cleanly onto lines
        .replace(/([^\n])\s+(?=\d+[\.\)]\s*(?:Đối tượng|Thời gian|Địa điểm|Quyền lợi|Nội dung|Hình thức|Số lượng|Lưu ý|Yêu cầu|Đơn vị)\b)/gi, '$1\n');

    const lines = text
        .split('\n')
        .map(line => line.replace(/\s+/g, ' ').trim())
        .filter(Boolean);

    if (lines.length === 0) {
        return '<p class="uth-desc-empty">Thông tin chi tiết sự kiện đang được nhà trường cập nhật.</p>';
    }

    return lines.map(line => {
        const escaped = escapeEventHtml(line);
        const withBoldSection = escaped.replace(
            /^(\d+[\.\)]\s*[^:：\n]{2,45}[:：])/,
            '<strong class="uth-desc-heading">$1</strong>'
        );
        return `<p class="uth-desc-para">${withBoldSection}</p>`;
    }).join('');
}

// ==================== Legacy Storage Migration (0 / 360 / 560) ====================

function _normalizeLegacyDraftObject(draft, kind = 'register') {
    if (!draft || typeof draft !== 'object') return { changed: false, next: draft };
    const next = { ...draft };
    let changed = false;
    const isUnmigrated = next.schemaVersion !== EVENT_SCHEMA_VERSION;

    const legacyLoops = new Set(['10', '100', 10, 100, '', null, undefined]);
    const legacyDelayMins = new Set(['5', '50', '100', '150', 5, 50, 100, 150, '', null, undefined]);
    const legacyDelayMaxs = new Set(['10', '100', '150', '700', '1000', 10, 100, 150, 700, 1000, '', null, undefined]);

    if (kind === 'register') {
        if (isUnmigrated && (legacyLoops.has(next.loop) || Number(next.loop) < 0)) {
            next.loop = String(DEFAULT_SNIPER_RETRIES);
            changed = true;
        }
        if (isUnmigrated && legacyDelayMins.has(next.delay)) {
            next.delay = String(DEFAULT_DELAY_MIN_MS);
            changed = true;
        }
        if (isUnmigrated && legacyDelayMaxs.has(next.delayMax)) {
            next.delayMax = String(DEFAULT_DELAY_MAX_MS);
            changed = true;
        }
    } else {
        const retryVal = next.retries ?? next.loop;
        if (isUnmigrated && (legacyLoops.has(retryVal) || Number(retryVal) < 0)) {
            next.retries = String(DEFAULT_SNIPER_RETRIES);
            delete next.loop;
            changed = true;
        }
        const minVal = next.delayMin ?? next.delay;
        if (isUnmigrated && legacyDelayMins.has(minVal)) {
            next.delayMin = String(DEFAULT_DELAY_MIN_MS);
            delete next.delay;
            changed = true;
        }
        if (isUnmigrated && legacyDelayMaxs.has(next.delayMax)) {
            next.delayMax = String(DEFAULT_DELAY_MAX_MS);
            changed = true;
        }
        // Strip any legacy technical IDs from saved event drafts
        if ('eventId' in next || 'dateId' in next || 'objectId' in next) {
            delete next.eventId;
            delete next.dateId;
            delete next.objectId;
            changed = true;
        }
    }

    if (next.schemaVersion !== EVENT_SCHEMA_VERSION) {
        next.schemaVersion = EVENT_SCHEMA_VERSION;
        changed = true;
    }

    return { changed, next };
}

function migrateLegacyAutomationDrafts() {
    const storages = [];
    try { if (typeof localStorage !== 'undefined' && localStorage) storages.push(localStorage); } catch (_) { }
    try { if (typeof sessionStorage !== 'undefined' && sessionStorage) storages.push(sessionStorage); } catch (_) { }

    const keySpecs = [
        { key: REGISTER_DRAFT_KEY, kind: 'register' },
        { key: EVENT_DRAFT_KEY, kind: 'event' },
        { key: 'dkhp_events_state', kind: 'event' },
        { key: 'event_form_state', kind: 'event' }
    ];

    for (const store of storages) {
        for (const spec of keySpecs) {
            try {
                const raw = store.getItem(spec.key);
                if (!raw) continue;
                const parsed = JSON.parse(raw);
                const { changed, next } = _normalizeLegacyDraftObject(parsed, spec.kind);
                if (changed) {
                    store.setItem(spec.key, JSON.stringify(next));
                }
            } catch (_) { }
        }
    }
}

function saveEventFormDraft() {
    try {
        const draft = {
            schemaVersion: EVENT_SCHEMA_VERSION,
            timer: document.getElementById('event-timer-input')?.value || '',
            retries: document.getElementById('event-retry-input')?.value ?? String(DEFAULT_SNIPER_RETRIES),
            delayMin: document.getElementById('event-delay-min-input')?.value || String(DEFAULT_DELAY_MIN_MS),
            delayMax: document.getElementById('event-delay-max-input')?.value || String(DEFAULT_DELAY_MAX_MS)
        };
        if (typeof localStorage !== 'undefined' && localStorage) {
            localStorage.setItem(EVENT_DRAFT_KEY, JSON.stringify(draft));
        }
        if (typeof sessionStorage !== 'undefined' && sessionStorage) {
            sessionStorage.setItem(EVENT_DRAFT_KEY, JSON.stringify(draft));
        }
    } catch (_) { }
}

function restoreEventFormDraft() {
    migrateLegacyAutomationDrafts();
    let draft = null;
    try {
        const rawSession = (typeof sessionStorage !== 'undefined' && sessionStorage) ? sessionStorage.getItem(EVENT_DRAFT_KEY) : null;
        const rawLocal = (typeof localStorage !== 'undefined' && localStorage) ? localStorage.getItem(EVENT_DRAFT_KEY) : null;
        const raw = rawSession || rawLocal;
        if (raw) draft = JSON.parse(raw);
    } catch (_) { }

    const retryEl = document.getElementById('event-retry-input');
    const minEl = document.getElementById('event-delay-min-input');
    const maxEl = document.getElementById('event-delay-max-input');
    const timerEl = document.getElementById('event-timer-input');

    const parsedRetries = draft && draft.retries !== undefined && draft.retries !== '' ? parseInt(draft.retries, 10) : DEFAULT_SNIPER_RETRIES;
    const parsedMin = draft && draft.delayMin !== undefined ? parseInt(draft.delayMin, 10) : DEFAULT_DELAY_MIN_MS;
    const parsedMax = draft && draft.delayMax !== undefined ? parseInt(draft.delayMax, 10) : DEFAULT_DELAY_MAX_MS;

    if (retryEl) retryEl.value = String(Number.isFinite(parsedRetries) && parsedRetries >= 0 ? parsedRetries : DEFAULT_SNIPER_RETRIES);
    if (minEl) minEl.value = String(Number.isFinite(parsedMin) && parsedMin >= 1 ? parsedMin : DEFAULT_DELAY_MIN_MS);
    if (maxEl) maxEl.value = String(Number.isFinite(parsedMax) && parsedMax >= 1 ? parsedMax : DEFAULT_DELAY_MAX_MS);
    if (timerEl && draft?.timer !== undefined) timerEl.value = draft.timer;
}

// ==================== Safe Event Logging ====================

function addSafeEventLog(message, type = 'info') {
    const container = document.getElementById('event-log');
    if (!container) return;
    const entry = document.createElement('div');
    entry.className = `log-entry log-${type}`;

    const timeSpan = document.createElement('span');
    timeSpan.className = 'log-time';
    timeSpan.textContent = `[${new Date().toLocaleTimeString('vi-VN')}] `;

    const msgSpan = document.createElement('span');
    msgSpan.className = 'log-message';
    msgSpan.textContent = stripTechnicalIdsFromMessage(message, _portalEventsState.selectedEventTitle);

    entry.appendChild(timeSpan);
    entry.appendChild(msgSpan);
    container.appendChild(entry);
    container.scrollTop = container.scrollHeight;
}

function clearEventLog() {
    const container = document.getElementById('event-log');
    if (container) container.innerHTML = '';
}

// ==================== Discovery, Top Banner & Notes List ====================

async function discoverPortalEvents(options = {}) {
    const { silent = false } = options;
    const notesContainer = document.getElementById('event-notes-list');
    if (notesContainer && !silent && _portalEventsState.discoveredEvents.length === 0) {
        notesContainer.innerHTML = '<div class="uth-notes-empty">Đang kiểm tra thông báo sự kiện từ Portal UTH...</div>';
    }

    let noteRes;
    try {
        noteRes = await api.getNote();
    } catch (err) {
        noteRes = { success: false, events: [], message: err?.message || 'Lỗi kết nối' };
    }

    const events = Array.isArray(noteRes?.events)
        ? noteRes.events
        : ApiClient.parseEventsFromNotes(noteRes?.body || []);

    _portalEventsState.discoveredEvents = events;

    renderEventTabBadge(events);
    renderEventTopBanner(events);
    renderEventNotesList(events, noteRes?.success !== false);

    return events;
}

function renderEventTabBadge(events) {
    const badge = document.getElementById('events-tab-badge');
    if (!badge) return;
    if (Array.isArray(events) && events.length > 0) {
        badge.textContent = String(events.length);
        badge.classList.remove('hidden');
        badge.style.display = 'inline-flex';
    } else {
        badge.textContent = '0';
        badge.classList.add('hidden');
        badge.style.display = 'none';
    }
}

function renderEventTopBanner(events) {
    const banner = document.getElementById('event-top-banner');
    if (!banner) return;
    banner.innerHTML = '';

    if (!Array.isArray(events) || events.length === 0) {
        banner.classList.add('hidden');
        banner.style.display = 'none';
        return;
    }

    banner.classList.remove('hidden');
    banner.style.display = 'flex';

    const left = document.createElement('div');
    left.className = 'event-top-banner-left';

    const pill = document.createElement('span');
    pill.className = 'event-top-banner-pill';
    pill.textContent = events.length > 1 ? `🎉 ${events.length} SỰ KIỆN ĐANG MỞ` : '🎉 SỰ KIỆN ĐANG MỞ';

    const textWrap = document.createElement('div');
    textWrap.className = 'event-top-banner-content';

    const headline = document.createElement('div');
    headline.className = 'event-top-banner-title';
    headline.textContent = events[0].title;
    textWrap.appendChild(headline);

    if (events.length > 1) {
        const sub = document.createElement('div');
        sub.className = 'event-top-banner-sub';
        sub.textContent = `Cùng ${events.length - 1} sự kiện khác đang mở đăng ký — nhấn để xem và đăng ký ngay`;
        textWrap.appendChild(sub);
    }

    left.appendChild(pill);
    left.appendChild(textWrap);

    const actions = document.createElement('div');
    actions.className = 'event-top-banner-actions';

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'btn event-top-banner-btn';
    openBtn.textContent = 'Mở & Đăng ký ngay →';
    openBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openDiscoveredEventByIndex(0);
    });
    actions.appendChild(openBtn);

    banner.appendChild(left);
    banner.appendChild(actions);
    banner.onclick = () => openDiscoveredEventByIndex(0);
}

function openDiscoveredEventByIndex(index) {
    const item = _portalEventsState.discoveredEvents[index];
    if (!item) return;
    if (typeof switchTab === 'function') {
        switchTab('events');
    }
    selectPortalEvent(item.eventId, item.title);
}

function renderEventNotesList(events, fetchOk = true) {
    const listEl = document.getElementById('event-notes-list');
    const countBadgeEl = document.getElementById('event-notes-count-badge');
    if (countBadgeEl) {
        countBadgeEl.textContent = events.length > 0 ? `${events.length} sự kiện đang mở` : 'Không có sự kiện mở';
    }
    if (!listEl) return;

    listEl.innerHTML = '';

    if (!Array.isArray(events) || events.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'uth-notes-empty';
        empty.textContent = fetchOk
            ? 'Hiện chưa có thông báo sự kiện nào đang mở đăng ký trên Portal UTH.'
            : 'Không thể tải danh sách ghi chú từ Portal UTH. Vui lòng bấm "Làm mới" để thử lại.';
        listEl.appendChild(empty);
        return;
    }

    events.forEach((evItem, idx) => {
        const row = document.createElement('button');
        row.type = 'button';
        const isActive = String(_portalEventsState.selectedEventId) === String(evItem.eventId) &&
            !document.getElementById('event-detail-workspace')?.classList.contains('hidden');
        row.className = `uth-note-item${isActive ? ' active' : ''}`;

        const bullet = document.createElement('div');
        bullet.className = 'uth-note-icon';
        bullet.textContent = '📌';

        const body = document.createElement('div');
        body.className = 'uth-note-body';

        const metaRow = document.createElement('div');
        metaRow.className = 'uth-note-meta';

        const tag = document.createElement('span');
        tag.className = 'uth-event-mini-tag';
        tag.textContent = 'SỰ KIỆN';

        const noteCat = document.createElement('span');
        noteCat.className = 'uth-note-category';
        noteCat.textContent = evItem.noteTitle || 'Ghi chú, nhắc nhở';

        metaRow.appendChild(tag);
        metaRow.appendChild(noteCat);

        const titleEl = document.createElement('div');
        titleEl.className = 'uth-note-title';
        titleEl.textContent = evItem.title;

        body.appendChild(metaRow);
        body.appendChild(titleEl);

        const cta = document.createElement('span');
        cta.className = 'uth-note-cta';
        cta.textContent = 'Xem chi tiết →';

        row.appendChild(bullet);
        row.appendChild(body);
        row.appendChild(cta);

        row.addEventListener('click', () => {
            selectPortalEvent(evItem.eventId, evItem.title);
        });

        listEl.appendChild(row);
    });
}

// ==================== Event Detail Workspace (Click to Open) ====================

function hideEventDetailWorkspace() {
    const workspace = document.getElementById('event-detail-workspace');
    if (workspace) {
        workspace.classList.add('hidden');
        workspace.style.display = 'none';
    }
    renderEventNotesList(_portalEventsState.discoveredEvents, true);
}

async function selectPortalEvent(eventId, fallbackTitle = '') {
    if (!eventId) return;

    // If switching events while sniper is running on a different event, stop previous run safely
    if (_portalEventsState.autoRun?.active && String(_portalEventsState.selectedEventId) !== String(eventId)) {
        await stopAutoEvent();
    }

    const found = _portalEventsState.discoveredEvents.find(e => String(e.eventId) === String(eventId));
    const initialTitle = fallbackTitle || found?.title || 'Sự kiện sinh viên UTH';

    _portalEventsState.selectedEventId = String(eventId);
    _portalEventsState.selectedEventTitle = initialTitle;
    _portalEventsState.dates = [];
    _portalEventsState.selectedDateIndex = -1;
    _portalEventsState.objects = [];
    _portalEventsState.selectedObjectIndex = -1;
    _portalEventsState.isRegistered = false;

    const workspace = document.getElementById('event-detail-workspace');
    if (workspace) {
        workspace.classList.remove('hidden');
        workspace.style.display = 'block';
    }
    renderEventNotesList(_portalEventsState.discoveredEvents, true);

    const titleEl = document.getElementById('event-detail-title');
    const descEl = document.getElementById('event-detail-description');
    const datesSection = document.getElementById('event-dates-section');
    const objectsSection = document.getElementById('event-objects-section');
    if (titleEl) titleEl.textContent = initialTitle;
    if (descEl) descEl.innerHTML = '<p class="uth-desc-empty">Đang tải chi tiết sự kiện từ Portal UTH...</p>';
    if (datesSection) { datesSection.classList.add('hidden'); datesSection.style.display = 'none'; }
    if (objectsSection) { objectsSection.classList.add('hidden'); objectsSection.style.display = 'none'; }
    updateEventRegistrationStatusUI(false);

    const loadToken = ++_portalEventsState.detailLoadingToken;

    const [detailRes, dateRes, objRes, infoRes] = await Promise.all([
        api.getEventDetail(eventId),
        api.getEventDate(eventId),
        api.getEventObject(eventId),
        api.getEventInfo(eventId)
    ]);

    if (loadToken !== _portalEventsState.detailLoadingToken) {
        return; // Stale selection ignored
    }

    const detail = detailRes?.data && typeof detailRes.data === 'object' ? detailRes.data : {};
    const resolvedTitle = ApiClient.stripHtmlTags(
        String(detail.tenSuKien || detail.tieuDe || detail.title || detail.name || initialTitle)
    ) || initialTitle;
    _portalEventsState.selectedEventTitle = resolvedTitle;
    if (found && resolvedTitle) found.title = resolvedTitle;
    if (titleEl) titleEl.textContent = resolvedTitle;

    const rawDesc = String(detail.noiDung || detail.moTa || detail.chiTiet || detail.description || found?.summary || '');
    if (descEl) {
        descEl.innerHTML = formatEventDescriptionHtml(rawDesc);
    }

    const regInfo = isEventRegisteredFromInfo(infoRes?.data);
    _portalEventsState.isRegistered = regInfo.registered;

    // Normalize dates (never expose technical ID in label)
    const rawDates = Array.isArray(dateRes?.data) ? dateRes.data : [];
    _portalEventsState.dates = rawDates
        .filter(item => item && item.id !== undefined && item.id !== null)
        .map((item, idx) => ({
            id: item.id,
            label: String(item.date || item.ngay || item.thoiGian || item.tenNgay || item.name || `Buổi ${idx + 1}`).trim()
        }));

    if (_portalEventsState.dates.length > 0) {
        const matchedIdx = regInfo.dateId != null
            ? _portalEventsState.dates.findIndex(d => String(d.id) === String(regInfo.dateId))
            : -1;
        _portalEventsState.selectedDateIndex = matchedIdx >= 0 ? matchedIdx : 0;
    } else {
        _portalEventsState.selectedDateIndex = -1;
    }

    // Normalize objects (some events have objects, others return null/empty -> do not send objectId)
    const rawObjects = Array.isArray(objRes?.data) ? objRes.data : [];
    _portalEventsState.objects = rawObjects
        .filter(item => item && item.id !== undefined && item.id !== null)
        .map((item, idx) => ({
            id: item.id,
            label: String(item.name || item.tenDoiTuong || item.doiTuong || item.ten || item.title || item.label || `Đối tượng ${idx + 1}`).trim()
        }));

    if (_portalEventsState.objects.length > 0) {
        const matchedObjIdx = regInfo.objectId != null
            ? _portalEventsState.objects.findIndex(o => String(o.id) === String(regInfo.objectId))
            : -1;
        _portalEventsState.selectedObjectIndex = matchedObjIdx >= 0 ? matchedObjIdx : 0;
    } else {
        _portalEventsState.selectedObjectIndex = -1;
    }

    renderEventChoiceCards();
    updateEventRegistrationStatusUI(_portalEventsState.isRegistered);
    renderEventNotesList(_portalEventsState.discoveredEvents, true);
    renderEventTopBanner(_portalEventsState.discoveredEvents);
}

function renderEventChoiceCards() {
    // Dates
    const datesSection = document.getElementById('event-dates-section');
    const datesGrid = document.getElementById('event-dates-grid');
    if (datesSection && datesGrid) {
        datesGrid.innerHTML = '';
        if (_portalEventsState.dates.length > 0) {
            datesSection.classList.remove('hidden');
            datesSection.style.display = 'block';
            _portalEventsState.dates.forEach((dItem, idx) => {
                const isSelected = idx === _portalEventsState.selectedDateIndex;
                const card = document.createElement('button');
                card.type = 'button';
                card.className = `uth-choice-card${isSelected ? ' selected' : ''}`;
                card.setAttribute('aria-pressed', isSelected ? 'true' : 'false');

                const labelSpan = document.createElement('span');
                labelSpan.className = 'uth-choice-label';
                labelSpan.textContent = dItem.label;

                const tickSpan = document.createElement('span');
                tickSpan.className = 'uth-choice-tick';
                tickSpan.textContent = '✓';

                card.appendChild(labelSpan);
                card.appendChild(tickSpan);
                card.addEventListener('click', () => {
                    _portalEventsState.selectedDateIndex = idx;
                    renderEventChoiceCards();
                });
                datesGrid.appendChild(card);
            });
        } else {
            datesSection.classList.add('hidden');
            datesSection.style.display = 'none';
        }
    }

    // Objects
    const objectsSection = document.getElementById('event-objects-section');
    const objectsGrid = document.getElementById('event-objects-grid');
    if (objectsSection && objectsGrid) {
        objectsGrid.innerHTML = '';
        if (_portalEventsState.objects.length > 0) {
            objectsSection.classList.remove('hidden');
            objectsSection.style.display = 'block';
            _portalEventsState.objects.forEach((oItem, idx) => {
                const isSelected = idx === _portalEventsState.selectedObjectIndex;
                const card = document.createElement('button');
                card.type = 'button';
                card.className = `uth-choice-card${isSelected ? ' selected' : ''}`;
                card.setAttribute('aria-pressed', isSelected ? 'true' : 'false');

                const labelSpan = document.createElement('span');
                labelSpan.className = 'uth-choice-label';
                labelSpan.textContent = oItem.label;

                const tickSpan = document.createElement('span');
                tickSpan.className = 'uth-choice-tick';
                tickSpan.textContent = '✓';

                card.appendChild(labelSpan);
                card.appendChild(tickSpan);
                card.addEventListener('click', () => {
                    _portalEventsState.selectedObjectIndex = idx;
                    renderEventChoiceCards();
                });
                objectsGrid.appendChild(card);
            });
        } else {
            objectsSection.classList.add('hidden');
            objectsSection.style.display = 'none';
        }
    }
}

function updateEventRegistrationStatusUI(isRegistered) {
    _portalEventsState.isRegistered = Boolean(isRegistered);
    const statusEl = document.getElementById('event-status-badge');
    if (statusEl) {
        if (isRegistered) {
            statusEl.textContent = '✓ Đã đăng ký tham gia';
            statusEl.classList.add('registered');
        } else {
            statusEl.textContent = 'Đang mở đăng ký';
            statusEl.classList.remove('registered');
        }
    }
}

function _buildCurrentEventSelectionSnapshot() {
    if (!_portalEventsState.selectedEventId) {
        if (typeof showToast === 'function') {
            showToast('Vui lòng chọn một sự kiện trong danh sách trước', 'warning');
        }
        return null;
    }

    const hasDates = _portalEventsState.dates.length > 0;
    const chosenDate = hasDates
        ? (_portalEventsState.dates[_portalEventsState.selectedDateIndex] || _portalEventsState.dates[0])
        : null;

    const hasObjects = _portalEventsState.objects.length > 0;
    const chosenObject = hasObjects
        ? (_portalEventsState.objects[_portalEventsState.selectedObjectIndex] || _portalEventsState.objects[0])
        : null;

    return {
        eventId: _portalEventsState.selectedEventId,
        eventTitle: _portalEventsState.selectedEventTitle || 'Sự kiện sinh viên UTH',
        dateId: chosenDate ? chosenDate.id : null,
        dateLabel: chosenDate ? chosenDate.label : '',
        objectId: hasObjects && chosenObject ? chosenObject.id : null,
        objectLabel: hasObjects && chosenObject ? chosenObject.label : ''
    };
}

// ==================== Single-Shot Register & Cancel ====================

async function handleRegisterEvent() {
    if (_portalEventsState.actionBusy || _portalEventsState.autoRun?.active) {
        if (typeof showToast === 'function') {
            showToast('Đang có thao tác sự kiện đang chạy, vui lòng đợi hoặc bấm Dừng', 'warning');
        }
        return;
    }

    const sel = _buildCurrentEventSelectionSnapshot();
    if (!sel) return;

    _portalEventsState.actionBusy = true;
    const regBtn = document.getElementById('event-register-now-btn');
    if (regBtn) regBtn.disabled = true;

    const detailSuffix = [sel.dateLabel, sel.objectLabel].filter(Boolean).join(' • ');
    const displayLabel = detailSuffix ? `${sel.eventTitle} (${detailSuffix})` : sel.eventTitle;

    if (typeof updateStatus === 'function') updateStatus(`Đang đăng ký "${sel.eventTitle}"...`);
    addSafeEventLog(`🎟️ Đang gửi đăng ký sự kiện "${displayLabel}"...`, 'info');

    try {
        const result = await api.registerEvent(sel.eventId, sel.dateId, sel.objectId);
        const alreadyReg = isEventAlreadyRegisteredMessage(result?.message);
        if (result.success || alreadyReg) {
            updateEventRegistrationStatusUI(true);
            const msg = stripTechnicalIdsFromMessage(result.message || 'Đăng ký sự kiện thành công', sel.eventTitle);
            addSafeEventLog(`✅ "${sel.eventTitle}": ${msg}`, 'success');
            if (typeof showToast === 'function') showToast(`${sel.eventTitle}: ${msg}`, 'success');
            if (typeof playSuccessSound === 'function') playSuccessSound();
        } else {
            const msg = stripTechnicalIdsFromMessage(result.message || 'Đăng ký chưa thành công', sel.eventTitle);
            addSafeEventLog(`❌ "${sel.eventTitle}": ${msg}`, 'error');
            if (typeof showToast === 'function') showToast(msg, 'error');
        }
    } finally {
        _portalEventsState.actionBusy = false;
        if (regBtn) regBtn.disabled = false;
        if (typeof updateStatus === 'function') updateStatus('Sẵn sàng');
    }
}

async function handleCancelEvent() {
    if (_portalEventsState.actionBusy || _portalEventsState.autoRun?.active) {
        if (typeof showToast === 'function') {
            showToast('Vui lòng dừng săn vé trước khi hủy đăng ký', 'warning');
        }
        return;
    }

    const sel = _buildCurrentEventSelectionSnapshot();
    if (!sel) return;

    if (typeof confirm === 'function') {
        const ok = confirm(`Bạn có chắc muốn hủy đăng ký sự kiện "${sel.eventTitle}"?`);
        if (!ok) return;
    }

    _portalEventsState.actionBusy = true;
    const cancelBtn = document.getElementById('event-cancel-btn');
    if (cancelBtn) cancelBtn.disabled = true;

    if (typeof updateStatus === 'function') updateStatus(`Đang hủy đăng ký "${sel.eventTitle}"...`);
    addSafeEventLog(`Đang hủy đăng ký sự kiện "${sel.eventTitle}"...`, 'info');

    try {
        const result = await api.cancelEvent(sel.eventId);
        if (result.success) {
            updateEventRegistrationStatusUI(false);
            const msg = stripTechnicalIdsFromMessage(result.message || 'Đã hủy đăng ký sự kiện', sel.eventTitle);
            addSafeEventLog(`✅ "${sel.eventTitle}": ${msg}`, 'success');
            if (typeof showToast === 'function') showToast(`${sel.eventTitle}: ${msg}`, 'success');
        } else {
            const msg = stripTechnicalIdsFromMessage(result.message || 'Hủy đăng ký thất bại', sel.eventTitle);
            addSafeEventLog(`❌ "${sel.eventTitle}": ${msg}`, 'error');
            if (typeof showToast === 'function') showToast(msg, 'error');
        }
    } finally {
        _portalEventsState.actionBusy = false;
        if (cancelBtn) cancelBtn.disabled = false;
        if (typeof updateStatus === 'function') updateStatus('Sẵn sàng');
    }
}

// ==================== Scheduled & Unlimited Ticket Sniper ====================

function _sleepWithSignal(ms, signal) {
    return new Promise(resolve => {
        if (!signal || signal.aborted || ms <= 0) {
            resolve(false);
            return;
        }
        const onAbort = () => {
            clearTimeout(tid);
            resolve(false);
        };
        const tid = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve(true);
        }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
    });
}

function _setEventAutoButtonsUI(running) {
    const startBtn = document.getElementById('event-auto-btn');
    const stopBtn = document.getElementById('event-auto-stop-btn');
    if (startBtn) {
        if (running) {
            startBtn.textContent = '⏹ Dừng săn vé';
            startBtn.className = 'btn btn-danger';
        } else {
            startBtn.textContent = '▶ Bắt đầu săn vé';
            startBtn.className = 'btn uth-btn-sniper';
        }
    }
    if (stopBtn) {
        stopBtn.classList.toggle('hidden', !running);
        stopBtn.style.display = running ? 'inline-flex' : 'none';
    }
}

function toggleAutoEvent() {
    if (_portalEventsState.autoRun?.active) {
        stopAutoEvent();
    } else {
        startAutoEvent();
    }
}

async function stopAutoEvent() {
    const run = _portalEventsState.autoRun;
    if (run) {
        run.active = false;
        if (run.timerId) {
            clearTimeout(run.timerId);
            run.timerId = null;
        }
        if (run.abortController) {
            try { run.abortController.abort(); } catch (_) { }
        }
        const title = run.snapshot?.eventTitle || _portalEventsState.selectedEventTitle || 'sự kiện';
        _portalEventsState.autoRun = null;
        addSafeEventLog(`🛑 Đã dừng săn vé "${title}" theo yêu cầu người dùng.`, 'warning');
    }
    _setEventAutoButtonsUI(false);
    if (typeof updateStatus === 'function') updateStatus('Sẵn sàng');
}

async function startAutoEvent() {
    if (_portalEventsState.autoRun?.active || _portalEventsState.actionBusy) {
        return;
    }

    const sel = _buildCurrentEventSelectionSnapshot();
    if (!sel) return;

    saveEventFormDraft();

    const rawRetries = parseInt(document.getElementById('event-retry-input')?.value ?? '0', 10);
    const retries = Number.isFinite(rawRetries) && rawRetries >= 1 ? rawRetries : 0; // 0 = unlimited

    const rawMin = parseInt(document.getElementById('event-delay-min-input')?.value ?? String(DEFAULT_DELAY_MIN_MS), 10);
    const rawMax = parseInt(document.getElementById('event-delay-max-input')?.value ?? String(DEFAULT_DELAY_MAX_MS), 10);
    const delayMin = Number.isFinite(rawMin) && rawMin >= 1 ? rawMin : DEFAULT_DELAY_MIN_MS;
    const delayMax = Number.isFinite(rawMax) && rawMax >= delayMin ? rawMax : Math.max(delayMin, DEFAULT_DELAY_MAX_MS);
    const timerInput = document.getElementById('event-timer-input')?.value || '';

    let targetTimestamp = null;
    if (timerInput) {
        const now = new Date();
        const [hours, minutes, seconds] = timerInput.split(':').map(Number);
        const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hours || 0, minutes || 0, seconds || 0, 0);
        if (target.getTime() <= now.getTime()) {
            target.setDate(target.getDate() + 1);
        }
        targetTimestamp = target.getTime();
    }

    // Immutable configuration snapshot at Start
    const snapshot = Object.freeze({
        ...sel,
        retries,
        delayMin,
        delayMax,
        targetTimestamp
    });

    const abortController = new AbortController();
    const runState = {
        active: true,
        abortController,
        timerId: null,
        snapshot
    };
    _portalEventsState.autoRun = runState;
    _setEventAutoButtonsUI(true);

    if (snapshot.targetTimestamp) {
        const waitMs = Math.max(0, snapshot.targetTimestamp - Date.now());
        const targetStr = new Date(snapshot.targetTimestamp).toLocaleTimeString('vi-VN');
        addSafeEventLog(`⏳ Đã hẹn giờ săn vé "${snapshot.eventTitle}" lúc ${targetStr}...`, 'info');
        if (typeof updateStatus === 'function') updateStatus(`Đang chờ giờ săn vé (${targetStr})...`);

        const ok = await _sleepWithSignal(waitMs, abortController.signal);
        if (!ok || !runState.active || _portalEventsState.autoRun !== runState) return;
    }

    await _runEventSniperLoop(runState);
}

async function _runEventSniperLoop(runState) {
    const { snapshot, abortController } = runState;
    const signal = abortController.signal;
    const unlimited = snapshot.retries <= 0;

    const modeDesc = unlimited ? 'săn liên tục đến khi thành công' : `tối đa ${snapshot.retries} lượt`;
    const subChoice = [snapshot.dateLabel, snapshot.objectLabel].filter(Boolean).join(' • ');
    const displayName = subChoice ? `${snapshot.eventTitle} (${subChoice})` : snapshot.eventTitle;

    if (typeof updateStatus === 'function') updateStatus(`Đang săn vé "${snapshot.eventTitle}"...`);
    addSafeEventLog(`🚀 Bắt đầu săn vé "${displayName}" (${modeDesc}, delay ${snapshot.delayMin}–${snapshot.delayMax}ms)`, 'info');

    let attempt = 0;
    let consecutiveTransientErrors = 0;

    while (runState.active && !signal.aborted && _portalEventsState.autoRun === runState && (unlimited || attempt < snapshot.retries)) {
        const labelTurn = unlimited ? `Lượt ${attempt + 1}` : `Lượt ${attempt + 1}/${snapshot.retries}`;
        addSafeEventLog(`🔄 [${labelTurn}] Đang gửi yêu cầu đăng ký "${snapshot.eventTitle}"...`, 'info');

        const result = await api.registerEvent(snapshot.eventId, snapshot.dateId, snapshot.objectId, signal);

        // Ignore stale completion if user clicked Stop while request was in flight
        if (!runState.active || signal.aborted || _portalEventsState.autoRun !== runState || result?.isAborted) {
            return;
        }

        const alreadyReg = isEventAlreadyRegisteredMessage(result?.message);
        if (result.success || alreadyReg) {
            consecutiveTransientErrors = 0;
            if (String(_portalEventsState.selectedEventId) === String(snapshot.eventId)) {
                updateEventRegistrationStatusUI(true);
            }
            const cleanMsg = stripTechnicalIdsFromMessage(result.message || 'Đăng ký sự kiện thành công!', snapshot.eventTitle);
            addSafeEventLog(`🎉 THÀNH CÔNG "${snapshot.eventTitle}": ${cleanMsg}`, 'success');
            if (typeof showToast === 'function') showToast(`🎉 Săn vé thành công: ${snapshot.eventTitle}!`, 'success');
            if (typeof playSuccessSound === 'function') playSuccessSound();

            runState.active = false;
            _portalEventsState.autoRun = null;
            _setEventAutoButtonsUI(false);
            if (typeof updateStatus === 'function') updateStatus('Đã săn vé thành công');
            return;
        }

        if (result.isUnauthorized) {
            addSafeEventLog(`⚠️ Phiên đăng nhập hết hạn khi săn vé "${snapshot.eventTitle}". Đang tự động đăng nhập lại...`, 'warning');
            const relogged = await api.tryAutoRelogin();
            if (!runState.active || signal.aborted || _portalEventsState.autoRun !== runState) return;
            if (relogged) {
                addSafeEventLog(`✅ Đã làm mới phiên đăng nhập! Tiếp tục săn vé "${snapshot.eventTitle}"...`, 'success');
                continue; // Do not consume attempt
            }
            addSafeEventLog(`❌ Không thể tự đăng nhập lại. Vui lòng kiểm tra tài khoản/mật khẩu và đăng nhập lại.`, 'error');
            runState.active = false;
            _portalEventsState.autoRun = null;
            _setEventAutoButtonsUI(false);
            if (typeof updateStatus === 'function') updateStatus('Cần đăng nhập lại');
            return;
        }

        if (result.isRateLimit || result.isServerError || result.isNetworkError) {
            consecutiveTransientErrors++;
            const backoffMs = Math.min(1200 + consecutiveTransientErrors * 500, 5000);
            const cleanErr = stripTechnicalIdsFromMessage(result.message || 'Cổng trường bận', snapshot.eventTitle);
            addSafeEventLog(`⚠️ Tạm nghẽn (${cleanErr}) — tự động chờ ${backoffMs}ms rồi thử lại...`, 'warning');
            const ok = await _sleepWithSignal(backoffMs, signal);
            if (!ok || !runState.active || _portalEventsState.autoRun !== runState) return;
            continue; // Do not consume business attempt
        }

        consecutiveTransientErrors = 0;
        attempt++;
        const cleanFail = stripTechnicalIdsFromMessage(result.message || 'Chưa mở hoặc chưa còn chỗ', snapshot.eventTitle);
        addSafeEventLog(`❌ "${snapshot.eventTitle}": ${cleanFail}`, 'error');

        if (runState.active && !signal.aborted && (unlimited || attempt < snapshot.retries)) {
            const span = Math.max(0, snapshot.delayMax - snapshot.delayMin);
            const waitMs = snapshot.delayMin + Math.floor(Math.random() * (span + 1));
            const ok = await _sleepWithSignal(waitMs, signal);
            if (!ok || !runState.active || _portalEventsState.autoRun !== runState) return;
        }
    }

    if (runState.active && _portalEventsState.autoRun === runState) {
        runState.active = false;
        _portalEventsState.autoRun = null;
        _setEventAutoButtonsUI(false);
        addSafeEventLog(`🛑 Đã hoàn thành ${snapshot.retries} lượt thử cho "${snapshot.eventTitle}".`, 'warning');
        if (typeof updateStatus === 'function') updateStatus('Sẵn sàng');
    }
}

function initEventsModule() {
    restoreEventFormDraft();
    ['event-timer-input', 'event-retry-input', 'event-delay-min-input', 'event-delay-max-input'].forEach(id => {
        const el = document.getElementById(id);
        if (el && !el._boundEventDraftSave) {
            el._boundEventDraftSave = true;
            el.addEventListener('input', saveEventFormDraft);
            el.addEventListener('change', saveEventFormDraft);
        }
    });
}

if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initEventsModule);
    } else {
        initEventsModule();
    }
}

if (typeof globalThis !== 'undefined') {
    Object.assign(globalThis, {
        escapeEventHtml,
        redactEventSecrets,
        formatEventDescriptionHtml,
        isEventAlreadyRegisteredMessage,
        isEventRegisteredFromInfo,
        migrateLegacyAutomationDrafts,
        restoreEventFormDraft,
        saveEventFormDraft,
        discoverPortalEvents,
        selectPortalEvent,
        hideEventDetailWorkspace,
        handleRegisterEvent,
        handleCancelEvent,
        startAutoEvent,
        stopAutoEvent,
        toggleAutoEvent,
        clearEventLog,
        initEventsModule,
        _portalEventsState
    });
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        escapeEventHtml,
        redactEventSecrets,
        formatEventDescriptionHtml,
        isEventAlreadyRegisteredMessage,
        isEventRegisteredFromInfo,
        migrateLegacyAutomationDrafts,
        restoreEventFormDraft,
        saveEventFormDraft,
        discoverPortalEvents,
        selectPortalEvent,
        hideEventDetailWorkspace,
        handleRegisterEvent,
        handleCancelEvent,
        startAutoEvent,
        stopAutoEvent,
        toggleAutoEvent,
        clearEventLog,
        initEventsModule,
        _portalEventsState
    };
}
