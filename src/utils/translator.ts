import storage from './storage';
import { warn, error as logError } from './debug';
import {
    getTrackCache,
    setTrackCache,
    clearAllTrackCache,
    getTrackCacheStats,
    getAllCachedTracks,
    deleteTrackCache,
    getCurrentTrackUri,
    getCurrentTrackMeta
} from './trackCache';
import type { TrackCacheMetrics } from './trackCache';
import { detectLanguageHeuristic, isSameLanguage, normalizeLanguageCode, detectChineseScript, refineChineseLanguageCode, isLikelyNonTargetLine, CYRILLIC_LANGUAGE_CODES } from './languageDetection';
import { buildBreakdownPrompt, buildBatchBreakdownPrompt, parseModelBreakdown, parseModelBreakdownBatch, breakdownCacheKey, segmentSourceText, BreakdownToken } from './wordBreakdown';
import { DEFAULT_MODELS, resolveModelId } from './modelCatalog';

export interface TranslationResult {
    originalText: string;
    translatedText: string;
    detectedLanguage?: string;
    targetLanguage: string;
    wasTranslated?: boolean;
    source?: 'cache' | 'api' | 'user' | 'file';
    apiProvider?: string;
}

export interface TranslationCache {
    [key: string]: {
        translation: string;
        timestamp: number;
        api?: string;
    };
}

export type ApiPreference = 'google' | 'libretranslate' | 'deepl' | 'openai' | 'gemini' | 'grok' | 'anthropic' | 'custom';
export type CustomApiFormat = 'generic' | 'libretranslate' | 'openai' | 'gemini' | 'deepl';
export type GeminiThinkingLevel = 'default' | 'minimal' | 'low' | 'medium' | 'high';
export const GEMINI_THINKING_LEVELS: GeminiThinkingLevel[] = ['default', 'minimal', 'low', 'medium', 'high'];
export const MAX_TRANSLATION_INSTRUCTIONS_LENGTH = 2000;

const DEFAULT_OPENAI_MODEL = DEFAULT_MODELS.openai;
const DEFAULT_GEMINI_MODEL = DEFAULT_MODELS.gemini;
const DEFAULT_GROK_MODEL = DEFAULT_MODELS.grok;
const DEFAULT_ANTHROPIC_MODEL = DEFAULT_MODELS.anthropic;
const DEFAULT_LIBRETRANSLATE_URL = 'https://libretranslate.com/translate';
const DEFAULT_PARALLEL_CHUNKS = 4;

let preferredApi: ApiPreference = 'google';
let customApiUrl: string = '';
let customApiKey: string = '';
let customApiFormat: CustomApiFormat = 'generic';
let customApiModel: string = '';
let libreTranslateApiUrl: string = DEFAULT_LIBRETRANSLATE_URL;
let libreTranslateApiKey: string = '';
let deeplApiKey: string = '';
let openaiApiKey: string = '';
let openaiModel: string = DEFAULT_OPENAI_MODEL;
let geminiApiKey: string = '';
let geminiModel: string = DEFAULT_GEMINI_MODEL;
let geminiTemperature: number = 0.3;
let geminiThinkingLevel: GeminiThinkingLevel = 'default';
let translationInstructions: string = '';
let grokApiKey: string = '';
let grokModel: string = DEFAULT_GROK_MODEL;
let anthropicApiKey: string = '';
let anthropicModel: string = DEFAULT_ANTHROPIC_MODEL;
let maxParallelChunks: number = DEFAULT_PARALLEL_CHUNKS;

const RATE_LIMIT = {
    minDelayMs: 100,
    maxDelayMs: 2000,
    overloadDelayMs: 1000,
    maxRetries: 3,
    backoffMultiplier: 2
};

let lastApiCallTime = 0;

interface MetricsSession {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    apiCalls: number;
}

let activeMetricsSession: MetricsSession | null = null;

function beginMetricsSession(): MetricsSession {
    activeMetricsSession = { inputTokens: 0, outputTokens: 0, totalTokens: 0, apiCalls: 0 };
    return activeMetricsSession;
}

function endMetricsSession(session: MetricsSession): void {
    if (activeMetricsSession === session) {
        activeMetricsSession = null;
    }
}

interface SongContext {
    title: string;
    artist?: string;
}

const SONG_CONTEXT_MAX_LENGTH = 120;

let activeSongContext: SongContext | null = null;

function cleanSongMetadata(value: string | undefined): string {
    return (value || '')
        .replace(/[\u0000-\u001F\u007F"]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, SONG_CONTEXT_MAX_LENGTH);
}

function resolveSongContext(trackUri: string | undefined, targetLang: string): SongContext | null {
    const currentUri = getCurrentTrackUri();
    const meta = !trackUri || trackUri === currentUri
        ? getCurrentTrackMeta()
        : getTrackCache(trackUri, targetLang) || {};
    const title = cleanSongMetadata(meta.trackName);
    if (!title) return null;
    const artist = cleanSongMetadata(meta.artistName);
    return artist ? { title, artist } : { title };
}

function buildSongContextNote(): string {
    if (!activeSongContext) return '';
    const song = activeSongContext.artist
        ? `"${activeSongContext.title}" by ${activeSongContext.artist}`
        : `"${activeSongContext.title}"`;
    return ` The lyrics are from the song ${song}. Use this only as context, for example to recognize names, characters and references, and keep names as names. Do not translate or output the title or artist, and never output lyrics of the song that are not in the given text.`;
}

export function normalizeTranslationInstructions(value: string | undefined): string {
    return (value || '')
        .replace(/\r\n?/g, '\n')
        .replace(/[\u0000-\u0008\u000B-\u001F\u007F]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .slice(0, MAX_TRANSLATION_INSTRUCTIONS_LENGTH)
        .trim();
}

function buildUserInstructionsNote(): string {
    if (!translationInstructions) return '';
    return `\nExtra instructions from the listener. Follow them for word choice, tone and style, but still output only the translation with exactly one output line per input line:\n${translationInstructions}`;
}

function buildLyricsTranslationInstruction(langName: string): string {
    return `You are a song lyrics translator. Translate the given lyrics to ${langName}. Output ONLY the translated text, nothing else. Translate only the text you are given, even if it is a single word, and never add lines or lyrics that are not in it. Preserve line breaks. Keep the poetic feel and rhythm where possible.${buildSongContextNote()}${buildUserInstructionsNote()}`;
}

function recordApiUsage(usage: { input?: number; output?: number; total?: number } | null | undefined): void {
    if (!activeMetricsSession) return;
    activeMetricsSession.apiCalls += 1;
    if (!usage) return;
    if (typeof usage.input === 'number') activeMetricsSession.inputTokens += usage.input;
    if (typeof usage.output === 'number') activeMetricsSession.outputTokens += usage.output;
    if (typeof usage.total === 'number') {
        activeMetricsSession.totalTokens += usage.total;
    } else if (typeof usage.input === 'number' || typeof usage.output === 'number') {
        activeMetricsSession.totalTokens += (usage.input || 0) + (usage.output || 0);
    }
}

function extractOpenAIUsage(data: any): { input?: number; output?: number; total?: number } | null {
    const usage = data?.usage;
    if (!usage || typeof usage !== 'object') return null;
    return {
        input: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : undefined,
        output: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : undefined,
        total: typeof usage.total_tokens === 'number' ? usage.total_tokens : undefined
    };
}

function extractGeminiUsage(data: any): { input?: number; output?: number; total?: number } | null {
    const usage = data?.usageMetadata;
    if (!usage || typeof usage !== 'object') return null;
    return {
        input: typeof usage.promptTokenCount === 'number' ? usage.promptTokenCount : undefined,
        output: typeof usage.candidatesTokenCount === 'number' ? usage.candidatesTokenCount : undefined,
        total: typeof usage.totalTokenCount === 'number' ? usage.totalTokenCount : undefined
    };
}

function extractAnthropicUsage(data: any): { input?: number; output?: number; total?: number } | null {
    const usage = data?.usage;
    if (!usage || typeof usage !== 'object') return null;
    const input = typeof usage.input_tokens === 'number' ? usage.input_tokens : undefined;
    const output = typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined;
    if (input === undefined && output === undefined) return null;
    return { input, output };
}

function getActiveModelName(): string | undefined {
    switch (preferredApi) {
        case 'gemini':
            return geminiModel || undefined;
        case 'openai':
            return openaiModel || undefined;
        case 'grok':
            return grokModel || undefined;
        case 'anthropic':
            return anthropicModel || undefined;
        case 'custom':
            return customApiModel || undefined;
        default:
            return undefined;
    }
}

const BATCH_SEPARATOR = ' ||| ';
const BATCH_SEPARATOR_REGEX = /\s*\|\|\|\s*/g;
const BATCH_MARKER_PREFIX = '[[SLT_BATCH_';
const BATCH_CHUNK_SIZE = 6;
const MAX_PARALLEL_CHUNKS = 6;
const PARALLEL_CHUNK_MIN_LINES = 12;
const PARALLEL_TARGET_LINES_PER_CHUNK = 8;
const NON_LATIN_SEGMENT_REGEX = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Devanagari}\p{Script=Greek}]+)/gu;
const SPICETIFY_CORS_PROXY_BASE = 'https://cors-proxy.spicetify.app/';
const DEEPL_MAX_TEXTS_PER_REQUEST = 50;
const DEEPL_FREE_BASE_URL = 'https://api-free.deepl.com';
const DEEPL_PRO_BASE_URL = 'https://api.deepl.com';

function normalizeSourceLineForFingerprint(line: string): string {
    return (line || '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

function computeSourceLyricsFingerprint(lines: string[]): string {
    let hash = 2166136261;

    for (const rawLine of lines) {
        const line = normalizeSourceLineForFingerprint(rawLine);
        const value = `${line}\u241E`;

        for (let i = 0; i < value.length; i++) {
            hash ^= value.charCodeAt(i);
            hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
        }
    }

    return `${lines.length}:${(hash >>> 0).toString(36)}`;
}

function hasMixedLatinAndNonLatin(text: string): boolean {
    if (!text) return false;
    const hasLatin = /[A-Za-z]/.test(text);
    const hasNonLatin = NON_LATIN_SEGMENT_REGEX.test(text);
    NON_LATIN_SEGMENT_REGEX.lastIndex = 0;
    return hasLatin && hasNonLatin;
}

function normalizeComparisonText(value: string): string {
    return (value || '')
        .toLowerCase()
        .replace(/[\u200B\u2060\uFEFF]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function getLatinSkeleton(text: string): string {
    return normalizeComparisonText(
        (text || '')
            .replace(NON_LATIN_SEGMENT_REGEX, ' ')
            .replace(/\s+/g, ' ')
            .trim()
    );
}

function isSuspiciousMixedLineTranslation(source: string, translated: string): boolean {
    if (!hasMixedLatinAndNonLatin(source)) return false;

    const translatedNorm = normalizeComparisonText(translated);
    const latinSkeleton = getLatinSkeleton(source);

    if (!translatedNorm || !latinSkeleton) return false;

    return translatedNorm === latinSkeleton;
}

async function repairMixedLineTranslation(source: string, translated: string, targetLang: string): Promise<string> {
    if (!isSuspiciousMixedLineTranslation(source, translated)) {
        return translated;
    }

    const segments = Array.from((source || '').matchAll(NON_LATIN_SEGMENT_REGEX)).map(match => match[0]);
    if (segments.length === 0) {
        return translated;
    }

    let repaired = source;
    for (const segment of segments) {
        if (!segment || segment.trim().length === 0) continue;
        try {
            const segmentResult = await translateText(segment, targetLang);
            const replacement = normalizeTranslatedLine(segmentResult.translatedText || '').trim();
            if (replacement) {
                repaired = repaired.replace(segment, ` ${replacement} `);
            }
        } catch {
        }
    }

    const normalizedRepaired = normalizeTranslatedLine(repaired || '').trim();
    if (!normalizedRepaired || normalizedRepaired === source.trim()) {
        return translated;
    }

    return normalizedRepaired;
}

const NON_LATIN_SCRIPT_LANGUAGES = new Set(['ja', 'zh', 'ko', 'ar', 'he', 'ru', 'th', 'hi', 'el', 'fa', 'ur', 'bn', 'ta', 'te', 'kn', 'ml', 'gu', 'pa', 'or', 'si', 'my', 'km', 'lo', 'ka', 'am', 'yi', 'ug', 'mr', 'ne', 'sa', 'as']);
const NON_LATIN_LETTER_REGEX = /(?!\p{Script=Latin})\p{L}/u;

function targetLangIsLatinScript(targetLang: string): boolean {
    const base = (targetLang || '').toLowerCase().split(/[-_]/)[0];
    return !NON_LATIN_SCRIPT_LANGUAGES.has(base);
}

function isLatinOnlyText(lines: string | string[]): boolean {
    const texts = Array.isArray(lines) ? lines : [lines];
    return texts.some(text => /\p{Script=Latin}/u.test(text || '')) && !texts.some(text => NON_LATIN_LETTER_REGEX.test(text || ''));
}

export function resolveGoogleSourceLang(text: string, sourceLang?: string): string {
    const sl = normalizeSourceLangHint(sourceLang);
    if (sl !== 'auto' && !targetLangIsLatinScript(sl) && isLatinOnlyText(text)) {
        return 'auto';
    }
    return sl;
}

function isRomanizedTextUnderNonLatinLang(lang: string | undefined, lines: string[]): boolean {
    if (!lang || lang === 'auto' || lang === 'unknown' || lang === 'mixed' || /-latn$/i.test(lang)) return false;
    return !targetLangIsLatinScript(lang) && isLatinOnlyText(lines);
}

function markRomanizedTrackLang(lang: string, lines: string[]): string {
    return isRomanizedTextUnderNonLatinLang(lang, lines) ? `${lang.toLowerCase().split(/[-_]/)[0]}-latn` : lang;
}

function sourceHasNonLatinScript(text: string): boolean {
    if (!text) return false;
    const hit = NON_LATIN_SEGMENT_REGEX.test(text);
    NON_LATIN_SEGMENT_REGEX.lastIndex = 0;
    return hit;
}

function shouldInvalidateIdentityTranslation(source: string, targetLang: string): boolean {
    if (!source) return false;
    const detected = detectLanguageHeuristic(source);
    if (detected && detected.confidence >= 0.6 && !isSameLanguage(detected.code, targetLang)) {
        return true;
    }
    if (sourceHasNonLatinScript(source) && targetLangIsLatinScript(targetLang)) {
        return true;
    }
    return isLikelyNonTargetLine(source, targetLang);
}

function getConfidentLineLanguage(text: string): string | undefined {
    const detected = detectLanguageHeuristic(text);
    return detected && detected.confidence >= 0.6 ? detected.code : undefined;
}

function getConfidentLineLanguages(lines: string[]): Set<string> {
    const languages = new Set<string>();
    const cyrillicCounts = new Map<string, number>();

    for (const line of lines) {
        const lang = getConfidentLineLanguage(line);
        if (!lang) continue;
        const normalized = normalizeLanguageCode(lang);
        if (normalized === 'zh-hani') continue;
        if (CYRILLIC_LANGUAGE_CODES.has(normalized)) {
            cyrillicCounts.set(normalized, (cyrillicCounts.get(normalized) || 0) + 1);
            continue;
        }
        languages.add(normalized);
    }

    const dominantCyrillic = Array.from(cyrillicCounts.entries())
        .sort((a, b) => Number(b[0] !== 'ru') - Number(a[0] !== 'ru') || b[1] - a[1])[0];
    if (dominantCyrillic) languages.add(dominantCyrillic[0]);

    return languages;
}

function isCyrillicLanguage(code: string | undefined): boolean {
    return Boolean(code) && CYRILLIC_LANGUAGE_CODES.has(normalizeLanguageCode(code));
}

function getLineSourceLangHint(text: string, targetLang: string, fallbackSourceLang?: string, mixedSourceTrack: boolean = false): string | undefined {
    const lineLang = getConfidentLineLanguage(text);
    if (lineLang && isCyrillicLanguage(lineLang) && isCyrillicLanguage(fallbackSourceLang) && !isSameLanguage(fallbackSourceLang!, targetLang)) {
        return fallbackSourceLang;
    }
    if (lineLang) {
        return lineLang;
    }

    if (mixedSourceTrack) {
        return undefined;
    }

    if (fallbackSourceLang && fallbackSourceLang !== 'auto' && fallbackSourceLang !== 'unknown' && !isSameLanguage(fallbackSourceLang, targetLang)) {
        return fallbackSourceLang;
    }

    return undefined;
}

function looksLikeMarkerDebris(text: string): boolean {
    if (!text) return false;
    if (/\[\[\s*SLT/i.test(text)) return true;
    if (/\bSLT[_\s-]*BATCH\b/i.test(text)) return true;
    if (/\]\]/.test(text) && /\b\d+\b/.test(text) && text.length < 60) return true;
    if (/^\s*[A-Za-z]{2,}_\d+\s*\]?\]?/.test(text)) return true;
    return false;
}

const INTERJECTION_TOKEN_RE = /^(?:o+h+|o{2,}h*|a+h+|a{2,}h*|u+h+|uh|h?m{2,}|hm+|e+h+|wh?o+a+h?|wo{2,}h*|woh+|ay{2,}|ha(?:ha)+|la|na|da|doo)$/;

export function isInterjectionLine(text: string): boolean {
    const tokens = (text || '')
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[\u200B\u2060\uFEFF]/g, ' ')
        .replace(/[\s,.!?¡¿…~'"“”‘’()\[\]\-–—:;*]+/g, ' ')
        .trim()
        .split(' ')
        .filter(Boolean);
    return tokens.length > 0 && tokens.every(token => INTERJECTION_TOKEN_RE.test(token));
}

const WIDE_SCRIPT_RE = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\u1100-\u11FF]/;

export function isRunawayTranslation(source: string, translated: string): boolean {
    const sourceLength = (source || '').trim().length;
    const translatedLength = (translated || '').trim().length;
    if (!sourceLength || !translatedLength) return false;
    const factor = WIDE_SCRIPT_RE.test(source) ? 12 : 6;
    return translatedLength > Math.max(120, sourceLength * factor);
}

function shouldInvalidateTrackCacheForMixedContent(
    sourceLines: string[],
    cachedTranslatedLines: string[],
    targetLang: string
): boolean {
    if (sourceLines.length === 0 || cachedTranslatedLines.length !== sourceLines.length) {
        return true;
    }

    let suspiciousUnchanged = 0;
    let suspiciousDebris = 0;

    for (let i = 0; i < sourceLines.length; i++) {
        const sourceLine = normalizeSourceLineForFingerprint(sourceLines[i]);
        const translatedLine = normalizeSourceLineForFingerprint(cachedTranslatedLines[i] || '');
        const rawTranslated = cachedTranslatedLines[i] || '';

        if (looksLikeMarkerDebris(rawTranslated) || isRunawayTranslation(sourceLines[i], rawTranslated)) {
            suspiciousDebris++;
        }

        if (!sourceLine || sourceLine.length < 3) {
            continue;
        }

        if (sourceLine !== translatedLine) {
            continue;
        }

        if (shouldInvalidateIdentityTranslation(sourceLines[i], targetLang)) {
            suspiciousUnchanged++;
        }
    }

    return suspiciousUnchanged >= 1 || suspiciousDebris >= 1;
}

function isUsableSourceLangHint(sourceLang: string | undefined): sourceLang is string {
    if (!sourceLang) return false;
    const normalized = sourceLang.toLowerCase().trim();
    return normalized !== '' && normalized !== 'auto' && normalized !== 'unknown' && normalized !== 'mixed';
}

function hasMeaningfulTranslationDifference(
    source: string,
    translated: string,
    targetLang: string,
    knownSourceLang?: string
): boolean {
    const sourceNorm = normalizeComparisonText(source);
    const translatedNorm = normalizeComparisonText(translated);

    if (!sourceNorm || !translatedNorm || sourceNorm === translatedNorm) {
        return false;
    }

    if (sourceHasNonLatinScript(source) && targetLangIsLatinScript(targetLang)) {
        return true;
    }

    if (isUsableSourceLangHint(knownSourceLang) && !isSameLanguage(knownSourceLang, targetLang)) {
        return true;
    }

    const detected = detectLanguageHeuristic(source);
    if (detected && detected.confidence >= 0.6) {
        return !isSameLanguage(detected.code, targetLang);
    }

    return isLikelyNonTargetLine(source, targetLang);
}

function shouldInvalidateSameLanguageTrackCache(
    sourceLang: string | undefined,
    targetLang: string,
    sourceLines: string[],
    cachedTranslatedLines: string[]
): boolean {
    if (!sourceLang || !isSameLanguage(sourceLang, targetLang)) {
        return false;
    }

    return !sourceLines.some((line, index) => hasMeaningfulTranslationDifference(line, cachedTranslatedLines[index] || '', targetLang));
}

async function rateLimitedDelay(): Promise<void> {
    const now = Date.now();
    const timeSinceLastCall = now - lastApiCallTime;
    if (timeSinceLastCall < RATE_LIMIT.minDelayMs) {
        await new Promise(resolve => setTimeout(resolve, RATE_LIMIT.minDelayMs - timeSinceLastCall));
    }
    lastApiCallTime = Date.now();
}

type ApiKeyConfig = {
    customApiKey?: string;
    customApiFormat?: CustomApiFormat;
    customApiModel?: string;
    libreTranslateApiUrl?: string;
    libreTranslateApiKey?: string;
    deeplApiKey?: string;
    openaiApiKey?: string;
    openaiModel?: string;
    geminiApiKey?: string;
    geminiModel?: string;
    geminiTemperature?: string | number;
    geminiThinkingLevel?: string;
    translationInstructions?: string;
    grokApiKey?: string;
    grokModel?: string;
    anthropicApiKey?: string;
    anthropicModel?: string;
    maxParallelChunks?: string | number;
};

type CosmosAsyncClient = {
    post?: (url: string, body?: unknown, headers?: Record<string, string>) => Promise<unknown>;
};

function getCosmosAsync(): CosmosAsyncClient | null {
    try {
        return (globalThis as any).Spicetify?.CosmosAsync || null;
    } catch {
        return null;
    }
}

function isLikelyCorsOrNetworkError(err: unknown): boolean {
    if (err instanceof TypeError) return true;
    const message = err instanceof Error ? err.message : String(err || '');
    return /failed to fetch|networkerror|cors|load failed/i.test(message);
}

const PROVIDER_REQUEST_TIMEOUT_MS = 30000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} request timed out`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function fetchWithTimeout(url: string, init: RequestInit, ms: number, label: string): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    try {
        return await fetch(url, { ...init, signal: controller.signal });
    } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
            throw new Error(`${label} request timed out`);
        }
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

class NonRetryableProviderError extends Error {
    constructor(message: string, readonly status?: number) {
        super(message);
        this.name = 'NonRetryableProviderError';
    }
}

function isNonRetryableProviderError(err: unknown): boolean {
    if (err instanceof NonRetryableProviderError) return true;
    const message = err instanceof Error ? err.message : String(err || '');
    const statusMatch = message.match(/API error: (4\d\d)\b/);
    if (!statusMatch) return false;
    const status = Number(statusMatch[1]);
    return status !== 408 && status !== 429;
}

function isProviderOverloadError(err: unknown): boolean {
    if (err instanceof NonRetryableProviderError) return false;
    const message = err instanceof Error ? err.message : String(err || '');
    return /API error: (5\d\d|429)\b/.test(message);
}

type ProviderFailureListener = (message: string) => void;
let providerFailureListener: ProviderFailureListener | null = null;

export function onProviderFailure(listener: ProviderFailureListener | null): void {
    providerFailureListener = listener;
}

const PROVIDER_STATUS_REASONS: Record<number, string> = {
    400: 'bad request',
    401: 'unauthorized',
    403: 'forbidden',
    404: 'model not found',
    408: 'request timeout',
    429: 'too many requests',
    500: 'server error',
    502: 'bad gateway',
    503: 'high demand',
    504: 'gateway timeout'
};

export function describeProviderFailure(error: unknown): string | null {
    const message = error instanceof Error ? error.message : String(error || '');
    const http = message.match(/^(.+?) (?:batch )?API error: (\d{3})\b/);
    if (http) {
        const status = Number.parseInt(http[2], 10);
        const reason = /high demand|overloaded/i.test(message)
            ? 'high demand'
            : /quota|billing/i.test(message)
                ? 'quota exceeded'
                : PROVIDER_STATUS_REASONS[status] || (status >= 500 ? 'server error' : 'request rejected');
        return `${http[1]} is answering ${status} "${reason}"`;
    }
    const timeout = message.match(/^(.+?) request timed out/);
    if (timeout) return `${timeout[1]} timed out`;
    return null;
}

function reportProviderFailure(error: unknown): void {
    const description = describeProviderFailure(error);
    if (!description || !providerFailureListener) return;
    try {
        providerFailureListener(description);
    } catch {}
}

function createProviderHttpError(providerName: string, status: number, errorText: string): Error {
    const message = `${providerName} API error: ${status}${errorText ? ` ${sanitizeProviderErrorText(errorText).slice(0, 240)}` : ''}`;
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
        return new NonRetryableProviderError(message, status);
    }
    return new Error(message);
}

function createProviderConfigError(message: string): Error {
    return new NonRetryableProviderError(message);
}

function sanitizeProviderErrorText(text: string): string {
    return (text || '')
        .replace(/sk-[A-Za-z0-9_-]+/g, 'sk-...')
        .replace(/AIza[A-Za-z0-9_-]+/g, 'AIza...')
        .replace(/AQ\.[A-Za-z0-9_.-]+/g, 'AQ...');
}

function getSpicetifyCorsProxyUrl(url: string): string {
    return `${SPICETIFY_CORS_PROXY_BASE}${url}`;
}

function canUseSpicetifyCorsProxy(url: string): boolean {
    if (url.startsWith(SPICETIFY_CORS_PROXY_BASE)) return false;

    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
        const host = parsed.hostname.toLowerCase();
        return host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]' && !host.endsWith('.local');
    } catch {
        return false;
    }
}

function getCosmosErrorStatus(err: unknown): number | null {
    const message = err instanceof Error ? err.message : String(err || '');
    const match = message.match(/error code (-?\d+)/i);
    if (!match) return null;
    const status = Number(match[1]);
    return Number.isFinite(status) ? status : null;
}

function normalizeCosmosError(err: unknown, providerName: string): Error {
    const status = getCosmosErrorStatus(err);
    const message = err instanceof Error ? err.message : String(err || `${providerName} request failed`);
    if (status !== null && status >= 400 && status < 600) {
        return createProviderHttpError(providerName, status, message);
    }
    return err instanceof Error ? err : new Error(message);
}

function isTransportFailure(err: unknown): boolean {
    if (err instanceof NonRetryableProviderError) return false;

    const message = err instanceof Error ? err.message : String(err || '');
    if (/API error: \d{3}/.test(message)) return false;
    if (/resolver not found|no such resolver|failed to resolve/i.test(message)) return true;

    const status = getCosmosErrorStatus(err);
    if (status !== null && status < 100) return true;

    return isLikelyCorsOrNetworkError(err);
}

async function runProviderTransports(transports: Array<() => Promise<any>>, providerName: string): Promise<any> {
    let lastError: Error | null = null;

    for (const transport of transports) {
        try {
            return await transport();
        } catch (err) {
            if (!isTransportFailure(err)) {
                throw err;
            }
            lastError = err instanceof Error ? err : new Error(String(err || `${providerName} request failed`));
        }
    }

    throw lastError || new Error(`${providerName} request failed`);
}

function orderProviderTransports(
    viaCosmos: (() => Promise<any>) | null,
    viaFetch: (target: string) => Promise<any>,
    url: string,
    preferCosmos: boolean
): Array<() => Promise<any>> {
    const transports: Array<() => Promise<any>> = [];
    const direct = () => viaFetch(url);

    if (preferCosmos && viaCosmos) {
        transports.push(viaCosmos, direct);
    } else {
        transports.push(direct);
        if (viaCosmos) transports.push(viaCosmos);
    }

    if (canUseSpicetifyCorsProxy(url)) {
        transports.push(() => viaFetch(getSpicetifyCorsProxyUrl(url)));
    }

    return transports;
}

function cosmosCanCarryHeaders(headers: Record<string, string>): boolean {
    return Object.keys(headers).every(key => key.toLowerCase() === 'content-type');
}

function rejectCosmosErrorPayload(data: unknown, providerName: string): unknown {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
    const payload = data as Record<string, unknown>;
    if (typeof payload.code === 'number' && 'error' in payload && payload.message === 'Failed to fetch') {
        throw createProviderHttpError(providerName, payload.code, String(payload.error || ''));
    }
    return data;
}

function normalizeProviderJsonPayload(data: unknown, providerName: string): any {
    if (typeof data !== 'string') {
        return data;
    }

    const trimmed = data.trim();
    if (!trimmed) {
        throw new NonRetryableProviderError(`${providerName} API returned an empty response`);
    }
    if (trimmed.startsWith('<')) {
        throw new NonRetryableProviderError(`${providerName} API returned HTML instead of JSON. Check the endpoint URL or API key.`);
    }

    try {
        return JSON.parse(trimmed);
    } catch {
        throw new NonRetryableProviderError(`${providerName} API returned invalid JSON: ${trimmed.slice(0, 160)}`);
    }
}

async function readProviderJsonResponse(response: Response, providerName: string): Promise<any> {
    const responseText = await response.text().catch(() => '');
    if (!response.ok) {
        throw createProviderHttpError(providerName, response.status, responseText);
    }
    return normalizeProviderJsonPayload(responseText, providerName);
}

async function postJsonProvider(
    url: string,
    body: unknown,
    headers: Record<string, string>,
    providerName: string,
    options: { preferCosmos?: boolean } = {}
): Promise<any> {
    const cosmos = getCosmosAsync();
    const cosmosPost = cosmosCanCarryHeaders(headers) ? cosmos?.post : undefined;

    const viaCosmos = cosmosPost
        ? async () => {
            try {
                return normalizeProviderJsonPayload(
                    rejectCosmosErrorPayload(
                        await withTimeout(cosmosPost(url, body, headers), PROVIDER_REQUEST_TIMEOUT_MS, providerName),
                        providerName
                    ),
                    providerName
                );
            } catch (err) {
                throw normalizeCosmosError(err, providerName);
            }
        }
        : null;

    const viaFetch = async (target: string) => {
        const response = await fetchWithTimeout(target, {
            method: 'POST',
            headers,
            body: JSON.stringify(body)
        }, PROVIDER_REQUEST_TIMEOUT_MS, providerName);

        return readProviderJsonResponse(response, providerName);
    };

    return runProviderTransports(
        orderProviderTransports(viaCosmos, viaFetch, url, Boolean(options.preferCosmos)),
        providerName
    );
}

function buildLibreTranslateForm(text: string | string[], targetLang: string): URLSearchParams {
    const params = new URLSearchParams();
    const values = Array.isArray(text) ? text : [text];
    values.forEach(value => params.append('q', value));
    params.set('source', 'auto');
    params.set('target', getApiTargetLanguage(targetLang));
    params.set('format', 'text');
    if (libreTranslateApiKey) {
        params.set('api_key', libreTranslateApiKey);
    }
    return params;
}

function formToJsonObject(params: URLSearchParams): Record<string, string | string[]> {
    const result: Record<string, string | string[]> = {};

    params.forEach((value, key) => {
        const existing = result[key];
        if (existing === undefined) {
            result[key] = value;
        } else if (Array.isArray(existing)) {
            existing.push(value);
        } else {
            result[key] = [existing, value];
        }
    });

    return result;
}

async function postFormProvider(
    url: string,
    params: URLSearchParams,
    providerName: string,
    options: { preferCosmos?: boolean } = {}
): Promise<any> {
    const cosmos = getCosmosAsync();
    const cosmosPost = cosmos?.post;

    const viaCosmos = cosmosPost
        ? async () => {
            try {
                return normalizeProviderJsonPayload(
                    rejectCosmosErrorPayload(
                        await withTimeout(
                            cosmosPost(url, formToJsonObject(params), { 'Content-Type': 'application/json' }),
                            PROVIDER_REQUEST_TIMEOUT_MS,
                            providerName
                        ),
                        providerName
                    ),
                    providerName
                );
            } catch (err) {
                throw normalizeCosmosError(err, providerName);
            }
        }
        : null;

    const viaFetch = async (target: string) => {
        const response = await fetchWithTimeout(target, {
            method: 'POST',
            body: params
        }, PROVIDER_REQUEST_TIMEOUT_MS, providerName);

        return readProviderJsonResponse(response, providerName);
    };

    return runProviderTransports(
        orderProviderTransports(viaCosmos, viaFetch, url, Boolean(options.preferCosmos)),
        providerName
    );
}

async function retryWithBackoff<T>(
    fn: () => Promise<T>,
    maxRetries: number = RATE_LIMIT.maxRetries,
    baseDelay: number = RATE_LIMIT.minDelayMs
): Promise<T> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            await rateLimitedDelay();
            return await fn();
        } catch (error) {
            lastError = error as Error;

            if (isNonRetryableProviderError(error)) {
                throw error;
            }

            if (attempt < maxRetries) {
                const attemptBaseDelay = isProviderOverloadError(error) ? Math.max(baseDelay, RATE_LIMIT.overloadDelayMs) : baseDelay;
                const delay = Math.min(
                    attemptBaseDelay * Math.pow(RATE_LIMIT.backoffMultiplier, attempt),
                    RATE_LIMIT.maxDelayMs
                );
                await new Promise(resolve => setTimeout(resolve, delay));
            }
        }
    }

    throw lastError || new Error('All retry attempts failed');
}

export function setPreferredApi(api: ApiPreference, customUrl?: string, apiKeys?: ApiKeyConfig): void {
    preferredApi = api;
    if (customUrl !== undefined) {
        customApiUrl = customUrl;
    }
    if (apiKeys) {
        if (apiKeys.customApiKey !== undefined) customApiKey = apiKeys.customApiKey.trim();
        if (apiKeys.customApiFormat !== undefined) customApiFormat = apiKeys.customApiFormat;
        if (apiKeys.customApiModel !== undefined) customApiModel = apiKeys.customApiModel;
        if (apiKeys.libreTranslateApiUrl !== undefined) libreTranslateApiUrl = normalizeLibreTranslateUrl(apiKeys.libreTranslateApiUrl);
        if (apiKeys.libreTranslateApiKey !== undefined) libreTranslateApiKey = apiKeys.libreTranslateApiKey.trim();
        if (apiKeys.deeplApiKey !== undefined) deeplApiKey = apiKeys.deeplApiKey.trim();
        if (apiKeys.openaiApiKey !== undefined) openaiApiKey = apiKeys.openaiApiKey.trim();
        if (apiKeys.openaiModel !== undefined) openaiModel = normalizeOpenAIModelName(apiKeys.openaiModel);
        if (apiKeys.geminiApiKey !== undefined) geminiApiKey = apiKeys.geminiApiKey.trim();
        if (apiKeys.geminiModel !== undefined) geminiModel = normalizeGeminiModelName(apiKeys.geminiModel);
        if (apiKeys.geminiTemperature !== undefined) geminiTemperature = normalizeGeminiTemperature(apiKeys.geminiTemperature);
        if (apiKeys.geminiThinkingLevel !== undefined) geminiThinkingLevel = normalizeGeminiThinkingLevel(apiKeys.geminiThinkingLevel);
        if (apiKeys.translationInstructions !== undefined) translationInstructions = normalizeTranslationInstructions(apiKeys.translationInstructions);
        if (apiKeys.grokApiKey !== undefined) grokApiKey = apiKeys.grokApiKey.trim();
        if (apiKeys.grokModel !== undefined) grokModel = normalizeGrokModelName(apiKeys.grokModel);
        if (apiKeys.anthropicApiKey !== undefined) anthropicApiKey = apiKeys.anthropicApiKey.trim();
        if (apiKeys.anthropicModel !== undefined) anthropicModel = normalizeAnthropicModelName(apiKeys.anthropicModel);
        if (apiKeys.maxParallelChunks !== undefined) maxParallelChunks = normalizeMaxParallelChunks(apiKeys.maxParallelChunks);
    }
}

export function getPreferredApi(): { api: ApiPreference; customUrl: string } {
    return { api: preferredApi, customUrl: customApiUrl };
}

const CACHE_EXPIRY = 7 * 24 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;

function pruneTranslationCache(cache: TranslationCache, now = Date.now()): boolean {
    let changed = false;

    Object.keys(cache).forEach(key => {
        const entry = cache[key];
        if (!entry || typeof entry.timestamp !== 'number' || now - entry.timestamp > CACHE_EXPIRY) {
            delete cache[key];
            changed = true;
        }
    });

    const keys = Object.keys(cache);
    if (keys.length > MAX_CACHE_ENTRIES) {
        keys
            .map(key => ({ key, timestamp: cache[key].timestamp }))
            .sort((a, b) => a.timestamp - b.timestamp)
            .slice(0, keys.length - MAX_CACHE_ENTRIES)
            .forEach(item => {
                delete cache[item.key];
                changed = true;
            });
    }

    return changed;
}

export const SUPPORTED_LANGUAGES: { code: string; name: string }[] = [
    { code: 'af', name: 'Afrikaans' },
    { code: 'sq', name: 'Albanian' },
    { code: 'am', name: 'Amharic' },
    { code: 'ar', name: 'Arabic' },
    { code: 'hy', name: 'Armenian' },
    { code: 'az', name: 'Azerbaijani' },
    { code: 'eu', name: 'Basque' },
    { code: 'be', name: 'Belarusian' },
    { code: 'bn', name: 'Bengali' },
    { code: 'bs', name: 'Bosnian' },
    { code: 'bg', name: 'Bulgarian' },
    { code: 'ca', name: 'Catalan' },
    { code: 'ceb', name: 'Cebuano' },
    { code: 'zh', name: 'Chinese (Simplified)' },
    { code: 'zh-TW', name: 'Chinese (Traditional)' },
    { code: 'hr', name: 'Croatian' },
    { code: 'cs', name: 'Czech' },
    { code: 'da', name: 'Danish' },
    { code: 'nl', name: 'Dutch' },
    { code: 'en', name: 'English' },
    { code: 'eo', name: 'Esperanto' },
    { code: 'et', name: 'Estonian' },
    { code: 'fi', name: 'Finnish' },
    { code: 'fr', name: 'French' },
    { code: 'gl', name: 'Galician' },
    { code: 'ka', name: 'Georgian' },
    { code: 'de', name: 'German' },
    { code: 'el', name: 'Greek' },
    { code: 'gu', name: 'Gujarati' },
    { code: 'ht', name: 'Haitian Creole' },
    { code: 'ha', name: 'Hausa' },
    { code: 'haw', name: 'Hawaiian' },
    { code: 'he', name: 'Hebrew' },
    { code: 'hi', name: 'Hindi' },
    { code: 'hmn', name: 'Hmong' },
    { code: 'hu', name: 'Hungarian' },
    { code: 'is', name: 'Icelandic' },
    { code: 'ig', name: 'Igbo' },
    { code: 'id', name: 'Indonesian' },
    { code: 'ga', name: 'Irish' },
    { code: 'it', name: 'Italian' },
    { code: 'ja', name: 'Japanese' },
    { code: 'jv', name: 'Javanese' },
    { code: 'kn', name: 'Kannada' },
    { code: 'kk', name: 'Kazakh' },
    { code: 'km', name: 'Khmer' },
    { code: 'rw', name: 'Kinyarwanda' },
    { code: 'ko', name: 'Korean' },
    { code: 'ku', name: 'Kurdish' },
    { code: 'ky', name: 'Kyrgyz' },
    { code: 'lo', name: 'Lao' },
    { code: 'la', name: 'Latin' },
    { code: 'lv', name: 'Latvian' },
    { code: 'lt', name: 'Lithuanian' },
    { code: 'lb', name: 'Luxembourgish' },
    { code: 'mk', name: 'Macedonian' },
    { code: 'mg', name: 'Malagasy' },
    { code: 'ms', name: 'Malay' },
    { code: 'ml', name: 'Malayalam' },
    { code: 'mt', name: 'Maltese' },
    { code: 'mi', name: 'Maori' },
    { code: 'mr', name: 'Marathi' },
    { code: 'mn', name: 'Mongolian' },
    { code: 'my', name: 'Myanmar (Burmese)' },
    { code: 'ne', name: 'Nepali' },
    { code: 'no', name: 'Norwegian' },
    { code: 'ny', name: 'Nyanja (Chichewa)' },
    { code: 'or', name: 'Odia (Oriya)' },
    { code: 'ps', name: 'Pashto' },
    { code: 'fa', name: 'Persian' },
    { code: 'pl', name: 'Polish' },
    { code: 'pt', name: 'Portuguese' },
    { code: 'pa', name: 'Punjabi' },
    { code: 'ro', name: 'Romanian' },
    { code: 'ru', name: 'Russian' },
    { code: 'sm', name: 'Samoan' },
    { code: 'gd', name: 'Scots Gaelic' },
    { code: 'sr', name: 'Serbian' },
    { code: 'st', name: 'Sesotho' },
    { code: 'sn', name: 'Shona' },
    { code: 'sd', name: 'Sindhi' },
    { code: 'si', name: 'Sinhala' },
    { code: 'sk', name: 'Slovak' },
    { code: 'sl', name: 'Slovenian' },
    { code: 'so', name: 'Somali' },
    { code: 'es', name: 'Spanish' },
    { code: 'su', name: 'Sundanese' },
    { code: 'sw', name: 'Swahili' },
    { code: 'sv', name: 'Swedish' },
    { code: 'tl', name: 'Tagalog (Filipino)' },
    { code: 'tg', name: 'Tajik' },
    { code: 'ta', name: 'Tamil' },
    { code: 'tt', name: 'Tatar' },
    { code: 'te', name: 'Telugu' },
    { code: 'th', name: 'Thai' },
    { code: 'tr', name: 'Turkish' },
    { code: 'tk', name: 'Turkmen' },
    { code: 'uk', name: 'Ukrainian' },
    { code: 'ur', name: 'Urdu' },
    { code: 'ug', name: 'Uyghur' },
    { code: 'uz', name: 'Uzbek' },
    { code: 'vi', name: 'Vietnamese' },
    { code: 'cy', name: 'Welsh' },
    { code: 'xh', name: 'Xhosa' },
    { code: 'yi', name: 'Yiddish' },
    { code: 'yo', name: 'Yoruba' },
    { code: 'zu', name: 'Zulu' },
];

interface LanguageVariant {
    code: string;
    baseCode: string;
    label: string;
    promptName: string;
}

export const LANGUAGE_VARIANTS: LanguageVariant[] = [
    {
        code: 'ca-valencia',
        baseCode: 'ca',
        label: 'Valencian',
        promptName: 'Valencian (the Valencian variant of Catalan, using Valencian vocabulary, orthography and verb forms as codified by the Acadèmia Valenciana de la Llengua)'
    }
];

const VARIANT_CAPABLE_APIS: ApiPreference[] = ['openai', 'gemini', 'grok', 'anthropic', 'custom'];

export function providerSupportsLanguageVariants(api: ApiPreference): boolean {
    return VARIANT_CAPABLE_APIS.includes(api);
}

export function getLanguageVariantForBase(baseCode: string): LanguageVariant | undefined {
    return LANGUAGE_VARIANTS.find(variant => variant.baseCode === baseCode);
}

function getLanguageVariantByCode(code: string): LanguageVariant | undefined {
    return LANGUAGE_VARIANTS.find(variant => variant.code === code);
}

export function resolveTargetLanguage(baseCode: string, variantEnabled: boolean, api: ApiPreference): string {
    if (!variantEnabled || !providerSupportsLanguageVariants(api)) return baseCode;
    return getLanguageVariantForBase(baseCode)?.code || baseCode;
}

export function getApiTargetLanguage(targetLang: string): string {
    return getLanguageVariantByCode(targetLang)?.baseCode || targetLang;
}

function getCachedTranslation(text: string, targetLang: string): string | null {
    const cache = storage.getJSON<TranslationCache>('translation-cache', {});
    const key = `${targetLang}:${text}`;
    const cached = cache[key];

    if (cached) {
        if (typeof cached.timestamp === 'number' && Date.now() - cached.timestamp < CACHE_EXPIRY) {
            const normalized = normalizeTranslatedLine(cached.translation || '');
            if (normalized !== cached.translation) {
                cache[key] = {
                    ...cached,
                    translation: normalized,
                    timestamp: Date.now()
                };
                storage.setJSON('translation-cache', cache);
            }

            if (isSuspiciousMixedLineTranslation(text, normalized)) {
                delete cache[key];
                storage.setJSON('translation-cache', cache);
                return null;
            }

            if (looksLikeMarkerDebris(normalized) || isRunawayTranslation(text, normalized) || (isInterjectionLine(text) && normalized !== text)) {
                delete cache[key];
                storage.setJSON('translation-cache', cache);
                return null;
            }

            if (normalized === text) {
                if (shouldInvalidateIdentityTranslation(text, targetLang)) {
                    delete cache[key];
                    storage.setJSON('translation-cache', cache);
                    return null;
                }
            }

            return normalized;
        }

        delete cache[key];
        pruneTranslationCache(cache);
        storage.setJSON('translation-cache', cache);
    }

    return null;
}

function setCacheEntry(cache: TranslationCache, text: string, targetLang: string, translation: string, api?: string): void {
    const key = `${targetLang}:${text}`;
    const normalizedTranslation = normalizeTranslatedLine(translation || '');
    if (isRunawayTranslation(text, normalizedTranslation) || (normalizedTranslation === text && shouldInvalidateIdentityTranslation(text, targetLang))) {
        delete cache[key];
        return;
    }

    cache[key] = {
        translation: normalizedTranslation,
        timestamp: Date.now(),
        api
    };
}

export function forgetCachedTranslations(trackUri: string | null | undefined, targetLang: string, lines: string[]): void {
    if (trackUri) deleteTrackCache(trackUri, targetLang);
    const lineCache = storage.getJSON<TranslationCache>('translation-cache', {});
    lines.forEach(line => delete lineCache[`${targetLang}:${line}`]);
    storage.setJSON('translation-cache', lineCache);
}

function cacheTranslation(text: string, targetLang: string, translation: string, api?: string): void {
    const cache = storage.getJSON<TranslationCache>('translation-cache', {});
    setCacheEntry(cache, text, targetLang, translation, api);
    pruneTranslationCache(cache);
    storage.setJSON('translation-cache', cache);
}

const API_SOURCE_LANG_OVERRIDES: Record<string, string> = {
    'zh-hans': 'zh-CN',
    'zh-hant': 'zh-TW',
    'zh-hani': 'auto'
};

function normalizeSourceLangHint(raw?: string): string {
    if (!raw) return 'auto';
    const value = normalizeLanguageCode(raw);
    if (!value || value === 'unknown' || value === 'auto') return 'auto';
    return API_SOURCE_LANG_OVERRIDES[value] || value || 'auto';
}

async function translateWithGoogle(text: string, targetLang: string, sourceLang?: string): Promise<{ translation: string; detectedLang: string }> {
    const encodedText = encodeURIComponent(text);
    const sl = resolveGoogleSourceLang(text, sourceLang);
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${sl}&tl=${getApiTargetLanguage(targetLang)}&dt=t&q=${encodedText}`;

    const response = await fetch(url);
    recordApiUsage(null);
    if (!response.ok) {
        throw new Error(`Google Translate API error: ${response.status}`);
    }

    const data = await response.json();
    const rawDetectedLang = data[2] || 'unknown';
    const detectedLang = rawDetectedLang === 'unknown' ? 'unknown' : normalizeLanguageCode(rawDetectedLang);

    if (data && data[0]) {
        let translation = '';
        for (const sentence of data[0]) {
            if (sentence && sentence[0]) {
                translation += sentence[0];
            }
        }
        if (translation) {
            return { translation, detectedLang };
        }
    }

    throw new Error('Invalid response from Google Translate');
}

function normalizeLibreTranslateUrl(url: string | undefined): string {
    const trimmed = (url || '').trim();
    return trimmed || DEFAULT_LIBRETRANSLATE_URL;
}

function getLibreTranslateUrl(): string {
    const url = normalizeLibreTranslateUrl(libreTranslateApiUrl);
    try {
        const parsedUrl = new URL(url);
        if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
            throw createProviderConfigError('LibreTranslate URL must use http or https.');
        }
        const normalizedPath = parsedUrl.pathname.replace(/\/+$/, '');
        if (!normalizedPath || normalizedPath === '') {
            parsedUrl.pathname = '/translate';
        } else if (!normalizedPath.endsWith('/translate')) {
            parsedUrl.pathname = `${normalizedPath}/translate`;
        }
        return parsedUrl.toString();
    } catch (error) {
        if (error instanceof NonRetryableProviderError) {
            throw error;
        }
        throw createProviderConfigError('Invalid LibreTranslate URL format. Set it in Settings.');
    }
}

function libreTranslateHostedRequiresKey(url: string): boolean {
    try {
        const host = new URL(url).hostname.toLowerCase();
        return host === 'libretranslate.com' || host.endsWith('.libretranslate.com');
    } catch {
        return false;
    }
}

function validateLibreTranslateConfig(): string {
    const url = getLibreTranslateUrl();
    if (libreTranslateHostedRequiresKey(url) && !libreTranslateApiKey) {
        throw createProviderConfigError('LibreTranslate API key required for hosted LibreTranslate. Set a key or use a self-hosted URL.');
    }
    return url;
}

async function translateWithLibreTranslate(text: string, targetLang: string): Promise<string> {
    const url = validateLibreTranslateConfig();

    const data = await postFormProvider(
        url,
        buildLibreTranslateForm(text, targetLang),
        'LibreTranslate',
        { preferCosmos: true }
    );
    recordApiUsage(null);
    if (typeof data?.translatedText === 'string') {
        return data.translatedText;
    }
    throw new Error('Invalid response from LibreTranslate API');
}

async function translateWithDeepL(text: string, targetLang: string): Promise<{ translation: string; detectedLang?: string }> {
    if (!deeplApiKey) {
        throw createProviderConfigError('DeepL API key not configured. Set it in Settings.');
    }

    const data = await postDeepL([text], targetLang, 'DeepL');
    recordApiUsage(null);

    if (data.translations && data.translations.length > 0) {
        return {
            translation: data.translations[0].text,
            detectedLang: data.translations[0].detected_source_language?.toLowerCase()
        };
    }

    throw new Error('Invalid response from DeepL API');
}

async function translateWithOpenAI(text: string, targetLang: string): Promise<{ translation: string; detectedLang?: string }> {
    if (!openaiApiKey) {
        throw createProviderConfigError('OpenAI API key not configured. Set it in Settings.');
    }

    const langName = getTranslationLanguageName(targetLang);

    const data = await postJsonProvider(
        'https://api.openai.com/v1/chat/completions',
        buildOpenAIChatBody(text, langName),
        {
            'Authorization': `Bearer ${openaiApiKey}`,
            'Content-Type': 'application/json'
        },
        'OpenAI',
        { preferCosmos: true }
    );

    recordApiUsage(extractOpenAIUsage(data));

    if (data.choices && data.choices.length > 0) {
        const translation = data.choices[0].message?.content?.trim();
        if (translation) {
            return { translation };
        }
    }

    throw new Error('Invalid response from OpenAI API');
}

function normalizeOpenAIModelName(model: string | undefined): string {
    return resolveModelId('openai', model);
}

function normalizeGrokModelName(model: string | undefined): string {
    return resolveModelId('grok', model);
}

function normalizeAnthropicModelName(model: string | undefined): string {
    return resolveModelId('anthropic', model);
}

function isOpenAIReasoningModel(model: string): boolean {
    return /^(o\d|gpt-5|gpt-6)/.test(model) && !model.includes('-chat');
}

function getOpenAIReasoningEffort(model: string): string {
    return model === 'gpt-5.5' ? 'none' : 'low';
}

function buildOpenAIChatBody(text: string, langName: string): Record<string, unknown> {
    const model = normalizeOpenAIModelName(openaiModel);
    const useSpeedMode = isOpenAIReasoningModel(model);
    const instruction = buildLyricsTranslationInstruction(langName);
    const outputTokenBudget = Math.max(text.length * 4, useSpeedMode ? 8000 : 2048);

    const body: Record<string, unknown> = {
        model,
        messages: [
            {
                role: useSpeedMode ? 'developer' : 'system',
                content: instruction
            },
            {
                role: 'user',
                content: text
            }
        ],
        max_completion_tokens: outputTokenBudget
    };

    if (useSpeedMode) {
        body.reasoning_effort = getOpenAIReasoningEffort(model);
    } else {
        body.temperature = 0.3;
    }

    return body;
}

function normalizeGeminiModelName(model: string | undefined): string {
    return resolveModelId('gemini', model);
}

function normalizeGeminiTemperature(value: string | number | undefined): number {
    const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
    if (!Number.isFinite(parsed)) {
        return 0.3;
    }
    return Math.min(2, Math.max(0, parsed));
}

export function normalizeGeminiThinkingLevel(value: string | undefined): GeminiThinkingLevel {
    const normalized = String(value ?? '').trim().toLowerCase();
    return (GEMINI_THINKING_LEVELS as string[]).includes(normalized) ? normalized as GeminiThinkingLevel : 'default';
}

function resolveGeminiThinkingLevel(model: string): Exclude<GeminiThinkingLevel, 'default'> | null {
    if (geminiThinkingLevel === 'default') return null;
    if (geminiThinkingLevel === 'minimal' && /-pro\b/.test(model)) return 'low';
    return geminiThinkingLevel;
}

const GEMINI_THINKING_HEADROOM: Record<GeminiThinkingLevel, number> = {
    default: 8192,
    minimal: 0,
    low: 4096,
    medium: 8192,
    high: 16384
};

function buildGeminiGenerationConfig(text: string, model: string, includeThinking: boolean): Record<string, unknown> {
    const config: Record<string, unknown> = {
        temperature: geminiTemperature,
        maxOutputTokens: Math.max(text.length * 3, 2048) + GEMINI_THINKING_HEADROOM[geminiThinkingLevel]
    };
    const level = includeThinking ? resolveGeminiThinkingLevel(model) : null;
    if (level) config.thinkingConfig = { thinkingLevel: level };
    return config;
}

function isGeminiThinkingRejection(error: unknown): boolean {
    return error instanceof NonRetryableProviderError &&
        error.status === 400 &&
        /thinking/i.test(error.message);
}

function extractGeminiText(data: any): string {
    const parts = data?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return '';
    return parts
        .filter((part: any) => part && !part.thought && typeof part.text === 'string')
        .map((part: any) => part.text)
        .join('')
        .trim();
}

function normalizeMaxParallelChunks(value: string | number | undefined): number {
    const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
    if (!Number.isFinite(parsed)) {
        return DEFAULT_PARALLEL_CHUNKS;
    }
    return Math.min(MAX_PARALLEL_CHUNKS, Math.max(1, Math.floor(parsed)));
}

function getGeminiGenerateContentUrl(model: string | undefined): string {
    const normalizedModel = normalizeGeminiModelName(model);
    return `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(normalizedModel)}:generateContent`;
}

function getGeminiHeaders(apiKey: string): Record<string, string> {
    return {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
    };
}

async function translateWithGemini(text: string, targetLang: string): Promise<{ translation: string; detectedLang?: string }> {
    if (!geminiApiKey) {
        throw createProviderConfigError('Gemini API key not configured. Set it in Settings.');
    }

    const langName = getTranslationLanguageName(targetLang);
    const model = normalizeGeminiModelName(geminiModel);
    const send = (includeThinking: boolean) => postJsonProvider(
        getGeminiGenerateContentUrl(model),
        {
            contents: [
                {
                    parts: [
                        {
                            text: `${buildLyricsTranslationInstruction(langName)}\n\n${text}`
                        }
                    ]
                }
            ],
            generationConfig: buildGeminiGenerationConfig(text, model, includeThinking)
        },
        getGeminiHeaders(geminiApiKey),
        'Gemini',
        { preferCosmos: true }
    );

    let data: any;
    try {
        data = await send(true);
    } catch (error) {
        if (!resolveGeminiThinkingLevel(model) || !isGeminiThinkingRejection(error)) throw error;
        warn(`Gemini model ${model} rejected thinking level ${geminiThinkingLevel}, retrying with its default`);
        data = await send(false);
    }

    recordApiUsage(extractGeminiUsage(data));

    const translation = extractGeminiText(data);
    if (translation) {
        return { translation };
    }

    throw new Error('Invalid response from Gemini API');
}

async function translateWithGrok(text: string, targetLang: string): Promise<{ translation: string; detectedLang?: string }> {
    if (!grokApiKey) {
        throw createProviderConfigError('Grok (xAI) API key not configured. Set it in Settings.');
    }

    const langName = getTranslationLanguageName(targetLang);
    const model = normalizeGrokModelName(grokModel);

    const data = await postJsonProvider(
        'https://api.x.ai/v1/chat/completions',
        {
            model,
            messages: [
                { role: 'system', content: buildLyricsTranslationInstruction(langName) },
                { role: 'user', content: text }
            ],
            temperature: 0.3,
            max_tokens: Math.max(text.length * 3, 2048)
        },
        {
            'Authorization': `Bearer ${grokApiKey}`,
            'Content-Type': 'application/json'
        },
        'Grok',
        { preferCosmos: true }
    );

    recordApiUsage(extractOpenAIUsage(data));

    if (data.choices && data.choices.length > 0) {
        const translation = data.choices[0].message?.content?.trim();
        if (translation) {
            return { translation };
        }
    }

    throw new Error('Invalid response from Grok API');
}

function anthropicModelSupportsThinkingToggle(model: string): boolean {
    return model === 'claude-sonnet-5' || model === 'claude-opus-4-8';
}

async function translateWithAnthropic(text: string, targetLang: string): Promise<{ translation: string; detectedLang?: string }> {
    if (!anthropicApiKey) {
        throw createProviderConfigError('Claude (Anthropic) API key not configured. Set it in Settings.');
    }

    const langName = getTranslationLanguageName(targetLang);
    const model = normalizeAnthropicModelName(anthropicModel);

    const body: Record<string, unknown> = {
        model,
        max_tokens: Math.min(8192, Math.max(text.length * 2, 1024)),
        system: buildLyricsTranslationInstruction(langName),
        messages: [
            { role: 'user', content: text }
        ]
    };

    if (anthropicModelSupportsThinkingToggle(model)) {
        body.thinking = { type: 'disabled' };
    }

    const data = await postJsonProvider(
        'https://api.anthropic.com/v1/messages',
        body,
        {
            'x-api-key': anthropicApiKey,
            'anthropic-version': '2023-06-01',
            'anthropic-dangerous-direct-browser-access': 'true',
            'Content-Type': 'application/json'
        },
        'Claude',
        { preferCosmos: true }
    );

    recordApiUsage(extractAnthropicUsage(data));

    if (Array.isArray(data.content)) {
        const textBlock = data.content.find((block: any) => block?.type === 'text' && typeof block.text === 'string');
        const translation = textBlock?.text?.trim();
        if (translation) {
            return { translation };
        }
    }

    throw new Error('Invalid response from Claude API');
}

function validateCustomApiUrl(): string {
    if (!customApiUrl) {
        throw createProviderConfigError('Custom API URL not configured. Set it in Settings.');
    }

    try {
        const parsedUrl = new URL(customApiUrl);
        if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
            throw new Error('Custom API URL must use http or https protocol');
        }
    } catch (e) {
        if (e instanceof TypeError) {
            throw new Error('Invalid Custom API URL format');
        }
        throw e;
    }

    return customApiUrl.trim();
}

function getDeepLTargetLanguage(targetLang: string): string {
    const deeplLangMap: Record<string, string> = {
        'en': 'EN-US', 'pt': 'PT-BR', 'zh': 'ZH-HANS', 'zh-TW': 'ZH-HANT'
    };
    const apiLang = getApiTargetLanguage(targetLang);
    return deeplLangMap[apiLang] || apiLang.toUpperCase();
}

function buildDeepLBody(texts: string[], targetLang: string): { text: string[]; target_lang: string } {
    return {
        text: texts,
        target_lang: getDeepLTargetLanguage(targetLang)
    };
}

function getDeepLHeaders(apiKey: string): Record<string, string> {
    return {
        'Authorization': `DeepL-Auth-Key ${apiKey}`,
        'Content-Type': 'application/json'
    };
}

function isDeepLWrongEndpointError(error: unknown): boolean {
    return error instanceof NonRetryableProviderError &&
        error.status === 403 &&
        /wrong endpoint/i.test(error.message);
}

async function postDeepL(texts: string[], targetLang: string, providerName: string): Promise<any> {
    const apiKey = deeplApiKey;
    const baseUrls = apiKey.endsWith(':fx')
        ? [DEEPL_FREE_BASE_URL, DEEPL_PRO_BASE_URL]
        : [DEEPL_PRO_BASE_URL, DEEPL_FREE_BASE_URL];
    const send = (baseUrl: string) => postJsonProvider(
        getSpicetifyCorsProxyUrl(`${baseUrl}/v2/translate`),
        buildDeepLBody(texts, targetLang),
        getDeepLHeaders(apiKey),
        providerName
    );

    try {
        return await send(baseUrls[0]);
    } catch (error) {
        if (!isDeepLWrongEndpointError(error)) throw error;
        return send(baseUrls[1]);
    }
}

function getTranslationLanguageName(targetLang: string): string {
    const variant = getLanguageVariantByCode(targetLang);
    if (variant) return variant.promptName;
    return SUPPORTED_LANGUAGES.find(l => l.code === targetLang)?.name || targetLang;
}

function getCustomApiHeaders(format: CustomApiFormat): Record<string, string> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json'
    };

    if (!customApiKey) {
        return headers;
    }

    if (format === 'gemini') {
        headers['x-goog-api-key'] = customApiKey;
    } else if (format === 'deepl') {
        headers['Authorization'] = `DeepL-Auth-Key ${customApiKey}`;
    } else {
        headers['Authorization'] = `Bearer ${customApiKey}`;
        headers['X-API-Key'] = customApiKey;
    }

    return headers;
}

function getOpenAiCompatibleUrl(url: string): string {
    const parsedUrl = new URL(url);
    const normalizedPath = parsedUrl.pathname.replace(/\/+$/, '');
    if (normalizedPath.endsWith('/v1')) {
        parsedUrl.pathname = `${normalizedPath}/chat/completions`;
        return parsedUrl.toString();
    }
    return url;
}

function buildCustomSingleBody(text: string, targetLang: string, format: CustomApiFormat): unknown {
    const langName = getTranslationLanguageName(targetLang);

    if (format === 'openai') {
        return {
            model: customApiModel || openaiModel || 'gpt-4o-mini',
            messages: [
                {
                    role: 'system',
                    content: buildLyricsTranslationInstruction(langName)
                },
                {
                    role: 'user',
                    content: text
                }
            ],
            temperature: 0.3,
            max_tokens: Math.max(text.length * 3, 500)
        };
    }

    if (format === 'gemini') {
        return {
            contents: [
                {
                    parts: [
                        {
                            text: `${buildLyricsTranslationInstruction(langName)}\n\n${text}`
                        }
                    ]
                }
            ],
            generationConfig: {
                temperature: geminiTemperature,
                maxOutputTokens: Math.max(text.length * 3, 500)
            }
        };
    }

    if (format === 'deepl') {
        return {
            text: [text],
            target_lang: getDeepLTargetLanguage(targetLang)
        };
    }

    const apiLang = getApiTargetLanguage(targetLang);

    return {
        text: text,
        q: text,
        source: 'auto',
        target: apiLang,
        target_lang: apiLang,
        format: 'text'
    };
}

function stringifyTranslation(value: unknown): string | null {
    if (value === undefined || value === null) return null;
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return null;
}

function extractTranslation(data: any): string | null {
    const candidates: unknown[] = [
        data?.translatedText,
        data?.translated_text,
        data?.translation,
        data?.result,
        data?.text,
        data?.data?.translatedText,
        data?.data?.translated_text,
        data?.data?.translation,
        data?.data?.result,
        data?.data?.text,
        data?.translations?.[0]?.text,
        data?.translations?.[0]?.translatedText,
        data?.translations?.[0]?.translated_text,
        data?.choices?.[0]?.message?.content,
        data?.choices?.[0]?.text,
        data?.output_text,
        data?.output?.[0]?.content?.[0]?.text,
        data?.content?.[0]?.text,
        data?.candidates?.[0]?.content?.parts?.[0]?.text,
        Array.isArray(data) ? data[0]?.translatedText : undefined,
        Array.isArray(data) ? data[0]?.translated_text : undefined,
        Array.isArray(data) ? data[0]?.translation : undefined,
        Array.isArray(data) ? data[0]?.text : undefined
    ];

    for (const candidate of candidates) {
        const translation = stringifyTranslation(candidate);
        if (translation) {
            return translation;
        }
    }

    return null;
}

async function translateWithCustomApi(text: string, targetLang: string): Promise<{ translation: string; detectedLang?: string }> {
    const format = customApiFormat || 'generic';
    const url = format === 'openai'
        ? getOpenAiCompatibleUrl(validateCustomApiUrl())
        : validateCustomApiUrl();

    try {
        const data = await postJsonProvider(
            url,
            buildCustomSingleBody(text, targetLang, format),
            getCustomApiHeaders(format),
            'Custom API',
            { preferCosmos: true }
        );
        recordApiUsage(extractOpenAIUsage(data) || extractGeminiUsage(data));
        const translation = extractTranslation(data);

        if (translation) {
            return {
                translation,
                detectedLang: extractDetectedLanguage(data)
            };
        }

        throw new Error(`Could not parse translation from API response: ${JSON.stringify(data).slice(0, 200)}`);
    } catch (error) {
        logError('Custom API error:', error);
        throw error;
    }
}

function extractDetectedLanguage(data: any): string | undefined {
    return data?.detectedLanguage ||
        data?.detected_language ||
        data?.sourceLang ||
        data?.src ||
        data?.detected_source_language ||
        data?.translations?.[0]?.detected_source_language?.toLowerCase();
}

function normalizeBatchTranslations(data: any): { translations: string[]; detectedLang?: string } | null {
    const candidates: unknown[] = [
        data?.translatedText,
        data?.translated_text,
        data?.translation,
        data?.result,
        data?.text,
        data?.data?.translatedText,
        data?.data?.translated_text,
        data?.data?.translations,
        data?.translations,
        data
    ];

    for (const candidate of candidates) {
        if (!Array.isArray(candidate)) continue;

        if (candidate.every(item => typeof item === 'string')) {
            return {
                translations: (candidate as string[]).map(item => item ?? ''),
                detectedLang: extractDetectedLanguage(data)
            };
        }

        if (candidate.every(item => typeof item === 'object' && item !== null && ('text' in item || 'translatedText' in item))) {
            const translations = candidate.map(item => {
                const value = (item as any).translatedText ?? (item as any).text ?? '';
                return String(value);
            });
            return {
                translations,
                detectedLang: extractDetectedLanguage(data)
            };
        }
    }

    return null;
}

function customApiSupportsBatchArray(): boolean {
    return customApiFormat === 'generic' || customApiFormat === 'libretranslate' || customApiFormat === 'deepl';
}

function canUseBatchArrayProvider(): boolean {
    if (preferredApi === 'libretranslate') return true;
    if (preferredApi === 'deepl') return Boolean(deeplApiKey);
    if (preferredApi === 'custom') return Boolean(customApiUrl && customApiSupportsBatchArray());
    return false;
}

async function translateBatchArray(texts: string[], targetLang: string): Promise<{ translations: string[]; detectedLang?: string }> {
    if (texts.length === 0) {
        return { translations: [], detectedLang: undefined };
    }

    if (preferredApi === 'deepl' && !deeplApiKey) {
        throw createProviderConfigError('DeepL API key not configured. Set it in Settings.');
    }

    if (preferredApi === 'custom' && !customApiUrl) {
        throw createProviderConfigError('Custom API URL not configured. Set it in Settings.');
    }

    if ((preferredApi === 'deepl' && deeplApiKey) || (preferredApi === 'custom' && customApiFormat === 'deepl')) {
        const customUrl = preferredApi === 'custom' ? validateCustomApiUrl() : '';
        const translations: string[] = [];
        let detectedLang: string | undefined;

        for (let start = 0; start < texts.length; start += DEEPL_MAX_TEXTS_PER_REQUEST) {
            const chunk = texts.slice(start, start + DEEPL_MAX_TEXTS_PER_REQUEST);
            const data = preferredApi === 'deepl'
                ? await postDeepL(chunk, targetLang, 'DeepL batch')
                : await postJsonProvider(
                    customUrl,
                    buildDeepLBody(chunk, targetLang),
                    getCustomApiHeaders('deepl'),
                    'DeepL batch'
                );
            recordApiUsage(null);
            if (!data?.translations || !Array.isArray(data.translations)) {
                throw new Error('DeepL batch returned unexpected format');
            }
            translations.push(...data.translations.map((t: any) => t?.text || ''));
            detectedLang = detectedLang || data.translations[0]?.detected_source_language?.toLowerCase();
        }

        return { translations, detectedLang };
    }

    if (preferredApi === 'custom' && !customApiSupportsBatchArray()) {
        throw new Error('Custom API format does not support array batch payloads');
    }

    const url = preferredApi === 'libretranslate'
        ? validateLibreTranslateConfig()
        : validateCustomApiUrl();

    if (!url) {
        throw new Error('Custom API URL not configured');
    }

    const data = preferredApi === 'libretranslate'
        ? await postFormProvider(
            url,
            buildLibreTranslateForm(texts.join('\n'), targetLang),
            'LibreTranslate batch',
            { preferCosmos: true }
        )
        : await postJsonProvider(
            url,
            {
                q: texts,
                text: texts,
                source: 'auto',
                target: getApiTargetLanguage(targetLang),
                target_lang: getApiTargetLanguage(targetLang),
                format: 'text'
            },
            getCustomApiHeaders(customApiFormat || 'generic'),
            'Batch API'
        );
    recordApiUsage(extractOpenAIUsage(data) || extractGeminiUsage(data));
    const normalized = normalizeBatchTranslations(data);
    if (normalized) {
        return normalized;
    }

    const singleTranslation = extractTranslation(data);
    const parsed = singleTranslation ? parseBatchTextFallbacks(singleTranslation, texts.length) : null;
    if (!parsed) {
        throw new Error('Batch API returned non-array payload');
    }

    return {
        translations: parsed,
        detectedLang: extractDetectedLanguage(data)
    };
}

function buildMarkedBatchPayload(lines: string[]): { combinedText: string; markerNonce: string } {
    const markerNonce = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const combinedText = lines
        .map((line, index) => `${BATCH_MARKER_PREFIX}${markerNonce}_${index}]]${line}`)
        .join('\n');
    return { combinedText, markerNonce };
}

function hasInternalBatchMarkers(text: string): boolean {
    return (text || '').includes(BATCH_MARKER_PREFIX) || /\[\[\s*SLT[\s_-]*BATCH/i.test(text || '');
}

function parseMarkedBatchResponse(translatedText: string, expectedCount: number, markerNonce: string): string[] | null {
    const markerRegex = new RegExp(`\\[\\[SLT_BATCH_${markerNonce}_(\\d+)\\]\\]`, 'g');
    const matches: Array<{ index: number; start: number; markerEnd: number }> = [];

    let match: RegExpExecArray | null;
    while ((match = markerRegex.exec(translatedText)) !== null) {
        matches.push({
            index: Number.parseInt(match[1], 10),
            start: match.index,
            markerEnd: markerRegex.lastIndex
        });
    }

    if (matches.length !== expectedCount) {
        return null;
    }

    const seen = new Set<number>();
    const byIndex = new Array<string>(expectedCount).fill('');

    for (let i = 0; i < matches.length; i++) {
        const current = matches[i];
        const next = matches[i + 1];

        if (current.index < 0 || current.index >= expectedCount || seen.has(current.index)) {
            return null;
        }
        seen.add(current.index);

        const segment = translatedText.slice(current.markerEnd, next ? next.start : translatedText.length);
        byIndex[current.index] = segment.replace(/^\s+/, '').trimEnd();
    }

    if (seen.size !== expectedCount) {
        return null;
    }

    return byIndex;
}

function normalizeTranslatedLine(text: string): string {
    return text
        .replace(/```[a-z0-9_-]*/gi, '')
        .replace(/\[\[\s*SLT[\s_-]*BATCH[^\]]*\]\]/gi, '')
        .replace(/\[\[\s*[A-Za-z0-9]+[_\s-]*BATCH[_\s-]*[A-Za-z0-9]*[_\s-]*\d+\s*\]\]/gi, '')
        .replace(/\[\[\s*[A-Za-z0-9_\s-]*\d+\s*\]\]/g, '')
        .replace(/\bSLT[\s_-]*BATCH[\s_-]*[A-Za-z0-9_-]*\b/gi, '')
        .replace(/^\s*[A-Za-z]{2,12}[_\s-]+\d+\s*\]?\]?\s*/g, '')
        .replace(/\r?\n+/g, ' ')
        .replace(/[\u200B\u2060\uFEFF]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function foldWrapperLineForComparison(text: string): string {
    return (text || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim();
}

function isBatchWrapperLine(line: string): boolean {
    const folded = foldWrapperLineForComparison(line);
    if (!folded) return true;
    if (/^```/.test(folded)) return true;
    return /^(here('|')?s|here is|here are|sure[,!. ]|translation:?|translated lyrics:?|ban dich:?|duoi day|day la)/.test(folded);
}

function removeBatchWrapperLines(text: string): string {
    return (text || '')
        .split(/\r?\n/)
        .filter(line => !isBatchWrapperLine(line))
        .join('\n');
}

function parseBatchTextFallbacks(translatedText: string, expectedCount: number): string[] | null {
    const batchText = removeBatchWrapperLines(translatedText);

    const separatorSplit = batchText
        .split(BATCH_SEPARATOR_REGEX)
        .map(s => normalizeTranslatedLine(s));
    if (separatorSplit.length === expectedCount) {
        return separatorSplit;
    }

    const newlineSplit = batchText
        .split(/\r?\n+/)
        .map(s => normalizeTranslatedLine(s))
        .filter(Boolean);
    if (newlineSplit.length === expectedCount) {
        return newlineSplit;
    }

    return null;
}

function providerSupportsParallelChunking(): boolean {
    if (preferredApi === 'openai' || preferredApi === 'gemini' || preferredApi === 'grok' || preferredApi === 'anthropic') {
        return true;
    }
    if (preferredApi === 'custom') {
        return customApiFormat === 'openai' || customApiFormat === 'gemini';
    }
    return false;
}

function providerHandlesMarkerBatch(): boolean {
    if (preferredApi === 'libretranslate' || preferredApi === 'deepl') {
        return false;
    }
    if (preferredApi === 'custom') {
        return customApiFormat === 'openai' || customApiFormat === 'gemini';
    }
    return true;
}

function getConfiguredParallelCap(): number {
    return Math.min(MAX_PARALLEL_CHUNKS, Math.max(1, Math.floor(maxParallelChunks) || 1));
}

function getParallelChunkCount(lineCount: number): number {
    const cap = getConfiguredParallelCap();
    if (cap < 2) {
        return 1;
    }
    return Math.min(cap, Math.max(2, Math.ceil(lineCount / PARALLEL_TARGET_LINES_PER_CHUNK)));
}

function shouldUseParallelChunking(lineCount: number): boolean {
    return providerSupportsParallelChunking()
        && lineCount >= PARALLEL_CHUNK_MIN_LINES
        && getParallelChunkCount(lineCount) >= 2;
}

function splitIntoChunks<T>(items: T[], chunkCount: number): T[][] {
    const chunks: T[][] = [];
    const baseSize = Math.floor(items.length / chunkCount);
    let remainder = items.length % chunkCount;
    let start = 0;

    for (let i = 0; i < chunkCount && start < items.length; i++) {
        const size = baseSize + (remainder > 0 ? 1 : 0);
        if (remainder > 0) remainder--;
        if (size === 0) break;
        chunks.push(items.slice(start, start + size));
        start += size;
    }

    return chunks;
}

async function translateParallelChunkedBatch(
    lines: string[],
    targetLang: string,
    sourceLang?: string
): Promise<{ translations: string[]; detectedLang?: string }> {
    const chunkCount = getParallelChunkCount(lines.length);
    const chunks = splitIntoChunks(lines, chunkCount);

    const chunkResults = await Promise.all(chunks.map(async chunk => {
        const { combinedText, markerNonce } = buildMarkedBatchPayload(chunk);
        const result = await retryWithBackoff(() => translateText(combinedText, targetLang, sourceLang));
        const parsed =
            parseMarkedBatchResponse(result.translatedText, chunk.length, markerNonce) ||
            parseBatchTextFallbacks(result.translatedText, chunk.length);

        if (!parsed || parsed.length !== chunk.length) {
            throw new Error(`Parallel chunk mismatch: sent ${chunk.length}, got ${parsed?.length ?? 0}`);
        }

        return { translations: parsed, detectedLang: result.detectedLanguage };
    }));

    const translations: string[] = [];
    let detectedLang: string | undefined;
    for (const chunkResult of chunkResults) {
        translations.push(...chunkResult.translations);
        if (!detectedLang && chunkResult.detectedLang) {
            detectedLang = chunkResult.detectedLang;
        }
    }

    return { translations, detectedLang };
}

async function translateChunkedBatch(
    lines: string[],
    targetLang: string,
    chunkSize: number = BATCH_CHUNK_SIZE,
    sourceLang?: string
): Promise<{ translations: string[]; detectedLang?: string }> {
    const translations: string[] = [];
    let detectedLang: string | undefined;

    for (let start = 0; start < lines.length; start += chunkSize) {
        const chunk = lines.slice(start, start + chunkSize);
        const { combinedText, markerNonce } = buildMarkedBatchPayload(chunk);
        const result = await retryWithBackoff(() => translateText(combinedText, targetLang, sourceLang));

        const parsed =
            parseMarkedBatchResponse(result.translatedText, chunk.length, markerNonce) ||
            parseBatchTextFallbacks(result.translatedText, chunk.length);

        if (!parsed || parsed.length !== chunk.length) {
            throw new Error(`Chunked batch mismatch: Sent ${chunk.length}, got ${parsed?.length ?? 0}`);
        }

        if (!detectedLang && result.detectedLanguage) {
            detectedLang = result.detectedLanguage;
        }

        translations.push(...parsed);
    }

    return { translations, detectedLang };
}

async function translateSourceAlignedBatch(lines: string[], targetLang: string, sourceLang?: string): Promise<{ translations: string[]; detectedLang?: string }> {
    if (lines.length === 0) {
        return { translations: [] };
    }

    if (sourceLang && sourceLang !== 'auto' && isSameLanguage(sourceLang, targetLang)) {
        return { translations: [...lines], detectedLang: sourceLang };
    }

    if (lines.length === 1) {
        const result = await retryWithBackoff(() => translateText(lines[0], targetLang, sourceLang));
        return { translations: [result.translatedText], detectedLang: result.detectedLanguage };
    }

    if (canUseBatchArrayProvider()) {
        try {
            const batchResult = await retryWithBackoff(() => translateBatchArray(lines, targetLang));
            if (batchResult.translations.length === lines.length) {
                return batchResult;
            }
        } catch (batchArrayError) {
            if (isNonRetryableProviderError(batchArrayError)) {
                throw batchArrayError;
            }
            warn('Source-aligned batch-array translation unavailable, falling back to marker batching:', batchArrayError);
        }
    }

    if (shouldUseParallelChunking(lines.length)) {
        try {
            const parallelResult = await translateParallelChunkedBatch(lines, targetLang, sourceLang);
            if (parallelResult.translations.length === lines.length) {
                return parallelResult;
            }
        } catch (parallelError) {
            warn('Source-aligned parallel chunked batch failed, falling back to single marker batch:', parallelError);
        }
    }

    if (providerHandlesMarkerBatch()) {
        try {
            const { combinedText, markerNonce } = buildMarkedBatchPayload(lines);
            const result = await retryWithBackoff(() => translateText(combinedText, targetLang, sourceLang));
            const parsed =
                parseMarkedBatchResponse(result.translatedText, lines.length, markerNonce) ||
                parseBatchTextFallbacks(result.translatedText, lines.length);

            if (parsed && parsed.length === lines.length) {
                return { translations: parsed, detectedLang: result.detectedLanguage };
            }
        } catch (markerBatchError) {
            warn('Source-aligned marker batch failed, falling back to chunked batch:', markerBatchError);
        }

        try {
            return await translateChunkedBatch(lines, targetLang, BATCH_CHUNK_SIZE, sourceLang);
        } catch (chunkedError) {
            warn('Source-aligned chunked batch failed, falling back to per-line translation:', chunkedError);
        }
    }

    const translations: string[] = [];
    let detectedLang: string | undefined;
    for (const line of lines) {
        const result = await retryWithBackoff(() => translateText(line, targetLang, sourceLang));
        translations.push(result.translatedText);
        if (!detectedLang && result.detectedLanguage) {
            detectedLang = result.detectedLanguage;
        }
    }

    return { translations, detectedLang };
}

async function translateMixedSourceChunks(
    items: { index: number; text: string }[],
    targetLang: string,
    fallbackSourceLang?: string
): Promise<{ translations: string[]; detectedLang?: string }> {
    const translations = new Array<string>(items.length);
    const groups = new Map<string, { localIndex: number; text: string }[]>();
    let detectedLang: string | undefined;

    items.forEach((item, localIndex) => {
        const sourceLang = getLineSourceLangHint(item.text, targetLang, fallbackSourceLang, true) || 'auto';
        const normalizedSourceLang = normalizeSourceLangHint(sourceLang);

        if (normalizedSourceLang !== 'auto' && isSameLanguage(normalizedSourceLang, targetLang)) {
            translations[localIndex] = item.text;
            return;
        }

        const groupKey = normalizedSourceLang || 'auto';
        const group = groups.get(groupKey) || [];
        group.push({ localIndex, text: item.text });
        groups.set(groupKey, group);
    });

    for (const [sourceLang, group] of groups) {
        const hint = sourceLang === 'auto' ? undefined : sourceLang;
        const result = await translateSourceAlignedBatch(group.map(item => item.text), targetLang, hint);

        result.translations.forEach((translated, groupIndex) => {
            translations[group[groupIndex].localIndex] = translated;
        });

        if (!detectedLang && result.detectedLang) {
            detectedLang = result.detectedLang;
        }
    }

    return {
        translations: items.map((item, index) => translations[index] || item.text),
        detectedLang
    };
}

export async function translateText(text: string, targetLang: string, sourceLang?: string): Promise<TranslationResult> {
    if (isInterjectionLine(text)) {
        return {
            originalText: text,
            translatedText: text,
            targetLanguage: targetLang,
            wasTranslated: false
        };
    }

    const cached = getCachedTranslation(text, targetLang);
    if (cached) {
        return {
            originalText: text,
            translatedText: cached,
            targetLanguage: targetLang
        };
    }

    const tryGoogle = async () => {
        const result = await translateWithGoogle(text, targetLang, sourceLang);
        return { translation: result.translation, detectedLang: result.detectedLang };
    };

    const tryLibreTranslate = async () => {
        const translation = await translateWithLibreTranslate(text, targetLang);
        return { translation, detectedLang: undefined };
    };

    const tryCustom = async () => {
        const result = await translateWithCustomApi(text, targetLang);
        return { translation: result.translation, detectedLang: result.detectedLang };
    };

    const tryDeepL = async () => {
        const result = await translateWithDeepL(text, targetLang);
        return { translation: result.translation, detectedLang: result.detectedLang };
    };

    const tryOpenAI = async () => {
        const result = await translateWithOpenAI(text, targetLang);
        return { translation: result.translation, detectedLang: result.detectedLang };
    };

    const tryGemini = async () => {
        const result = await translateWithGemini(text, targetLang);
        return { translation: result.translation, detectedLang: result.detectedLang };
    };

    const tryGrok = async () => {
        const result = await translateWithGrok(text, targetLang);
        return { translation: result.translation, detectedLang: result.detectedLang };
    };

    const tryAnthropic = async () => {
        const result = await translateWithAnthropic(text, targetLang);
        return { translation: result.translation, detectedLang: result.detectedLang };
    };

    let primaryApi: () => Promise<{ translation: string; detectedLang?: string }>;
    let fallbackApis: { name: string, fn: () => Promise<{ translation: string; detectedLang?: string }> }[] = [];

    switch (preferredApi) {
        case 'libretranslate':
            primaryApi = tryLibreTranslate;
            fallbackApis = [{ name: 'google', fn: tryGoogle }];
            break;
        case 'deepl':
            primaryApi = tryDeepL;
            fallbackApis = [{ name: 'google', fn: tryGoogle }];
            break;
        case 'openai':
            primaryApi = tryOpenAI;
            fallbackApis = [{ name: 'google', fn: tryGoogle }];
            break;
        case 'gemini':
            primaryApi = tryGemini;
            fallbackApis = [{ name: 'google', fn: tryGoogle }];
            break;
        case 'grok':
            primaryApi = tryGrok;
            fallbackApis = [{ name: 'google', fn: tryGoogle }];
            break;
        case 'anthropic':
            primaryApi = tryAnthropic;
            fallbackApis = [{ name: 'google', fn: tryGoogle }];
            break;
        case 'custom':
            primaryApi = tryCustom;
            fallbackApis = [{ name: 'google', fn: tryGoogle }, { name: 'libretranslate', fn: tryLibreTranslate }];
            break;
        case 'google':
        default:
            primaryApi = tryGoogle;
            fallbackApis = [{ name: 'libretranslate', fn: tryLibreTranslate }];
            break;
    }

    try {
        const result = await primaryApi();
        if (!hasInternalBatchMarkers(text) && isRunawayTranslation(text, result.translation)) {
            throw new Error(`Provider returned ${result.translation.length} characters for a ${text.trim().length}-character line`);
        }

        cacheTranslation(text, targetLang, result.translation, preferredApi);
        return {
            originalText: text,
            translatedText: result.translation,
            detectedLanguage: result.detectedLang,
            targetLanguage: targetLang,
            wasTranslated: true
        };
    } catch (primaryError) {
        if (isNonRetryableProviderError(primaryError)) {
            throw primaryError;
        }
        if (hasInternalBatchMarkers(text)) {
            if (isProviderOverloadError(primaryError)) {
                throw primaryError;
            }
            const message = primaryError instanceof Error ? primaryError.message : String(primaryError || 'Provider failed');
            throw new NonRetryableProviderError(message);
        }
        warn(`Primary API (${preferredApi}) failed, trying fallbacks:`, primaryError);

        for (const fallbackApi of fallbackApis) {
            try {
                const result = await fallbackApi.fn();
                if (!hasInternalBatchMarkers(text) && isRunawayTranslation(text, result.translation)) {
                    throw new Error(`Fallback returned ${result.translation.length} characters for a ${text.trim().length}-character line`);
                }

                cacheTranslation(text, targetLang, result.translation, fallbackApi.name);
                return {
                    originalText: text,
                    translatedText: result.translation,
                    detectedLanguage: result.detectedLang,
                    targetLanguage: targetLang,
                    wasTranslated: true
                };
            } catch (fallbackError) {
                warn(`Fallback API (${fallbackApi.name}) failed:`, fallbackError);
                continue;
            }
        }

        logError('All translation services failed');
        throw new Error('Translation failed. Please try again later.');
    }
}

function inferDominantSourceLangFromLines(lines: string[]): string | undefined {
    let zh = 0, ja = 0, ko = 0;
    const zhLines: string[] = [];
    for (const line of lines) {
        if (!line) continue;
        if (/[぀-ヿ]/.test(line)) { ja++; continue; }
        if (/[가-힯ᄀ-ᇿ]/.test(line)) { ko++; continue; }
        if (/[一-鿿㐀-䶿]/.test(line)) { zh++; zhLines.push(line); continue; }
    }
    if (ja > 0 && ja >= zh && ja >= ko) return 'ja';
    if (ko > 0 && ko >= zh && ko >= ja) return 'ko';
    if (zh > 0) return detectChineseScript(zhLines.join('\n'));
    return undefined;
}

function buildMetricsForCache(session: MetricsSession, startedAt: number): TrackCacheMetrics | undefined {
    if (session.apiCalls === 0) return undefined;
    const model = getActiveModelName();
    return {
        model,
        durationMs: Date.now() - startedAt,
        apiCalls: session.apiCalls,
        inputTokens: session.inputTokens > 0 ? session.inputTokens : undefined,
        outputTokens: session.outputTokens > 0 ? session.outputTokens : undefined,
        totalTokens: session.totalTokens > 0 ? session.totalTokens : undefined
    };
}

export async function translateLyrics(
    lines: string[],
    targetLang: string,
    trackUri?: string,
    detectedSourceLang?: string,
    skipTrackCache: boolean = false
): Promise<TranslationResult[]> {
    const metricsSession = beginMetricsSession();
    const metricsStartedAt = Date.now();
    const previousSongContext = activeSongContext;
    activeSongContext = resolveSongContext(trackUri, targetLang);
    try {
        return await translateLyricsInner(lines, targetLang, trackUri, detectedSourceLang, metricsSession, metricsStartedAt, skipTrackCache);
    } finally {
        activeSongContext = previousSongContext;
        endMetricsSession(metricsSession);
    }
}

function buildSourceLanguageCorpus(lines: string[]): string {
    return lines
        .filter(line => line && line.trim().length > 0)
        .join(' ')
        .slice(0, 4000);
}

function detectCorpusLanguageStrict(lines: string[]): { code: string; confidence: number } | null {
    const corpus = buildSourceLanguageCorpus(lines);
    if (corpus.length < 4) return null;
    return detectLanguageHeuristic(corpus);
}

function buildSameLanguagePassthrough(lines: string[], targetLang: string, detectedLang: string): TranslationResult[] {
    return lines.map(line => ({
        originalText: line,
        translatedText: line,
        targetLanguage: targetLang,
        detectedLanguage: detectedLang,
        wasTranslated: false,
        source: 'cache' as const
    }));
}

async function translateLyricsInner(
    lines: string[],
    targetLang: string,
    trackUri: string | undefined,
    detectedSourceLang: string | undefined,
    metricsSession: MetricsSession,
    metricsStartedAt: number,
    skipTrackCache: boolean = false
): Promise<TranslationResult[]> {
    const currentTrackUri = trackUri || getCurrentTrackUri();
    const sourceFingerprint = computeSourceLyricsFingerprint(lines);
    const lineLanguages = getConfidentLineLanguages(lines);
    const hasMixedSourceLanguages = lineLanguages.size > 1;

    if (!detectedSourceLang || detectedSourceLang === 'auto' || detectedSourceLang === 'unknown') {
        const inferred = inferDominantSourceLangFromLines(lines);
        if (inferred) {
            detectedSourceLang = inferred;
        }
    } else {
        detectedSourceLang = refineChineseLanguageCode(detectedSourceLang, lines);
    }

    if (isRomanizedTextUnderNonLatinLang(detectedSourceLang, lines)) {
        detectedSourceLang = undefined;
    }

    const sameLangFromHint = detectedSourceLang && detectedSourceLang !== 'auto' && detectedSourceLang !== 'unknown' && isSameLanguage(detectedSourceLang, targetLang);
    const confidentLineLangs = Array.from(lineLanguages);
    const NON_LATIN_SCRIPT_RE = /[぀-ヿ㐀-䶿一-鿿가-힯ᄀ-ᇿЀ-ӿ؀-ۿ֐-׿฀-๿ऀ-ॿͰ-Ͽ]/;
    const targetBase = targetLang.toLowerCase().split('-')[0].split('_')[0];
    const targetIsLatin = !['ja', 'zh', 'ko', 'ru', 'uk', 'bg', 'sr', 'mk', 'be', 'ar', 'he', 'th', 'hi', 'el'].includes(targetBase);
    const hasConfidentNonTargetLine = lines.some(line => {
        if (!line || !line.trim()) return false;
        const hasNonLatin = NON_LATIN_SCRIPT_RE.test(line);
        return targetIsLatin ? hasNonLatin : (!hasNonLatin && /[A-Za-z]/.test(line));
    });
    const sameLangFromLines = !hasMixedSourceLanguages && confidentLineLangs.length > 0 && confidentLineLangs.every(lang => isSameLanguage(lang, targetLang));
    let sameLangFromCorpus = false;
    if (!sameLangFromHint && !sameLangFromLines) {
        const corpusDetection = detectCorpusLanguageStrict(lines);
        if (corpusDetection && corpusDetection.confidence >= 0.6 && isSameLanguage(corpusDetection.code, targetLang)) {
            sameLangFromCorpus = true;
            if (!detectedSourceLang || detectedSourceLang === 'auto' || detectedSourceLang === 'unknown') {
                detectedSourceLang = corpusDetection.code;
            }
        }
    }

    if ((sameLangFromHint || sameLangFromLines || sameLangFromCorpus) && !hasConfidentNonTargetLine) {
        if (currentTrackUri && !skipTrackCache) {
            deleteTrackCache(currentTrackUri, targetLang);
        }
        return buildSameLanguagePassthrough(lines, targetLang, detectedSourceLang || targetLang);
    }

    if (hasConfidentNonTargetLine && detectedSourceLang && isSameLanguage(detectedSourceLang, targetLang)) {
        detectedSourceLang = undefined;
    }

    if (currentTrackUri && !skipTrackCache) {
        const trackCache = getTrackCache(currentTrackUri, targetLang);
        if (trackCache && isRomanizedTextUnderNonLatinLang(trackCache.lang, lines)) {
            forgetCachedTranslations(currentTrackUri, targetLang, lines);
        } else if (trackCache && trackCache.lines.length === lines.length) {
            if (shouldInvalidateSameLanguageTrackCache(trackCache.lang, targetLang, lines, trackCache.lines)) {
                deleteTrackCache(currentTrackUri, targetLang);
            } else if (trackCache.sourceFingerprint && trackCache.sourceFingerprint === sourceFingerprint) {
                if (!shouldInvalidateTrackCacheForMixedContent(lines, trackCache.lines, targetLang)) {
                    return lines.map((line, index) => ({
                        originalText: line,
                        translatedText: trackCache.lines[index] || line,
                        targetLanguage: targetLang,
                        wasTranslated: trackCache.lines[index] !== line,
                        source: 'cache' as const,
                        apiProvider: trackCache.api
                    }));
                }

                deleteTrackCache(currentTrackUri, targetLang);
            } else {
                deleteTrackCache(currentTrackUri, targetLang);
            }
        }
    }

    const results: TranslationResult[] = [];
    const cachedResults: Map<number, TranslationResult> = new Map();
    const uncachedLines: { index: number; text: string }[] = [];
    const lineCacheSnapshot = storage.getJSON<TranslationCache>('translation-cache', {});

    lines.forEach((line, index) => {
        if (!line.trim() || isInterjectionLine(line)) {
            cachedResults.set(index, {
                originalText: line,
                translatedText: line,
                targetLanguage: targetLang,
                wasTranslated: false,
                source: 'cache'
            });
        } else {
            const cached = getCachedTranslation(line, targetLang);
            if (cached) {
                const lineKey = `${targetLang}:${line}`;
                const lineCacheEntry = lineCacheSnapshot[lineKey];
                cachedResults.set(index, {
                    originalText: line,
                    translatedText: cached,
                    targetLanguage: targetLang,
                    wasTranslated: cached !== line,
                    source: 'cache',
                    apiProvider: lineCacheEntry?.api
                });
            } else {
                uncachedLines.push({ index, text: line });
            }
        }
    });

    if (uncachedLines.length === 0) {
        const finalResults = lines.map((_, index) => cachedResults.get(index)!);
        const someTranslated = finalResults.some(r => r.wasTranslated);

        if (currentTrackUri && someTranslated && !skipTrackCache) {
            const translatedLines = finalResults.map(r => r.translatedText);
            setTrackCache(
                currentTrackUri,
                targetLang,
                markRomanizedTrackLang(detectedSourceLang || 'auto', lines),
                translatedLines,
                preferredApi,
                sourceFingerprint,
                undefined,
                undefined,
                lines,
                buildMetricsForCache(metricsSession, metricsStartedAt)
            );
        }

        return finalResults;
    }

    let detectedLang = detectedSourceLang || 'auto';

    try {
        let translatedLines: string[] | null = null;

        if (!hasMixedSourceLanguages && canUseBatchArrayProvider() && uncachedLines.length > 1) {
            try {
                const batchResult = await retryWithBackoff(() => translateBatchArray(uncachedLines.map(l => l.text), targetLang));
                translatedLines = batchResult.translations;
                if (batchResult.detectedLang) {
                    detectedLang = batchResult.detectedLang;
                }
            } catch (batchArrayError) {
                if (isNonRetryableProviderError(batchArrayError)) {
                    throw batchArrayError;
                }
                warn('Batch-array translation unavailable, falling back to marker batching:', batchArrayError);
            }
        }

        if (!translatedLines && !hasMixedSourceLanguages && shouldUseParallelChunking(uncachedLines.length)) {
            try {
                const parallelResult = await translateParallelChunkedBatch(uncachedLines.map(l => l.text), targetLang, detectedSourceLang);
                if (parallelResult.translations.length === uncachedLines.length) {
                    translatedLines = parallelResult.translations;
                    if (parallelResult.detectedLang) {
                        detectedLang = parallelResult.detectedLang;
                    }
                }
            } catch (parallelError) {
                warn('Parallel chunked batch failed, falling back to single marker batch:', parallelError);
            }
        }

        if (!translatedLines && !hasMixedSourceLanguages && providerHandlesMarkerBatch()) {
            const { combinedText, markerNonce } = buildMarkedBatchPayload(uncachedLines.map(l => l.text));
            const result = await retryWithBackoff(() => translateText(combinedText, targetLang, detectedSourceLang));
            translatedLines =
                parseMarkedBatchResponse(result.translatedText, uncachedLines.length, markerNonce) ||
                parseBatchTextFallbacks(result.translatedText, uncachedLines.length);

            if (result.detectedLanguage) {
                detectedLang = result.detectedLanguage;
            }
        }

        if (!hasMixedSourceLanguages && (!translatedLines || translatedLines.length !== uncachedLines.length) && uncachedLines.length > 1 && providerHandlesMarkerBatch()) {
            warn(`Primary batch parse failed for ${uncachedLines.length} lines, trying chunked batch mode (${BATCH_CHUNK_SIZE}/request)`);
            try {
                const chunked = await translateChunkedBatch(uncachedLines.map(l => l.text), targetLang, BATCH_CHUNK_SIZE, detectedSourceLang);
                translatedLines = chunked.translations;
                if (chunked.detectedLang) {
                    detectedLang = chunked.detectedLang;
                }
            } catch (chunkedError) {
                warn('Chunked batch failed, falling back to per-line translation:', chunkedError);
                translatedLines = null;
            }
        }

        if (hasMixedSourceLanguages && (!translatedLines || translatedLines.length !== uncachedLines.length)) {
            const mixedResult = await translateMixedSourceChunks(uncachedLines, targetLang, detectedSourceLang);
            translatedLines = mixedResult.translations;
            detectedLang = mixedResult.detectedLang || 'mixed';
        }

        if (!translatedLines || translatedLines.length !== uncachedLines.length) {
            warn(`Batch parsing unreliable for target ${targetLang}, translating line-by-line (${uncachedLines.length} lines)`);
            const perLineResults: string[] = [];
            for (const item of uncachedLines) {
                try {
                    const lineSourceLang = getLineSourceLangHint(item.text, targetLang, detectedSourceLang, hasMixedSourceLanguages);
                    const single = await retryWithBackoff(() => translateText(item.text, targetLang, lineSourceLang), 1);
                    perLineResults.push(single.translatedText);
                    if (single.detectedLanguage && !hasMixedSourceLanguages && detectedLang === (detectedSourceLang || 'auto')) {
                        detectedLang = single.detectedLanguage;
                    }
                } catch (singleError) {
                    warn('Per-line translation failed for line:', item.index, singleError);
                    perLineResults.push(item.text);
                }
            }
            translatedLines = perLineResults;
        }

        if (!translatedLines || translatedLines.length !== uncachedLines.length) {
            throw new Error(`Translation mismatch: Sent ${uncachedLines.length} lines, got ${translatedLines?.length ?? 0}.`);
        }

        for (let i = 0; i < uncachedLines.length; i++) {
            const item = uncachedLines[i];
            if (!item.text.trim()) continue;
            if (normalizeTranslatedLine(translatedLines[i] || '')) continue;
            try {
                const lineSourceLang = getLineSourceLangHint(item.text, targetLang, detectedSourceLang, hasMixedSourceLanguages);
                const single = await retryWithBackoff(() => translateText(item.text, targetLang, lineSourceLang), 1);
                if (normalizeTranslatedLine(single.translatedText || '')) {
                    translatedLines[i] = single.translatedText;
                }
            } catch (blankLineError) {
                warn('Re-translation of blank batch line failed:', item.index, blankLineError);
            }
        }

        uncachedLines.forEach((item, i) => {
            cachedResults.set(item.index, {
                originalText: item.text,
                translatedText: normalizeTranslatedLine(translatedLines[i] || '') || item.text,
                targetLanguage: targetLang,
                wasTranslated: (normalizeTranslatedLine(translatedLines[i] || '') || item.text) !== item.text,
                source: 'api',
                apiProvider: preferredApi
            });
        });

        const repairCache = storage.getJSON<TranslationCache>('translation-cache', {});
        for (const item of uncachedLines) {
            const existing = cachedResults.get(item.index);
            const initialTranslation = existing?.translatedText || item.text;
            let repairedTranslation = await repairMixedLineTranslation(item.text, initialTranslation, targetLang);
            let finalTranslation = normalizeTranslatedLine(repairedTranslation || '') || item.text;
            const sourceAndTargetMatch = isSameLanguage(detectedLang, targetLang);

            const sourceIsNonLatin = sourceHasNonLatinScript(item.text);
            const targetWantsLatin = targetLangIsLatinScript(targetLang);
            const runawayOutput = isRunawayTranslation(item.text, finalTranslation);
            const suspiciousOutput =
                runawayOutput ||
                looksLikeMarkerDebris(finalTranslation) ||
                (sourceIsNonLatin && targetWantsLatin && finalTranslation === item.text);

            if (suspiciousOutput) {
                try {
                    const lineSourceLang = getLineSourceLangHint(item.text, targetLang, detectedSourceLang, hasMixedSourceLanguages);
                    const direct = await retryWithBackoff(() => translateText(item.text, targetLang, lineSourceLang), 1);
                    const directNormalized = normalizeTranslatedLine(direct.translatedText || '');
                    if (directNormalized && !looksLikeMarkerDebris(directNormalized) && !isRunawayTranslation(item.text, directNormalized)) {
                        finalTranslation = directNormalized;
                    } else if (runawayOutput) {
                        finalTranslation = item.text;
                    }
                } catch (directError) {
                    warn('Direct re-translation failed for suspicious line:', item.index, directError);
                    if (runawayOutput) finalTranslation = item.text;
                }
            }

            const latinLineInMixedScriptTrack = targetWantsLatin && hasConfidentNonTargetLine && !sourceIsNonLatin;
            if ((sourceAndTargetMatch || latinLineInMixedScriptTrack) && !hasMeaningfulTranslationDifference(item.text, finalTranslation, targetLang)) {
                finalTranslation = item.text;
            }

            if (finalTranslation !== item.text) {
                setCacheEntry(repairCache, item.text, targetLang, finalTranslation, preferredApi);
            }

            cachedResults.set(item.index, {
                originalText: item.text,
                translatedText: finalTranslation,
                targetLanguage: targetLang,
                wasTranslated: finalTranslation !== item.text,
                source: 'api',
                apiProvider: preferredApi
            });
        }

        pruneTranslationCache(repairCache);
        storage.setJSON('translation-cache', repairCache);
    } catch (error) {
        logError('Batch translation failed (fallback disabled to prevent rate limits):', error);
        reportProviderFailure(error);

        for (const item of uncachedLines) {
            cachedResults.set(item.index, {
                originalText: item.text,
                translatedText: item.text,
                targetLanguage: targetLang,
                wasTranslated: false,
                source: 'api'
            });
        }
    }

    for (let i = 0; i < lines.length; i++) {
        results.push(cachedResults.get(i)!);
    }

    const meaningfulCount = results.reduce(
        (count, r) => (r.wasTranslated && hasMeaningfulTranslationDifference(r.originalText, r.translatedText, targetLang, detectedLang) ? count + 1 : count),
        0
    );

    if (meaningfulCount === 0) {
        for (let i = 0; i < results.length; i++) {
            const r = results[i];
            if (!r.wasTranslated) continue;
            results[i] = {
                ...r,
                translatedText: r.originalText,
                wasTranslated: false
            };
        }
        if (currentTrackUri && !skipTrackCache) {
            deleteTrackCache(currentTrackUri, targetLang);
        }
        return results;
    }

    const someTranslated = results.some(r => r.wasTranslated);
    if (currentTrackUri && results.length > 0 && someTranslated && !skipTrackCache) {
        const translatedLines = results.map(r => r.translatedText);
        setTrackCache(
            currentTrackUri,
            targetLang,
            markRomanizedTrackLang(detectedLang, lines),
            translatedLines,
            preferredApi,
            sourceFingerprint,
            undefined,
            undefined,
            lines,
            buildMetricsForCache(metricsSession, metricsStartedAt)
        );
    }

    return results;
}

export function clearTranslationCache(): void {
    storage.remove('translation-cache');
    clearAllTrackCache();
}

export function getCacheStats(): {
    entries: number;
    oldestTimestamp: number | null;
    sizeBytes: number;
    trackCount?: number;
    totalLines?: number;
} {
    const lineCache = storage.getJSON<TranslationCache>('translation-cache', {});
    if (pruneTranslationCache(lineCache)) {
        storage.setJSON('translation-cache', lineCache);
    }
    const lineKeys = Object.keys(lineCache);

    const trackStats = getTrackCacheStats();

    let lineSizeBytes = 0;
    let lineOldestTimestamp: number | null = null;

    if (lineKeys.length > 0) {
        const timestamps = lineKeys.map(k => lineCache[k].timestamp);
        lineSizeBytes = JSON.stringify(lineCache).length * 2;
        lineOldestTimestamp = Math.min(...timestamps);
    }

    const oldestTimestamp = lineOldestTimestamp !== null && trackStats.oldestTimestamp !== null
        ? Math.min(lineOldestTimestamp, trackStats.oldestTimestamp)
        : lineOldestTimestamp || trackStats.oldestTimestamp;

    return {
        entries: lineKeys.length + trackStats.trackCount,
        oldestTimestamp,
        sizeBytes: lineSizeBytes + trackStats.sizeBytes,
        trackCount: trackStats.trackCount,
        totalLines: trackStats.totalLines
    };
}

export function getCachedTranslations(): Array<{ original: string; translated: string; language: string; date: Date; api?: string }> {
    const cache = storage.getJSON<TranslationCache>('translation-cache', {});
    if (pruneTranslationCache(cache)) {
        storage.setJSON('translation-cache', cache);
    }
    const entries: Array<{ original: string; translated: string; language: string; date: Date; api?: string }> = [];

    for (const key of Object.keys(cache)) {
        const [lang, ...textParts] = key.split(':');
        const original = textParts.join(':');
        entries.push({
            original,
            translated: cache[key].translation,
            language: lang,
            date: new Date(cache[key].timestamp),
            api: cache[key].api
        });
    }

    entries.sort((a, b) => b.date.getTime() - a.date.getTime());

    return entries;
}

export function deleteCachedTranslation(original: string, language: string): boolean {
    const cache = storage.getJSON<TranslationCache>('translation-cache', {});
    const key = `${language}:${original}`;

    if (cache[key]) {
        delete cache[key];
        storage.setJSON('translation-cache', cache);
        return true;
    }
    return false;
}

export function deleteTrackCacheEntry(trackUri: string, targetLang?: string): void {
    deleteTrackCache(trackUri, targetLang);
}

export function providerSupportsWordBreakdown(): boolean {
    return true;
}

type BreakdownKind = 'model' | 'machine';

function breakdownKindFor(api: ApiPreference = preferredApi): BreakdownKind {
    return VARIANT_CAPABLE_APIS.includes(api) ? 'model' : 'machine';
}

const MACHINE_WORD_LOOKUP_LIMIT = 24;
const MACHINE_WORD_SINGLE_FALLBACK_LIMIT = 12;

function splitLookupLines(text: string): string[] {
    return (text || '').replace(/\r\n?/g, '\n').split('\n').map(line => line.trim());
}

async function lookupWordsWithGoogle(words: string[], targetLang: string, sourceLang?: string): Promise<string[] | null> {
    await rateLimitedDelay();
    const joined = await translateWithGoogle(words.join('\n'), targetLang, sourceLang);
    const lines = splitLookupLines(joined.translation);
    while (lines.length > words.length && !lines[lines.length - 1]) lines.pop();
    if (lines.length === words.length && lines.every(Boolean)) return lines;

    if (words.length > MACHINE_WORD_SINGLE_FALLBACK_LIMIT) return null;
    const singles = await Promise.all(words.map(async word => {
        try {
            const result = await translateWithGoogle(word, targetLang, sourceLang);
            return result.translation.trim();
        } catch {
            return '';
        }
    }));
    return singles.some(Boolean) ? singles : null;
}

async function lookupWordsWithMachineTranslation(words: string[], targetLang: string, sourceLang?: string): Promise<string[] | null> {
    if (preferredApi === 'deepl' || preferredApi === 'libretranslate') {
        try {
            await rateLimitedDelay();
            const result = await translateBatchArray(words, targetLang);
            const translations = result.translations.map(value => (value || '').trim());
            if (translations.length === words.length && translations.some(Boolean)) return translations;
        } catch (lookupError) {
            warn('Word lookup via primary provider failed, using Google:', lookupError);
        }
    }
    return lookupWordsWithGoogle(words, targetLang, sourceLang);
}

async function requestMachineBreakdown(sourceText: string, targetLang: string, sourceLang?: string): Promise<BreakdownToken[] | null> {
    const words = segmentSourceText(sourceText);
    if (words.length === 0 || words.length > MACHINE_WORD_LOOKUP_LIMIT) return null;

    const unique = Array.from(new Set(words));
    const translations = await lookupWordsWithMachineTranslation(unique, targetLang, sourceLang);
    if (!translations) return null;

    const byWord = new Map<string, string>();
    unique.forEach((word, index) => byWord.set(word, translations[index] || ''));

    const tokens: BreakdownToken[] = words.map(word => ({
        source: word,
        target: byWord.get(word) || '',
        confidence: 'medium'
    }));
    return tokens.some(token => token.target) ? tokens : null;
}

async function requestModelCompletion(prompt: string, maxTokens: number): Promise<string> {
    if (preferredApi === 'openai') {
        if (!openaiApiKey) throw createProviderConfigError('OpenAI API key not configured. Set it in Settings.');
        const data = await postJsonProvider(
            'https://api.openai.com/v1/chat/completions',
            {
                model: normalizeOpenAIModelName(openaiModel),
                messages: [{ role: 'user', content: prompt }],
                max_completion_tokens: maxTokens
            },
            { 'Authorization': `Bearer ${openaiApiKey}`, 'Content-Type': 'application/json' },
            'OpenAI breakdown',
            { preferCosmos: true }
        );
        recordApiUsage(extractOpenAIUsage(data));
        return data?.choices?.[0]?.message?.content?.trim() || '';
    }

    if (preferredApi === 'gemini') {
        if (!geminiApiKey) throw createProviderConfigError('Gemini API key not configured. Set it in Settings.');
        const data = await postJsonProvider(
            getGeminiGenerateContentUrl(geminiModel),
            {
                contents: [{ parts: [{ text: prompt }] }],
                generationConfig: { temperature: 0, maxOutputTokens: maxTokens }
            },
            getGeminiHeaders(geminiApiKey),
            'Gemini breakdown',
            { preferCosmos: true }
        );
        recordApiUsage(extractGeminiUsage(data));
        return data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
    }

    if (preferredApi === 'grok') {
        if (!grokApiKey) throw createProviderConfigError('Grok (xAI) API key not configured. Set it in Settings.');
        const data = await postJsonProvider(
            'https://api.x.ai/v1/chat/completions',
            {
                model: normalizeGrokModelName(grokModel),
                messages: [{ role: 'user', content: prompt }],
                temperature: 0,
                max_tokens: maxTokens
            },
            { 'Authorization': `Bearer ${grokApiKey}`, 'Content-Type': 'application/json' },
            'Grok breakdown',
            { preferCosmos: true }
        );
        recordApiUsage(extractOpenAIUsage(data));
        return data?.choices?.[0]?.message?.content?.trim() || '';
    }

    if (preferredApi === 'anthropic') {
        if (!anthropicApiKey) throw createProviderConfigError('Claude (Anthropic) API key not configured. Set it in Settings.');
        const model = normalizeAnthropicModelName(anthropicModel);
        const body: Record<string, unknown> = {
            model,
            max_tokens: maxTokens,
            messages: [{ role: 'user', content: prompt }]
        };
        if (anthropicModelSupportsThinkingToggle(model)) {
            body.thinking = { type: 'disabled' };
        }
        const data = await postJsonProvider(
            'https://api.anthropic.com/v1/messages',
            body,
            {
                'x-api-key': anthropicApiKey,
                'anthropic-version': '2023-06-01',
                'anthropic-dangerous-direct-browser-access': 'true',
                'Content-Type': 'application/json'
            },
            'Claude breakdown',
            { preferCosmos: true }
        );
        recordApiUsage(extractAnthropicUsage(data));
        if (Array.isArray(data.content)) {
            const textBlock = data.content.find((block: any) => block?.type === 'text' && typeof block.text === 'string');
            return textBlock?.text?.trim() || '';
        }
        return '';
    }

    if (preferredApi === 'custom') {
        const url = validateCustomApiUrl();
        if (!url) throw createProviderConfigError('Custom API URL not configured. Set it in Settings.');
        if (customApiFormat === 'gemini') {
            const data = await postJsonProvider(
                url,
                {
                    contents: [{ parts: [{ text: prompt }] }],
                    generationConfig: { temperature: 0, maxOutputTokens: maxTokens }
                },
                getCustomApiHeaders('gemini'),
                'Custom breakdown',
                { preferCosmos: true }
            );
            recordApiUsage(extractGeminiUsage(data));
            return data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
        }
        const data = await postJsonProvider(
            url,
            {
                model: customApiModel || undefined,
                messages: [{ role: 'user', content: prompt }],
                max_tokens: maxTokens
            },
            getCustomApiHeaders('openai'),
            'Custom breakdown',
            { preferCosmos: true }
        );
        recordApiUsage(extractOpenAIUsage(data));
        return data?.choices?.[0]?.message?.content?.trim() || '';
    }

    throw new Error(`Word breakdown is not supported by the ${preferredApi} provider`);
}

interface BreakdownCacheEntry {
    tokens: BreakdownToken[];
    timestamp: number;
    kind?: BreakdownKind;
}

type BreakdownCache = Record<string, BreakdownCacheEntry>;

const BREAKDOWN_CACHE_KEY = 'breakdown-cache';
const BREAKDOWN_CACHE_LIMIT = 1000;
const BREAKDOWN_BATCH_WINDOW_MS = 300;
const BREAKDOWN_BATCH_MAX_LINES = 10;
const BREAKDOWN_BATCH_MAX_TOKENS = 8192;
const inFlightBreakdowns = new Map<string, Promise<BreakdownToken[] | null>>();
let breakdownMemo: BreakdownCache | null = null;

interface QueuedBreakdown {
    text: string;
    sourceLang?: string;
    targetLang: string;
    resolve: (tokens: BreakdownToken[] | null) => void;
}

let breakdownQueue: QueuedBreakdown[] = [];
let breakdownFlushTimer: ReturnType<typeof setTimeout> | null = null;
let breakdownChain: Promise<void> = Promise.resolve();

function loadBreakdownCache(): BreakdownCache {
    if (!breakdownMemo) breakdownMemo = storage.getJSON<BreakdownCache>(BREAKDOWN_CACHE_KEY, {});
    return breakdownMemo;
}

export function getCachedWordBreakdown(sourceText: string, targetLang: string): BreakdownToken[] | null {
    const entry = loadBreakdownCache()[breakdownCacheKey(sourceText, targetLang)];
    if (!entry?.tokens?.length) return null;
    return (entry.kind || 'model') === breakdownKindFor() ? entry.tokens : null;
}

function storeWordBreakdowns(entries: { sourceText: string; targetLang: string; tokens: BreakdownToken[] }[], kind: BreakdownKind): void {
    if (entries.length === 0) return;
    const cache = loadBreakdownCache();
    const now = Date.now();
    for (const entry of entries) {
        cache[breakdownCacheKey(entry.sourceText, entry.targetLang)] = { tokens: entry.tokens, timestamp: now, kind };
    }

    const keys = Object.keys(cache);
    if (keys.length > BREAKDOWN_CACHE_LIMIT) {
        keys
            .sort((a, b) => (cache[a].timestamp || 0) - (cache[b].timestamp || 0))
            .slice(0, keys.length - BREAKDOWN_CACHE_LIMIT)
            .forEach(key => delete cache[key]);
    }

    storage.setJSON(BREAKDOWN_CACHE_KEY, cache);
}

export function clearWordBreakdownCache(): void {
    breakdownMemo = null;
    storage.remove(BREAKDOWN_CACHE_KEY);
}

function enqueueModelBreakdown(text: string, sourceLang: string | undefined, targetLang: string): Promise<BreakdownToken[] | null> {
    return new Promise(resolve => {
        breakdownQueue.push({ text, sourceLang, targetLang, resolve });
        if (breakdownQueue.length >= BREAKDOWN_BATCH_MAX_LINES) {
            flushBreakdownQueue();
            return;
        }
        if (!breakdownFlushTimer) breakdownFlushTimer = setTimeout(flushBreakdownQueue, BREAKDOWN_BATCH_WINDOW_MS);
    });
}

function flushBreakdownQueue(): void {
    if (breakdownFlushTimer) {
        clearTimeout(breakdownFlushTimer);
        breakdownFlushTimer = null;
    }
    const queued = breakdownQueue;
    breakdownQueue = [];
    if (queued.length === 0) return;

    const groups = new Map<string, QueuedBreakdown[]>();
    for (const item of queued) {
        const groupKey = `${item.sourceLang || 'auto'}|${item.targetLang}`;
        const group = groups.get(groupKey);
        if (group) group.push(item);
        else groups.set(groupKey, [item]);
    }

    for (const group of groups.values()) {
        for (let i = 0; i < group.length; i += BREAKDOWN_BATCH_MAX_LINES) {
            const chunk = group.slice(i, i + BREAKDOWN_BATCH_MAX_LINES);
            breakdownChain = breakdownChain.then(() => runBreakdownBatch(chunk));
        }
    }
}

async function runBreakdownBatch(chunk: QueuedBreakdown[]): Promise<void> {
    const kind = breakdownKindFor();
    const { sourceLang, targetLang } = chunk[0];
    const sourceName = getTranslationLanguageName(sourceLang || 'auto');
    const targetName = getTranslationLanguageName(targetLang);

    let results: (BreakdownToken[] | null)[];
    try {
        if (chunk.length === 1) {
            const text = chunk[0].text;
            const raw = await requestModelCompletion(buildBreakdownPrompt(text, sourceName, targetName), Math.max(600, text.length * 12));
            results = [parseModelBreakdown(raw)];
        } else {
            const lines = chunk.map(item => item.text);
            const totalChars = lines.reduce((sum, line) => sum + line.length, 0);
            const maxTokens = Math.min(BREAKDOWN_BATCH_MAX_TOKENS, Math.max(1200, totalChars * 14));
            const raw = await requestModelCompletion(buildBatchBreakdownPrompt(lines, sourceName, targetName), maxTokens);
            results = parseModelBreakdownBatch(raw, lines.length);
        }
    } catch (breakdownError) {
        warn('Word breakdown request failed:', breakdownError);
        results = chunk.map(() => null);
    }

    const stored: { sourceText: string; targetLang: string; tokens: BreakdownToken[] }[] = [];
    chunk.forEach((item, index) => {
        const tokens = results[index];
        if (tokens) stored.push({ sourceText: item.text, targetLang: item.targetLang, tokens });
    });
    if (kind === breakdownKindFor()) storeWordBreakdowns(stored, kind);
    chunk.forEach((item, index) => item.resolve(results[index] || null));
}

export async function fetchWordBreakdown(
    sourceText: string,
    sourceLang: string | undefined,
    targetLang: string
): Promise<BreakdownToken[] | null> {
    const trimmed = (sourceText || '').trim();
    if (!trimmed) return null;
    if (!providerSupportsWordBreakdown()) return null;
    if (isOffline()) return null;

    const cached = getCachedWordBreakdown(trimmed, targetLang);
    if (cached) return cached;

    const kind = breakdownKindFor();
    const key = `${kind}:${breakdownCacheKey(trimmed, targetLang)}`;
    const pending = inFlightBreakdowns.get(key);
    if (pending) return pending;

    const request = (async (): Promise<BreakdownToken[] | null> => {
        try {
            if (kind === 'machine') {
                const machineTokens = await requestMachineBreakdown(trimmed, targetLang, sourceLang);
                if (machineTokens) storeWordBreakdowns([{ sourceText: trimmed, targetLang, tokens: machineTokens }], kind);
                return machineTokens;
            }
            return await enqueueModelBreakdown(trimmed, sourceLang, targetLang);
        } catch (breakdownError) {
            warn('Word breakdown request failed:', breakdownError);
            return null;
        } finally {
            inFlightBreakdowns.delete(key);
        }
    })();

    inFlightBreakdowns.set(key, request);
    return request;
}

export function isOffline(): boolean {
    return typeof navigator !== 'undefined' && !navigator.onLine;
}

export { getAllCachedTracks, getTrackCacheStats };

export default {
    translateText,
    translateLyrics,
    clearTranslationCache,
    getCacheStats,
    getCachedTranslations,
    deleteCachedTranslation,
    deleteTrackCacheEntry,
    getAllCachedTracks,
    getTrackCacheStats,
    isOffline,
    setPreferredApi,
    getPreferredApi,
    SUPPORTED_LANGUAGES,
    LANGUAGE_VARIANTS,
    getApiTargetLanguage,
    getLanguageVariantForBase,
    providerSupportsLanguageVariants,
    resolveTargetLanguage
};
