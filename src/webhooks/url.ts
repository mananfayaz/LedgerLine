// Decides whether a webhook URL is safe for our server to call.
//
// Why this matters: whoever signs up picks the URL, and OUR server calls it.
// Without a check, someone could enter an address inside our own network
// (a database, an admin page) and use our server to reach it. This attack is
// called SSRF (server-side request forgery).
//
// This checks the URL as written. A normal-looking name can still POINT to a
// private address, so send.ts checks the real address too.

import { BlockList, isIP } from "node:net";

const privateAddresses = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], // "this machine"
  ["10.0.0.0", 8], // private network
  ["100.64.0.0", 10], // shared by internet providers
  ["127.0.0.0", 8], // this machine
  ["169.254.0.0", 16], // cloud metadata services (can leak server passwords)
  ["172.16.0.0", 12], // private network
  ["192.0.0.0", 24], // reserved
  ["192.168.0.0", 16], // private network
  ["198.18.0.0", 15], // network testing
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved
] as const) {
  privateAddresses.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["::", 128], // "this machine"
  ["::1", 128], // this machine
  ["64:ff9b::", 96], // IPv4 addresses hidden inside IPv6
  ["fc00::", 7], // private network
  ["fe80::", 10], // local link
  ["ff00::", 8], // multicast
] as const) {
  privateAddresses.addSubnet(address, prefix, "ipv6");
}

export function isPrivateAddress(ip: string): boolean {
  return privateAddresses.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4");
}

// The host without the [ ] around IPv6 and without dots at the end ("localhost.").
export const hostOf = (url: URL) =>
  url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");

// Is this name just another way to say "this machine"?
export const isLocalName = (host: string) =>
  host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "::1";

// Returns what is wrong with the URL, or null if it is fine.
// `allowLocal` is for development only: it lets you test against your own machine.
export function webhookUrlProblem(text: string, allowLocal: boolean): string | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "Must be a full URL like https://example.com/webhooks";
  }

  if (url.username || url.password) return "Must not contain a username or password";
  if (url.hash) return "Must not contain a # part";

  // URL() already tidies odd spellings: https://0x7f.1 becomes 127.0.0.1.
  const host = hostOf(url);
  const isThisMachine = isLocalName(host);

  if (allowLocal && isThisMachine && (url.protocol === "http:" || url.protocol === "https:")) {
    return null;
  }

  // https keeps payment data unreadable while it travels.
  if (url.protocol !== "https:") return "Must use https";
  if (isThisMachine || (isIP(host) !== 0 && isPrivateAddress(host))) {
    return "Must be a public address";
  }
  return null;
}
