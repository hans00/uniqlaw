// The Android side of notifications (docs §22). On iOS there is none yet: the app is live while it is open.
import { requireOptionalNativeModule } from "expo";

interface LinkModule {
  configure(json: string | null): Promise<void>;
  pushToken(firebase: string): Promise<string>;
  viewing(what: string | null): void;
  batteryExempt(): boolean;
  askBatteryExempt(): void;
}
export const link = requireOptionalNativeModule<LinkModule>("UniqlawLink");
