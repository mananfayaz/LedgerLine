// A pretend shop that receives webhooks, for trying things out.
//
//   npm run receiver <secret from signing up>
//
// Sign up with the URL http://localhost:4000/hooks

import { createServer } from "node:http";
import { verifySignature } from "../src/webhooks/signature.js";

const PORT = 4000;
const secret = process.argv[2];
if (!secret) {
  console.error("Use: npm run receiver <secret from signing up>");
  process.exit(1);
}
const seen = new Set<string>(); // a real shop would keep this in its database

createServer((req, res) => {
  const parts: Buffer[] = [];
  req.on("data", (part: Buffer) => parts.push(part));
  req.on("end", () => {
    const body = Buffer.concat(parts).toString("utf8");

    // 1. Is it really from Ledgerline, and unchanged?
    if (!verifySignature(secret, String(req.headers["ledgerline-signature"] ?? ""), body)) {
      console.log("REFUSED: the signature is wrong");
      res.writeHead(400).end();
      return;
    }
    // 2. Have we already had this one?
    const event = JSON.parse(body) as { id: string; type: string; data: unknown };
    if (seen.has(event.id)) {
      console.log(`Already had ${event.id}, ignoring it`);
    } else {
      seen.add(event.id);
      console.log(`Received ${event.type}:`, event.data);
    }
    // 3. Say "got it".
    res.writeHead(200).end();
  });
}).listen(PORT, "127.0.0.1", () => console.log(`Pretend shop listening on http://localhost:${PORT}/hooks`));
