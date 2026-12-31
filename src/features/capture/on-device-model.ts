import { EXTRACTION_PROMPT, parseModelReply } from "@/convex/lib/capture/model";
import type { ModelExtractedTransaction } from "@/convex/lib/capture/model";

import {
  CAPTURE_ERROR_CODES,
  extractTransactionsOnDevice,
  generateTextOnDevice,
  repliesInText,
} from "../../../modules/balanced-capture";

/**
 * Gemini Nano has a window of about 4,000 tokens, and the reply repeats the
 * notification text, so it gets less input than Apple's model.
 */
const MAX_PROMPTED_CHARACTERS = 4000;

const REPLY_FORMAT = `Reply with JSON only, with no explanation, shaped as {"transactions":[...]}.
Each transaction is an object whose values are all strings, with these keys: amount, direction, currency, fee, balanceAfter, counterparty, reference, transactionId, occurredAt, institution, toAmount, toCurrency, toAccount, summary, sourceText.
Leave out a key the message says nothing about. Reply {"transactions":[]} when there is no transaction.
institution is required whenever the text names an account or a sender, such as cash or momo.
counterparty is the shop or person paid or paying, and summary names them.
Example text: Taxi to town 45 momo
Example reply: {"transactions":[{"amount":"45","direction":"debit","currency":"GHS","institution":"MoMo","summary":"Taxi to town","sourceText":"Taxi to town 45 momo"}]}
Example text: GCB: GHS 12.35 was spent at MELCOM ADABRAKA. Bal GHS 90.10.
Example reply: {"transactions":[{"amount":"12.35","direction":"debit","currency":"GHS","balanceAfter":"90.10","institution":"GCB","counterparty":"MELCOM ADABRAKA","summary":"Purchase at MELCOM ADABRAKA","sourceText":"GCB: GHS 12.35 was spent at MELCOM ADABRAKA. Bal GHS 90.10."}]}
Example text: Completed Sold 500.0000 USDT Amount 6,225.00 GHS Price 12.45 GHS Order No. 2100000000000000002 Payment Method MoMo
Example reply: {"transactions":[{"amount":"500.0000","direction":"debit","currency":"USDT","toAmount":"6225.00","toCurrency":"GHS","toAccount":"MoMo","institution":"Bybit","transactionId":"2100000000000000002","summary":"Sold USDT","sourceText":"Completed Sold 500.0000 USDT Amount 6,225.00 GHS Price 12.45 GHS Order No. 2100000000000000002 Payment Method MoMo"}]}`;

const promptFor = (text: string): string =>
  `${EXTRACTION_PROMPT}\n\n${REPLY_FORMAT}\n\nText:\n${text}`;

/** Runs whichever model the phone has built in. */
export const extractWithOnDeviceModel = async (
  text: string
): Promise<ModelExtractedTransaction[]> => {
  // Apple's model returns typed values; Gemini Nano is asked for JSON.
  if (!repliesInText()) {
    return await extractTransactionsOnDevice(text);
  }
  if (text.length > MAX_PROMPTED_CHARACTERS) {
    throw Object.assign(new Error("The text is too long"), {
      code: CAPTURE_ERROR_CODES.inputTooLong,
    });
  }
  return parseModelReply(await generateTextOnDevice(promptFor(text)));
};
