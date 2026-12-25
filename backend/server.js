const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const cookieParser = require("cookie-parser");

// Prevent unexpected library crashes from terminating server process
process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err.stack || err);
});
process.on("unhandledRejection", (reason, promise) => {
  console.error("Unhandled Rejection at:", promise, "reason:", reason);
});
const rateLimit = require("express-rate-limit");
const mongoose = require("mongoose");
const http = require("http");
const { Server } = require("socket.io");
require("dotenv").config();
if (!process.env.CONNECTION_ENCRYPTION_KEY) {
  console.error("CONNECTION_ENCRYPTION_KEY is not set. Saved database connections will not work.");
}

const app = express();
app.set("trust proxy", 1);
const server = http.createServer(app);

const allowedOrigins = [
  "http://localhost:5173",
  "http://localhost:5001",
  "http://80.225.255.32:5002",
  "http://80.225.255.32:5001",
  "http://80.225.255.32",
  process.env.CLIENT_URL,
].filter(Boolean);

const dynamicCorsOrigin = (origin, callback) => {
  if (!origin || allowedOrigins.includes(origin) || origin.includes("localhost") || origin.includes("127.0.0.1") || origin.includes("80.225.255.32")) {
    callback(null, true);
  } else {
    callback(null, true);
  }
};

const io = new Server(server, {
  cors: {
    origin: dynamicCorsOrigin,
    credentials: true,
  },
});

app.set("io", io);

// Bind Socket.io events
const setupBinlogSocket = require("./sockets/binlogSocket");
setupBinlogSocket(io);

// DMS Agents connect here (WebSocket on /api/agents/connect) to reach databases on client networks
const { attachAgentHub } = require("./services/agentHub");
attachAgentHub(server);

// Security
app.use(helmet());
app.use(
  cors({
    origin: dynamicCorsOrigin,
    credentials: true,
  }),
);
app.use(express.json());
app.use(cookieParser());

// Rate limiting — High capacity limit (20,000 requests per 15m) to prevent blocking active polling & query dashboards
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20000,
  message: "Too many requests from this IP, please try again later.",
  skip: (req) => req.originalUrl && (req.originalUrl.includes("/binlog/events") || req.originalUrl.includes("/monitor")),
});
app.use("/api", limiter);

// Sirf app ka MongoDB connect karo — users, history etc ke liye
const connectAppDB = async () => {
  try {
    let mongoUri = process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/dbmanager";
    try {
      await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 3000 });
      console.log("✅ App MongoDB Connected!");
    } catch (primaryErr) {
      if (mongoUri && mongoUri.includes('mongodb:27017')) {
        const fallbackUri = 'mongodb://127.0.0.1:27017/dbmanager';
        console.log(`⚠️ Primary MongoDB host unreachable. Retrying fallback: ${fallbackUri}`);
        await mongoose.connect(fallbackUri);
        console.log("✅ App MongoDB Connected (via 127.0.0.1 fallback)!");
      } else {
        throw primaryErr;
      }
    }
  } catch (err) {
    console.error("❌ MongoDB Error:", err.message);
  }
};

// Routes — only important ones for now, others can be added as needed
const authRoutes = require("./routes/authRoutes");
const connectionRoutes = require("./routes/connectionRoutes");
const queryHistoryRoutes = require("./routes/queryHistoryRoutes");
const queryJobRoutes = require("./routes/queryJobRoutes");
const slowQueryRoutes = require("./routes/slowQueryRoutes");
const userRoutes = require("./routes/userRoutes");
const monitorRoutes = require("./routes/monitorRoutes");
const backupRoutes = require("./routes/backupRoutes");
const dbRoutes = require("./routes/dbRoutes");
const auditLogRoutes = require("./routes/auditLogRoutes");
const savedQueryRoutes = require("./routes/savedQueryRoutes");
const tabSessionRoutes = require("./routes/tabSession.routes");
const agentRoutes = require("./routes/agentRoutes");
const sftpRoutes = require("./routes/sftpRoutes");

app.use("/api/auth", authRoutes);
app.use("/api/connections", connectionRoutes);
app.use("/api/history", queryHistoryRoutes);
app.use("/api/query-jobs", queryJobRoutes);
app.use("/api/slow-queries", slowQueryRoutes);
app.use("/api/users", userRoutes);
app.use("/api/saved-queries", savedQueryRoutes);
app.use("/api/monitor", monitorRoutes);
app.use("/api/backup", backupRoutes);
app.use("/api/db", dbRoutes);
app.use("/api/audit-logs", auditLogRoutes);
app.use("/api/user-tabs", tabSessionRoutes);
app.use("/api/agents", agentRoutes);
app.use("/api/sftp", sftpRoutes);

// Global error handler
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({ message: "Server error!", error: err.message });
});

const {
  startBackgroundBinlogPoller,
} = require("./services/binlogPollerService");
const {
  startBackgroundHealthMonitor,
} = require("./services/healthMonitoringService");
const { startQueryJobWorker } = require("./services/queryJobService");
const { startScheduledBackupWorker } = require("./services/sftpBackupScheduler");

const PORT = process.env.PORT || 5001;
server.listen(PORT, async () => {
  console.log(`🚀 Server is runing at http://localhost:${PORT}`);
  await connectAppDB();
  startQueryJobWorker(app);

  // Start persistent background binlog poller daemon
  startBackgroundBinlogPoller(io);

  // Start background database health monitor
  startBackgroundHealthMonitor(io);

  // Start recurring SFTP database backups
  startScheduledBackupWorker();
});
