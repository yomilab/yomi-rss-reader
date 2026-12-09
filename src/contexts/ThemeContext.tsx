import React, { createContext, useContext, useState, useEffect, useLayoutEffect, useRef, ReactNode, useCallback, useMemo } from 'react';
import {
  settingsManager,
  DEFAULT_SETTINGS,
  resolveActiveReaderTheme,
  resolveThemedFontFamilies,
  resolveThemedReadingLayout,
} from '@/services/settings';
import type { Theme, UiThemeVariant, FontFamilySettings, ReadingLayoutSettings, UserSettings } from '@/services/settings';
import { applyFontFamiliesToRoot, applyReadingLayoutToRoot, applySurfaceFillOpacityToRoot } from '@/services/settings/styleVariables';
import { isSurfaceFillDragging } from '@/services/settings/surfaceFillOpacity';
import { loadFontsFromFamilyString } from '@/utils/googleFonts';
import { tauriClient } from '@/lib/tauriClient';
import { getRendererWindowType } from '@/utils/rendererWindow';

/** Reader themes restyle reading surfaces only; Settings and Update windows keep the built-in palette. */
const appliesReaderThemeToWindow = (): boolean => {
  const windowType = getRendererWindowType();
  return windowType === 'main' || windowType === 'article';
};

interface ThemeContextType {
  theme: Theme;
  toggleTheme: () => void;
  setTheme: (theme: Theme) => void;
  fontFamilies: FontFamilySettings;
  updateFontFamilies: (fonts: Partial<FontFamilySettings>) => Promise<void>;
  readingLayout: ReadingLayoutSettings;
  updateReadingLayout: (layout: Partial<ReadingLayoutSettings>) => Promise<void>;
  /**
   * The selected reader theme and scheme, also in windows that keep the built-in
   * palette, so they can scope the theme's `--rt-accent` to match the main window.
   * Null on the built-in theme (the system accent already matches).
   */
  readerAccent: ReaderAccent | null;
}

export interface ReaderAccent {
  themeId: string;
  scheme: 'light' | 'dark';
}

const ThemeContext = createContext<ThemeContextType | undefined>(undefined);

const getSystemTheme = (): 'light' | 'dark' => (
  window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
);

const resolveTheme = (theme: Theme): 'light' | 'dark' => theme === 'auto' ? getSystemTheme() : theme;

function matchesSettingsPatch<T extends object>(current: T | null, patch: Partial<T>): boolean {
  return current !== null && (Object.keys(patch) as Array<keyof T>)
    .every((key) => Object.is(current[key], patch[key]));
}

interface ThemeProviderProps {
  children: ReactNode;
  initialSettings?: UserSettings;
}

export const ThemeProvider: React.FC<ThemeProviderProps> = ({ children, initialSettings }) => {
  const initial = initialSettings ?? DEFAULT_SETTINGS;
  const [theme, setThemeState] = useState<Theme>(initial.theme);
  const [effectiveTheme, setEffectiveTheme] = useState(() => resolveTheme(initial.theme));
  const [isInitialized, setIsInitialized] = useState(initialSettings !== undefined);
  const [fontFamilies, setFontFamilies] = useState<FontFamilySettings>(
    initial.fontFamilies
  );
  const [readingLayout, setReadingLayout] = useState<ReadingLayoutSettings>(
    initial.readingLayout
  );
  const [uiThemeVariant, setUiThemeVariant] = useState<UiThemeVariant>(initial.uiThemeVariant);
  const [readerTheme, setReaderTheme] = useState<string>(initial.readerTheme);
  const [appliesReaderTheme] = useState(appliesReaderThemeToWindow);
  // One theme for both schemes; reader-themes.css picks its light or dark version.
  // Presets are module constants, so this reference is stable across renders.
  const activeReaderTheme = appliesReaderTheme
    ? resolveActiveReaderTheme(readerTheme)
    : undefined;
  const selectedReaderThemeId = resolveActiveReaderTheme(readerTheme)?.id;
  const persistedThemeRef = useRef<Theme>(initial.theme);
  const fontFamiliesRef = useRef<FontFamilySettings | null>(initialSettings?.fontFamilies ?? null);
  const readingLayoutRef = useRef<ReadingLayoutSettings | null>(initialSettings?.readingLayout ?? null);
  const appearanceWriteRef = useRef(Promise.resolve());

  const applyFontSettings = useCallback((fonts: FontFamilySettings) => {
    if (matchesSettingsPatch(fontFamiliesRef.current, fonts)) return;
    fontFamiliesRef.current = fonts;
    setFontFamilies(fonts);
  }, []);

  const applyLayoutSettings = useCallback((layout: ReadingLayoutSettings) => {
    if (matchesSettingsPatch(readingLayoutRef.current, layout)) return;
    readingLayoutRef.current = layout;
    setReadingLayout(layout);
  }, []);

  useEffect(() => {
    const updateWindowVisibility = () => {
      document.documentElement.dataset.windowHidden = document.hidden ? 'true' : 'false';
    };
    updateWindowVisibility();
    document.addEventListener('visibilitychange', updateWindowVisibility);
    return () => {
      document.removeEventListener('visibilitychange', updateWindowVisibility);
      delete document.documentElement.dataset.windowHidden;
    };
  }, []);

  // Initialize theme, fonts, and reading layout from persisted settings.
  useEffect(() => {
    if (initialSettings) {
      applySurfaceFillOpacityToRoot(initialSettings.surfaceFillOpacity);
      return;
    }
    let disposed = false;
    const initializeSettings = async () => {
      try {
        // One settings load covers theme, fonts, and reading layout; the
        // per-field getters each issue a separate native IPC round-trip.
        const settings = await settingsManager.getSettings();
        if (disposed) return;
        persistedThemeRef.current = settings.theme;
        setThemeState(settings.theme);
        setEffectiveTheme(resolveTheme(settings.theme));
        applyFontSettings(settings.fontFamilies);
        applyLayoutSettings(settings.readingLayout);
        setUiThemeVariant(settings.uiThemeVariant);
        setReaderTheme(settings.readerTheme);
        applySurfaceFillOpacityToRoot(settings.surfaceFillOpacity);
      } catch (error) {
        if (disposed) return;
        console.error('Error loading settings:', error);
        // Fallback to auto mode following system preference
        setThemeState(DEFAULT_SETTINGS.theme);
        setEffectiveTheme(getSystemTheme());
      } finally {
        if (!disposed) setIsInitialized(true);
      }
    };

    initializeSettings();
    return () => { disposed = true; };
  }, [applyFontSettings, applyLayoutSettings, initialSettings]);

  useEffect(() => {
    if (!isInitialized) return;

    const resolvedTheme = resolveTheme(theme);
    setEffectiveTheme(resolvedTheme);
  }, [theme, isInitialized]);

  useLayoutEffect(() => {
    if (!isInitialized) return;

    document.documentElement.setAttribute('data-theme', effectiveTheme);
    document.documentElement.style.colorScheme = effectiveTheme;
  }, [effectiveTheme, isInitialized]);

  useEffect(() => {
    if (!isInitialized) return;
    // Pin the native NSAppearance to the app theme so macOS window vibrancy
    // (sidebar material, menus, chrome) matches even when the system
    // appearance differs; "system" hands control back to macOS in auto mode.
    tauriClient.system.appearance
      .set({ appearance: theme === 'auto' ? 'system' : theme })
      .catch((error) => console.error('Error applying native appearance:', error));
  }, [theme, isInitialized]);

  // Apply the surface style variant (modern glass vs classic solid) to the root.
  useLayoutEffect(() => {
    if (!isInitialized) return;

    document.documentElement.setAttribute('data-ui-theme', uiThemeVariant);
  }, [uiThemeVariant, isInitialized]);

  // Apply the reader theme palette (reader-themes.css keys every token off this attribute).
  const activeReaderThemeId = activeReaderTheme?.id;
  useLayoutEffect(() => {
    if (!isInitialized) return;

    if (activeReaderThemeId) {
      document.documentElement.setAttribute('data-reader-theme', activeReaderThemeId);
      document.documentElement.setAttribute('data-reader-scheme', effectiveTheme);
    } else {
      document.documentElement.removeAttribute('data-reader-theme');
      document.documentElement.removeAttribute('data-reader-scheme');
    }
  }, [activeReaderThemeId, effectiveTheme, isInitialized]);

  // Apply font families to CSS variables (load Google Fonts first)
  useEffect(() => {
    if (!isInitialized) return;

    // A reader theme supplies article fonts only where the user kept the default.
    const effectiveFonts = resolveThemedFontFamilies(fontFamilies, activeReaderTheme);
    // Google Font loads settle in network order, so a superseded run (e.g. the
    // light preset after a quick switch to dark) must not write its fonts last.
    let superseded = false;
    const applyFonts = async () => {
      try {
        // Load Google Fonts if needed
        await Promise.all([
          loadFontsFromFamilyString(effectiveFonts.uiFont),
          loadFontsFromFamilyString(effectiveFonts.articleTitleFont),
          loadFontsFromFamilyString(effectiveFonts.articleContentFont),
          loadFontsFromFamilyString(effectiveFonts.articleNonAsciiFont),
        ]);
      } catch (error) {
        console.error('Error loading fonts:', error);
        // Still apply fonts below even if loading fails so the fallback stacks take effect.
      }

      // Apply fonts after loading so the renderer uses the requested stacks immediately.
      if (!superseded) {
        applyFontFamiliesToRoot(effectiveFonts);
      }
    };

    applyFonts();
    return () => {
      superseded = true;
    };
  }, [fontFamilies, activeReaderTheme, isInitialized]);

  // Apply reading layout variables once settings are loaded so every article
  // surface shares the same typography and width rules.
  useEffect(() => {
    if (!isInitialized) return;
    applyReadingLayoutToRoot(
      resolveThemedReadingLayout(readingLayout, activeReaderTheme, DEFAULT_SETTINGS.readingLayout),
    );
  }, [readingLayout, activeReaderTheme, isInitialized]);

  const enqueueAppearanceWrite = useCallback((write: () => Promise<void>) => {
    const pending = appearanceWriteRef.current.then(write);
    appearanceWriteRef.current = pending.catch(() => {});
    return pending;
  }, []);

  const updateFontFamilies = useCallback((fonts: Partial<FontFamilySettings>) => enqueueAppearanceWrite(async () => {
    if (matchesSettingsPatch(fontFamiliesRef.current, fonts)) return;
    try {
      await settingsManager.setFontFamilies(fonts);
      applyFontSettings(await settingsManager.getFontFamilies());
    } catch (error) {
      console.error('Error updating font families:', error);
      throw error;
    }
  }), [applyFontSettings, enqueueAppearanceWrite]);

  const updateReadingLayout = useCallback((layout: Partial<ReadingLayoutSettings>) => enqueueAppearanceWrite(async () => {
    if (matchesSettingsPatch(readingLayoutRef.current, layout)) return;
    try {
      await settingsManager.setReadingLayout(layout);
      applyLayoutSettings(await settingsManager.getReadingLayout());
    } catch (error) {
      console.error('Error updating reading layout:', error);
      throw error;
    }
  }), [applyLayoutSettings, enqueueAppearanceWrite]);

  const persistTheme = useCallback(async (nextTheme: Theme) => {
    const previous = persistedThemeRef.current;
    persistedThemeRef.current = nextTheme;
    try {
      await settingsManager.setTheme(nextTheme);
    } catch (error) {
      if (persistedThemeRef.current === nextTheme) persistedThemeRef.current = previous;
      console.error('Error saving theme to settings:', error);
    }
  }, []);

  const setTheme = useCallback((newTheme: Theme) => {
    setThemeState(newTheme);
  }, []);

  const toggleTheme = useCallback(() => {
    setThemeState((prevTheme) => (
      prevTheme === 'auto' ? 'light' : prevTheme === 'light' ? 'dark' : 'auto'
    ));
  }, []);

  useEffect(() => {
    if (isInitialized && theme !== persistedThemeRef.current) void persistTheme(theme);
  }, [theme, isInitialized, persistTheme]);

  // Listen for system theme changes while in auto mode
  useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = (e: MediaQueryListEvent) => {
      if (theme === 'auto') {
        setEffectiveTheme(e.matches ? 'dark' : 'light');
      }
    };

    mediaQuery.addEventListener('change', handleChange);
    return () => mediaQuery.removeEventListener('change', handleChange);
  }, [theme]);

  // Listen for settings changes from other windows
  useEffect(() => {
    if (!window.kijiAPI?.onSettingsChanged) return;

    const handleSettingsChanged = async () => {
      try {
        console.log('[ThemeContext] Settings changed, reloading appearance settings...');
        const settings = await settingsManager.getSettings();
        persistedThemeRef.current = settings.theme;
        setThemeState(settings.theme);
        setEffectiveTheme(resolveTheme(settings.theme));
        applyFontSettings(settings.fontFamilies);
        applyLayoutSettings(settings.readingLayout);
        setUiThemeVariant(settings.uiThemeVariant);
        setReaderTheme(settings.readerTheme);
        if (!isSurfaceFillDragging()) {
          applySurfaceFillOpacityToRoot(settings.surfaceFillOpacity);
        }
      } catch (error) {
        console.error('[ThemeContext] Error reloading appearance settings after settings change:', error);
      }
    };

    return window.kijiAPI.onSettingsChanged(handleSettingsChanged);
  }, [applyFontSettings, applyLayoutSettings]);

  const readerAccent = useMemo<ReaderAccent | null>(() => (
    selectedReaderThemeId ? { themeId: selectedReaderThemeId, scheme: effectiveTheme } : null
  ), [effectiveTheme, selectedReaderThemeId]);

  const value = useMemo<ThemeContextType>(() => ({
    theme,
    toggleTheme,
    setTheme,
    fontFamilies,
    updateFontFamilies,
    readingLayout,
    updateReadingLayout,
    readerAccent,
  }), [theme, toggleTheme, setTheme, fontFamilies, updateFontFamilies, readingLayout, updateReadingLayout, readerAccent]);

  return (
    <ThemeContext.Provider value={value}>
      {children}
    </ThemeContext.Provider>
  );
};

export const useTheme = (): ThemeContextType => {
  const context = useContext(ThemeContext);
  if (context === undefined) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return context;
};
