import { SettingsWindow } from '@/components/SettingsWindow/SettingsWindow';
import { TrafficLights } from '@/components/TrafficLights/TrafficLights';
import type { UserSettings } from '@/services/settings/types';

export default function SettingsRoute({ settings }: { settings?: UserSettings }) {
  return (
    <>
      <TrafficLights />
      <SettingsWindow initialSettings={settings} />
    </>
  );
}
