// Makes, lists and switches off API keys.
//
//   npm run keys create "Shop A"           a key for a normal owner
//   npm run keys create-operator "Bank"    a key for an owner who runs Ledgerline
//   npm run keys list
//   npm run keys revoke <key id>
//
// This is a script and not an API route on purpose: making keys needs access
// to the database itself, so nobody can make one over the internet.

import { createKey, listKeys, revokeKey } from "../src/auth/keys.js";
import { pool } from "../src/db.js";
import { AppError } from "../src/errors.js";

const [command, argument] = process.argv.slice(2);

try {
  if ((command === "create" || command === "create-operator") && argument?.trim()) {
    const made = await createKey(argument.trim(), { operator: command === "create-operator" });
    console.log(`Owner:  ${made.owner.name}${made.owner.isOperator ? " (operator)" : ""}`);
    console.log(`Key id: ${made.keyId}`);
    console.log(`Key:    ${made.key}`);
    console.log("Save the key now. It can't be shown again.");
  } else if (command === "list") {
    console.table(await listKeys());
  } else if (command === "revoke" && argument) {
    await revokeKey(argument);
    console.log("This key no longer works.");
  } else {
    console.log('Use: npm run keys create "Name" | create-operator "Name" | list | revoke <key id>');
    process.exitCode = 1;
  }
} catch (err) {
  if (!(err instanceof AppError)) throw err;
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
