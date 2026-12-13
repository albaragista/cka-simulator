import test from 'node:test';
import assert from 'node:assert/strict';

import {
  LEGACY_THEME_UPDATED_AT,
  THEME_STORAGE_KEY,
  THEME_UPDATED_AT_KEY,
  applySyncedTheme,
  applyTheme,
  getStoredTheme,
  getStoredThemeUpdatedAt,
  getThemeSyncPayload,
  hydrateStoredTheme,
} from '../src/lib/theme.ts';

function setupFakeBrowser(initialStorage: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initialStorage));
  const dispatched: Event[] = [];
  const dataset: Record<string, string> = {};

  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;

  const fakeWindow = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    },
    dispatchEvent: (ev: Event) => {
      dispatched.push(ev);
      return true;
    },
  };

  Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { documentElement: { dataset } },
  });

  return {
    store,
    dispatched,
    dataset,
    restore() {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: originalWindow });
      Object.defineProperty(globalThis, 'document', { configurable: true, value: originalDocument });
    },
  };
}

test('legacy cka-theme without cka-theme-updated-at uses epoch timestamp so remote wins in Smart Merge', () => {
  const env = setupFakeBrowser({ [THEME_STORAGE_KEY]: 'light' });
  try {
    assert.equal(getStoredTheme(), 'light');
    assert.equal(getStoredThemeUpdatedAt(), '1970-01-01T00:00:00.000Z');
    assert.deepEqual(getThemeSyncPayload(), {
      theme: 'light',
      updatedAt: LEGACY_THEME_UPDATED_AT,
    });
  } finally {
    env.restore();
  }
});

test('hydrateStoredTheme applies DOM theme without stamping cka-theme-updated-at', () => {
  const env = setupFakeBrowser({ [THEME_STORAGE_KEY]: 'light' });
  try {
    const theme = hydrateStoredTheme();
    assert.equal(theme, 'light');
    assert.equal(env.dataset.theme, 'light');
    assert.equal(env.store.has(THEME_UPDATED_AT_KEY), false);
    assert.equal(getThemeSyncPayload().updatedAt, LEGACY_THEME_UPDATED_AT);
  } finally {
    env.restore();
  }
});

test('applyTheme persists cka-theme and ISO-8601 UTC cka-theme-updated-at and dispatches theme event', () => {
  const env = setupFakeBrowser();
  try {
    applyTheme('light');
    assert.equal(env.dataset.theme, 'light');
    assert.equal(env.store.get(THEME_STORAGE_KEY), 'light');
    const updatedAt = env.store.get(THEME_UPDATED_AT_KEY);
    assert.ok(updatedAt, 'cka-theme-updated-at should be written');
    assert.match(updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(getThemeSyncPayload().theme, 'light');
    assert.equal(getThemeSyncPayload().updatedAt, updatedAt);
    assert.equal(env.dispatched.length, 1);
    assert.equal((env.dispatched[0] as CustomEvent<string>).detail, 'light');
  } finally {
    env.restore();
  }
});

test('corrupt cka-theme-updated-at falls back to epoch timestamp', () => {
  const env = setupFakeBrowser({
    [THEME_STORAGE_KEY]: 'dark',
    [THEME_UPDATED_AT_KEY]: 'not-a-timestamp',
  });
  try {
    assert.equal(getStoredThemeUpdatedAt(), LEGACY_THEME_UPDATED_AT);
  } finally {
    env.restore();
  }
});

test('applySyncedTheme applies returned clientLocalStorage.theme and updates timestamp', () => {
  const env = setupFakeBrowser({ [THEME_STORAGE_KEY]: 'dark' });
  try {
    const syncedAt = '2026-12-10T14:30:00.000Z';
    const applied = applySyncedTheme({ theme: 'light' }, syncedAt);
    assert.equal(applied, 'light');
    assert.equal(env.dataset.theme, 'light');
    assert.equal(env.store.get(THEME_STORAGE_KEY), 'light');
    assert.equal(env.store.get(THEME_UPDATED_AT_KEY), syncedAt);

    // Invalid payload is ignored safely
    assert.equal(applySyncedTheme({ theme: 'sepia' }), null);
    assert.equal(env.store.get(THEME_STORAGE_KEY), 'light');
  } finally {
    env.restore();
  }
});
