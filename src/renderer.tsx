import React from "react";
import { createRoot } from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ThemeProvider } from "./contexts/ThemeContext";
import { logger } from "./services/logger";
import { applyFontFamiliesToRoot, applyReadingLayoutToRoot, applySurfaceFillOpacityToRoot } from "./services/settings/styleVariables";
import { SETTINGS_STORAGE_KEYS } from "./services/settings/storageModel";
import { DEFAULT_SETTINGS, type UserSettings } from "./services/settings/types";
import {
  normalizeReaderTheme,
  resolveActiveReaderTheme,
  resolveThemedFontFamilies,
  resolveThemedReadingLayout,
} from "./services/settings/readerThemes";
import { isCloseOnEscapeShortcut, isWindowCloseShortcut, keybindingService } from "./services/shortcuts/shortcutService";
import { savedArticlesSyncBridge } from "./services/saved/sync/savedArticlesSyncBridge";
import { initializeAppSettings } from "./services/settings/nativeSettingsSync";
import { resolveE2eConfig } from "@/services/e2e/e2eHarness";
import { installKijiDesktopApi } from "./services/tauri/kijiDesktopApi";
import { installInteractionFreezeWatchdog } from "./services/performance/interactionFreezeWatchdog";
import { readDocumentOs } from "./services/ui/appMenuModel";
import { installWindowDragRegions } from "./services/ui/windowChromeDragRegion";
import { getRendererWindowType, type RendererWindowType } from "./utils/rendererWindow";
import "./styles/google-sans.css";
import "./styles/golos-text.css";
import "./styles/aktiv-grotesk.css";
import "./styles/cjk-fonts.css";
import "./styles/theme.css";
import "./styles/framework/index.css";
import "./styles/base.css";
import "./styles/view.css";
import "./styles/ui-theme-classic.css";
import "./styles/reader-themes.css";

const windowRoutes = {
  main: () => import("./windows/MainRoute"),
  settings: () => import("./windows/SettingsRoute"),
  "manage-feeds": () => import("./windows/ManageFeedsRoute"),
  article: () => import("./windows/ArticleRoute"),
  update: () => import("./windows/UpdateRoute"),
} satisfies Record<RendererWindowType, () => Promise<{ default: React.ComponentType<{ settings?: UserSettings }> }>>;

function initializeVisualSettings(windowType: RendererWindowType, snapshot?: UserSettings): void {
  try {
    const settingsJson = snapshot ? null : (
      localStorage.getItem(SETTINGS_STORAGE_KEYS.renderer)
      ?? localStorage.getItem(SETTINGS_STORAGE_KEYS.legacy)
    );
    if (!snapshot && !settingsJson) {
      return;
    }

    const settings: {
      fontFamilies?: Parameters<typeof applyFontFamiliesToRoot>[0];
      readingLayout?: Parameters<typeof applyReadingLayoutToRoot>[0];
      surfaceFillOpacity?: number;
      readerTheme?: unknown;
      readerThemes?: unknown;
    } = snapshot ?? JSON.parse(settingsJson ?? '{}');

    // Same theme resolution as ThemeProvider, so its later apply changes nothing
    // (no font swap or article re-layout once React mounts).
    const readerTheme = windowType === "main" || windowType === "article"
      ? resolveActiveReaderTheme(normalizeReaderTheme(settings.readerTheme, settings.readerThemes))
      : undefined;

    if (settings.fontFamilies || readerTheme) {
      applyFontFamiliesToRoot(resolveThemedFontFamilies(
        { ...DEFAULT_SETTINGS.fontFamilies, ...settings.fontFamilies },
        readerTheme,
      ));
    }
    if (settings.readingLayout || readerTheme) {
      applyReadingLayoutToRoot(resolveThemedReadingLayout(
        { ...DEFAULT_SETTINGS.readingLayout, ...settings.readingLayout },
        readerTheme,
        DEFAULT_SETTINGS.readingLayout,
      ));
    }
    applySurfaceFillOpacityToRoot(settings.surfaceFillOpacity);
  } catch (error) {
    console.error("Error initializing visual settings:", error);
  }
}

function installWindowCloseShortcut(windowType: RendererWindowType): void {
  if (windowType === "main") {
    return;
  }

  keybindingService.register({
    type: "keydown",
    capture: true,
    priority: 1000,
    handler: (event: KeyboardEvent) => {
      if (!isWindowCloseShortcut(event)) {
        return;
      }

      event.preventDefault();
      event.stopImmediatePropagation();
      void getCurrentWindow().close();
    },
  });

  if (windowType === "article" || windowType === "update") {
    keybindingService.register({
      type: "keydown",
      handler: (event) => {
        if (!event.defaultPrevented && isCloseOnEscapeShortcut(event)) {
          void getCurrentWindow().close();
        }
      },
    });
  }
}

async function bootstrapRenderer(): Promise<void> {
  const windowType = getRendererWindowType();
  installKijiDesktopApi();
  installWindowDragRegions(readDocumentOs());
  installWindowCloseShortcut(windowType);
  logger.info("Renderer", "Renderer bootstrap starting", { windowType });

  // The native setup hook restores bounds before the webview loads. Route
  // assets, renderer settings and the harness handshake can load independently.
  const [{ default: WindowRoute }, settings, e2eConfig] = await Promise.all([
    windowRoutes[windowType](),
    initializeAppSettings().catch((error: unknown): undefined => {
      logger.error("Renderer", "Failed to initialize app settings on bootstrap", { error });
      return undefined;
    }),
    resolveE2eConfig(),
  ]);
  if (e2eConfig) {
    logger.info("Renderer", "E2E harness config loaded", { feedId: e2eConfig.feedId });
  }

  savedArticlesSyncBridge.start();
  logger.installConsoleCapture("renderer");
  logger.installGlobalErrorHandlers("renderer");
  installInteractionFreezeWatchdog(windowType);
  initializeVisualSettings(windowType, settings);

  const container = document.getElementById("root");
  if (!container) {
    throw new Error("Root element not found");
  }

  createRoot(container).render(
    <React.StrictMode>
      <ThemeProvider initialSettings={settings}>
        <WindowRoute settings={settings} />
      </ThemeProvider>
    </React.StrictMode>,
  );
}

void bootstrapRenderer().catch((error: unknown) => {
  logger.error("Renderer", "Renderer bootstrap failed", { error });
});
