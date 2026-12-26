// H6: Razorpay secret policy, signature verification over exact bytes, tampering, and the webhook route.
// Known-answer vectors come from RFC 4231 (published values) and from OpenSSL and Python, computed outside
// this code base. Service and route tests run against a real MongoDB (mongodb-memory-server). No test calls
// Razorpay, Resend, or any other network service: every path stops before any email is sent.
// The startup tests run src/server.js in a child process.
import "./helpers/payment-env.mjs";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { createServer } from "node:http";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import {
  validatePaymentSecrets,
  getPaymentSecrets,
  MIN_CHECKOUT_KEY_SECRET_LENGTH,
  MIN_WEBHOOK_SECRET_LENGTH,
} from "../src/config/paymentSecrets.js";
import { verifyHmacSha256Hex } from "../src/utils/signature.js";
import * as paymentSvc from "../src/services/payment.service.js";
import Payment from "../src/models/payment.model.js";
import User from "../src/models/user.model.js";
import app from "../src/app.js";

// Fixtures. The values are distinctive, so a leak into any output is easy to detect.
const KEY_SECRET     = "KEYSECRET-" + "k".repeat(30);     // 39 characters
const WEBHOOK_SECRET = "WEBHOOKSECRET-" + "w".repeat(32); // 46 characters
const SECRET_NAMES   = ["RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET"];
const VALID_ENV      = { RAZORPAY_KEY_SECRET: KEY_SECRET, RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET };

// Known answers, computed outside this code base.
// RFC 4231 test cases 1 and 2 (published values).
const RFC4231_CASE1 = {
  key: Buffer.alloc(20, 0x0b),
  data: "Hi There",
  digest: "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
};
const RFC4231_CASE2 = {
  key: "Jefe",
  data: "what do ya want for nothing?",
  digest: "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
};
// Checkout-shaped message. OpenSSL and Python agree on this digest.
const KAT_CHECKOUT = {
  key: "kat-checkout-key-secret-2026-x", // 30 characters
  message: "order_KAT01|pay_KAT01",
  digest: "db2a2d98b19c06c54af523c1ad3cf2f998cc5ed5981163d0341c8029e941048f",
};
// Webhook-shaped messages. The key is 42 characters.
const KAT_WEBHOOK_KEY = "kat-webhook-secret-with-32-plus-chars-2026";
const KAT_WEBHOOK_ASCII = {
  body: Buffer.from('{"event":"payment.captured","payload":{"payment":{"entity":{"id":"pay_KAT04","order_id":"order_KAT04"}}}}', "utf8"),
  digest: "d2a3b67a7de7fc33260348a871df77f31fbbf0caf057ecae0aac7201291627b2",
};
// Contains one 0xE9 byte, which is not valid UTF-8. 129 bytes in total.
const KAT_WEBHOOK_INVALID = {
  body: Buffer.concat([
    Buffer.from('{"event":"payment.captured","payload":{"payment":{"entity":{"id":"pay_KAT03","order_id":"order_KAT03","notes":{"city":"caf', "utf8"),
    Buffer.from([0xe9]),
    Buffer.from('"}}}}}', "utf8"),
  ]),
  digest: "db23226fc4220ea29655aae77cf4e1a44c857cb9ff71b84d78741283b84b54ac",
};

const sign = (secret, message) => crypto.createHmac("sha256", secret).update(message).digest("hex");
const checkoutSig = (orderId, paymentId, secret = KEY_SECRET) => sign(secret, `${orderId}|${paymentId}`);
// Builds a webhook body that contains a caller-supplied city value as raw bytes.
const webhookBytes = (orderId, paymentId, cityBytes = Buffer.from("Pune", "utf8")) =>
  Buffer.concat([
    Buffer.from(`{"event":"payment.captured","payload":{"payment":{"entity":{"id":"${paymentId}","order_id":"${orderId}","notes":{"city":"`, "utf8"),
    cityBytes,
    Buffer.from('"}}}}}', "utf8"),
  ]);
const seedPayment = (fields) => Payment.create({ amount: 1000, status: "created", ...fields });
const seedUser = () =>
  User.create({
    name: "H6 Test",
    email: `h6-${new mongoose.Types.ObjectId()}@example.com`,
    password: "password-123",
    isVerified: true,
  });

let mongod;
let server;
let webhookUrl;

before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  webhookUrl = `http://127.0.0.1:${server.address().port}/api/v1/payment/webhook`;
}, { timeout: 600000 });

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect().catch(() => {});
  if (mongod) await mongod.stop();
});

beforeEach(async () => {
  await Payment.deleteMany({});
  await User.deleteMany({});
});

// Runs fn with exactly the given Razorpay variables set (undefined removes one), then restores them.
async function withSecrets(values, fn) {
  const saved = Object.fromEntries(SECRET_NAMES.map((name) => [name, process.env[name]]));
  try {
    for (const name of SECRET_NAMES) {
      if (values[name] === undefined) delete process.env[name];
      else process.env[name] = values[name];
    }
    return await fn();
  } finally {
    for (const name of SECRET_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
}

const expectInvalid = (env, pattern) => {
  assert.throws(() => validatePaymentSecrets(env), (err) => {
    assert.match(err.message, /^Invalid payment configuration: /);
    assert.match(err.message, pattern);
    return true;
  });
};

const assertNoSecretIn = (message, ...values) => {
  for (const value of values) {
    assert.equal(message.includes(value), false, "a secret value appeared in an error message");
  }
};

// ── Secret policy ────────────────────────────────────────────────────────────

test("policy: the minimums are 20 characters for the checkout key secret and 32 for the webhook secret", () => {
  assert.equal(MIN_CHECKOUT_KEY_SECRET_LENGTH, 20);
  assert.equal(MIN_WEBHOOK_SECRET_LENGTH, 32);
});

test("policy: accepts a checkout key secret of exactly 20 characters and a webhook secret of exactly 32", () => {
  const key = "a".repeat(20);
  const hook = "b".repeat(32);
  const secrets = validatePaymentSecrets({ RAZORPAY_KEY_SECRET: key, RAZORPAY_WEBHOOK_SECRET: hook });
  assert.equal(secrets.keySecret, key);
  assert.equal(secrets.webhookSecret, hook);
});

test("policy: a checkout key secret of 19 characters is refused and the variable is named", () => {
  expectInvalid({ RAZORPAY_KEY_SECRET: "a".repeat(19), RAZORPAY_WEBHOOK_SECRET: "b".repeat(32) },
    /RAZORPAY_KEY_SECRET must be at least 20 characters/);
});

test("policy: a webhook secret of 31 characters is refused and the variable is named", () => {
  expectInvalid({ RAZORPAY_KEY_SECRET: "a".repeat(20), RAZORPAY_WEBHOOK_SECRET: "b".repeat(31) },
    /RAZORPAY_WEBHOOK_SECRET must be at least 32 characters/);
});

test("policy: a 24-character checkout key secret is accepted (the length observed for a Razorpay key secret)", () => {
  const secrets = validatePaymentSecrets({ RAZORPAY_KEY_SECRET: "a".repeat(24), RAZORPAY_WEBHOOK_SECRET: "b".repeat(32) });
  assert.equal(secrets.keySecret.length, 24);
});

test("policy: a missing key secret is refused and the variable is named", () => {
  expectInvalid({ RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET }, /RAZORPAY_KEY_SECRET is missing/);
});

test("policy: a missing webhook secret is refused and the variable is named", () => {
  expectInvalid({ RAZORPAY_KEY_SECRET: KEY_SECRET }, /RAZORPAY_WEBHOOK_SECRET is missing/);
});

test("policy: an empty secret is refused", () => {
  expectInvalid({ RAZORPAY_KEY_SECRET: "", RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET }, /RAZORPAY_KEY_SECRET is empty/);
});

test("policy: a whitespace-only secret is refused as empty", () => {
  expectInvalid({ RAZORPAY_KEY_SECRET: KEY_SECRET, RAZORPAY_WEBHOOK_SECRET: "                                " },
    /RAZORPAY_WEBHOOK_SECRET is empty/);
});

test("policy: leading or trailing whitespace is refused for each variable", () => {
  expectInvalid({ RAZORPAY_KEY_SECRET: " " + KEY_SECRET, RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET },
    /RAZORPAY_KEY_SECRET has leading or trailing whitespace/);
  expectInvalid({ RAZORPAY_KEY_SECRET: KEY_SECRET, RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET + "\n" },
    /RAZORPAY_WEBHOOK_SECRET has leading or trailing whitespace/);
});

test("policy: the two secrets must be different", () => {
  const same = "S".repeat(40);
  expectInvalid({ RAZORPAY_KEY_SECRET: same, RAZORPAY_WEBHOOK_SECRET: same },
    /RAZORPAY_WEBHOOK_SECRET must be different from RAZORPAY_KEY_SECRET/);
});

test("policy: every problem is reported in one error", () => {
  assert.throws(() => validatePaymentSecrets({}), (err) => {
    assert.match(err.message, /RAZORPAY_KEY_SECRET is missing/);
    assert.match(err.message, /RAZORPAY_WEBHOOK_SECRET is missing/);
    return true;
  });
});

test("policy: error messages never contain a secret value", () => {
  const key = "SHORTKEY-do-not-print-7f3a";
  const hook = " SHORTWH-do-not-print-91c2 ";
  assert.throws(() => validatePaymentSecrets({ RAZORPAY_KEY_SECRET: key, RAZORPAY_WEBHOOK_SECRET: hook }), (err) => {
    assertNoSecretIn(err.message, key, hook, key.trim(), hook.trim());
    return true;
  });
  const shared = "IDENTICAL-do-not-print-0d9e".padEnd(40, "x");
  assert.throws(() => validatePaymentSecrets({ RAZORPAY_KEY_SECRET: shared, RAZORPAY_WEBHOOK_SECRET: shared }), (err) => {
    assertNoSecretIn(err.message, shared);
    return true;
  });
});

test("request time: an invalid configuration answers 500 and does not name the value", async () => {
  await withSecrets({ RAZORPAY_KEY_SECRET: "short-key-value", RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET }, () => {
    assert.throws(() => getPaymentSecrets(), (err) => {
      assert.equal(err.statusCode, 500);
      assert.equal(err.message, "Payment service is not configured");
      assertNoSecretIn(err.message, "short-key-value", WEBHOOK_SECRET);
      return true;
    });
  });
});

test("request time: a valid configuration returns both secrets", async () => {
  await withSecrets(VALID_ENV, () => {
    const secrets = getPaymentSecrets();
    assert.equal(secrets.keySecret, KEY_SECRET);
    assert.equal(secrets.webhookSecret, WEBHOOK_SECRET);
  });
});

// ── Signature primitive: known answers ───────────────────────────────────────

test("known answer: RFC 4231 test case 1 (published digest) verifies", () => {
  assert.equal(verifyHmacSha256Hex(RFC4231_CASE1.key, RFC4231_CASE1.data, RFC4231_CASE1.digest), true);
});

test("known answer: RFC 4231 test case 2 (published digest) verifies", () => {
  assert.equal(verifyHmacSha256Hex(RFC4231_CASE2.key, RFC4231_CASE2.data, RFC4231_CASE2.digest), true);
});

test("known answer: a checkout-shaped message (order_id|payment_id) verifies against the independently computed digest", () => {
  assert.equal(verifyHmacSha256Hex(KAT_CHECKOUT.key, KAT_CHECKOUT.message, KAT_CHECKOUT.digest), true);
});

test("known answer: an ASCII webhook body verifies when hashed as its exact bytes", () => {
  assert.equal(verifyHmacSha256Hex(KAT_WEBHOOK_KEY, KAT_WEBHOOK_ASCII.body, KAT_WEBHOOK_ASCII.digest), true);
});

test("known answer: the invalid-UTF-8 webhook body verifies when hashed as its exact bytes", () => {
  assert.equal(KAT_WEBHOOK_INVALID.body.length, 129);
  assert.throws(() => new TextDecoder("utf-8", { fatal: true }).decode(KAT_WEBHOOK_INVALID.body),
    "the fixture must really be invalid UTF-8");
  assert.equal(verifyHmacSha256Hex(KAT_WEBHOOK_KEY, KAT_WEBHOOK_INVALID.body, KAT_WEBHOOK_INVALID.digest), true);
});

test("known answer: the same invalid-UTF-8 digest does NOT verify the body after decode and re-encode", () => {
  const decodedThenEncoded = Buffer.from(KAT_WEBHOOK_INVALID.body.toString("utf8"), "utf8");
  assert.notDeepEqual(decodedThenEncoded, KAT_WEBHOOK_INVALID.body, "decoding must change the bytes in this fixture");
  assert.equal(verifyHmacSha256Hex(KAT_WEBHOOK_KEY, decodedThenEncoded, KAT_WEBHOOK_INVALID.digest), false);
});

test("known answer: a one-character change to a published digest is refused", () => {
  const d = RFC4231_CASE1.digest;
  const changed = d.slice(0, -1) + (d.endsWith("0") ? "1" : "0");
  assert.equal(verifyHmacSha256Hex(RFC4231_CASE1.key, RFC4231_CASE1.data, changed), false);
});

test("known answer: a wrong key is refused", () => {
  assert.equal(verifyHmacSha256Hex("not-the-right-key-0000000000", KAT_CHECKOUT.message, KAT_CHECKOUT.digest), false);
});

// ── Signature primitive: hexadecimal case and format ─────────────────────────

test("hex case: a lowercase digest is accepted", () => {
  assert.equal(KAT_CHECKOUT.digest, KAT_CHECKOUT.digest.toLowerCase());
  assert.equal(verifyHmacSha256Hex(KAT_CHECKOUT.key, KAT_CHECKOUT.message, KAT_CHECKOUT.digest), true);
});

test("hex case: an uppercase digest of the same bytes is accepted", () => {
  assert.equal(verifyHmacSha256Hex(KAT_CHECKOUT.key, KAT_CHECKOUT.message, KAT_CHECKOUT.digest.toUpperCase()), true);
});

test("hex case: a mixed-case digest of the same bytes is accepted", () => {
  const mixed = KAT_CHECKOUT.digest.split("").map((c, i) => (i % 2 ? c.toUpperCase() : c)).join("");
  assert.notEqual(mixed, KAT_CHECKOUT.digest);
  assert.equal(verifyHmacSha256Hex(KAT_CHECKOUT.key, KAT_CHECKOUT.message, mixed), true);
});

test("hex case: letter case never changes the outcome for either a valid or an invalid digest", () => {
  const wrong = KAT_CHECKOUT.digest.slice(0, -1) + (KAT_CHECKOUT.digest.endsWith("0") ? "1" : "0");
  for (const candidate of [KAT_CHECKOUT.digest, wrong]) {
    const lower = verifyHmacSha256Hex(KAT_CHECKOUT.key, KAT_CHECKOUT.message, candidate.toLowerCase());
    const upper = verifyHmacSha256Hex(KAT_CHECKOUT.key, KAT_CHECKOUT.message, candidate.toUpperCase());
    assert.equal(lower, upper);
  }
});

test("hex format: a non-hexadecimal character is refused", () => {
  const bad = "g" + KAT_CHECKOUT.digest.slice(1);
  assert.equal(verifyHmacSha256Hex(KAT_CHECKOUT.key, KAT_CHECKOUT.message, bad), false);
});

test("hex format: 63 and 65 characters are refused", () => {
  assert.equal(verifyHmacSha256Hex(KAT_CHECKOUT.key, KAT_CHECKOUT.message, KAT_CHECKOUT.digest.slice(0, 63)), false);
  assert.equal(verifyHmacSha256Hex(KAT_CHECKOUT.key, KAT_CHECKOUT.message, KAT_CHECKOUT.digest + "0"), false);
});

test("hex format: surrounding whitespace, a trailing newline, and a 0x prefix are refused", () => {
  assert.equal(verifyHmacSha256Hex(KAT_CHECKOUT.key, KAT_CHECKOUT.message, " " + KAT_CHECKOUT.digest), false);
  assert.equal(verifyHmacSha256Hex(KAT_CHECKOUT.key, KAT_CHECKOUT.message, KAT_CHECKOUT.digest + "\n"), false);
  assert.equal(verifyHmacSha256Hex(KAT_CHECKOUT.key, KAT_CHECKOUT.message, "0x" + KAT_CHECKOUT.digest), false);
});

test("hex format: the base64 encoding of the same digest is refused", () => {
  const base64 = Buffer.from(KAT_CHECKOUT.digest, "hex").toString("base64");
  assert.equal(verifyHmacSha256Hex(KAT_CHECKOUT.key, KAT_CHECKOUT.message, base64), false);
});

test("hex format: non-string and empty values are refused without throwing", () => {
  for (const value of [undefined, null, 0, 12345, {}, [KAT_CHECKOUT.digest], Buffer.from(KAT_CHECKOUT.digest, "hex"), ""]) {
    assert.equal(verifyHmacSha256Hex(KAT_CHECKOUT.key, KAT_CHECKOUT.message, value), false, `value of type ${typeof value}`);
  }
});

test("constant-time path: crypto.timingSafeEqual runs only for a well-formed digest", () => {
  const original = crypto.timingSafeEqual;
  let calls = 0;
  crypto.timingSafeEqual = (a, b) => {
    calls += 1;
    return original(a, b);
  };
  try {
    verifyHmacSha256Hex(KAT_CHECKOUT.key, KAT_CHECKOUT.message, KAT_CHECKOUT.digest);
    assert.equal(calls, 1, "a well-formed digest must be compared with timingSafeEqual");
    verifyHmacSha256Hex(KAT_CHECKOUT.key, KAT_CHECKOUT.message, KAT_CHECKOUT.digest.slice(0, 63));
    assert.equal(calls, 1, "a malformed value must be refused before timingSafeEqual, which would throw");
  } finally {
    crypto.timingSafeEqual = original;
  }
});

// ── Checkout verification ────────────────────────────────────────────────────

test("checkout: a wrong signature is refused with 400 and the order is left unchanged", async () => {
  await withSecrets(VALID_ENV, async () => {
    const userId = new mongoose.Types.ObjectId();
    await seedPayment({ userId, orderId: "order_checkout_wrong", plan: "pro", amount: 49900 });
    await assert.rejects(
      paymentSvc.verifyPaymentService(userId, {
        razorpay_order_id: "order_checkout_wrong",
        razorpay_payment_id: "pay_checkout_wrong",
        razorpay_signature: "0".repeat(64),
      }),
      (err) => err.statusCode === 400 && /invalid signature/.test(err.message)
    );
    assert.equal((await Payment.findOne({ orderId: "order_checkout_wrong" })).status, "created");
  });
});

test("checkout: a signature of the wrong format is refused with 400, not a server error", async () => {
  await withSecrets(VALID_ENV, async () => {
    await assert.rejects(
      paymentSvc.verifyPaymentService(new mongoose.Types.ObjectId(), {
        razorpay_order_id: "order_checkout_short",
        razorpay_payment_id: "pay_checkout_short",
        razorpay_signature: "abc",
      }),
      (err) => err.statusCode === 400 && /invalid signature/.test(err.message)
    );
  });
});

test("checkout: a signature made with the webhook secret is refused", async () => {
  await withSecrets(VALID_ENV, async () => {
    const userId = new mongoose.Types.ObjectId();
    const orderId = "order_checkout_cross";
    await seedPayment({ userId, orderId, plan: "pro", amount: 49900 });
    await assert.rejects(
      paymentSvc.verifyPaymentService(userId, {
        razorpay_order_id: orderId,
        razorpay_payment_id: "pay_checkout_cross",
        razorpay_signature: checkoutSig(orderId, "pay_checkout_cross", WEBHOOK_SECRET),
      }),
      (err) => err.statusCode === 400 && /invalid signature/.test(err.message)
    );
    assert.equal((await Payment.findOne({ orderId })).status, "created");
  });
});

test("checkout: a valid lowercase signature passes the check (the external order then stops at the plan check)", async () => {
  await withSecrets(VALID_ENV, async () => {
    const userId = new mongoose.Types.ObjectId();
    const orderId = "order_checkout_valid";
    await seedPayment({ userId, orderId, plan: "external" });
    await assert.rejects(
      paymentSvc.verifyPaymentService(userId, {
        razorpay_order_id: orderId,
        razorpay_payment_id: "pay_checkout_valid",
        razorpay_signature: checkoutSig(orderId, "pay_checkout_valid"),
      }),
      (err) => err.statusCode === 400 && /not a subscription payment/.test(err.message)
    );
    assert.equal((await Payment.findOne({ orderId })).status, "created");
  });
});

test("checkout: a valid uppercase signature passes the check the same way", async () => {
  await withSecrets(VALID_ENV, async () => {
    const userId = new mongoose.Types.ObjectId();
    const orderId = "order_checkout_upper";
    await seedPayment({ userId, orderId, plan: "external" });
    await assert.rejects(
      paymentSvc.verifyPaymentService(userId, {
        razorpay_order_id: orderId,
        razorpay_payment_id: "pay_checkout_upper",
        razorpay_signature: checkoutSig(orderId, "pay_checkout_upper").toUpperCase(),
      }),
      (err) => err.statusCode === 400 && /not a subscription payment/.test(err.message)
    );
  });
});

test("checkout: a signature for one order does not verify another order (order tampering)", async () => {
  await withSecrets(VALID_ENV, async () => {
    const userId = new mongoose.Types.ObjectId();
    await seedPayment({ userId, orderId: "order_tamper_B", plan: "external" });
    await assert.rejects(
      paymentSvc.verifyPaymentService(userId, {
        razorpay_order_id: "order_tamper_B",
        razorpay_payment_id: "pay_tamper_X",
        razorpay_signature: checkoutSig("order_tamper_A", "pay_tamper_X"),
      }),
      (err) => err.statusCode === 400 && /invalid signature/.test(err.message)
    );
    assert.equal((await Payment.findOne({ orderId: "order_tamper_B" })).status, "created");
  });
});

test("checkout: a signature for one payment does not verify another payment (payment tampering)", async () => {
  await withSecrets(VALID_ENV, async () => {
    const userId = new mongoose.Types.ObjectId();
    await seedPayment({ userId, orderId: "order_tamper_pay", plan: "external" });
    await assert.rejects(
      paymentSvc.verifyPaymentService(userId, {
        razorpay_order_id: "order_tamper_pay",
        razorpay_payment_id: "pay_tamper_2",
        razorpay_signature: checkoutSig("order_tamper_pay", "pay_tamper_1"),
      }),
      (err) => err.statusCode === 400 && /invalid signature/.test(err.message)
    );
  });
});

test("checkout: a valid signature on another user's order is refused with 404", async () => {
  await withSecrets(VALID_ENV, async () => {
    const owner = new mongoose.Types.ObjectId();
    const other = new mongoose.Types.ObjectId();
    const orderId = "order_checkout_other_user";
    await seedPayment({ userId: owner, orderId, plan: "external" });
    await assert.rejects(
      paymentSvc.verifyPaymentService(other, {
        razorpay_order_id: orderId,
        razorpay_payment_id: "pay_checkout_other",
        razorpay_signature: checkoutSig(orderId, "pay_checkout_other"),
      }),
      (err) => err.statusCode === 404
    );
  });
});

test("checkout: a missing key secret is a server error, and the order is not touched", async () => {
  await withSecrets({ RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET }, async () => {
    const userId = new mongoose.Types.ObjectId();
    const orderId = "order_checkout_no_key";
    await seedPayment({ userId, orderId, plan: "pro", amount: 49900 });
    await assert.rejects(
      paymentSvc.verifyPaymentService(userId, {
        razorpay_order_id: orderId,
        razorpay_payment_id: "pay_checkout_no_key",
        razorpay_signature: checkoutSig(orderId, "pay_checkout_no_key"),
      }),
      (err) => err.statusCode === 500
    );
    assert.equal((await Payment.findOne({ orderId })).status, "created");
  });
});

// ── Webhook verification (service level, exact Buffer) ───────────────────────

test("webhook: an invalid signature is refused with 400 and nothing changes", async () => {
  await withSecrets(VALID_ENV, async () => {
    const orderId = "order_webhook_wrong";
    await seedPayment({ userId: new mongoose.Types.ObjectId(), orderId, plan: "external" });
    await assert.rejects(
      paymentSvc.handleWebhookService(webhookBytes(orderId, "pay_wh_wrong"), "f".repeat(64)),
      (err) => err.statusCode === 400 && /Invalid webhook signature/.test(err.message)
    );
    assert.equal((await Payment.findOne({ orderId })).status, "created");
  });
});

test("webhook: a missing signature header is refused with 400", async () => {
  await withSecrets(VALID_ENV, async () => {
    await assert.rejects(
      paymentSvc.handleWebhookService(webhookBytes("order_webhook_none", "pay_wh_none"), undefined),
      (err) => err.statusCode === 400
    );
  });
});

test("webhook: a signature made with the key secret is refused", async () => {
  await withSecrets(VALID_ENV, async () => {
    const body = webhookBytes("order_webhook_cross", "pay_wh_cross");
    await assert.rejects(
      paymentSvc.handleWebhookService(body, sign(KEY_SECRET, body)),
      (err) => err.statusCode === 400
    );
  });
});

test("webhook: a decoded string body is refused, because the verifier takes the exact Buffer", async () => {
  await withSecrets(VALID_ENV, async () => {
    const body = webhookBytes("order_webhook_string", "pay_wh_string");
    await assert.rejects(
      paymentSvc.handleWebhookService(body.toString("utf8"), sign(WEBHOOK_SECRET, body)),
      (err) => err.statusCode === 400 && /Invalid webhook signature/.test(err.message)
    );
  });
});

test("webhook: an undefined body is refused with 400, not a server error", async () => {
  await withSecrets(VALID_ENV, async () => {
    await assert.rejects(
      paymentSvc.handleWebhookService(undefined, "x".repeat(64)),
      (err) => err.statusCode === 400 && /Invalid webhook signature/.test(err.message)
    );
  });
});

test("webhook: a valid signature over the exact bytes marks an external order paid and changes no subscription", async () => {
  await withSecrets(VALID_ENV, async () => {
    const user = await seedUser();
    const orderId = "order_webhook_valid";
    await seedPayment({ userId: user._id, orderId, plan: "external" });
    const body = webhookBytes(orderId, "pay_wh_valid");

    const result = await paymentSvc.handleWebhookService(body, sign(WEBHOOK_SECRET, body));

    assert.deepEqual(result, { received: true });
    assert.equal((await Payment.findOne({ orderId })).status, "paid");
    assert.equal((await User.findById(user._id)).subscription, "free");
  });
});

test("webhook: a body tampered after signing is refused (body tampering)", async () => {
  await withSecrets(VALID_ENV, async () => {
    const orderId = "order_webhook_tamper";
    await seedPayment({ userId: new mongoose.Types.ObjectId(), orderId, plan: "external" });
    const signedBody = webhookBytes(orderId, "pay_wh_signed");
    const tamperedBody = webhookBytes(orderId, "pay_wh_tampered");
    await assert.rejects(
      paymentSvc.handleWebhookService(tamperedBody, sign(WEBHOOK_SECRET, signedBody)),
      (err) => err.statusCode === 400
    );
    assert.equal((await Payment.findOne({ orderId })).status, "created");
  });
});

test("webhook: a pretty-printed body does not verify a signature made over the compact body (exact bytes)", async () => {
  await withSecrets(VALID_ENV, async () => {
    const orderId = "order_webhook_whitespace";
    await seedPayment({ userId: new mongoose.Types.ObjectId(), orderId, plan: "external" });
    const compact = Buffer.from(JSON.stringify(JSON.parse(webhookBytes(orderId, "pay_wh_ws").toString("utf8"))), "utf8");
    const pretty = Buffer.from(JSON.stringify(JSON.parse(compact.toString("utf8")), null, 2), "utf8");
    assert.notDeepEqual(compact, pretty);
    await assert.rejects(
      paymentSvc.handleWebhookService(pretty, sign(WEBHOOK_SECRET, compact)),
      (err) => err.statusCode === 400
    );
  });
});

test("webhook: a missing webhook secret is a server error, and nothing changes", async () => {
  await withSecrets({ RAZORPAY_KEY_SECRET: KEY_SECRET }, async () => {
    const orderId = "order_webhook_no_secret";
    await seedPayment({ userId: new mongoose.Types.ObjectId(), orderId, plan: "external" });
    const body = webhookBytes(orderId, "pay_wh_no_secret");
    await assert.rejects(
      paymentSvc.handleWebhookService(body, sign(WEBHOOK_SECRET, body)),
      (err) => err.statusCode === 500
    );
    assert.equal((await Payment.findOne({ orderId })).status, "created");
  });
});

// ── Webhook route: real HTTP request, raw bytes, invalid UTF-8 ───────────────

const postWebhook = (bytes, headers = {}) =>
  fetch(webhookUrl, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: bytes,
  });

test("route: a body containing invalid UTF-8 is accepted when the signature covers the exact bytes", async () => {
  await withSecrets(VALID_ENV, async () => {
    const user = await seedUser();
    const orderId = "order_route_invalid_utf8";
    await seedPayment({ userId: user._id, orderId, plan: "external" });
    const body = webhookBytes(orderId, "pay_route_invalid_utf8", Buffer.from([0xe9]));
    assert.throws(() => new TextDecoder("utf-8", { fatal: true }).decode(body), "the body must be invalid UTF-8");

    const res = await postWebhook(body, { "x-razorpay-signature": sign(WEBHOOK_SECRET, body) });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.deepEqual(JSON.parse(text), { received: true });
    assert.equal((await Payment.findOne({ orderId })).status, "paid");
  });
});

test("route: a valid UTF-8 body with a multi-byte character is accepted", async () => {
  await withSecrets(VALID_ENV, async () => {
    const orderId = "order_route_utf8";
    await seedPayment({ userId: new mongoose.Types.ObjectId(), orderId, plan: "external" });
    const body = webhookBytes(orderId, "pay_route_utf8", Buffer.from("Zürich", "utf8"));
    const res = await postWebhook(body, { "x-razorpay-signature": sign(WEBHOOK_SECRET, body) });
    assert.equal(res.status, 200, await res.text());
    assert.equal((await Payment.findOne({ orderId })).status, "paid");
  });
});

test("route: a signature computed over the decoded-and-re-encoded text is refused (the server checks exact bytes)", async () => {
  await withSecrets(VALID_ENV, async () => {
    const orderId = "order_route_decoded_sig";
    await seedPayment({ userId: new mongoose.Types.ObjectId(), orderId, plan: "external" });
    const body = webhookBytes(orderId, "pay_route_decoded_sig", Buffer.from([0xe9]));
    const decodedVariant = Buffer.from(body.toString("utf8"), "utf8");
    const res = await postWebhook(body, { "x-razorpay-signature": sign(WEBHOOK_SECRET, decodedVariant) });
    assert.equal(res.status, 400);
    assert.equal((await Payment.findOne({ orderId })).status, "created");
  });
});

test("route: a body tampered after signing is refused with 400", async () => {
  await withSecrets(VALID_ENV, async () => {
    const orderId = "order_route_tamper";
    await seedPayment({ userId: new mongoose.Types.ObjectId(), orderId, plan: "external" });
    const signedBody = webhookBytes(orderId, "pay_route_signed");
    const tampered = webhookBytes(orderId, "pay_route_tampered");
    const res = await postWebhook(tampered, { "x-razorpay-signature": sign(WEBHOOK_SECRET, signedBody) });
    assert.equal(res.status, 400);
    assert.equal((await Payment.findOne({ orderId })).status, "created");
  });
});

test("route: a wrong signature is refused with 400, and a missing signature header too", async () => {
  await withSecrets(VALID_ENV, async () => {
    const orderId = "order_route_nosig";
    await seedPayment({ userId: new mongoose.Types.ObjectId(), orderId, plan: "external" });
    const body = webhookBytes(orderId, "pay_route_nosig");
    assert.equal((await postWebhook(body, { "x-razorpay-signature": "0".repeat(64) })).status, 400);
    assert.equal((await postWebhook(body)).status, 400);
    assert.equal((await Payment.findOne({ orderId })).status, "created");
  });
});

test("route: an uppercase hexadecimal signature header is accepted (same digest bytes)", async () => {
  await withSecrets(VALID_ENV, async () => {
    const orderId = "order_route_upper";
    await seedPayment({ userId: new mongoose.Types.ObjectId(), orderId, plan: "external" });
    const body = webhookBytes(orderId, "pay_route_upper");
    const res = await postWebhook(body, { "x-razorpay-signature": sign(WEBHOOK_SECRET, body).toUpperCase() });
    assert.equal(res.status, 200, await res.text());
    assert.equal((await Payment.findOne({ orderId })).status, "paid");
  });
});

test("route: a non-JSON content type does not reach verification as a Buffer, and is refused with 400", async () => {
  await withSecrets(VALID_ENV, async () => {
    const orderId = "order_route_text";
    await seedPayment({ userId: new mongoose.Types.ObjectId(), orderId, plan: "external" });
    const body = webhookBytes(orderId, "pay_route_text");
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "content-type": "text/plain", "x-razorpay-signature": sign(WEBHOOK_SECRET, body) },
      body,
    });
    assert.equal(res.status, 400);
    assert.equal((await Payment.findOne({ orderId })).status, "created");
  });
});

test("route: a missing webhook secret answers 500 and changes nothing", async () => {
  await withSecrets({ RAZORPAY_KEY_SECRET: KEY_SECRET }, async () => {
    const orderId = "order_route_no_secret";
    await seedPayment({ userId: new mongoose.Types.ObjectId(), orderId, plan: "external" });
    const body = webhookBytes(orderId, "pay_route_no_secret");
    const res = await postWebhook(body, { "x-razorpay-signature": sign(WEBHOOK_SECRET, body) });
    assert.equal(res.status, 500);
    assert.equal((await Payment.findOne({ orderId })).status, "created");
  });
});

// ── External verification ────────────────────────────────────────────────────

test("external: a valid signature returns the order and payment identifiers", async () => {
  await withSecrets(VALID_ENV, async () => {
    const result = await paymentSvc.verifyExternalService({
      orderId: "order_ext_valid",
      paymentId: "pay_ext_valid",
      signature: checkoutSig("order_ext_valid", "pay_ext_valid"),
    });
    assert.deepEqual(result, { orderId: "order_ext_valid", paymentId: "pay_ext_valid" });
  });
});

test("external: an uppercase valid signature is accepted the same way", async () => {
  await withSecrets(VALID_ENV, async () => {
    const result = await paymentSvc.verifyExternalService({
      orderId: "order_ext_upper",
      paymentId: "pay_ext_upper",
      signature: checkoutSig("order_ext_upper", "pay_ext_upper").toUpperCase(),
    });
    assert.deepEqual(result, { orderId: "order_ext_upper", paymentId: "pay_ext_upper" });
  });
});

test("external: an invalid signature is refused with 400", async () => {
  await withSecrets(VALID_ENV, async () => {
    await assert.rejects(
      paymentSvc.verifyExternalService({ orderId: "order_ext_bad", paymentId: "pay_ext_bad", signature: "0".repeat(64) }),
      (err) => err.statusCode === 400
    );
  });
});

test("external: a non-string signature is refused with 400", async () => {
  await withSecrets(VALID_ENV, async () => {
    await assert.rejects(
      paymentSvc.verifyExternalService({ orderId: "order_ext_obj", paymentId: "pay_ext_obj", signature: { a: 1 } }),
      (err) => err.statusCode === 400
    );
  });
});

test("external: a signature made with the webhook secret is refused", async () => {
  await withSecrets(VALID_ENV, async () => {
    await assert.rejects(
      paymentSvc.verifyExternalService({
        orderId: "order_ext_cross",
        paymentId: "pay_ext_cross",
        signature: checkoutSig("order_ext_cross", "pay_ext_cross", WEBHOOK_SECRET),
      }),
      (err) => err.statusCode === 400
    );
  });
});

test("external: a signature for one payment does not verify another (payment tampering)", async () => {
  await withSecrets(VALID_ENV, async () => {
    await assert.rejects(
      paymentSvc.verifyExternalService({
        orderId: "order_ext_tamper",
        paymentId: "pay_ext_2",
        signature: checkoutSig("order_ext_tamper", "pay_ext_1"),
      }),
      (err) => err.statusCode === 400
    );
  });
});

test("external: a signature for one order does not verify another (order tampering)", async () => {
  await withSecrets(VALID_ENV, async () => {
    await assert.rejects(
      paymentSvc.verifyExternalService({
        orderId: "order_ext_B",
        paymentId: "pay_ext_X",
        signature: checkoutSig("order_ext_A", "pay_ext_X"),
      }),
      (err) => err.statusCode === 400
    );
  });
});

test("external: a missing key secret is a server error", async () => {
  await withSecrets({ RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET }, async () => {
    await assert.rejects(
      paymentSvc.verifyExternalService({
        orderId: "order_ext_no_key",
        paymentId: "pay_ext_no_key",
        signature: checkoutSig("order_ext_no_key", "pay_ext_no_key"),
      }),
      (err) => err.statusCode === 500
    );
  });
});

// ── Startup (child process running src/server.js) ────────────────────────────

const SERVER_ENTRY = fileURLToPath(new URL("../src/server.js", import.meta.url));

// Starts src/server.js with exactly the given variables. It runs in a new empty folder, so dotenv cannot
// read the project's .env and quietly supply the secrets a test left out.
function startServerWith(vars) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bugpilot-startup-"));
  const env = { NODE_ENV: "production" };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  if (process.env.PATH) env.PATH = process.env.PATH;
  for (const [name, value] of Object.entries(vars)) {
    if (value !== undefined) env[name] = value;
  }
  try {
    const run = spawnSync(process.execPath, [SERVER_ENTRY], { cwd: dir, env, encoding: "utf8", timeout: 120000 });
    return { code: run.status, output: `${run.stdout ?? ""}${run.stderr ?? ""}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("startup: refuses to start when RAZORPAY_KEY_SECRET is missing, and names it", () => {
  const run = startServerWith({ RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET });
  assert.equal(run.code, 1);
  assert.match(run.output, /Invalid payment configuration: RAZORPAY_KEY_SECRET is missing/);
  assert.equal(run.output.includes(WEBHOOK_SECRET), false, "secret values must not be printed");
});

test("startup: refuses a checkout key secret of 19 characters, and does not print it", () => {
  const short = "KEY19-do-not-print-".padEnd(19, "z");
  assert.equal(short.length, 19);
  const run = startServerWith({ RAZORPAY_KEY_SECRET: short, RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET });
  assert.equal(run.code, 1);
  assert.match(run.output, /RAZORPAY_KEY_SECRET must be at least 20 characters/);
  assert.equal(run.output.includes(short), false);
});

test("startup: refuses a webhook secret of 31 characters, and does not print it", () => {
  const short = "WH31-do-not-print-".padEnd(31, "x");
  assert.equal(short.length, 31);
  const run = startServerWith({ RAZORPAY_KEY_SECRET: KEY_SECRET, RAZORPAY_WEBHOOK_SECRET: short });
  assert.equal(run.code, 1);
  assert.match(run.output, /RAZORPAY_WEBHOOK_SECRET must be at least 32 characters/);
  assert.equal(run.output.includes(short), false);
});

test("startup: refuses identical secrets, and does not print them", () => {
  const same = "SAME-do-not-print-" + "y".repeat(24);
  const run = startServerWith({ RAZORPAY_KEY_SECRET: same, RAZORPAY_WEBHOOK_SECRET: same });
  assert.equal(run.code, 1);
  assert.match(run.output, /RAZORPAY_WEBHOOK_SECRET must be different from RAZORPAY_KEY_SECRET/);
  assert.equal(run.output.includes(same), false);
});

test("startup: secrets at the exact minimums pass the check, and the process then stops at the database step", () => {
  const run = startServerWith({ RAZORPAY_KEY_SECRET: "k".repeat(20), RAZORPAY_WEBHOOK_SECRET: "w".repeat(32) });
  assert.doesNotMatch(run.output, /Invalid payment configuration/);
  assert.match(run.output, /MongoDB Error/);
  assert.equal(run.code, 1);
});
