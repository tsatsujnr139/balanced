import { useQuery } from "convex/react";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { Stack } from "expo-router/stack";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Platform, ScrollView, View } from "react-native";
import type { SearchBarCommands } from "react-native-screens";

import { ScreenFab } from "@/components/screen-fab";
import { api } from "@/convex/_generated/api";
import { TransactionList } from "@/features/finance/components/transaction-list";
import { filterTransactions } from "@/features/finance/filter-transactions";
import { useThemeColors } from "@/hooks/use-theme";

const SEARCH_FOCUS_DELAY_MS = 250;

export default function TransactionsScreen() {
  const colors = useThemeColors();
  const { focusSearch, q } = useLocalSearchParams<{
    focusSearch?: string;
    q?: string;
  }>();
  const shouldFocusSearch = focusSearch === "1";
  const searchBarRef = useRef<SearchBarCommands | null>(null);
  const [query, setQuery] = useState(q ?? "");
  const transactions = useQuery(api.finance.listTransactions);
  const filteredTransactions = filterTransactions(transactions ?? [], query);

  useEffect(() => {
    if (q) {
      searchBarRef.current?.setText(q);
    }
  }, [q]);

  useFocusEffect(
    useCallback(() => {
      if (!shouldFocusSearch) {
        return;
      }
      const timeout = setTimeout(() => {
        searchBarRef.current?.focus();
      }, SEARCH_FOCUS_DELAY_MS);
      return () => {
        clearTimeout(timeout);
      };
    }, [shouldFocusSearch])
  );

  return (
    <>
      <ScrollView
        showsVerticalScrollIndicator={false}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          gap: 18,
          paddingBottom: 40,
          paddingHorizontal: 20,
        }}
        keyboardDismissMode="interactive"
        style={{ backgroundColor: colors.background, flex: 1 }}
      >
        {transactions === undefined ? (
          <View
            style={{
              alignItems: "center",
              justifyContent: "center",
              minHeight: 160,
            }}
          >
            <ActivityIndicator />
          </View>
        ) : (
          <TransactionList transactions={filteredTransactions} />
        )}
      </ScrollView>

      <Stack.Screen.BackButton displayMode="minimal" />
      <Stack.Screen.Title large>Transactions</Stack.Screen.Title>
      {Platform.OS === "ios" ? (
        <Stack.Toolbar placement="right">
          <Stack.Toolbar.Button
            accessibilityLabel="Add transaction"
            icon="plus"
            onPress={() => {
              router.push("/add-transaction");
            }}
          />
        </Stack.Toolbar>
      ) : (
        <ScreenFab
          accessibilityLabel="Add transaction"
          onPress={() => {
            router.push("/add-transaction");
          }}
        />
      )}
      <Stack.SearchBar
        autoCapitalize="none"
        hideNavigationBar={false}
        onCancelButtonPress={() => {
          setQuery("");
          searchBarRef.current?.blur();
        }}
        onChangeText={(event) => {
          setQuery(event.nativeEvent.text);
        }}
        placeholder="Search transactions"
        placement="automatic"
        ref={searchBarRef}
      />
    </>
  );
}
