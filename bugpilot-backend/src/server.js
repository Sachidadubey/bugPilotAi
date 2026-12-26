// ES module imports hoist hote hain, isliye dotenv ko
// sab se pehle load karne ka sahi tarika:
import { config } from "dotenv";
config();  // synchronous — yahan tak sab env loaded

import logger          from "./config/logger.js";
import connectDB       from "./config/db.js";
import { validatePaymentSecrets } from "./config/paymentSecrets.js";
import { connectRedis } from "./config/redis.js";
import { initGemini } from "./config/gemini.js";
import { initRazorpay } from "./config/razorpay.js";
import { checkExpiredSubscriptions } from "./jobs/subscription.job.js";
import { cleanTempFiles } from "./jobs/cleanup.job.js";
import app from "./app.js";


const startServer = async () => {
  // Configuration first: without valid payment secrets the server must not start. Setting exitCode
  // (instead of calling process.exit) lets the log line reach stdout before the process ends.
  try {
    validatePaymentSecrets();
  } catch (err) {
    logger.error(`Server startup failed: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  try {
    await connectDB();
    await connectRedis();
    initGemini(); // initialize gemini --
    initRazorpay(); // initialize razorpay --

    
    // Background jobs
    checkExpiredSubscriptions();
    setInterval(checkExpiredSubscriptions, 24 * 60 * 60 * 1000);

    cleanTempFiles();
    setInterval(cleanTempFiles, 60 * 60 * 1000);

    // Start server
    const PORT = process.env.PORT || 5000;
    app.listen(PORT, () => {
      logger.info(`Server running on port ${PORT} [${process.env.NODE_ENV}]`);
    });
  } catch (err) {
    logger.error(`Server startup failed: ${err.message}`);
    process.exit(1);
  }
};

startServer();