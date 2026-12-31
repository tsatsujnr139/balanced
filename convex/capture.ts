import { ConvexError, v } from "convex/values";

import { action } from "./_generated/server";
import { requestStructured } from "./lib/capture/chat";
import { EXTRACTION_PROMPT, readModelTransactions } from "./lib/capture/model";

/**
 * Cloud fallback for transaction notifications the pattern parser and the
 * on-device model couldn't read (OpenCode pay-as-you-go by default; see lib/capture/chat).
 */

const MAX_INPUT_CHARACTERS = 12_000;

// Strict schemas need every property listed as required; null means "not printed".
const OPTIONAL_STRING = { type: ["string", "null"] } as const;

const RESPONSE_SCHEMA = {
  additionalProperties: false,
  properties: {
    transactions: {
      items: {
        additionalProperties: false,
        properties: {
          amount: { type: "string" },
          balanceAfter: OPTIONAL_STRING,
          counterparty: OPTIONAL_STRING,
          currency: OPTIONAL_STRING,
          direction: { enum: ["debit", "credit"], type: "string" },
          fee: OPTIONAL_STRING,
          institution: OPTIONAL_STRING,
          occurredAt: OPTIONAL_STRING,
          reference: OPTIONAL_STRING,
          sourceText: OPTIONAL_STRING,
          summary: OPTIONAL_STRING,
          transactionId: OPTIONAL_STRING,
          toAmount: OPTIONAL_STRING,
          toCurrency: OPTIONAL_STRING,
          toAccount: OPTIONAL_STRING,
        },
        required: [
          "amount",
          "balanceAfter",
          "counterparty",
          "currency",
          "direction",
          "fee",
          "institution",
          "occurredAt",
          "reference",
          "sourceText",
          "summary",
          "transactionId",
          "toAmount",
          "toCurrency",
          "toAccount",
        ],
        type: "object",
      },
      type: "array",
    },
  },
  required: ["transactions"],
  type: "object",
} as const;

export const extractTransactions = action({
  args: { text: v.string() },
  handler: async (ctx, args) => {
    const text = args.text.trim();
    if (!text) {
      return { model: "", transactions: [] };
    }
    if (text.length > MAX_INPUT_CHARACTERS) {
      throw new ConvexError({
        code: "CLOUD_MODEL_INPUT_TOO_LONG",
        message: `Text must be at most ${MAX_INPUT_CHARACTERS} characters`,
      });
    }
    const { model, result } = await requestStructured(ctx, {
      parse: readModelTransactions,
      schema: RESPONSE_SCHEMA,
      schemaName: "transaction_extraction",
      system: EXTRACTION_PROMPT,
      user: text,
    });
    return { model, transactions: result };
  },
});
