import express from "express";
import cors from "cors";
import helmet from "helmet";
import compression from "compression";
import cookieParser from "cookie-parser";
import morgan from "morgan";
import rateLimit from "express-rate-limit";
// import mongoSanitize from "express-mongo-sanitize";// Prevent NoSQL injection
//import hpp           from "hpp"; // Prevent HTTP Parameter Pollution
import debugRoutes from "./routes/debug.routes.js";
import adminRoutes from "./routes/admin.routes.js";

import { globalLimiter } from "./middlewares/rateLimit.middleware.js";
import notFound from "./middlewares/notFound.middleware.js";
import errorHandler from "./middlewares/error.middleware.js";

import healthRoutes from "./routes/health.routes.js";
import authRoutes from "./routes/auth.routes.js"; 
import userRoutes from "./routes/user.routes.js";
import paymentRoutes from "./routes/payment.routes.js";

const app = express();

app.use(helmet());
app.use(compression());

app.use(
  cors({
    origin: function (origin, callback) {
      if (!origin) return callback(null, true);
  const allowed = [
  process.env.CLIENT_URL,
  "https://bug-pilot-ai.vercel.app",
  "https://bug-pilot-5acz45zmq-dubey-s-projects.vercel.app",
  "http://localhost:5173",
  "http://localhost:5174",
].filter(Boolean);

      if (
        allowed.includes(origin) ||
        origin.startsWith("chrome-extension://")
      ) {
        return callback(null, true);
      }

      return callback(new Error(`CORS blocked: ${origin}`));
    },
    credentials: true,
  })
);

app.use(globalLimiter);




//  Webhook needs raw body ─────────────────────────────────────────
// This MUST come before express.json()
app.use("/api/v1/payment/webhook", express.raw({ type: "application/json" }),
  (req, _res, next) => {
    req.rawBody = req.body; // the exact bytes Razorpay signed (a Buffer from express.raw); never decode it
    next();
  }
);


app.use(express.json({ limit: "16kb" }));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use(morgan(process.env.NODE_ENV === "production" ? "combined" : "dev"));
// app.use(mongoSanitize()); // NoSQL injection prevent
// app.use(hpp());    // HTTP Parameter Pollution prevent

// Stricter rate limit for auth routes to prevent brute-force
const authLimiter = rateLimit({
  windowMs:        15 * 60 * 1000,
  max:             10,
  standardHeaders: true,
  legacyHeaders:   false,
  message: { success: false, message: "Too many auth attempts. Try in 15 minutes." },
});
app.set("trust proxy", 1);
app.get("/", (req, res) => {
  res.status(200).send("BugPilot API Live");
});
app.use("/api/v1/health", healthRoutes);
app.use("/api/v1/auth", authLimiter, authRoutes);
app.use("/api/v1/debug", debugRoutes);
app.use("/api/v1/user", userRoutes);
app.use("/api/v1/payment",  paymentRoutes);
app.use("/api/v1/admin", adminRoutes);

// 404 and error handlers
app.use(notFound);
app.use(errorHandler);

export default app;