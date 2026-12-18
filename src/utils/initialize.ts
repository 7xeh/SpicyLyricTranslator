import { state, refreshTargetLanguage } from './state';
import { storage } from './storage';
import { setFuriganaEnabled } from './furiganaOverlay';
import { setPreferredApi, clearTranslationCache, getCacheStats, getCachedTranslations, deleteCachedTranslation } from './translator';
import { clearLyricsCache } from './lyricsFetcher';
import { getCurrentTrackUri } from './trackCache';
import { injectStyles } from '../styles/main';
import { registerSettings } from './settings';
import { initConnectionIndicator, getConnectionState, refreshConnection, setConnectionIndicatorHidden } from './connectivity';
import { startUpdateChecker, checkForUpdates, getUpdateInfo, VERSION, showPostUpdateChangelog } from './updater';
import { setDebugMode, isDebugEnabled } from './debug';

import {
    translateCurrentLyrics,
    removeTranslations,
    handleTranslateToggle,
    isSpicyLyricsOpen,
    onSpicyLyricsOpen,
    onSpicyLyricsClose,
    waitForLyricsAndTranslate,
    getLyricsFirstLineText,
    updateButtonState,
    setupViewModeObserver
} from './core';
import { attachShortcuts } from './shortcuts';

let initialized = false;

export async function initialize(): Promise<void> {
    if (initialized) return;
    while (typeof Spicetify === 'undefined' || !Spicetify.Platform) {
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    initialized = true;

    setPreferredApi(state.preferredApi, state.customApiUrl, {
        customApiKey: state.customApiKey,
        customApiFormat: state.customApiFormat,
        customApiModel: state.customApiModel,
        libreTranslateApiUrl: state.libreTranslateApiUrl,
        libreTranslateApiKey: state.libreTranslateApiKey,
        deeplApiKey: state.deeplApiKey,
        openaiApiKey: state.openaiApiKey,
        openaiModel: state.openaiModel,
        geminiApiKey: state.geminiApiKey,
        geminiModel: state.geminiModel,
        geminiTemperature: state.geminiTemperature,
        geminiThinkingLevel: state.geminiThinkingLevel,
        translationInstructions: state.translationInstructions,
        grokApiKey: state.grokApiKey,
        grokModel: state.grokModel,
        anthropicApiKey: state.anthropicApiKey,
        anthropicModel: state.anthropicModel,
        maxParallelChunks: state.maxParallelChunks
    });
    injectStyles();
    setConnectionIndicatorHidden(!state.showConnectionIndicator);
    setFuriganaEnabled(state.showFurigana);
    initConnectionIndicator();

    await registerSettings();

    startUpdateChecker(30 * 60 * 1000);
    attachShortcuts();

    showPostUpdateChangelog().catch(() => {});

    let wasSpicyLyricsOpen = false;
    const observer = new MutationObserver((mutations) => {
        const isOpen = isSpicyLyricsOpen();
        if (isOpen && !wasSpicyLyricsOpen) {
            wasSpicyLyricsOpen = true;
            onSpicyLyricsOpen();
        } else if (!isOpen && wasSpicyLyricsOpen) {
            wasSpicyLyricsOpen = false;
            onSpicyLyricsClose();
        }
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });

    setupViewModeObserver();
    let lastPlayerTrackUri = getCurrentTrackUri();

    if (Spicetify.Player?.addEventListener) {
        Spicetify.Player.addEventListener('songchange', () => {
            const previousFirstLine = getLyricsFirstLineText();
            const previousTrackUri = lastPlayerTrackUri;
            lastPlayerTrackUri = getCurrentTrackUri();
            setTimeout(() => {
                lastPlayerTrackUri = getCurrentTrackUri();
            }, 1200);
            state.isTranslating = false;
            state.translatedLyrics.clear();
            state._translationsByIndex = undefined;
            state._qualityByIndex = undefined;
            state.detectedLanguage = null;
            state.lastTranslatedSongUri = null;
            clearLyricsCache();
            removeTranslations();

            if (state.isEnabled || state.autoTranslate) {
                if (!state.isEnabled) {
                    state.isEnabled = true;
                    storage.set('translation-enabled', 'true');
                    updateButtonState();
                }
                waitForLyricsAndTranslate(60, 250, previousFirstLine, previousTrackUri);
            }
        });
    }

    (window as any).SpicyLyricTranslator = {
        enable: () => {
            state.isEnabled = true;
            storage.set('translation-enabled', 'true');
            translateCurrentLyrics();
        },
        disable: () => {
            state.isEnabled = false;
            storage.set('translation-enabled', 'false');
            removeTranslations();
        },
        toggle: () => {
            if (isSpicyLyricsOpen()) handleTranslateToggle();
        },
        setLanguage: (lang: string) => {
            storage.set('target-language', lang);
            refreshTargetLanguage();
        },
        translate: translateCurrentLyrics,
        clearCache: clearTranslationCache,
        getCacheStats: getCacheStats,
        getCachedTranslations: getCachedTranslations,
        deleteCachedTranslation: deleteCachedTranslation,
        getState: () => ({ ...state }),
        setDebugMode,
        isDebugEnabled,
        checkForUpdates: () => checkForUpdates({ trigger: 'manual' }),
        getUpdateInfo: getUpdateInfo,
        version: VERSION,
        connectivity: {
            getState: getConnectionState,
            refresh: refreshConnection
        }
    };

}
