import { ManageFeedsWindow } from '@/components/ManageFeedsWindow/ManageFeedsWindow';
import { TrafficLights } from '@/components/TrafficLights/TrafficLights';

export default function ManageFeedsRoute() {
  return (
    <>
      <TrafficLights />
      <ManageFeedsWindow />
    </>
  );
}
