import express, { type Express, type NextFunction, type Request, type Response } from "express";
import swaggerUi from "swagger-ui-express";
import { requireApiKey } from "./auth/middleware.js";
import { AppError } from "./errors.js";
import { bigintReplacer } from "./json.js";
import { openApiDocument } from "./openapi/document.js";
import { accountsRouter } from "./routes/accounts.js";
import { deliveriesRouter } from "./routes/deliveries.js";
import { eventsRouter } from "./routes/events.js";
import { holdsRouter } from "./routes/holds.js";
import { reconciliationsRouter, STATEMENT_BODY_LIMIT } from "./routes/reconciliations.js";
import { transactionsRouter, transfersRouter } from "./routes/transfers.js";
import { webhookEndpointsRouter } from "./routes/webhook-endpoints.js";

// createApp() builds the Express app but does NOT start listening.
// That split lets tests call the API in-memory without opening a real port.
export function createApp(): Express {
  const app = express();

  // Send BigInt money amounts as plain JSON numbers (see json.ts).
  app.set("json replacer", bigintReplacer);

  // Health check: load balancers and uptime monitors hit this
  // to decide whether the service is alive.
  app.get("/health", (_req, res) => {
    res.json({ status: "ok", uptimeSeconds: Math.round(process.uptime()) });
  });

  // API documentation, open to everyone: the machine-readable description,
  // and a web page made from it where requests can be tried out.
  app.get("/openapi.json", (_req, res) => {
    res.json(openApiDocument);
  });
  app.use("/docs", swaggerUi.serve, swaggerUi.setup(openApiDocument, { swaggerOptions: { persistAuthorization: true } }));

  // Everything below this line needs an API key. The key is checked before the
  // body is read, so strangers can't make us process their data.
  app.use(requireApiKey);
  // A bank statement can be much bigger than any other request, so only this
  // route accepts large bodies. Everything else keeps the small default limit.
  app.use("/reconciliations", express.json({ limit: STATEMENT_BODY_LIMIT }));
  app.use(express.json());

  app.use("/accounts", accountsRouter);
  app.use("/transfers", transfersRouter);
  app.use("/transactions", transactionsRouter);
  app.use("/holds", holdsRouter);
  app.use("/events", eventsRouter);
  app.use("/webhook-endpoints", webhookEndpointsRouter);
  app.use("/deliveries", deliveriesRouter);
  app.use("/reconciliations", reconciliationsRouter);

  // Unknown URL → 404
  app.use((req, res) => {
    res.status(404).json({ error: { code: "not_found", message: `No route ${req.method} ${req.path}` } });
  });

  // Error handler: turns any thrown error into a consistent JSON response.
  // Every error looks the same: { error: { code, message, details? } }
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.status).json({
        error: { code: err.code, message: err.message, details: err.details },
      });
      return;
    }
    // Malformed JSON in the request body
    if (err instanceof SyntaxError && "body" in err) {
      res.status(400).json({ error: { code: "invalid_json", message: "Request body is not valid JSON" } });
      return;
    }
    // A request body over the size limit
    if ((err as { type?: string }).type === "entity.too.large") {
      res.status(413).json({ error: { code: "body_too_large", message: "Request body is too large" } });
      return;
    }
    // Anything else is a bug on our side. Log it, but never leak internals to the client.
    console.error(err);
    res.status(500).json({ error: { code: "internal_error", message: "Something went wrong" } });
  });

  return app;
}
