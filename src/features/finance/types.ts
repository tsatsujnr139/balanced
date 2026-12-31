export type AccountType =
  | "general"
  | "cash"
  | "mobile_money"
  | "crypto"
  | "current"
  | "savings"
  | "investment";

export interface Account {
  id: string;
  name: string;
  institution: string;
  type: AccountType;
  /** Available balance in minor units (cents). */
  balance: number;
  currency: string;
  /** SF Symbol name used to represent the account. */
  symbol: string;
  /** Accent hex color for the account card. */
  color: string;
}

export type TransactionDirection = "inflow" | "outflow";

export interface TransactionTag {
  id: string;
  name: string;
  color: string;
}

export type AutomaticRuleType = "expense" | "income";

export interface AutomaticRuleCategory {
  name: string;
  symbol: string;
  color: string;
}

export interface AutomaticRule {
  id: string;
  name: string;
  type: AutomaticRuleType;
  matchTexts: string[];
  category: AutomaticRuleCategory | null;
  tags: TransactionTag[];
}

export interface TransactionAttachmentRecord {
  id: string;
  name: string;
  mimeType?: string;
  size?: number;
  storageId: string;
  url: string | null;
}

export type TransactionKind =
  | "expense"
  | "income"
  | "transfer_out"
  | "transfer_in"
  | "charge";

export interface Transaction {
  id: string;
  accountId: string;
  accountName: string;
  merchant: string;
  category: string;
  /** Signed amount in minor units (cents). Negative = outflow. */
  amount: number;
  currency: string;
  /** ISO timestamp. */
  date: string;
  symbol: string;
  color: string;
  /** Name snapshot of the profile when this transaction was created. */
  createdByName: string;
  tags: TransactionTag[];
  transactionKind?: TransactionKind;
  transactionChargeAmount?: number | null;
  parentTransactionId?: string;
  fromAccountId?: string;
  fromAccountName?: string;
  toAccountId?: string;
  toAccountName?: string;
  /** Amount received by the destination (its own currency), for transfers out. */
  toAmount?: number;
  toCurrency?: string;
}

export type TransactionTemplateType = "expense" | "income" | "transfer";

export interface TransactionTemplate {
  id: string;
  name: string;
  accountId: string;
  accountName: string;
  merchant: string;
  category: string;
  /** Positive amount in minor units (cents); sign is derived from type. */
  amount: number;
  type: TransactionTemplateType;
  currency: string;
  symbol: string;
  color: string;
  toAccountId: string | null;
  toAccountName: string | null;
  transactionCharge: number | null;
  tags: TransactionTag[];
}

export type BudgetType = "expense" | "transfer";

export type BudgetPeriod =
  | "weekly"
  | "monthly"
  | "quarterly"
  | "yearly"
  | "one_time";

export type BudgetStatus = "active" | "paused" | "ended";

export interface Budget {
  type?: BudgetType;
  toAccountId?: string | null;
  id: string;
  _id?: string;
  name: string;
  /** Usage in minor units: net category expenses or outgoing transfers. */
  spent: number;
  /** Budget limit in minor units (cents). */
  limit: number;
  currency: string;
  symbol: string;
  color: string;
  /** How often the budget resets. */
  period: BudgetPeriod;
  /** Number of weeks, months, quarters, or years in one budget period. */
  periodInterval: number;
  /** Category whose transactions count against this budget. */
  category: string | null;
  /** Legacy optional tag association. */
  tagId: string | null;
  /** Optional tag associations. */
  tagIds: string[];
  tags: TransactionTag[];
  /** In-app notification when spending exceeds the limit. */
  notifyOnOverspend: boolean;
  /** In-app notification when spending crosses 75% of the limit. */
  notifyAtThreshold: boolean;
  /** Budget status: active, paused, or ended. */
  status?: BudgetStatus;
}

export type PlannedPaymentFrequency = "once" | "weekly" | "monthly" | "yearly";

export type PlannedPaymentType = "expense" | "income" | "transfer";

export type PlannedPaymentDueStatus =
  | "overdue"
  | "today"
  | "upcoming"
  | "completed";

export interface PlannedPayment {
  id: string;
  name: string;
  description: string;
  accountId: string;
  accountName: string;
  toAccountId: string | null;
  toAccountName: string | null;
  category: string;
  symbol: string;
  color: string;
  /** Positive amount in minor units (cents). */
  amount: number;
  type: PlannedPaymentType;
  currency: string;
  frequency: PlannedPaymentFrequency;
  interval: number;
  /** ISO timestamp of the earliest pending occurrence, or null when completed. */
  nextDueDate: string | null;
  /** Whole days until the next due date (negative when overdue). */
  daysUntilDue: number | null;
  /** Number of pending occurrences already past their due date. */
  overdueCount: number;
  dueStatus: PlannedPaymentDueStatus;
  notifyOnDue: boolean;
  notifyOnOverdue: boolean;
  tags: TransactionTag[];
}

export type PlannedPaymentOccurrenceStatus = "pending" | "paid" | "skipped";

export interface PlannedPaymentOccurrence {
  /** ISO timestamp of the occurrence's due date. */
  dueDate: string;
  status: PlannedPaymentOccurrenceStatus;
  /** ISO timestamp it was paid, when status is 'paid'. */
  paidDate: string | null;
  /** Signed amount in minor units (cents). */
  amount: number;
  /** Whole days until due (negative when overdue). */
  daysUntilDue: number;
}

export interface PlannedPaymentDetail {
  id: string;
  name: string;
  description: string;
  accountId: string;
  accountName: string;
  toAccountId: string | null;
  toAccountName: string | null;
  category: string;
  symbol: string;
  color: string;
  amount: number;
  type: PlannedPaymentType;
  currency: string;
  frequency: PlannedPaymentFrequency;
  interval: number;
  startDate: string;
  notifyOnDue: boolean;
  notifyOnOverdue: boolean;
  overdueCount: number;
  tags: TransactionTag[];
  /** Default charge in minor units (cents) applied when an occurrence is paid. */
  transactionCharge: number | null;
  occurrences: PlannedPaymentOccurrence[];
}

export interface MonthlyTotal {
  currency: string;
  totalIn: number;
  totalOut: number;
}

export interface FinanceSnapshot {
  accounts: Account[];
  transactions: Transaction[];
  budgets: Budget[];
  /** Per-currency income and spending totals for the current month. */
  monthlyTotals: MonthlyTotal[];
  /** Total due or overdue planned-payment notifications across all payments. */
  plannedPaymentsDueCount: number;
}
