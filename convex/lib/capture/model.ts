/**
 * Prompting and validation for transactions extracted by an AI model (Apple
 * Foundation Models, Gemini Nano, or the OpenCode fallback). Shared by the app
 * and Convex.
 *
 * Models can misread or invent numbers, so every amount must appear in the
 * source text and anything unverifiable is dropped rather than guessed.
 */

import { parseAmountToMinorUnits } from "./parser";
import type {
  CaptureDateTime,
  CaptureDirection,
  ParsedCaptureTransaction,
} from "./parser";

/** What a model returns per transaction; numbers are strings copied from the text. */
export interface ModelExtractedTransaction {
  amount: string;
  balanceAfter?: string;
  counterparty?: string;
  /** Currency code as printed, e.g. "GHS", "USD", "USDT". */
  currency?: string;
  direction: string;
  fee?: string;
  institution?: string;
  /** "YYYY-MM-DD HH:MM". */
  occurredAt?: string;
  reference?: string;
  sourceText?: string;
  summary?: string;
  transactionId?: string;
  /** Amount and currency received on an exchange, copied from the source. */
  toAmount?: string;
  toCurrency?: string;
}

/** Instructions for a model reading notifications, shared by cloud and Android. */
export const EXTRACTION_PROMPT = `You read bank and mobile money notifications (SMS text, or text recognised from a screenshot) for a personal finance app in Ghana.
Extract every complete transaction notification. Copy numbers exactly as printed and never invent values: use null when the message does not state a field.
Skip promotional messages, Messages-app timestamps, and messages cut off at the start or end.
direction is "debit" when money left the account holder's account and "credit" when it arrived.
Amounts, fees, and balances are digits with an optional decimal point (e.g. 1071.75), without currency. currency is the code the amount is in (GHS, USD, USDT, …); use GHS for cedis.
occurredAt is the date and time printed inside the message as "YYYY-MM-DD HH:MM".
For a currency exchange, toAmount and toCurrency are the received amount and currency printed in the notification; otherwise use null.
summary is a short description of what the payment was for.
balanceAfter is the account balance printed after the transaction. counterparty is the other party's name, phone number, or network. institution is who sent the notification (e.g. MTN MoMo, Telecel Cash, a bank). sourceText is the notification copied verbatim.
The user may instead type or dictate a quick note such as "Boiled groundnut 20 cash" or "Uber 45 momo". Read it as one transaction: the number is the amount in GHS unless another currency is named, direction is "debit" unless the note says money came in, summary is what it was for, institution is the account named (e.g. "Cash", "MoMo", "GhanaPay") or null, and sourceText is the whole note.`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const STRING_FIELDS = [
  "balanceAfter",
  "counterparty",
  "currency",
  "fee",
  "institution",
  "occurredAt",
  "reference",
  "sourceText",
  "summary",
  "transactionId",
  "toAmount",
  "toCurrency",
] as const;

/** Keeps only well-typed fields; anything else the model returned is dropped. */
export const readModelTransactions = (
  payload: unknown
): ModelExtractedTransaction[] => {
  if (!(isRecord(payload) && Array.isArray(payload.transactions))) {
    throw new Error("Response is missing a transactions array");
  }
  const transactions: ModelExtractedTransaction[] = [];
  for (const item of payload.transactions) {
    if (
      !isRecord(item) ||
      typeof item.amount !== "string" ||
      typeof item.direction !== "string"
    ) {
      continue;
    }
    const transaction: ModelExtractedTransaction = {
      amount: item.amount,
      direction: item.direction,
    };
    for (const field of STRING_FIELDS) {
      const value = item[field];
      if (typeof value === "string" && value.trim()) {
        transaction[field] = value.trim();
      }
    }
    transactions.push(transaction);
  }
  return transactions;
};

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Response was not valid JSON");
  }
};

/**
 * Reads a model that replies in plain text (Gemini Nano on Android), which may
 * wrap its JSON in a code fence or a sentence.
 */
export const parseModelReply = (reply: string): ModelExtractedTransaction[] => {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  return readModelTransactions(parseJson(reply.slice(start, end + 1)));
};

const NUMBER_IN_TEXT = /\d+(?:,\d{3})*(?:\.\d{1,2})?/g;
const MODEL_AMOUNT =
  /^\s*(?:GHS|GH₵|₵)?\s*(?<value>\d+(?:,\d{3})*(?:\.\d{1,2})?)\s*$/i;
const MODEL_DATE_TIME =
  /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})[ T](?<hour>\d{2}):(?<minute>\d{2})/;
const WHITESPACE = /\s+/g;
const DIRECTIONS = new Set<string>(["credit", "debit"]);
const CURRENCY_CODE = /^[A-Z]{3,4}$/;
const DEFAULT_CURRENCY = "GHS";

/**
 * Same ref prefixes as the fixed patterns, so a payment read by the AI from
 * one source and by a pattern from another is recognised as one transaction.
 */
const INSTITUTION_REF_PREFIXES: [RegExp, string][] = [
  [/\b(?:mtn|momo|mobile ?money)\b/i, "mtn_momo"],
  [/\bghana ?pay\b/i, "ghanapay"],
  [/\bwise\b/i, "wise"],
  [/\bgrey\b/i, "grey"],
  [/\bbybit\b/i, "bybit"],
];

const refPrefix = (institution: string | undefined): string =>
  INSTITUTION_REF_PREFIXES.find(([pattern]) =>
    pattern.test(institution ?? "")
  )?.[1] ?? "txn";

/** Institutions the app can match to an account kind. */
const KNOWN_INSTITUTIONS = [
  ...INSTITUTION_REF_PREFIXES.map(([pattern]) => pattern),
  /\bfnb\b|\bfirst\s*national\b|\bfirnatbank\b/i,
  /^\s*cash\s*$/i,
];

/**
 * Signs of who sent a notification: wording only the sender uses, or the
 * Messages thread's sender ID ("MobileMoney", "GhanaPay", "FirNatBank").
 * Case matters for GhanaPay so a MoMo top-up "to GHANAPAY PUSH" isn't one.
 */
const SENDER_MARKERS: [RegExp, string][] = [
  [
    /\bMobileMoney\b|\bmtnmymomo\b|\bMoMo App\b|\bon MTN Mobile Money\b/i,
    "MTN MoMo",
  ],
  [/\bGhanaPay\b/, "GhanaPay"],
  [/\bFirNatBank\b|\bFirst National Bank\b/i, "First National Bank"],
];

const sendersIn = (text: string): string[] =>
  SENDER_MARKERS.filter(([pattern]) => pattern.test(text)).map(
    ([, sender]) => sender
  );

/**
 * Who sent a notification, judged from the message itself, else from the
 * whole screenshot (e.g. its thread header) when that points to one sender.
 */
export const notificationSender = (
  sourceText: string,
  contextText: string
): string | undefined => {
  const own = sendersIn(sourceText);
  if (own.length === 1) {
    return own[0];
  }
  const thread = sendersIn(contextText);
  return thread.length === 1 ? thread[0] : undefined;
};

/**
 * Models often name the counterparty or payment service ("EXPRESSPAY") as the
 * institution. When that isn't an account the app knows, the sender the text
 * points to wins, so the transaction is matched to the right account.
 */
const resolveInstitution = (
  institution: string | undefined,
  sourceText: string,
  contextText: string
): string | undefined =>
  institution && KNOWN_INSTITUTIONS.some((pattern) => pattern.test(institution))
    ? institution
    : (notificationSender(sourceText, contextText) ?? institution);
const MAX_MONTH = 12;
const MAX_DAY = 31;
const MAX_HOUR = 23;
const MAX_MINUTE = 59;

/** Every amount printed in the text, in minor units. */
const amountsInText = (text: string): Set<number> =>
  new Set(
    [...text.matchAll(NUMBER_IN_TEXT)].map(([value]) =>
      parseAmountToMinorUnits(value)
    )
  );

const parseModelAmount = (value: string | undefined): number | undefined => {
  const match = value ? MODEL_AMOUNT.exec(value) : null;
  // Positional, not `match.groups`, for consistent behaviour on Hermes.
  const amount = match?.[1];
  return amount === undefined ? undefined : parseAmountToMinorUnits(amount);
};

/** Keeps an amount only if it is printed in the source text. */
const verifiedAmount = (
  value: string | undefined,
  printed: Set<number>
): number | undefined => {
  const amount = parseModelAmount(value);
  return amount !== undefined && printed.has(amount) ? amount : undefined;
};

const parseModelDateTime = (
  value: string | undefined
): CaptureDateTime | undefined => {
  const match = value ? MODEL_DATE_TIME.exec(value.trim()) : null;
  if (!match) {
    return;
  }
  const [, year, month, day, hour, minute] = match;
  const dateTime: CaptureDateTime = {
    day: Number(day),
    hour: Number(hour),
    minute: Number(minute),
    month: Number(month),
    second: 0,
    year: Number(year),
  };
  const isValid =
    dateTime.month >= 1 &&
    dateTime.month <= MAX_MONTH &&
    dateTime.day >= 1 &&
    dateTime.day <= MAX_DAY &&
    dateTime.hour <= MAX_HOUR &&
    dateTime.minute <= MAX_MINUTE;
  return isValid ? dateTime : undefined;
};

const clean = (value: string | undefined): string | undefined => {
  const trimmed = value?.replace(WHITESPACE, " ").trim();
  return trimmed || undefined;
};

const pad = (value: number): string => String(value).padStart(2, "0");

const modelExternalRef = (transaction: {
  amount: number;
  balanceAfter?: number;
  direction: CaptureDirection;
  institution?: string;
  occurredAt?: CaptureDateTime;
  transactionId?: string;
}): string => {
  if (transaction.transactionId) {
    return `${refPrefix(transaction.institution)}:${transaction.transactionId}`;
  }
  const { occurredAt } = transaction;
  const when = occurredAt
    ? `${occurredAt.year}-${pad(occurredAt.month)}-${pad(occurredAt.day)}T${pad(occurredAt.hour)}:${pad(occurredAt.minute)}`
    : "";
  return [
    "model",
    transaction.institution?.toLocaleLowerCase() ?? "",
    transaction.direction,
    transaction.amount,
    transaction.balanceAfter ?? "",
    when,
  ].join(":");
};

/**
 * Converts model output into capture transactions, dropping any whose amount
 * or direction can't be verified against `sourceText`.
 */
export const normalizeModelTransactions = (
  items: ModelExtractedTransaction[],
  sourceText: string,
  /** The whole capture (e.g. a screenshot's text), to tell who sent it. */
  contextText: string = sourceText
): ParsedCaptureTransaction[] => {
  const printed = amountsInText(sourceText);
  const seenRefs = new Set<string>();
  const transactions: ParsedCaptureTransaction[] = [];

  for (const item of items) {
    const direction = item.direction?.trim().toLocaleLowerCase();
    const amount = verifiedAmount(item.amount, printed);
    if (!(amount && direction && DIRECTIONS.has(direction))) {
      continue;
    }

    const occurredAt = parseModelDateTime(item.occurredAt);
    const itemSourceText = clean(item.sourceText) ?? "";
    const institution = resolveInstitution(
      clean(item.institution),
      itemSourceText,
      contextText
    );
    const reference = clean(item.reference);
    const counterpartyName = clean(item.counterparty);
    const transactionId = clean(item.transactionId)?.replace(WHITESPACE, "");
    const balanceAfter = verifiedAmount(item.balanceAfter, printed);
    const typedDirection = direction as CaptureDirection;
    const externalRef = modelExternalRef({
      amount,
      balanceAfter,
      direction: typedDirection,
      institution,
      occurredAt,
      transactionId,
    });
    if (seenRefs.has(externalRef)) {
      continue;
    }
    seenRefs.add(externalRef);

    const currency =
      item.currency && CURRENCY_CODE.test(item.currency.trim().toUpperCase())
        ? item.currency.trim().toUpperCase()
        : DEFAULT_CURRENCY;
    const toCurrency = item.toCurrency?.trim().toUpperCase();
    const toAmount = verifiedAmount(item.toAmount, printed);
    const transfer =
      toAmount && toCurrency && CURRENCY_CODE.test(toCurrency)
        ? { toAmount, toCurrency, rate: toAmount / amount }
        : undefined;

    transactions.push({
      transfer,
      amount,
      balanceAfter,
      counterpartyName,
      currency,
      description:
        clean(item.summary) ?? reference ?? counterpartyName ?? "Transaction",
      direction: typedDirection,
      externalRef,
      fee: verifiedAmount(item.fee, printed) ?? 0,
      institution,
      occurredAt,
      occurredAtSource: occurredAt ? "message" : undefined,
      provider: "other",
      reference,
      sourceText: itemSourceText,
      transactionId,
    });
  }

  return transactions;
};
