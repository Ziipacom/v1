import assert from "node:assert/strict";
import test from "node:test";
import { assertWalletIntent } from "../src/lib/wallet-readiness.ts";
import { parseWalletPreference, type Intent } from "../src/lib/wallet-types.ts";

const contract = "0x" + "1".repeat(40),
  treasury = "0x" + "2".repeat(40),
  user = "0x" + "3".repeat(40);
const token = "0x" + "4".repeat(40),
  zero = "0x" + "0".repeat(40);
const word = (x: string) => x.slice(2).padStart(64, "0");
const intent = {
  kind: "tip",
  chain_id: 11155111,
  summary: {
    service_fee_units: "100",
    total_units: "10100",
    principal_units: "10000",
    service_fee_rate: "100",
    service_fee_asset: zero,
    sender: user,
    service_fee_recipient: treasury,
    review_contract: contract,
    recipient: user,
    curator_bps: 0,
    curator: zero,
  },
  transaction: {
    chainId: "0xaa36a7",
    from: user,
    to: contract,
    value: "0x2774",
    data: "0x0443c853" + word(user) + word(zero) + word(zero) + word("0x2710"),
  },
} as unknown as Intent;
test("tip total, recipient, split, sender and network cannot change before signature", () => {
  const check = (value: Intent) => assertWalletIntent(value, false, "ios");
  check(intent);
  for (const bad of [
    { to: user },
    { value: "0x2710" },
    { from: treasury },
    { data: intent.transaction.data.slice(0, -1) + "1" },
  ]) {
    assert.throws(() =>
      check({ ...intent, transaction: { ...intent.transaction, ...bad } }),
    );
  }
  assert.throws(() =>
    check({
      ...intent,
      summary: { ...intent.summary, service_fee_units: "101" },
    }),
  );
});
test("a reward approval is scoped to the pool and the exact deposit plus fee", () => {
  const approval: Intent = {
    ...intent,
    kind: "reward_approve",
    summary: {
      ...intent.summary,
      service_fee_asset: token,
      token_address: token,
      amount_units: "10000",
      pool_contract: contract,
    },
    transaction: {
      ...intent.transaction,
      to: token,
      value: "0x0",
      data: "0x095ea7b3" + word(contract) + word("0x2774"),
    },
  };
  assertWalletIntent(approval, false, "android");
  for (const data of [
    "0x095ea7b3" + word(treasury) + word("0x2774"),
    "0x095ea7b3" + word(contract) + "f".repeat(64),
  ])
    assert.throws(() =>
      assertWalletIntent(
        { ...approval, transaction: { ...approval.transaction, data } },
        false,
        "android",
      ),
    );
});
test("wallet choice retains only a link ID and a recognized connection method", () => {
  const id = "12345678-abcd-abcd-abcd-123456789012";
  assert.deepEqual(
    parseWalletPreference(JSON.stringify({ id, method: "metamask", other: 5 })),
    { id, method: "metamask" },
  );
  assert.equal(
    parseWalletPreference(JSON.stringify({ id, method: "arbitrary:" })),
    null,
  );
  assert.equal(parseWalletPreference("bad"), null);
});
