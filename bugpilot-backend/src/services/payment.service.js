import Payment from "../models/payment.model.js";
import User    from "../models/user.model.js";
import ApiError from "../utils/ApiError.js";
import logger   from "../config/logger.js";
import { getRazorpay } from "../config/razorpay.js";
import { getPaymentSecrets } from "../config/paymentSecrets.js";
import { verifyHmacSha256Hex } from "../utils/signature.js";
import { sendMail } from "../config/email.js";
import { proActivationTemplate } from "../utils/emailTemplates.js";






// ── Create external order (for mobile / kotlin / external apps) ─────────────

export const createExternalOrder = async (amount, userId) => {

  if (!amount || !userId) {
    throw new ApiError(400, "amount and userId are required");
  }

  // const user = await User.findById(userId);

  // if (!user) {
  //   throw new ApiError(404, "User not found");
  // }

  const razorpay = getRazorpay();

  const order = await razorpay.orders.create({
    amount: amount * 100, // convert to paise
    currency: "INR",
    notes: {
      userId: userId.toString(),
      source: "external",
    },
  });

  // optional DB save
  await Payment.create({
    userId,
    orderId: order.id,
    amount: amount * 100,
    status: "created",
    plan: "external",
  });

  return {
    orderId: order.id,
    amount: order.amount / 100, // convert back to INR
  };
};
  



// ── Plan config ───────────────────────────────────────────────────────────────
const PLANS = {
  pro: {
    amount:      49900,   // ₹499 in paise
    currency:    "INR",
    description: "BugPilot AI — Pro Plan (1 Month)",
    durationDays: 30,
  },
};

// ── Create Razorpay order ─────────────────────────────────────────────────────
export const createOrderService = async (userId, { plan }) => {
  const planConfig = PLANS[plan];
  if (!planConfig) throw new ApiError(400, "Invalid plan");

  const user = await User.findById(userId);
  if (!user) throw new ApiError(404, "User not found");

  if (user.subscription === "pro") {
    throw new ApiError(400, "You are already on the Pro plan");
  }

  const razorpay = getRazorpay();

  const order = await razorpay.orders.create({
    amount:   planConfig.amount,
    currency: planConfig.currency,
    notes: {
      userId: userId.toString(),
      plan,
    },
  });

  // Save order in DB — status: created
  await Payment.create({
    userId,
    orderId: order.id,
    plan,
    amount:  planConfig.amount,
    status:  "created",
  });

  return {
    orderId:     order.id,
    amount:      planConfig.amount,
    currency:    planConfig.currency,
    description: planConfig.description,
    keyId:       process.env.RAZORPAY_KEY_ID,
    user: {
      name:  user.name,
      email: user.email,
    },
  };
};

// ── Verify payment + activate subscription ────────────────────────────────────
export const verifyPaymentService = async (userId, {
  razorpay_order_id,
  razorpay_payment_id,
  razorpay_signature,
}) => {
  // Step 1 — Verify signature
  // Razorpay signs: orderId + "|" + paymentId with the key secret
  const { keySecret } = getPaymentSecrets();
  const body      = `${razorpay_order_id}|${razorpay_payment_id}`;

  if (!verifyHmacSha256Hex(keySecret, body, razorpay_signature)) {
    throw new ApiError(400, "Payment verification failed — invalid signature");
  }

  // Step 2 — Find payment record
  const payment = await Payment.findOne({ orderId: razorpay_order_id, userId });
  if (!payment) throw new ApiError(404, "Payment record not found");
  if (payment.status === "paid") {
    throw new ApiError(400, "Payment already processed");
  }

  // Only subscription plans can be activated here (external orders use /verify-external)
  const planConfig = PLANS[payment.plan];
  if (!planConfig) {
    throw new ApiError(400, "This order is not a subscription payment");
  }

  // Step 3 — Update payment record. The "not paid" check and the update happen in one
  // atomic operation, so two concurrent verify calls cannot both activate the plan.
  const subscribedAt = new Date();
  const expiresAt    = new Date(
    subscribedAt.getTime() + planConfig.durationDays * 24 * 60 * 60 * 1000
  );

  const claimed = await Payment.findOneAndUpdate(
    { _id: payment._id, status: { $ne: "paid" } },
    {
      $set: {
        paymentId:    razorpay_payment_id,
        signature:    razorpay_signature,
        status:       "paid",
        subscribedAt,
        expiresAt,
      },
    },
    { new: true }
  );
  if (!claimed) {
    throw new ApiError(400, "Payment already processed");
  }

  // Step 4 — Upgrade user to pro
  const user = await User.findByIdAndUpdate(
    userId,
    { subscription: "pro" },
    { new: true }
  );

  // Step 5 — Send confirmation email
  await sendMail({
    to:      user.email,
    subject: "BugPilot AI — Pro plan activated!",
    html:    proActivationTemplate(user.name, expiresAt),
  }).catch((err) => logger.error(`Pro email failed: ${err.message}`));

  return {
    plan:        "pro",
    subscribedAt,
    expiresAt,
    paymentId:   razorpay_payment_id,
  };
};

// ── Webhook handler ───────────────────────────────────────────────────────────
export const handleWebhookService = async (rawBody, signature) => {
  // Verify the webhook signature over the exact bytes Razorpay signed. rawBody is the untouched Buffer from
  // the raw body parser (see src/app.js). It is never decoded before verification.
  const { webhookSecret } = getPaymentSecrets();

  if (!Buffer.isBuffer(rawBody) || !verifyHmacSha256Hex(webhookSecret, rawBody, signature)) {
    throw new ApiError(400, "Invalid webhook signature");
  }

  const event = JSON.parse(rawBody.toString("utf8"));
  logger.info(`Razorpay webhook: ${event.event}`);

  if (event.event === "payment.captured") {
    const orderId   = event.payload.payment.entity.order_id;
    const paymentId = event.payload.payment.entity.id;

    const payment = await Payment.findOne({ orderId });
    if (payment && payment.status !== "paid") {
      // PLANS has no entry for "external" orders; those are recorded as paid
      // but never activate a subscription.
      const planConfig = PLANS[payment.plan];

      payment.paymentId    = paymentId;
      payment.status       = "paid";
      payment.webhookEvent = event.event;
      if (planConfig) {
        payment.subscribedAt = new Date();
        payment.expiresAt    = new Date(
          Date.now() + planConfig.durationDays * 24 * 60 * 60 * 1000
        );
      }
      await payment.save();

      if (planConfig && payment.userId) {
        await User.findByIdAndUpdate(payment.userId, { subscription: "pro" });
        logger.info(`Pro activated via webhook for user: ${payment.userId}`);
      } else {
        logger.info(`Payment captured for non-subscription plan "${payment.plan}" (order ${orderId}); no subscription change`);
      }
    }
  }

  if (event.event === "payment.failed") {
    const orderId = event.payload.payment.entity.order_id;
    // Never downgrade a payment that is already paid (events can arrive out of order)
    await Payment.findOneAndUpdate(
      { orderId, status: { $ne: "paid" } },
      { status: "failed", webhookEvent: event.event }
    );
    logger.warn(`Payment failed for order: ${orderId}`);
  }

  return { received: true };
};

// ── Billing history ───────────────────────────────────────────────────────────
export const getBillingHistoryService = async (userId) => {
  const payments = await Payment.find({ userId })
    .sort({ createdAt: -1 })
    .select("-signature -webhookEvent -__v");

  return payments;
};

// ── Cancel / Downgrade to free ────────────────────────────────────────────────
export const cancelSubscriptionService = async (userId) => {
  const user = await User.findById(userId);
  if (!user) throw new ApiError(404, "User not found");

  if (user.subscription === "free") {
    throw new ApiError(400, "You are already on the free plan");
  }

  // Downgrade — no refund logic (add if needed)
  await User.findByIdAndUpdate(userId, { subscription: "free" });

  logger.info(`User ${userId} downgraded to free`);
};


// verify external payment (for mobile apps or other clients) ─────────────────────

export const verifyExternalService = async ({ orderId, paymentId, signature }) => {
  const { keySecret } = getPaymentSecrets();
  const body = `${orderId}|${paymentId}`;

  if (!verifyHmacSha256Hex(keySecret, body, signature)) {
    throw new ApiError(400, "Invalid signature — payment verified nahi hua");
  }

  return { orderId, paymentId };
};
