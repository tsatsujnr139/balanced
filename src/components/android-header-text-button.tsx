import { Stack } from "expo-router/stack";
import { useCallback } from "react";
import { Pressable, Text } from "react-native";

import { useThemeColors } from "@/hooks/use-theme";

interface Props {
  accessibilityLabel: string;
  disabled?: boolean;
  label: string;
  onPress: () => void;
}

/**
 * Puts a text button ("Edit", "Clear") in the Android header, where
 * `Stack.Toolbar.Button` only draws image icons and drops text ones. Render it
 * in place of the iOS `Stack.Toolbar`.
 */
export function AndroidHeaderTextButton({
  accessibilityLabel,
  disabled = false,
  label,
  onPress,
}: Props) {
  const colors = useThemeColors();
  const renderHeaderRight = useCallback(
    () => (
      <Pressable
        accessibilityLabel={accessibilityLabel}
        accessibilityRole="button"
        disabled={disabled}
        hitSlop={12}
        onPress={onPress}
        style={{ opacity: disabled ? 0.4 : 1, paddingVertical: 8 }}
      >
        <Text
          style={{ color: colors.primary, fontSize: 16, fontWeight: "600" }}
        >
          {label}
        </Text>
      </Pressable>
    ),
    [accessibilityLabel, colors.primary, disabled, label, onPress]
  );

  return <Stack.Screen options={{ headerRight: renderHeaderRight }} />;
}
