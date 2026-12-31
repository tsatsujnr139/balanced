import { router } from "expo-router";
import { ScrollView } from "react-native";

import { useAddBudget } from "@/features/finance/add-budget-context";
import {
  FieldGroup,
  FieldRow,
} from "@/features/finance/components/form-fields";
import { useFinance } from "@/features/finance/use-finance";
import { useThemeColors } from "@/hooks/use-theme";

export default function BudgetDestinationScreen() {
  const colors = useThemeColors();
  const { accounts } = useFinance();
  const { toAccountId, setToAccountId } = useAddBudget();
  const options = [{ id: null, name: "All destinations" }, ...accounts];

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ padding: 20 }}
      style={{ backgroundColor: colors.background, flex: 1 }}
    >
      <FieldGroup>
        {options.map((account, index) => (
          <FieldRow
            key={account.id ?? "all"}
            label={account.name}
            value={toAccountId === account.id ? "Selected" : undefined}
            last={index === options.length - 1}
            showsChevron={false}
            onPress={() => {
              setToAccountId(account.id);
              router.back();
            }}
          />
        ))}
      </FieldGroup>
    </ScrollView>
  );
}
