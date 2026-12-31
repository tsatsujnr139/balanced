import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { ObjectType } from "convex/values";

import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { mutation, query } from "./_generated/server";
import {
  removeCategoryFromAutomaticRules,
  removeTagFromAutomaticRules,
  resolveAutomaticRuleActions,
  UNCATEGORIZED_CATEGORY,
} from "./lib/automaticRuleMatching";
import {
  accountType,
  budgetPeriod,
  budgetType,
  plannedPaymentFrequency,
  plannedPaymentType,
} from "./schema";

const DAY_MS = 86_400_000;
const WEEK_MS = DAY_MS * 7;
const DEFAULT_CURRENCY = "GHS";
type BudgetPeriod = "weekly" | "monthly" | "quarterly" | "yearly" | "one_time";

function positiveModulo(value: number, divisor: number): number {
  return ((value % divisor) + divisor) % divisor;
}

function normalizeBudgetPeriodInterval(value: number | undefined): number {
  return value && Number.isSafeInteger(value) && value > 0 ? value : 1;
}

function validateBudgetPeriodInterval(
  period: BudgetPeriod,
  value: number
): number {
  if (period === "one_time") {
    return 1;
  }
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("Budget period length must be a positive whole number");
  }
  return value;
}

/** Net budget usage: outflows increase usage and inflows reduce it. */
function sumBudgetSpent(transactions: Doc<"transactions">[]): number {
  return transactions.reduce(
    (total, transaction) => total - transaction.amount,
    0
  );
}

/** Transfer budgets count only the outgoing leg, in its source currency. */
function matchesBudgetTransaction(
  budget: Doc<"budgets">,
  transaction: Doc<"transactions">
): boolean {
  if (transaction.currency !== budget.currency) {
    return false;
  }
  const kind = resolveTransactionKind(transaction);
  if (budget.type === "transfer") {
    return (
      kind === "transfer_out" &&
      (!budget.toAccountId || transaction.toAccountId === budget.toAccountId)
    );
  }
  return (
    transaction.category === budget.category &&
    kind !== "transfer_out" &&
    kind !== "transfer_in"
  );
}

function normalizeFirstName(value: string): string {
  const firstName = value.trim().replaceAll(/\s+/g, " ");
  if (firstName.length > 40) {
    throw new Error("Name must be 40 characters or fewer");
  }
  return firstName;
}

/** Epoch millis for the calendar-aligned budget window containing `now`. */
function budgetPeriodStart(
  period: BudgetPeriod,
  interval: number,
  now: number
): number {
  const date = new Date(now);
  switch (period) {
    case "weekly": {
      const daysSinceMonday = (date.getDay() + 6) % 7;
      const weekStart = new Date(
        date.getFullYear(),
        date.getMonth(),
        date.getDate() - daysSinceMonday
      );
      const epochMonday = new Date(1970, 0, 5).getTime();
      const weekIndex = Math.round(
        (weekStart.getTime() - epochMonday) / WEEK_MS
      );
      weekStart.setDate(
        weekStart.getDate() - positiveModulo(weekIndex, interval) * 7
      );
      return weekStart.getTime();
    }
    case "yearly": {
      const startYear =
        date.getFullYear() - positiveModulo(date.getFullYear(), interval);
      return new Date(startYear, 0, 1).getTime();
    }
    case "quarterly": {
      const monthIndex = date.getFullYear() * 12 + date.getMonth();
      const intervalMonths = interval * 3;
      const startMonthIndex =
        monthIndex - positiveModulo(monthIndex, intervalMonths);
      return new Date(
        Math.floor(startMonthIndex / 12),
        positiveModulo(startMonthIndex, 12),
        1
      ).getTime();
    }
    case "one_time": {
      return 0;
    }
    default: {
      const monthIndex = date.getFullYear() * 12 + date.getMonth();
      const startMonthIndex = monthIndex - positiveModulo(monthIndex, interval);
      return new Date(
        Math.floor(startMonthIndex / 12),
        positiveModulo(startMonthIndex, 12),
        1
      ).getTime();
    }
  }
}

/** Loads budgets with `spent` computed live from matching expenses or outgoing transfers. */
async function loadBudgetsWithSpend(ctx: QueryCtx) {
  const budgets = await ctx.db.query("budgets").collect();
  budgets.sort((a, b) => a.order - b.order);
  if (budgets.length === 0) {
    return [];
  }

  const activeBudgets = budgets.filter(
    (budget) => budget.status !== "paused" && budget.status !== "ended"
  );

  const uniqueTagIds = new Set<Id<"tags">>();
  for (const budget of activeBudgets) {
    const tagIds = budget.tagIds ?? (budget.tagId ? [budget.tagId] : []);
    for (const tagId of tagIds) {
      uniqueTagIds.add(tagId);
    }
  }
  const tagDocs = await Promise.all(
    [...uniqueTagIds].map((tagId) => ctx.db.get("tags", tagId))
  );
  const tagById = new Map(
    tagDocs
      .filter((tag): tag is Doc<"tags"> => tag !== null)
      .map((tag) => [tag._id, tag])
  );

  const now = Date.now();
  const trackedCategories = new Set(
    activeBudgets
      .map((budget) =>
        budget.type === "transfer" ? TRANSFER_CATEGORY.name : budget.category
      )
      .filter((name): name is string => Boolean(name))
  );
  const earliestStart = Math.min(
    ...activeBudgets.map((budget) =>
      budgetPeriodStart(
        budget.period ?? "monthly",
        normalizeBudgetPeriodInterval(budget.periodInterval),
        now
      )
    )
  );

  const categoryTransactions =
    trackedCategories.size === 0
      ? []
      : (await ctx.db.query("transactions").collect()).filter(
          (transaction) =>
            transaction.date >= earliestStart &&
            trackedCategories.has(transaction.category)
        );

  return activeBudgets.map((budget) => {
    const period = budget.period ?? "monthly";
    const periodInterval = normalizeBudgetPeriodInterval(budget.periodInterval);
    const tagIds = budget.tagIds ?? (budget.tagId ? [budget.tagId] : []);
    let spent = budget.spent ?? 0;
    if (budget.category || budget.type === "transfer") {
      const periodStart = budgetPeriodStart(period, periodInterval, now);
      spent = sumBudgetSpent(
        categoryTransactions.filter(
          (transaction) =>
            matchesBudgetTransaction(budget, transaction) &&
            transaction.date >= periodStart
        )
      );
    }

    return {
      _id: budget._id,
      type: budget.type ?? "expense",
      toAccountId: budget.toAccountId ?? null,
      category: budget.category ?? null,
      color: budget.color,
      currency: budget.currency,
      id: budget._id,
      limit: budget.limit,
      name: budget.name,
      notifyAtThreshold: budget.notifyAtThreshold ?? false,
      notifyOnOverspend: budget.notifyOnOverspend ?? false,
      period,
      periodInterval,
      spent,
      status: budget.status ?? "active",
      symbol: budget.symbol,
      tagId: budget.tagId ?? null,
      tagIds,
      tags: tagIds
        .map((tagId) => tagById.get(tagId))
        .filter((tag): tag is Doc<"tags"> => tag !== undefined)
        .map((tag) => ({
          color: tag.color ?? DEFAULT_TAG_COLOR,
          id: tag._id,
          name: tag.name,
        })),
    };
  });
}

const normalizeLookupName = (name: string) => name.trim().toLocaleLowerCase();
const DEFAULT_TAG_COLOR = "#8E8E93";
const TRANSFER_CATEGORY = {
  color: "#6366F1",
  name: "Transfer",
  symbol: "arrow.left.arrow.right",
};
const TRANSACTION_CHARGES_TAG_NAME = "Transaction charges";
const TRANSACTION_CHARGES_TAG_COLOR = "#8E8E93";
const ACCOUNT_TRANSFER_TAG_NAME = "Account transfer";
const ACCOUNT_TRANSFER_TAG_COLOR = "#6366F1";
const OUT_OF_WALLET_ACCOUNT_NAME = "Out of wallet";
const BALANCE_ADJUSTMENT_CATEGORY = {
  color: "#8E8E93",
  name: "Balance adjustment",
  symbol: "plus.forwardslash.minus",
};

function resolveTransactionKind(transaction: Doc<"transactions">) {
  if (transaction.transactionKind) {
    return transaction.transactionKind;
  }
  if (transaction.category === "Transaction charges") {
    return "charge" as const;
  }
  if (transaction.category === "Transfer") {
    return transaction.amount < 0
      ? ("transfer_out" as const)
      : ("transfer_in" as const);
  }
  return transaction.amount >= 0 ? ("income" as const) : ("expense" as const);
}

async function loadPairTransactions(
  ctx: QueryCtx,
  transactions: Doc<"transactions">[]
): Promise<Map<Id<"transactions">, Doc<"transactions">>> {
  const pairIds = [
    ...new Set(
      transactions
        .map((transaction) => transaction.pairTransactionId)
        .filter((id): id is Id<"transactions"> => id !== undefined)
    ),
  ];
  const pairs = await Promise.all(
    pairIds.map((id) => ctx.db.get("transactions", id))
  );
  return new Map(
    pairs
      .filter((pair): pair is Doc<"transactions"> => pair !== null)
      .map((pair) => [pair._id, pair])
  );
}

async function loadChargeTransactionsByParent(
  ctx: QueryCtx,
  transactions: Doc<"transactions">[]
): Promise<Map<Id<"transactions">, Doc<"transactions">>> {
  const parentIds = transactions.map((transaction) => transaction._id);
  const chargeGroups = await Promise.all(
    parentIds.map((parentId) =>
      ctx.db
        .query("transactions")
        .withIndex("by_parentTransactionId", (q) =>
          q.eq("parentTransactionId", parentId)
        )
        .collect()
    )
  );

  return new Map(
    chargeGroups
      .map((charges, index) => {
        const charge = charges.find(
          (transaction) => resolveTransactionKind(transaction) === "charge"
        );
        return charge ? ([parentIds[index], charge] as const) : null;
      })
      .filter(
        (item): item is readonly [Id<"transactions">, Doc<"transactions">] =>
          item !== null
      )
  );
}

async function enrichTransactions(
  ctx: QueryCtx,
  transactions: Doc<"transactions">[],
  accountNameById: Map<Id<"accounts">, string>
) {
  if (transactions.length === 0) {
    return [];
  }

  const tagLinksByTxn = await Promise.all(
    transactions.map((transaction) =>
      ctx.db
        .query("transactionTags")
        .withIndex("by_transactionId", (q) =>
          q.eq("transactionId", transaction._id)
        )
        .collect()
    )
  );

  const uniqueTagIds = new Set<Id<"tags">>();
  for (const links of tagLinksByTxn) {
    for (const link of links) {
      uniqueTagIds.add(link.tagId);
    }
  }

  const tagDocs = await Promise.all(
    [...uniqueTagIds].map((tagId) => ctx.db.get("tags", tagId))
  );
  const tagById = new Map(
    tagDocs
      .filter((tag): tag is NonNullable<typeof tag> => tag !== null)
      .map((tag) => [tag._id, tag])
  );
  const pairById = await loadPairTransactions(ctx, transactions);
  const chargeByParentId = await loadChargeTransactionsByParent(
    ctx,
    transactions
  );

  return transactions.map((transaction, index) => {
    const kind = resolveTransactionKind(transaction);
    const pair = transaction.pairTransactionId
      ? pairById.get(transaction.pairTransactionId)
      : undefined;
    const childCharge = chargeByParentId.get(transaction._id);
    let transactionChargeAmount: number | null = null;
    if (pair && resolveTransactionKind(pair) === "charge") {
      transactionChargeAmount = Math.abs(pair.amount);
    } else if (childCharge) {
      transactionChargeAmount = Math.abs(childCharge.amount);
    }

    let toAccountId: Id<"accounts"> | undefined;
    let toAccountName: string | undefined;
    const receivingLeg =
      kind === "transfer_out" &&
      pair &&
      resolveTransactionKind(pair) === "transfer_in"
        ? pair
        : undefined;
    let fromAccountId: Id<"accounts"> | undefined;
    let fromAccountName: string | undefined;

    const { toAccountId: transferToAccountId } = transaction;
    if (kind === "transfer_out") {
      if (transferToAccountId) {
        toAccountId = transferToAccountId;
        toAccountName = accountNameById.get(toAccountId);
      } else {
        toAccountName = OUT_OF_WALLET_ACCOUNT_NAME;
      }
      fromAccountId = transaction.accountId;
      fromAccountName = accountNameById.get(transaction.accountId);
    } else if (
      kind === "transfer_in" &&
      pair &&
      resolveTransactionKind(pair) === "transfer_out"
    ) {
      fromAccountId = pair.accountId;
      fromAccountName = accountNameById.get(pair.accountId);
      toAccountId = transaction.accountId;
      toAccountName = accountNameById.get(transaction.accountId);
    } else if (kind === "transfer_in") {
      fromAccountName = OUT_OF_WALLET_ACCOUNT_NAME;
      toAccountId = transaction.accountId;
      toAccountName = accountNameById.get(transaction.accountId);
    }

    return {
      accountId: transaction.accountId,
      accountName: accountNameById.get(transaction.accountId) ?? "Unknown",
      amount: transaction.amount,
      category: transaction.category,
      color: transaction.color,
      createdByName: transaction.createdByName ?? "",
      currency: transaction.currency,
      date: new Date(transaction.date).toISOString(),
      fromAccountId,
      fromAccountName,
      id: transaction._id,
      merchant: transaction.merchant,
      parentTransactionId: transaction.parentTransactionId,
      symbol: transaction.symbol,
      tags: tagLinksByTxn[index]
        .map((link) => tagById.get(link.tagId))
        .filter((tag): tag is NonNullable<typeof tag> => tag !== null)
        .map((tag) => ({
          color: tag.color ?? DEFAULT_TAG_COLOR,
          id: tag._id,
          name: tag.name,
        })),
      toAccountId,
      toAccountName,
      /** Amount received by the destination (its own currency), for transfers out. */
      toAmount: receivingLeg ? Math.abs(receivingLeg.amount) : undefined,
      toCurrency: receivingLeg?.currency,
      transactionChargeAmount,
      transactionKind: kind,
    };
  });
}

async function resolveEditableTransaction(
  ctx: Pick<QueryCtx, "db">,
  id: Id<"transactions">
) {
  const transaction = await ctx.db.get("transactions", id);
  if (!transaction) {
    return null;
  }

  const kind = resolveTransactionKind(transaction);
  if (kind === "charge" && transaction.parentTransactionId) {
    return await ctx.db.get("transactions", transaction.parentTransactionId);
  }
  if (kind === "transfer_in" && transaction.pairTransactionId) {
    const outLeg = await ctx.db.get(
      "transactions",
      transaction.pairTransactionId
    );
    if (outLeg) {
      return outLeg;
    }
  }

  return transaction;
}

function transactionTypeFromKind(
  kind: ReturnType<typeof resolveTransactionKind>
) {
  if (kind === "income") {
    return "income" as const;
  }
  if (kind === "transfer_out" || kind === "transfer_in") {
    return "transfer" as const;
  }
  return "expense" as const;
}

async function replaceTransactionTags(
  ctx: MutationCtx,
  transactionId: Id<"transactions">,
  tagIds: Id<"tags">[]
) {
  const existingLinks = await ctx.db
    .query("transactionTags")
    .withIndex("by_transactionId", (q) => q.eq("transactionId", transactionId))
    .collect();
  for (const link of existingLinks) {
    await ctx.db.delete(link._id);
  }

  for (const tagId of new Set(tagIds)) {
    const tag = await ctx.db.get("tags", tagId);
    if (!tag) {
      throw new Error("Tag not found");
    }
    await ctx.db.insert("transactionTags", { tagId, transactionId });
  }
}

async function getOrCreateTransactionChargesTagId(
  ctx: MutationCtx
): Promise<Id<"tags">> {
  const normalizedName = normalizeLookupName(TRANSACTION_CHARGES_TAG_NAME);
  const existing = await ctx.db
    .query("tags")
    .withIndex("by_normalizedName", (q) =>
      q.eq("normalizedName", normalizedName)
    )
    .unique();
  if (existing) {
    return existing._id;
  }

  return await ctx.db.insert("tags", {
    color: TRANSACTION_CHARGES_TAG_COLOR,
    name: TRANSACTION_CHARGES_TAG_NAME,
    normalizedName,
  });
}

async function getOrCreateAccountTransferTagId(
  ctx: MutationCtx
): Promise<Id<"tags">> {
  const normalizedName = normalizeLookupName(ACCOUNT_TRANSFER_TAG_NAME);
  const existing = await ctx.db
    .query("tags")
    .withIndex("by_normalizedName", (q) =>
      q.eq("normalizedName", normalizedName)
    )
    .unique();
  if (existing) {
    return existing._id;
  }

  return await ctx.db.insert("tags", {
    color: ACCOUNT_TRANSFER_TAG_COLOR,
    name: ACCOUNT_TRANSFER_TAG_NAME,
    normalizedName,
  });
}

async function replaceChargeTransactionTags(
  ctx: MutationCtx,
  transactionId: Id<"transactions">
) {
  const tagId = await getOrCreateTransactionChargesTagId(ctx);
  await replaceTransactionTags(ctx, transactionId, [tagId]);
}

async function getChargeForParentTransaction(
  ctx: Pick<QueryCtx, "db">,
  parentTransactionId: Id<"transactions">
) {
  const charges = await ctx.db
    .query("transactions")
    .withIndex("by_parentTransactionId", (q) =>
      q.eq("parentTransactionId", parentTransactionId)
    )
    .collect();
  return (
    charges.find(
      (transaction) => resolveTransactionKind(transaction) === "charge"
    ) ?? null
  );
}

/**
 * Returns everything the dashboard needs in a single round trip. The shape
 * mirrors the `FinanceSnapshot` type the UI consumes, so the client can swap
 * the local mock for `useQuery(api.finance.getSnapshot)` without further edits.
 */
export const getSnapshot = query({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const monthStart = new Date(
      new Date(now).getFullYear(),
      new Date(now).getMonth(),
      1
    ).getTime();

    const [accounts, transactions, budgets, plannedPaymentsDueCount] =
      await Promise.all([
        ctx.db.query("accounts").collect(),
        ctx.db
          .query("transactions")
          .withIndex("by_date")
          .order("desc")
          .take(25),
        loadBudgetsWithSpend(ctx),
        countDuePlannedPayments(ctx),
      ]);

    const currencies = [...new Set(accounts.map((a) => a.currency))];
    const monthlyTotals = await Promise.all(
      currencies.map(async (currency) => {
        const txs = await loadCurrencyWindow(ctx, currency, monthStart, now);
        const sumAbs = (rows: Doc<"transactions">[]) =>
          rows.reduce((total, row) => total + Math.abs(row.amount), 0);
        return {
          currency,
          totalIn: sumAbs(txs.filter(isIncomeTransaction)),
          totalOut: sumAbs(txs.filter(isSpendTransaction)),
        };
      })
    );

    const accountNameById = new Map(
      accounts.map((account) => [account._id, account.name])
    );
    const visibleTransactions = transactions.slice(0, 10);

    return {
      accounts: accounts
        .sort((a, b) => a.order - b.order)
        .map((a) => ({
          balance: a.balance,
          color: a.color,
          currency: a.currency,
          id: a._id,
          institution: a.institution,
          name: a.name,
          symbol: a.symbol,
          type: a.type,
        })),
      budgets,
      monthlyTotals,
      plannedPaymentsDueCount,
      transactions: await enrichTransactions(
        ctx,
        visibleTransactions,
        accountNameById
      ),
    };
  },
});

/** All transactions that contribute to a budget within an explicit period. */
export const listBudgetTransactions = query({
  args: {
    end: v.number(),
    id: v.id("budgets"),
    start: v.number(),
  },
  handler: async (ctx, args) => {
    if (
      !Number.isFinite(args.start) ||
      !Number.isFinite(args.end) ||
      args.start >= args.end
    ) {
      throw new Error("Invalid budget period");
    }

    const budget = await ctx.db.get(args.id);
    if (!budget) {
      return [];
    }

    const category =
      budget.type === "transfer" ? TRANSFER_CATEGORY.name : budget.category;
    if (!category) {
      return [];
    }

    const transactions: Doc<"transactions">[] = [];
    const matchingTransactions = ctx.db
      .query("transactions")
      .withIndex("by_currency_and_category_and_date", (q) =>
        q
          .eq("currency", budget.currency)
          .eq("category", category)
          .gte("date", args.start)
          .lt("date", args.end)
      )
      .order("desc");

    for await (const transaction of matchingTransactions) {
      if (matchesBudgetTransaction(budget, transaction)) {
        transactions.push(transaction);
      }
    }

    const accountIds = new Set(
      transactions.map((transaction) => transaction.accountId)
    );
    const accounts = await Promise.all(
      [...accountIds].map((accountId) => ctx.db.get(accountId))
    );
    const accountNameById = new Map(
      accounts
        .filter((account): account is Doc<"accounts"> => account !== null)
        .map((account) => [account._id, account.name])
    );

    return await enrichTransactions(ctx, transactions, accountNameById);
  },
});

type StatsPeriod = "weekly" | "monthly" | "yearly";

interface SpendingGroup {
  key: string;
  label: string;
  color: string;
  symbol: string;
  amount: number;
  count: number;
}

interface TrendBucket {
  label: string;
  amount: number;
}

interface BudgetPerformance {
  id: string;
  name: string;
  color: string;
  symbol: string;
  limit: number;
  spent: number;
  currency: string;
}

const UNTAGGED_KEY = "__untagged__";
const UNTAGGED_COLOR = "#8E8E93";
const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MONTH_LABELS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/** Currency used by the most accounts, used as the default for stats. */
function mostCommonCurrency(accounts: Doc<"accounts">[]): string | null {
  if (accounts.length === 0) {
    return null;
  }
  const counts = new Map<string, number>();
  for (const account of accounts) {
    counts.set(account.currency, (counts.get(account.currency) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [currency, count] of counts) {
    if (count > bestCount) {
      best = currency;
      bestCount = count;
    }
  }
  return best;
}

/**
 * True for real outflows: excludes transfers between the user's own accounts
 * and balance adjustments. A `transfer_out` with no `pairTransactionId` has no
 * matching inflow leg (e.g. a transfer to "Out of wallet"), so it's money
 * actually leaving the tracked accounts and counts as spend.
 */
function isSpendTransaction(transaction: Doc<"transactions">): boolean {
  if (transaction.amount >= 0) {
    return false;
  }
  const kind = resolveTransactionKind(transaction);
  if (kind === "transfer_in") {
    return false;
  }
  if (kind === "transfer_out" && transaction.pairTransactionId) {
    return false;
  }
  return transaction.category !== BALANCE_ADJUSTMENT_CATEGORY.name;
}

/**
 * True for real inflows: excludes transfers between the user's own accounts
 * and balance adjustments. A `transfer_in` with no `pairTransactionId` has no
 * matching outflow leg (e.g. a transfer from "Out of wallet"), so it's new
 * money entering the tracked accounts and counts as income.
 */
function isIncomeTransaction(transaction: Doc<"transactions">): boolean {
  if (transaction.amount <= 0) {
    return false;
  }
  const kind = resolveTransactionKind(transaction);
  if (kind === "transfer_out") {
    return false;
  }
  if (kind === "transfer_in" && transaction.pairTransactionId) {
    return false;
  }
  return transaction.category !== BALANCE_ADJUSTMENT_CATEGORY.name;
}

/** Period transactions in a currency, fetched via the date-range index. */
async function loadCurrencyWindow(
  ctx: QueryCtx,
  currency: string,
  start: number,
  end: number
): Promise<Doc<"transactions">[]> {
  return await ctx.db
    .query("transactions")
    .withIndex("by_currency_and_date", (q) =>
      q.eq("currency", currency).gte("date", start).lt("date", end)
    )
    .collect();
}

/** Sums spend amounts by category snapshot. */
function groupByCategory(spend: Doc<"transactions">[]): SpendingGroup[] {
  const map = new Map<string, SpendingGroup>();
  for (const transaction of spend) {
    const amount = Math.abs(transaction.amount);
    const existing = map.get(transaction.category);
    if (existing) {
      existing.amount += amount;
      existing.count += 1;
    } else {
      map.set(transaction.category, {
        amount,
        color: transaction.color,
        count: 1,
        key: transaction.category,
        label: transaction.category,
        symbol: transaction.symbol,
      });
    }
  }
  return [...map.values()].sort((a, b) => b.amount - a.amount);
}

/**
 * Sums spend amounts by tag. A transaction's amount is split evenly across its
 * tags so totals stay comparable; untagged spend lands in an "Untagged" group.
 */
async function groupByTag(
  ctx: QueryCtx,
  spend: Doc<"transactions">[]
): Promise<SpendingGroup[]> {
  const linksByTxn = await Promise.all(
    spend.map((transaction) =>
      ctx.db
        .query("transactionTags")
        .withIndex("by_transactionId", (q) =>
          q.eq("transactionId", transaction._id)
        )
        .collect()
    )
  );

  const uniqueTagIds = new Set<Id<"tags">>();
  for (const links of linksByTxn) {
    for (const link of links) {
      uniqueTagIds.add(link.tagId);
    }
  }
  const tagDocs = await Promise.all(
    [...uniqueTagIds].map((tagId) => ctx.db.get("tags", tagId))
  );
  const tagById = new Map(
    tagDocs
      .filter((tag): tag is Doc<"tags"> => tag !== null)
      .map((tag) => [tag._id, tag])
  );

  const map = new Map<string, SpendingGroup>();
  const add = (group: Omit<SpendingGroup, "count">) => {
    const existing = map.get(group.key);
    if (existing) {
      existing.amount += group.amount;
      existing.count += 1;
    } else {
      map.set(group.key, { ...group, count: 1 });
    }
  };

  for (const [index, transaction] of spend.entries()) {
    const amount = Math.abs(transaction.amount);
    const links = linksByTxn[index];
    if (links.length === 0) {
      add({
        amount,
        color: UNTAGGED_COLOR,
        key: UNTAGGED_KEY,
        label: "Untagged",
        symbol: "tag.slash.fill",
      });
      continue;
    }
    const share = amount / links.length;
    for (const link of links) {
      const tag = tagById.get(link.tagId);
      add({
        amount: share,
        color: tag?.color ?? UNTAGGED_COLOR,
        key: link.tagId,
        label: tag?.name ?? "Tag",
        symbol: "tag.fill",
      });
    }
  }

  return [...map.values()]
    .map((group) => ({ ...group, amount: Math.round(group.amount) }))
    .sort((a, b) => b.amount - a.amount);
}

/** Spend-over-time buckets: daily for week/month, monthly for year. */
function buildTrend(
  period: StatsPeriod,
  start: number,
  end: number,
  spend: Doc<"transactions">[]
): TrendBucket[] {
  if (period === "yearly") {
    const startMonth = new Date(start).getUTCMonth();
    const startYear = new Date(start).getUTCFullYear();
    const buckets: TrendBucket[] = Array.from({ length: 12 }, (_, index) => ({
      amount: 0,
      label: MONTH_LABELS[(startMonth + index) % 12],
    }));
    for (const transaction of spend) {
      const date = new Date(transaction.date);
      const index =
        (date.getUTCFullYear() - startYear) * 12 +
        (date.getUTCMonth() - startMonth);
      if (index >= 0 && index < 12) {
        buckets[index].amount += Math.abs(transaction.amount);
      }
    }
    return buckets;
  }

  const dayCount = Math.max(1, Math.round((end - start) / DAY_MS));
  const buckets: TrendBucket[] = Array.from(
    { length: dayCount },
    (_, index) => ({
      amount: 0,
      label:
        period === "weekly" ? (WEEKDAY_LABELS[index] ?? "") : String(index + 1),
    })
  );
  for (const transaction of spend) {
    const index = Math.floor((transaction.date - start) / DAY_MS);
    if (index >= 0 && index < dayCount) {
      buckets[index].amount += Math.abs(transaction.amount);
    }
  }
  return buckets;
}

/** Per-budget net usage within the window, for budgets matching the currency. */
async function loadBudgetPerformance(
  ctx: QueryCtx,
  currency: string,
  transactions: Doc<"transactions">[]
): Promise<BudgetPerformance[]> {
  const budgets = await ctx.db.query("budgets").collect();
  return budgets
    .filter(
      (budget) =>
        budget.currency === currency &&
        (Boolean(budget.category) || budget.type === "transfer") &&
        budget.status !== "paused" &&
        budget.status !== "ended"
    )
    .sort((a, b) => a.order - b.order)
    .map((budget) => ({
      color: budget.color,
      currency: budget.currency,
      id: budget._id,
      limit: budget.limit,
      name: budget.name,
      spent: sumBudgetSpent(
        transactions.filter((transaction) =>
          matchesBudgetTransaction(budget, transaction)
        )
      ),
      symbol: budget.symbol,
    }));
}

/**
 * Period-based spending insights for a single currency: category and tag
 * breakdowns, income/cashflow totals, a spend-over-time trend, and budget
 * performance. Transfers count only toward transfer budgets. In spending totals,
 * transfers and balance adjustments are excluded; charges count
 * as spend. `previous*` totals cover the immediately preceding window.
 */
export const getSpendingStats = query({
  args: {
    start: v.number(),
    end: v.number(),
    periodType: v.union(
      v.literal("weekly"),
      v.literal("monthly"),
      v.literal("yearly")
    ),
    currency: v.optional(v.string()),
    prevStart: v.optional(v.number()),
    prevEnd: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const accounts = await ctx.db.query("accounts").collect();
    const targetCurrency =
      args.currency ?? mostCommonCurrency(accounts) ?? DEFAULT_CURRENCY;
    const prevStart = args.prevStart ?? args.start - (args.end - args.start);
    const prevEnd = args.prevEnd ?? args.start;

    const [current, previous] = await Promise.all([
      loadCurrencyWindow(ctx, targetCurrency, args.start, args.end),
      loadCurrencyWindow(ctx, targetCurrency, prevStart, prevEnd),
    ]);

    const spend = current.filter(isSpendTransaction);
    const income = current.filter(isIncomeTransaction);
    const sumAbs = (rows: Doc<"transactions">[]) =>
      rows.reduce((total, row) => total + Math.abs(row.amount), 0);

    const totalSpent = sumAbs(spend);
    const totalIncome = sumAbs(income);
    const previousTotalSpent = sumAbs(previous.filter(isSpendTransaction));
    const previousTotalIncome = sumAbs(previous.filter(isIncomeTransaction));

    const [tags, budgets] = await Promise.all([
      groupByTag(ctx, spend),
      loadBudgetPerformance(ctx, targetCurrency, current),
    ]);

    return {
      budgets,
      categories: groupByCategory(spend),
      currency: targetCurrency,
      previousTotalIncome,
      previousTotalSpent,
      tags,
      totalIncome,
      totalSpent,
      transactionCount: spend.length,
      trend: buildTrend(args.periodType, args.start, args.end, spend),
    };
  },
});

export const listAccountTransactions = query({
  args: {
    accountId: v.id("accounts"),
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, args) => {
    const result = await ctx.db
      .query("transactions")
      .withIndex("by_accountId_and_date", (q) =>
        q.eq("accountId", args.accountId)
      )
      .order("desc")
      .paginate(args.paginationOpts);

    const account = await ctx.db.get("accounts", args.accountId);
    const accountNameById = new Map([
      [args.accountId, account?.name ?? "Unknown"],
    ] as const);

    return {
      ...result,
      page: await enrichTransactions(ctx, result.page, accountNameById),
    };
  },
});

export const listTransactions = query({
  args: {},
  handler: async (ctx) => {
    const [accounts, transactions] = await Promise.all([
      ctx.db.query("accounts").collect(),
      ctx.db.query("transactions").withIndex("by_date").order("desc").take(500),
    ]);
    const accountNameById = new Map(
      accounts.map((account) => [account._id, account.name])
    );
    return await enrichTransactions(ctx, transactions, accountNameById);
  },
});

export const getTransaction = query({
  args: {
    id: v.id("transactions"),
  },
  handler: async (ctx, args) => {
    const transaction = await resolveEditableTransaction(ctx, args.id);
    if (!transaction) {
      return null;
    }

    const accounts = await ctx.db.query("accounts").collect();
    const accountNameById = new Map(
      accounts.map((account) => [account._id, account.name])
    );
    const [item] = await enrichTransactions(
      ctx,
      [transaction],
      accountNameById
    );
    const kind = resolveTransactionKind(transaction);

    return {
      ...item,
      type: transactionTypeFromKind(kind),
    };
  },
});

export const listTransactionAttachments = query({
  args: {
    id: v.id("transactions"),
  },
  handler: async (ctx, args) => {
    const transaction = await resolveEditableTransaction(ctx, args.id);
    if (!transaction) {
      return [];
    }

    const attachments = await ctx.db
      .query("transactionAttachments")
      .withIndex("by_transactionId", (q) =>
        q.eq("transactionId", transaction._id)
      )
      .take(50);

    return await Promise.all(
      attachments.map(async (attachment) => ({
        id: attachment._id,
        mimeType: attachment.mimeType,
        name: attachment.name,
        size: attachment.size,
        storageId: attachment.storageId,
        url: await ctx.storage.getUrl(attachment.storageId),
      }))
    );
  },
});

const accountArgs = {
  balance: v.number(),
  color: v.string(),
  currency: v.string(),
  name: v.string(),
  symbol: v.string(),
  type: accountType,
};

export const createAccount = mutation({
  args: accountArgs,
  handler: async (ctx, args) => {
    const accounts = await ctx.db.query("accounts").collect();
    const nextOrder =
      accounts.length === 0
        ? 0
        : Math.max(...accounts.map((account) => account.order)) + 1;

    return await ctx.db.insert("accounts", {
      ...args,
      institution: args.type === "cash" ? "Cash" : "",
      order: nextOrder,
    });
  },
});

export const updateAccount = mutation({
  args: {
    id: v.id("accounts"),
    ...accountArgs,
    balanceUpdateMode: v.optional(
      v.union(v.literal("record"), v.literal("initial"))
    ),
    createdByName: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const {
      balanceUpdateMode,
      createdByName: createdByNameArg,
      id,
      ...patch
    } = args;
    const existing = await ctx.db.get(id);
    if (!existing) {
      throw new Error("Account not found");
    }
    const balanceDelta = patch.balance - existing.balance;

    await ctx.db.patch(id, {
      ...patch,
      institution: patch.type === "cash" ? "Cash" : "",
    });

    if ((balanceUpdateMode ?? "initial") === "record" && balanceDelta !== 0) {
      const createdByName = normalizeFirstName(createdByNameArg ?? "");
      await ctx.db.insert("transactions", {
        accountId: id,
        amount: balanceDelta,
        category: BALANCE_ADJUSTMENT_CATEGORY.name,
        color: BALANCE_ADJUSTMENT_CATEGORY.color,
        createdByName,
        currency: patch.currency,
        date: Date.now(),
        merchant: BALANCE_ADJUSTMENT_CATEGORY.name,
        symbol: BALANCE_ADJUSTMENT_CATEGORY.symbol,
        transactionKind: balanceDelta > 0 ? "income" : "expense",
      });
    }

    return id;
  },
});

export const deleteAccount = mutation({
  args: {
    id: v.id("accounts"),
  },
  handler: async (ctx, args) => {
    await ctx.db.delete(args.id);
    return args.id;
  },
});

export const reorderAccounts = mutation({
  args: {
    ids: v.array(v.id("accounts")),
  },
  handler: async (ctx, args) => {
    const accounts = await ctx.db.query("accounts").collect();
    const existingIds = new Set(accounts.map((account) => account._id));
    const ordered: Id<"accounts">[] = [];
    const seen = new Set<Id<"accounts">>();

    for (const id of args.ids) {
      if (existingIds.has(id) && !seen.has(id)) {
        ordered.push(id);
        seen.add(id);
      }
    }

    const remaining = accounts
      .filter((account) => !seen.has(account._id))
      .sort((a, b) => a.order - b.order);
    for (const account of remaining) {
      ordered.push(account._id);
    }

    await Promise.all(
      ordered.map((id, index) => ctx.db.patch(id, { order: index }))
    );

    return ordered.length;
  },
});
export const listCategories = query({
  args: {},
  handler: async (ctx) => {
    const archived = await ctx.db.query("archivedCategories").collect();
    const archivedNames = new Set(
      archived.map((category) => category.normalizedName)
    );
    const categories = await ctx.db.query("categories").take(500);
    return categories
      .filter(
        (category) =>
          category.archived !== true &&
          !archivedNames.has(category.normalizedName)
      )
      .map((category) => ({
        color: category.color,
        id: category._id,
        name: category.name,
        symbol: category.symbol,
      }));
  },
});

export const listArchivedCategoryNames = query({
  args: {},
  handler: async (ctx) => {
    const categories = await ctx.db.query("archivedCategories").take(500);
    return categories.map((category) => category.name);
  },
});

export const createCategory = mutation({
  args: {
    color: v.string(),
    name: v.string(),
    symbol: v.string(),
  },
  handler: async (ctx, args) => {
    const name = args.name.trim();
    const normalizedName = normalizeLookupName(name);
    if (!name || name.length > 80) {
      throw new Error("Category name must contain between 1 and 80 characters");
    }
    const archived = await ctx.db
      .query("archivedCategories")
      .withIndex("by_normalizedName", (q) =>
        q.eq("normalizedName", normalizedName)
      )
      .unique();
    if (archived) {
      await ctx.db.delete(archived._id);
    }

    const existing = await ctx.db
      .query("categories")
      .withIndex("by_normalizedName", (q) =>
        q.eq("normalizedName", normalizedName)
      )
      .unique();
    if (existing) {
      if (existing.archived === true) {
        await ctx.db.patch(existing._id, {
          archived: false,
          color: args.color,
          symbol: args.symbol,
        });
        return {
          color: args.color,
          id: existing._id,
          name: existing.name,
          symbol: args.symbol,
        };
      }
      return {
        color: existing.color,
        id: existing._id,
        name: existing.name,
        symbol: existing.symbol,
      };
    }

    const id = await ctx.db.insert("categories", {
      color: args.color,
      name,
      normalizedName,
      symbol: args.symbol,
    });
    return { color: args.color, id, name, symbol: args.symbol };
  },
});

export const deleteCategory = mutation({
  args: { id: v.id("categories") },
  handler: async (ctx, args) => {
    const category = await ctx.db.get(args.id);
    if (!category) {
      throw new Error("Category not found");
    }
    await ctx.db.patch(args.id, { archived: true });
    await removeCategoryFromAutomaticRules(ctx, category.name);
    return args.id;
  },
});

export const deleteCategoryByName = mutation({
  args: { name: v.string() },
  handler: async (ctx, args) => {
    const name = args.name.trim();
    const normalizedName = normalizeLookupName(name);
    if (!name) {
      throw new Error("Category name is required");
    }

    const existingArchive = await ctx.db
      .query("archivedCategories")
      .withIndex("by_normalizedName", (q) =>
        q.eq("normalizedName", normalizedName)
      )
      .unique();
    if (!existingArchive) {
      await ctx.db.insert("archivedCategories", { name, normalizedName });
    }

    const matchingCategories = await ctx.db
      .query("categories")
      .withIndex("by_normalizedName", (q) =>
        q.eq("normalizedName", normalizedName)
      )
      .collect();
    for (const category of matchingCategories) {
      await ctx.db.patch(category._id, { archived: true });
    }

    await removeCategoryFromAutomaticRules(ctx, name);

    return name;
  },
});

export const listTags = query({
  args: {},
  handler: async (ctx) => {
    const tags = await ctx.db.query("tags").take(500);
    return tags
      .filter((tag) => tag.archived !== true)
      .map((tag) => ({
        color: tag.color ?? "#8E8E93",
        id: tag._id,
        name: tag.name,
      }));
  },
});

export const createTag = mutation({
  args: { color: v.string(), name: v.string() },
  handler: async (ctx, args) => {
    const name = args.name.trim();
    const normalizedName = normalizeLookupName(name);
    if (!name || name.length > 50) {
      throw new Error("Tag name must contain between 1 and 50 characters");
    }

    const existing = await ctx.db
      .query("tags")
      .withIndex("by_normalizedName", (q) =>
        q.eq("normalizedName", normalizedName)
      )
      .unique();
    if (existing) {
      if (existing.archived === true) {
        await ctx.db.patch(existing._id, {
          archived: false,
          color: args.color,
        });
        return {
          color: args.color,
          id: existing._id,
          name: existing.name,
        };
      }
      return {
        color: existing.color ?? args.color,
        id: existing._id,
        name: existing.name,
      };
    }

    const id = await ctx.db.insert("tags", {
      color: args.color,
      name,
      normalizedName,
    });
    return { color: args.color, id, name };
  },
});

export const deleteTag = mutation({
  args: { id: v.id("tags") },
  handler: async (ctx, args) => {
    const tag = await ctx.db.get(args.id);
    if (!tag) {
      throw new Error("Tag not found");
    }

    const budgets = await ctx.db.query("budgets").collect();
    for (const budget of budgets) {
      const currentTagIds =
        budget.tagIds ?? (budget.tagId ? [budget.tagId] : []);
      if (!currentTagIds.includes(args.id)) {
        continue;
      }
      const tagIds = currentTagIds.filter((tagId) => tagId !== args.id);
      await ctx.db.patch(budget._id, {
        tagId: tagIds[0],
        tagIds,
      });
    }

    const templates = await ctx.db.query("transactionTemplates").collect();
    for (const template of templates) {
      if (!template.tagIds.includes(args.id)) {
        continue;
      }
      await ctx.db.patch(template._id, {
        tagIds: template.tagIds.filter((tagId) => tagId !== args.id),
      });
    }

    const plannedPayments = await ctx.db.query("plannedPayments").collect();
    for (const payment of plannedPayments) {
      if (!payment.tagIds.includes(args.id)) {
        continue;
      }
      await ctx.db.patch(payment._id, {
        tagIds: payment.tagIds.filter((tagId) => tagId !== args.id),
      });
    }

    await removeTagFromAutomaticRules(ctx, args.id);
    await ctx.db.patch(args.id, { archived: true });
    return args.id;
  },
});

export const createBudget = mutation({
  returns: v.id("budgets"),
  args: {
    type: v.optional(budgetType),
    toAccountId: v.optional(v.id("accounts")),
    category: v.string(),
    color: v.string(),
    currency: v.string(),
    limit: v.number(),
    name: v.string(),
    notifyAtThreshold: v.boolean(),
    notifyOnOverspend: v.boolean(),
    period: budgetPeriod,
    periodInterval: v.number(),
    symbol: v.string(),
    tagId: v.optional(v.id("tags")),
    tagIds: v.optional(v.array(v.id("tags"))),
  },
  handler: async (ctx, args) => {
    const type = args.type ?? "expense";
    if (
      type === "transfer" &&
      args.toAccountId &&
      !(await ctx.db.get("accounts", args.toAccountId))
    ) {
      throw new Error("Destination account not found");
    }
    const name = args.name.trim();
    if (!name || name.length > 80) {
      throw new Error("Budget name must contain between 1 and 80 characters");
    }
    if (!Number.isFinite(args.limit) || args.limit <= 0) {
      throw new Error("Budget amount must be positive");
    }
    const periodInterval = validateBudgetPeriodInterval(
      args.period,
      args.periodInterval
    );
    const tagIds = args.tagIds ?? (args.tagId ? [args.tagId] : []);
    for (const tagId of new Set(tagIds)) {
      const tag = await ctx.db.get(tagId);
      if (!tag) {
        throw new Error("Tag not found");
      }
    }

    const budgets = await ctx.db.query("budgets").collect();
    const nextOrder =
      budgets.length === 0
        ? 0
        : Math.max(...budgets.map((budget) => budget.order)) + 1;

    return await ctx.db.insert("budgets", {
      type,
      toAccountId: type === "transfer" ? args.toAccountId : undefined,
      category: type === "transfer" ? TRANSFER_CATEGORY.name : args.category,
      color: type === "transfer" ? TRANSFER_CATEGORY.color : args.color,
      currency: args.currency,
      limit: args.limit,
      name,
      notifyAtThreshold: args.notifyAtThreshold,
      notifyOnOverspend: args.notifyOnOverspend,
      order: nextOrder,
      period: args.period,
      periodInterval,
      status: "active",
      symbol: type === "transfer" ? TRANSFER_CATEGORY.symbol : args.symbol,
      tagId: tagIds[0],
      tagIds: [...new Set(tagIds)],
    });
  },
});

export const updateBudget = mutation({
  returns: v.id("budgets"),
  args: {
    type: v.optional(budgetType),
    toAccountId: v.optional(v.id("accounts")),
    category: v.string(),
    color: v.string(),
    currency: v.string(),
    id: v.id("budgets"),
    limit: v.number(),
    name: v.string(),
    notifyAtThreshold: v.boolean(),
    notifyOnOverspend: v.boolean(),
    period: budgetPeriod,
    periodInterval: v.number(),
    symbol: v.string(),
    tagId: v.optional(v.id("tags")),
    tagIds: v.optional(v.array(v.id("tags"))),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db.get(args.id);
    if (!existing) {
      throw new Error("Budget not found");
    }

    const type = args.type ?? existing.type ?? "expense";
    if (
      type === "transfer" &&
      args.toAccountId &&
      !(await ctx.db.get("accounts", args.toAccountId))
    ) {
      throw new Error("Destination account not found");
    }
    const name = args.name.trim();
    if (!name || name.length > 80) {
      throw new Error("Budget name must contain between 1 and 80 characters");
    }
    if (!Number.isFinite(args.limit) || args.limit <= 0) {
      throw new Error("Budget amount must be positive");
    }
    const periodInterval = validateBudgetPeriodInterval(
      args.period,
      args.periodInterval
    );
    const tagIds = args.tagIds ?? (args.tagId ? [args.tagId] : []);
    for (const tagId of new Set(tagIds)) {
      const tag = await ctx.db.get(tagId);
      if (!tag) {
        throw new Error("Tag not found");
      }
    }

    await ctx.db.patch(args.id, {
      type,
      toAccountId: type === "transfer" ? args.toAccountId : undefined,
      category: type === "transfer" ? TRANSFER_CATEGORY.name : args.category,
      color: type === "transfer" ? TRANSFER_CATEGORY.color : args.color,
      currency: args.currency,
      limit: args.limit,
      name,
      notifyAtThreshold: args.notifyAtThreshold,
      notifyOnOverspend: args.notifyOnOverspend,
      period: args.period,
      periodInterval,
      symbol: type === "transfer" ? TRANSFER_CATEGORY.symbol : args.symbol,
      tagId: tagIds[0],
      tagIds: [...new Set(tagIds)],
    });

    return args.id;
  },
});

export const deleteBudget = mutation({
  args: {
    id: v.id("budgets"),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db.get(args.id);
    if (!existing) {
      throw new Error("Budget not found");
    }

    await ctx.db.delete(args.id);
    return args.id;
  },
});

export const pauseBudget = mutation({
  args: {
    id: v.id("budgets"),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db.get(args.id);
    if (!existing) {
      throw new Error("Budget not found");
    }

    await ctx.db.patch(args.id, { status: "paused" });
    return args.id;
  },
});

export const resumeBudget = mutation({
  args: {
    id: v.id("budgets"),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db.get(args.id);
    if (!existing) {
      throw new Error("Budget not found");
    }

    await ctx.db.patch(args.id, { status: "active" });
    return args.id;
  },
});

export const endBudget = mutation({
  args: {
    id: v.id("budgets"),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db.get(args.id);
    if (!existing) {
      throw new Error("Budget not found");
    }

    await ctx.db.patch(args.id, { status: "ended" });
    return args.id;
  },
});

export const generateAttachmentUploadUrl = mutation({
  args: {},
  handler: async (ctx) => await ctx.storage.generateUploadUrl(),
});

const createTransactionArgs = {
  accountId: v.id("accounts"),
  amount: v.number(),
  attachments: v.array(
    v.object({
      mimeType: v.optional(v.string()),
      name: v.string(),
      size: v.optional(v.number()),
      storageId: v.id("_storage"),
    })
  ),
  category: v.optional(v.string()),
  color: v.optional(v.string()),
  createdByName: v.optional(v.string()),
  date: v.number(),
  externalTransferSide: v.optional(v.union(v.literal("from"), v.literal("to"))),
  merchant: v.string(),
  symbol: v.optional(v.string()),
  tagIds: v.array(v.id("tags")),
  toAccountId: v.optional(v.id("accounts")),
  /** Amount received (destination currency, minor units) for cross-currency transfers. */
  toAmount: v.optional(v.number()),
  transactionCharge: v.optional(v.number()),
  type: v.union(
    v.literal("expense"),
    v.literal("income"),
    v.literal("transfer")
  ),
};

type CreateTransactionArgs = ObjectType<typeof createTransactionArgs>;

const insertTransaction = async (
  ctx: MutationCtx,
  args: CreateTransactionArgs
): Promise<{
  mainTransactionId: Id<"transactions">;
  transactionChargeId: Id<"transactions"> | null;
}> => {
  if (!Number.isFinite(args.amount) || args.amount <= 0) {
    throw new Error("Transaction amounts must be positive");
  }
  if (
    args.transactionCharge !== undefined &&
    (!Number.isFinite(args.transactionCharge) || args.transactionCharge <= 0)
  ) {
    throw new Error("Transaction charge must be positive");
  }

  const createdByName = normalizeFirstName(args.createdByName ?? "");

  if (args.type === "transfer") {
    if (args.externalTransferSide === "from") {
      const account = await ctx.db.get("accounts", args.accountId);
      if (!account) {
        throw new Error("Account not found");
      }

      const merchant =
        args.merchant.trim() || `Transfer from ${OUT_OF_WALLET_ACCOUNT_NAME}`;
      const transactionCharge = args.transactionCharge ?? 0;
      const transferInId = await ctx.db.insert("transactions", {
        accountId: args.accountId,
        amount: args.amount,
        category: TRANSFER_CATEGORY.name,
        color: TRANSFER_CATEGORY.color,
        createdByName,
        currency: account.currency,
        date: args.date,
        merchant,
        symbol: TRANSFER_CATEGORY.symbol,
        transactionKind: "transfer_in",
      });

      const accountTransferTagId = await getOrCreateAccountTransferTagId(ctx);
      await replaceTransactionTags(ctx, transferInId, [
        ...args.tagIds,
        accountTransferTagId,
      ]);
      for (const attachment of args.attachments) {
        await ctx.db.insert("transactionAttachments", {
          ...attachment,
          transactionId: transferInId,
        });
      }

      let transactionChargeId = null;
      if (transactionCharge > 0) {
        transactionChargeId = await ctx.db.insert("transactions", {
          accountId: args.accountId,
          amount: -transactionCharge,
          category: "Transaction charges",
          color: TRANSACTION_CHARGES_TAG_COLOR,
          createdByName,
          currency: account.currency,
          date: args.date,
          merchant: `${merchant} TC`,
          parentTransactionId: transferInId,
          symbol: "creditcard.fill",
          transactionKind: "charge",
        });
        await replaceChargeTransactionTags(ctx, transactionChargeId);
      }

      await ctx.db.patch(args.accountId, {
        balance: account.balance + args.amount - transactionCharge,
      });

      return { mainTransactionId: transferInId, transactionChargeId };
    }

    if (args.externalTransferSide === "to") {
      const account = await ctx.db.get("accounts", args.accountId);
      if (!account) {
        throw new Error("Account not found");
      }

      const merchant =
        args.merchant.trim() || `Transfer to ${OUT_OF_WALLET_ACCOUNT_NAME}`;
      const transactionCharge = args.transactionCharge ?? 0;
      const transferOutId = await ctx.db.insert("transactions", {
        accountId: args.accountId,
        amount: -args.amount,
        category: TRANSFER_CATEGORY.name,
        color: TRANSFER_CATEGORY.color,
        createdByName,
        currency: account.currency,
        date: args.date,
        merchant,
        symbol: TRANSFER_CATEGORY.symbol,
        transactionKind: "transfer_out",
      });

      const accountTransferTagId = await getOrCreateAccountTransferTagId(ctx);
      await replaceTransactionTags(ctx, transferOutId, [
        ...args.tagIds,
        accountTransferTagId,
      ]);
      for (const attachment of args.attachments) {
        await ctx.db.insert("transactionAttachments", {
          ...attachment,
          transactionId: transferOutId,
        });
      }

      let transactionChargeId = null;
      if (transactionCharge > 0) {
        transactionChargeId = await ctx.db.insert("transactions", {
          accountId: args.accountId,
          amount: -transactionCharge,
          category: "Transaction charges",
          color: TRANSACTION_CHARGES_TAG_COLOR,
          createdByName,
          currency: account.currency,
          date: args.date,
          merchant: `${merchant} TC`,
          parentTransactionId: transferOutId,
          symbol: "creditcard.fill",
          transactionKind: "charge",
        });
        await replaceChargeTransactionTags(ctx, transactionChargeId);
      }

      await ctx.db.patch(args.accountId, {
        balance: account.balance - args.amount - transactionCharge,
      });

      return { mainTransactionId: transferOutId, transactionChargeId };
    }

    if (!args.toAccountId) {
      throw new Error("Transfer requires a destination account");
    }
    if (args.accountId === args.toAccountId) {
      throw new Error("Transfer accounts must be different");
    }

    const fromAccount = await ctx.db.get("accounts", args.accountId);
    const toAccount = await ctx.db.get("accounts", args.toAccountId);
    if (!fromAccount || !toAccount) {
      throw new Error("Account not found");
    }
    const receivedAmount = resolveReceivedAmount(
      fromAccount,
      toAccount,
      args.amount,
      args.toAmount
    );

    const merchant = args.merchant.trim() || `Transfer to ${toAccount.name}`;
    const transactionCharge = args.transactionCharge ?? 0;
    const transferOutId = await ctx.db.insert("transactions", {
      accountId: args.accountId,
      amount: -args.amount,
      category: TRANSFER_CATEGORY.name,
      color: TRANSFER_CATEGORY.color,
      createdByName,
      currency: fromAccount.currency,
      date: args.date,
      merchant,
      symbol: TRANSFER_CATEGORY.symbol,
      toAccountId: args.toAccountId,
      transactionKind: "transfer_out",
    });
    const transferInId = await ctx.db.insert("transactions", {
      accountId: args.toAccountId,
      amount: receivedAmount,
      category: TRANSFER_CATEGORY.name,
      color: TRANSFER_CATEGORY.color,
      createdByName,
      currency: toAccount.currency,
      date: args.date,
      merchant: `Transfer from ${fromAccount.name}`,
      symbol: TRANSFER_CATEGORY.symbol,
      transactionKind: "transfer_in",
    });

    await ctx.db.patch(transferOutId, { pairTransactionId: transferInId });
    await ctx.db.patch(transferInId, { pairTransactionId: transferOutId });

    const accountTransferTagId = await getOrCreateAccountTransferTagId(ctx);
    await replaceTransactionTags(ctx, transferOutId, [
      ...args.tagIds,
      accountTransferTagId,
    ]);
    await replaceTransactionTags(ctx, transferInId, [accountTransferTagId]);
    for (const attachment of args.attachments) {
      await ctx.db.insert("transactionAttachments", {
        ...attachment,
        transactionId: transferOutId,
      });
    }

    let transactionChargeId = null;
    if (transactionCharge > 0) {
      transactionChargeId = await ctx.db.insert("transactions", {
        accountId: args.accountId,
        amount: -transactionCharge,
        category: "Transaction charges",
        color: TRANSACTION_CHARGES_TAG_COLOR,
        createdByName,
        currency: fromAccount.currency,
        date: args.date,
        merchant: `${merchant} TC`,
        parentTransactionId: transferOutId,
        symbol: "creditcard.fill",
        transactionKind: "charge",
      });
      await replaceChargeTransactionTags(ctx, transactionChargeId);
    }

    await ctx.db.patch(args.accountId, {
      balance: fromAccount.balance - args.amount - transactionCharge,
    });
    await ctx.db.patch(args.toAccountId, {
      balance: toAccount.balance + receivedAmount,
    });

    return { mainTransactionId: transferOutId, transactionChargeId };
  }

  const account = await ctx.db.get("accounts", args.accountId);
  if (!account) {
    throw new Error("Account not found");
  }

  const manualCategoryFieldCount = [
    args.category,
    args.color,
    args.symbol,
  ].filter((field) => field !== undefined).length;
  if (manualCategoryFieldCount > 0 && manualCategoryFieldCount < 3) {
    throw new Error(
      "Category name, color, and symbol must be provided together"
    );
  }

  const manualCategory =
    args.category !== undefined &&
    args.color !== undefined &&
    args.symbol !== undefined
      ? {
          color: args.color,
          name: args.category,
          symbol: args.symbol,
        }
      : null;
  const hasManualCategory = manualCategory !== null;
  const hasManualTags = args.tagIds.length > 0;
  const automaticActions = await resolveAutomaticRuleActions(ctx, {
    description: args.merchant,
    hasManualCategory,
    hasManualTags,
    type: args.type,
  });
  const category =
    manualCategory ?? automaticActions.category ?? UNCATEGORIZED_CATEGORY;
  const tagIds = hasManualTags ? args.tagIds : automaticActions.tagIds;
  const merchant = args.merchant.trim() || category.name;
  const signedAmount = args.type === "expense" ? -args.amount : args.amount;
  const transactionCharge =
    args.type === "expense" ? (args.transactionCharge ?? 0) : 0;
  const mainTransactionId = await ctx.db.insert("transactions", {
    accountId: args.accountId,
    amount: signedAmount,
    category: category.name,
    color: category.color,
    createdByName,
    currency: account.currency,
    date: args.date,
    merchant,
    symbol: category.symbol,
    transactionKind: args.type,
  });

  await replaceTransactionTags(ctx, mainTransactionId, tagIds);
  for (const attachment of args.attachments) {
    await ctx.db.insert("transactionAttachments", {
      ...attachment,
      transactionId: mainTransactionId,
    });
  }

  let transactionChargeId = null;
  if (transactionCharge > 0) {
    transactionChargeId = await ctx.db.insert("transactions", {
      accountId: args.accountId,
      amount: -transactionCharge,
      category: "Transaction charges",
      color: "#8E8E93",
      createdByName,
      currency: account.currency,
      date: args.date,
      merchant: `${merchant} TC`,
      parentTransactionId: mainTransactionId,
      symbol: "creditcard.fill",
      transactionKind: "charge",
    });
    await ctx.db.patch(mainTransactionId, {
      pairTransactionId: transactionChargeId,
    });
    await replaceChargeTransactionTags(ctx, transactionChargeId);
  }

  await ctx.db.patch(args.accountId, {
    balance: account.balance + signedAmount - transactionCharge,
  });

  return { mainTransactionId, transactionChargeId };
};

/**
 * Amount credited to the destination of a transfer between tracked accounts.
 * Same-currency transfers move the same amount; cross-currency transfers
 * (e.g. USD → USDT) need the received amount in the destination currency.
 */
function resolveReceivedAmount(
  fromAccount: Doc<"accounts">,
  toAccount: Doc<"accounts">,
  amount: number,
  toAmount: number | undefined
): number {
  if (fromAccount.currency === toAccount.currency) {
    return amount;
  }
  if (toAmount === undefined || !Number.isFinite(toAmount) || toAmount <= 0) {
    throw new Error(
      "Transfers between currencies need the amount received in the destination currency"
    );
  }
  return toAmount;
}

const findTransactionByExternalRef = async (
  ctx: QueryCtx,
  externalRef: string
): Promise<Doc<"transactions"> | null> =>
  await ctx.db
    .query("transactions")
    .withIndex("by_externalRef", (q) => q.eq("externalRef", externalRef))
    .first();

export const createTransaction = mutation({
  args: {
    ...createTransactionArgs,
    /** Stable source identifier (e.g. an SMS transaction ID) used to skip re-captures. */
    externalRef: v.optional(v.string()),
    /** External ref of the incoming leg of a transfer (e.g. the receiving SMS). */
    toExternalRef: v.optional(v.string()),
  },
  handler: async (ctx, { externalRef, toExternalRef, ...args }) => {
    const normalizedExternalRef = externalRef?.trim() || undefined;
    const normalizedToExternalRef =
      args.type === "transfer" && args.toAccountId
        ? toExternalRef?.trim() || undefined
        : undefined;
    for (const ref of [normalizedExternalRef, normalizedToExternalRef]) {
      if (ref && (await findTransactionByExternalRef(ctx, ref))) {
        throw new ConvexError({
          code: "DUPLICATE_EXTERNAL_REF",
          externalRef: ref,
        });
      }
    }

    const result = await insertTransaction(ctx, args);
    if (normalizedExternalRef) {
      await ctx.db.patch(result.mainTransactionId, {
        externalRef: normalizedExternalRef,
      });
    }
    if (normalizedToExternalRef) {
      const main = await ctx.db.get("transactions", result.mainTransactionId);
      if (main?.pairTransactionId) {
        await ctx.db.patch(main.pairTransactionId, {
          externalRef: normalizedToExternalRef,
        });
      }
    }
    return result;
  },
});

const MAX_EXTERNAL_REF_LOOKUPS = 100;

/** Returns which of the given external refs are already recorded. */
export const findCapturedExternalRefs = query({
  args: { externalRefs: v.array(v.string()) },
  handler: async (ctx, args) => {
    if (args.externalRefs.length > MAX_EXTERNAL_REF_LOOKUPS) {
      throw new Error(
        `At most ${MAX_EXTERNAL_REF_LOOKUPS} external refs can be checked at once`
      );
    }
    const found: string[] = [];
    for (const externalRef of new Set(args.externalRefs)) {
      if (await findTransactionByExternalRef(ctx, externalRef)) {
        found.push(externalRef);
      }
    }
    return found;
  },
});

export const updateTransaction = mutation({
  args: {
    accountId: v.id("accounts"),
    amount: v.number(),
    attachments: v.array(
      v.object({
        mimeType: v.optional(v.string()),
        name: v.string(),
        size: v.optional(v.number()),
        storageId: v.id("_storage"),
      })
    ),
    category: v.string(),
    color: v.string(),
    createdByName: v.optional(v.string()),
    date: v.number(),
    externalTransferSide: v.optional(
      v.union(v.literal("from"), v.literal("to"))
    ),
    id: v.id("transactions"),
    merchant: v.string(),
    symbol: v.string(),
    tagIds: v.array(v.id("tags")),
    toAccountId: v.optional(v.id("accounts")),
    /** Amount received (destination currency, minor units) for cross-currency transfers. */
    toAmount: v.optional(v.number()),
    transactionCharge: v.optional(v.number()),
    type: v.union(
      v.literal("expense"),
      v.literal("income"),
      v.literal("transfer")
    ),
  },
  handler: async (ctx, args) => {
    const existing = await resolveEditableTransaction(ctx, args.id);
    if (!existing) {
      throw new Error("Transaction not found");
    }

    if (!Number.isFinite(args.amount) || args.amount <= 0) {
      throw new Error("Transaction amounts must be positive");
    }
    if (
      args.transactionCharge !== undefined &&
      (!Number.isFinite(args.transactionCharge) || args.transactionCharge <= 0)
    ) {
      throw new Error("Transaction charge must be positive");
    }

    const existingKind = resolveTransactionKind(existing);

    if (existingKind === "transfer_out" || args.type === "transfer") {
      if (args.externalTransferSide) {
        const trackedAccount = await ctx.db.get("accounts", args.accountId);
        if (!trackedAccount) {
          throw new Error("Account not found");
        }

        const existingPair = existing.pairTransactionId
          ? await ctx.db.get("transactions", existing.pairTransactionId)
          : null;
        const oldInLeg =
          existingPair && resolveTransactionKind(existingPair) === "transfer_in"
            ? existingPair
            : null;
        const oldToAccountId = existing.toAccountId ?? oldInLeg?.accountId;
        const oldAmount = Math.abs(existing.amount);
        const oldCharge = await getChargeForParentTransaction(
          ctx,
          existing._id
        );
        const oldChargeAmount = oldCharge ? Math.abs(oldCharge.amount) : 0;

        if (existingKind === "transfer_out") {
          const oldFromAccount = await ctx.db.get(
            "accounts",
            existing.accountId
          );
          const oldToAccount = oldToAccountId
            ? await ctx.db.get("accounts", oldToAccountId)
            : null;
          if (oldFromAccount) {
            await ctx.db.patch(existing.accountId, {
              balance: oldFromAccount.balance + oldAmount + oldChargeAmount,
            });
          }
          if (oldToAccount && oldToAccountId) {
            await ctx.db.patch(oldToAccountId, {
              balance:
                oldToAccount.balance -
                (oldInLeg ? Math.abs(oldInLeg.amount) : oldAmount),
            });
          }
        } else if (existingKind === "transfer_in") {
          const oldAccount = await ctx.db.get("accounts", existing.accountId);
          if (oldAccount) {
            await ctx.db.patch(existing.accountId, {
              balance: oldAccount.balance - oldAmount + oldChargeAmount,
            });
          }
        } else {
          const oldAccount = await ctx.db.get("accounts", existing.accountId);
          if (oldAccount) {
            await ctx.db.patch(existing.accountId, {
              balance: oldAccount.balance - existing.amount + oldChargeAmount,
            });
          }
        }

        await deleteTransactionDocument(ctx, oldInLeg);

        const nextCharge = args.transactionCharge ?? 0;
        const isExternalSource = args.externalTransferSide === "from";
        const merchant =
          args.merchant.trim() ||
          (isExternalSource
            ? `Transfer from ${OUT_OF_WALLET_ACCOUNT_NAME}`
            : `Transfer to ${OUT_OF_WALLET_ACCOUNT_NAME}`);
        const createdByName =
          existing.createdByName ??
          normalizeFirstName(args.createdByName ?? "");

        await ctx.db.patch(existing._id, {
          accountId: args.accountId,
          amount: isExternalSource ? args.amount : -args.amount,
          category: TRANSFER_CATEGORY.name,
          color: TRANSFER_CATEGORY.color,
          currency: trackedAccount.currency,
          date: args.date,
          merchant,
          pairTransactionId: undefined,
          symbol: TRANSFER_CATEGORY.symbol,
          toAccountId: undefined,
          transactionKind: isExternalSource ? "transfer_in" : "transfer_out",
        });

        const updatedTrackedAccount = await ctx.db.get(
          "accounts",
          args.accountId
        );
        if (updatedTrackedAccount) {
          await ctx.db.patch(args.accountId, {
            balance:
              updatedTrackedAccount.balance +
              (isExternalSource ? args.amount : -args.amount) -
              nextCharge,
          });
        }

        const accountTransferTagId = await getOrCreateAccountTransferTagId(ctx);
        await replaceTransactionTags(ctx, existing._id, [
          ...args.tagIds,
          accountTransferTagId,
        ]);

        if (oldCharge) {
          if (nextCharge > 0) {
            await ctx.db.patch(oldCharge._id, {
              accountId: args.accountId,
              amount: -nextCharge,
              currency: trackedAccount.currency,
              date: args.date,
              merchant: `${merchant} TC`,
              parentTransactionId: existing._id,
            });
            await replaceChargeTransactionTags(ctx, oldCharge._id);
          } else {
            await deleteTransactionDocument(ctx, oldCharge);
          }
        } else if (nextCharge > 0) {
          const chargeId = await ctx.db.insert("transactions", {
            accountId: args.accountId,
            amount: -nextCharge,
            category: "Transaction charges",
            color: TRANSACTION_CHARGES_TAG_COLOR,
            createdByName,
            currency: trackedAccount.currency,
            date: args.date,
            merchant: `${merchant} TC`,
            parentTransactionId: existing._id,
            symbol: "creditcard.fill",
            transactionKind: "charge",
          });
          await replaceChargeTransactionTags(ctx, chargeId);
        }

        await replaceTransactionAttachments(
          ctx,
          existing._id,
          args.attachments
        );

        return existing._id;
      }

      if (!args.toAccountId) {
        throw new Error("Transfer requires a destination account");
      }
      if (args.accountId === args.toAccountId) {
        throw new Error("Transfer accounts must be different");
      }

      const fromAccount = await ctx.db.get("accounts", args.accountId);
      const toAccount = await ctx.db.get("accounts", args.toAccountId);
      if (!fromAccount || !toAccount) {
        throw new Error("Account not found");
      }
      const receivedAmount = resolveReceivedAmount(
        fromAccount,
        toAccount,
        args.amount,
        args.toAmount
      );

      const oldPair = existing.pairTransactionId
        ? await ctx.db.get("transactions", existing.pairTransactionId)
        : null;
      const oldInLeg =
        oldPair && resolveTransactionKind(oldPair) === "transfer_in"
          ? oldPair
          : null;
      const oldToAccountId = existing.toAccountId ?? oldInLeg?.accountId;
      const oldAmount = Math.abs(existing.amount);
      const oldCharge = await getChargeForParentTransaction(ctx, existing._id);
      const oldChargeAmount = oldCharge ? Math.abs(oldCharge.amount) : 0;
      const nextCharge = args.transactionCharge ?? 0;
      const createdByName =
        existing.createdByName ?? normalizeFirstName(args.createdByName ?? "");

      if (existingKind === "transfer_out") {
        const oldFromAccount = await ctx.db.get("accounts", existing.accountId);
        const oldToAccount = oldToAccountId
          ? await ctx.db.get("accounts", oldToAccountId)
          : null;
        if (oldFromAccount) {
          await ctx.db.patch(existing.accountId, {
            balance: oldFromAccount.balance + oldAmount + oldChargeAmount,
          });
        }
        if (oldToAccount && oldToAccountId) {
          await ctx.db.patch(oldToAccountId, {
            balance:
              oldToAccount.balance -
              (oldInLeg ? Math.abs(oldInLeg.amount) : oldAmount),
          });
        }
      } else if (existingKind === "transfer_in") {
        const oldAccount = await ctx.db.get("accounts", existing.accountId);
        if (oldAccount) {
          await ctx.db.patch(existing.accountId, {
            balance: oldAccount.balance - oldAmount + oldChargeAmount,
          });
        }
      } else {
        const oldAccount = await ctx.db.get("accounts", existing.accountId);
        if (oldAccount) {
          await ctx.db.patch(existing.accountId, {
            balance: oldAccount.balance - existing.amount + oldChargeAmount,
          });
        }
      }

      const merchant = args.merchant.trim() || `Transfer to ${toAccount.name}`;
      await ctx.db.patch(existing._id, {
        accountId: args.accountId,
        amount: -args.amount,
        category: TRANSFER_CATEGORY.name,
        color: TRANSFER_CATEGORY.color,
        currency: fromAccount.currency,
        date: args.date,
        merchant,
        symbol: TRANSFER_CATEGORY.symbol,
        toAccountId: args.toAccountId,
        transactionKind: "transfer_out",
      });

      let transferInId = oldInLeg?._id;
      if (transferInId) {
        await ctx.db.patch(transferInId, {
          accountId: args.toAccountId,
          amount: receivedAmount,
          category: TRANSFER_CATEGORY.name,
          color: TRANSFER_CATEGORY.color,
          currency: toAccount.currency,
          date: args.date,
          merchant: `Transfer from ${fromAccount.name}`,
          symbol: TRANSFER_CATEGORY.symbol,
          transactionKind: "transfer_in",
        });
      } else {
        transferInId = await ctx.db.insert("transactions", {
          accountId: args.toAccountId,
          amount: receivedAmount,
          category: TRANSFER_CATEGORY.name,
          color: TRANSFER_CATEGORY.color,
          createdByName,
          currency: toAccount.currency,
          date: args.date,
          merchant: `Transfer from ${fromAccount.name}`,
          pairTransactionId: existing._id,
          symbol: TRANSFER_CATEGORY.symbol,
          transactionKind: "transfer_in",
        });
      }
      await ctx.db.patch(existing._id, { pairTransactionId: transferInId });

      const updatedFromAccount = await ctx.db.get("accounts", args.accountId);
      const updatedToAccount = await ctx.db.get("accounts", args.toAccountId);
      if (updatedFromAccount) {
        await ctx.db.patch(args.accountId, {
          balance: updatedFromAccount.balance - args.amount - nextCharge,
        });
      }
      if (updatedToAccount) {
        await ctx.db.patch(args.toAccountId, {
          balance: updatedToAccount.balance + receivedAmount,
        });
      }

      const accountTransferTagId = await getOrCreateAccountTransferTagId(ctx);
      await replaceTransactionTags(ctx, existing._id, [
        ...args.tagIds,
        accountTransferTagId,
      ]);
      await replaceTransactionTags(ctx, transferInId, [accountTransferTagId]);

      if (oldCharge) {
        if (nextCharge > 0) {
          await ctx.db.patch(oldCharge._id, {
            accountId: args.accountId,
            amount: -nextCharge,
            currency: fromAccount.currency,
            date: args.date,
            merchant: `${merchant} TC`,
            parentTransactionId: existing._id,
          });
          await replaceChargeTransactionTags(ctx, oldCharge._id);
        } else {
          await deleteTransactionDocument(ctx, oldCharge);
        }
      } else if (nextCharge > 0) {
        const chargeId = await ctx.db.insert("transactions", {
          accountId: args.accountId,
          amount: -nextCharge,
          category: "Transaction charges",
          color: TRANSACTION_CHARGES_TAG_COLOR,
          createdByName,
          currency: fromAccount.currency,
          date: args.date,
          merchant: `${merchant} TC`,
          parentTransactionId: existing._id,
          symbol: "creditcard.fill",
          transactionKind: "charge",
        });
        await replaceChargeTransactionTags(ctx, chargeId);
      }

      await replaceTransactionAttachments(ctx, existing._id, args.attachments);

      return existing._id;
    }

    const oldAccount = await ctx.db.get("accounts", existing.accountId);
    const newAccount = await ctx.db.get("accounts", args.accountId);
    if (!oldAccount || !newAccount) {
      throw new Error("Account not found");
    }

    const merchant = args.merchant.trim() || args.category;
    const signedAmount = args.type === "expense" ? -args.amount : args.amount;
    const nextCharge =
      args.type === "expense" ? (args.transactionCharge ?? 0) : 0;

    const existingCharge =
      existing.pairTransactionId !== undefined
        ? await ctx.db.get("transactions", existing.pairTransactionId)
        : null;
    const oldChargeAmount =
      existingCharge && resolveTransactionKind(existingCharge) === "charge"
        ? Math.abs(existingCharge.amount)
        : 0;

    if (existing.accountId === args.accountId) {
      await ctx.db.patch(args.accountId, {
        balance:
          oldAccount.balance -
          existing.amount +
          signedAmount +
          oldChargeAmount -
          nextCharge,
      });
    } else {
      await ctx.db.patch(existing.accountId, {
        balance: oldAccount.balance - existing.amount - oldChargeAmount,
      });
      await ctx.db.patch(args.accountId, {
        balance: newAccount.balance + signedAmount - nextCharge,
      });
    }

    await ctx.db.patch(existing._id, {
      accountId: args.accountId,
      amount: signedAmount,
      category: args.category,
      color: args.color,
      currency: newAccount.currency,
      date: args.date,
      merchant,
      symbol: args.symbol,
      toAccountId: undefined,
      transactionKind: args.type,
    });

    if (existingCharge && resolveTransactionKind(existingCharge) === "charge") {
      if (nextCharge > 0) {
        await ctx.db.patch(existingCharge._id, {
          accountId: args.accountId,
          amount: -nextCharge,
          currency: newAccount.currency,
          date: args.date,
          merchant: `${merchant} TC`,
        });
        await replaceChargeTransactionTags(ctx, existingCharge._id);
      } else {
        await deleteTransactionArtifacts(ctx, existingCharge._id);
        await ctx.db.delete(existingCharge._id);
        await ctx.db.patch(existing._id, { pairTransactionId: undefined });
      }
    } else if (nextCharge > 0) {
      const createdByName =
        existing.createdByName ?? normalizeFirstName(args.createdByName ?? "");
      const chargeId = await ctx.db.insert("transactions", {
        accountId: args.accountId,
        amount: -nextCharge,
        category: "Transaction charges",
        color: "#8E8E93",
        createdByName,
        currency: newAccount.currency,
        date: args.date,
        merchant: `${merchant} TC`,
        parentTransactionId: existing._id,
        symbol: "creditcard.fill",
        transactionKind: "charge",
      });
      await ctx.db.patch(existing._id, { pairTransactionId: chargeId });
      await replaceChargeTransactionTags(ctx, chargeId);
    }

    await replaceTransactionTags(ctx, existing._id, args.tagIds);
    await replaceTransactionAttachments(ctx, existing._id, args.attachments);

    return existing._id;
  },
});

async function deleteTransactionArtifacts(
  ctx: MutationCtx,
  transactionId: Id<"transactions">
) {
  const tagLinks = await ctx.db
    .query("transactionTags")
    .withIndex("by_transactionId", (q) => q.eq("transactionId", transactionId))
    .collect();
  for (const link of tagLinks) {
    await ctx.db.delete(link._id);
  }

  const attachments = await ctx.db
    .query("transactionAttachments")
    .withIndex("by_transactionId", (q) => q.eq("transactionId", transactionId))
    .collect();
  for (const attachment of attachments) {
    await deleteAttachment(ctx, attachment);
  }
}

/**
 * Removes an attachment row and, once no other transaction uses it, its file.
 * One captured screenshot can be attached to several transactions.
 */
async function deleteAttachment(
  ctx: MutationCtx,
  attachment: Doc<"transactionAttachments">
) {
  await ctx.db.delete(attachment._id);
  const stillUsed = await ctx.db
    .query("transactionAttachments")
    .withIndex("by_storageId", (q) => q.eq("storageId", attachment.storageId))
    .first();
  if (stillUsed) {
    return;
  }
  // Files deleted by older versions may already be gone.
  if (await ctx.db.system.get("_storage", attachment.storageId)) {
    await ctx.storage.delete(attachment.storageId);
  }
}

async function deleteTransactionDocument(
  ctx: MutationCtx,
  transaction: Doc<"transactions"> | null
) {
  if (!transaction) {
    return;
  }

  await deleteTransactionArtifacts(ctx, transaction._id);
  await ctx.db.delete(transaction._id);
}

async function replaceTransactionAttachments(
  ctx: MutationCtx,
  transactionId: Id<"transactions">,
  attachments: {
    mimeType?: string;
    name: string;
    size?: number;
    storageId: Id<"_storage">;
  }[]
) {
  const existing = await ctx.db
    .query("transactionAttachments")
    .withIndex("by_transactionId", (q) => q.eq("transactionId", transactionId))
    .take(50);
  const nextStorageIds = new Set(attachments.map((item) => item.storageId));
  const existingStorageIds = new Set(existing.map((item) => item.storageId));

  for (const attachment of existing) {
    if (!nextStorageIds.has(attachment.storageId)) {
      await deleteAttachment(ctx, attachment);
    }
  }

  for (const attachment of attachments) {
    if (!existingStorageIds.has(attachment.storageId)) {
      await ctx.db.insert("transactionAttachments", {
        mimeType: attachment.mimeType,
        name: attachment.name,
        size: attachment.size,
        storageId: attachment.storageId,
        transactionId,
      });
    }
  }
}

export const deleteTransaction = mutation({
  args: {
    id: v.id("transactions"),
  },
  handler: async (ctx, args) => {
    const existing = await resolveEditableTransaction(ctx, args.id);
    if (!existing) {
      throw new Error("Transaction not found");
    }

    const kind = resolveTransactionKind(existing);

    if (kind === "transfer_out") {
      const inLeg = existing.pairTransactionId
        ? await ctx.db.get("transactions", existing.pairTransactionId)
        : null;
      const amount = Math.abs(existing.amount);
      const fromAccount = await ctx.db.get("accounts", existing.accountId);
      const toAccountId = existing.toAccountId ?? inLeg?.accountId;
      const toAccount = toAccountId
        ? await ctx.db.get("accounts", toAccountId)
        : null;
      const charge = await getChargeForParentTransaction(ctx, existing._id);
      const chargeAmount = charge ? Math.abs(charge.amount) : 0;

      if (fromAccount) {
        await ctx.db.patch(fromAccount._id, {
          balance: fromAccount.balance + amount + chargeAmount,
        });
      }
      if (toAccount) {
        await ctx.db.patch(toAccount._id, {
          balance:
            toAccount.balance - (inLeg ? Math.abs(inLeg.amount) : amount),
        });
      }

      await deleteTransactionDocument(ctx, charge);
      await deleteTransactionDocument(ctx, inLeg);
      await deleteTransactionDocument(ctx, existing);
      return existing._id;
    }

    const account = await ctx.db.get("accounts", existing.accountId);
    const pairedCharge =
      existing.pairTransactionId !== undefined
        ? await ctx.db.get("transactions", existing.pairTransactionId)
        : null;
    const childCharge = await getChargeForParentTransaction(ctx, existing._id);
    const charge = childCharge ?? pairedCharge;
    const chargeAmount =
      charge && resolveTransactionKind(charge) === "charge"
        ? Math.abs(charge.amount)
        : 0;

    if (account) {
      await ctx.db.patch(account._id, {
        balance: account.balance - existing.amount + chargeAmount,
      });
    }

    await deleteTransactionDocument(ctx, charge);
    await deleteTransactionDocument(ctx, existing);
    return existing._id;
  },
});

const transactionTemplateType = v.union(
  v.literal("expense"),
  v.literal("income"),
  v.literal("transfer")
);

async function loadTemplateTags(ctx: QueryCtx, tagIds: Id<"tags">[]) {
  return await loadPlannedPaymentTags(ctx, tagIds);
}

async function enrichTransactionTemplate(
  ctx: QueryCtx,
  template: Doc<"transactionTemplates">
) {
  const [account, toAccount, tags] = await Promise.all([
    ctx.db.get(template.accountId),
    template.toAccountId
      ? ctx.db.get(template.toAccountId)
      : Promise.resolve(null),
    loadTemplateTags(ctx, template.tagIds),
  ]);

  return {
    accountId: template.accountId,
    accountName: account?.name ?? "Unknown",
    amount: template.amount,
    category: template.category,
    color: template.color,
    currency: template.currency,
    id: template._id,
    merchant: template.merchant,
    name: template.name,
    symbol: template.symbol,
    tags,
    toAccountId: template.toAccountId ?? null,
    toAccountName: toAccount?.name ?? null,
    transactionCharge: template.transactionCharge ?? null,
    type: template.type,
  };
}

export const listTransactionTemplates = query({
  args: {},
  handler: async (ctx) => {
    const templates = await ctx.db.query("transactionTemplates").collect();
    const enriched = await Promise.all(
      templates
        .sort((a, b) => a.order - b.order)
        .map((template) => enrichTransactionTemplate(ctx, template))
    );
    return enriched;
  },
});

export const getTransactionTemplate = query({
  args: { id: v.id("transactionTemplates") },
  handler: async (ctx, args) => {
    const template = await ctx.db.get(args.id);
    if (!template) {
      return null;
    }
    return await enrichTransactionTemplate(ctx, template);
  },
});

const transactionTemplateArgs = {
  accountId: v.id("accounts"),
  amount: v.number(),
  category: v.string(),
  color: v.string(),
  merchant: v.string(),
  name: v.string(),
  symbol: v.string(),
  tagIds: v.array(v.id("tags")),
  toAccountId: v.optional(v.id("accounts")),
  transactionCharge: v.optional(v.number()),
  type: transactionTemplateType,
};

async function validateTransactionTemplateArgs(
  ctx: MutationCtx,
  args: {
    name: string;
    accountId: Id<"accounts">;
    amount: number;
    type: "expense" | "income" | "transfer";
    toAccountId?: Id<"accounts">;
    transactionCharge?: number;
  }
) {
  const name = args.name.trim();
  if (!name || name.length > 80) {
    throw new Error("Template name must contain between 1 and 80 characters");
  }
  if (!Number.isFinite(args.amount) || args.amount < 0) {
    throw new Error("Template amount must be zero or positive");
  }
  if (
    args.transactionCharge !== undefined &&
    (!Number.isFinite(args.transactionCharge) || args.transactionCharge <= 0)
  ) {
    throw new Error("Transaction charge must be positive");
  }

  const account = await ctx.db.get(args.accountId);
  if (!account) {
    throw new Error("Account not found");
  }

  if (args.type === "transfer") {
    if (!args.toAccountId) {
      throw new Error("Transfer templates require a destination account");
    }
    if (args.accountId === args.toAccountId) {
      throw new Error("Transfer accounts must be different");
    }
    const toAccount = await ctx.db.get(args.toAccountId);
    if (!toAccount) {
      throw new Error("Destination account not found");
    }
    if (account.currency !== toAccount.currency) {
      throw new Error("Transfer accounts must use the same currency");
    }
  }

  return { account, name };
}

export const createTransactionTemplate = mutation({
  args: transactionTemplateArgs,
  handler: async (ctx, args) => {
    const { name, account } = await validateTransactionTemplateArgs(ctx, args);
    const templates = await ctx.db.query("transactionTemplates").collect();
    const nextOrder =
      templates.length === 0
        ? 0
        : Math.max(...templates.map((template) => template.order)) + 1;

    return await ctx.db.insert("transactionTemplates", {
      accountId: args.accountId,
      amount: args.amount,
      category:
        args.type === "transfer" ? TRANSFER_CATEGORY.name : args.category,
      color: args.type === "transfer" ? TRANSFER_CATEGORY.color : args.color,
      currency: account.currency,
      merchant: args.merchant.trim(),
      name,
      order: nextOrder,
      symbol: args.type === "transfer" ? TRANSFER_CATEGORY.symbol : args.symbol,
      tagIds: [...new Set(args.tagIds)],
      toAccountId: args.type === "transfer" ? args.toAccountId : undefined,
      transactionCharge:
        (args.type === "expense" || args.type === "transfer") &&
        args.transactionCharge
          ? args.transactionCharge
          : undefined,
      type: args.type,
    });
  },
});

export const updateTransactionTemplate = mutation({
  args: { id: v.id("transactionTemplates"), ...transactionTemplateArgs },
  handler: async (ctx, args) => {
    const existing = await ctx.db.get(args.id);
    if (!existing) {
      throw new Error("Template not found");
    }
    const { name, account } = await validateTransactionTemplateArgs(ctx, args);

    await ctx.db.patch(args.id, {
      accountId: args.accountId,
      amount: args.amount,
      category:
        args.type === "transfer" ? TRANSFER_CATEGORY.name : args.category,
      color: args.type === "transfer" ? TRANSFER_CATEGORY.color : args.color,
      currency: account.currency,
      merchant: args.merchant.trim(),
      name,
      symbol: args.type === "transfer" ? TRANSFER_CATEGORY.symbol : args.symbol,
      tagIds: [...new Set(args.tagIds)],
      toAccountId: args.type === "transfer" ? args.toAccountId : undefined,
      transactionCharge:
        (args.type === "expense" || args.type === "transfer") &&
        args.transactionCharge
          ? args.transactionCharge
          : undefined,
      type: args.type,
    });

    return args.id;
  },
});

export const deleteTransactionTemplate = mutation({
  args: { id: v.id("transactionTemplates") },
  handler: async (ctx, args) => {
    await ctx.db.delete(args.id);
    return args.id;
  },
});

type PlannedFrequency = "once" | "weekly" | "monthly" | "yearly";

function startOfDay(ms: number): number {
  const date = new Date(ms);
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate()
  ).getTime();
}

/** Next due date after `date`; Infinity for one-off payments. */
function advancePlannedDate(
  date: number,
  frequency: PlannedFrequency,
  interval: number
): number {
  const step = Math.max(1, Math.round(interval));
  const next = new Date(date);
  switch (frequency) {
    case "weekly": {
      next.setDate(next.getDate() + 7 * step);
      return next.getTime();
    }
    case "monthly": {
      next.setMonth(next.getMonth() + step);
      return next.getTime();
    }
    case "yearly": {
      next.setFullYear(next.getFullYear() + step);
      return next.getTime();
    }
    default: {
      return Number.POSITIVE_INFINITY;
    }
  }
}

function entriesByDay(
  entries: Doc<"plannedPaymentEntries">[]
): Map<number, Doc<"plannedPaymentEntries">> {
  return new Map(entries.map((entry) => [startOfDay(entry.dueDate), entry]));
}

/** Earliest pending occurrence + number of overdue pending occurrences. */
function summarizePlannedPayment(
  payment: Doc<"plannedPayments">,
  entries: Doc<"plannedPaymentEntries">[],
  now: number
): { overdueCount: number; nextDueDate: number | null } {
  const todayStart = startOfDay(now);
  const resolvedByDay = entriesByDay(entries);
  let date = payment.startDate;
  let overdueCount = 0;
  let nextDueDate: number | null = null;

  for (let i = 0; i < 600; i += 1) {
    const dayKey = startOfDay(date);
    if (!resolvedByDay.has(dayKey)) {
      if (nextDueDate === null) {
        nextDueDate = date;
      }
      if (dayKey < todayStart) {
        overdueCount += 1;
      }
    }
    if (payment.frequency === "once") {
      break;
    }
    date = advancePlannedDate(date, payment.frequency, payment.interval);
    if (!Number.isFinite(date)) {
      break;
    }
    if (startOfDay(date) > todayStart && nextDueDate !== null) {
      break;
    }
  }

  return { nextDueDate, overdueCount };
}

/** Resolved + upcoming occurrences for the detail view, newest first. */
function buildPlannedOccurrences(
  payment: Doc<"plannedPayments">,
  entries: Doc<"plannedPaymentEntries">[],
  now: number
) {
  const todayStart = startOfDay(now);
  const resolvedByDay = entriesByDay(entries);
  const occurrences: {
    dueDate: number;
    status: "pending" | "paid" | "skipped";
    paidDate: number | null;
  }[] = [];
  let date = payment.startDate;
  let futureCount = 0;

  for (let i = 0; i < 600; i += 1) {
    const dayKey = startOfDay(date);
    if (dayKey > todayStart) {
      futureCount += 1;
    }
    const entry = resolvedByDay.get(dayKey);
    occurrences.push({
      dueDate: date,
      paidDate: entry?.paidDate ?? null,
      status: entry ? entry.status : "pending",
    });
    if (payment.frequency === "once") {
      break;
    }
    date = advancePlannedDate(date, payment.frequency, payment.interval);
    if (!Number.isFinite(date) || futureCount >= 2) {
      break;
    }
  }

  occurrences.sort((a, b) => b.dueDate - a.dueDate);
  return occurrences.slice(0, 24);
}

async function loadPlannedPaymentTags(ctx: QueryCtx, tagIds: Id<"tags">[]) {
  const uniqueIds = [...new Set(tagIds)];
  const tagDocs = await Promise.all(
    uniqueIds.map((id) => ctx.db.get("tags", id))
  );
  return tagDocs
    .filter((tag): tag is NonNullable<typeof tag> => tag !== null)
    .map((tag) => ({
      color: tag.color ?? DEFAULT_TAG_COLOR,
      id: tag._id,
      name: tag.name,
    }));
}

async function countDuePlannedPayments(ctx: QueryCtx): Promise<number> {
  const payments = await ctx.db.query("plannedPayments").collect();
  if (payments.length === 0) {
    return 0;
  }
  const now = Date.now();
  const todayStart = startOfDay(now);
  let total = 0;
  for (const payment of payments) {
    const entries = await ctx.db
      .query("plannedPaymentEntries")
      .withIndex("by_plannedPaymentId", (q) =>
        q.eq("plannedPaymentId", payment._id)
      )
      .collect();
    const { nextDueDate, overdueCount } = summarizePlannedPayment(
      payment,
      entries,
      now
    );
    if (payment.notifyOnOverdue) {
      total += overdueCount;
    }
    if (
      payment.notifyOnDue &&
      overdueCount === 0 &&
      nextDueDate !== null &&
      startOfDay(nextDueDate) === todayStart
    ) {
      total += 1;
    }
  }
  return total;
}

export const listPlannedPayments = query({
  args: {},
  handler: async (ctx) => {
    const payments = await ctx.db.query("plannedPayments").collect();
    if (payments.length === 0) {
      return [];
    }

    const accounts = await ctx.db.query("accounts").collect();
    const accountNameById = new Map(
      accounts.map((account) => [account._id, account.name])
    );
    const now = Date.now();
    const todayStart = startOfDay(now);

    const enriched = await Promise.all(
      payments.map(async (payment) => {
        const entries = await ctx.db
          .query("plannedPaymentEntries")
          .withIndex("by_plannedPaymentId", (q) =>
            q.eq("plannedPaymentId", payment._id)
          )
          .collect();
        const { overdueCount, nextDueDate } = summarizePlannedPayment(
          payment,
          entries,
          now
        );
        const tags = await loadPlannedPaymentTags(ctx, payment.tagIds);
        const nextDayKey =
          nextDueDate === null ? null : startOfDay(nextDueDate);
        const dueStatus =
          nextDayKey === null
            ? ("completed" as const)
            : nextDayKey < todayStart
              ? ("overdue" as const)
              : nextDayKey === todayStart
                ? ("today" as const)
                : ("upcoming" as const);

        return {
          accountId: payment.accountId,
          accountName: accountNameById.get(payment.accountId) ?? "Unknown",
          amount: payment.amount,
          category: payment.category,
          color: payment.categoryColor,
          currency: payment.currency,
          daysUntilDue:
            nextDayKey === null
              ? null
              : Math.round((nextDayKey - todayStart) / DAY_MS),
          description: payment.description,
          dueStatus,
          frequency: payment.frequency,
          id: payment._id,
          interval: payment.interval,
          name: payment.name,
          nextDueDate:
            nextDueDate === null ? null : new Date(nextDueDate).toISOString(),
          notifyOnDue: payment.notifyOnDue ?? false,
          notifyOnOverdue: payment.notifyOnOverdue ?? false,
          overdueCount,
          symbol: payment.categorySymbol,
          tags,
          toAccountId: payment.toAccountId ?? null,
          toAccountName: payment.toAccountId
            ? (accountNameById.get(payment.toAccountId) ?? "Unknown")
            : null,
          type: payment.type,
        };
      })
    );

    return enriched.sort((a, b) => {
      if (a.nextDueDate === null && b.nextDueDate === null) {
        return 0;
      }
      if (a.nextDueDate === null) {
        return 1;
      }
      if (b.nextDueDate === null) {
        return -1;
      }
      return a.nextDueDate.localeCompare(b.nextDueDate);
    });
  },
});

export const getPlannedPayment = query({
  args: { id: v.id("plannedPayments") },
  handler: async (ctx, args) => {
    const payment = await ctx.db.get("plannedPayments", args.id);
    if (!payment) {
      return null;
    }

    const [entries, account, toAccount, tags] = await Promise.all([
      ctx.db
        .query("plannedPaymentEntries")
        .withIndex("by_plannedPaymentId", (q) =>
          q.eq("plannedPaymentId", payment._id)
        )
        .collect(),
      ctx.db.get("accounts", payment.accountId),
      payment.toAccountId
        ? ctx.db.get("accounts", payment.toAccountId)
        : Promise.resolve(null),
      loadPlannedPaymentTags(ctx, payment.tagIds),
    ]);

    const now = Date.now();
    const todayStart = startOfDay(now);
    const signedAmount =
      payment.type === "income" ? payment.amount : -payment.amount;
    const { overdueCount } = summarizePlannedPayment(payment, entries, now);
    const occurrences = buildPlannedOccurrences(payment, entries, now).map(
      (occurrence) => ({
        amount: signedAmount,
        daysUntilDue: Math.round(
          (startOfDay(occurrence.dueDate) - todayStart) / DAY_MS
        ),
        dueDate: new Date(occurrence.dueDate).toISOString(),
        paidDate: occurrence.paidDate
          ? new Date(occurrence.paidDate).toISOString()
          : null,
        status: occurrence.status,
      })
    );

    const linkedBudget = payment.budgetId
      ? await ctx.db.get("budgets", payment.budgetId)
      : null;
    return {
      budgetId: linkedBudget?._id ?? null,
      accountId: payment.accountId,
      accountName: account?.name ?? "Unknown",
      amount: payment.amount,
      category: payment.category,
      color: payment.categoryColor,
      currency: payment.currency,
      description: payment.description,
      frequency: payment.frequency,
      id: payment._id,
      interval: payment.interval,
      name: payment.name,
      notifyOnDue: payment.notifyOnDue ?? false,
      notifyOnOverdue: payment.notifyOnOverdue ?? false,
      occurrences,
      overdueCount,
      startDate: new Date(payment.startDate).toISOString(),
      symbol: payment.categorySymbol,
      tags,
      toAccountId: payment.toAccountId ?? null,
      toAccountName: toAccount?.name ?? null,
      transactionCharge: payment.transactionCharge ?? null,
      type: payment.type,
    };
  },
});

const plannedPaymentArgs = {
  accountId: v.id("accounts"),
  amount: v.number(),
  category: v.string(),
  categoryColor: v.string(),
  categorySymbol: v.string(),
  description: v.string(),
  frequency: plannedPaymentFrequency,
  interval: v.number(),
  name: v.string(),
  notifyOnDue: v.boolean(),
  notifyOnOverdue: v.boolean(),
  startDate: v.number(),
  tagIds: v.array(v.id("tags")),
  toAccountId: v.optional(v.id("accounts")),
  transactionCharge: v.optional(v.number()),
  type: plannedPaymentType,
};

async function validatePlannedPaymentArgs(
  ctx: MutationCtx,
  args: {
    name: string;
    amount: number;
    accountId: Id<"accounts">;
    interval: number;
    toAccountId?: Id<"accounts">;
    transactionCharge?: number;
    type: "expense" | "income" | "transfer";
  }
) {
  const name = args.name.trim();
  if (!name || name.length > 80) {
    throw new Error("Payment name must contain between 1 and 80 characters");
  }
  if (!Number.isFinite(args.amount) || args.amount <= 0) {
    throw new Error("Planned payment amount must be positive");
  }
  if (
    args.transactionCharge !== undefined &&
    (!Number.isFinite(args.transactionCharge) || args.transactionCharge <= 0)
  ) {
    throw new Error("Transaction charge must be positive");
  }
  if (!Number.isFinite(args.interval) || args.interval < 1) {
    throw new Error("Repeat interval must be at least 1");
  }
  const account = await ctx.db.get("accounts", args.accountId);
  if (!account) {
    throw new Error("Account not found");
  }
  if (args.type === "transfer") {
    if (!args.toAccountId) {
      throw new Error("Planned transfers require a destination account");
    }
    if (args.accountId === args.toAccountId) {
      throw new Error("Transfer accounts must be different");
    }
    const toAccount = await ctx.db.get("accounts", args.toAccountId);
    if (!toAccount) {
      throw new Error("Destination account not found");
    }
    if (account.currency !== toAccount.currency) {
      throw new Error("Transfer accounts must use the same currency");
    }
  }
  return { account, name };
}

export const createPlannedPayment = mutation({
  args: plannedPaymentArgs,
  handler: async (ctx, args) => {
    const { name, account } = await validatePlannedPaymentArgs(ctx, args);
    const payments = await ctx.db.query("plannedPayments").collect();
    const nextOrder =
      payments.length === 0
        ? 0
        : Math.max(...payments.map((payment) => payment.order)) + 1;

    return await ctx.db.insert("plannedPayments", {
      accountId: args.accountId,
      amount: args.amount,
      category:
        args.type === "transfer" ? TRANSFER_CATEGORY.name : args.category,
      categoryColor:
        args.type === "transfer" ? TRANSFER_CATEGORY.color : args.categoryColor,
      categorySymbol:
        args.type === "transfer"
          ? TRANSFER_CATEGORY.symbol
          : args.categorySymbol,
      currency: account.currency,
      description: args.description.trim(),
      frequency: args.frequency,
      interval: Math.max(1, Math.round(args.interval)),
      name,
      notifyOnDue: args.notifyOnDue,
      notifyOnOverdue: args.notifyOnOverdue,
      order: nextOrder,
      startDate: args.startDate,
      tagIds: [...new Set(args.tagIds)],
      toAccountId: args.type === "transfer" ? args.toAccountId : undefined,
      transactionCharge:
        args.type === "expense" || args.type === "transfer"
          ? args.transactionCharge
          : undefined,
      type: args.type,
    });
  },
});

export const updatePlannedPayment = mutation({
  args: { id: v.id("plannedPayments"), ...plannedPaymentArgs },
  handler: async (ctx, args) => {
    const existing = await ctx.db.get("plannedPayments", args.id);
    if (!existing) {
      throw new Error("Planned payment not found");
    }
    const { name, account } = await validatePlannedPaymentArgs(ctx, args);

    await ctx.db.patch(args.id, {
      accountId: args.accountId,
      amount: args.amount,
      category:
        args.type === "transfer" ? TRANSFER_CATEGORY.name : args.category,
      categoryColor:
        args.type === "transfer" ? TRANSFER_CATEGORY.color : args.categoryColor,
      categorySymbol:
        args.type === "transfer"
          ? TRANSFER_CATEGORY.symbol
          : args.categorySymbol,
      currency: account.currency,
      description: args.description.trim(),
      frequency: args.frequency,
      interval: Math.max(1, Math.round(args.interval)),
      name,
      notifyOnDue: args.notifyOnDue,
      notifyOnOverdue: args.notifyOnOverdue,
      startDate: args.startDate,
      tagIds: [...new Set(args.tagIds)],
      toAccountId: args.type === "transfer" ? args.toAccountId : undefined,
      transactionCharge:
        args.type === "expense" || args.type === "transfer"
          ? args.transactionCharge
          : undefined,
      type: args.type,
    });

    return args.id;
  },
});

/** Add the scheduled amount once, retaining the payment and its history. */
export const addPlannedPaymentToBudget = mutation({
  args: { id: v.id("plannedPayments") },
  returns: v.id("budgets"),
  handler: async (ctx, args) => {
    const payment = await ctx.db.get("plannedPayments", args.id);
    if (!payment) {
      throw new Error("Planned payment not found");
    }
    if (payment.type === "income") {
      throw new Error("Only expenses and transfers can be added to a budget");
    }
    if (payment.budgetId && (await ctx.db.get("budgets", payment.budgetId))) {
      return payment.budgetId;
    }
    const period =
      payment.frequency === "once" ? "one_time" : payment.frequency;
    const periodInterval = period === "one_time" ? 1 : payment.interval;
    let matchingBudget: Doc<"budgets"> | undefined;
    let nextOrder = 0;
    for await (const budget of ctx.db
      .query("budgets")
      .withIndex("by_user", (q) => q.eq("userId", payment.userId))) {
      nextOrder = Math.max(nextOrder, budget.order + 1);
      const matchesScope =
        payment.type === "transfer"
          ? budget.toAccountId === payment.toAccountId
          : budget.category === payment.category;
      if (
        !matchingBudget &&
        matchesScope &&
        (budget.type ?? "expense") === payment.type &&
        budget.currency === payment.currency &&
        (budget.period ?? "monthly") === period &&
        normalizeBudgetPeriodInterval(budget.periodInterval) ===
          periodInterval &&
        (budget.status ?? "active") === "active"
      ) {
        matchingBudget = budget;
      }
    }
    let budgetId: Id<"budgets">;
    if (matchingBudget) {
      budgetId = matchingBudget._id;
      await ctx.db.patch("budgets", budgetId, {
        limit: matchingBudget.limit + payment.amount,
      });
    } else {
      budgetId = await ctx.db.insert("budgets", {
        name: payment.type === "transfer" ? payment.name : payment.category,
        category: payment.category,
        color: payment.categoryColor,
        symbol: payment.categorySymbol,
        currency: payment.currency,
        limit: payment.amount,
        type: payment.type,
        toAccountId:
          payment.type === "transfer" ? payment.toAccountId : undefined,
        period,
        periodInterval,
        order: nextOrder,
        status: "active",
        tagIds: payment.tagIds,
        userId: payment.userId,
      });
    }
    await ctx.db.patch("plannedPayments", payment._id, { budgetId });
    return budgetId;
  },
});

export const deletePlannedPayment = mutation({
  args: { id: v.id("plannedPayments") },
  handler: async (ctx, args) => {
    const entries = await ctx.db
      .query("plannedPaymentEntries")
      .withIndex("by_plannedPaymentId", (q) =>
        q.eq("plannedPaymentId", args.id)
      )
      .collect();
    for (const entry of entries) {
      await ctx.db.delete(entry._id);
    }
    await ctx.db.delete(args.id);
    return args.id;
  },
});

export const markPlannedPaymentPaid = mutation({
  args: {
    accountId: v.optional(v.id("accounts")),
    amount: v.optional(v.number()),
    createdByName: v.optional(v.string()),
    dueDate: v.number(),
    id: v.id("plannedPayments"),
    paymentDate: v.optional(v.number()),
    toAccountId: v.optional(v.id("accounts")),
    transactionCharge: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const payment = await ctx.db.get("plannedPayments", args.id);
    if (!payment) {
      throw new Error("Planned payment not found");
    }

    const dueDay = startOfDay(args.dueDate);
    const existingEntries = await ctx.db
      .query("plannedPaymentEntries")
      .withIndex("by_plannedPaymentId", (q) =>
        q.eq("plannedPaymentId", payment._id)
      )
      .collect();
    if (existingEntries.some((entry) => startOfDay(entry.dueDate) === dueDay)) {
      throw new Error("This occurrence has already been resolved");
    }

    const accountId = args.accountId ?? payment.accountId;
    const account = await ctx.db.get(accountId);
    if (!account) {
      throw new Error("Account not found");
    }
    const amount = args.amount ?? payment.amount;
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error("Transaction amounts must be positive");
    }
    if (
      args.transactionCharge !== undefined &&
      (!Number.isFinite(args.transactionCharge) || args.transactionCharge < 0)
    ) {
      throw new Error("Transaction charge must not be negative");
    }
    // An explicit 0 clears the payment's default charge for this occurrence.
    const transactionCharge =
      payment.type === "expense" || payment.type === "transfer"
        ? (args.transactionCharge ?? payment.transactionCharge ?? 0)
        : 0;

    const merchant = payment.description.trim() || payment.name;
    const createdByName = normalizeFirstName(args.createdByName ?? "");
    const transactionDate = args.paymentDate ?? Date.now();

    if (payment.type === "transfer") {
      const toAccountId = args.toAccountId ?? payment.toAccountId;
      if (!toAccountId) {
        throw new Error("Transfer requires a destination account");
      }
      if (accountId === toAccountId) {
        throw new Error("Transfer accounts must be different");
      }
      const toAccount = await ctx.db.get("accounts", toAccountId);
      if (!toAccount) {
        throw new Error("Destination account not found");
      }
      if (account.currency !== toAccount.currency) {
        throw new Error("Transfer accounts must use the same currency");
      }

      const transferOutId = await ctx.db.insert("transactions", {
        accountId,
        amount: -amount,
        category: TRANSFER_CATEGORY.name,
        color: TRANSFER_CATEGORY.color,
        createdByName,
        currency: account.currency,
        date: transactionDate,
        merchant,
        symbol: TRANSFER_CATEGORY.symbol,
        toAccountId,
        transactionKind: "transfer_out",
      });
      const transferInId = await ctx.db.insert("transactions", {
        accountId: toAccountId,
        amount,
        category: TRANSFER_CATEGORY.name,
        color: TRANSFER_CATEGORY.color,
        createdByName,
        currency: toAccount.currency,
        date: transactionDate,
        merchant: `Transfer from ${account.name}`,
        symbol: TRANSFER_CATEGORY.symbol,
        transactionKind: "transfer_in",
      });
      await ctx.db.patch(transferOutId, {
        pairTransactionId: transferInId,
      });
      await ctx.db.patch(transferInId, {
        pairTransactionId: transferOutId,
      });

      const accountTransferTagId = await getOrCreateAccountTransferTagId(ctx);
      await replaceTransactionTags(ctx, transferOutId, [
        ...payment.tagIds,
        accountTransferTagId,
      ]);
      await replaceTransactionTags(ctx, transferInId, [accountTransferTagId]);

      if (transactionCharge > 0) {
        const transactionChargeId = await ctx.db.insert("transactions", {
          accountId,
          amount: -transactionCharge,
          category: "Transaction charges",
          color: TRANSACTION_CHARGES_TAG_COLOR,
          createdByName,
          currency: account.currency,
          date: transactionDate,
          merchant: `${merchant} TC`,
          parentTransactionId: transferOutId,
          symbol: "creditcard.fill",
          transactionKind: "charge",
        });
        await replaceChargeTransactionTags(ctx, transactionChargeId);
      }

      await ctx.db.patch(accountId, {
        balance: account.balance - amount - transactionCharge,
      });
      await ctx.db.patch(toAccountId, {
        balance: toAccount.balance + amount,
      });
      await ctx.db.insert("plannedPaymentEntries", {
        dueDate: args.dueDate,
        paidDate: Date.now(),
        plannedPaymentId: payment._id,
        status: "paid",
        transactionId: transferOutId,
      });

      return transferOutId;
    }

    const signedAmount = payment.type === "expense" ? -amount : amount;
    const transactionId = await ctx.db.insert("transactions", {
      accountId,
      amount: signedAmount,
      category: payment.category,
      color: payment.categoryColor,
      createdByName,
      currency: account.currency,
      date: transactionDate,
      merchant,
      symbol: payment.categorySymbol,
      transactionKind: payment.type,
    });
    await replaceTransactionTags(ctx, transactionId, payment.tagIds);

    if (transactionCharge > 0) {
      const transactionChargeId = await ctx.db.insert("transactions", {
        accountId,
        amount: -transactionCharge,
        category: "Transaction charges",
        color: TRANSACTION_CHARGES_TAG_COLOR,
        createdByName,
        currency: account.currency,
        date: transactionDate,
        merchant: `${merchant} TC`,
        parentTransactionId: transactionId,
        symbol: "creditcard.fill",
        transactionKind: "charge",
      });
      await ctx.db.patch(transactionId, {
        pairTransactionId: transactionChargeId,
      });
      await replaceChargeTransactionTags(ctx, transactionChargeId);
    }

    await ctx.db.patch(accountId, {
      balance: account.balance + signedAmount - transactionCharge,
    });

    await ctx.db.insert("plannedPaymentEntries", {
      dueDate: args.dueDate,
      paidDate: Date.now(),
      plannedPaymentId: payment._id,
      status: "paid",
      transactionId,
    });

    return transactionId;
  },
});

export const skipPlannedPaymentOccurrence = mutation({
  args: { dueDate: v.number(), id: v.id("plannedPayments") },
  handler: async (ctx, args) => {
    const payment = await ctx.db.get("plannedPayments", args.id);
    if (!payment) {
      throw new Error("Planned payment not found");
    }

    const dueDay = startOfDay(args.dueDate);
    const existingEntries = await ctx.db
      .query("plannedPaymentEntries")
      .withIndex("by_plannedPaymentId", (q) =>
        q.eq("plannedPaymentId", payment._id)
      )
      .collect();
    if (existingEntries.some((entry) => startOfDay(entry.dueDate) === dueDay)) {
      return args.id;
    }

    await ctx.db.insert("plannedPaymentEntries", {
      dueDate: args.dueDate,
      plannedPaymentId: payment._id,
      status: "skipped",
    });

    return args.id;
  },
});
