import dotenv from "dotenv";
import mongoose from "mongoose";
import dns from "node:dns";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, "..", ".env") });
dns.setDefaultResultOrder("ipv4first");

function normalizeMongoUri(uri) {
  const value = String(uri || "").trim();
  const protocolEnd = value.indexOf("://");
  if (protocolEnd < 0) return value;

  const authorityStart = protocolEnd + 3;
  const pathStart = value.indexOf("/", authorityStart);
  const authorityEnd = pathStart >= 0 ? pathStart : value.length;
  const authority = value.slice(authorityStart, authorityEnd);
  const hostSeparator = authority.lastIndexOf("@");
  if (hostSeparator < 0 || authority.indexOf("@") === hostSeparator) return value;

  const auth = authority.slice(0, hostSeparator);
  const host = authority.slice(hostSeparator + 1);
  const passwordSeparator = auth.indexOf(":");
  if (passwordSeparator < 0) return value;

  const username = auth.slice(0, passwordSeparator);
  const password = auth.slice(passwordSeparator + 1);
  // Atlas connection strings often already URL-encode special characters in
  // database passwords. Decode first so a value such as `%40` is not turned
  // into `%2540`, which would make Atlas reject an otherwise valid URI.
  let normalizedPassword;
  try {
    normalizedPassword = encodeURIComponent(decodeURIComponent(password));
  } catch {
    normalizedPassword = encodeURIComponent(password);
  }
  const normalizedAuthority = `${username}:${normalizedPassword}@${host}`;
  return `${value.slice(0, authorityStart)}${normalizedAuthority}${value.slice(authorityEnd)}`;
}

const mongoConnectionString = normalizeMongoUri(process.env.MONGODB_URI || process.env.MONGODB_CONNECTION_STRING || "");
const mongoDirectConnectionString = normalizeMongoUri(process.env.MONGODB_DIRECT_URI || "");
const configuredDatabaseName = process.env.MONGODB_DATABASE_NAME || "Inspite_people";
const databaseName = configuredDatabaseName.trim().toLowerCase() === "inspite_people"
  ? "Inspite_people"
  : configuredDatabaseName.trim();
const portalCollectionName = process.env.MONGODB_PORTAL_COLLECTION || "portalState";
const connectionTimeoutMs = Number(process.env.MONGODB_CONNECTION_TIMEOUT_MS || 30000);
const dnsServers = (process.env.MONGODB_DNS_SERVERS || "8.8.8.8,1.1.1.1")
  .split(",")
  .map((server) => server.trim())
  .filter(Boolean);

if (dnsServers.length) {
  dns.setServers(dnsServers);
}

let connectionPromise;
let modelsPromise;
let connectionStatus = "disconnected";

function hasMongoConnection() {
  return [mongoConnectionString, mongoDirectConnectionString].some((uri) => uri && !uri.includes("<db_password>"));
}

function getConnectionTargets() {
  return [
    { label: "primary", uri: mongoConnectionString },
    { label: "direct", uri: mongoDirectConnectionString }
  ].filter((target, index, targets) => (
    target.uri
    && !target.uri.includes("<db_password>")
    && targets.findIndex((item) => item.uri === target.uri) === index
  ));
}

export function isMongoConfigured() {
  return hasMongoConnection();
}

export function getMongoConnectionStatus() {
  if (!hasMongoConnection()) return "unconfigured";
  if (connectionStatus === "connected") return "connected";
  if (connectionStatus === "connecting") return "connecting";
  return "disconnected";
}

function createModels(connection) {
  const portalStateSchema = new mongoose.Schema({
    _id: String,
    dataJson: String,
    revision: Number,
    savedAt: Date
  }, { collection: portalCollectionName, versionKey: false, strict: false });

  const portalUserSchema = new mongoose.Schema({
    email: { type: String, index: true, unique: true },
    name: String,
    role: String,
    status: String,
    passwordHash: String,
    mustChangePassword: Boolean,
    passwordChangedAt: Date,
    updatedAt: Date
  }, { collection: "portalUsers", versionKey: false, strict: false });

  const timeLogSchema = new mongoose.Schema({
    id: { type: Number, index: true },
    project: String,
    job: String,
    notes: String,
    billable: Boolean,
    hours: Number,
    submitted: Boolean,
    createdAt: Date
  }, { collection: "timeLogs", versionKey: false, strict: false });

  const taskSchema = new mongoose.Schema({
    id: { type: mongoose.Schema.Types.Mixed, index: true },
    employeeId: mongoose.Schema.Types.Mixed,
    employeeName: String,
    employeeEmail: { type: String, index: true },
    title: String,
    details: String,
    status: String,
    date: String,
    createdAt: Date,
    updatedAt: Date
  }, { collection: "tasks", versionKey: false, strict: false });

  const candidateSchema = new mongoose.Schema({
    id: { type: Number, index: true },
    firstName: String,
    lastName: String,
    email: String,
    officialEmail: String,
    status: String,
    department: String,
    sourceOfHire: String,
    pan: String,
    uan: String,
    phone: String,
    joiningDate: String,
    createdAt: Date
  }, { collection: "Candidates", versionKey: false, strict: false });

  const attendanceSchema = new mongoose.Schema({
    id: { type: mongoose.Schema.Types.Mixed, index: true },
    employeeId: mongoose.Schema.Types.Mixed,
    userEmail: { type: String, index: true },
    userName: String,
    date: { type: String, index: true },
    checkInAt: Date,
    checkOutAt: Date,
    workedSeconds: Number,
    status: String
  }, { collection: "Attendance", versionKey: false, strict: false });

  const billSchema = new mongoose.Schema({
    id: { type: String, index: true, unique: true },
    invoiceNo: { type: String, index: true },
    invoiceDate: String,
    billingPeriod: String,
    dueDate: String,
    clientName: String,
    clientAddress: String,
    supplyType: String,
    placeOfSupply: String,
    currency: String,
    exchangeRate: Number,
    subtotalUsd: Number,
    totalUsd: Number,
    totalInr: Number,
    status: String,
    createdBy: String,
    updatedAt: Date
  }, { collection: "Bills", versionKey: false, strict: false });

  const payslipSchema = new mongoose.Schema({
    id: { type: String, index: true, unique: true },
    employeeId: { type: String, index: true },
    employeeEmail: { type: String, index: true },
    employeeName: String,
    employeeRole: String,
    department: String,
    joinedAt: String,
    month: { type: String, index: true },
    payDate: String,
    paidDays: Number,
    leaveDays: Number,
    lopDays: Number,
    basic: Number,
    allowances: Number,
    allowanceNotes: String,
    deductions: Number,
    deductionNotes: String,
    notes: String,
    createdBy: String,
    verified: Boolean,
    verifiedBy: String,
    verifiedAt: Date,
    createdAt: Date,
    updatedAt: Date
  }, { collection: "payslips", versionKey: false, strict: false });
  payslipSchema.index({ employeeId: 1, month: 1 }, { unique: true });

  const cashbookSchema = new mongoose.Schema({
    id: { type: String, index: true, unique: true },
    type: String,
    amount: Number,
    description: String,
    paymentMode: String,
    date: { type: String, index: true },
    attachment: mongoose.Schema.Types.Mixed,
    createdBy: String,
    createdAt: Date,
    updatedAt: Date
  }, { collection: "cashbookEntries", versionKey: false, strict: false });

  const cashbookBackupSchema = new mongoose.Schema({
    snapshotId: { type: String, index: true },
    entryId: { type: String, index: true },
    entry: mongoose.Schema.Types.Mixed,
    reason: String,
    createdAt: Date
  }, { collection: "cashbookEntryBackups", versionKey: false, strict: false });

  const leaveSchema = new mongoose.Schema({
    id: { type: String, index: true, unique: true },
    employeeId: { type: String, index: true },
    employeeName: String,
    type: String,
    duration: String,
    from: String,
    to: String,
    reason: String,
    status: { type: String, index: true },
    appliedAt: String,
    createdAt: Date,
    updatedAt: Date
  }, { collection: "leaveRequests", versionKey: false, strict: false });

  const pushSubscriptionSchema = new mongoose.Schema({
    endpoint: { type: String, unique: true, index: true },
    keys: {
      p256dh: String,
      auth: String
    },
    email: { type: String, index: true },
    role: String,
    userAgent: String,
    createdAt: Date,
    updatedAt: Date
  }, { collection: "pushSubscriptions", versionKey: false, strict: false });

  // Receipts and ID scans that were uploaded without cloud storage. Kept out of
  // the shared portal document so it stays small; the id is a hash of the file.
  const portalFileSchema = new mongoose.Schema({
    fileId: { type: String, index: true, unique: true },
    name: String,
    type: String,
    dataUrl: String,
    createdAt: { type: Date, index: true }
  }, { collection: "portalFiles", versionKey: false, strict: false });

  return {
    PortalFile: connection.model("PortalFile", portalFileSchema),
    PortalState: connection.model("PortalState", portalStateSchema),
    PortalUser: connection.model("PortalUser", portalUserSchema),
    TimeLog: connection.model("TimeLog", timeLogSchema),
    Task: connection.model("Task", taskSchema),
    Candidate: connection.model("Candidate", candidateSchema),
    Attendance: connection.model("Attendance", attendanceSchema),
    Bill: connection.model("Bill", billSchema),
    Payslip: connection.model("Payslip", payslipSchema),
    Cashbook: connection.model("Cashbook", cashbookSchema),
    CashbookBackup: connection.model("CashbookBackup", cashbookBackupSchema),
    Leave: connection.model("Leave", leaveSchema),
    PushSubscription: connection.model("PushSubscription", pushSubscriptionSchema)
  };
}

export async function getModels() {
  if (!hasMongoConnection()) return null;

  modelsPromise ??= (async () => {
    let lastError;
    for (const target of getConnectionTargets()) {
      try {
        console.log(`MongoDB connection started (${target.label})`);
        connectionStatus = "connecting";
        connectionPromise = mongoose.createConnection(target.uri, {
          dbName: databaseName,
          serverSelectionTimeoutMS: connectionTimeoutMs,
          connectTimeoutMS: connectionTimeoutMs,
          socketTimeoutMS: connectionTimeoutMs,
          family: 4
        }).asPromise();

        const connection = await connectionPromise;

        console.log(`MongoDB Connected (${target.label})`);
        console.log("Host:", connection.host);
        console.log("Database:", connection.name);

        connectionStatus = "connected";
        return createModels(connection);
      } catch (error) {
        lastError = error;
        connectionPromise = null;
        connectionStatus = "disconnected";
        console.error(`MongoDB ${target.label} connection failed:`, error.message);
      }
    }

    modelsPromise = null;
    throw lastError || new Error("MongoDB connection failed.");
  })();

  return modelsPromise;
}

// Returns null only when MongoDB is not configured at all (local JSON mode).
// When MongoDB is configured but unreachable, callers get a 503 error instead
// of silently falling back to a local file that would diverge from MongoDB.
export async function getModelsOrNull() {
  if (!hasMongoConnection()) return null;
  try {
    return await getModels();
  } catch (cause) {
    const error = new Error("The shared database is temporarily unavailable. Please try again in a moment.");
    error.status = 503;
    error.cause = cause;
    throw error;
  }
}
