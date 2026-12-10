import assert from "node:assert/strict";
import test from "node:test";
import {
  paidServicePlan,
  servicePlanAvailable,
  storeKitSandboxProduct,
} from "../src/lib/service-purchase-session.ts";

test("new live storage is available only in explicit current-platform server readiness", () => {
  assert.equal(
    servicePlanAvailable({ checkout_environment: "store" }, "ios", "storage_2"),
    false,
  );
  assert.equal(
    servicePlanAvailable(
      {
        checkout_environment: "store",
        purchase_plan_ids: { ios: ["storage_2"] },
      },
      "ios",
      "storage_2",
    ),
    true,
  );
  assert.equal(
    servicePlanAvailable(
      {
        checkout_environment: "store",
        purchase_plan_ids: { ios: ["storage_2"] },
      },
      "web",
      "storage_2",
    ),
    false,
  );
  assert.equal(
    servicePlanAvailable(
      { checkout_environment: "store", purchase_plan_ids: { ios: [] } },
      "ios",
      "storage_10",
    ),
    false,
  );
  assert.equal(
    servicePlanAvailable(
      {
        checkout_environment: "store",
        purchase_plan_ids: { ios: ["creator"] },
      },
      "ios",
      "creator",
    ),
    false,
  );
});

test("legacy storage readiness and isolated sandbox readiness are preserved", () => {
  assert.equal(
    servicePlanAvailable(
      { checkout_environment: "store" },
      "web",
      "storage_10",
    ),
    true,
  );
  assert.equal(
    servicePlanAvailable(
      { checkout_environment: "store" },
      "android",
      "storage_50",
    ),
    true,
  );
  assert.equal(
    servicePlanAvailable(
      { checkout_environment: "storekit_sandbox" },
      "ios",
      "storage_2",
    ),
    true,
  );
  assert.equal(
    servicePlanAvailable(
      { checkout_environment: "test_store" },
      "web",
      "storage_2",
    ),
    true,
  );
  assert.equal(
    servicePlanAvailable(
      { checkout_environment: "test_store" },
      "web",
      "storage_10",
    ),
    false,
  );
});

test("real 2 GiB accepts exact mapped products but never repurposes reserved sandbox identifiers", () => {
  const live = "ziipa_storage_2_live_monthly";
  assert.equal(
    paidServicePlan({ [live]: "storage_2" }, live, "store"),
    "storage_2",
  );
  for (const reserved of [storeKitSandboxProduct, "ziipa_storage_2_monthly"])
    assert.equal(
      paidServicePlan({ [reserved]: "storage_2" }, reserved, "store"),
      null,
    );
  assert.equal(paidServicePlan({}, live, "store"), null);
  assert.equal(paidServicePlan({ [live]: "free" }, live, "store"), null);
  assert.equal(
    paidServicePlan({ [live]: "storage_2" }, live, "storekit_sandbox"),
    null,
  );
});
