import { describe, expect, test } from "vitest";

import { normalizeModelTransactions, parseModelReply } from "./model";

const SOURCE = `Your account 0012 was debited GHS 1,250.50 for ECG prepaid on 2026-11-18 09:15. Charge GHS 2.00. Avail bal GHS 3,400.25. Ref TX-99812.
Airtime purchase of GHS 20.00 successful.`;

describe("normalizeModelTransactions", () => {
  test("keeps verified fields and builds a stable ref from the transaction ID", () => {
    const [transaction] = normalizeModelTransactions(
      [
        {
          amount: "1,250.50",
          balanceAfter: "3400.25",
          counterparty: " ECG  prepaid ",
          direction: "Debit",
          fee: "GHS 2.00",
          institution: "Example Bank",
          occurredAt: "2026-11-18 09:15",
          reference: "",
          sourceText: "Your account 0012 was debited ...",
          summary: "ECG prepaid",
          transactionId: "TX-99812",
        },
      ],
      SOURCE
    );

    expect(transaction).toMatchObject({
      amount: 125_050,
      balanceAfter: 340_025,
      counterpartyName: "ECG prepaid",
      description: "ECG prepaid",
      direction: "debit",
      externalRef: "txn:TX-99812",
      fee: 200,
      institution: "Example Bank",
      occurredAt: { day: 18, hour: 9, minute: 15, month: 11, year: 2026 },
      occurredAtSource: "message",
      provider: "other",
    });
    expect(transaction?.reference).toBeUndefined();
  });

  test("drops transactions whose amount is not printed in the text", () => {
    const result = normalizeModelTransactions(
      [
        { amount: "1250.00", direction: "debit" },
        { amount: "20.00", direction: "debit", summary: "Airtime" },
      ],
      SOURCE
    );

    expect(result.map((transaction) => transaction.amount)).toEqual([2000]);
  });

  test("drops unknown directions and unparseable amounts", () => {
    expect(
      normalizeModelTransactions(
        [
          { amount: "20.00", direction: "sideways" },
          { amount: "twenty", direction: "debit" },
          { amount: "0", direction: "debit" },
        ],
        SOURCE
      )
    ).toEqual([]);
  });

  test("discards an invented balance or fee instead of the transaction", () => {
    const [transaction] = normalizeModelTransactions(
      [
        {
          amount: "20.00",
          balanceAfter: "999.99",
          direction: "debit",
          fee: "5.00",
        },
      ],
      SOURCE
    );

    expect(transaction?.balanceAfter).toBeUndefined();
    expect(transaction?.fee).toBe(0);
  });

  test("ignores invalid dates", () => {
    const [transaction] = normalizeModelTransactions(
      [{ amount: "20.00", direction: "debit", occurredAt: "2026-13-40 25:00" }],
      SOURCE
    );

    expect(transaction?.occurredAt).toBeUndefined();
  });

  test("builds the same composite ref for repeated output without an ID", () => {
    const item = {
      amount: "20.00",
      direction: "debit",
      institution: "MTN",
      summary: "Airtime",
    };

    const result = normalizeModelTransactions([item, { ...item }], SOURCE);

    expect(result).toHaveLength(1);
    expect(result[0]?.externalRef).toBe("model:mtn:debit:2000::");
  });
});

describe("cross-source refs", () => {
  test("uses the provider prefix so AI and pattern reads share a ref", () => {
    const [transaction] = normalizeModelTransactions(
      [
        {
          amount: "20.00",
          currency: "ghs",
          direction: "debit",
          institution: "MTN Mobile Money",
          transactionId: "90000000002",
        },
      ],
      SOURCE
    );

    expect(transaction).toMatchObject({
      currency: "GHS",
      externalRef: "mtn_momo:90000000002",
    });
  });

  test("keeps non-cedi currencies", () => {
    const [transaction] = normalizeModelTransactions(
      [{ amount: "20.00", currency: "USDT", direction: "credit" }],
      SOURCE
    );

    expect(transaction?.currency).toBe("USDT");
  });
});

describe("notification sender", () => {
  const THREAD = `MobileMoney ›
Payment received for GHS 21.00 from John Doe Reference: EXPRESSPAY.`;

  test("uses the thread's sender when the model names a payment service", () => {
    const [transaction] = normalizeModelTransactions(
      [
        {
          amount: "21.00",
          direction: "credit",
          institution: "EXPRESSPAY",
          sourceText: "Payment received for GHS 21.00 from John Doe",
          transactionId: "91000000005",
        },
      ],
      "Payment received for GHS 21.00 from John Doe Reference: EXPRESSPAY.",
      THREAD
    );

    expect(transaction).toMatchObject({
      externalRef: "mtn_momo:91000000005",
      institution: "MTN MoMo",
    });
  });

  test("keeps an institution the app knows", () => {
    const [transaction] = normalizeModelTransactions(
      [{ amount: "21.00", direction: "debit", institution: "Cash" }],
      "Lunch 21.00",
      THREAD
    );

    expect(transaction?.institution).toBe("Cash");
  });

  test("does not take a MoMo top-up to GhanaPay as a GhanaPay message", () => {
    const text =
      "Your payment of GHS 45.00 to GHANAPAY PUSH has been completed. Download the MoMo App";
    const [transaction] = normalizeModelTransactions(
      [{ amount: "45.00", direction: "debit", sourceText: text }],
      text
    );

    expect(transaction?.institution).toBe("MTN MoMo");
  });

  test("leaves the institution alone when the senders disagree", () => {
    const text = "GhanaPay MobileMoney paid GHS 45.00";
    const [transaction] = normalizeModelTransactions(
      [{ amount: "45.00", direction: "debit", institution: "Zeepay" }],
      text
    );

    expect(transaction?.institution).toBe("Zeepay");
  });
});

describe("parseModelReply", () => {
  const reply =
    '{"transactions":[{"amount":"20","direction":"debit","summary":"Groundnut","fee":null,"reference":" "}]}';
  const expected = [{ amount: "20", direction: "debit", summary: "Groundnut" }];

  test("reads bare JSON and drops empty fields", () => {
    expect(parseModelReply(reply)).toStrictEqual(expected);
  });

  test("reads JSON wrapped in a code fence or a sentence", () => {
    expect(parseModelReply(`\`\`\`json\n${reply}\n\`\`\``)).toStrictEqual(
      expected
    );
    expect(parseModelReply(`Here you go: ${reply}`)).toStrictEqual(expected);
  });

  test("skips entries without an amount or a direction", () => {
    expect(
      parseModelReply('{"transactions":[{"amount":20},{"summary":"x"}]}')
    ).toStrictEqual([]);
  });

  test("throws on a reply it can't use, so the next reader gets a turn", () => {
    expect(() => parseModelReply("I couldn't find any")).toThrow("JSON");
    expect(() => parseModelReply('{"transactions":[{"amount":"2')).toThrow(
      "JSON"
    );
    expect(() => parseModelReply('{"result":[]}')).toThrow("transactions");
  });
});

describe("currency exchanges", () => {
  const ORDER =
    "Completed Sold 1204.8192 USDT Sell USDT Amount 15,000.00 GHS Price 12.45 GHS Total Quantity 1,204.8192 USDT Order No. 2100000000000000001 Payment Method MoMo";

  test("reads a USDT sale with four decimals as one exchange to MoMo", () => {
    const [transaction] = normalizeModelTransactions(
      [
        {
          amount: "1204.8192",
          currency: "USDT",
          direction: "debit",
          institution: "Bybit",
          toAccount: "MoMo",
          toAmount: "15000.00",
          toCurrency: "GHS",
          transactionId: "2100000000000000001",
        },
      ],
      ORDER
    );

    expect(transaction).toMatchObject({
      amount: 120_482,
      currency: "USDT",
      direction: "debit",
      externalRef: "bybit:2100000000000000001",
      transfer: {
        destinationHint: "MoMo",
        toAmount: 1_500_000,
        toCurrency: "GHS",
      },
    });
    expect(transaction?.transfer?.rate).toBeCloseTo(12.45, 2);
  });

  test("accepts amounts that keep their currency", () => {
    const [transaction] = normalizeModelTransactions(
      [
        {
          amount: "1,204.8192 USDT",
          currency: "USDT",
          direction: "debit",
          toAmount: "GHS 15,000.00",
          toCurrency: "GHS",
        },
      ],
      ORDER
    );

    expect(transaction).toMatchObject({
      amount: 120_482,
      transfer: { toAmount: 1_500_000 },
    });
  });

  test("turns an exchange reported as money arriving the right way round", () => {
    const [transaction] = normalizeModelTransactions(
      [
        {
          amount: "15000.00",
          currency: "GHS",
          direction: "credit",
          toAmount: "1204.8192",
          toCurrency: "USDT",
        },
      ],
      ORDER
    );

    expect(transaction).toMatchObject({
      amount: 120_482,
      currency: "USDT",
      direction: "debit",
      transfer: { toAmount: 1_500_000, toCurrency: "GHS" },
    });
  });

  test("never takes a price that isn't printed as the received amount", () => {
    const [transaction] = normalizeModelTransactions(
      [
        {
          amount: "1204.8192",
          currency: "USDT",
          direction: "debit",
          toAmount: "15005.00",
          toCurrency: "GHS",
        },
      ],
      ORDER
    );

    expect(transaction?.transfer).toBeUndefined();
  });
});
