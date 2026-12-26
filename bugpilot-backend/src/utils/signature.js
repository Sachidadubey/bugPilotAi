// Verification of Razorpay HMAC-SHA256 signatures.
import crypto from "crypto";

// Razorpay sends an HMAC-SHA256 digest as 64 hexadecimal characters. Letter case does not change the
// digest bytes, so uppercase and lowercase are both accepted. The format check is exact: no prefix,
// no surrounding whitespace, no other encoding.
const SHA256_HEX = /^[0-9a-fA-F]{64}$/;

// True only when `received` is the HMAC-SHA256 of `message` under `secret`.
// `message` is a string (hashed as UTF-8) or a Buffer (hashed as the exact bytes it holds).
// Both digests are decoded to 32 raw bytes before the constant-time comparison, so letter case cannot
// change the result.
export const verifyHmacSha256Hex = (secret, message, received) => {
  if (typeof received !== "string" || !SHA256_HEX.test(received)) return false;

  const expected = crypto.createHmac("sha256", secret).update(message).digest(); // 32 bytes
  const actual   = Buffer.from(received, "hex");                                 // 32 bytes
  return crypto.timingSafeEqual(expected, actual);
};
