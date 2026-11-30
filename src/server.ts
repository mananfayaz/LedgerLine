import { createApp } from "./app.js";
import { config } from "./config.js";

// Entry point: the only file that actually opens a network port.
const app = createApp();

app.listen(config.port, () => {
  console.log(`Ledgerline API listening on http://localhost:${config.port}`);
});
