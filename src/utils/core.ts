import { state, TranslationQualityMeta, isLearningActive, getSourceLanguageOverride, setTrackSourceLanguage, refreshTargetLanguage, resolveTargetForSource, isUntranslatedLanguage } from './state';
import { isNoTranslationRule } from './languageRules';
import { scheduleFuriganaPass } from './furiganaOverlay';
import { resolveFileTranslations, mergeTranslationLines, uncoveredLineIndexes } from './fileTranslations';
import type { FileTranslationSet } from './fileTranslations';
import { normalizeHotkey } from './hotkeys';
import { Icons } from './icons';
import { storage } from './storage';
import type { TranslationResult } from './translator';
import { translateLyrics, isOffline, getCacheStats, fetchWordBreakdown, getCachedWordBreakdown, providerSupportsWordBreakdown, SUPPORTED_LANGUAGES, forgetCachedTranslations, onProviderFailure } from './translator';
import { getCurrentTrackUri, getTrackCache } from './trackCache';
import {
    enableOverlay,
    disableOverlay,
    updateOverlayContent,
    isOverlayActive,
    setLineTimingData,
    setRomanizationData,
    setOriginalTextData,
    setQualityMetadata,
    setTranslationContentData,
    setUnlinkedContentData,
    setSourceLineData,
    resolveLineSources,
    setRomanizationContentData,
    setOriginalContentData,
    setQualityContentData,
    setTimingContentData,
    updateOverlayConfig,
    isSidebarLyricsActive,
    findSidebarLyricsPage,
    pauseActiveSync,
    resumeActiveSync,
    setBreakdownLookup,
    setBreakdownPrefetch,
    setBreakdownRequest,
    setLearningOnDemand,
    setOverlayLearningMode,
    invalidateLearningRow,
    setLearningTargetLanguage,
    setLearningSourceLanguage,
    setBackgroundTranslationData,
    backgroundTranslationKey,
    isEchoedTranslation
} from './translationOverlay';
import type { OverlayMode } from './translationOverlay';
import { shouldSkipTranslation, detectLanguageHeuristic, detectRomanizedJapanese, isSameLanguage, refineChineseLanguageCode, reconcileSourceLanguage, isLikelyNonTargetLine, getLanguageName, isExcludedSourceLanguage, isChineseScriptConversion } from './languageDetection';
import { openSettingsModal } from './settings';
import { openQuickMenu } from './quickMenu';
import { warn, error, debug } from './debug';
import { notify, dismissNotification } from './notify';
import { fetchLyricsFromAPI, clearLyricsCache, hasLocalLyricsChanged, LyricLineData } from './lyricsFetcher';
import { cleanLyricText, lineOwnText, normalizeLyricMatchKey } from './text';
import { areRomanizedRowsShown, isSpicyRomanizationToggledOn, spicyRomanizationDisplay, supportsRomanizedRows, usesGroupedViewControls } from './spicyLyrics';
import { getUserTranslations, applyUserTranslations, coversAllLines, findUnlinkedLines } from './userTranslations';

onProviderFailure(message => notify({ kind: 'error', key: 'slt-provider-error', title: message }));

let viewControlsObserver: MutationObserver | null = null;
let lyricsObserver: MutationObserver | null = null;
let translateDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let rerenderDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let reapplyTimers: ReturnType<typeof setTimeout>[] = [];
let viewModeIntervalId: ReturnType<typeof setInterval> | null = null;
let fileTranslationLines = new Map<string, string>();
let fileTranslationUri: string | null = null;
let romanizationToggleListener: (() => void) | null = null;
let romanizationToggleButton: Element | null = null;
let observedLyricsContent: Element | null = null;
let lastKnownRomanizationState: boolean | null = null;
let lastKnownRomanizedRows: string | null = null;
let lastTranslatedRomanizationState: boolean | null = null;

let contentTranslation = new Map<string, string>();
let contentUnlinked = new Map<string, Map<number, string>>();
let contentQuality = new Map<string, TranslationQualityMeta>();
let coveredKeys = new Set<string>();
let fillGapsInFlight = false;
let backgroundTranslation = new Map<string, string>();
let backgroundAttempted = new Set<string>();
let backgroundTrackUri: string | null = null;
let backgroundInFlight = false;
let gapFillSuppressed = false;

interface SkippedTranslationState {
    trackUri: string | null;
    targetLanguage: string;
    romanizationOn: boolean;
    lyricsKey: string;
    domLyricsKey?: string;
    detectedLanguage?: string;
}

let lastSkippedTranslation: SkippedTranslationState | null = null;

function normalizeMatchKey(text: string | undefined | null): string {
    return normalizeLyricMatchKey(text);
}

async function translateUncoveredLines(
    lines: string[],
    covered: Map<string, string>,
    trackUri: string | undefined,
    detectedSourceLang: string | undefined,
    skipTrackCache: boolean = false
): Promise<TranslationResult[]> {
    if (covered.size === 0) return translateLyrics(lines, state.targetLanguage, trackUri, detectedSourceLang, skipTrackCache);

    const indexes = uncoveredLineIndexes(lines, covered);
    const results = indexes.length > 0
        ? await translateLyrics(indexes.map(index => lines[index]), state.targetLanguage, trackUri, detectedSourceLang, true)
        : [];
    const byIndex = new Map<number, TranslationResult>();
    indexes.forEach((lineIndex, i) => {
        if (results[i]) byIndex.set(lineIndex, results[i]);
    });

    return lines.map((line, index) => byIndex.get(index) || {
        originalText: line,
        translatedText: line,
        targetLanguage: state.targetLanguage,
        wasTranslated: false,
        detectedLanguage: detectedSourceLang
    });
}

function buildLyricsKey(lines: string[]): string {
    let hash = 2166136261;
    let count = 0;

    for (const rawLine of lines) {
        const line = (rawLine || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (!line) continue;
        count++;
        const value = `${line}\u241E`;

        for (let i = 0; i < value.length; i++) {
            hash ^= value.charCodeAt(i);
            hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
        }
    }

    return `${count}:${(hash >>> 0).toString(36)}`;
}

function matchesSkippedTranslation(
    trackUri: string | null,
    targetLanguage: string,
    romanizationOn: boolean,
    lyricsKey: string
): boolean {
    if (!lastSkippedTranslation) return false;
    if (lastSkippedTranslation.trackUri !== trackUri) return false;
    if (lastSkippedTranslation.targetLanguage !== targetLanguage) return false;
    if (lastSkippedTranslation.romanizationOn !== romanizationOn) return false;
    return lastSkippedTranslation.lyricsKey === lyricsKey || lastSkippedTranslation.domLyricsKey === lyricsKey;
}

let lastSkipNotifyKey: string | null = null;

function shouldNotifySkip(trackUri: string | null, targetLanguage: string, romanizationOn: boolean): boolean {
    if (!state.showSkipNotice) return false;
    const key = `${trackUri ?? ''}${targetLanguage}${romanizationOn ? '1' : '0'}`;
    if (lastSkipNotifyKey === key) return false;
    lastSkipNotifyKey = key;
    return true;
}

function rememberSkippedTranslation(
    trackUri: string | null,
    targetLanguage: string,
    romanizationOn: boolean,
    lyricsKey: string,
    domLyricsKey?: string,
    detectedLanguage?: string
): void {
    lastSkippedTranslation = {
        trackUri,
        targetLanguage,
        romanizationOn,
        lyricsKey,
        domLyricsKey,
        detectedLanguage
    };
    state.lastTranslatedSongUri = trackUri;
    lastTranslatedRomanizationState = romanizationOn;
    if (detectedLanguage) state.detectedLanguage = detectedLanguage;
}

interface MatchKeys {
    norm: string;
    nonLatinNorm: string;
    latinNorm: string;
}

function buildMatchKeys(text: string): MatchKeys {
    const nonLatinOnly = text.replace(/[A-Za-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
    const latinOnly = text.replace(/[^A-Za-z0-9\s'\-]/g, ' ').replace(/\s+/g, ' ').trim();

    return {
        norm: normalizeMatchKey(text),
        nonLatinNorm: nonLatinOnly && nonLatinOnly !== text ? normalizeMatchKey(nonLatinOnly) : '',
        latinNorm: latinOnly && latinOnly !== text ? normalizeMatchKey(latinOnly) : ''
    };
}

function unlinkedTranslationFor(
    unlinked: Map<string, Map<number, string>>,
    keys: MatchKeys,
    occurrence: number
): string | undefined {
    if (occurrence < 1 || unlinked.size === 0) return undefined;
    for (const key of [keys.norm, keys.nonLatinNorm, keys.latinNorm]) {
        if (!key) continue;
        const match = unlinked.get(key)?.get(occurrence);
        if (match) return match;
    }
    return undefined;
}

function lookupWithKeys<V>(map: Map<string, V>, keys: MatchKeys): V | undefined {
    const { norm, nonLatinNorm, latinNorm } = keys;

    if (norm) {
        const direct = map.get(norm);
        if (direct) return direct;
    }

    if (nonLatinNorm) {
        const match = map.get(nonLatinNorm);
        if (match) return match;
    }

    if (latinNorm) {
        const match = map.get(latinNorm);
        if (match) return match;
    }

    if (norm && norm.length >= 4) {
        let best: { key: string; value: V } | null = null;
        for (const [key, value] of map) {
            if (key.length < 4) continue;
            if (norm.includes(key) || key.includes(norm)) {
                if (!best || key.length > best.key.length) {
                    best = { key, value };
                }
            }
        }
        if (best) return best.value;
    }

    return undefined;
}

function lookupWithFallback<V>(map: Map<string, V>, text: string | undefined | null): V | undefined {
    if (!text) return undefined;
    return lookupWithKeys(map, buildMatchKeys(text));
}

function getPIPWindow(): Window | null {
    try {
        const docPiP = (globalThis as any).documentPictureInPicture;
        if (docPiP && docPiP.window) return docPiP.window;
    } catch (e) {}
    return null;
}

export function isRomanizationActive(): boolean {
    return isSpicyRomanizationToggledOn() && spicyRomanizationDisplay() === 'replace';
}

function romanizedRowsKey(): string {
    const pipWindow = getPIPWindow();
    return `${areRomanizedRowsShown(document)}|${pipWindow ? areRomanizedRowsShown(pipWindow.document) : ''}`;
}

export function isSpicyLyricsOpen(): boolean {
    if (document.querySelector('#SpicyLyricsPage') ||
        document.querySelector('.spicy-pip-wrapper #SpicyLyricsPage') ||
        isSidebarLyricsActive()) {
        return true;
    }

    const pipWindow = getPIPWindow();
    if (pipWindow?.document.querySelector('#SpicyLyricsPage')) {
        return true;
    }

    return false;
}

export function getLyricsContent(): HTMLElement | null {
    const pipWindow = getPIPWindow();
    if (pipWindow) {
        const pipContent = pipWindow.document.querySelector('#SpicyLyricsPage .LyricsContainer .LyricsContent') ||
                          pipWindow.document.querySelector('#SpicyLyricsPage .LyricsContent') ||
                          pipWindow.document.querySelector('.LyricsContent');
        if (pipContent) return pipContent as HTMLElement;
    }

    if (isSidebarLyricsActive()) {
        const sidebarPage = findSidebarLyricsPage();
        const sidebarContent = sidebarPage?.querySelector('.LyricsContainer .LyricsContent') ||
                              sidebarPage?.querySelector('.LyricsContent');
        if (sidebarContent) return sidebarContent as HTMLElement;
    }

    return document.querySelector('#SpicyLyricsPage .LyricsContainer .LyricsContent') ||
           document.querySelector('#SpicyLyricsPage .LyricsContent') ||
           document.querySelector('.spicy-pip-wrapper .LyricsContent') ||
           document.querySelector('.LyricsContainer .LyricsContent');
}

export function waitForElement(selector: string, timeout: number = 10000): Promise<Element | null> {
    return new Promise((resolve) => {
        const element = document.querySelector(selector);
        if (element) {
            resolve(element);
            return;
        }
        const observer = new MutationObserver((mutations, obs) => {
            const el = document.querySelector(selector);
            if (el) {
                obs.disconnect();
                resolve(el);
            }
        });
        observer.observe(document.body, { childList: true, subtree: true });
        setTimeout(() => {
            observer.disconnect();
            resolve(null);
        }, timeout);
    });
}

interface ToggleIcons {
    on: string;
    off: string;
    lineOn: string;
    lineOff: string;
}

const TRANSLATE_ICONS: ToggleIcons = {
    on: Icons.Translate,
    off: Icons.TranslateOff,
    lineOn: Icons.TranslateLine,
    lineOff: Icons.TranslateLineOff
};

const LEARNING_ICONS: ToggleIcons = {
    on: Icons.Learning,
    off: Icons.LearningOff,
    lineOn: Icons.LearningLine,
    lineOff: Icons.LearningLineOff
};

function knockoutDisc(icon: string, maskId: string): string {
    const body = icon.match(/<svg[^>]*>([\s\S]*)<\/svg>/)?.[1] ?? '';
    return `<svg class="SL_KnockoutDisc" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" aria-hidden="true"><mask id="${maskId}" maskUnits="userSpaceOnUse" x="0" y="0" width="48" height="48"><rect width="48" height="48" fill="#fff"/><g transform="translate(12 12)" fill="none" stroke="#000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</g></mask><circle cx="24" cy="24" r="24" fill="#fff" mask="url(#${maskId})"/></svg>`;
}

function paintToggleButton(button: Element | null | undefined, icons: ToggleIcons, pressed: boolean, override?: string): void {
    if (!button) return;
    const el = button as HTMLElement;
    const card = el.classList.contains('CardControl');
    const grouped = !card && usesGroupedViewControls(el);
    const line = !card && (grouped || supportsRomanizedRows(el.ownerDocument));

    el.classList.toggle('ViewToggle', grouped);
    el.classList.toggle('active', pressed);
    if (grouped) {
        el.setAttribute('aria-pressed', String(pressed && !override));
    } else {
        el.removeAttribute('aria-pressed');
    }

    const markupKey = [grouped ? 'g' : '', line ? 'l' : '', override ? 'o' : (grouped ? '' : String(pressed))].join('|');
    if (el.dataset.sltIcon === markupKey && el.firstElementChild) return;
    el.dataset.sltIcon = markupKey;

    if (override) {
        el.innerHTML = override;
    } else if (grouped) {
        el.innerHTML = icons.lineOn + knockoutDisc(icons.lineOn, `SLT_Knockout_${el.id}`);
    } else if (line) {
        el.innerHTML = pressed ? icons.lineOn : icons.lineOff;
    } else {
        el.innerHTML = pressed ? icons.on : icons.off;
    }
}

function translateButtons(): (Element | null | undefined)[] {
    return [
        document.querySelector('#TranslateToggle'),
        getPIPWindow()?.document.querySelector('#TranslateToggle')
    ];
}

export function updateButtonState(): void {
    translateButtons().forEach(button => {
        if (button) {
            paintToggleButton(button, TRANSLATE_ICONS, state.isEnabled, button.classList.contains('loading') ? Icons.Loading : undefined);
            const btnWithTippy = button as any;
            if (btnWithTippy._tippy) {
                btnWithTippy._tippy.setContent(state.isEnabled ? 'Disable Translation' : 'Enable Translation');
            }
        }
    });
}

export function restoreButtonState(): void {
    translateButtons().forEach(button => {
        if (button) {
            button.classList.remove('loading', 'error');
            paintToggleButton(button, TRANSLATE_ICONS, state.isEnabled);
        }
    });
}

function setTranslateButtonsLoading(isLoading: boolean): void {
    translateButtons().forEach(button => {
        if (!button) return;
        button.classList.toggle('loading', isLoading);
        paintToggleButton(button, TRANSLATE_ICONS, state.isEnabled, isLoading ? Icons.Loading : undefined);
    });
}

export function setButtonErrorState(hasError: boolean): void {
    translateButtons().forEach(button => {
        if (button) button.classList.toggle('error', hasError);
    });
}

function createTranslateButton(): HTMLButtonElement {
    const button = document.createElement('button');
    button.id = 'TranslateToggle';
    button.className = 'ViewControl';

    if (typeof Spicetify !== 'undefined' && Spicetify.Tippy) {
        try {
            const tooltip = Spicetify.Tippy(button, {
                ...Spicetify.TippyProps,
                content: state.isEnabled ? 'Disable Translation' : 'Enable Translation'
            });
            tooltip?.popper?.classList.add('SpicyLyrics_Tooltip');
        } catch (e) {
            warn('Failed to create tooltip:', e);
        }
    }

    button.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        handleTranslateToggle();
    });

    button.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const rect = button.getBoundingClientRect();
        const x = e.clientX || rect.left;
        const y = e.clientY || rect.bottom;
        openQuickMenu(x, y);
        return false;
    });

    return button;
}

export function insertTranslateButton(): void {
    insertTranslateButtonIntoDocument(document);
    const pipWindow = getPIPWindow();
    if (pipWindow) {
        insertTranslateButtonIntoDocument(pipWindow.document);
    }
    syncLearningButton();
}

function insertTranslateButtonIntoCardControls(doc: Document): boolean {
    const cardControls = doc.querySelector('#SpicyLyricsNPVCard .CardControls');
    if (!cardControls) return false;
    if (cardControls.querySelector('#TranslateToggle')) return true;

    const button = createTranslateButton();
    button.classList.add('CardControl');

    const expandButton = cardControls.querySelector('#NPVCardExpand');
    if (expandButton) {
        expandButton.insertAdjacentElement('beforebegin', button);
    } else {
        cardControls.insertBefore(button, cardControls.firstChild);
    }
    paintToggleButton(button, TRANSLATE_ICONS, state.isEnabled);

    return true;
}

function insertTranslateButtonIntoDocument(doc: Document): void {
    if (insertTranslateButtonIntoCardControls(doc)) return;

    let viewControls = doc.querySelector('#SpicyLyricsPage .ContentBox .ViewControls') ||
                       doc.querySelector('#SpicyLyricsPage .ViewControls');

    if (!viewControls && isSidebarLyricsActive(doc)) {
        viewControls = findSidebarLyricsPage(doc)?.querySelector('.ViewControls') || null;
    }

    if (!viewControls) {
        viewControls = doc.querySelector('.ViewControls');
    }

    if (!viewControls) return;
    if (viewControls.querySelector('#TranslateToggle')) return;

    const romanizeButton = viewControls.querySelector('#RomanizationToggle');
    const translateButton = createTranslateButton();

    if (romanizeButton) {
        romanizeButton.insertAdjacentElement('afterend', translateButton);
    } else {
        const firstChild = viewControls.firstChild;
        if (firstChild) {
            viewControls.insertBefore(translateButton, firstChild);
        } else {
            viewControls.appendChild(translateButton);
        }
    }
    paintToggleButton(translateButton, TRANSLATE_ICONS, state.isEnabled);
}

function learningButtonTooltip(): string {
    return state.learningVisible ? 'Hide Learning Mode' : 'Show Learning Mode';
}

function createLearningButton(): HTMLButtonElement {
    const button = document.createElement('button');
    button.id = 'LearningToggle';
    button.className = 'ViewControl';

    if (typeof Spicetify !== 'undefined' && Spicetify.Tippy) {
        try {
            const tooltip = Spicetify.Tippy(button, {
                ...Spicetify.TippyProps,
                content: learningButtonTooltip()
            });
            tooltip?.popper?.classList.add('SpicyLyrics_Tooltip');
        } catch (e) {
            warn('Failed to create tooltip:', e);
        }
    }

    button.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        handleLearningToggle();
    });

    return button;
}

function syncLearningButtonInDocument(doc: Document): void {
    if (!state.learningMode) {
        doc.querySelectorAll('#LearningToggle').forEach(button => button.remove());
        return;
    }

    doc.querySelectorAll('#TranslateToggle').forEach(translateButton => {
        const next = translateButton.nextElementSibling;
        if (next && next.id === 'LearningToggle') return;
        const button = createLearningButton();
        if (translateButton.classList.contains('CardControl')) button.classList.add('CardControl');
        translateButton.insertAdjacentElement('afterend', button);
        paintToggleButton(button, LEARNING_ICONS, state.learningVisible);
    });

    doc.querySelectorAll('#LearningToggle').forEach(button => {
        const prev = button.previousElementSibling;
        if (!prev || prev.id !== 'TranslateToggle') {
            button.remove();
            return;
        }
        paintToggleButton(button, LEARNING_ICONS, state.learningVisible);
        const btnWithTippy = button as any;
        if (btnWithTippy._tippy) btnWithTippy._tippy.setContent(learningButtonTooltip());
    });
}

export function syncLearningButton(): void {
    syncLearningButtonInDocument(document);
    const pipWindow = getPIPWindow();
    if (pipWindow) syncLearningButtonInDocument(pipWindow.document);
}

export function handleLearningToggle(): void {
    if (!state.learningMode) return;

    state.learningVisible = !state.learningVisible;
    storage.set('learning-visible', state.learningVisible.toString());

    setOverlayLearningMode(isLearningActive());
    syncLearningButton();
}

export async function handleTranslateToggle(): Promise<void> {
    if (state.isTranslating) return;

    state.isEnabled = !state.isEnabled;
    storage.set('translation-enabled', state.isEnabled.toString());

    updateButtonState();

    if (state.isEnabled) {
        await translateCurrentLyrics();
    } else {
        removeTranslations();
    }
}

export function extractLineText(lineElement: Element): string {
    if (lineElement.classList.contains('musical-line')) return '';

    const words = lineElement.querySelectorAll('.word:not(.dot), .syllable, .letterGroup');
    if (words.length > 0) {
        return cleanLyricText(Array.from(words)
            .map(w => w.textContent || '')
            .join(' '));
    }

    const letters = lineElement.querySelectorAll('.letter');
    if (letters.length > 0) {
        return cleanLyricText(Array.from(letters)
            .map(l => l.textContent || '')
            .join(''));
    }

    return cleanLyricText(lineOwnText(lineElement));
}

function getConfidentNonTargetLineIndexes(lines: string[], targetLanguage: string): number[] {
    const indexes: number[] = [];
    const targetBase = targetLanguage.toLowerCase().split('-')[0].split('_')[0];
    const targetIsLatin = !['ja', 'zh', 'ko', 'ar', 'he', 'ru', 'uk', 'bg', 'sr', 'mk', 'be', 'th', 'hi', 'el'].includes(targetBase);

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line || line.trim().length === 0) {
            continue;
        }

        const trimmed = line.trim();
        const detected = detectLanguageHeuristic(trimmed);
        if (detected && detected.confidence >= 0.6 && isUntranslatedLanguage(detected.code)) {
            continue;
        }

        const hasNonLatin = /[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF\u0600-\u06FF\u0590-\u05FF\u0400-\u04FF\u0E00-\u0E7F\u0900-\u097F\u0370-\u03FF]/.test(trimmed);

        if (targetIsLatin && hasNonLatin) {
            indexes.push(i);
            continue;
        }

        if (hasNonLatin && trimmed.length < 10) {
            indexes.push(i);
            continue;
        }

        if (targetIsLatin && !hasNonLatin && targetBase !== 'ja') {
            const romaji = detectRomanizedJapanese(trimmed);
            if (romaji) {
                indexes.push(i);
                continue;
            }
        }

        if (!detected) {
            if (isLikelyNonTargetLine(trimmed, targetLanguage)) {
                indexes.push(i);
            }
            continue;
        }

        if (!isSameLanguage(detected.code, targetLanguage) && detected.confidence >= 0.6) {
            indexes.push(i);
        }
    }

    return indexes;
}

function lyricsAreVirtualized(): boolean {
    const docs: Document[] = [document];
    const pip = getPIPWindow();
    if (pip) docs.push(pip.document);
    return docs.some(doc => Boolean(doc.querySelector('.VirtualLyricsContainer')));
}

function getLyricsLines(): NodeListOf<Element> {
    const docs: Document[] = [document];
    const pip = getPIPWindow();
    if (pip) docs.push(pip.document);

    const excludeSelector = ':not(.musical-line):not(.bg-line)';

    for (const doc of docs) {
        const scrollContainer = doc.querySelectorAll(`#SpicyLyricsPage .SpicyLyricsScrollContainer .line${excludeSelector}`);
        if (scrollContainer.length > 0) return scrollContainer;

        const lyricsContent = doc.querySelectorAll(`#SpicyLyricsPage .LyricsContent .line${excludeSelector}`);
        if (lyricsContent.length > 0) return lyricsContent;

        if (isSidebarLyricsActive(doc)) {
            const sidebar = findSidebarLyricsPage(doc)?.querySelectorAll(`.line${excludeSelector}`);
            if (sidebar && sidebar.length > 0) return sidebar;
        }

        const generic = doc.querySelectorAll(`.LyricsContent .line${excludeSelector}, .LyricsContainer .line${excludeSelector}`);
        if (generic.length > 0) return generic;
    }

    return document.querySelectorAll('.non-existent-selector');
}

type MissingOriginalReason = 'missing-original-lyrics';

interface TranslationSourceSelectionInput {
    domLineTexts: string[];
    romanizationOn: boolean;
    apiVocalTexts: string[] | null;
    apiVocalLineData: LyricLineData[] | null;
    cachedSourceLines?: string[] | null;
}

interface TranslationSourceSelection {
    canTranslate: boolean;
    reason?: MissingOriginalReason;
    lineTexts: string[];
    useApiLines: boolean;
    apiVocalTexts: string[] | null;
    apiVocalLineData: LyricLineData[] | null;
}

function emptyLineData(): LyricLineData {
    return {
        text: '',
        startTime: 0,
        endTime: 0,
        isInstrumental: false,
    };
}

function hasOriginalScript(lines: string[] | null | undefined): boolean {
    return Boolean(lines?.some(line => /[\u3040-\u30FF\u4E00-\u9FFF\u3400-\u4DBF\uAC00-\uD7AF\u1100-\u11FF\u0600-\u06FF\u0590-\u05FF\u0400-\u04FF\u0E00-\u0E7F\u0900-\u097F\u0370-\u03FF]/.test(line || '')));
}

export function resolveTranslationSourceLines(input: TranslationSourceSelectionInput): TranslationSourceSelection {
    const domLineTexts = [...input.domLineTexts];
    const cachedOriginalLines = hasOriginalScript(input.cachedSourceLines) ? [...input.cachedSourceLines!] : null;
    let apiVocalTexts = input.apiVocalTexts ? [...input.apiVocalTexts] : cachedOriginalLines;
    let apiVocalLineData = input.apiVocalLineData
        ? [...input.apiVocalLineData]
        : cachedOriginalLines?.map(line => ({ ...emptyLineData(), text: line })) || null;

    if (input.romanizationOn) {
        if (!apiVocalTexts || apiVocalTexts.length === 0) {
            return {
                canTranslate: false,
                reason: 'missing-original-lyrics',
                lineTexts: [],
                useApiLines: false,
                apiVocalTexts,
                apiVocalLineData
            };
        }

        const hasOriginalText = apiVocalTexts.some(text => text.trim().length > 0);
        return {
            canTranslate: hasOriginalText,
            reason: hasOriginalText ? undefined : 'missing-original-lyrics',
            lineTexts: hasOriginalText ? apiVocalTexts : [],
            useApiLines: hasOriginalText,
            apiVocalTexts,
            apiVocalLineData
        };
    }

    const useApiLines = Boolean(apiVocalTexts && apiVocalTexts.length > 0);
    const lineTexts = useApiLines ? apiVocalTexts! : domLineTexts;
    return {
        canTranslate: lineTexts.some(text => text.trim().length > 0),
        lineTexts,
        useApiLines,
        apiVocalTexts,
        apiVocalLineData
    };
}

export function getVisibleLyricsLineTexts(): string[] {
    return Array.from(getLyricsLines())
        .map(line => extractLineText(line))
        .filter(text => text.trim().length > 0);
}

export function getLyricsFirstLineText(): string | null {
    const lines = getLyricsLines();
    if (lines.length > 0) {
        return lineOwnText(lines[0]).trim() || null;
    }
    return null;
}

const LYRICS_SETTLE_DELAY_MS = 150;

export async function waitForLyricsAndTranslate(retries: number = 10, delay: number = 500, previousFirstLine?: string | null, _previousTrackUri?: string | null): Promise<void> {
    const staleLineRetryLimit = Math.max(3, Math.floor(retries / 3));

    for (let i = 0; i < retries; i++) {
        if (!isSpicyLyricsOpen() || state.isTranslating) return;

        const lines = getLyricsLines();
        if (lines.length > 0) {
            const firstLineText = lineOwnText(lines[0]).trim();
            if (firstLineText && firstLineText.length > 0) {
                if (previousFirstLine && firstLineText === previousFirstLine && i < staleLineRetryLimit) {
                    await new Promise(resolve => setTimeout(resolve, delay));
                    continue;
                }
                setupLyricsObserver();
                await new Promise(resolve => setTimeout(resolve, LYRICS_SETTLE_DELAY_MS));
                await translateCurrentLyrics();
                return;
            }
        }
        await new Promise(resolve => setTimeout(resolve, delay));
    }
}

function applyLanguageRule(sourceLanguage: string | null | undefined): boolean {
    const previous = state.targetLanguage;
    refreshTargetLanguage(sourceLanguage);
    return state.targetLanguage !== previous;
}

function buildSourceOverrideSkipCheck(sourceLanguage: string): { skip: boolean; reason?: string; detectedLanguage?: string } {
    if (isSameLanguage(sourceLanguage, state.targetLanguage)) {
        return { skip: true, reason: `Lyrics already in ${sourceLanguage.toUpperCase()}`, detectedLanguage: sourceLanguage };
    }
    return { skip: false, detectedLanguage: sourceLanguage };
}

export async function translateCurrentLyrics(): Promise<void> {
    if (state.isTranslating) return;

    const currentTrackUri = getCurrentTrackUri();
    const currentRomanization = isRomanizationActive();
    const romanizationChanged = lastTranslatedRomanizationState !== null && currentRomanization !== lastTranslatedRomanizationState;

    if (currentTrackUri && currentTrackUri === state.lastTranslatedSongUri && state.translatedLyrics.size > 0 && !romanizationChanged) {
        let hasRealTranslation = false;
        for (const [src, dst] of state.translatedLyrics) {
            if (src && dst && src !== dst) {
                hasRealTranslation = true;
                break;
            }
        }
        if (hasRealTranslation) {
            const lines = getLyricsLines();
            if (lines.length > 0) {
                applyTranslations(lines);
            }
            void fillVisibleGaps();
            return;
        }
        state.lastTranslatedSongUri = null;
        state.translatedLyrics.clear();
    }

    if (romanizationChanged) {
        removeTranslations();
    }

    if (isOffline()) {
        const cacheStats = getCacheStats();
        if (cacheStats.entries === 0) {
            notify({
                kind: 'warning',
                key: 'slt-offline',
                title: "You're offline",
                description: 'Translations come back once the connection does. Songs you already translated still work.',
                inbox: false,
            });
            return;
        }
    }

    let lines = getLyricsLines();
    if (lines.length === 0) return;

    state.isTranslating = true;
    let buttonsLoading = false;
    const phaseStart = Date.now();
    const sincePhaseStart = (): string => `${Date.now() - phaseStart}ms`;

    try {
        let domLineTexts: string[] = [];
        lines.forEach(line => domLineTexts.push(extractLineText(line)));

        const nonEmptyDomTexts = domLineTexts.filter(t => t.trim().length > 0);
        if (nonEmptyDomTexts.length === 0) {
            return;
        }

        const currentTrackUri = getCurrentTrackUri();
        const romanizationOn = isRomanizationActive();
        const domLyricsKey = buildLyricsKey(nonEmptyDomTexts);
        const sourceOverride = getSourceLanguageOverride(currentTrackUri);
        applyLanguageRule(sourceOverride);
        let userLines = getUserTranslations(currentTrackUri, state.targetLanguage);
        gapFillSuppressed = false;
        if (userLines.size === 0 && matchesSkippedTranslation(currentTrackUri, state.targetLanguage, romanizationOn, domLyricsKey)) {
            removeTranslations();
            state.lastTranslatedSongUri = currentTrackUri;
            lastTranslatedRomanizationState = romanizationOn;
            return;
        }
        let preApiSkipCheck: { skip: boolean; reason?: string; detectedLanguage?: string } | null = null;
        let preApiTarget: string | null = null;

        if (!romanizationOn) {
            preApiSkipCheck = sourceOverride
                ? buildSourceOverrideSkipCheck(sourceOverride)
                : await shouldSkipTranslation(nonEmptyDomTexts, state.targetLanguage, currentTrackUri || undefined);
            if (preApiSkipCheck.detectedLanguage) {
                state.detectedLanguage = preApiSkipCheck.detectedLanguage;
            }
            if (!sourceOverride && applyLanguageRule(preApiSkipCheck.detectedLanguage)) {
                userLines = getUserTranslations(currentTrackUri, state.targetLanguage);
                preApiSkipCheck = await shouldSkipTranslation(nonEmptyDomTexts, state.targetLanguage, currentTrackUri || undefined);
                if (preApiSkipCheck.detectedLanguage) {
                    state.detectedLanguage = preApiSkipCheck.detectedLanguage;
                }
            }
            preApiTarget = state.targetLanguage;

            if (preApiSkipCheck.skip && userLines.size === 0 && getConfidentNonTargetLineIndexes(domLineTexts, state.targetLanguage).length === 0) {
                removeTranslations();
                rememberSkippedTranslation(
                    currentTrackUri,
                    state.targetLanguage,
                    romanizationOn,
                    domLyricsKey,
                    domLyricsKey,
                    preApiSkipCheck.detectedLanguage
                );
                if (shouldNotifySkip(currentTrackUri, state.targetLanguage, romanizationOn)) {
                    notify({ kind: 'info', key: 'slt-skip', title: preApiSkipCheck.reason || 'Lyrics already in target language' });
                }
                return;
            }
        }

        debug(`translate: skip-check done at ${sincePhaseStart()} (detected=${state.detectedLanguage ?? 'none'})`);

        setTranslateButtonsLoading(true);
        buttonsLoading = true;

        let apiLineTexts: string[] | null = null;
        let apiLanguage: string | undefined;
        let apiLineData: LyricLineData[] | null = null;
        let cachedSourceLines: string[] | null = null;
        let cachedSourceLanguage: string | undefined;
        let fileTranslationSets: FileTranslationSet[] = [];
        try {
            const apiResult = await fetchLyricsFromAPI();
            if (apiResult && apiResult.lines.length > 0) {
                apiLineTexts = apiResult.lines;
                apiLanguage = apiResult.language;
                apiLineData = apiResult.lineData;
                fileTranslationSets = apiResult.fileTranslations || [];
            }
        } catch (apiErr) {
            warn('SpicyLyrics API fetch failed, falling back to DOM:', apiErr);
        }

        debug(`translate: lyrics API fetch done at ${sincePhaseStart()}`);

        if (romanizationOn && currentTrackUri) {
            const trackCache = getTrackCache(currentTrackUri, state.targetLanguage);
            if (trackCache?.sourceLines && hasOriginalScript(trackCache.sourceLines)) {
                cachedSourceLines = trackCache.sourceLines;
                cachedSourceLanguage = trackCache.lang;
            }
        }

        let apiVocalTexts: string[] | null = null;
        let apiVocalLineData: LyricLineData[] | null = null;
        if (apiLineTexts && apiLineData) {
            apiVocalTexts = [];
            apiVocalLineData = [];
            for (let i = 0; i < apiLineData.length; i++) {
                if (!apiLineData[i].isInstrumental && apiLineTexts[i].trim().length > 0) {
                    apiVocalTexts.push(apiLineTexts[i]);
                    apiVocalLineData.push(apiLineData[i]);
                }
            }
        }

        let useApiLines = Boolean(apiVocalTexts && apiVocalTexts.length > 0);

        let sourceSelection = resolveTranslationSourceLines({
            domLineTexts,
            romanizationOn,
            apiVocalTexts,
            apiVocalLineData,
            cachedSourceLines
        });

        if (!sourceSelection.canTranslate) {
            removeTranslations();
            if (romanizationOn) {
                notify({
                    kind: 'warning',
                    key: 'slt-romanization-source',
                    title: 'Original lyrics unavailable',
                    description: 'Spicy Lyrics is only showing the romanized line for this song, so there is nothing to translate from.',
                    inbox: false,
                });
            }
            return;
        }

        apiVocalTexts = sourceSelection.apiVocalTexts;
        apiVocalLineData = sourceSelection.apiVocalLineData;
        useApiLines = sourceSelection.useApiLines;

        const lineTexts = sourceSelection.lineTexts;

        const nonEmptyTexts = lineTexts.filter(t => t.trim().length > 0);
        if (nonEmptyTexts.length === 0) {
            return;
        }
        const sourceLyricsKey = buildLyricsKey(nonEmptyTexts);

        if (sourceOverride) {
            apiLanguage = sourceOverride;
        } else if (apiLanguage) {
            apiLanguage = reconcileSourceLanguage(refineChineseLanguageCode(apiLanguage, nonEmptyTexts), nonEmptyTexts);
        }

        const detectedLang = apiLanguage || cachedSourceLanguage || state.detectedLanguage || undefined;

        const computeSkipCheck = async (): Promise<{ skip: boolean; reason?: string; detectedLanguage?: string }> => {
            if (romanizationOn && !apiLanguage) return { skip: false, detectedLanguage: 'unknown' };
            if (apiLanguage && (romanizationOn || apiLanguage !== 'unknown')) {
                return isSameLanguage(apiLanguage, state.targetLanguage)
                    ? { skip: true, reason: `Lyrics already in ${apiLanguage.toUpperCase()}`, detectedLanguage: apiLanguage }
                    : { skip: false, detectedLanguage: apiLanguage };
            }
            if (preApiSkipCheck && preApiTarget === state.targetLanguage) return preApiSkipCheck;
            return shouldSkipTranslation(nonEmptyTexts, state.targetLanguage, currentTrackUri || undefined);
        };

        let skipCheck = await computeSkipCheck();
        if (skipCheck.detectedLanguage) state.detectedLanguage = skipCheck.detectedLanguage;

        let sourceLanguage = skipCheck.detectedLanguage || state.detectedLanguage;
        if (applyLanguageRule(sourceLanguage)) {
            userLines = getUserTranslations(currentTrackUri, state.targetLanguage);
            skipCheck = await computeSkipCheck();
            if (skipCheck.detectedLanguage) state.detectedLanguage = skipCheck.detectedLanguage;
            sourceLanguage = skipCheck.detectedLanguage || state.detectedLanguage;
        }

        const ruledOut = isNoTranslationRule(resolveTargetForSource(sourceLanguage).rule);
        const excludedSource = Boolean(!skipCheck.skip && sourceLanguage && (ruledOut || isExcludedSourceLanguage(sourceLanguage, state.skipLanguages)));
        if (excludedSource && userLines.size === 0 && sourceLanguage) {
            removeTranslations();
            state.lastTranslatedSongUri = currentTrackUri;
            lastTranslatedRomanizationState = romanizationOn;
            if (shouldNotifySkip(currentTrackUri, state.targetLanguage, romanizationOn)) {
                notify({
                    kind: 'info',
                    key: 'slt-skip',
                    title: `Not translating ${getLanguageName(sourceLanguage)}`,
                    description: ruledOut ? 'Your Per-Language Targets leave it as it is.' : "It's on your Don't Translate list."
                });
            }
            return;
        }

        const fileLines = resolveFileTranslations(fileTranslationSets, state.lyricsFileTranslations, state.targetLanguage);
        fileTranslationLines = fileLines;
        fileTranslationUri = currentTrackUri;

        let translations;
        const buildPassthrough = () => lineTexts.map(line => ({
            originalText: line,
            translatedText: line,
            targetLanguage: state.targetLanguage,
            wasTranslated: false,
            detectedLanguage: state.detectedLanguage || undefined
        }));

        if (excludedSource || coversAllLines(lineTexts, mergeTranslationLines(fileLines, userLines))) {
            translations = buildPassthrough();
            gapFillSuppressed = true;
        } else if (skipCheck.skip) {
            if (userLines.size === 0 && matchesSkippedTranslation(currentTrackUri, state.targetLanguage, romanizationOn, sourceLyricsKey)) {
                removeTranslations();
                state.lastTranslatedSongUri = currentTrackUri;
                lastTranslatedRomanizationState = romanizationOn;
                return;
            }

            const nonTargetIndexes = getConfidentNonTargetLineIndexes(lineTexts, state.targetLanguage);

            const classifiableLineCount = lineTexts.filter(line => {
                const trimmed = (line || '').trim();
                return trimmed.length > 0 && !/^[♪♫•\-–—\s]+$/.test(trimmed);
            }).length;

            const nonTargetDominates = classifiableLineCount > 0 &&
                nonTargetIndexes.length >= Math.max(2, Math.ceil(classifiableLineCount * 0.35));

            if (nonTargetDominates) {
                translations = await translateUncoveredLines(
                    lineTexts,
                    fileLines,
                    currentTrackUri || undefined,
                    undefined
                );
            } else if (nonTargetIndexes.length === 0 && userLines.size > 0) {
                translations = buildPassthrough();
                gapFillSuppressed = true;
            } else if (nonTargetIndexes.length === 0) {
                removeTranslations();
                state.isTranslating = false;
                rememberSkippedTranslation(
                    currentTrackUri,
                    state.targetLanguage,
                    romanizationOn,
                    sourceLyricsKey,
                    domLyricsKey,
                    skipCheck.detectedLanguage
                );
                restoreButtonState();
                if (shouldNotifySkip(currentTrackUri, state.targetLanguage, romanizationOn)) {
                    notify({ kind: 'info', key: 'slt-skip', title: skipCheck.reason || 'Lyrics already in target language' });
                }
                return;
            } else {
                const partialLines = nonTargetIndexes.map(index => lineTexts[index]);
                const partialTranslations = await translateUncoveredLines(
                    partialLines,
                    fileLines,
                    undefined,
                    undefined
                );

                const translatedByIndex = new Map<number, { translatedText: string; source?: 'cache' | 'api' | 'user' | 'file'; apiProvider?: string }>();
                partialTranslations.forEach((result, idx) => {
                    translatedByIndex.set(nonTargetIndexes[idx], {
                        translatedText: result.translatedText,
                        source: result.source,
                        apiProvider: result.apiProvider
                    });
                });

                translations = lineTexts.map((line, index) => {
                    const partial = translatedByIndex.get(index);
                    const translatedText = partial?.translatedText || line;
                    const wasTranslated = translatedByIndex.has(index) && translatedText !== line;
                    return {
                        originalText: line,
                        translatedText,
                        targetLanguage: state.targetLanguage,
                        wasTranslated,
                        source: partial?.source,
                        apiProvider: partial?.apiProvider,
                        detectedLanguage: state.detectedLanguage || undefined
                    };
                });
            }
        } else {
            translations = await translateUncoveredLines(lineTexts, fileLines, currentTrackUri || undefined, state.detectedLanguage || undefined);
        }

        if (currentTrackUri && getCurrentTrackUri() !== currentTrackUri) {
            return;
        }

        debug(`translate: provider done at ${sincePhaseStart()}`);

        if (!excludedSource) translations = applyUserTranslations(translations, lineTexts, fileLines, 'file');
        translations = applyUserTranslations(translations, lineTexts, userLines, 'user', true);
        const unlinkedLines = findUnlinkedLines(lineTexts, userLines);

        const hasMeaningfulTranslation = translations.some(result =>
            result.wasTranslated &&
            normalizeForComparison(result.originalText) !== normalizeForComparison(result.translatedText)
        );
        const sameLanguagePassthrough = !hasMeaningfulTranslation && translations.some(result =>
            result.detectedLanguage && isSameLanguage(result.detectedLanguage, state.targetLanguage)
        );

        if (sameLanguagePassthrough) {
            removeTranslations();
            rememberSkippedTranslation(
                currentTrackUri,
                state.targetLanguage,
                romanizationOn,
                sourceLyricsKey,
                domLyricsKey,
                translations.find(result => result.detectedLanguage)?.detectedLanguage
            );
            return;
        }

        lastSkippedTranslation = null;
        lastSkipNotifyKey = null;

        state.translatedLyrics.clear();

        const translationByContent = new Map<string, string>();
        const qualityByContent = new Map<string, TranslationQualityMeta>();
        const romanizationByContent = new Map<string, string>();
        const originalByContent = new Map<string, string>();
        const unlinkedByContent = new Map<string, Map<number, string>>();
        const sourceOccurrences = new Map<string, number>();
        const romOccurrences = new Map<string, number>();
        const countOccurrence = (counts: Map<string, number>, norm: string): number => {
            const occurrence = (counts.get(norm) || 0) + 1;
            counts.set(norm, occurrence);
            return occurrence;
        };
        const setUnlinked = (norm: string, occurrence: number, translated: string): void => {
            if (!unlinkedByContent.has(norm)) unlinkedByContent.set(norm, new Map());
            unlinkedByContent.get(norm)!.set(occurrence, translated);
        };

        translations.forEach((result, index) => {
            const source = lineTexts[index];
            const lineData = useApiLines && apiVocalLineData ? apiVocalLineData[index] : undefined;
            const translated = result.translatedText;

            const sourceNorm = normalizeMatchKey(source);
            const romNorm = normalizeMatchKey(lineData?.romanizedText);
            const sourceOccurrence = sourceNorm ? countOccurrence(sourceOccurrences, sourceNorm) : 0;
            const romOccurrence = romNorm ? countOccurrence(romOccurrences, romNorm) : 0;

            if (unlinkedLines.has(index)) {
                if (sourceNorm) setUnlinked(sourceNorm, sourceOccurrence, translated);
                if (romNorm) setUnlinked(romNorm, romOccurrence, translated);
            } else {
                if (source && source.trim()) {
                    state.translatedLyrics.set(source, translated);
                    if (sourceNorm) translationByContent.set(sourceNorm, translated);
                }

                if (lineData?.romanizedText && lineData.romanizedText.trim()) {
                    state.translatedLyrics.set(lineData.romanizedText, translated);
                    if (romNorm) translationByContent.set(romNorm, translated);
                }
            }

            if (result.wasTranslated) {
                const meta: TranslationQualityMeta = {
                    source: result.source || 'api',
                    api: result.apiProvider || state.preferredApi,
                    detectedLanguage: state.detectedLanguage || result.detectedLanguage || undefined
                };
                for (const norm of [sourceNorm, romNorm]) {
                    if (norm) qualityByContent.set(norm, meta);
                }
            }

            if (lineData) {
                const romanized = lineData.romanizedText || '';
                const original = lineData.text || '';
                for (const norm of [sourceNorm, romNorm, normalizeMatchKey(lineData.text)]) {
                    if (!norm) continue;
                    if (romanized.trim()) romanizationByContent.set(norm, romanized);
                    if (original.trim()) originalByContent.set(norm, original);
                }
            }
        });

        state.lastTranslatedSongUri = currentTrackUri;
        lastTranslatedRomanizationState = romanizationOn;

        let timingDataForOverlay: LyricLineData[] | null = null;
        if (useApiLines && apiVocalLineData) {
            timingDataForOverlay = apiVocalLineData;
        } else if (apiLineData) {
            timingDataForOverlay = apiLineData;
        }
        if (timingDataForOverlay) {
            setLineTimingData(timingDataForOverlay);
        }

        if (apiVocalLineData) {
            for (const lineData of apiVocalLineData) {
                if (!lineData) continue;
                const romanized = lineData.romanizedText || '';
                const original = lineData.text || '';
                for (const key of [lineData.text, lineData.romanizedText]) {
                    const norm = normalizeMatchKey(key);
                    if (!norm) continue;
                    if (romanized.trim()) romanizationByContent.set(norm, romanized);
                    if (original.trim()) originalByContent.set(norm, original);
                }
            }
        }
        if (apiLineData) {
            for (const lineData of apiLineData) {
                if (!lineData) continue;
                const romanized = lineData.romanizedText || '';
                const original = lineData.text || '';
                for (const key of [lineData.text, lineData.romanizedText]) {
                    const norm = normalizeMatchKey(key);
                    if (!norm) continue;
                    if (romanized.trim() && !romanizationByContent.has(norm)) romanizationByContent.set(norm, romanized);
                    if (original.trim() && !originalByContent.has(norm)) originalByContent.set(norm, original);
                }
            }
        }

        const timingByContent = new Map<string, LyricLineData>();
        const addTimingByContent = (data: LyricLineData[] | null): void => {
            if (!data) return;
            for (const ld of data) {
                if (!ld) continue;
                for (const key of [ld.text, ld.romanizedText]) {
                    const norm = normalizeMatchKey(key);
                    if (norm && !timingByContent.has(norm)) timingByContent.set(norm, ld);
                }
            }
        };
        addTimingByContent(apiVocalLineData);
        addTimingByContent(apiLineData);

        setTranslationContentData(translationByContent);
        setUnlinkedContentData(unlinkedByContent);
        setSourceLineData(useApiLines || !lyricsAreVirtualized() ? lineTexts : [], useApiLines ? apiVocalLineData : null);
        setRomanizationContentData(romanizationByContent);
        setOriginalContentData(originalByContent);
        setQualityContentData(qualityByContent);
        setTimingContentData(timingByContent);

        contentTranslation = translationByContent;
        contentUnlinked = unlinkedByContent;
        contentQuality = qualityByContent;
        coveredKeys = new Set([...translationByContent.keys(), ...unlinkedByContent.keys()]);

        const buildIndexMapsForLines = (targetLines: NodeListOf<Element> | Element[]): void => {
            const translationsByIdx = new Map<number, string>();
            const qualityByIdx = new Map<number, TranslationQualityMeta>();
            const romanizationByIdx = new Map<number, string>();
            const originalByIdx = new Map<number, string>();

            const targetArr = Array.from(targetLines);
            const allowIndexFallback = targetArr.length === translations.length;
            const domTexts = targetArr.map(line => extractLineText(line));
            const lineSources = resolveLineSources(targetArr, domTexts);

            targetArr.forEach((line, domIdx) => {
                const domText = domTexts[domIdx];
                if (!domText) return;

                const matchKeys = buildMatchKeys(domText);
                const occurrence = lineSources.get(domIdx)?.occurrence ?? 0;

                let translation = unlinkedTranslationFor(unlinkedByContent, matchKeys, occurrence) || lookupWithKeys(translationByContent, matchKeys);
                if (!translation && allowIndexFallback && translations[domIdx]) {
                    translation = translations[domIdx].translatedText;
                }
                if (translation) translationsByIdx.set(domIdx, translation);

                let meta = lookupWithKeys(qualityByContent, matchKeys);
                if (!meta && allowIndexFallback) {
                    const result = translations[domIdx];
                    if (result?.wasTranslated) {
                        meta = {
                            source: result.source || 'api',
                            api: result.apiProvider || state.preferredApi,
                            detectedLanguage: state.detectedLanguage || result.detectedLanguage || undefined
                        };
                    }
                }
                if (meta) qualityByIdx.set(domIdx, meta);

                let rom = lookupWithKeys(romanizationByContent, matchKeys);
                if (!rom && allowIndexFallback && apiVocalLineData && apiVocalLineData[domIdx]?.romanizedText) {
                    rom = apiVocalLineData[domIdx].romanizedText;
                }
                if (rom) romanizationByIdx.set(domIdx, rom);

                let orig = lookupWithKeys(originalByContent, matchKeys);
                if (!orig && allowIndexFallback && apiVocalLineData && apiVocalLineData[domIdx]?.text) {
                    orig = apiVocalLineData[domIdx].text;
                }
                if (orig) originalByIdx.set(domIdx, orig);
            });

            state._translationsByIndex = translationsByIdx;
            state._qualityByIndex = qualityByIdx;
            setRomanizationData(romanizationByIdx);
            setOriginalTextData(originalByIdx);
        };

        buildIndexMapsForLines(lines);

        const freshLines = getLyricsLines();
        if (currentTrackUri && getCurrentTrackUri() !== currentTrackUri) {
            return;
        }
        const useFresh = freshLines.length > 0;
        if (useFresh && freshLines !== lines) {
            buildIndexMapsForLines(freshLines);
        }
        if (useFresh) {
            applyTranslations(freshLines);
        } else {
            applyTranslations(lines);
        }

        debug(`translate: first render at ${sincePhaseStart()}`);

        scheduleTranslationReapply(currentTrackUri);

        void fillVisibleGaps();

        dismissNotification('slt-translate-failed');
        const notif = buildTranslationNotification(translations, currentTrackUri, state.targetLanguage);
        if (notif && state.showTranslatedNotice) notify({ kind: 'success', key: 'slt-translated', title: notif });
    } catch (err) {
        error('Translation failed:', err);
        notify({
            kind: 'error',
            key: 'slt-translate-failed',
            title: "Couldn't translate this song",
            description: err instanceof Error && err.message ? err.message : 'The translation service did not answer.',
            actions: [{ label: 'Try again', primary: true, onClick: () => { forceRetranslate(); } }],
        });
        setButtonErrorState(true);
        setTimeout(() => setButtonErrorState(false), 3000);
    } finally {
        state.isTranslating = false;
        if (buttonsLoading) {
            restoreButtonState();
        }
    }
}

function normalizeForComparison(text: string): string {
    return (text || '').toLowerCase().replace(/[\s\p{P}\u200B-\u200D\u2060\uFEFF]+/gu, '').trim();
}

function formatNotificationDuration(ms: number | undefined): string {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    const s = ms / 1000;
    if (s < 60) return `${s.toFixed(1)}s`;
    const m = Math.floor(s / 60);
    return `${m}m ${Math.round(s - m * 60)}s`;
}

function formatNotificationTokens(n: number | undefined): string {
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '';
    if (n < 1000) return `${n} tok`;
    if (n < 1000000) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k tok`;
    return `${(n / 1000000).toFixed(2)}M tok`;
}

function formatProviderName(api: string | undefined): string {
    if (!api) return '';
    switch (api) {
        case 'google': return 'Google';
        case 'libretranslate': return 'LibreTranslate';
        case 'deepl': return 'DeepL';
        case 'openai': return 'OpenAI';
        case 'gemini': return 'Gemini';
        case 'grok': return 'Grok';
        case 'anthropic': return 'Claude';
        case 'custom': return 'Custom';
        default: return api;
    }
}

function formatLanguageLabel(code: string | undefined): string {
    const normalized = (code || '').trim();
    if (!normalized) return '';

    const lower = normalized.toLowerCase();
    if (lower === 'unknown' || lower === 'auto') return '';

    const supported = SUPPORTED_LANGUAGES.find(language => language.code.toLowerCase() === lower);
    if (supported) return supported.name;

    return getLanguageName(normalized);
}

function formatLanguagePair(sourceCode: string | undefined, targetCode: string): string {
    const target = formatLanguageLabel(targetCode);
    if (!target) return 'Translated';

    const source = formatLanguageLabel(sourceCode);
    if (source && source !== target) return `${source} → ${target}`;

    return `Translated to ${target}`;
}

export function formatProviderWithModel(providerLabel: string, model: string | undefined): string {
    if (!providerLabel) return '';

    const trimmed = (model || '').trim();
    if (!trimmed) return providerLabel;

    const shortModel = trimmed.toLowerCase().startsWith(providerLabel.toLowerCase())
        ? trimmed.slice(providerLabel.length).replace(/^[\s._/-]+/, '')
        : trimmed;

    return shortModel ? `${providerLabel} (${shortModel})` : providerLabel;
}

export function buildTranslationNotification(
    translations: Array<{ wasTranslated?: boolean; source?: 'cache' | 'api' | 'user' | 'file'; apiProvider?: string; detectedLanguage?: string }>,
    trackUri: string | null,
    targetLang: string
): string | null {
    const translatedLines = translations.filter(t => t.wasTranslated === true);
    if (translatedLines.length === 0) return null;
    const userLineCount = translatedLines.filter(t => t.source === 'user').length;
    const fileLineCount = translatedLines.filter(t => t.source === 'file').length;

    const cacheEntry = trackUri ? getTrackCache(trackUri, targetLang) : null;
    const fromApi = translations.some(t => t.wasTranslated === true && t.source === 'api');
    const providerLabel = formatProviderName(translations.find(t => t.apiProvider)?.apiProvider || cacheEntry?.api);
    const detectedLanguage = translations.find(t => formatLanguageLabel(t.detectedLanguage))?.detectedLanguage;

    const parts: string[] = [formatLanguagePair(detectedLanguage || cacheEntry?.lang, targetLang)];

    if (userLineCount === translatedLines.length) {
        parts.push('Your translation');
        return parts.join(' · ');
    }
    if (fileLineCount + userLineCount === translatedLines.length) {
        parts.push('From the lyrics file');
        if (userLineCount > 0) parts.push(`${userLineCount} line${userLineCount === 1 ? '' : 's'} yours`);
        return parts.join(' · ');
    }
    if (fileLineCount > 0) {
        parts.push(`${fileLineCount} line${fileLineCount === 1 ? '' : 's'} from the lyrics file`);
    }
    if (userLineCount > 0) {
        parts.push(`${userLineCount} line${userLineCount === 1 ? '' : 's'} yours`);
    }

    if (!fromApi) {
        parts.push('Cached');
        if (providerLabel) parts.push(providerLabel);
        return parts.join(' · ');
    }

    const metrics = cacheEntry?.metrics;
    const provider = formatProviderWithModel(providerLabel, metrics?.model);
    if (provider) parts.push(provider);

    const duration = formatNotificationDuration(metrics?.durationMs);
    if (duration) parts.push(duration);

    const tokens = formatNotificationTokens(metrics?.totalTokens);
    if (tokens) parts.push(tokens);

    return parts.join(' · ');
}

function looseLatinSkeleton(text: string): string {
    return (text || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function resolveOverlayMode(): OverlayMode {
    if (
        state.overlayMode === 'interleaved' &&
        state.replaceScriptConversions &&
        isChineseScriptConversion(state.detectedLanguage, state.targetLanguage)
    ) {
        return 'replace';
    }
    return state.overlayMode;
}

function applyTranslations(lines: NodeListOf<Element>): number {
    const translationMapByIndex = new Map<number, string>();
    const lineTexts = Array.from(lines).map(line => extractLineText(line));
    const lineSources = resolveLineSources(lines, lineTexts);

    lines.forEach((line, index) => {
        const originalText = lineTexts[index];
        const matchKeys = buildMatchKeys(originalText);
        let translatedText = unlinkedTranslationFor(contentUnlinked, matchKeys, lineSources.get(index)?.occurrence ?? 0);
        if (!translatedText) {
            translatedText = state.translatedLyrics.get(originalText);
        }
        if (!translatedText) {
            translatedText = lookupWithKeys(contentTranslation, matchKeys);
        }
        if (!translatedText) {
            translatedText = state._translationsByIndex?.get(index);
        }
        if (!translatedText) return;
        if (translatedText === originalText) return;
        if (normalizeForComparison(translatedText) === normalizeForComparison(originalText)) return;
        const bothLatin = /^[\p{Script=Latin}\p{N}\s\p{P}]+$/u.test(originalText)
                       && /^[\p{Script=Latin}\p{N}\s\p{P}]+$/u.test(translatedText);
        if (bothLatin && looseLatinSkeleton(translatedText) === looseLatinSkeleton(originalText)) {
            return;
        }
        translationMapByIndex.set(index, translatedText);
    });

    const overlaySettings = {
        mode: resolveOverlayMode(),
        syncWordHighlight: state.syncWordHighlight,
        showRomanization: state.showRomanization,
        romanizationPosition: state.romanizationPosition,
        learningMode: isLearningActive()
    };

    if (!isOverlayActive()) {
        enableOverlay(overlaySettings);
    } else {
        updateOverlayConfig(overlaySettings);
    }
    if (state._qualityByIndex) {
        setQualityMetadata(state._qualityByIndex);
    }
    updateOverlayContent(translationMapByIndex);
    debug(`applyTranslations: matched ${translationMapByIndex.size}/${lines.length} DOM lines`);
    void translateBackgroundVocals();
    return translationMapByIndex.size;
}

function getBackgroundVocalLines(): Element[] {
    const docs: Document[] = [document];
    const pip = getPIPWindow();
    if (pip) docs.push(pip.document);
    for (const doc of docs) {
        const lines = doc.querySelectorAll('#SpicyLyricsPage .line.bg-line, .LyricsContent .line.bg-line');
        if (lines.length > 0) return Array.from(lines);
    }
    return [];
}

function resetBackgroundTranslations(): void {
    backgroundTranslation = new Map();
    backgroundAttempted = new Set();
    backgroundTrackUri = null;
    setBackgroundTranslationData(backgroundTranslation);
}

async function loadBackgroundOriginals(): Promise<Map<string, string>> {
    const originals = new Map<string, string>();
    try {
        const lyrics = await fetchLyricsFromAPI();
        lyrics?.lineData.forEach(line => line.backgroundVocals?.forEach(vocal => {
            const key = backgroundTranslationKey(vocal.text);
            if (key && !originals.has(key)) originals.set(key, vocal.text);
            const romanKey = backgroundTranslationKey(vocal.romanizedText);
            if (romanKey && !originals.has(romanKey)) originals.set(romanKey, vocal.text);
        }));
    } catch (err) {
        warn('Failed to read background vocals from the lyrics:', err);
    }
    return originals;
}

async function translateBackgroundVocals(): Promise<void> {
    if (!state.isEnabled || !state.translateBackgroundVocals || state.isTranslating || backgroundInFlight) return;

    const trackUri = getCurrentTrackUri();
    if (trackUri !== backgroundTrackUri) {
        resetBackgroundTranslations();
        backgroundTrackUri = trackUri;
    }

    const pending = new Map<string, string>();
    for (const line of getBackgroundVocalLines()) {
        const text = extractLineText(line).trim();
        const key = backgroundTranslationKey(text);
        if (!key || backgroundAttempted.has(key) || pending.has(key)) continue;
        if (/^[♪♫•\-–—\s]+$/.test(text)) continue;
        pending.set(key, text);
    }
    if (pending.size === 0) return;

    backgroundInFlight = true;
    try {
        const romanized = isRomanizationActive();
        const originals = await loadBackgroundOriginals();
        const keys: string[] = [];
        const sources: string[] = [];
        pending.forEach((domText, key) => {
            const source = originals.get(key) || (romanized ? '' : domText);
            if (!source && originals.size === 0) return;
            backgroundAttempted.add(key);
            if (!source) return;
            keys.push(key);
            sources.push(source);
        });
        if (sources.length === 0) return;

        const fileLines = trackUri && trackUri === fileTranslationUri ? fileTranslationLines : new Map<string, string>();
        const results = applyUserTranslations(
            applyUserTranslations(
                await translateUncoveredLines(sources, fileLines, trackUri || undefined, undefined, true),
                sources,
                fileLines,
                'file'
            ),
            sources,
            getUserTranslations(trackUri, state.targetLanguage)
        );
        if (trackUri !== getCurrentTrackUri() || trackUri !== backgroundTrackUri || !state.translateBackgroundVocals) return;

        let added = false;
        results.forEach((result, i) => {
            const translated = (result.translatedText || '').trim();
            if (!translated || isEchoedTranslation(translated, sources[i])) return;
            const handWritten = result.source === 'user' || result.source === 'file';
            if (!handWritten && translated.length > Math.max(40, sources[i].length * 6)) return;
            backgroundTranslation.set(keys[i], translated);
            added = true;
        });
        if (added) setBackgroundTranslationData(backgroundTranslation);
        debug(`translateBackgroundVocals: ${backgroundTranslation.size} background lines translated`);
    } catch (err) {
        warn('Failed to translate background vocals:', err);
        pending.forEach((_text, key) => backgroundAttempted.delete(key));
    } finally {
        backgroundInFlight = false;
    }
}

export function getBackgroundVocalTranslations(trackUri: string | null): Map<string, string> {
    return trackUri && trackUri === backgroundTrackUri ? new Map(backgroundTranslation) : new Map();
}

export function setBackgroundVocalTranslation(on: boolean): void {
    state.translateBackgroundVocals = on;
    if (!on) {
        resetBackgroundTranslations();
        return;
    }
    void translateBackgroundVocals();
}

function clearReapplyTimers(): void {
    for (const timer of reapplyTimers) {
        clearTimeout(timer);
    }
    reapplyTimers = [];
}

function reapplyTranslationsToCurrentLines(trackUri?: string | null): void {
    if (!state.isEnabled || state.isTranslating) return;
    if (trackUri && getCurrentTrackUri() !== trackUri) return;
    if (state.translatedLyrics.size === 0 && contentTranslation.size === 0) return;

    const lines = getLyricsLines();
    if (lines.length === 0) return;
    applyTranslations(lines);
}

const REAPPLY_DELAYS_MS = [60, 200, 500, 1000, 1800, 3000, 5000];

function scheduleTranslationReapply(trackUri: string | null): void {
    clearReapplyTimers();

    for (const delay of REAPPLY_DELAYS_MS) {
        reapplyTimers.push(setTimeout(() => reapplyTranslationsToCurrentLines(trackUri), delay));
    }
}

async function fillVisibleGaps(): Promise<void> {
    if (!state.isEnabled || state.isTranslating || fillGapsInFlight || gapFillSuppressed) return;
    if (isRomanizationActive()) return;
    if (coveredKeys.size === 0 && contentTranslation.size === 0) return;

    const lines = getLyricsLines();
    if (lines.length === 0) return;

    const missing: string[] = [];
    const missingKeys = new Set<string>();
    lines.forEach(line => {
        const text = extractLineText(line);
        if (!text || !text.trim()) return;
        if (/^[♪♫•\-–—\s]+$/.test(text.trim())) return;
        const key = normalizeMatchKey(text);
        if (!key || coveredKeys.has(key) || missingKeys.has(key)) return;
        missingKeys.add(key);
        missing.push(text);
    });

    if (missing.length === 0) return;

    debug(`fillVisibleGaps: ${missing.length} uncovered DOM lines, requesting translation`);
    const gapsStart = Date.now();

    fillGapsInFlight = true;
    try {
        const currentTrackUri = getCurrentTrackUri();
        const fileLinesForTrack = currentTrackUri && currentTrackUri === fileTranslationUri ? fileTranslationLines : new Map<string, string>();
        const results = applyUserTranslations(
            applyUserTranslations(
                await translateUncoveredLines(missing, fileLinesForTrack, currentTrackUri || undefined, state.detectedLanguage || undefined, true),
                missing,
                fileLinesForTrack,
                'file'
            ),
            missing,
            getUserTranslations(currentTrackUri, state.targetLanguage)
        );
        if (currentTrackUri && getCurrentTrackUri() !== currentTrackUri) return;

        let added = false;
        results.forEach((result, i) => {
            const source = missing[i];
            const key = normalizeMatchKey(source);
            if (!key) return;
            coveredKeys.add(key);
            const translated = result.translatedText;
            if (source.trim()) state.translatedLyrics.set(source, translated);
            contentTranslation.set(key, translated);
            if (result.wasTranslated) {
                contentQuality.set(key, {
                    source: result.source || 'api',
                    api: result.apiProvider || state.preferredApi,
                    detectedLanguage: state.detectedLanguage || result.detectedLanguage || undefined
                });
            }
            added = true;
        });

        if (added) {
            setTranslationContentData(contentTranslation);
            setQualityContentData(contentQuality);
            const fresh = getLyricsLines();
            if (fresh.length > 0) applyTranslations(fresh);
        }
        debug(`fillVisibleGaps: completed in ${Date.now() - gapsStart}ms`);
    } catch (err) {
        warn('Failed to fill visible translation gaps:', err);
    } finally {
        fillGapsInFlight = false;
    }
}

export function forgetCurrentTrackTranslations(): void {
    const trackUri = getCurrentTrackUri();
    const lines = new Set(state.translatedLyrics.keys());
    if (trackUri) {
        getTrackCache(trackUri, state.targetLanguage)?.sourceLines?.forEach(line => lines.add(line));
    }
    forgetCachedTranslations(trackUri, state.targetLanguage, Array.from(lines));
}

export function setCurrentTrackSourceLanguage(code: string | null): void {
    const trackUri = getCurrentTrackUri();
    if (!trackUri) return;
    setTrackSourceLanguage(trackUri, code);
    forgetCurrentTrackTranslations();
    forceRetranslate();
    scheduleFuriganaPass();
}

export function forceRetranslate(): void {
    lastSkippedTranslation = null;
    lastSkipNotifyKey = null;
    lastTranslatedRomanizationState = null;
    state.lastTranslatedSongUri = null;
    state.translatedLyrics.clear();
    state._translationsByIndex = undefined;
    state._qualityByIndex = undefined;

    removeTranslations();

    if (state.isEnabled) {
        translateCurrentLyrics();
    }
}

export function reapplyTranslations(): void {
    if (state.translatedLyrics.size === 0) return;

    const savedTranslations = new Map(state.translatedLyrics);
    const savedIndexMap = state._translationsByIndex ? new Map(state._translationsByIndex) : undefined;
    const savedQualityMap = state._qualityByIndex ? new Map(state._qualityByIndex) : undefined;
    const savedUri = state.lastTranslatedSongUri;

    removeTranslations();

    state.translatedLyrics = savedTranslations;
    state._translationsByIndex = savedIndexMap;
    state._qualityByIndex = savedQualityMap;
    state.lastTranslatedSongUri = savedUri;

    const lines = getLyricsLines();
    if (lines.length > 0) {
        applyTranslations(lines);
    }
}

export function removeTranslations(): void {
    clearReapplyTimers();
    if (isOverlayActive()) disableOverlay();

    contentTranslation = new Map();
    contentUnlinked = new Map();
    contentQuality = new Map();
    coveredKeys = new Set();
    setUnlinkedContentData(new Map());
    resetBackgroundTranslations();

    const docs = [document];
    const pip = getPIPWindow();
    if (pip) docs.push(pip.document);

    docs.forEach(doc => {
        doc.querySelectorAll('[data-slt-original-html]').forEach(el => {
            const original = (el as HTMLElement).dataset.sltOriginalHtml;
            if (original !== undefined) {
                el.innerHTML = original;
                delete (el as HTMLElement).dataset.sltOriginalHtml;
            }
        });

        doc.querySelectorAll('[data-slt-original-text]').forEach(el => {
            const original = (el as HTMLElement).dataset.sltOriginalText;
            if (original !== undefined) {
                el.textContent = original;
                delete (el as HTMLElement).dataset.sltOriginalText;
            }
        });

        doc.querySelectorAll('[data-slt-replaced-with]').forEach(el => {
            delete (el as HTMLElement).dataset.sltReplacedWith;
        });

        doc.querySelectorAll('.slt-replace-line').forEach(el => el.remove());
        doc.querySelectorAll('.slt-replace-hidden').forEach(el => el.classList.remove('slt-replace-hidden'));

        doc.querySelectorAll('.spicy-translation-container').forEach(el => el.remove());
        doc.querySelectorAll('.slt-interleaved-translation').forEach(el => el.remove());
        doc.querySelectorAll('.spicy-hidden-original').forEach(el => el.classList.remove('spicy-hidden-original'));
        doc.querySelectorAll('.spicy-translated').forEach(el => el.classList.remove('spicy-translated'));

        doc.querySelectorAll('.spicy-original-wrapper').forEach(wrapper => {
            const parent = wrapper.parentElement;
            if (parent) {
                const originalContent = wrapper.innerHTML;
                wrapper.remove();
                if (parent.innerHTML.trim() === '') parent.innerHTML = originalContent;
            }
        });
    });

    state.translatedLyrics.clear();
    state._translationsByIndex = undefined;
    state._qualityByIndex = undefined;
}

let localLyricsCheckInFlight = false;

async function retranslateIfLocalLyricsChanged(): Promise<boolean> {
    const trackUri = getCurrentTrackUri();
    if (localLyricsCheckInFlight || !trackUri) return false;
    localLyricsCheckInFlight = true;
    try {
        if (!(await hasLocalLyricsChanged(trackUri))) return false;
        if (!state.isEnabled || state.isTranslating || getCurrentTrackUri() !== trackUri) return false;
        debug('Spicy Lyrics local lyrics changed for the current track, translating again');
        state.lastTranslatedSongUri = null;
        removeTranslations();
        await translateCurrentLyrics();
        return true;
    } finally {
        localLyricsCheckInFlight = false;
    }
}

export function setupLyricsObserver(): void {
    if (lyricsObserver) {
        lyricsObserver.disconnect();
        lyricsObserver = null;
    }

    const lyricsContent = getLyricsContent();
    if (!lyricsContent) return;

    observedLyricsContent = lyricsContent;

    try {
        const hasLyricLineNode = (node: Node): boolean => {
            if (node.nodeType !== Node.ELEMENT_NODE) return false;
            const el = node as Element;
            return el.classList?.contains('line') || Boolean(el.querySelector?.('.line'));
        };

        lyricsObserver = new MutationObserver((mutations) => {
            if (!state.isEnabled || state.isTranslating) return;

            const hasNewContent = mutations.some(m =>
                m.type === 'childList' &&
                m.addedNodes.length > 0 &&
                Array.from(m.addedNodes).some(hasLyricLineNode)
            );

            if (!hasNewContent || state.isTranslating) return;

            const alreadyTranslated = state.translatedLyrics.size > 0 && state.lastTranslatedSongUri === getCurrentTrackUri();

            if (alreadyTranslated) {
                if (rerenderDebounceTimer) clearTimeout(rerenderDebounceTimer);
                rerenderDebounceTimer = setTimeout(() => {
                    rerenderDebounceTimer = null;
                    if (state.isTranslating) return;
                    void retranslateIfLocalLyricsChanged().then(retranslated => {
                        if (retranslated || state.isTranslating) return;
                        const lines = getLyricsLines();
                        if (lines.length > 0) applyTranslations(lines);
                        void fillVisibleGaps();
                    });
                }, 200);
            } else if (state.autoTranslate) {
                if (translateDebounceTimer) clearTimeout(translateDebounceTimer);
                translateDebounceTimer = setTimeout(() => {
                    translateDebounceTimer = null;
                    if (!state.isTranslating) {
                         if (!state.isEnabled) {
                            state.isEnabled = true;
                            storage.set('translation-enabled', 'true');
                            updateButtonState();
                         }
                         translateCurrentLyrics();
                    }
                }, 500);
            }
        });

        lyricsObserver.observe(lyricsContent, {
            childList: true,
            subtree: true
        });
    } catch (e) {
        warn('Failed to setup Lyrics observer:', e);
    }
}

export async function onSpicyLyricsOpen(): Promise<void> {
    let viewControls = await waitForElement('#SpicyLyricsPage .ViewControls', 3000);
    if (!viewControls && isSidebarLyricsActive()) {
        viewControls = await waitForElement('#SpicyLyricsNPVCard #SpicyLyricsPage .ViewControls, :is(.Root__right-sidebar, #Desktop_PanelContainer_Id) #SpicyLyricsPage .ViewControls', 2000);
    }
    if (!viewControls) viewControls = await waitForElement('.ViewControls', 2000);

    if (viewControls) insertTranslateButton();
    resumeActiveSync();
    setupLyricsObserver();
    setupRomanizationWatcher();

    const pipWindow = getPIPWindow();
    if (pipWindow) {
        setTimeout(() => {
            insertTranslateButtonIntoDocument(pipWindow.document);
            syncLearningButtonInDocument(pipWindow.document);
        }, 500);
    }

    if (state.isEnabled) {
        updateButtonState();
        state.lastTranslatedSongUri = null;
        waitForLyricsAndTranslate(50, 250);
    } else if (state.autoTranslate) {
        state.isEnabled = true;
        storage.set('translation-enabled', 'true');
        updateButtonState();
        waitForLyricsAndTranslate(50, 250);
    }
}

export function onSpicyLyricsClose(): void {
    if (translateDebounceTimer) {
        clearTimeout(translateDebounceTimer);
        translateDebounceTimer = null;
    }
    if (rerenderDebounceTimer) {
        clearTimeout(rerenderDebounceTimer);
        rerenderDebounceTimer = null;
    }
    clearReapplyTimers();
    pauseActiveSync();
    state.isTranslating = false;
    if (lyricsObserver) {
        lyricsObserver.disconnect();
        lyricsObserver = null;
    }
    observedLyricsContent = null;
    lastKnownRomanizationState = null;
    lastKnownRomanizedRows = null;
    lastTranslatedRomanizationState = null;
    cleanupRomanizationWatcher();
}

function setupRomanizationWatcher(): void {
    cleanupRomanizationWatcher();

    const handler = () => {
        if (spicyRomanizationDisplay() === 'underLine') {
            setTimeout(() => {
                lastKnownRomanizedRows = romanizedRowsKey();
                reapplyTranslationsToCurrentLines();
            }, 60);
            return;
        }
        setTimeout(async () => {
            if (state.isEnabled) {
                for (let i = 0; i < 20 && state.isTranslating; i++) {
                    await new Promise(resolve => setTimeout(resolve, 300));
                }

                removeTranslations();
                setupLyricsObserver();
                state.lastTranslatedSongUri = null;
                await waitForLyricsAndTranslate(40, 250);
            }
        }, 1200);
    };

    const btn = document.querySelector('#RomanizationToggle');
    if (btn) {
        btn.addEventListener('click', handler);
        romanizationToggleListener = handler;
        romanizationToggleButton = btn;
    }
}

function cleanupRomanizationWatcher(): void {
    if (romanizationToggleListener) {
        if (romanizationToggleButton) {
            romanizationToggleButton.removeEventListener('click', romanizationToggleListener);
        }
        romanizationToggleListener = null;
        romanizationToggleButton = null;
    }
}

const requestedBreakdowns = new Set<string>();
const failedBreakdowns = new Map<string, number>();
const BREAKDOWN_RETRY_MS = 60000;

const BREAKDOWN_PREFETCH_TRIGGER = 3;

function breakdownRequestKey(sourceText: string): string {
    return `${state.targetLanguage}:${sourceText}`;
}

function needsBreakdown(sourceText: string): boolean {
    if (getCachedWordBreakdown(sourceText, state.targetLanguage)) return false;
    const key = breakdownRequestKey(sourceText);
    if (requestedBreakdowns.has(key)) return false;
    const failedAt = failedBreakdowns.get(key);
    return !failedAt || Date.now() - failedAt >= BREAKDOWN_RETRY_MS;
}

function requestBreakdown(sourceText: string, force: boolean = false): Promise<boolean> {
    if (getCachedWordBreakdown(sourceText, state.targetLanguage)) return Promise.resolve(true);
    const key = breakdownRequestKey(sourceText);
    if (!force && !needsBreakdown(sourceText)) return Promise.resolve(false);

    requestedBreakdowns.add(key);
    const trackUri = getCurrentTrackUri();

    return fetchWordBreakdown(sourceText, state.detectedLanguage || undefined, state.targetLanguage)
        .then(tokens => {
            if (!tokens) {
                failedBreakdowns.set(key, Date.now());
                return false;
            }
            failedBreakdowns.delete(key);
            if (getCurrentTrackUri() === trackUri) invalidateLearningRow();
            return true;
        })
        .catch(() => {
            failedBreakdowns.set(key, Date.now());
            return false;
        })
        .finally(() => {
            requestedBreakdowns.delete(key);
        });
}

function isBreakdownOnDemand(): boolean {
    return state.learningBreakdownMode === 'on-demand';
}

function registerBreakdownLookup(): void {
    setBreakdownLookup((sourceText: string) => {
        if (!isLearningActive()) return null;
        setLearningTargetLanguage(state.targetLanguage);
        setLearningSourceLanguage(state.detectedLanguage || '');
        setLearningOnDemand(isBreakdownOnDemand() && providerSupportsWordBreakdown(), normalizeHotkey(state.breakdownHotkey));

        const cached = getCachedWordBreakdown(sourceText, state.targetLanguage);
        if (cached) return cached;

        if (!providerSupportsWordBreakdown() || isBreakdownOnDemand()) return null;

        void requestBreakdown(sourceText);
        return null;
    });

    setBreakdownPrefetch((sourceTexts: string[]) => {
        if (!isLearningActive() || isBreakdownOnDemand() || !providerSupportsWordBreakdown()) return;
        const dueSoon = sourceTexts.slice(0, BREAKDOWN_PREFETCH_TRIGGER).some(needsBreakdown);
        if (!dueSoon) return;
        for (const sourceText of sourceTexts) {
            if (needsBreakdown(sourceText)) void requestBreakdown(sourceText);
        }
    });

    setBreakdownRequest((sourceText: string) => {
        if (!isLearningActive() || !providerSupportsWordBreakdown()) return Promise.resolve(false);
        return requestBreakdown(sourceText, true);
    });
}

export function setupViewModeObserver(): void {
    registerBreakdownLookup();
    if (viewModeIntervalId) clearInterval(viewModeIntervalId);

    viewModeIntervalId = setInterval(() => {
        const isOpen = isSpicyLyricsOpen();
        if (isOpen) {
            if (!document.querySelector('#TranslateToggle')) {
                insertTranslateButton();
            } else {
                syncLearningButton();
            }

            if (romanizationToggleButton && !romanizationToggleButton.isConnected) {
                romanizationToggleListener = null;
                romanizationToggleButton = null;
            }

            if (!romanizationToggleListener && document.querySelector('#RomanizationToggle')) {
                setupRomanizationWatcher();
            }

            const observedContentReplaced = Boolean(observedLyricsContent && !observedLyricsContent.isConnected);
            if (observedContentReplaced) {
                if (lyricsObserver) {
                    lyricsObserver.disconnect();
                    lyricsObserver = null;
                }
                observedLyricsContent = null;
            }
            if (!lyricsObserver && state.isEnabled) {
                setupLyricsObserver();
                if (observedContentReplaced) {
                    void retranslateIfLocalLyricsChanged().then(retranslated => {
                        if (!retranslated) reapplyTranslationsToCurrentLines();
                    });
                }
            }

            const currentRomanization = isRomanizationActive();
            if (lastKnownRomanizationState !== null && currentRomanization !== lastKnownRomanizationState) {
                if (state.isEnabled) {
                    if (!state.isTranslating) {
                        removeTranslations();
                        setupLyricsObserver();
                        state.lastTranslatedSongUri = null;
                        waitForLyricsAndTranslate(40, 250);
                    }
                }
            }
            lastKnownRomanizationState = currentRomanization;

            const romanizedRows = romanizedRowsKey();
            if (lastKnownRomanizedRows !== null && romanizedRows !== lastKnownRomanizedRows) {
                reapplyTranslationsToCurrentLines();
            }
            lastKnownRomanizedRows = romanizedRows;

            const pipWindow = getPIPWindow();
            if (pipWindow && !pipWindow.document.querySelector('#TranslateToggle')) {
                insertTranslateButtonIntoDocument(pipWindow.document);
            }
            if (pipWindow) syncLearningButtonInDocument(pipWindow.document);
        }
    }, 2000);
}
