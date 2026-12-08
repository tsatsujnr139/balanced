import { Host, Icon } from "@expo/ui/jetpack-compose";
import { Tabs } from "expo-router/js-tabs";
import type { BottomTabBarProps } from "expo-router/js-tabs";
import { useCallback } from "react";
import { Pressable, Text, View } from "react-native";
import type { ImageSourcePropType } from "react-native";
import Animated, { LinearTransition } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useFinance } from "@/features/finance/use-finance";
import { useThemeColors } from "@/hooks/use-theme";

const TABS: Record<string, { icon: ImageSourcePropType; label: string }> = {
  dashboard: {
    icon: require("@expo/material-symbols/dashboard.xml") as ImageSourcePropType,
    label: "Dashboard",
  },
  planning: {
    icon: require("@expo/material-symbols/calendar_month.xml") as ImageSourcePropType,
    label: "Planning",
  },
  stats: {
    icon: require("@expo/material-symbols/pie_chart.xml") as ImageSourcePropType,
    label: "Stats",
  },
  you: {
    icon: require("@expo/material-symbols/person.xml") as ImageSourcePropType,
    label: "You",
  },
};

const BAR_BOTTOM_MARGIN = 12;
const BAR_PADDING = 8;
const ITEM_HEIGHT = 48;
const ITEM_MIN_WIDTH = 56;
const ICON_SIZE = 24;
const MAX_BADGE_COUNT = 99;
const TRANSITION = LinearTransition.duration(200);

function FloatingTabBar({
  badges,
  navigation,
  state,
}: BottomTabBarProps & { badges: Record<string, number> }) {
  const colors = useThemeColors();
  const insets = useSafeAreaInsets();

  return (
    <View
      pointerEvents="box-none"
      style={{
        alignItems: "center",
        bottom: insets.bottom + BAR_BOTTOM_MARGIN,
        left: 0,
        position: "absolute",
        right: 0,
      }}
    >
      <Animated.View
        accessibilityRole="tablist"
        layout={TRANSITION}
        style={{
          backgroundColor: colors.card,
          borderColor: colors.border,
          borderRadius: ITEM_HEIGHT / 2 + BAR_PADDING + 1,
          borderWidth: 1,
          boxShadow: "0 8px 20px rgba(0, 0, 0, 0.16)",
          flexDirection: "row",
          gap: 4,
          padding: BAR_PADDING,
        }}
      >
        {state.routes.map((route, index) => {
          const tab = TABS[route.name];
          if (!tab) {
            return null;
          }

          const isFocused = state.index === index;
          const badge = badges[route.name] ?? 0;
          const badgeLabel =
            badge > MAX_BADGE_COUNT ? `${MAX_BADGE_COUNT}+` : String(badge);
          const contentColor = isFocused ? colors.card : colors.muted;

          return (
            <Animated.View key={route.key} layout={TRANSITION}>
              <Pressable
                accessibilityLabel={
                  badge > 0 ? `${tab.label}, ${badge} due` : tab.label
                }
                accessibilityRole="tab"
                accessibilityState={{ selected: isFocused }}
                onPress={() => {
                  const event = navigation.emit({
                    canPreventDefault: true,
                    target: route.key,
                    type: "tabPress",
                  });
                  if (!(isFocused || event.defaultPrevented)) {
                    navigation.navigate(route.name, route.params);
                  }
                }}
                style={{
                  alignItems: "center",
                  backgroundColor: isFocused
                    ? colors.foreground
                    : "transparent",
                  borderRadius: ITEM_HEIGHT / 2,
                  flexDirection: "row",
                  gap: 8,
                  height: ITEM_HEIGHT,
                  justifyContent: "center",
                  minWidth: ITEM_MIN_WIDTH,
                  paddingHorizontal: isFocused ? 18 : 0,
                }}
              >
                <View pointerEvents="none">
                  <Host matchContents>
                    <Icon
                      size={ICON_SIZE}
                      source={tab.icon}
                      tint={contentColor}
                    />
                  </Host>
                </View>
                {isFocused ? (
                  <Text
                    maxFontSizeMultiplier={1.2}
                    numberOfLines={1}
                    style={{
                      color: contentColor,
                      fontSize: 15,
                      fontWeight: "600",
                    }}
                  >
                    {tab.label}
                  </Text>
                ) : null}
                {badge > 0 && !isFocused ? (
                  <View
                    style={{
                      alignItems: "center",
                      backgroundColor: colors.negative,
                      borderRadius: 8,
                      minWidth: 16,
                      paddingHorizontal: 4,
                      position: "absolute",
                      right: 8,
                      top: 6,
                    }}
                  >
                    <Text
                      maxFontSizeMultiplier={1}
                      style={{
                        color: "#fff",
                        fontSize: 10,
                        fontWeight: "700",
                      }}
                    >
                      {badgeLabel}
                    </Text>
                  </View>
                ) : null}
              </Pressable>
            </Animated.View>
          );
        })}
      </Animated.View>
    </View>
  );
}

/**
 * Android uses a floating pill tab bar, which Material's native bottom
 * navigation can't draw, so this is a JavaScript tab navigator. iOS keeps the
 * native tabs in `app-tabs.tsx`.
 */
export default function AppTabs() {
  const colors = useThemeColors();
  const { plannedPaymentsDueCount } = useFinance();
  const renderTabBar = useCallback(
    (props: BottomTabBarProps) => (
      <FloatingTabBar
        {...props}
        badges={{ planning: plannedPaymentsDueCount }}
      />
    ),
    [plannedPaymentsDueCount]
  );

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        sceneStyle: { backgroundColor: colors.background },
      }}
      tabBar={renderTabBar}
    >
      <Tabs.Screen name="dashboard" />
      <Tabs.Screen name="planning" />
      <Tabs.Screen name="stats" />
      <Tabs.Screen name="you" />
      <Tabs.Screen name="add-action" options={{ href: null }} />
    </Tabs>
  );
}
