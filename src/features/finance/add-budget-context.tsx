import { createContext, useContext } from "react";

import type { BudgetPeriod, BudgetType } from "./types";

export interface BudgetCategorySelection {
  name: string;
  symbol: string;
  color: string;
}

export interface BudgetTagSelection {
  id: string;
  name: string;
  color: string;
}

interface AddBudgetContextValue {
  type: BudgetType;
  toAccountId: string | null;
  setType: (type: BudgetType) => void;
  setToAccountId: (id: string | null) => void;
  amount: string;
  name: string;
  currency: string;
  category: BudgetCategorySelection | null;
  period: BudgetPeriod;
  periodInterval: string;
  tagColorDraft: string;
  tags: BudgetTagSelection[];
  notifyOnOverspend: boolean;
  notifyAtThreshold: boolean;
  isSubmitting: boolean;
  isDeleting: boolean;
  isPausing: boolean;
  canDelete: boolean;
  setAmount: (amount: string) => void;
  setName: (name: string) => void;
  setCurrency: (currency: string) => void;
  setCategory: (category: BudgetCategorySelection) => void;
  setPeriod: (period: BudgetPeriod) => void;
  setPeriodInterval: (interval: string) => void;
  setTagColorDraft: (color: string) => void;
  setNotifyOnOverspend: (value: boolean) => void;
  setNotifyAtThreshold: (value: boolean) => void;
  submit: () => void;
  confirmDelete: () => void;
  confirmPause: () => void;
  confirmEnd: () => void;
  toggleTag: (tag: BudgetTagSelection) => void;
}

export const AddBudgetContext = createContext<AddBudgetContextValue | null>(
  null
);

export function useAddBudget() {
  const context = useContext(AddBudgetContext);

  if (!context) {
    throw new Error(
      "useAddBudget must be used inside AddBudgetContext.Provider"
    );
  }

  return context;
}
