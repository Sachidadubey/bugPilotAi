// Razorpay secret validation.
// Checked at startup (src/server.js) and again on every payment request that verifies a signature, so a
// misconfigured process cannot verify with an empty, weak, or reused key. Error messages name the variable
// and the rule. They never include a secret value.
//
// These minimum lengths are this project's policy. Razorpay's documentation does not state a length or
// format for either secret. The checkout key secret is issued by Razorpay. The webhook secret is chosen by
// the merchant, so it is held to the stricter minimum.
import ApiError from "../utils/ApiError.js";
import logger   from "./logger.js";

export const MIN_CHECKOUT_KEY_SECRET_LENGTH = 20;
export const MIN_WEBHOOK_SECRET_LENGTH      = 32;

// Returns what is wrong with one variable, or null when it is acceptable.
const problemWith = (name, minLength, value) => {
  if (typeof value !== "string") return `${name} is missing`;
  if (value.trim().length === 0) return `${name} is empty`;
  if (value !== value.trim()) return `${name} has leading or trailing whitespace`;
  if (value.length < minLength) return `${name} must be at least ${minLength} characters`;
  return null;
};

// Throws when a secret is unusable, or when the two secrets are the same. Every problem is listed at once.
// Returns both secrets otherwise.
export const validatePaymentSecrets = (env = process.env) => {
  const keySecret     = env.RAZORPAY_KEY_SECRET;
  const webhookSecret = env.RAZORPAY_WEBHOOK_SECRET;

  const problems = [
    problemWith("RAZORPAY_KEY_SECRET", MIN_CHECKOUT_KEY_SECRET_LENGTH, keySecret),
    problemWith("RAZORPAY_WEBHOOK_SECRET", MIN_WEBHOOK_SECRET_LENGTH, webhookSecret),
  ].filter(Boolean);

  if (problems.length === 0 && keySecret === webhookSecret) {
    problems.push("RAZORPAY_WEBHOOK_SECRET must be different from RAZORPAY_KEY_SECRET");
  }

  if (problems.length > 0) {
    throw new Error(`Invalid payment configuration: ${problems.join("; ")}.`);
  }

  return { keySecret, webhookSecret };
};

// Request-time check. Logs the problem (variable names only) and answers 500 without detail.
export const getPaymentSecrets = () => {
  try {
    return validatePaymentSecrets(process.env);
  } catch (err) {
    logger.error(err.message);
    throw new ApiError(500, "Payment service is not configured");
  }
};
