import { describe, expect, test } from "vitest";

import { parseAmountToMinorUnits, parseCaptureText } from "./parser";
import { isOwnerName, resolveTransfers } from "./transfers";

// Synthetic app screens laid out the way on-device text recognition returns
// them: same labels as the real apps, made-up names, numbers, and IDs.

const REFERENCE_DATE = new Date(2026, 10, 19, 21, 10);

const BYBIT_ORDERS = `21:06
Orders
Ongoing
Closed
All
Completed
Canceled
Appeal In Progress
Sell USDT
Completed >
Amount
10,000.00 GHS
Price
12.26 GHS
Qty
815.6606 USDT
Order No.
2100000000000000001 L
• MERCHANT_ONE
2026-11-16 12:52:48
Sell USDT
Completed ›
4,800.00 GHS
Amount
Price
12.10 GHS
Qty
396.6942 USDT
Order No.
2100000000000000002
• MERCHANT_TWO
2026-11-09 11:54:02
Sell USDT
Canceled >
Amount
500.00 GHS
Price
12.00 GHS
Qty
41.6667 USDT
Order No.
2100000000000000003
= Some Trader
2026-11-05 10:00:00
Sell USDT
Completed >
Amount
4,850.00 GHS
Price
12.11 GHS
P2P
Orders`;

const BYBIT_ORDER_DETAILS = `12:26 :
P2P Help Center
Completed
Sold 1000.0000 USDT
This order has concluded, and the assets are no longer
locked by Bybit. Do not blindly trust strangers or release
funds without confirming.
I Sell USDT
Contact Buyer
Amount
12,500.00 GHS
Price
12.50 GHS
Total Quantity
1,000.0000 USDT
Transaction Fees
O USDT
Order No.
2100000000000000009 d
Order Time
2026-11-19 11:47:58
Payment Method
I MoMo
Leave A Review
FAQ
Order Dispute?
View My Assets`;

const MOMO_APP = `21:07
Transaction details
Date and time
17 Nov 2026 |
09:06
Beneficiary
KWAME
KOFI
MENSAH
Transaction ID
90000000002
Status
SUCCESSFUL
To
233200000002
Transaction type
MoMo User
Reference
Water piping work
Amount
GHS 138
Txn Fees
GHS 1.03
Tax
GHS O
Total
GHS 139.03
Share Receipt`;

const WISE = `21:08
Sent
2,000 USD
Jane Doe
General
Updates
Details
Transaction details
You sent
2,001.13 USD
Wise's fees
1.13 USD
You received
2,000 USD
Transaction number
#1000000001
Your bank details
Nickname
Grey
Account holder name
Jane Doe
Bank name
EXAMPLE BANK`;

const GREY = `21:10
·897.20
Sent to Jane Doe
Nov 16, 2026 | 12:42pm
Transaction details
Status
• Completed
Recipient receives
·897.20
Amount sent
$900.00
Transaction fee
-$1.00
Exchange rate
1 USD = 1.00 USDT
Category
• General
Payment channel
Wallet Address
Reference code
REF000TEST
Session ID`;

const parse = (text: string) =>
  parseCaptureText(text, { referenceDate: REFERENCE_DATE });

describe("parseAmountToMinorUnits rounding", () => {
  test.each([
    ["815.6606", 81_566],
    ["396.6942", 39_669],
    ["41.6650", 4167],
    ["0.004", 0],
  ])("%s -> %d", (input, expected) => {
    expect(parseAmountToMinorUnits(input)).toBe(expected);
  });
});

describe("Bybit P2P orders", () => {
  test("reads completed sells as USDT → GHS exchanges", () => {
    const { transactions, unparsedSegments } = parse(BYBIT_ORDERS);

    expect(transactions).toHaveLength(2);
    expect(transactions[0]).toMatchObject({
      amount: 81_566,
      counterpartyName: "MERCHANT_ONE",
      currency: "USDT",
      description: "Sell USDT to MERCHANT_ONE",
      direction: "debit",
      externalRef: "bybit:2100000000000000001",
      occurredAt: { day: 16, hour: 12, minute: 52, month: 11, year: 2026 },
      transfer: { rate: 12.26, toAmount: 1_000_000, toCurrency: "GHS" },
    });
    // The cancelled order and the cut-off order are not transactions, and the
    // cut-off one isn't sent to the AI either.
    expect(unparsedSegments).toEqual([]);
  });

  test("reads the details screen of a single order", () => {
    const { transactions, unparsedSegments } = parse(BYBIT_ORDER_DETAILS);

    expect(transactions).toHaveLength(1);
    expect(transactions[0]).toMatchObject({
      amount: 100_000,
      currency: "USDT",
      description: "Sell USDT",
      externalRef: "bybit:2100000000000000009",
      occurredAt: { day: 19, hour: 11, minute: 47, month: 11, year: 2026 },
      transfer: { rate: 12.5, toAmount: 1_250_000, toCurrency: "GHS" },
    });
    expect(unparsedSegments).toEqual([]);
  });

  test("reads a run-together order time and the payment method", () => {
    const [transaction] = parse(
      BYBIT_ORDER_DETAILS.replace("2026-11-19 11:47:58", "2026-11-1911:47:58")
    ).transactions;

    expect(transaction).toMatchObject({
      occurredAt: { day: 19, hour: 11, minute: 47, month: 11, year: 2026 },
      transfer: { destinationHint: "MoMo (P2P buyer pays)" },
    });
  });

  test("sends a complete order it can't read to the models", () => {
    const unknownLayout = BYBIT_ORDER_DETAILS.replace(
      "Total Quantity",
      "Crypto Received"
    );

    const { transactions, unparsedSegments } = parse(unknownLayout);

    expect(transactions).toEqual([]);
    expect(unparsedSegments).toHaveLength(1);
  });
});

describe("MTN MoMo app details", () => {
  test("shares the SMS external ref so both never double up", () => {
    const [transaction] = parse(MOMO_APP).transactions;

    expect(transaction).toMatchObject({
      amount: 13_800,
      counterpartyName: "Kwame Kofi Mensah",
      description: "Water piping work",
      externalRef: "mtn_momo:90000000002",
      fee: 103,
      occurredAt: { day: 17, hour: 9, minute: 6, month: 11, year: 2026 },
    });
    expect(parse(MOMO_APP).unparsedSegments).toEqual([]);
  });
});

describe("Wise", () => {
  test("separates the fee from the amount sent", () => {
    const { transactions, unparsedSegments } = parse(WISE);

    expect(transactions[0]).toMatchObject({
      amount: 200_000,
      counterpartyName: "Jane Doe",
      currency: "USD",
      externalRef: "wise:1000000001",
      fee: 113,
      transfer: { destinationHint: "Grey" },
    });
    expect(unparsedSegments).toEqual([]);
  });
});

describe("Grey", () => {
  test("reads a USD → USDT send with fee and rate", () => {
    const [transaction] = parse(GREY).transactions;

    expect(transaction).toMatchObject({
      amount: 89_900,
      currency: "USD",
      externalRef: "grey:REF000TEST",
      fee: 100,
      occurredAt: { day: 16, hour: 12, minute: 42, month: 11, year: 2026 },
      transfer: { rate: 1, toAmount: 89_720, toCurrency: "USDT" },
    });
  });
});

describe("resolveTransfers", () => {
  const OWNER = ["Jane"];

  test("keeps transfers to the owner and drops them for other people", () => {
    const own = resolveTransfers(parse(GREY).transactions, OWNER);
    const someoneElse = resolveTransfers(parse(GREY).transactions, ["Kwame"]);

    expect(own[0]?.transfer?.toCurrency).toBe("USDT");
    expect(someoneElse[0]?.transfer).toBeUndefined();
  });

  test("treats GhanaPay top-ups from MoMo as transfers", () => {
    const [topUp] = resolveTransfers(
      parse(
        "Your payment of GHS 4500.00 to GHANAPAY PUSH has been completed at 2026-11-17 11:57:24. Your new balance: GHS 5479.11. Fee was GHS 7.50 Tax was GHS -. Reference: -. Financial Transaction Id: 90000000003."
      ).transactions,
      OWNER
    );

    expect(topUp?.transfer?.destinationHint).toBe("Ghanapay Push");
  });

  test("pairs a Bybit sell with the cedi payment that arrived for it", () => {
    const text = `${BYBIT_ORDERS}
Payment received for GHS 10000.00 from MERCHANT ONE PAYER (233200000009) Current Balance: GHS 10125.64 . Available Balance: GHS 10125.64. Reference: 1. Transaction ID: 90000000009. Fee charged: GHS0.00.`;
    const transactions = resolveTransfers(parse(text).transactions, OWNER);

    expect(transactions.map((item) => item.externalRef)).toEqual([
      "bybit:2100000000000000001",
      "bybit:2100000000000000002",
    ]);
    expect(transactions[0]?.pairedLeg).toEqual({
      accountSuffix: undefined,
      externalRef: "mtn_momo:90000000009",
      institution: undefined,
      provider: "mtn_momo",
    });
  });

  test("leaves unrelated credits alone", () => {
    const text = `${WISE}
Payment received for GHS 2000.00 from SOMEONE (233200000010) Current Balance: GHS 2100.00 . Available Balance: GHS 2100.00. Reference: rent. Transaction ID: 90000000010. Fee charged: GHS0.00.`;
    const transactions = resolveTransfers(parse(text).transactions, OWNER);

    // Same number, different currency: not the incoming leg.
    expect(transactions).toHaveLength(2);
    expect(transactions[0]?.pairedLeg).toBeUndefined();
  });
});

describe("isOwnerName", () => {
  test("matches any of the owner's names, case-insensitively", () => {
    expect(isOwnerName("JANE ADJOA DOE", ["Jane"])).toBe(true);
    expect(isOwnerName("Janet Mensah", ["Jane"])).toBe(false);
    expect(isOwnerName(undefined, ["Jane"])).toBe(false);
  });
});

describe("device OCR quirks on app screens", () => {
  test("ignores a copy icon read as an extra digit after the order number", () => {
    const [order] = parse(
      BYBIT_ORDERS.replace("2100000000000000001 L", "21000000000000000019")
    ).transactions;

    expect(order?.externalRef).toBe("bybit:2100000000000000001");
  });

  test("skips labels OCR places between Grey's reference label and value", () => {
    const reordered = GREY.replace(
      "Reference code\nREF000TEST\nSession ID",
      "Reference code\nSession ID\nREF000TEST1"
    );

    expect(parse(reordered).transactions[0]?.externalRef).toBe(
      "grey:REF000TEST1"
    );
  });
});

describe("unknown formats", () => {
  test("sends a money-looking figure next to a payment word to the models", () => {
    const { unparsedSegments } = parse(
      "Payment successful Amount 1,250.00 Recipient Jane Doe"
    );

    expect(unparsedSegments).toHaveLength(1);
  });

  test("sends a number next to one of the user's accounts to the models", () => {
    const text = "Zeepay transfer to Jane 450 done";
    const withoutAccounts = parseCaptureText(text, {
      referenceDate: REFERENCE_DATE,
    });
    const withAccounts = parseCaptureText(text, {
      referenceDate: REFERENCE_DATE,
      relevance: { currencies: ["GHS"], names: ["Zeepay"] },
    });

    expect(withoutAccounts.unparsedSegments).toEqual([]);
    expect(withAccounts.unparsedSegments).toHaveLength(1);
  });

  test("keeps text without amounts away from the models", () => {
    const { unparsedSegments } = parseCaptureText("See you at 10 Zeepay", {
      referenceDate: REFERENCE_DATE,
      relevance: { names: ["Zeepay"] },
    });

    expect(unparsedSegments).toEqual([]);
  });
});

// A MobileMoney thread as text recognition reads it: zeros read as "O"
// ("GHSO.00", "Tax Charged O."), a "TRANSACTION FEE" line, the shorter
// "Payment for ... .Current Balance" format, and a pension confirmation that
// repeats a MoMo payment's transaction ID.
const MOMO_THREAD = `13:56 •
MobileMoney ›
Cash In received for GHS 8000.00 from
ACME VENTURES. Current Balance
GHS 8417.91 Available Balance GHS
8417.91. Transaction ID: 91000000001.
Fee charged: GHS O. Cash in (Deposit) is
a free transaction on MTN Mobile Money.
Please do not pay any fees for it.
Yesterday 08:36
Payment for GHS5000.00 to ACME
EQUITIES TRUST ACCOUNT 3 .Current
Balance: GHS 3417.91. Transaction Id:
91000000002. Fee charged:
GHSO.00, Tax Charged O.Download the
MoMo App for a Faster & Easier
Experience. Click here: https://.
example.com/momo
Yesterday 15:17
Payment for GHS300.00 to MyOwn
Pensions.Current Balance: GHS 3117.91.
Transaction Id: 91000000003. Fee
charged: GHSO.00,Tax Charged
O.Download the MoMo App for a Faster &
Easier Experience. Click here: https://.
example.com/momo
Yesterday 17:09
Dear Customer,your payment of GHS
300.00 has been credited to your My
Own Pension accounts.Your current
contribution is Pensions:GHS
27911.28, Investment:GHS 19457.22
Transaction ID: 91000000003
Date: 2026-11-18 .
Yesterday 20:06
Payment made for GHS 57.00 to JANE
DOE Current Balance: GHS 3060.91 .
Available Balance: GHS 3060.91.
Reference: Lunch.
Transaction ID: 91000000004. Fee
charged: GHSO.00 Tax charged: 0.
Download the MoMo App for a Faster &
Easier Experience. Click here: https:/.
example.com/momo
Today 13:30
Payment received for GHS 21.00 from
John Doe Current Balance: GHS
2081.91. Available Balance: GHS
2081.91. Reference: John Doe
,02xxxxxx01, EXPRESSPAY from
EXPRESSPAY. Transaction ID:
91000000005. TRANSACTION FEE: 0.00
Text Message • SMS`;

describe("MTN MoMo thread", () => {
  test("reads every complete MoMo message as MoMo", () => {
    const { transactions } = parse(MOMO_THREAD);

    expect(
      transactions.map(({ amount, balanceAfter, direction, externalRef }) => ({
        amount,
        balanceAfter,
        direction,
        externalRef,
      }))
    ).toEqual([
      {
        amount: 800_000,
        balanceAfter: 841_791,
        direction: "credit",
        externalRef: "mtn_momo:91000000001",
      },
      {
        amount: 500_000,
        balanceAfter: 341_791,
        direction: "debit",
        externalRef: "mtn_momo:91000000002",
      },
      {
        amount: 30_000,
        balanceAfter: 311_791,
        direction: "debit",
        externalRef: "mtn_momo:91000000003",
      },
      {
        amount: 5700,
        balanceAfter: 306_091,
        direction: "debit",
        externalRef: "mtn_momo:91000000004",
      },
      {
        amount: 2100,
        balanceAfter: 208_191,
        direction: "credit",
        externalRef: "mtn_momo:91000000005",
      },
    ]);
    expect(transactions.every((item) => item.provider === "mtn_momo")).toBe(
      true
    );
  });

  test("names the payee of the shorter payment format", () => {
    const { transactions } = parse(MOMO_THREAD);

    expect(transactions[1]?.counterpartyName).toBe(
      "Acme Equities Trust Account 3"
    );
    expect(transactions[2]?.counterpartyName).toBe("Myown Pensions");
    expect(transactions[2]?.fee).toBe(0);
  });

  test("leaves a confirmation of a payment already read away from the models", () => {
    const { unparsedSegments } = parse(MOMO_THREAD);

    expect(unparsedSegments).toEqual([]);
  });
});

// The completed-payment message in both layouts: reference first with "Tax
// charged", then reference last with "Tax was".
const MOMO_COMPLETED_PAIR = `Today 15:07
Your payment of GHS 80.00 to
ACME GADGETS has been completed at
2026-12-31 15:07:55. Reference: Screen
protector. Your new balance: GHS
1992.40. Fee was GHS 0.80 Tax
charged: GHSO. Financial Transaction Id:
97000000001. External Transaction Id:
-.Download the MoMo App for a Faster &
Easier Experience Click here: https://
mtnmymomo.onelink.me/XJOt/MoMo
Your payment of GHS 400.00 to
GHANAPAY PUSH has been completed
at 2026-12-31 15:12:50. Your new
balance: GHS 1584.90. Fee was GHS
7.50 Tax was GHS -. Reference: -.
Financial Transaction Id: 97000000002.
External Transaction Id:
97000000002.Download the MoMo App
for a Faster & Easier Experience Click
here: https://mtnmymomo.onelink.me/
XJOt/MoMo`;

describe("MTN MoMo completed payments", () => {
  test("reads each message on its own, whichever order the reference is in", () => {
    const { transactions, unparsedSegments } = parse(MOMO_COMPLETED_PAIR);

    expect(
      transactions.map(({ amount, counterpartyName, fee, reference }) => ({
        amount,
        counterpartyName,
        fee,
        reference,
      }))
    ).toEqual([
      {
        amount: 8000,
        counterpartyName: "Acme Gadgets",
        fee: 80,
        reference: "Screen protector",
      },
      {
        amount: 40_000,
        counterpartyName: "Ghanapay Push",
        fee: 750,
        reference: undefined,
      },
    ]);
    expect(unparsedSegments).toEqual([]);
  });
});

const FNB_APP_CARD_PAYMENT = `14:12
VISA ISSUER
-GH₵329.17
Thursday, 3 December 2026
Outgoing
Instructed Amount
GHS 329.17
Description
VISA ISSUER
ACME STORES RING RD/GREATER ACCRA
000111GREATER ACCRA 00220261203VIS
VISAACME STORES R 000000000111
Running Balance
GHS 2,915.35`;

describe("First National Bank app", () => {
  test("reads a card payment from the transaction details", () => {
    const { transactions, unparsedSegments } = parse(FNB_APP_CARD_PAYMENT);

    expect(transactions).toHaveLength(1);
    expect(transactions[0]).toMatchObject({
      amount: 32_917,
      balanceAfter: 291_535,
      counterpartyName: "Acme Stores Ring Rd",
      currency: "GHS",
      direction: "debit",
      externalRef: "fnb:app:debit:32917:291535:2026-12-03",
      occurredAt: { day: 3, month: 12, year: 2026 },
      provider: "fnb",
    });
    // The headline amount belongs to the same payment.
    expect(unparsedSegments).toEqual([]);
  });

  test("reads incoming money as a credit", () => {
    const [transaction] = parse(
      FNB_APP_CARD_PAYMENT.replace("Outgoing", "Incoming").replace(
        "-GH₵",
        "GH₵"
      )
    ).transactions;

    expect(transaction?.direction).toBe("credit");
  });

  test("leaves a payment in another currency to the models", () => {
    const { transactions } = parse(
      FNB_APP_CARD_PAYMENT.replace("GHS 329.17", "USD 25.00")
    );

    expect(transactions).toEqual([]);
  });
});
