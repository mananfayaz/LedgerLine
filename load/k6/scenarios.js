// Load scenarios for k6. Run them through `npm run load -- <scenario>`, which
// prepares the database and the API first (see load/run.ts).
//
//   transfers  many users paying each other: top speed
//   hot        everyone paying from ONE account: the row lock at work
//   mix        70% balance checks, 20% transfers, 10% holds (create + capture)
//   retries    each payment sent 10 times at once with the same Idempotency-Key

import http from "k6/http";
import { check } from "k6";
import { Counter } from "k6/metrics";

const fx = JSON.parse(open("../fixture.json"));
const SCENARIO = __ENV.SCENARIO || "transfers";

// Payments that really moved money (replays and refusals not counted).
// load/run.ts compares this with the database afterwards.
const moneyMoved = new Counter("money_moved");
const refused = new Counter("refused");

// Which answers are normal in each scenario. Anything else counts as a failure.
// In "hot", running out of money (422) is the expected ending.
http.setResponseCallback(SCENARIO === "hot" ? http.expectedStatuses(200, 201, 422) : http.expectedStatuses(200, 201));

export const options = {
  scenarios: {
    [SCENARIO]: { executor: "constant-vus", vus: Number(__ENV.VUS || 50), duration: __ENV.DURATION || "30s" },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"], // fewer than 1% unexpected answers
    http_req_duration: ["p(95)<500"], // 95% of requests within half a second
    checks: ["rate>0.99"],
  },
};

const json = (key, extra = {}) => ({
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, ...extra },
});
const asOperator = (extra) => json(fx.operatorKey, extra);
const asShop = (extra) => json(fx.shopKey, extra);
const pick = (list) => list[Math.floor(Math.random() * list.length)];

function twoUsers() {
  const from = pick(fx.users);
  let to = pick(fx.users);
  while (to === from) to = pick(fx.users);
  return [from, to];
}

function pay(from, to, amount) {
  const res = http.post(
    `${fx.api}/transfers`,
    JSON.stringify({ fromAccountId: from, toAccountId: to, amount }),
    asOperator({ "Idempotency-Key": crypto.randomUUID() }),
    { tags: { name: "POST /transfers" } },
  );
  if (res.status === 201) moneyMoved.add(1);
  if (res.status === 422) refused.add(1);
  return res;
}

const scenarios = {
  transfers() {
    const [from, to] = twoUsers();
    check(pay(from, to, 100), { "transfer made": (r) => r.status === 201 });
  },

  hot() {
    // ₹1 at a time from an account holding ₹5,000. Exactly 5,000 may succeed.
    const res = pay(fx.hot, pick(fx.users), 100);
    check(res, { "paid, or refused for lack of money": (r) => r.status === 201 || r.status === 422 });
  },

  mix() {
    const roll = Math.random();
    if (roll < 0.7) {
      const res = http.get(`${fx.api}/accounts/${pick(fx.users)}`, asOperator(), { tags: { name: "GET /accounts/:id" } });
      check(res, { "balance read": (r) => r.status === 200 });
    } else if (roll < 0.9) {
      const [from, to] = twoUsers();
      check(pay(from, to, 100), { "transfer made": (r) => r.status === 201 });
    } else {
      // A user reserves ₹5 for a merchant; the merchant charges ₹3 of it.
      const hold = http.post(
        `${fx.api}/holds`,
        JSON.stringify({ fromAccountId: pick(fx.users), toAccountId: pick(fx.merchants), amount: 500 }),
        asOperator({ "Idempotency-Key": crypto.randomUUID() }),
        { tags: { name: "POST /holds" } },
      );
      if (!check(hold, { "hold made": (r) => r.status === 201 })) return;
      const capture = http.post(
        `${fx.api}/holds/${hold.json("id")}/capture`,
        JSON.stringify({ amount: 300 }),
        asShop({ "Idempotency-Key": crypto.randomUUID() }),
        { tags: { name: "POST /holds/:id/capture" } },
      );
      if (check(capture, { "hold captured": (r) => r.status === 200 })) moneyMoved.add(1);
    }
  },

  retries() {
    // A nervous client: the same payment, same key, 10 copies at once.
    const [from, to] = twoUsers();
    const params = asOperator({ "Idempotency-Key": crypto.randomUUID() });
    params.tags = { name: "POST /transfers (retried)" };
    const body = JSON.stringify({ fromAccountId: from, toAccountId: to, amount: 100 });
    const answers = http.batch(Array.from({ length: 10 }, () => ["POST", `${fx.api}/transfers`, body, params]));
    const ids = new Set(answers.map((r) => (r.status === 201 ? r.json("id") : null)));
    const replays = answers.filter((r) => r.headers["Idempotent-Replayed"] === "true").length;
    check(answers, {
      "all 10 got an answer": (list) => list.every((r) => r.status === 201),
      "all 10 got the SAME payment": () => ids.size === 1 && !ids.has(null),
      "9 of them were replays": () => replays === 9,
    });
    // Count the payments really made: 1 if idempotency works, more if it doesn't
    // (then the checks above fail too).
    moneyMoved.add([...ids].filter((id) => id !== null).length);
  },
};

export default function () {
  scenarios[SCENARIO]();
}
