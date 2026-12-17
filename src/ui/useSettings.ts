import { useCallback, useEffect, useRef, useState } from 'react';
import { sanitizePinnedText, type PinnedText } from '../synth/pinnedText';

export type HueMode = 'cycle' | 'fixed';
export type Background = 'black' | 'transparent';

export interface Settings {
  /** Audio gain multiplier, 0.5..4. */
  gain: number;
  agc: boolean;
  hueMode: HueMode;
  /** Fixed hue 0..360 (used when hueMode === 'fixed'). */
  fixedHue: number;
  background: Background;
  /** Auto-reroll the look-gacha every {@link gachaBars} bars. */
  autoGacha: boolean;
  director: boolean;
  /** Bars between automatic look rerolls (1..512). */
  gachaBars: number;
  /** Selected audio input device id, or '' for default. */
  deviceId: string;
  /** "Look gacha" seed: drives the deterministic visual variation. */
  seed: string;
  /**
   * Texts section "Link": editing any text slot writes the same text / font /
   * weight to every text slot of the patch, and new text nodes start from it.
   */
  textLink: boolean;
  /**
   * Text nodes pinned across the seed gacha (synth/pinnedText.ts). The runtime
   * copy lives in that module's store; App mirrors it here to persist it.
   */
  pinnedText: PinnedText | null;
}

const STORAGE_KEY = 'seedshade-settings';

/** Maximum length a seed string is kept to (sanitized). */
const SEED_MAX_LEN = 64;

const DEFAULT_SETTINGS: Settings = {
  gain: 1.5,
  // 手動で調整済みの本番 URL や既存の保存設定で反応の強さを変えない。無人運用は agc=1。
  agc: false,
  hueMode: 'cycle',
  fixedHue: 200,
  background: 'black',
  autoGacha: false,
  director: false,
  gachaBars: 32,
  deviceId: '',
  seed: 'neon-prism-001',
  textLink: true,
  pinnedText: null,
};

/** Trim, cap length, and fall back to the default for empty/invalid seeds. */
export function sanitizeSeed(v: unknown): string {
  if (typeof v !== 'string') return DEFAULT_SETTINGS.seed;
  const trimmed = v.trim().slice(0, SEED_MAX_LEN);
  return trimmed.length > 0 ? trimmed : DEFAULT_SETTINGS.seed;
}

function clampNum(v: number, lo: number, hi: number, fallback: number): number {
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
}

/** Like {@link clampNum} but rounds to an integer. */
function clampInt(v: number, lo: number, hi: number, fallback: number): number {
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : fallback;
}

function loadStored(): Partial<Settings> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed as Partial<Settings>;
  } catch {
    // Ignore malformed storage.
  }
  return {};
}

/** Result of reading URL params: setting overrides plus the `ui=hide` flag. */
interface UrlConfig {
  overrides: Partial<Settings>;
  uiHidden: boolean;
}

function readUrl(): UrlConfig {
  const overrides: Partial<Settings> = {};
  let uiHidden = false;
  try {
    const p = new URLSearchParams(window.location.search);

    const bg = p.get('bg');
    if (bg === 'transparent' || bg === 'black') overrides.background = bg;

    const gain = p.get('gain');
    if (gain != null) overrides.gain = clampNum(parseFloat(gain), 0.5, 4, 1.5);

    const agc = p.get('agc');
    if (agc === '1' || agc === '0') overrides.agc = agc === '1';

    const hue = p.get('hue');
    if (hue != null) {
      overrides.hueMode = 'fixed';
      overrides.fixedHue = clampNum(parseFloat(hue), 0, 360, 200);
    }

    const director = p.get('director');
    if (director === '1' || director === '0') overrides.director = director === '1';

    const autogacha = p.get('autogacha');
    if (autogacha != null) overrides.autoGacha = autogacha === '1' || autogacha === 'true';

    const gachabars = p.get('gachabars');
    if (gachabars != null) overrides.gachaBars = clampInt(parseFloat(gachabars), 1, 512, 32);

    const device = p.get('device');
    if (device) overrides.deviceId = device;

    const seed = p.get('seed');
    if (seed) overrides.seed = sanitizeSeed(seed);

    uiHidden = p.get('ui') === 'hide';
  } catch {
    // Ignore malformed URL.
  }
  return { overrides, uiHidden };
}

export function sanitizeSettings(s: Settings): Settings {
  return {
    agc: typeof s.agc === 'boolean' ? s.agc : DEFAULT_SETTINGS.agc,
    gain: clampNum(s.gain, 0.5, 4, DEFAULT_SETTINGS.gain),
    hueMode: s.hueMode === 'fixed' ? 'fixed' : 'cycle',
    fixedHue: clampNum(s.fixedHue, 0, 360, DEFAULT_SETTINGS.fixedHue),
    background: s.background === 'transparent' ? 'transparent' : 'black',
    autoGacha: Boolean(s.autoGacha),
    director: s.director === true,
    gachaBars: clampInt(s.gachaBars, 1, 512, DEFAULT_SETTINGS.gachaBars),
    deviceId: typeof s.deviceId === 'string' ? s.deviceId : '',
    seed: sanitizeSeed(s.seed),
    textLink: typeof s.textLink === 'boolean' ? s.textLink : DEFAULT_SETTINGS.textLink,
    pinnedText: sanitizePinnedText(s.pinnedText),
  };
}

export interface UseSettingsResult {
  settings: Settings;
  update: (patch: Partial<Settings>) => void;
  /** Whether the URL requested the UI start hidden (ui=hide). */
  initialUiHidden: boolean;
}

/**
 * Settings state with localStorage persistence and URL-param overrides.
 * Precedence: defaults < localStorage < URL params.
 */
export function useSettings(): UseSettingsResult {
  const urlRef = useRef<UrlConfig | null>(null);
  if (urlRef.current === null) urlRef.current = readUrl();
  const url = urlRef.current;

  const [settings, setSettings] = useState<Settings>(() =>
    sanitizeSettings({ ...DEFAULT_SETTINGS, ...loadStored(), ...url.overrides }),
  );

  // Persist on every change.
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
      // Storage may be unavailable (private mode); non-fatal.
    }
  }, [settings]);

  const update = useCallback((patch: Partial<Settings>) => {
    setSettings((prev) => sanitizeSettings({ ...prev, ...patch }));
  }, []);

  return {
    settings,
    update,
    initialUiHidden: url.uiHidden,
  };
}
