import { storage } from './storage';
import { state, isLearningActive, parseLanguageList } from './state';
import { clearTranslationCache, clearWordBreakdownCache } from './translator';
import { getTrackCacheStats, getAllCachedTracks, deleteTrackCache, getTrackCache, updateTrackCacheLines, getCurrentTrackUri } from './trackCache';
import { VERSION, REPO_URL, runManualUpdateCheck, showCurrentChangelog, getDisplayHash, registerSettingLinker } from './updater';
import { forceRetranslate, forgetCurrentTrackTranslations, syncLearningButton, setBackgroundVocalTranslation } from './core';
import { displayModal, hideModal } from './modal';
import { openUserTranslationEditor } from './userTranslationEditor';
import { openDialog } from './surface';
import { notify } from './notify';
import { createSettingsShell, destroySettingsShell, isSettingsOpen, revealSetting, goToSettings, matchSettingInText, settingById, TabId } from './settingsShell';
import { clearLyricsCache, fetchLyricsForTrackUri } from './lyricsFetcher';
import { setConnectionIndicatorHidden } from './connectivity';
import { setOverlayRomanization, setOverlayLearningMode } from './translationOverlay';
import { attachHotkeyCapture } from './hotkeys';
import { setFuriganaEnabled } from './furiganaOverlay';
import { findLastNativeSettingsSection, findOpenProfileMenu, findProfileTrigger, findSettingsPage, menuItemsOf, menuRowOf, profileTriggerContaining } from './hostDom';
import { parseLanguageRules, serializeLanguageRules, setLanguageRule, NO_TRANSLATION } from './languageRules';
import {
    SETTINGS_SCHEMA,
    SETTINGS_CATEGORIES,
    SettingsEffect,
    SettingsField,
    getCurrentApiPreference,
    getSettingField,
    getSectionsForCategory,
    isSettingFieldVisible,
    readSettingValue,
    refreshProviderModelLists,
    writeSettingValue
} from './settingsModel';

const SETTINGS_ID = 'spicy-lyric-translator-settings';
const SPICY_LYRICS_CACHE_NAMES = ['SpicyLyrics_LyricsStore_g1', 'SpicyLyrics_LyricsStore'];
const LEGACY_ENCORE_PREFIX = 'e-10310-';

let nativeClassMap: Map<string, string[]> = new Map();
let nativeEncorePrefix: string | null = null;

function classTokens(element: Element | null | undefined): string[] {
    return element ? Array.from(element.classList) : [];
}

function readNativeSettingsClasses(page: Element): void {
    const own = document.getElementById(SETTINGS_ID);
    const native = <T extends Element>(selector: string): T | null =>
        Array.from(page.querySelectorAll<T>(selector)).find(element => !own?.contains(element)) ?? null;
    const map = new Map<string, string[]>();
    const set = (legacy: string, tokens: string[]) => {
        const live = tokens.filter(token => token && token !== legacy);
        if (live.length > 0) map.set(legacy, live);
    };

    const row = native('[data-settings-row]');
    if (row) {
        set('x-settings-row', classTokens(row));
        set('x-settings-firstColumn', classTokens(row.children[0]).slice(0, 1));
        set('x-settings-secondColumn', classTokens(row.children[1]).slice(0, 1));
        if (row.parentElement?.parentElement === page) set('x-settings-section', classTokens(row.parentElement));
    }

    const toggle = native<HTMLInputElement>('[data-settings-row] input[type="checkbox"]');
    if (toggle) {
        const indicatorWrapper = toggle.nextElementSibling;
        set('x-toggle-input', classTokens(toggle));
        set('x-toggle-wrapper', classTokens(toggle.closest('label')));
        set('x-toggle-indicatorWrapper', classTokens(indicatorWrapper));
        set('x-toggle-indicator', classTokens(indicatorWrapper?.firstElementChild));
    }

    set('main-dropDown-dropDown', classTokens(native('[data-settings-row] select')));
    set('x-settings-button', classTokens(native('[data-settings-row] button[data-encore-id="buttonSecondary"]'))
        .filter(token => !/^(e-\d+-|encore-)/.test(token)));

    const text = native('[data-encore-id="text"]');
    const prefix = text?.className.match(/\b(e-\d+-)text\b/)?.[1] ?? null;
    nativeEncorePrefix = prefix && prefix !== LEGACY_ENCORE_PREFIX ? prefix : null;
    nativeClassMap = map;
}

function adoptNativeSettingsClasses(root: Element): void {
    if (nativeClassMap.size === 0 && !nativeEncorePrefix) return;
    const elements = [root, ...Array.from(root.querySelectorAll('[class]'))];
    for (const element of elements) {
        const additions: string[] = [];
        for (const token of Array.from(element.classList)) {
            const mapped = nativeClassMap.get(token);
            if (mapped) additions.push(...mapped);
            if (nativeEncorePrefix && token.startsWith(LEGACY_ENCORE_PREFIX)) {
                additions.push(nativeEncorePrefix + token.slice(LEGACY_ENCORE_PREFIX.length));
            }
        }
        if (additions.length > 0) element.classList.add(...additions);
    }
}

export function clearAllCachedTranslations(): void {
    clearTranslationCache();
    clearWordBreakdownCache();
    notify({ kind: 'success', key: 'slt-cache', title: 'Cached translations deleted', description: 'Songs will be translated fresh the next time they play.' });
}

export async function clearSpicyLyricsCachedLyrics(): Promise<void> {
    try {
        clearLyricsCache();
        if (typeof caches !== 'undefined' && typeof caches.delete === 'function') {
            await Promise.all(SPICY_LYRICS_CACHE_NAMES.map(name => caches.delete(name)));
        }
        notify({ kind: 'success', key: 'slt-cache', title: 'Spicy Lyrics cache cleared', description: 'Lyrics will be downloaded again as songs play.' });
    } catch (e) {
        notify({ kind: 'error', key: 'slt-cache', title: "Couldn't clear the Spicy Lyrics cache", description: e instanceof Error ? e.message : undefined });
    }
}

function createNativeToggle(id: string, label: string, checked: boolean, onChange: (checked: boolean) => void): HTMLElement {
    const row = document.createElement('div');
    row.className = 'x-settings-row';
    row.dataset.settingsRow = 'true';
    row.innerHTML = `
        <div class="x-settings-firstColumn">
            <label class="e-10310-text encore-text-body-small encore-internal-color-text-subdued" for="${id}">${label}</label>
        </div>
        <div class="x-settings-secondColumn">
            <label class="x-toggle-wrapper">
                <input id="${id}" class="x-toggle-input" type="checkbox" ${checked ? 'checked' : ''}>
                <span class="x-toggle-indicatorWrapper">
                    <span class="x-toggle-indicator"></span>
                </span>
            </label>
        </div>
    `;

    const input = row.querySelector('input') as HTMLInputElement;
    input?.addEventListener('change', () => onChange(input.checked));

    return row;
}

function createNativeDropdown(id: string, label: string, options: { value: string; text: string }[], currentValue: string, onChange: (value: string) => void): HTMLElement {
    const row = document.createElement('div');
    row.className = 'x-settings-row';
    row.dataset.settingsRow = 'true';
    row.innerHTML = `
        <div class="x-settings-firstColumn">
            <label class="e-10310-text encore-text-body-small encore-internal-color-text-subdued" for="${id}">${label}</label>
        </div>
        <div class="x-settings-secondColumn">
            <span>
                <select class="main-dropDown-dropDown" id="${id}">
                    ${options.map(opt => `<option value="${escapeHtml(opt.value)}" ${opt.value === currentValue ? 'selected' : ''}>${escapeHtml(opt.text)}</option>`).join('')}
                </select>
            </span>
        </div>
    `;

    const select = row.querySelector('select') as HTMLSelectElement;
    select?.addEventListener('change', () => onChange(select.value));

    return row;
}

function createNativeButton(id: string, label: string, buttonText: string, onClick: () => void): HTMLElement {
    const row = document.createElement('div');
    row.className = 'x-settings-row';
    row.dataset.settingsRow = 'true';
    row.innerHTML = `
        <div class="x-settings-firstColumn">
            <label class="e-10310-text encore-text-body-small encore-internal-color-text-subdued" for="${id}">${label}</label>
        </div>
        <div class="x-settings-secondColumn">
            <button id="${id}" class="encore-text-body-small-bold e-10310-legacy-button--small e-10310-legacy-button-secondary--text-base encore-internal-color-text-base e-10310-legacy-button e-10310-legacy-button-secondary e-10310-overflow-wrap-anywhere x-settings-button" data-encore-id="buttonSecondary" type="button">${buttonText}</button>
        </div>
    `;

    const button = row.querySelector('button') as HTMLButtonElement;
    button?.addEventListener('click', onClick);

    return row;
}

function createNativeLanguageList(id: string, label: string, options: { value: string; text: string }[], currentValue: string, placeholder: string, onChange: (value: string) => void): HTMLElement {
    const row = document.createElement('div');
    row.className = 'x-settings-row';
    row.dataset.settingsRow = 'true';
    row.innerHTML = `
        <div class="x-settings-firstColumn">
            <label class="e-10310-text encore-text-body-small encore-internal-color-text-subdued" for="${id}">${label}</label>
        </div>
        <div class="x-settings-secondColumn">
            <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 6px;">
                <div class="slt-native-langs" style="display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; max-width: 320px;"></div>
                <select class="main-dropDown-dropDown" id="${id}"></select>
            </div>
        </div>
    `;

    const chips = row.querySelector('.slt-native-langs') as HTMLElement;
    const select = row.querySelector('select') as HTMLSelectElement;
    let selected = parseLanguageList(currentValue);
    const nameOf = (code: string) => options.find(option => option.value === code)?.text || code.toUpperCase();

    const commit = (next: string[]) => {
        selected = next;
        render();
        onChange(selected.join(','));
    };

    const render = () => {
        chips.replaceChildren(...selected.map(code => {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'encore-text-body-small e-10310-legacy-button--small e-10310-legacy-button-secondary--text-base encore-internal-color-text-base e-10310-legacy-button e-10310-legacy-button-secondary x-settings-button';
            chip.textContent = `${nameOf(code)} ×`;
            chip.title = `Remove ${nameOf(code)}`;
            chip.addEventListener('click', () => commit(selected.filter(c => c !== code)));
            return chip;
        }));
        select.innerHTML = `<option value="">${escapeHtml(placeholder)}</option>` + options
            .filter(option => !selected.includes(option.value))
            .map(option => `<option value="${escapeHtml(option.value)}">${escapeHtml(option.text)}</option>`)
            .join('');
        select.value = '';
        adoptNativeSettingsClasses(chips);
    };

    select.addEventListener('change', () => {
        if (select.value) commit([...selected, select.value]);
    });
    render();

    return row;
}

function createNativeLanguageRules(id: string, label: string, options: { value: string; text: string }[], currentValue: string, placeholder: string, onChange: (value: string) => void): HTMLElement {
    const row = document.createElement('div');
    row.className = 'x-settings-row';
    row.dataset.settingsRow = 'true';
    row.innerHTML = `
        <div class="x-settings-firstColumn">
            <label class="e-10310-text encore-text-body-small encore-internal-color-text-subdued" for="${id}">${label}</label>
        </div>
        <div class="x-settings-secondColumn">
            <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 6px;">
                <div class="slt-native-rules" style="display: flex; flex-direction: column; align-items: flex-end; gap: 6px;"></div>
                <select class="main-dropDown-dropDown" id="${id}"></select>
            </div>
        </div>
    `;

    const list = row.querySelector('.slt-native-rules') as HTMLElement;
    const add = row.querySelector('select') as HTMLSelectElement;
    let rules = parseLanguageRules(currentValue);
    const nameOf = (code: string) => code === NO_TRANSLATION ? "Don't translate" : options.find(option => option.value === code)?.text || code.toUpperCase();

    const commit = (next: typeof rules) => {
        rules = next;
        render();
        onChange(serializeLanguageRules(rules));
    };

    const render = () => {
        list.replaceChildren(...rules.map(rule => {
            const line = document.createElement('div');
            line.style.cssText = 'display: flex; align-items: center; gap: 8px;';
            line.innerHTML = `
                <span class="e-10310-text encore-text-body-small encore-internal-color-text-base">${escapeHtml(nameOf(rule.source))} →</span>
                <select class="main-dropDown-dropDown" aria-label="What to do with ${escapeHtml(nameOf(rule.source))} songs"></select>
                <button type="button" class="encore-text-body-small e-10310-legacy-button--small e-10310-legacy-button-secondary--text-base encore-internal-color-text-base e-10310-legacy-button e-10310-legacy-button-secondary x-settings-button" title="Remove">×</button>
            `;
            const target = line.querySelector('select') as HTMLSelectElement;
            target.innerHTML = `<option value="${NO_TRANSLATION}">${escapeHtml(nameOf(NO_TRANSLATION))}</option>` + options
                .filter(option => option.value !== rule.source)
                .map(option => `<option value="${escapeHtml(option.value)}">Translate to ${escapeHtml(option.text)}</option>`)
                .join('');
            target.value = rule.target;
            target.addEventListener('change', () => commit(setLanguageRule(rules, rule.source, target.value)));
            line.querySelector('button')?.addEventListener('click', () => commit(setLanguageRule(rules, rule.source, null)));
            return line;
        }));
        add.innerHTML = `<option value="">${escapeHtml(placeholder)}</option>` + options
            .filter(option => !rules.some(rule => rule.source === option.value))
            .map(option => `<option value="${escapeHtml(option.value)}">${escapeHtml(option.text)}</option>`)
            .join('');
        add.value = '';
        adoptNativeSettingsClasses(list);
    };

    add.addEventListener('change', () => {
        if (add.value) commit(setLanguageRule(rules, add.value, NO_TRANSLATION));
    });
    render();

    return row;
}

function createNativeInput(id: string, label: string, type: string, currentValue: string, placeholder: string, onChange: (value: string) => void): HTMLElement {
    const row = document.createElement('div');
    row.className = 'x-settings-row';
    row.dataset.settingsRow = 'true';
    row.innerHTML = `
        <div class="x-settings-firstColumn">
            <label class="e-10310-text encore-text-body-small encore-internal-color-text-subdued" for="${id}">${label}</label>
        </div>
        <div class="x-settings-secondColumn">
            <input type="${type}" id="${id}" class="main-dropDown-dropDown" style="width: 200px;" value="" placeholder="${escapeHtml(placeholder)}" autocomplete="off" spellcheck="false" data-form-type="other">
        </div>
    `;

    const input = row.querySelector('input') as HTMLInputElement;
    if (input) input.value = currentValue;
    input?.addEventListener('change', () => onChange(input.value));

    return row;
}

function createNativeTextarea(id: string, label: string, currentValue: string, placeholder: string, maxLength: number | undefined, onChange: (value: string) => void): HTMLElement {
    const row = document.createElement('div');
    row.className = 'x-settings-row';
    row.dataset.settingsRow = 'true';
    row.innerHTML = `
        <div class="x-settings-firstColumn">
            <label class="e-10310-text encore-text-body-small encore-internal-color-text-subdued" for="${id}">${label}</label>
        </div>
        <div class="x-settings-secondColumn">
            <textarea id="${id}" class="main-dropDown-dropDown" style="width: 300px; min-height: 84px; resize: vertical; padding: 8px; font: inherit; line-height: 1.4;" rows="4" placeholder="${escapeHtml(placeholder)}" spellcheck="true" data-form-type="other"></textarea>
        </div>
    `;

    const input = row.querySelector('textarea') as HTMLTextAreaElement;
    if (input) {
        input.value = currentValue;
        if (maxLength) input.maxLength = maxLength;
        input.addEventListener('change', () => onChange(input.value));
    }

    return row;
}

function runSettingEffects(effects: SettingsEffect[], value: string | boolean, deferRetranslate: boolean = false): boolean {
    if (effects.includes('qualityIndicatorClass')) {
        document.body.classList.toggle('slt-hide-quality-indicator', !Boolean(value));
    }
    if (effects.includes('connectionIndicatorClass')) {
        setConnectionIndicatorHidden(!Boolean(value));
    }
    if (effects.includes('romanizationDisplay')) {
        setOverlayRomanization(Boolean(value));
    }
    if (effects.includes('furiganaDisplay')) {
        setFuriganaEnabled(state.showFurigana);
    }
    if (effects.includes('backgroundVocals')) {
        setBackgroundVocalTranslation(state.translateBackgroundVocals);
    }
    if (effects.includes('learningModeClass')) {
        setOverlayLearningMode(isLearningActive());
        syncLearningButton();
    }
    if (effects.includes('forgetTrackTranslations')) {
        forgetCurrentTrackTranslations();
    }

    const retranslate = effects.includes('romanizationDisplay') || effects.includes('reapplyTranslations') || effects.includes('retranslate');
    if (retranslate && !deferRetranslate) forceRetranslate();
    return retranslate;
}

export function applySettingById(id: string, value: string | boolean): void {
    const field = getSettingField(id);
    if (!field) return;
    const effects = writeSettingValue(field, value);
    runSettingEffects(effects, value);
}

export function applySettingsBatch(changes: { field: SettingsField; value: string | boolean }[]): void {
    let retranslate = false;
    let refreshModels = false;
    for (const { field, value } of changes) {
        const effects = writeSettingValue(field, value);
        if (runSettingEffects(effects, value, true)) retranslate = true;
        if (field.id.endsWith('-api-key')) refreshModels = true;
    }
    if (retranslate) forceRetranslate();
    if (refreshModels) syncModelLists({ force: true });
}

function updateSettingFieldVisibility(root: ParentNode, visibleDisplay: string): void {
    const api = getCurrentApiPreference();
    SETTINGS_SCHEMA.forEach(field => {
        const row = root.querySelector(`[data-slt-setting-field="${field.id}"]`) as HTMLElement | null;
        if (row) {
            row.style.display = isSettingFieldVisible(field, api) ? visibleDisplay : 'none';
        }
    });
}

function rebuildModelSelects(fieldIds: string[]): void {
    for (const fieldId of fieldIds) {
        const field = getSettingField(fieldId);
        if (!field) continue;
        const value = String(readSettingValue(field));
        for (const elementId of [getNativeSettingInputId(field), getModalSettingInputId(field)]) {
            const select = document.getElementById(elementId);
            if (!(select instanceof HTMLSelectElement)) continue;
            select.replaceChildren(...(field.options || []).map(option => {
                const element = document.createElement('option');
                element.value = option.value;
                element.textContent = option.text;
                return element;
            }));
            select.value = value;
        }
    }
}

export function syncModelLists(options: { fieldId?: string; force?: boolean } = {}): void {
    refreshProviderModelLists(options).then(rebuildModelSelects).catch(() => undefined);
}

function handleSettingChange(field: SettingsField, value: string | boolean, root?: ParentNode, visibleDisplay: string = ''): void {
    const effects = writeSettingValue(field, value);
    runSettingEffects(effects, value);
    if ((effects.includes('providerVisibility') || effects.includes('fieldVisibility')) && root) {
        updateSettingFieldVisibility(root, visibleDisplay);
    }
    if (field.id.endsWith('-api-key')) {
        syncModelLists({ fieldId: field.id, force: true });
    }
}

function getNativeSettingInputId(field: SettingsField): string {
    return `slt-settings.${field.id}`;
}

function getModalSettingInputId(field: SettingsField): string {
    return `slt-${field.id}`;
}

function createNativeFieldRow(field: SettingsField, root: ParentNode): HTMLElement {
    const id = getNativeSettingInputId(field);
    const value = readSettingValue(field);
    let row: HTMLElement;

    if (field.type === 'toggle') {
        row = createNativeToggle(id, field.label, Boolean(value), checked => handleSettingChange(field, checked, root));
    } else if (field.type === 'languageRules') {
        row = createNativeLanguageRules(id, field.label, field.options || [], String(value), field.placeholder || '', next => handleSettingChange(field, next, root));
    } else if (field.type === 'languages') {
        row = createNativeLanguageList(id, field.label, field.options || [], String(value), field.placeholder || '', selected => handleSettingChange(field, selected, root));
    } else if (field.type === 'select') {
        row = createNativeDropdown(id, field.label, field.options || [], String(value), selected => handleSettingChange(field, selected, root));
    } else if (field.type === 'textarea') {
        row = createNativeTextarea(id, field.label, String(value), field.placeholder || '', field.maxLength, inputValue => handleSettingChange(field, inputValue, root));
    } else {
        row = createNativeInput(id, field.label, field.type === 'password' ? 'password' : 'text', String(value), field.placeholder || '', inputValue => handleSettingChange(field, inputValue, root));
        const input = row.querySelector('input');
        if (field.type === 'hotkey' && input) attachHotkeyCapture(input);
    }

    row.dataset.sltSettingField = field.id;
    row.style.display = isSettingFieldVisible(field) ? '' : 'none';
    return row;
}

function renderNativeSettingsFields(container: HTMLElement): void {
    for (const category of SETTINGS_CATEGORIES) {
        for (const section of getSectionsForCategory(category)) {
            const fields = SETTINGS_SCHEMA.filter(field => field.section === section);
            if (fields.length === 0) continue;

            const heading = document.createElement('h3');
            heading.className = 'slt-native-section-title';
            heading.textContent = `${category.label} · ${section}`;
            container.appendChild(heading);

            fields.forEach(field => container.appendChild(createNativeFieldRow(field, container)));
        }
    }
}

function createNativeSettingsSection(): HTMLElement {
    const section = document.createElement('div');
    section.id = SETTINGS_ID;
    section.innerHTML = `
        <div class="x-settings-section">
            <h2 class="e-10310-text encore-text-body-medium-bold encore-internal-color-text-base">Spicy Lyric Translator</h2>
        </div>
    `;

    const sectionContent = section.querySelector('.x-settings-section') as HTMLElement;

    renderNativeSettingsFields(sectionContent);
    syncModelLists();

    sectionContent.appendChild(createNativeButton(
        'slt-settings.view-cache',
        'View Translation Cache',
        'View Cache',
        () => openCacheViewer()
    ));

    sectionContent.appendChild(createNativeButton(
        'slt-settings.clear-cache',
        'Clear All Cached Translations',
        'Clear Cache',
        clearAllCachedTranslations
    ));

    sectionContent.appendChild(createNativeButton(
        'slt-settings.view-changelog',
        `What's New in v${VERSION}`,
        'View Changelog',
        async () => {
            const btn = document.getElementById('slt-settings.view-changelog') as HTMLButtonElement;
            if (btn) {
                btn.textContent = 'Loading...';
                btn.disabled = true;
            }
            try {
                await showCurrentChangelog();
            } catch (e) {
                notify('Failed to load changelog', true);
            } finally {
                if (btn) {
                    btn.textContent = 'View Changelog';
                    btn.disabled = false;
                }
            }
        }
    ));

    const nativeVersionHash = getDisplayHash().hash.substring(0, 8);
    const nativeVersionLabel = `Version ${VERSION}${nativeVersionHash ? ` · ${nativeVersionHash}` : ''}`;
    sectionContent.appendChild(createNativeButton(
        'slt-settings.check-updates',
        nativeVersionLabel,
        'Check for Updates',
        () => {
            runManualUpdateCheck(document.getElementById('slt-settings.check-updates') as HTMLButtonElement | null);
        }
    ));

    const githubRow = document.createElement('div');
    githubRow.className = 'x-settings-row';
    githubRow.dataset.settingsRow = 'true';
    githubRow.innerHTML = `
        <div class="x-settings-firstColumn">
            <label class="e-10310-text encore-text-body-small encore-internal-color-text-subdued">GitHub Repository</label>
        </div>
        <div class="x-settings-secondColumn">
            <a href="${REPO_URL}" target="_blank" rel="noopener noreferrer" class="encore-text-body-small-bold e-10310-legacy-button--small e-10310-button--trailing e-10310-legacy-button-secondary--text-base encore-internal-color-text-base e-10310-legacy-button e-10310-legacy-button-secondary e-10310-overflow-wrap-anywhere x-settings-button" data-encore-id="buttonSecondary">View<span aria-hidden="true" class="e-10310-button__icon-wrapper"><svg data-encore-id="icon" role="img" aria-hidden="true" class="e-10310-icon" viewBox="0 0 16 16" style="--encore-icon-height: var(--encore-graphic-size-decorative-smaller); --encore-icon-width: var(--encore-graphic-size-decorative-smaller);"><path d="M1 2.75A.75.75 0 0 1 1.75 2H7v1.5H2.5v11h10.219V9h1.5v6.25a.75.75 0 0 1-.75.75H1.75a.75.75 0 0 1-.75-.75z"></path><path d="M15 1v4.993a.75.75 0 1 1-1.5 0V3.56L8.78 8.28a.75.75 0 0 1-1.06-1.06l4.72-4.72h-2.433a.75.75 0 0 1 0-1.5z"></path></svg></span></a>
        </div>
    `;
    sectionContent.appendChild(githubRow);

    return section;
}

function injectSettingsIntoPage(): void {
    const settingsContainer = findSettingsPage(document, SETTINGS_ID);
    if (!settingsContainer) {
        return;
    }

    const existingSettingsSection = document.getElementById(SETTINGS_ID);
    if (existingSettingsSection && settingsContainer.contains(existingSettingsSection)) {
        placeSettingsSection(settingsContainer, existingSettingsSection);
        return;
    }

    readNativeSettingsClasses(settingsContainer);
    const settingsSection = existingSettingsSection || createNativeSettingsSection();
    adoptNativeSettingsClasses(settingsSection);
    placeSettingsSection(settingsContainer, settingsSection);
}

function placeSettingsSection(settingsContainer: HTMLElement, settingsSection: HTMLElement): void {
    const anchor = document.getElementById('spicy-lyrics-dev-settings')
        ?? document.getElementById('spicy-lyrics-settings')
        ?? findLastNativeSettingsSection(settingsContainer, SETTINGS_ID);
    if (anchor && settingsContainer.contains(anchor)) {
        if (anchor.nextElementSibling !== settingsSection) anchor.after(settingsSection);
    } else if (settingsSection.parentElement !== settingsContainer) {
        settingsContainer.appendChild(settingsSection);
    }
}

function isPreferencesPath(pathname: string | undefined | null): boolean {
    return !!pathname && (pathname.includes('preferences') || pathname.includes('settings'));
}

function isOnSettingsPage(): boolean {
    if (findSettingsPage(document, SETTINGS_ID)) return true;
    if (isPreferencesPath(window.location.pathname) || isPreferencesPath(window.location.href)) return true;
    try {
        return isPreferencesPath(Spicetify.Platform?.History?.location?.pathname);
    } catch {
        return false;
    }
}

function watchForSettingsPage(): void {
    if (isOnSettingsPage()) {
        setTimeout(injectSettingsIntoPage, 100);
        setTimeout(injectSettingsIntoPage, 500);
    }

    if (Spicetify.Platform?.History) {
        Spicetify.Platform.History.listen((location: any) => {
            if (isPreferencesPath(location?.pathname)) {
                [100, 300, 500, 1000].forEach(delay => setTimeout(injectSettingsIntoPage, delay));
            }
        });
    }

    let scheduled = false;
    const observer = new MutationObserver(() => {
        if (scheduled) return;
        scheduled = true;
        requestAnimationFrame(() => {
            scheduled = false;
            const settingsContainer = findSettingsPage(document, SETTINGS_ID);
            if (!settingsContainer) return;
            const ourSettings = document.getElementById(SETTINGS_ID);
            if (!ourSettings || !settingsContainer.contains(ourSettings)) {
                injectSettingsIntoPage();
                return;
            }
            const spicyLyricsSettings = document.getElementById('spicy-lyrics-dev-settings') ?? document.getElementById('spicy-lyrics-settings');
            if (spicyLyricsSettings && ourSettings.previousElementSibling !== spicyLyricsSettings) {
                placeSettingsSection(settingsContainer, ourSettings);
            }
        });
    });

    observer.observe(document.body, {
        childList: true,
        subtree: true
    });
}

function formatBytes(bytes: number): string {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
}

function formatDate(timestamp: number): string {
    return new Date(timestamp).toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
    });
}

function formatDurationMs(ms: number | undefined): string {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
    if (ms < 1000) return `${Math.round(ms)} ms`;
    const seconds = ms / 1000;
    if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 2 : 1)} s`;
    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = Math.round(seconds - minutes * 60);
    return `${minutes}m ${remainingSeconds}s`;
}

function formatTokenCount(n: number | undefined): string {
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '—';
    if (n < 1000) return String(n);
    if (n < 1000000) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`;
    return `${(n / 1000000).toFixed(2)}M`;
}

function extractLineSample(line: any): string {
    if (!line) return '';
    if (typeof line === 'string') return line.trim();
    if (typeof line !== 'object') return '';

    const directText = line.Text || line.text || line.Lead?.Text || line.Lead?.text;
    if (typeof directText === 'string' && directText.trim()) return directText.trim();

    const leadSyllables = line.Lead?.Syllables || line.LeadSyllables;
    if (Array.isArray(leadSyllables) && leadSyllables.length > 0) {
        const joined = leadSyllables
            .map((s: any) => (typeof s === 'string' ? s : (s?.Text || s?.text || '')))
            .join('');
        if (joined.trim()) return joined.trim();
    }

    if (Array.isArray(line.Words)) {
        const joined = line.Words
            .map((w: any) => (typeof w === 'string' ? w : (w?.Text || w?.text || '')))
            .join('');
        if (joined.trim()) return joined.trim();
    }

    if (Array.isArray(line.Syllables)) {
        const joined = line.Syllables
            .map((s: any) => (typeof s === 'string' ? s : (s?.Text || s?.text || '')))
            .join('');
        if (joined.trim()) return joined.trim();
    }

    if (Array.isArray(line.Background)) {
        for (const bg of line.Background) {
            const sample = extractLineSample(bg);
            if (sample) return sample;
        }
    }

    return '';
}

function formatTrackLength(ms: number | null | undefined): string {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
    const totalSeconds = Math.floor(ms / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

function formatApiProviderLabel(api: string | undefined): string {
    if (!api) return 'Unknown';
    switch (api) {
        case 'google': return 'Google Translate';
        case 'libretranslate': return 'LibreTranslate';
        case 'deepl': return 'DeepL';
        case 'openai': return 'OpenAI';
        case 'gemini': return 'Gemini';
        case 'grok': return 'Grok';
        case 'anthropic': return 'Claude';
        case 'custom': return 'Custom API';
        default: return api;
    }
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getTrackIdFromUri(trackUri: string): string {
    return trackUri.replace('spotify:track:', '');
}

async function playCachedTrack(trackUri: string): Promise<boolean> {
    const playbackApi = (Spicetify as any)?.Platform?.PlaybackAPI;
    const player = (Spicetify as any)?.Player;

    try {
        if (playbackApi?.playUri) {
            await playbackApi.playUri(trackUri);
            return true;
        }
        if (playbackApi?.playTrack) {
            await playbackApi.playTrack(trackUri);
            return true;
        }
        if (playbackApi?.play) {
            await playbackApi.play(trackUri);
            return true;
        }
        if (player?.playUri) {
            await player.playUri(trackUri);
            return true;
        }
        if (player?.origin?.playUri) {
            await player.origin.playUri(trackUri);
            return true;
        }
    } catch (e) {
    }

    const cosmos = (Spicetify as any)?.CosmosAsync;
    const cosmosAttempts: Array<{ url: string; body: any }> = [
        {
            url: 'sp://player/v2/main/command/play',
            body: { uri: trackUri }
        },
        {
            url: 'sp://player/v2/main/command/play',
            body: {
                context: { uri: trackUri },
                playback: { initiatingCommand: 'play' }
            }
        }
    ];

    if (cosmos?.put) {
        for (const attempt of cosmosAttempts) {
            try {
                await cosmos.put(attempt.url, attempt.body);
                return true;
            } catch (e) {
            }
        }
    }

    try {
        const trackId = getTrackIdFromUri(trackUri);
        if (trackId && Spicetify.Platform?.History?.push) {
            Spicetify.Platform.History.push(`/track/${trackId}`);
            return true;
        }
    } catch (e) {
    }

    return false;
}

async function openCachedLyricsViewer(trackUri: string, targetLang: string, sourceLang: string): Promise<void> {
    const trackCache = getTrackCache(trackUri, targetLang);
    if (!trackCache) {
        notify('Could not load cached translation for this track', true);
        return;
    }
    const translatedLines = trackCache.lines || [];
    const metrics = trackCache.metrics;
    const providerLabel = formatApiProviderLabel(trackCache.api);
    const modelLabel = metrics?.model;

    const renderInfoCell = (label: string, value: string, title?: string): string =>
        `<div class="slt-lyrics-info-cell"${title ? ` title="${escapeHtml(title)}"` : ''}>
            <span class="slt-lyrics-info-label">${escapeHtml(label)}</span>
            <span class="slt-lyrics-info-value">${escapeHtml(value)}</span>
        </div>`;

    const renderRows = (sourceLines: string[]): string => {
        const maxLines = Math.max(sourceLines.length, translatedLines.length);
        return Array.from({ length: maxLines }).map((_, idx) => {
            const sourceText = escapeHtml(sourceLines[idx] ?? '');
            const translatedText = escapeHtml(translatedLines[idx] ?? '');
            return `
                <div class="slt-lyrics-row">
                    <div class="slt-lyrics-col">${sourceText || '&nbsp;'}</div>
                    <div class="slt-lyrics-col slt-lyrics-col-editable" contenteditable="plaintext-only" spellcheck="false" data-line-index="${idx}" role="textbox" aria-label="Translated line ${idx + 1}">${translatedText}</div>
                </div>
            `;
        }).join('');
    };

    const content = document.createElement('div');
    content.className = 'slt-lyrics-viewer';
    const copyLabel = 'Copy Lyrics';
    const backToCacheLabel = '< Back to Cache';
    content.innerHTML = `
        <style>
            .slt-lyrics-viewer {
                width: min(760px, 90vw);
                max-width: 100%;
                max-height: 72vh;
                display: flex;
                flex-direction: column;
                gap: 12px;
                padding: 2px 2px 4px;
                box-sizing: border-box;
                overflow-x: hidden;
                overflow-y: hidden;
            }
            .slt-lyrics-header {
                font-size: 13px;
                color: var(--spice-subtext);
                overflow-wrap: anywhere;
            }
            .slt-lyrics-info {
                display: grid;
                grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
                gap: 8px;
                padding: 12px 14px;
                background: rgba(255, 255, 255, 0.045);
                border-radius: var(--slt-radius-sm);
                border: 1px solid var(--slt-hairline-strong);
            }
            .slt-lyrics-info-cell {
                display: flex;
                flex-direction: column;
                gap: 2px;
                min-width: 0;
            }
            .slt-lyrics-info-label {
                font-size: 10px;
                font-weight: 700;
                text-transform: uppercase;
                letter-spacing: 0.04em;
                color: var(--spice-subtext);
                line-height: 1.3;
            }
            .slt-lyrics-info-value {
                font-size: 13px;
                font-weight: 600;
                color: var(--spice-text);
                line-height: 1.3;
                overflow-wrap: anywhere;
            }
            .slt-lyrics-toolbar {
                display: flex;
                justify-content: flex-end;
                gap: 8px;
                flex-wrap: wrap;
            }
            .slt-lyrics-copy {
                min-height: 36px;
                padding: 8px 14px;
                border-radius: 500px;
                border: none;
                background: var(--spice-button);
                color: var(--spice-text);
                font-size: 13px;
                font-weight: 700;
                cursor: pointer;
                transition: opacity 0.2s, background 0.2s;
                white-space: nowrap;
            }
            .slt-lyrics-copy:hover {
                opacity: 0.85;
            }
            .slt-lyrics-copy.slt-copied {
                background: #1db954;
            }
            .slt-lyrics-back {
                min-height: 36px;
                padding: 8px 14px;
                border-radius: 500px;
                border: none;
                background: var(--slt-surface); border: 1px solid var(--slt-hairline-strong); box-shadow: var(--slt-gloss);
                color: var(--spice-text);
                font-size: 13px;
                font-weight: 700;
                cursor: pointer;
                white-space: nowrap;
            }
            .slt-lyrics-back:hover {
                opacity: 0.85;
            }
            .slt-lyrics-grid {
                display: flex;
                flex-direction: column;
                gap: 1px;
                background: rgba(255, 255, 255, 0.04);
                border-radius: var(--slt-radius-sm);
                overflow-y: auto;
                overflow-x: hidden;
                max-height: min(54vh, 560px);
                border: 1px solid var(--slt-hairline-strong);
            }
            #slt-lyrics-rows {
                display: flex;
                flex-direction: column;
                gap: 1px;
            }
            .slt-lyrics-row {
                display: grid;
                grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
                gap: 1px;
            }
            .slt-lyrics-col {
                padding: 10px 12px;
                background: rgba(255, 255, 255, 0.045);
                color: var(--spice-text);
                font-size: 13px;
                line-height: 1.4;
                white-space: pre-wrap;
                word-break: break-word;
                overflow-wrap: anywhere;
                min-width: 0;
            }
            .slt-lyrics-head {
                font-size: 11px;
                text-transform: uppercase;
                color: var(--spice-subtext);
                font-weight: 700;
            }
            .slt-lyrics-col-editable {
                min-height: 19px;
                padding: 2px 6px;
                margin: -2px -6px;
                border-radius: 4px;
                border: 1px solid transparent;
                cursor: text;
                transition: background 0.15s, border-color 0.15s;
            }
            .slt-lyrics-col-editable:hover {
                background: rgba(255, 255, 255, 0.05);
                border-color: var(--slt-hairline-strong);
            }
            .slt-lyrics-col-editable:focus {
                outline: none;
                background: rgba(255, 255, 255, 0.08);
                border-color: #1db954;
            }
            .slt-lyrics-col-editable.slt-line-dirty {
                border-color: rgba(29, 185, 84, 0.55);
            }
            .slt-lyrics-save[disabled] {
                opacity: 0.4;
                cursor: default;
            }
            .slt-lyrics-edit-hint {
                font-size: 11px;
                color: var(--spice-subtext);
                align-self: center;
                margin-right: auto;
            }
            @media (max-width: 620px) {
                .slt-lyrics-viewer {
                    width: min(100%, 90vw);
                    padding: 16px;
                }
                .slt-lyrics-toolbar {
                    justify-content: flex-start;
                }
                .slt-lyrics-row {
                    grid-template-columns: 1fr;
                }
            }
        </style>
        <div class="slt-lyrics-toolbar">
            <span class="slt-lyrics-edit-hint">Click a translated line to edit it</span>
            <button id="slt-lyrics-save" class="slt-lyrics-copy slt-lyrics-save" type="button" disabled>Save Edits</button>
            <button id="slt-lyrics-translate-yourself" class="slt-lyrics-copy" type="button">Translate Yourself</button>
            <button id="slt-lyrics-copy-all" class="slt-lyrics-copy" type="button">Copy Lyrics</button>
            <button id="slt-lyrics-back-to-cache" class="slt-lyrics-back" type="button">&lt; Back to Cache</button>
        </div>
        <div class="slt-lyrics-info">
            ${renderInfoCell('Provider', providerLabel)}
            ${renderInfoCell('Model', modelLabel || '—', modelLabel ? `Model: ${modelLabel}` : undefined)}
            ${renderInfoCell('Direction', `${(sourceLang || trackCache.lang || 'auto').toUpperCase()} → ${targetLang.toUpperCase()}`)}
            ${renderInfoCell('Lines', String(translatedLines.length))}
            ${renderInfoCell('Duration', formatDurationMs(metrics?.durationMs), metrics?.apiCalls ? `${metrics.apiCalls} API call${metrics.apiCalls === 1 ? '' : 's'}` : undefined)}
            ${renderInfoCell('Tokens (in/out)', metrics?.totalTokens ? `${formatTokenCount(metrics.inputTokens)} / ${formatTokenCount(metrics.outputTokens)}` : '—', metrics?.totalTokens ? `Total ${formatTokenCount(metrics.totalTokens)} tokens` : undefined)}
            ${renderInfoCell('Cached', formatDate(trackCache.timestamp))}
        </div>
        <div class="slt-lyrics-header">Track ID: ${escapeHtml(getTrackIdFromUri(trackUri))}</div>
        <div class="slt-lyrics-grid">
            <div class="slt-lyrics-row">
                <div class="slt-lyrics-col slt-lyrics-head" id="slt-lyrics-source-heading">${escapeHtml(sourceLang.toUpperCase())} (Source)</div>
                <div class="slt-lyrics-col slt-lyrics-head">${escapeHtml(targetLang.toUpperCase())} (Translated)</div>
            </div>
            <div id="slt-lyrics-rows">
                ${renderRows([]) || '<div class="slt-lyrics-row"><div class="slt-lyrics-col">No cached lines</div><div class="slt-lyrics-col">No cached lines</div></div>'}
            </div>
        </div>
    `;

    const copyAllButton = content.querySelector('#slt-lyrics-copy-all') as HTMLButtonElement | null;
    const backToCacheButton = content.querySelector('#slt-lyrics-back-to-cache') as HTMLButtonElement | null;
    if (copyAllButton) copyAllButton.textContent = copyLabel;
    if (backToCacheButton) backToCacheButton.textContent = backToCacheLabel;

    if (Spicetify.PopupModal) {
        displayModal({
            title: 'Cached lyrics',
            content,
            size: 'xl'
        });
    }

    const translateYourselfBtn = content.querySelector('#slt-lyrics-translate-yourself') as HTMLButtonElement | null;
    translateYourselfBtn?.addEventListener('click', () => {
        hideModal();
        setTimeout(() => { void openUserTranslationEditor({ trackUri, targetLang }); }, 120);
    });

    const backToCacheBtn = content.querySelector('#slt-lyrics-back-to-cache') as HTMLButtonElement;
    backToCacheBtn?.addEventListener('click', () => {
        hideModal();
        setTimeout(() => openCacheViewer(), 120);
    });

    const copyBtn = content.querySelector('#slt-lyrics-copy-all') as HTMLButtonElement;
    copyBtn?.addEventListener('click', async () => {
        const rows = content.querySelectorAll('#slt-lyrics-rows .slt-lyrics-row');
        const lines: string[] = [];
        const trackTitle = trackCache.trackName || getTrackIdFromUri(trackUri);
        const trackArtist = trackCache.artistName || '';
        lines.push(`${trackTitle}${trackArtist ? ' - ' + trackArtist : ''}`);
        lines.push(`${sourceLang.toUpperCase()} -> ${targetLang.toUpperCase()}`);
        lines.push('-'.repeat(40));
        rows.forEach(row => {
            const cols = row.querySelectorAll('.slt-lyrics-col');
            if (cols.length >= 2) {
                const src = (cols[0].textContent || '').trim();
                const tgt = (cols[1].textContent || '').trim();
                if (src || tgt) {
                    lines.push(src || '');
                    if (tgt && tgt !== src) lines.push(`  -> ${tgt}`);
                    lines.push('');
                }
            }
        });
        lines.push('-'.repeat(40));
        lines.push('Exported from Spicy Lyric Translator');
        const text = lines.join('\n');
        try {
            await navigator.clipboard.writeText(text);
            copyBtn.textContent = 'Copied!';
            copyBtn.classList.add('slt-copied');
            setTimeout(() => {
                copyBtn.textContent = copyLabel;
                copyBtn.classList.remove('slt-copied');
            }, 2000);
        } catch (e) {
            copyBtn.textContent = 'Failed';
            setTimeout(() => { copyBtn.textContent = copyLabel; }, 2000);
        }
    });

    const saveBtn = content.querySelector('#slt-lyrics-save') as HTMLButtonElement | null;
    let hasUnsavedEdits = false;

    const bindEditableCells = (): void => {
        content.querySelectorAll('.slt-lyrics-col-editable').forEach(node => {
            const cell = node as HTMLElement;
            if (cell.dataset.bound === 'true') return;
            cell.dataset.bound = 'true';

            cell.addEventListener('input', () => {
                cell.classList.add('slt-line-dirty');
                hasUnsavedEdits = true;
                if (saveBtn) {
                    saveBtn.disabled = false;
                    saveBtn.textContent = 'Save Edits';
                    saveBtn.classList.remove('slt-copied');
                }
            });

            cell.addEventListener('keydown', event => {
                const keyEvent = event as KeyboardEvent;
                if (keyEvent.key === 'Enter' && !keyEvent.shiftKey) {
                    keyEvent.preventDefault();
                    cell.blur();
                }
            });
        });
    };

    const renderInto = (sourceLines: string[], emptyMessage: string): void => {
        if (hasUnsavedEdits) return;
        const rowsContainer = content.querySelector('#slt-lyrics-rows') as HTMLElement;
        if (!rowsContainer) return;
        rowsContainer.innerHTML = renderRows(sourceLines) || emptyMessage;
        bindEditableCells();
    };

    bindEditableCells();

    saveBtn?.addEventListener('click', () => {
        const cells = Array.from(content.querySelectorAll('.slt-lyrics-col-editable')) as HTMLElement[];
        const editedLines = cells
            .sort((a, b) => Number(a.dataset.lineIndex || 0) - Number(b.dataset.lineIndex || 0))
            .map(cell => (cell.textContent || '').replace(/\s+/g, ' ').trim());

        while (editedLines.length > 0 && !editedLines[editedLines.length - 1]) editedLines.pop();

        if (editedLines.length === 0) {
            saveBtn.textContent = 'Nothing to save';
            setTimeout(() => { saveBtn.textContent = 'Save Edits'; }, 2000);
            return;
        }

        const saved = updateTrackCacheLines(trackUri, targetLang, editedLines);
        if (!saved) {
            saveBtn.textContent = 'Save failed';
            setTimeout(() => { saveBtn.textContent = 'Save Edits'; }, 2500);
            return;
        }

        translatedLines.length = 0;
        translatedLines.push(...editedLines);

        hasUnsavedEdits = false;
        saveBtn.disabled = true;
        saveBtn.textContent = 'Saved!';
        saveBtn.classList.add('slt-copied');
        content.querySelectorAll('.slt-line-dirty').forEach(el => el.classList.remove('slt-line-dirty'));
        setTimeout(() => {
            saveBtn.textContent = 'Save Edits';
            saveBtn.classList.remove('slt-copied');
        }, 2000);

        if (getCurrentTrackUri() === trackUri) {
            forceRetranslate();
        }
    });

    const cachedSourceLines = trackCache.sourceLines || [];

    if (cachedSourceLines.length > 0) {
        renderInto(cachedSourceLines, '<div class="slt-lyrics-row"><div class="slt-lyrics-col">No source lyrics found</div><div class="slt-lyrics-col">No cached lines</div></div>');
    }

    try {
        const sourceLyrics = await fetchLyricsForTrackUri(trackUri);
        const sourceLines = sourceLyrics?.lines?.length ? sourceLyrics.lines : cachedSourceLines;
        if (sourceLines.length > 0) {
            renderInto(sourceLines, '<div class="slt-lyrics-row"><div class="slt-lyrics-col">No source lyrics found</div><div class="slt-lyrics-col">No cached lines</div></div>');
        }

        if (sourceLyrics?.language) {
            const sourceHeading = content.querySelector('#slt-lyrics-source-heading') as HTMLElement;
            if (sourceHeading) {
                sourceHeading.textContent = `${sourceLyrics.language.toUpperCase()} (Source)`;
            }
        }
    } catch (e) {
        if (cachedSourceLines.length === 0) {
            renderInto([], renderRows([]));
        }
    }
}

function createCacheViewerUI(): HTMLElement {
    const stats = getTrackCacheStats();
    const cachedTracks = getAllCachedTracks();

    const container = document.createElement('div');
    container.className = 'slt-cache-viewer';
    container.innerHTML = `
        <style>
            .slt-cache-viewer {
                padding: 2px 2px 4px;
                display: flex;
                flex-direction: column;
                gap: 12px;
                width: 100%;
                max-width: 100%;
                max-height: 72vh;
                box-sizing: border-box;
                overflow: hidden;
            }
            .slt-cache-stats {
                display: grid;
                grid-template-columns: repeat(2, 1fr);
                gap: 12px;
                padding: 14px;
                background: rgba(255, 255, 255, 0.045);
                border-radius: var(--slt-radius-sm);
                border: 1px solid var(--slt-hairline-strong);
            }
            .slt-stat {
                display: flex;
                flex-direction: column;
                gap: 2px;
            }
            .slt-stat-label {
                font-size: 11px;
                color: var(--spice-subtext);
                text-transform: uppercase;
                line-height: 1.35;
            }
            .slt-stat-value {
                font-size: 18px;
                font-weight: 700;
                color: var(--spice-text);
                line-height: 1.25;
            }
            .slt-cache-list {
                display: flex;
                flex-direction: column;
                gap: 8px;
                overflow-y: auto;
                min-height: 160px;
                max-height: min(42vh, 420px);
                padding-right: 8px;
            }
            .slt-cache-item {
                display: grid;
                grid-template-columns: minmax(0, 1fr) auto;
                align-items: center;
                padding: 12px 14px;
                background: rgba(255, 255, 255, 0.045);
                border-radius: var(--slt-radius-sm);
                border: 1px solid var(--slt-hairline-strong);
                gap: 12px;
                min-width: 0;
            }
            .slt-cache-item-info {
                display: flex;
                flex-direction: column;
                gap: 2px;
                flex: 1;
                min-width: 0;
            }
            .slt-cache-item-title {
                font-size: 14px;
                font-weight: 600;
                color: var(--spice-text);
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
                line-height: 1.35;
            }
            .slt-cache-item-artist {
                font-size: 13px;
                color: var(--spice-subtext);
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
                line-height: 1.35;
            }
            .slt-cache-item-meta {
                font-size: 12px;
                color: var(--spice-subtext);
                opacity: 0.78;
                line-height: 1.35;
                overflow-wrap: anywhere;
            }
            .slt-cache-item-provider {
                display: flex;
                gap: 6px;
                flex-wrap: wrap;
                align-items: center;
                margin-top: 4px;
            }
            .slt-provider-chip {
                display: inline-flex;
                align-items: center;
                font-size: 11px;
                font-weight: 600;
                color: var(--spice-text);
                background: rgba(30, 215, 96, 0.14);
                border: 1px solid rgba(30, 215, 96, 0.28);
                border-radius: 999px;
                padding: 2px 8px;
                line-height: 1.4;
                white-space: nowrap;
            }
            .slt-metric-pill {
                display: inline-flex;
                align-items: center;
                gap: 4px;
                font-size: 11px;
                color: var(--spice-subtext);
                background: rgba(255, 255, 255, 0.05);
                border: 1px solid rgba(255, 255, 255, 0.08);
                border-radius: 999px;
                padding: 2px 8px;
                line-height: 1.4;
                white-space: nowrap;
            }
            .slt-cache-delete {
                min-height: 36px;
                padding: 8px 14px;
                border-radius: 999px;
                border: none;
                background: rgba(255, 90, 90, 0.14); border: 1px solid rgba(255, 90, 90, 0.32);
                color: #ff8a8a;
                font-size: 13px;
                font-weight: 700;
                cursor: pointer;
                transition: opacity 0.2s, background 0.2s;
                flex-shrink: 0;
                white-space: nowrap;
            }
            .slt-cache-delete:hover {
                background: rgba(255, 90, 90, 0.26);
            }
            .slt-cache-item-actions {
                display: flex;
                align-items: center;
                gap: 8px;
                flex-shrink: 0;
            }
            .slt-cache-action {
                min-height: 36px;
                padding: 8px 14px;
                border-radius: 999px;
                border: none;
                font-size: 13px;
                font-weight: 700;
                cursor: pointer;
                transition: opacity 0.2s, background 0.2s;
                color: var(--spice-text);
                background: var(--slt-surface); border: 1px solid var(--slt-hairline-strong); box-shadow: var(--slt-gloss);
                white-space: nowrap;
            }
            .slt-cache-action:hover {
                opacity: 0.85;
            }
            .slt-cache-delete-all {
                min-height: 40px;
                padding: 9px 18px;
                border-radius: 500px;
                border: none;
                background: rgba(255, 90, 90, 0.14); border: 1px solid rgba(255, 90, 90, 0.32);
                color: #ff8a8a;
                font-size: 13px;
                font-weight: 700;
                cursor: pointer;
                transition: background 0.2s;
                white-space: normal;
                text-align: center;
            }
            .slt-cache-delete-all:hover {
                background: rgba(255, 90, 90, 0.26);
            }
            .slt-empty-cache {
                text-align: center;
                padding: 24px;
                color: var(--spice-subtext);
                font-size: 14px;
                background: rgba(255, 255, 255, 0.045);
                border-radius: var(--slt-radius-sm);
            }
            .slt-cache-actions {
                display: flex;
                justify-content: center;
                padding-top: 8px;
            }
            .slt-cache-toolbar {
                display: flex;
                justify-content: flex-end;
            }
            .slt-cache-back {
                min-height: 36px;
                padding: 8px 14px;
                border-radius: 500px;
                border: none;
                background: var(--slt-surface); border: 1px solid var(--slt-hairline-strong); box-shadow: var(--slt-gloss);
                color: var(--spice-text);
                font-size: 13px;
                font-weight: 700;
                cursor: pointer;
                white-space: nowrap;
            }
            .slt-cache-back:hover {
                opacity: 0.85;
            }
            @media (max-width: 620px) {
                .slt-cache-viewer {
                    width: min(100%, 90vw);
                    padding: 16px;
                }
                .slt-cache-stats {
                    grid-template-columns: 1fr;
                }
                .slt-cache-item {
                    grid-template-columns: 1fr;
                    align-items: stretch;
                }
                .slt-cache-item-actions {
                    justify-content: flex-start;
                    flex-wrap: wrap;
                }
            }
        </style>
        <div class="slt-cache-toolbar">
            <button id="slt-cache-back-to-settings" class="slt-cache-back" type="button">&lt; Back to Settings</button>
        </div>

        <div class="slt-cache-stats">
            <div class="slt-stat">
                <span class="slt-stat-label">Cached Tracks</span>
                <span class="slt-stat-value" id="slt-stat-tracks">${stats.trackCount}</span>
            </div>
            <div class="slt-stat">
                <span class="slt-stat-label">Total Lines</span>
                <span class="slt-stat-value" id="slt-stat-lines">${stats.totalLines}</span>
            </div>
            <div class="slt-stat">
                <span class="slt-stat-label">Cache Size</span>
                <span class="slt-stat-value" id="slt-stat-size">${formatBytes(stats.sizeBytes)}</span>
            </div>
            <div class="slt-stat">
                <span class="slt-stat-label">Oldest Entry</span>
                <span class="slt-stat-value">${stats.oldestTimestamp ? formatDate(stats.oldestTimestamp) : 'N/A'}</span>
            </div>
        </div>

        <div class="slt-cache-list" id="slt-cache-list">
            ${cachedTracks.length === 0 ?
                '<div class="slt-empty-cache">No cached translations</div>' :
                cachedTracks
                    .sort((a, b) => b.timestamp - a.timestamp)
                    .map((track, index) => {
                        const trackId = getTrackIdFromUri(track.trackUri);
                        const displayTitle = track.trackName || `Track ID: ${trackId}`;
                        const displayArtist = track.artistName || '';
                        const providerLabel = formatApiProviderLabel(track.api);
                        const modelLabel = track.metrics?.model;
                        const providerBadge = modelLabel
                            ? `${providerLabel} · ${modelLabel}`
                            : providerLabel;
                        const metricsPills: string[] = [];
                        if (track.metrics?.durationMs) {
                            metricsPills.push(`<span class="slt-metric-pill" title="Translation duration">⏱ ${formatDurationMs(track.metrics.durationMs)}</span>`);
                        }
                        if (track.metrics?.totalTokens) {
                            metricsPills.push(`<span class="slt-metric-pill" title="Total tokens (input + output)">⌁ ${formatTokenCount(track.metrics.totalTokens)} tok</span>`);
                        }
                        if (track.metrics?.apiCalls && track.metrics.apiCalls > 1) {
                            metricsPills.push(`<span class="slt-metric-pill" title="API calls">↻ ${track.metrics.apiCalls}</span>`);
                        }
                        return `
                        <div class="slt-cache-item" data-uri="${escapeHtml(track.trackUri)}" data-lang="${escapeHtml(track.targetLang)}">
                            <div class="slt-cache-item-info">
                                <span class="slt-cache-item-title">${escapeHtml(displayTitle)}</span>
                                ${displayArtist ? `<span class="slt-cache-item-artist">${escapeHtml(displayArtist)}</span>` : ''}
                                <span class="slt-cache-item-meta">${escapeHtml(track.sourceLang)} → ${escapeHtml(track.targetLang)} · ${track.lineCount} lines · ${formatDate(track.timestamp)}</span>
                                <span class="slt-cache-item-provider"><span class="slt-provider-chip">${escapeHtml(providerBadge)}</span>${metricsPills.join('')}</span>
                            </div>
                            <div class="slt-cache-item-actions">
                                <button class="slt-cache-action slt-cache-play" data-index="${index}">Play</button>
                                <button class="slt-cache-action slt-cache-view-lyrics" data-index="${index}" data-source-lang="${escapeHtml(track.sourceLang)}">View Lyrics</button>
                                <button class="slt-cache-delete" data-index="${index}">Delete</button>
                            </div>
                        </div>
                    `}).join('')
            }
        </div>

        ${cachedTracks.length > 0 ? `
        <div class="slt-cache-actions">
            <button class="slt-cache-delete-all" id="slt-delete-all-cache">Delete All Cached Translations</button>
        </div>
        ` : ''}
    `;

    setTimeout(() => {
        const backToSettingsBtn = container.querySelector('#slt-cache-back-to-settings') as HTMLButtonElement;
        backToSettingsBtn?.addEventListener('click', () => {
            hideModal();
            setTimeout(() => openSettingsModal(), 120);
        });

        container.querySelectorAll('.slt-cache-play').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                const button = e.currentTarget as HTMLButtonElement;
                const item = button.closest('.slt-cache-item') as HTMLElement;
                const uri = item?.dataset.uri;
                if (!uri) return;

                button.disabled = true;
                const previousText = button.textContent;
                button.textContent = 'Opening...';

                try {
                    const played = await playCachedTrack(uri);
                    notify(played ? 'Opening cached track' : 'Unable to play track directly', !played);
                } finally {
                    button.disabled = false;
                    button.textContent = previousText || 'Play';
                }
            });
        });

        container.querySelectorAll('.slt-cache-view-lyrics').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                const button = e.currentTarget as HTMLButtonElement;
                const item = button.closest('.slt-cache-item') as HTMLElement;
                const uri = item?.dataset.uri;
                const lang = item?.dataset.lang;
                const sourceLang = button.dataset.sourceLang || 'auto';
                if (!uri || !lang) return;

                button.disabled = true;
                const previousText = button.textContent;
                button.textContent = 'Loading...';

                try {
                    hideModal();
                    await new Promise(resolve => setTimeout(resolve, 120));
                    await openCachedLyricsViewer(uri, lang, sourceLang);
                } catch (error) {
                    notify('Failed to open cached lyrics viewer', true);
                } finally {
                    button.disabled = false;
                    button.textContent = previousText || 'View Lyrics';
                }
            });
        });

        container.querySelectorAll('.slt-cache-delete').forEach(btn => {
            btn.addEventListener('click', (e) => {
                const item = (e.target as HTMLElement).closest('.slt-cache-item') as HTMLElement;
                if (item) {
                    const uri = item.dataset.uri;
                    const lang = item.dataset.lang;
                    if (uri) {
                        deleteTrackCache(uri, lang);
                        item.remove();

                        const newStats = getTrackCacheStats();
                        const tracksEl = container.querySelector('#slt-stat-tracks');
                        const linesEl = container.querySelector('#slt-stat-lines');
                        const sizeEl = container.querySelector('#slt-stat-size');
                        if (tracksEl) tracksEl.textContent = String(newStats.trackCount);
                        if (linesEl) linesEl.textContent = String(newStats.totalLines);
                        if (sizeEl) sizeEl.textContent = formatBytes(newStats.sizeBytes);

                        const list = container.querySelector('#slt-cache-list');
                        if (list && list.querySelectorAll('.slt-cache-item').length === 0) {
                            list.innerHTML = '<div class="slt-empty-cache">No cached translations</div>';
                            const actionsDiv = container.querySelector('.slt-cache-actions');
                            if (actionsDiv) actionsDiv.remove();
                        }
                    }
                }
            });
        });

        const deleteAllBtn = container.querySelector('#slt-delete-all-cache');
        deleteAllBtn?.addEventListener('click', () => {
            clearAllCachedTranslations();

            const tracksEl = container.querySelector('#slt-stat-tracks');
            const linesEl = container.querySelector('#slt-stat-lines');
            const sizeEl = container.querySelector('#slt-stat-size');
            if (tracksEl) tracksEl.textContent = '0';
            if (linesEl) linesEl.textContent = '0';
            if (sizeEl) sizeEl.textContent = '0 B';

            const list = container.querySelector('#slt-cache-list');
            if (list) list.innerHTML = '<div class="slt-empty-cache">No cached translations</div>';

            const actionsDiv = container.querySelector('.slt-cache-actions');
            if (actionsDiv) actionsDiv.remove();
        });
    }, 0);

    return container;
}

export function openCacheViewer(): void {
    if (Spicetify.PopupModal) {
        displayModal({
            title: 'Translation cache',
            content: createCacheViewerUI(),
            isLarge: true
        });
    }
}async function createSpicyLyricsCacheViewerUI(): Promise<HTMLElement> {
    const container = document.createElement('div');
    container.className = 'slt-cache-viewer';

    container.innerHTML = `<div style="padding: 20px; text-align: center;">Loading cache...</div>`;

    try {
        let cacheItems: any[] = [];
        let totalSize = 0;

        if (typeof caches !== 'undefined') {
          for (const cacheName of SPICY_LYRICS_CACHE_NAMES) {
            if (typeof caches.has === 'function' && !(await caches.has(cacheName))) continue;
            const cache = await caches.open(cacheName);
            const keys = await cache.keys();

            const items = await Promise.all(keys.map(async (req) => {
                const url = new URL(req.url);
                const pathParts = url.pathname.split('/').filter(Boolean);
                const trackId = pathParts.length > 0 ? pathParts[pathParts.length - 1] : null;
                const isTrackId = !!trackId && trackId.length === 22;

                let type = 'Unknown';
                let lang = '';
                let linesCount = 0;
                let sizeBytes = 0;
                let source = '';
                let trackLengthMs: number | null = null;
                let cachedAt: number | null = null;
                let rawJson: string | null = null;
                let firstLineSample = '';

                try {
                    const res = await cache.match(req);
                    if (res) {
                        const dateHeader = res.headers.get('date');
                        if (dateHeader) {
                            const parsedDate = Date.parse(dateHeader);
                            if (!Number.isNaN(parsedDate)) cachedAt = parsedDate;
                        }

                        const buffer = await res.arrayBuffer();
                        sizeBytes = buffer.byteLength;
                        totalSize += sizeBytes;

                        const text = new TextDecoder().decode(buffer);
                        rawJson = text;
                        const parsed = JSON.parse(text);
                        let lyricsData = parsed;

                        if (parsed && !parsed.Type && parsed.Content !== undefined) {
                            lyricsData = parsed.Content;
                        }

                        if (lyricsData && typeof lyricsData === 'object') {
                            if (lyricsData.Type) type = lyricsData.Type;
                            if (lyricsData.Language) lang = lyricsData.Language;
                            if (lyricsData.Source) source = String(lyricsData.Source);
                            else if (lyricsData.Provider) source = String(lyricsData.Provider);
                            if (typeof lyricsData.Length === 'number') trackLengthMs = lyricsData.Length;
                            const lineCarrier = lyricsData.Lines || lyricsData.Content;
                            if (Array.isArray(lineCarrier)) {
                                linesCount = lineCarrier.length;
                                for (const line of lineCarrier) {
                                    const sample = extractLineSample(line);
                                    if (sample) { firstLineSample = sample; break; }
                                }
                            }
                        }
                    }
                } catch (e) {}

                return { req, cacheName, url, trackId, isTrackId, type, lang, linesCount, sizeBytes, source, trackLengthMs, cachedAt, rawJson, firstLineSample };
            }));
            cacheItems.push(...items);
          }
        }

        let currentTotalSize = totalSize;

        container.innerHTML = `
        <style>
            .slt-cache-viewer {
                display: flex;
                flex-direction: column;
                gap: 16px;
                padding: 24px;
                color: var(--spice-text);
                width: min(800px, 90vw);
                max-width: 100%;
                max-height: 72vh;
                box-sizing: border-box;
                overflow: hidden;
            }
            .slt-cache-stats {
                display: grid;
                grid-template-columns: repeat(2, 1fr);
                gap: 12px;
                padding: 14px;
                background: rgba(255, 255, 255, 0.045);
                border-radius: var(--slt-radius-sm);
                border: 1px solid var(--slt-hairline-strong);
            }
            .slt-stat {
                display: flex;
                flex-direction: column;
                gap: 2px;
            }
            .slt-stat-label {
                font-size: 11px;
                color: var(--spice-subtext);
                text-transform: uppercase;
                line-height: 1.35;
            }
            .slt-stat-value {
                font-size: 18px;
                font-weight: 700;
                color: var(--spice-text);
                line-height: 1.25;
            }
            .slt-cache-list {
                display: flex;
                flex-direction: column;
                gap: 8px;
                overflow-y: auto;
                min-height: 160px;
                max-height: min(42vh, 420px);
                padding-right: 8px;
            }
            .slt-cache-item {
                display: grid;
                grid-template-columns: minmax(0, 1fr) auto;
                align-items: center;
                padding: 12px 14px;
                background: rgba(255, 255, 255, 0.045);
                border-radius: var(--slt-radius-sm);
                border: 1px solid var(--slt-hairline-strong);
                gap: 12px;
                min-width: 0;
            }
            .slt-cache-item-info {
                display: flex;
                flex-direction: column;
                gap: 2px;
                flex: 1;
                min-width: 0;
            }
            .slt-cache-item-title {
                font-size: 14px;
                font-weight: 600;
                color: var(--spice-text);
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
                line-height: 1.35;
            }
            .slt-cache-item-meta {
                font-size: 12px;
                color: var(--spice-subtext);
                opacity: 0.78;
                line-height: 1.35;
                overflow-wrap: anywhere;
            }
            .slt-cache-item-provider {
                display: flex;
                gap: 6px;
                flex-wrap: wrap;
                align-items: center;
                margin-top: 4px;
            }
            .slt-provider-chip {
                display: inline-flex;
                align-items: center;
                font-size: 11px;
                font-weight: 600;
                color: var(--spice-text);
                background: rgba(30, 215, 96, 0.14);
                border: 1px solid rgba(30, 215, 96, 0.28);
                border-radius: 999px;
                padding: 2px 8px;
                line-height: 1.4;
                white-space: nowrap;
            }
            .slt-metric-pill {
                display: inline-flex;
                align-items: center;
                gap: 4px;
                font-size: 11px;
                color: var(--spice-subtext);
                background: rgba(255, 255, 255, 0.05);
                border: 1px solid rgba(255, 255, 255, 0.08);
                border-radius: 999px;
                padding: 2px 8px;
                line-height: 1.4;
                white-space: nowrap;
            }
            .slt-cache-delete {
                min-height: 36px;
                padding: 8px 14px;
                border-radius: 999px;
                border: none;
                background: rgba(255, 90, 90, 0.14); border: 1px solid rgba(255, 90, 90, 0.32);
                color: #ff8a8a;
                font-size: 13px;
                font-weight: 700;
                cursor: pointer;
                transition: opacity 0.2s, background 0.2s;
                flex-shrink: 0;
                white-space: nowrap;
            }
            .slt-cache-delete:hover {
                background: rgba(255, 90, 90, 0.26);
            }
            .slt-cache-item-actions {
                display: flex;
                align-items: center;
                gap: 8px;
                flex-shrink: 0;
            }
            .slt-cache-action {
                min-height: 36px;
                padding: 8px 14px;
                border-radius: 999px;
                border: none;
                font-size: 13px;
                font-weight: 700;
                cursor: pointer;
                transition: opacity 0.2s, background 0.2s;
                color: var(--spice-text);
                background: var(--slt-surface); border: 1px solid var(--slt-hairline-strong); box-shadow: var(--slt-gloss);
                white-space: nowrap;
            }
            .slt-cache-action:hover {
                opacity: 0.85;
            }
            .slt-cache-delete-all {
                min-height: 40px;
                padding: 9px 18px;
                border-radius: 500px;
                border: none;
                background: rgba(255, 90, 90, 0.14); border: 1px solid rgba(255, 90, 90, 0.32);
                color: #ff8a8a;
                font-size: 13px;
                font-weight: 700;
                cursor: pointer;
                transition: background 0.2s;
                white-space: normal;
                text-align: center;
            }
            .slt-cache-delete-all:hover {
                background: rgba(255, 90, 90, 0.26);
            }
            .slt-empty-cache {
                text-align: center;
                padding: 24px;
                color: var(--spice-subtext);
                font-size: 14px;
                background: rgba(255, 255, 255, 0.045);
                border-radius: var(--slt-radius-sm);
            }
            .slt-cache-actions {
                display: flex;
                justify-content: center;
                padding-top: 8px;
            }
            .slt-cache-toolbar {
                display: flex;
                justify-content: flex-end;
            }
            .slt-cache-back {
                min-height: 36px;
                padding: 8px 14px;
                border-radius: 500px;
                border: none;
                background: var(--slt-surface); border: 1px solid var(--slt-hairline-strong); box-shadow: var(--slt-gloss);
                color: var(--spice-text);
                font-size: 13px;
                font-weight: 700;
                cursor: pointer;
                white-space: nowrap;
            }
            .slt-cache-back:hover {
                opacity: 0.85;
            }
            @media (max-width: 620px) {
                .slt-cache-viewer {
                    width: min(100%, 90vw);
                    padding: 16px;
                }
                .slt-cache-stats {
                    grid-template-columns: 1fr;
                }
                .slt-cache-item {
                    grid-template-columns: 1fr;
                    align-items: stretch;
                }
                .slt-cache-item-actions {
                    justify-content: flex-start;
                    flex-wrap: wrap;
                }
            }
        </style>
        <div class="slt-cache-toolbar">
            <button id="slt-sl-cache-back-to-settings" class="slt-cache-back" type="button">&lt; Back to Settings</button>
        </div>

        <div class="slt-cache-stats">
            <div class="slt-stat">
                <span class="slt-stat-label">Cached Requests</span>
                <span class="slt-stat-value" id="slt-sl-stat-tracks">${cacheItems.length}</span>
            </div>
            <div class="slt-stat">
                <span class="slt-stat-label">Cache Size</span>
                <span class="slt-stat-value" id="slt-sl-stat-size">${formatBytes(totalSize)}</span>
            </div>
        </div>

        <div class="slt-cache-list" id="slt-sl-cache-list">
            ${cacheItems.length === 0 ?
                '<div class="slt-empty-cache">No cached Spicy Lyrics data</div>' :
                cacheItems.map((item, index) => {
                    const displayTitle = item.isTrackId ? 'Track ID: ' + item.trackId : item.url.pathname;

                    const detailParts: string[] = [item.url.hostname];
                    if (item.linesCount > 0) detailParts.push(`${item.linesCount} lines`);
                    if (item.trackLengthMs) {
                        const len = formatTrackLength(item.trackLengthMs);
                        if (len) detailParts.push(len);
                    }
                    detailParts.push(formatBytes(item.sizeBytes));
                    if (item.cachedAt) detailParts.push(formatDate(item.cachedAt));
                    const metaText = detailParts.join(' · ');

                    const chips: string[] = [];
                    if (item.source) chips.push(`<span class="slt-provider-chip">${escapeHtml(item.source)}</span>`);
                    if (item.type && item.type !== 'Unknown') chips.push(`<span class="slt-metric-pill" title="Lyric type">${escapeHtml(item.type)}</span>`);
                    if (item.lang) chips.push(`<span class="slt-metric-pill" title="Language">${escapeHtml(String(item.lang).toUpperCase())}</span>`);

                    return `
                    <div class="slt-cache-item" data-url="${escapeHtml(item.req.url)}" data-cache="${escapeHtml(item.cacheName)}" data-size="${item.sizeBytes}" data-track="${item.isTrackId ? item.trackId : ''}" data-index="${index}">
                        <div class="slt-cache-item-info">
                            <span class="slt-cache-item-title">${escapeHtml(displayTitle)}</span>
                            <span class="slt-cache-item-meta">${escapeHtml(metaText)}</span>
                            ${chips.length ? `<span class="slt-cache-item-provider">${chips.join('')}</span>` : ''}
                        </div>
                        <div class="slt-cache-item-actions">
                            ${item.isTrackId ? `<button class="slt-cache-action slt-cache-play">Play</button>` : ''}
                            <button class="slt-cache-action slt-cache-view" data-index="${index}">View</button>
                            <button class="slt-cache-delete" data-index="${index}">Delete</button>
                        </div>
                    </div>
                `}).join('')
            }
        </div>

        ${cacheItems.length > 0 ? `
        <div class="slt-cache-actions">
            <button class="slt-cache-delete-all" id="slt-sl-delete-all-cache">Delete All Spicy Lyrics Cache</button>
        </div>
        ` : ''}
    `;

    setTimeout(() => {
        const backToSettingsBtn = container.querySelector('#slt-sl-cache-back-to-settings') as HTMLButtonElement;
        backToSettingsBtn?.addEventListener('click', () => {
            hideModal();
            setTimeout(() => openSettingsModal(), 120);
        });

        container.querySelectorAll('.slt-cache-play').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                const button = e.currentTarget as HTMLButtonElement;
                const item = button.closest('.slt-cache-item') as HTMLElement;
                const trackId = item?.dataset.track;
                if (!trackId) return;

                button.disabled = true;
                const previousText = button.textContent;
                button.textContent = 'Opening...';

                try {
                    const uri = `spotify:track:${trackId}`;
                    const played = await playCachedTrack(uri);
                    notify(played ? 'Opening cached track' : 'Unable to play track directly', !played);
                } finally {
                    button.disabled = false;
                    button.textContent = previousText || 'Play';
                }
            });
        });

        container.querySelectorAll('.slt-cache-view').forEach(btn => {
            btn.addEventListener('click', (e) => {
                const button = e.currentTarget as HTMLButtonElement;
                const itemEl = button.closest('.slt-cache-item') as HTMLElement;
                const idxAttr = itemEl?.dataset.index;
                const idx = idxAttr ? parseInt(idxAttr, 10) : -1;
                if (idx < 0 || idx >= cacheItems.length) return;
                hideModal();
                setTimeout(() => openSpicyLyricsEntryInspector(cacheItems[idx]), 120);
            });
        });

        container.querySelectorAll('.slt-cache-delete').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                const item = (e.target as HTMLElement).closest('.slt-cache-item') as HTMLElement;
                if (item) {
                    const url = item.dataset.url;
                    const cacheName = item.dataset.cache || SPICY_LYRICS_CACHE_NAMES[0];
                    if (url && typeof caches !== 'undefined') {
                        try {
                            const cache = await caches.open(cacheName);
                            await cache.delete(url);

                            const itemSize = parseInt(item.dataset.size || '0', 10);
                            currentTotalSize = Math.max(0, currentTotalSize - itemSize);

                            item.remove();

                            const tracksEl = container.querySelector('#slt-sl-stat-tracks');
                            if (tracksEl) {
                                const current = parseInt(tracksEl.textContent || '0', 10);
                                tracksEl.textContent = String(Math.max(0, current - 1));
                            }

                            const sizeEl = container.querySelector('#slt-sl-stat-size');
                            if (sizeEl) sizeEl.textContent = formatBytes(currentTotalSize);

                            const list = container.querySelector('#slt-sl-cache-list');
                            if (list && list.querySelectorAll('.slt-cache-item').length === 0) {
                                list.innerHTML = '<div class="slt-empty-cache">No cached Spicy Lyrics data</div>';
                                const actionsDiv = container.querySelector('.slt-cache-actions');
                                if (actionsDiv) actionsDiv.remove();
                            }
                        } catch (e) {
                            console.error('Failed to delete cache item', e);
                        }
                    }
                }
            });
        });

        const deleteAllBtn = container.querySelector('#slt-sl-delete-all-cache');
        deleteAllBtn?.addEventListener('click', async () => {
            await clearSpicyLyricsCachedLyrics();

            currentTotalSize = 0;
            const tracksEl = container.querySelector('#slt-sl-stat-tracks');
            if (tracksEl) tracksEl.textContent = '0';

            const sizeEl = container.querySelector('#slt-sl-stat-size');
            if (sizeEl) sizeEl.textContent = '0 B';

            const list = container.querySelector('#slt-sl-cache-list');
            if (list) list.innerHTML = '<div class="slt-empty-cache">No cached Spicy Lyrics data</div>';

            const actionsDiv = container.querySelector('.slt-cache-actions');
            if (actionsDiv) actionsDiv.remove();
        });
    }, 0);

    } catch (e) {
        container.innerHTML = `<div style="padding: 20px; text-align: center; color: #ff7373;">Failed to load cache</div>`;
    }

    return container;
};

interface SpicyLyricsCacheItem {
    req: Request;
    url: URL;
    trackId: string | null;
    isTrackId: boolean;
    type: string;
    lang: string;
    linesCount: number;
    sizeBytes: number;
    source: string;
    trackLengthMs: number | null;
    cachedAt: number | null;
    rawJson: string | null;
    firstLineSample: string;
}

function openSpicyLyricsEntryInspector(item: SpicyLyricsCacheItem): void {
    const content = document.createElement('div');
    content.className = 'slt-lyrics-viewer';

    let prettyJson = '';
    try {
        prettyJson = item.rawJson ? JSON.stringify(JSON.parse(item.rawJson), null, 2) : '';
    } catch {
        prettyJson = item.rawJson || '';
    }
    const JSON_VIEW_LIMIT = 2_000_000;
    let prettyJsonTruncated = false;
    let originalJsonLength = prettyJson.length;
    if (prettyJson.length > JSON_VIEW_LIMIT) {
        prettyJsonTruncated = true;
        prettyJson = prettyJson.slice(0, JSON_VIEW_LIMIT) + `\n… (truncated at ${formatBytes(JSON_VIEW_LIMIT)} of ${formatBytes(originalJsonLength)})`;
    }

    const renderInfoCell = (label: string, value: string, title?: string): string =>
        `<div class="slt-lyrics-info-cell"${title ? ` title="${escapeHtml(title)}"` : ''}>
            <span class="slt-lyrics-info-label">${escapeHtml(label)}</span>
            <span class="slt-lyrics-info-value">${escapeHtml(value)}</span>
        </div>`;

    const displayTitle = item.isTrackId && item.trackId ? `Track ID: ${item.trackId}` : item.url.pathname;
    const trackLen = item.trackLengthMs ? formatTrackLength(item.trackLengthMs) : '';

    content.innerHTML = `
        <style>
            .slt-lyrics-viewer {
                width: min(800px, 90vw);
                max-width: 100%;
                max-height: 78vh;
                display: flex;
                flex-direction: column;
                gap: 12px;
                padding: 2px 2px 4px;
                box-sizing: border-box;
                overflow-x: hidden;
                overflow-y: hidden;
            }
            .slt-lyrics-info {
                display: grid;
                grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
                gap: 8px;
                padding: 12px 14px;
                background: rgba(255, 255, 255, 0.045);
                border-radius: var(--slt-radius-sm);
                border: 1px solid var(--slt-hairline-strong);
            }
            .slt-lyrics-info-cell { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
            .slt-lyrics-info-label {
                font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em;
                color: var(--spice-subtext); line-height: 1.3;
            }
            .slt-lyrics-info-value { font-size: 13px; font-weight: 600; color: var(--spice-text); line-height: 1.3; overflow-wrap: anywhere; }
            .slt-lyrics-header { font-size: 13px; color: var(--spice-subtext); overflow-wrap: anywhere; }
            .slt-lyrics-toolbar { display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
            .slt-lyrics-back {
                min-height: 36px; padding: 8px 14px; border-radius: 500px; border: none;
                background: var(--slt-surface); border: 1px solid var(--slt-hairline-strong); box-shadow: var(--slt-gloss); color: var(--spice-text);
                font-size: 13px; font-weight: 700; cursor: pointer; white-space: nowrap;
            }
            .slt-lyrics-back:hover { opacity: 0.85; }
            .slt-lyrics-copy {
                min-height: 36px; padding: 8px 14px; border-radius: 500px; border: none;
                background: var(--spice-button); color: var(--spice-text);
                font-size: 13px; font-weight: 700; cursor: pointer; white-space: nowrap;
            }
            .slt-lyrics-copy.slt-copied { background: #1db954; }
            .slt-json-box {
                flex: 1;
                min-height: 200px;
                max-height: 48vh;
                overflow: auto;
                background: rgba(0, 0, 0, 0.35);
                border-radius: var(--slt-radius-sm);
                border: 1px solid var(--slt-hairline-strong);
                padding: 12px 14px;
                font-family: 'JetBrains Mono', 'Consolas', monospace;
                font-size: 12px;
                line-height: 1.5;
                color: var(--spice-text);
                white-space: pre;
                tab-size: 2;
            }
            .slt-lyrics-sample {
                font-size: 13px;
                color: var(--spice-text);
                background: rgba(255, 255, 255, 0.045);
                border: 1px solid var(--slt-hairline-strong);
                border-radius: var(--slt-radius-sm);
                padding: 10px 12px;
                line-height: 1.4;
            }
            .slt-lyrics-sample-label {
                font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em;
                color: var(--spice-subtext); display: block; margin-bottom: 4px;
            }
        </style>
        <div class="slt-lyrics-toolbar">
            <button id="slt-sl-entry-copy" class="slt-lyrics-copy" type="button">Copy JSON</button>
            <button id="slt-sl-entry-back" class="slt-lyrics-back" type="button">&lt; Back to Cache</button>
        </div>
        <div class="slt-lyrics-info">
            ${renderInfoCell('Source', item.source || 'Unknown')}
            ${renderInfoCell('Type', item.type !== 'Unknown' ? item.type : '—')}
            ${renderInfoCell('Language', item.lang ? item.lang.toUpperCase() : '—')}
            ${renderInfoCell('Lines', item.linesCount ? String(item.linesCount) : '—')}
            ${renderInfoCell('Track Length', trackLen || '—')}
            ${renderInfoCell('Size', formatBytes(item.sizeBytes))}
            ${renderInfoCell('Cached', item.cachedAt ? formatDate(item.cachedAt) : '—')}
        </div>
        <div class="slt-lyrics-header">${escapeHtml(displayTitle)} · ${escapeHtml(item.url.hostname)}</div>
        ${item.firstLineSample ? `<div class="slt-lyrics-sample"><span class="slt-lyrics-sample-label">First Line</span>${escapeHtml(item.firstLineSample)}</div>` : ''}
        ${prettyJsonTruncated ? `<div class="slt-lyrics-sample" style="color: #f0b86e;"><span class="slt-lyrics-sample-label">Notice</span>JSON preview truncated for performance. Use Copy JSON to copy the full ${formatBytes(originalJsonLength)} payload.</div>` : ''}
        <div class="slt-json-box" id="slt-sl-entry-json">${escapeHtml(prettyJson || '(empty response)')}</div>
    `;

    if (Spicetify.PopupModal) {
        displayModal({
            title: 'Spicy Lyrics entry',
            content,
            size: 'xl'
        });
    }

    const backBtn = content.querySelector('#slt-sl-entry-back') as HTMLButtonElement | null;
    backBtn?.addEventListener('click', () => {
        hideModal();
        setTimeout(() => openSpicyLyricsCacheViewer(), 120);
    });

    const copyBtn = content.querySelector('#slt-sl-entry-copy') as HTMLButtonElement | null;
    copyBtn?.addEventListener('click', async () => {
        let fullJson = '';
        try {
            fullJson = item.rawJson ? JSON.stringify(JSON.parse(item.rawJson), null, 2) : '';
        } catch {
            fullJson = item.rawJson || '';
        }
        try {
            await navigator.clipboard.writeText(fullJson || prettyJson || '');
            copyBtn.textContent = 'Copied!';
            copyBtn.classList.add('slt-copied');
            setTimeout(() => {
                copyBtn.textContent = 'Copy JSON';
                copyBtn.classList.remove('slt-copied');
            }, 2000);
        } catch {
            copyBtn.textContent = 'Failed';
            setTimeout(() => { copyBtn.textContent = 'Copy JSON'; }, 2000);
        }
    });
}

export async function openSpicyLyricsCacheViewer(): Promise<void> {
    if (Spicetify.PopupModal) {
        displayModal({
            title: 'Spicy Lyrics cache',
            content: (() => {
                const div = document.createElement('div');
                div.style.padding = '20px';
                div.style.textAlign = 'center';
                div.textContent = 'Loading cache...';
                return div;
            })(),
            isLarge: true
        });

        const ui = await createSpicyLyricsCacheViewerUI();

        displayModal({
            title: 'Spicy Lyrics cache',
            content: ui,
            isLarge: true
        });
    }
}

const SLT_MENU_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 8 6 6"/><path d="m4 14 6-6 2-3"/><path d="M2 5h12"/><path d="M7 2h1"/><path d="m22 22-5-10-5 10"/><path d="M14 18h6"/></svg>';

export function openSettingsModal(options: { reveal?: string; tab?: TabId; category?: string } = {}): void {
    if (isSettingsOpen()) {
        if (options.reveal) revealSetting(options.reveal);
        else if (options.tab) goToSettings(options.tab, options.category);
        return;
    }
    openDialog({
        title: 'Spicy Lyric Translator settings',
        bare: true,
        size: 'xl',
        className: 'slt-settings-dialog',
        content: createSettingsShell({ tab: options.tab, category: options.category }),
        onClose: () => destroySettingsShell(),
    });
    if (options.reveal) revealSetting(options.reveal);
}

registerSettingLinker({
    match: matchSettingInText,
    byId: settingById,
    reveal: (id) => openSettingsModal({ reveal: id }),
});

export async function registerSettings(): Promise<void> {
    while (typeof Spicetify === 'undefined' || !Spicetify.Platform) {
        await new Promise(resolve => setTimeout(resolve, 100));
    }

    watchForSettingsPage();
    watchProfileMenu();

    if (usesDomOnlyProfileMenu()) return;

    if (Spicetify.Platform?.History) {
        const registerMenuItem = () => {
            if ((Spicetify as any).Menu) {
                try {
                    new (Spicetify as any).Menu.Item(
                        'SLT Settings',
                        false,
                        () => openSettingsModal(),
                        SLT_MENU_ICON
                    ).register();
                    return true;
                } catch (e) {
                }
            }
            return false;
        };

        if (!registerMenuItem()) {
            setTimeout(registerMenuItem, 2000);
        }
    }

}

function usesDomOnlyProfileMenu(): boolean {
    const version = (Spicetify.Platform as { version?: unknown }).version;
    if (typeof version !== 'string' || !version) return true;
    const [major = 0, minor = 0, patch = 0] = version.split('.').map(part => Number.parseInt(part, 10) || 0);
    return major > 1 || (major === 1 && (minor > 3 || (minor === 3 && patch >= 5)));
}

const MENU_LABEL = 'SLT Settings';
const MENU_ROW_ID = 'slt-profile-menu-item';
const MENU_ROW_MARK = 'data-slt-menu-row';
const MENU_OPEN_WINDOW_MS = 1500;
const MENU_POLL_INTERVAL_MS = 16;
const MENU_STRIPPED_ATTRIBUTES = [
    'id', 'href', 'target', 'rel', 'download',
    'aria-labelledby', 'aria-describedby', 'aria-controls', 'aria-haspopup', 'aria-expanded',
    'aria-checked', 'aria-selected', 'aria-current', 'aria-disabled', 'aria-label', 'aria-keyshortcuts',
    'data-key', 'data-testid', 'data-hovered', 'data-focused', 'data-focus-visible', 'data-pressed',
    'data-selected', 'data-disabled', 'data-open', 'data-has-submenu', 'data-react-aria-pressable',
    'data-collection', 'data-rac',
];

let profileMenuWatch: { menu: HTMLElement; observer: MutationObserver } | null = null;
let profileMenuPollUntil = 0;
let profileMenuTimer: ReturnType<typeof setTimeout> | null = null;

function menuItemText(item: Element): string {
    return (item.textContent || '').replace(/\s+/g, ' ').trim();
}

function pickTemplateItem(items: HTMLElement[]): HTMLElement | null {
    const plain = items.filter(item =>
        item.getAttribute('role') === 'menuitem' &&
        !item.hasAttribute('aria-haspopup') &&
        item.getAttribute('aria-disabled') !== 'true' &&
        !item.querySelector('img, input, [role="menu"]') &&
        menuItemText(item).length > 0
    );
    const score = (item: HTMLElement) => {
        const label = findLabelElement(item, menuItemText(item));
        const svgs = Array.from(item.querySelectorAll<SVGElement>('svg')).filter(svg => !(svg.parentElement instanceof SVGElement));
        const leading = svgs.some(svg => isLeadingMenuIcon(svg, label));
        const trailing = svgs.some(svg => !isLeadingMenuIcon(svg, label));
        return (item.tagName === 'A' ? 0 : 2) + (leading ? 4 : 0) - (trailing ? 1 : 0);
    };
    return plain.sort((a, b) => score(b) - score(a))[0] ?? null;
}

function isLeadingMenuIcon(svg: SVGElement, label: Element | null): boolean {
    return !(svg.parentElement instanceof SVGElement) && !!label && !!(svg.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING);
}

function findEmptyLeadingSlot(item: HTMLElement, label: HTMLElement): HTMLElement | null {
    return Array.from(item.querySelectorAll<HTMLElement>('*')).find(element =>
        !(element instanceof SVGElement) && element.childNodes.length === 0 && !element.contains(label) &&
        !!(element.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING)
    ) ?? null;
}

function findLabelElement(root: HTMLElement, text: string): HTMLElement | null {
    const elements = [root, ...Array.from(root.querySelectorAll<HTMLElement>('*'))];
    return elements.reverse().find(element =>
        !(element instanceof SVGElement) && menuItemText(element) === text &&
        Array.from(element.childNodes).some(node => node.nodeType === Node.TEXT_NODE && !!node.textContent?.trim())
    ) ?? null;
}

function createMenuIcon(template: SVGElement | null): SVGElement {
    const graphic = new DOMParser().parseFromString(SLT_MENU_ICON, 'image/svg+xml').documentElement;
    const icon = document.importNode(graphic, true) as unknown as SVGElement;
    icon.setAttribute('aria-hidden', 'true');
    icon.setAttribute('focusable', 'false');
    if (template) {
        for (const attribute of ['class', 'data-encore-id', 'style']) {
            const value = template.getAttribute(attribute);
            if (value) icon.setAttribute(attribute, value);
        }
    } else {
        icon.setAttribute('style', 'flex:0 0 16px;width:16px;height:16px;margin-inline-end:12px;vertical-align:middle;');
    }
    return icon;
}

function closeProfileMenu(trigger: HTMLElement | null, menu: HTMLElement): void {
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
    setTimeout(() => {
        if (trigger?.getAttribute('aria-expanded') === 'true') trigger.click();
    }, 0);
}

function buildProfileMenuRow(templateItem: HTMLElement, templateRow: HTMLElement, menu: HTMLElement): HTMLElement | null {
    const templateText = menuItemText(templateItem);
    const row = templateRow.cloneNode(true) as HTMLElement;
    const item = templateRow === templateItem ? row : row.querySelector<HTMLElement>('[role="menuitem"]');
    if (!item) return null;

    const isLeadingIcon = isLeadingMenuIcon;
    const templateLabel = findLabelElement(templateItem, templateText);
    const leadingTemplateIcon = Array.from(templateItem.querySelectorAll<SVGElement>('svg')).find(svg => isLeadingIcon(svg, templateLabel)) ?? null;

    let label = findLabelElement(item, templateText);
    const leadingSlotIcon = Array.from(item.querySelectorAll<SVGElement>('svg')).find(svg => isLeadingIcon(svg, label)) ?? null;
    const icon = createMenuIcon(leadingTemplateIcon);
    leadingSlotIcon?.replaceWith(icon);
    row.querySelectorAll('svg, img').forEach(node => {
        if (node !== icon && !icon.contains(node)) node.remove();
    });
    for (const element of [row, ...Array.from(row.querySelectorAll('*'))]) {
        MENU_STRIPPED_ATTRIBUTES.forEach(attribute => element.removeAttribute(attribute));
    }
    if (!label || !row.contains(label)) {
        item.textContent = '';
        label = document.createElement('span');
        label.className = 'encore-text-body-small ellipsis-one-line';
        label.style.flex = '1';
        item.append(label);
    }
    label.textContent = MENU_LABEL;
    label.dir = 'auto';
    if (!row.contains(icon)) {
        const slot = findEmptyLeadingSlot(item, label);
        if (slot) {
            icon.setAttribute('style', 'width:16px;height:16px;display:block;');
            slot.append(icon);
        } else {
            label.before(icon);
        }
    }

    row.id = MENU_ROW_ID;
    row.setAttribute(MENU_ROW_MARK, 'true');
    item.setAttribute('role', 'menuitem');
    item.tabIndex = -1;
    if (item instanceof HTMLButtonElement) item.type = 'button';

    const setState = (attribute: string, on: boolean) => {
        if (on) item.setAttribute(attribute, 'true');
        else item.removeAttribute(attribute);
    };
    item.addEventListener('pointerenter', () => {
        setState('data-hovered', true);
        item.focus({ preventScroll: true });
    });
    item.addEventListener('pointerleave', () => setState('data-hovered', false));
    item.addEventListener('focus', () => setState('data-focused', true));
    item.addEventListener('blur', () => setState('data-focused', false));
    const activate = (event: Event) => {
        event.preventDefault();
        event.stopPropagation();
        closeProfileMenu(findProfileTrigger(), menu);
        openSettingsModal();
    };
    item.addEventListener('click', activate);
    item.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') activate(event);
    });
    return row;
}

function placeProfileMenuRow(row: HTMLElement, menu: HTMLElement, rows: HTMLElement[]): void {
    const hasLink = (candidate: HTMLElement, selector: string) => candidate.matches(selector) || !!candidate.querySelector(selector);
    const settingsRow = rows.find(candidate => hasLink(candidate, 'a[href$="/preferences"], a[href*="/preferences?"]'));
    if (settingsRow) {
        settingsRow.after(row);
        return;
    }
    const firstLinkRow = rows.find(candidate => hasLink(candidate, 'a[href]'));
    if (firstLinkRow) {
        firstLinkRow.before(row);
        return;
    }
    const lastRow = rows[rows.length - 1];
    if (lastRow && rows.length > 1) lastRow.before(row);
    else menu.append(row);
}

function ensureProfileMenuRow(menu: HTMLElement): void {
    const owned = document.getElementById(MENU_ROW_ID);
    const items = menuItemsOf(menu).filter(item => !item.closest(`#${MENU_ROW_ID}`));
    if (items.some(item => menuItemText(item) === MENU_LABEL)) {
        owned?.remove();
        return;
    }
    if (owned && menu.contains(owned)) return;
    owned?.remove();

    const templateItem = pickTemplateItem(items);
    if (!templateItem) return;
    const row = buildProfileMenuRow(templateItem, menuRowOf(templateItem, menu), menu);
    if (!row) return;
    placeProfileMenuRow(row, menu, items.map(item => menuRowOf(item, menu)));
}

function unwatchProfileMenu(): void {
    profileMenuWatch?.observer.disconnect();
    profileMenuWatch = null;
}

function watchOpenProfileMenu(menu: HTMLElement): void {
    if (profileMenuWatch?.menu === menu) return;
    unwatchProfileMenu();
    const observer = new MutationObserver(() => {
        if (!menu.isConnected) {
            unwatchProfileMenu();
            return;
        }
        ensureProfileMenuRow(menu);
    });
    observer.observe(menu, { childList: true, subtree: true });
    profileMenuWatch = { menu, observer };
}

function syncProfileMenu(): boolean {
    if (profileMenuWatch && !profileMenuWatch.menu.isConnected) unwatchProfileMenu();
    const trigger = findProfileTrigger();
    const expanded = trigger?.getAttribute('aria-expanded') ?? null;
    const polling = performance.now() < profileMenuPollUntil;
    const mayBeOpen = expanded === 'true' || (expanded === null && polling);
    const menu = mayBeOpen ? findOpenProfileMenu(trigger) : null;
    if (!menu) {
        if (!mayBeOpen) {
            document.getElementById(MENU_ROW_ID)?.remove();
            unwatchProfileMenu();
        }
        return false;
    }
    watchOpenProfileMenu(menu);
    ensureProfileMenuRow(menu);
    return !!document.getElementById(MENU_ROW_ID) || menuItemsOf(menu).some(item => menuItemText(item) === MENU_LABEL);
}

function scheduleProfileMenuSync(windowMs: number = MENU_OPEN_WINDOW_MS): void {
    profileMenuPollUntil = Math.max(profileMenuPollUntil, performance.now() + windowMs);
    if (profileMenuTimer) return;
    const tick = () => {
        profileMenuTimer = null;
        const placed = syncProfileMenu();
        if (!placed && performance.now() < profileMenuPollUntil) profileMenuTimer = setTimeout(tick, MENU_POLL_INTERVAL_MS);
    };
    profileMenuTimer = setTimeout(tick, 0);
}

function watchProfileMenu(): void {
    new MutationObserver((records) => {
        if (records.some(record => !!profileTriggerContaining(record.target as Element))) scheduleProfileMenuSync();
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['aria-expanded'] });

    const onIntent = (event: Event) => {
        if (event instanceof KeyboardEvent && !['Enter', ' ', 'ArrowDown'].includes(event.key)) return;
        if (profileTriggerContaining(event.target as Element | null)) scheduleProfileMenuSync();
    };
    document.addEventListener('click', onIntent, true);
    document.addEventListener('keydown', onIntent, true);
    syncProfileMenu();
}

export default registerSettings;
