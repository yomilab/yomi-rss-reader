import React from 'react';
import {
  Settings as SettingsIcon,
  RssFeed as RssFeedIcon,
  BrightnessAuto as BrightnessAutoIcon,
  LightMode as LightModeIcon,
  DarkMode as DarkModeIcon,
} from '@/components/common/Icons';
import { TOOLTIPS } from '@/config/tooltips';
import { useTheme } from '@/contexts/ThemeContext';
import type { Theme } from '@/services/settings';
import { SHORTCUT_LABELS, withShortcutHint } from '@/services/shortcuts/shortcutService';
import { ButtonStack, type ButtonConfig } from '@/components/common/ButtonStack';
import { openManageFeedsWindow } from '@/services/ui/openManageFeedsWindow';
import { openSettingsWindow } from '@/services/ui/openSettingsWindow';
import './BottomWidget.css';

const THEME_SEQUENCE: Theme[] = ['auto', 'light', 'dark'];

export interface BottomWidgetProps {
  /** Leading chrome on the Settings row (typically `SyncIndicator`). */
  children?: React.ReactNode;
}

export const BottomWidget: React.FC<BottomWidgetProps> = ({ children }) => {
  const { theme, setTheme } = useTheme();
  const themeIconMap = {
    auto: BrightnessAutoIcon,
    light: LightModeIcon,
    dark: DarkModeIcon,
  } as const;

  const handleSettings = () => {
    void openSettingsWindow();
  };

  const handleThemeCycle = () => {
    const currentStateIndex = Math.max(0, THEME_SEQUENCE.indexOf(theme));
    const nextTheme = THEME_SEQUENCE[(currentStateIndex + 1) % THEME_SEQUENCE.length] ?? 'auto';
    setTheme(nextTheme);
  };

  const getThemeTooltip = () => {
    if (theme === 'auto') return TOOLTIPS.sidebar.themeAuto;
    if (theme === 'light') return TOOLTIPS.sidebar.themeLight;
    return TOOLTIPS.sidebar.themeDark;
  };

  const ThemeIcon = themeIconMap[theme];
  const settingsTooltip = withShortcutHint(TOOLTIPS.sidebar.settings, SHORTCUT_LABELS.OPEN_SETTINGS);
  const editFeedsTooltip = withShortcutHint(TOOLTIPS.sidebar.editFeeds, SHORTCUT_LABELS.OPEN_FEED_EDIT_VIEW);
  const themeTooltip = getThemeTooltip();
  const actionButtons: ButtonConfig[] = [
    {
      id: 'theme-cycle',
      icon: ThemeIcon,
      label: themeTooltip,
      onClick: () => {
        handleThemeCycle();
      },
    },
    {
      id: 'edit-feeds',
      icon: RssFeedIcon,
      label: editFeedsTooltip,
      onClick: () => {
        void openManageFeedsWindow();
      },
    },
  ];

  return (
    <div className="bottom-widget has-no-drag" data-component="sidebar-bottom-widgets">
      <div className="bottom-widget-toolbar">
        {children}
        {/* Push-mode stack grows left on hover; leading children (SyncIndicator) flex-shrink. */}
        <ButtonStack
          buttons={actionButtons}
          direction="left"
          layoutMode="push"
          coverIcon={SettingsIcon}
          coverLabel={settingsTooltip}
          onCoverClick={handleSettings}
          className="bottom-widget-button-stack"
        />
      </div>
    </div>
  );
};
