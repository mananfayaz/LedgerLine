// Signing: proves a message came from us and wasn't changed on the way.
//
// We mix the secret, the time and the message into one long code (HMAC-SHA256).
// Only someone who knows the secret can make the right code, and changing even
// one letter of the message gives a different code.

import { createHmac, timingSafeEqual } from "node:crypto";

const codeFor = (secret: string, timestamp: number, body: string) =>
  createHmac("sha256", secret).update(`${timestamp}.${body}`).digest();

// Makes the header value, e.g. "t=1796000000,v1=5f8a..."
// `v1` is the version, so we could add a newer method later.
export function sign(secret: string, body: string, timestamp: number): string {
  return `t=${timestamp},v1=${codeFor(secret, timestamp, body).toString("hex")}`;
}

// What a RECEIVER does. `body` must be the exact text received: parsing it and
// turning it back into text could change spaces and break the match.
export function verifySignature(
  secret: string,
  header: string,
  body: string,
  opts: { now?: number; toleranceSeconds?: number } = {},
): boolean {
  const { now = Math.floor(Date.now() / 1000), toleranceSeconds = 300 } = opts;
  const match = /^t=([0-9]{1,12}),v1=([0-9a-f]{64})$/.exec(header);
  if (!match) return false;

  // An old time means someone may be re-sending a message they captured earlier.
  const timestamp = Number(match[1]);
  if (Math.abs(now - timestamp) > toleranceSeconds) return false;

  // timingSafeEqual always takes equally long, so an attacker can't work out
  // the code bit by bit by measuring how fast we say no.
  return timingSafeEqual(Buffer.from(match[2]!, "hex"), codeFor(secret, timestamp, body));
}
