/// <reference types="vite/client" />

import { convexTest } from "convex-test";
import { expect, test } from "vitest";

import { api } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);
const budgetArgs = {
  category: "Investments",
  color: "#6366F1",
  currency: "USD",
  limit: 100_000,
  name: "Monthly investments",
  notifyAtThreshold: false,
  notifyOnOverspend: false,
  period: "monthly" as const,
  periodInterval: 1,
  symbol: "chart.line.uptrend.xyaxis",
};

async function setup() {
  const t = convexTest(schema, modules);
  const accounts = await t.run(async (ctx) => {
    const ids = [];
    for (const [name, currency] of [
      ["Bank", "USD"],
      ["Investments", "USD"],
      ["Foreign investments", "EUR"],
    ]) {
      ids.push(
        await ctx.db.insert("accounts", {
          name,
          currency,
          balance: 1_000_000,
          color: "#6366F1",
          institution: name,
          order: 0,
          symbol: "banknote",
          type: "investment",
        })
      );
    }
    return ids;
  });
  return {
    t,
    bank: accounts[0],
    investment: accounts[1],
    foreign: accounts[2],
  };
}

test("transfer budgets count outgoing legs once and filter destination, currency and period", async () => {
  const { t, bank, investment, foreign } = await setup();
  const now = Date.now();
  const start = new Date(
    new Date(now).getFullYear(),
    new Date(now).getMonth(),
    1
  ).getTime();
  const id = await t.mutation(api.finance.createBudget, {
    ...budgetArgs,
    type: "transfer",
    toAccountId: investment,
  });
  const allId = await t.mutation(api.finance.createBudget, {
    ...budgetArgs,
    type: "transfer",
  });
  const transfer = (
    toAccountId: typeof investment,
    amount: number,
    date = now
  ) =>
    t.mutation(api.finance.createTransaction, {
      accountId: bank,
      toAccountId,
      amount,
      date,
      toAmount: amount - 100,
      attachments: [],
      merchant: "Investment",
      tagIds: [],
      type: "transfer",
      transactionCharge: 50,
    });
  const { mainTransactionId } = await transfer(investment, 20_000);
  await transfer(foreign, 30_000);
  await transfer(investment, 10_000, start - 1);
  await t.mutation(api.finance.createTransaction, {
    accountId: foreign,
    toAccountId: investment,
    amount: 5000,
    toAmount: 6000,
    date: now,
    attachments: [],
    merchant: "Foreign transfer",
    tagIds: [],
    type: "transfer",
  });
  const snapshot = await t.query(api.finance.getSnapshot, {});
  expect(snapshot.budgets.find((budget) => budget.id === id)).toMatchObject({
    spent: 20_000,
    type: "transfer",
    toAccountId: investment,
  });
  expect(snapshot.budgets.find((budget) => budget.id === allId)?.spent).toBe(
    50_000
  );
  const transactions = await t.query(api.finance.listBudgetTransactions, {
    id,
    start,
    end: now + 1,
  });
  expect(transactions.map((transaction) => transaction.id)).toEqual([
    mainTransactionId,
  ]);
  const stats = await t.query(api.finance.getSpendingStats, {
    currency: "USD",
    start,
    end: now + 1,
    periodType: "monthly",
  });
  expect(stats.budgets.find((budget) => budget.id === id)?.spent).toBe(20_000);
  expect(stats.budgets.find((budget) => budget.id === allId)?.spent).toBe(
    50_000
  );
  expect(stats.totalSpent).toBe(100);
});

test("existing expense budgets retain net category usage and can switch types", async () => {
  const { t, bank, investment } = await setup();
  const id = await t.mutation(api.finance.createBudget, budgetArgs);
  await t.run(async (ctx) => {
    await ctx.db.patch("budgets", id, { type: undefined });
    for (const amount of [-10_000, 2000]) {
      await ctx.db.insert("transactions", {
        accountId: bank,
        amount,
        category: "Investments",
        currency: "USD",
        date: Date.now(),
        color: "#6366F1",
        merchant: "Investment",
        symbol: "banknote",
      });
    }
  });
  expect((await t.query(api.finance.getSnapshot, {})).budgets[0]).toMatchObject(
    { type: "expense", spent: 8000 }
  );
  await t.mutation(api.finance.updateBudget, {
    ...budgetArgs,
    id,
    type: "transfer",
    toAccountId: investment,
  });
  expect((await t.query(api.finance.getSnapshot, {})).budgets[0]).toMatchObject(
    { type: "transfer", spent: 0, toAccountId: investment }
  );
  await t.mutation(api.finance.updateBudget, {
    ...budgetArgs,
    id,
    type: "expense",
  });
  expect((await t.query(api.finance.getSnapshot, {})).budgets[0]).toMatchObject(
    { type: "expense", spent: 8000, toAccountId: null }
  );
});

test("all-destination budgets include external outgoing transfers and legacy transfer rows", async () => {
  const { t, bank } = await setup();
  const id = await t.mutation(api.finance.createBudget, {
    ...budgetArgs,
    type: "transfer",
  });
  await t.mutation(api.finance.createTransaction, {
    accountId: bank,
    amount: 9000,
    date: Date.now(),
    externalTransferSide: "to",
    attachments: [],
    merchant: "External investment",
    tagIds: [],
    type: "transfer",
  });
  await t.run(async (ctx) => {
    for (const amount of [-3000, 3000]) {
      await ctx.db.insert("transactions", {
        accountId: bank,
        amount,
        category: "Transfer",
        currency: "USD",
        date: Date.now(),
        color: "#6366F1",
        merchant: "Legacy transfer",
        symbol: "banknote",
      });
    }
  });
  expect(
    (await t.query(api.finance.getSnapshot, {})).budgets.find(
      (budget) => budget.id === id
    )?.spent
  ).toBe(12_000);
});
