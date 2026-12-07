// What the API sends BACK, described with Zod, the same way routes describe
// what they accept. These are only used for the OpenAPI document; the tests
// check real responses against them, so the docs can't quietly go out of date.
//
// strictObject = "no other fields". If someone adds a field to a response and
// forgets to document it, the tests fail.

import { z } from "zod";
import { EVENT_TYPES } from "../ledger/events.js";
import { ITEM_STATUSES } from "../reconciliation/service.js";

const Id = z.uuid();
const Time = z.iso.datetime(); // e.g. 2026-12-07T10:15:00.000Z
const Day = z.iso.date(); // e.g. 2026-12-07
// Money in the smallest unit (paise): 50000 means ₹500.00.
const Money = z.number().int().describe("Amount in the smallest unit: 50000 means ₹500.00").meta({ examples: [50000] });
const Text = z.string().nullable();

export const Health = z.strictObject({
  status: z.literal("ok"),
  uptimeSeconds: z.number().int(),
});

export const ErrorBody = z.strictObject({
  error: z.strictObject({
    code: z.string().describe("Short machine-readable code, e.g. insufficient_funds"),
    message: z.string(),
    details: z.unknown().optional().describe("Extra facts, e.g. which fields are wrong"),
  }),
});

export const Account = z.strictObject({
  id: Id,
  name: z.string().meta({ examples: ["Alice's wallet"] }),
  currency: z.string().meta({ examples: ["INR"] }),
  allowNegative: z.boolean(),
  balance: Money.describe("Sum of the account's entries"),
  availableBalance: Money.describe("Balance minus pending holds: what can be spent"),
  createdAt: Time,
});

export const Transaction = z.strictObject({
  id: Id,
  description: Text,
  reference: Text.describe("The bank's id for the payment, e.g. a UTR number"),
  createdAt: Time,
  entries: z.array(
    z.strictObject({
      accountId: Id,
      amount: Money.describe("+ money in, − money out; a transaction's entries sum to 0"),
    }),
  ),
});

export const Hold = z.strictObject({
  id: Id,
  fromAccountId: Id,
  toAccountId: Id,
  amount: Money.describe("How much is reserved"),
  capturedAmount: Money.nullable().describe("How much was charged, once captured"),
  status: z.enum(["pending", "captured", "voided"]),
  description: Text,
  transactionId: Id.nullable().describe("The ledger transaction made on capture"),
  createdAt: Time,
  resolvedAt: Time.nullable(),
});

export const Event = z.strictObject({
  id: Id.describe("Stable: webhook receivers use it to ignore duplicates"),
  sequence: z.number().int().describe("Ever-increasing: gives events an order"),
  type: z.enum(EVENT_TYPES),
  data: z.union([Transaction, Hold]).describe("transfer.* events carry a Transaction, hold.* events a Hold"),
  createdAt: Time,
});

export const EventPage = z.strictObject({
  data: z.array(Event),
  nextBefore: z.number().int().nullable().describe("Pass as ?before= for the next, older page"),
});

const endpointFields = {
  id: Id,
  url: z.string(),
  eventTypes: z.array(z.enum(EVENT_TYPES)),
  description: Text,
  status: z.enum(["enabled", "disabled"]),
  createdAt: Time,
  updatedAt: Time,
};
export const WebhookEndpoint = z.strictObject(endpointFields);
export const WebhookEndpointWithSecret = z.strictObject({
  ...endpointFields,
  secret: z.string().describe("Shown only now. Used to check the Ledgerline-Signature header"),
});
export const WebhookEndpointList = z.strictObject({ data: z.array(WebhookEndpoint) });

const deliveryFields = {
  id: Id,
  eventId: Id,
  eventType: z.enum(EVENT_TYPES),
  endpointId: Id,
  status: z.enum(["pending", "delivered", "dead"]),
  attempts: z.number().int(),
  nextAttemptAt: Time.nullable().describe("When it will be tried next (pending only)"),
  responseStatus: z.number().int().nullable().describe("HTTP status from the latest try"),
  error: Text.describe("What went wrong on the latest try"),
  createdAt: Time,
  finishedAt: Time.nullable(),
};
export const Delivery = z.strictObject(deliveryFields);
export const DeliveryWithAttempts = z.strictObject({
  ...deliveryFields,
  attemptLog: z.array(
    z.strictObject({
      attempt: z.number().int(),
      responseStatus: z.number().int().nullable(),
      error: Text,
      createdAt: Time,
    }),
  ),
});
export const DeliveryList = z.strictObject({ data: z.array(Delivery) });

export const Reconciliation = z.strictObject({
  id: Id,
  accountId: Id,
  periodStart: Day,
  periodEnd: Day,
  timeZone: z.string(),
  statementLines: z.number().int(),
  counts: z.strictObject({
    matched: z.number().int(),
    amountDiffers: z.number().int(),
    missingInLedger: z.number().int(),
    missingAtBank: z.number().int(),
  }),
  totals: z.strictObject({
    statement: Money,
    ledger: Money.describe("Entries dated inside the period, at upload time"),
    difference: Money.describe("statement − ledger"),
  }),
  reconciled: z.boolean().describe("True when every line and entry paired with equal amounts"),
  createdAt: Time,
});

export const ReconciliationItem = z.strictObject({
  id: z.number().int().describe("Pass as ?after= to page"),
  status: z.enum(ITEM_STATUSES),
  method: z.enum(["reference", "amount_and_date"]).nullable(),
  statementLine: z
    .strictObject({
      lineNumber: z.number().int(),
      date: Day,
      reference: Text,
      description: Text,
      amount: Money,
    })
    .nullable(),
  entry: z
    .strictObject({
      id: z.number().int(),
      transactionId: Id,
      date: Day,
      reference: Text,
      description: Text,
      amount: Money,
    })
    .nullable(),
  difference: Money.nullable().describe("Bank minus ledger, when both sides are present"),
});

export const ReconciliationItemPage = z.strictObject({
  data: z.array(ReconciliationItem),
  nextAfter: z.number().int().nullable(),
});
