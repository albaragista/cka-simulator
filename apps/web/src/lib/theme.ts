import { useEffect, useState } from 'react';
import type { ClientLocalStoragePayload } from './types.ts';

export type ThemeMode = 'dark' | 'light';

export const THEME_STORAGE_KEY = 'cka-theme';
export const THEME_UPDATED_AT_KEY = 'cka-theme-updated-at';
export const LEGACY_THEME_UPDATED_AT = new Date(0).toISOString();
const THEME_EVENT = 'cka-theme-change';

function normalizeIsoTimestamp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

export function getStoredTheme(): ThemeMode {
  if (typeof window === 'undefined') return 'dark';
  try {
    return window.localStorage.getItem(THEME_STORAGE_KEY) === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

/**
 * Returns the ISO-8601 UTC timestamp for the last theme change.
 * If legacy `cka-theme` has no `cka-theme-updated-at`, returns epoch (`1970-01-01T00:00:00.000Z`)
 * so remote wins during Smart Merge.
 */
export function getStoredThemeUpdatedAt(): string {
  if (typeof window === 'undefined') return LEGACY_THEME_UPDATED_AT;
  try {
    const raw = window.localStorage.getItem(THEME_UPDATED_AT_KEY);
    return normalizeIsoTimestamp(raw) ?? LEGACY_THEME_UPDATED_AT;
  } catch {
    return LEGACY_THEME_UPDATED_AT;
  }
}

/** Build the `clientLocalStorage` payload for Drive `init` / `sync` requests. */
export function getThemeSyncPayload(): ClientLocalStoragePayload {
  return {
    theme: getStoredTheme(),
    updatedAt: getStoredThemeUpdatedAt(),
  };
}

/**
 * Apply the currently stored theme to `document.documentElement` on initial load
 * without mutating `cka-theme-updated-at` (preserves legacy epoch fallback).
 */
export function hydrateStoredTheme(): ThemeMode {
  const theme = getStoredTheme();
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = theme;
  }
  return theme;
}

export function applyTheme(
  theme: ThemeMode,
  options: { updatedAt?: string; touchUpdatedAt?: boolean } = {},
): void {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = theme;
  }
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
      if (options.touchUpdatedAt !== false) {
        const nextTimestamp = normalizeIsoTimestamp(options.updatedAt) ?? new Date().toISOString();
        window.localStorage.setItem(THEME_UPDATED_AT_KEY, nextTimestamp);
      }
    } catch {
      // ignore storage errors
    }
    window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: theme }));
  }
}

/**
 * Apply `clientLocalStorage.theme` returned by `POST /api/sync/drive/init` or
 * `POST /api/sync/drive/sync`, updating both DOM and `localStorage`.
 */
export function applySyncedTheme(
  clientLocalStorage: { theme?: unknown } | null | undefined,
  syncedAt?: string | null,
): ThemeMode | null {
  const next = clientLocalStorage?.theme;
  if (next !== 'dark' && next !== 'light') return null;
  const updatedAt = normalizeIsoTimestamp(syncedAt) ?? new Date().toISOString();
  applyTheme(next, { updatedAt });
  return next;
}

export function useTheme(): [ThemeMode, (next: ThemeMode) => void] {
  const [theme, setThemeState] = useState<ThemeMode>(() => getStoredTheme());

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    const onChange = (ev: Event) => {
      const next = (ev as CustomEvent<ThemeMode>).detail;
      if (next === 'dark' || next === 'light') setThemeState(next);
    };
    window.addEventListener(THEME_EVENT, onChange);
    return () => window.removeEventListener(THEME_EVENT, onChange);
  }, []);

  const setTheme = (next: ThemeMode) => {
    setThemeState(next);
    applyTheme(next);
  };

  return [theme, setTheme];
}
