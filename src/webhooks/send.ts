// Sends one HTTP POST to a subscriber, carefully: we don't control the address.

import { lookup as dnsLookup } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { hostOf, isLocalName, isPrivateAddress, webhookUrlProblem } from "./url.js";

export interface SendResult {
  status: number | null; // the receiver's answer, or null if there was none
  error: string | null;
}

// Throws if a name points to a private address. We check the very address we
// are about to connect to. Checking first and connecting later would leave a
// gap in which the name could be switched to a different address.
export function makeSafeLookup(allowPrivate: boolean, lookup = dnsLookup): LookupFunction {
  return (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, "", 0);
      const blocked = !allowPrivate && addresses.some((a) => isPrivateAddress(a.address));
      if (blocked || addresses.length === 0) {
        return callback(new Error("The name points to a private address"), "", 0);
      }
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}

export async function sendWebhook(
  url: string,
  headers: Record<string, string>,
  body: string,
  opts: { allowLocal: boolean; timeoutMs: number },
): Promise<SendResult> {
  // Check again: the rules may have become stricter since this URL was saved.
  const problem = webhookUrlProblem(url, opts.allowLocal);
  if (problem) return { status: null, error: `Unsafe URL: ${problem}` };

  const target = new URL(url);
  const local = opts.allowLocal && isLocalName(hostOf(target));
  const send = target.protocol === "https:" ? httpsRequest : httpRequest;

  return new Promise((resolve) => {
    const signal = AbortSignal.timeout(opts.timeoutMs); // covers the whole exchange
    const req = send(
      target,
      {
        method: "POST",
        headers: { ...headers, "Content-Length": Buffer.byteLength(body) },
        agent: false, // a fresh connection every time, so every address is checked
        signal,
        ...(isIP(hostOf(target)) === 0 ? { lookup: makeSafeLookup(local) } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        // We only need the status. Reading the reply could mean reading gigabytes.
        res.destroy();
        // Redirects count as failures: they could lead to an unchecked address.
        const ok = status >= 200 && status < 300;
        resolve({ status, error: ok ? null : `Receiver answered ${status}` });
      },
    );
    req.on("error", (err) => {
      resolve({ status: null, error: signal.aborted ? "Receiver took too long" : err.message });
    });
    req.end(body);
  });
}
