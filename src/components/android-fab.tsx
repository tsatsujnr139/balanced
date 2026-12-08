import { router } from "expo-router";

import { ScreenFab } from "@/components/screen-fab";
import { BottomTabInset } from "@/constants/theme";

/**
 * Android-only floating "+" above the tab bar, standing in for the "+" tab item
 * that iOS has.
 */
export function AndroidFab() {
  return (
    <ScreenFab
      accessibilityLabel="Add transaction"
      bottomOffset={BottomTabInset}
      onPress={() => {
        router.push("/add-transaction");
      }}
    />
  );
}
