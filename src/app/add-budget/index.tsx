import { router } from "expo-router";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";

import { Icon as SymbolView } from "@/components/icon";
import { useAddBudget } from "@/features/finance/add-budget-context";
import {
  BUDGET_PERIOD_LABEL,
  BUDGET_PERIOD_UNIT_LABEL,
} from "@/features/finance/budget-constants";
import {
  FieldGroup,
  FieldRow,
  FieldSectionLabel,
} from "@/features/finance/components/form-fields";
import { CategoryLeading } from "@/features/finance/components/label-form-leads";
import { getCurrencySymbol } from "@/features/finance/format";
import { useFinance } from "@/features/finance/use-finance";
import { useThemeColors } from "@/hooks/use-theme";

const NON_DIGIT_PATTERN = /\D/g;

function CurrencySymbolLeading({ currency }: { currency: string }) {
  const symbol = getCurrencySymbol(currency);

  return (
    <View
      style={{
        alignItems: "center",
        height: 34,
        justifyContent: "center",
        width: 34,
      }}
    >
      <Text
        style={{
          color: "#8E8E93",
          fontSize: symbol.length > 2 ? 11 : 18,
          fontWeight: "600",
        }}
      >
        {symbol}
      </Text>
    </View>
  );
}

function tagsLabel(tags: { name: string }[]): string {
  if (tags.length === 0) {
    return "None";
  }
  if (tags.length === 1) {
    return tags[0].name;
  }
  return `${tags.length} tags`;
}

function SwitchRow({
  label,
  description,
  value,
  onValueChange,
  last = false,
}: {
  label: string;
  description: string;
  value: boolean;
  onValueChange: (value: boolean) => void;
  last?: boolean;
}) {
  const colors = useThemeColors();

  return (
    <View
      style={{
        alignItems: "center",
        flexDirection: "row",
        gap: 14,
        minHeight: 62,
        paddingLeft: 16,
      }}
    >
      <View
        style={{
          alignItems: "center",
          borderBottomColor: colors.border,
          borderBottomWidth: last ? 0 : 1,
          flex: 1,
          flexDirection: "row",
          gap: 12,
          minHeight: 62,
          paddingRight: 16,
          paddingVertical: 12,
        }}
      >
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={{ color: colors.foreground, fontSize: 17 }}>
            {label}
          </Text>
          <Text style={{ color: colors.muted, fontSize: 13 }}>
            {description}
          </Text>
        </View>
        <Switch
          onValueChange={onValueChange}
          trackColor={{ true: colors.primary }}
          value={value}
        />
      </View>
    </View>
  );
}

export default function AddBudgetScreen() {
  const colors = useThemeColors();
  const {
    type,
    setType,
    toAccountId,
    amount,
    canDelete,
    category,
    confirmDelete,
    confirmEnd,
    confirmPause,
    currency,
    isDeleting,
    isPausing,
    name,
    notifyAtThreshold,
    notifyOnOverspend,
    period,
    periodInterval,
    setAmount,
    setName,
    setNotifyAtThreshold,
    setNotifyOnOverspend,
    setPeriodInterval,
    tags,
  } = useAddBudget();
  const { accounts } = useFinance();
  const destinationName =
    accounts.find((account) => account.id === toAccountId)?.name ??
    "All destinations";
  const currencySymbol = getCurrencySymbol(currency);
  const periodUnit =
    period === "one_time" ? null : BUDGET_PERIOD_UNIT_LABEL[period];

  return (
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
      <FieldGroup>
        <View
          style={{
            alignItems: "baseline",
            flexDirection: "row",
            gap: 10,
            paddingHorizontal: 18,
            paddingVertical: 18,
          }}
        >
          <Text
            style={{
              color: colors.foreground,
              fontSize: 34,
              fontWeight: "700",
            }}
          >
            {currencySymbol}
          </Text>
          <TextInput
            keyboardType="decimal-pad"
            onChangeText={setAmount}
            placeholder="0.00"
            placeholderTextColor={colors.muted}
            style={{
              color: colors.foreground,
              flex: 1,
              fontSize: 52,
              fontWeight: "700",
              minHeight: 74,
              textAlign: "right",
            }}
            value={amount}
          />
        </View>
        <View
          style={{
            alignItems: "center",
            borderTopColor: colors.border,
            borderTopWidth: 1,
            flexDirection: "row",
            minHeight: 62,
            paddingHorizontal: 18,
          }}
        >
          <TextInput
            onChangeText={setName}
            placeholder="Budget name"
            placeholderTextColor={colors.muted}
            style={{
              color: colors.foreground,
              flex: 1,
              fontSize: 17,
              minHeight: 62,
            }}
            value={name}
          />
        </View>
      </FieldGroup>

      <View style={{ gap: 8 }}>
        <FieldSectionLabel>Budget type</FieldSectionLabel>
        <View style={{ flexDirection: "row", gap: 8 }}>
          {(["expense", "transfer"] as const).map((item) => (
            <Pressable
              key={item}
              accessibilityRole="radio"
              accessibilityState={{ checked: type === item }}
              onPress={() => setType(item)}
              style={{
                flex: 1,
                padding: 14,
                borderRadius: 12,
                alignItems: "center",
                backgroundColor: type === item ? colors.primary : colors.card,
              }}
            >
              <Text
                style={{
                  color: type === item ? "#fff" : colors.foreground,
                  fontWeight: "600",
                }}
              >
                {item === "expense" ? "Expenses" : "Transfers"}
              </Text>
            </Pressable>
          ))}
        </View>
        {type === "transfer" ? (
          <Text style={{ color: colors.muted, fontSize: 13 }}>
            Counts outgoing transfers in the sending currency, once per
            transfer. Fees are tracked as expenses.
          </Text>
        ) : null}
      </View>

      <FieldGroup>
        {type === "transfer" ? (
          <FieldRow
            label="To account"
            icon="arrow.left.arrow.right"
            iconColor="#6366F1"
            value={destinationName}
            onPress={() => router.push("/add-budget/destination" as never)}
          />
        ) : (
          <FieldRow
            label="Category"
            leading={
              <CategoryLeading
                color={category?.color ?? "#8E8E93"}
                symbol={category?.symbol ?? "square.grid.2x2.fill"}
              />
            }
            onPress={() => router.push("/add-budget/category")}
            valueNode={
              category ? (
                <Text style={{ color: colors.muted, fontSize: 17 }}>
                  {category.name}
                </Text>
              ) : (
                <Text style={{ color: colors.negative, fontSize: 17 }}>
                  Required
                </Text>
              )
            }
          />
        )}
        <FieldRow
          label="Period"
          icon="arrow.triangle.2.circlepath"
          iconColor="#0A84FF"
          onPress={() => router.push("/add-budget/period")}
          value={BUDGET_PERIOD_LABEL[period]}
        />
        {periodUnit ? (
          <FieldRow
            icon="number"
            iconColor="#0A84FF"
            label={`Number of ${periodUnit.plural}`}
            showsChevron={false}
            valueNode={
              <TextInput
                accessibilityLabel={`Number of ${periodUnit.plural}`}
                keyboardType="number-pad"
                onChangeText={(value) => {
                  setPeriodInterval(value.replaceAll(NON_DIGIT_PATTERN, ""));
                }}
                placeholder="1"
                placeholderTextColor={colors.muted}
                selectTextOnFocus
                style={{
                  color: colors.foreground,
                  fontSize: 17,
                  minWidth: 56,
                  textAlign: "right",
                }}
                value={periodInterval}
              />
            }
          />
        ) : null}
        <FieldRow
          label="Currency"
          leading={<CurrencySymbolLeading currency={currency} />}
          onPress={() => router.push("/add-budget/currency")}
          value={getCurrencySymbol(currency)}
        />
        <FieldRow
          icon="tag"
          iconColor="#5856D6"
          label="Tags"
          last
          onPress={() => router.push("/add-budget/tags")}
          value={tagsLabel(tags)}
        />
      </FieldGroup>

      <View>
        <FieldSectionLabel>In-app notifications</FieldSectionLabel>
        <FieldGroup>
          <SwitchRow
            description="Alert me when this budget is exceeded"
            label="Budget overspend"
            onValueChange={setNotifyOnOverspend}
            value={notifyOnOverspend}
          />
          <SwitchRow
            description="Alert me when 75% of the budget is spent"
            label="75% of budget spent"
            last
            onValueChange={setNotifyAtThreshold}
            value={notifyAtThreshold}
          />
        </FieldGroup>
      </View>

      {canDelete ? (
        <View style={{ gap: 12 }}>
          <View style={{ flexDirection: "row", gap: 12 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Pause or resume budget"
              disabled={isPausing}
              onPress={confirmPause}
              style={({ pressed }) => ({
                alignItems: "center",
                backgroundColor: colors.card,
                borderColor: colors.primary,
                borderCurve: "continuous",
                borderRadius: 12,
                borderWidth: 1,
                flex: 1,
                justifyContent: "center",
                minHeight: 56,
                opacity: pressed || isPausing ? 0.6 : 1,
              })}
            >
              {isPausing ? (
                <ActivityIndicator color={colors.foreground} />
              ) : (
                <View
                  style={{
                    alignItems: "center",
                    flexDirection: "row",
                    gap: 8,
                  }}
                >
                  <SymbolView
                    name="pause.circle"
                    size={18}
                    tintColor={colors.primary}
                  />
                  <Text
                    style={{
                      color: colors.foreground,
                      fontSize: 17,
                      fontWeight: "600",
                    }}
                  >
                    Pause
                  </Text>
                </View>
              )}
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="End budget"
              disabled={isPausing}
              onPress={confirmEnd}
              style={({ pressed }) => ({
                alignItems: "center",
                backgroundColor: colors.card,
                borderColor: colors.negative,
                borderCurve: "continuous",
                borderRadius: 12,
                borderWidth: 1,
                flex: 1,
                justifyContent: "center",
                minHeight: 56,
                opacity: pressed || isPausing ? 0.6 : 1,
              })}
            >
              {isPausing ? (
                <ActivityIndicator color={colors.foreground} />
              ) : (
                <View
                  style={{
                    alignItems: "center",
                    flexDirection: "row",
                    gap: 8,
                  }}
                >
                  <SymbolView
                    name="stop.circle"
                    size={18}
                    tintColor={colors.negative}
                  />
                  <Text
                    style={{
                      color: colors.negative,
                      fontSize: 17,
                      fontWeight: "600",
                    }}
                  >
                    End
                  </Text>
                </View>
              )}
            </Pressable>
          </View>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Delete budget"
            disabled={isDeleting}
            onPress={confirmDelete}
            style={({ pressed }) => ({
              alignItems: "center",
              backgroundColor: "transparent",
              borderCurve: "continuous",
              borderRadius: 18,
              justifyContent: "center",
              minHeight: 56,
              opacity: pressed || isDeleting ? 0.6 : 1,
            })}
          >
            {isDeleting ? (
              <ActivityIndicator color={colors.negative} />
            ) : (
              <View
                style={{ alignItems: "center", flexDirection: "row", gap: 8 }}
              >
                <SymbolView
                  name="trash"
                  size={18}
                  tintColor={colors.negative}
                />
                <Text
                  style={{
                    color: colors.negative,
                    fontSize: 17,
                    fontWeight: "600",
                  }}
                >
                  Delete
                </Text>
              </View>
            )}
          </Pressable>
        </View>
      ) : null}
    </ScrollView>
  );
}
