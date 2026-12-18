import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import express from "express";
import { OAuth2Client } from "google-auth-library";
import helmet from "helmet";
import webpush from "web-push";
import { getModels, getModelsOrNull, getMongoConnectionStatus, isMongoConfigured } from "./database.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(__dirname, "..");
const appDataDir = path.join(serverRoot, "App_Data");
const portalFilePath = path.join(appDataDir, "portal-store.json");

const isProductionRuntime = Boolean(process.env.VERCEL) || process.env.NODE_ENV === "production";
const roles = {
  admin: { title: "Admin" },
  hr: { title: "HR / Accountant" },
  employee: { title: "Employee" }
};
// There are no built-in passwords. The very first Admin account comes only from
// the server settings (ADMIN_EMAIL + ADMIN_INITIAL_PASSWORD), works only until
// that Admin sets a real password, and must be changed on first sign-in.
const bootstrapAdmin = {
  email: String(process.env.ADMIN_EMAIL || "").trim().toLowerCase(),
  name: String(process.env.ADMIN_NAME || "Admin").trim() || "Admin",
  password: String(process.env.ADMIN_INITIAL_PASSWORD || "")
};
// Sessions end after this long without using the app; every request made
// while signed in pushes the end out again (see the auth middleware).
const sessionIdleSeconds = 7 * 24 * 60 * 60;
const sessionRenewAfterSeconds = 12 * 60 * 60;
const cloudinaryFolder = "inspite/cashbook-bills";
const cloudinaryReceiptFolder = "prontotech/expense-receipts";

function getCloudinaryConfig() {
  const cloudName = String(process.env.CLOUDINARY_CLOUD_NAME || "").trim();
  const apiKey = String(process.env.CLOUDINARY_API_KEY || "").trim();
  const apiSecret = String(process.env.CLOUDINARY_API_SECRET || "").trim();
  return cloudName && apiKey && apiSecret ? { cloudName, apiKey, apiSecret } : null;
}

const emptyPortalState = {
  employees: [],
  logins: [],
  ledger: [],
  expenses: [],
  leaves: [],
  attendance: [],
  bills: [],
  cashbook: [],
  tasks: [],
  payslips: []
};

// Recovery records captured from the cashbook before its entries disappeared.
// They are inserted only once, and only when both cashbook stores are empty.
const cashbookRecoveryEntries = [
  { id: "RECOVERY-20260909-TECHNICAL-SERVICE-FEE", type: "Out", amount: 9512.06, description: "Technical Service Fee", paymentMode: "Online", date: "2026-09-09" },
  { id: "RECOVERY-20260630-PEAKAIR-INTERNET", type: "Out", amount: 4156, description: "PeakAir Internet", paymentMode: "Online", date: "2026-06-30" },
  { id: "RECOVERY-20260626-JERRY-PRINTING", type: "Out", amount: 6699, description: "Jerry Printing shop - ID Cards", paymentMode: "Online", date: "2026-06-26" },
  { id: "RECOVERY-20260625-BANK-CHARGE", type: "Out", amount: 53, description: "Bank Charge", paymentMode: "Online", date: "2026-06-25" },
  { id: "RECOVERY-20260624-PRONTOTECH-EXPENSE", type: "Out", amount: 1760000, description: "Prontotech Expense - 260000, Thaufeek - 1000000, Jithesh - 500000", paymentMode: "Online", date: "2026-06-24" },
  { id: "RECOVERY-20260624-ADVANCE-NCLIPS", type: "In", amount: 3771071, description: "Advance for Nclips AI and Retail AI Genuis", paymentMode: "Online", date: "2026-06-24" }
];

const defaultDevelopmentSecret = "local-development-token-secret-change-before-production";
// Password hashes created before scrypt hashing were HMACs keyed with this
// value, so it is still used to verify (and then upgrade) those legacy hashes.
// If APP_AUTH_SECRET was never set, old hashes used the default value, so both
// are accepted for legacy hashes (which are upgraded on the next sign-in).
const legacyPasswordSecrets = [...new Set([process.env.APP_AUTH_SECRET, defaultDevelopmentSecret].filter(Boolean))];
const tokenSecret = process.env.APP_AUTH_SECRET || (isProductionRuntime ? "" : defaultDevelopmentSecret);
if (!tokenSecret) console.error("APP_AUTH_SECRET is not set. Sign-in is disabled until it is configured.");
const googleClientId = process.env.GOOGLE_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID || "";
const googleClient = new OAuth2Client(googleClientId || undefined);
const vapidPublicKey = String(process.env.WEB_PUSH_VAPID_PUBLIC_KEY || "").trim();
const vapidPrivateKey = String(process.env.WEB_PUSH_VAPID_PRIVATE_KEY || "").trim();
const vapidSubject = String(process.env.WEB_PUSH_VAPID_SUBJECT || "mailto:admin@prontotech.local").trim();
const leaveAlertRecipientEmails = String(process.env.WEB_PUSH_ALERT_RECIPIENTS || "")
  .split(",")
  .map((email) => email.trim().toLowerCase())
  .filter(Boolean);
function normalizeRole(role) {
  const value = String(role || "").trim().toLowerCase();
  if (value === "accountant" || value === "hr / accountant") return "hr";
  if (value === "admin" || value === "hr") return value;
  return "employee";
}

function getFirstName(name, email = "") {
  const nameFirst = String(name || "").trim().split(/\s+/).find(Boolean);
  const emailFirst = String(email || "").trim().split("@")[0]?.split(/[._-]/).find(Boolean);
  const rawFirst = nameFirst || emailFirst || "Employee";
  return rawFirst.charAt(0).toUpperCase() + rawFirst.slice(1).toLowerCase();
}

function initialPasswordForUser(user) {
  return `${getFirstName(user?.name, user?.email)}@123`;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password || ""), salt, 64).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

function safeEqualText(first, second) {
  const firstBuffer = Buffer.from(String(first || ""));
  const secondBuffer = Buffer.from(String(second || ""));
  return firstBuffer.length === secondBuffer.length && crypto.timingSafeEqual(firstBuffer, secondBuffer);
}

function isLegacyPasswordHash(passwordHash) {
  return Boolean(passwordHash) && !String(passwordHash).startsWith("scrypt$");
}

function verifyPasswordHash(password, passwordHash) {
  const stored = String(passwordHash || "");
  if (stored.startsWith("scrypt$")) {
    const [, salt, hash] = stored.split("$");
    if (!salt || !hash) return false;
    const candidate = crypto.scryptSync(String(password || ""), salt, 64).toString("hex");
    return safeEqualText(candidate, hash);
  }
  return legacyPasswordSecrets.some((secret) => (
    safeEqualText(crypto.createHmac("sha256", secret).update(String(password || "")).digest("hex"), stored)
  ));
}

function verifyUserPassword(password, user) {
  if (user?.passwordHash) return verifyPasswordHash(password, user.passwordHash);
  // Accounts created before temporary passwords existed have no stored
  // password yet and still open with FirstName@123 (and must change it).
  // Built-in (settings-only) accounts never accept it.
  if (!user?.stored) return false;
  return safeEqualText(String(password || ""), initialPasswordForUser(user));
}

function isBootstrapAdminPassword(email, password, registered) {
  return Boolean(bootstrapAdmin.email && bootstrapAdmin.password)
    && email === bootstrapAdmin.email
    && registered?.role === "admin"
    && !registered.passwordHash
    && safeEqualText(String(password || ""), bootstrapAdmin.password);
}

// A one-time password Admin passes on privately; the person must replace it
// on first sign-in. No look-alike characters (0/O, 1/l/I).
function generateTemporaryPassword() {
  const letters = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz";
  const digits = "23456789";
  const alphabet = letters + digits;
  const pick = (set) => set[crypto.randomInt(set.length)];
  const chars = Array.from({ length: 10 }, () => pick(alphabet));
  chars[crypto.randomInt(chars.length)] = pick(digits);
  let letterIndex = crypto.randomInt(chars.length);
  while (digits.includes(chars[letterIndex]) && chars.filter((c) => digits.includes(c)).length === 1) letterIndex = crypto.randomInt(chars.length);
  if (!chars.some((c) => letters.includes(c))) chars[letterIndex] = pick(letters);
  return `${chars.slice(0, 5).join("")}-${chars.slice(5).join("")}`;
}

function temporaryPasswordFields() {
  const temporaryPassword = generateTemporaryPassword();
  return { temporaryPassword, fields: { passwordHash: hashPassword(temporaryPassword), mustChangePassword: true } };
}

function authConfigError() {
  const error = new Error("Sign-in is not configured on the server (APP_AUTH_SECRET is missing).");
  error.status = 500;
  return error;
}

function base64UrlEncode(value) {
  return Buffer.from(value).toString("base64url");
}

function base64UrlDecode(value) {
  return Buffer.from(value, "base64url").toString("utf8");
}

function createToken(user) {
  if (!tokenSecret) throw authConfigError();
  const issuedAtMs = Date.now();
  const issuedAt = Math.floor(issuedAtMs / 1000);
  const session = {
    email: user.email,
    name: user.name,
    role: user.role,
    provider: user.provider,
    mustChangePassword: user.mustChangePassword === true,
    issuedAt,
    issuedAtMs,
    expiresAt: issuedAt + sessionIdleSeconds
  };
  const payload = base64UrlEncode(JSON.stringify(session));
  const signature = crypto.createHmac("sha256", tokenSecret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

function validateBearerToken(header) {
  if (!tokenSecret || !header || !header.toLowerCase().startsWith("bearer ")) return null;
  const token = header.slice("Bearer ".length).trim();
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;

  const expected = crypto.createHmac("sha256", tokenSecret).update(payload).digest("base64url");
  const signatureBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (signatureBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(signatureBuffer, expectedBuffer)) return null;

  try {
    const session = JSON.parse(base64UrlDecode(payload));
    const now = Math.floor(Date.now() / 1000);
    // Older tokens were issued for 30 days; all of them now end after the idle limit.
    if (!session?.expiresAt || session.expiresAt <= now || !session.issuedAt || session.issuedAt + sessionIdleSeconds <= now) return null;
    return session;
  } catch {
    return null;
  }
}

function isAllowed(session, pathValue, method) {
  if (session.role === "admin") return true;
  if (pathValue === "/api/notifications/vapid-public-key" && method === "GET") return true;
  if (pathValue === "/api/notifications/subscriptions" && method === "POST") return true;
  if (session.role === "hr") return true;
  if (session.role === "employee") {
    return (pathValue === "/api/portal" && method === "GET")
      || (pathValue === "/api/payslips" && method === "GET")
      || (pathValue === "/api/expenses" && method === "POST")
      || (pathValue.startsWith("/api/attachments/") && method === "GET")
      || (pathValue === "/api/uploads/receipt-signature" && method === "POST")
      || (pathValue === "/api/portal/me" && method === "GET")
      || (pathValue === "/api/portal/attendance-record" && method === "POST")
      || pathValue.startsWith("/api/attendance")
      || pathValue.startsWith("/api/leaves")
      || pathValue.startsWith("/api/tasks");
  }
  return false;
}

async function readPortalFile() {
  try {
    const raw = await fs.readFile(portalFilePath, "utf8");
    return JSON.parse(raw);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function writePortalFile(payload) {
  await fs.mkdir(appDataDir, { recursive: true });
  await fs.writeFile(portalFilePath, `${JSON.stringify(payload, null, 2)}\n`);
}

async function getPortalState() {
  const models = await getModelsOrNull();
  if (models) {
    // Never fall back to an empty portal: an empty state that is later
    // written back would erase every employee, login and finance record.
    let normalizedPortal = await getPortalDocumentState(models);
    let attendance = normalizedPortal.attendance || [];
    let tasks = normalizedPortal.tasks || [];
    let cashbook = normalizedPortal.cashbook || [];
    let leaves = normalizedPortal.leaves || [];
    try {
      const attendanceDocuments = await retryMongoOperation(() => (
        models.Attendance.find({}).sort({ date: -1, updatedAt: -1, _id: -1 }).lean()
      ));
      attendance = mergeAttendanceRecords(
        normalizedPortal.attendance || [],
        attendanceDocuments.map(toPortalAttendanceRecord)
      );
    } catch (error) {
      console.error("MongoDB attendance read failed; using portalState attendance fallback:", error.message);
    }
    try {
      const taskDocuments = await retryMongoOperation(() => models.Task.find({}).sort({ date: -1, updatedAt: -1, _id: -1 }).lean());
      tasks = mergeTaskRecords(normalizedPortal.tasks || [], taskDocuments);
    } catch (error) {
      console.error("MongoDB task read failed; using portalState task fallback:", error.message);
    }
    try {
      const cashbookDocuments = models.Cashbook
        ? await retryMongoOperation(() => models.Cashbook.find({}).sort({ date: -1, updatedAt: -1, _id: -1 }).lean())
        : [];
      const storedEntries = cashbookDocuments.map(toPortalCashbookRecord);
      // The portal document is a recovery copy of the cashbook. Always merge
      // it with the dedicated collection so a temporary empty/incomplete
      // collection cannot make historical entries disappear from the UI.
      // Direct delete operations remove an entry from both sources, so this
      // does not revive a legitimately deleted transaction.
      cashbook = mergeCashbookRecords(normalizedPortal.cashbook || [], storedEntries);
    } catch (error) {
      console.error("MongoDB cashbook read failed; using portalState cashbook fallback:", error.message);
    }
    if (!normalizedPortal.cashbookRecoveryApplied) {
      const now = new Date().toISOString();
      const existingRecoveryIds = new Set(cashbook.map((entry) => String(entry.id || "")));
      const entryKey = (entry) => `${entry.date}|${entry.type}|${Number(entry.amount || 0)}|${String(entry.description || "").trim().toLowerCase()}`;
      const existingEntryKeys = new Set(cashbook.map(entryKey));
      const missingEntries = cashbookRecoveryEntries
        .filter((entry) => !existingRecoveryIds.has(entry.id) && !existingEntryKeys.has(entryKey(entry)))
        .map((entry) => ({ ...entry, createdBy: "Cashbook recovery", createdAt: now, updatedAt: now, attachment: null }));
      await Promise.all(missingEntries.map((entry) => {
        const { createdAt, ...entryUpdate } = entry;
        return models.Cashbook.updateOne(
          { id: entry.id },
          { $set: entryUpdate, $setOnInsert: { createdAt: createdAt || now } },
          { upsert: true }
        );
      }));
      cashbook = mergeCashbookRecords(cashbook, missingEntries);
      normalizedPortal = { ...normalizedPortal, cashbookCollectionEnabled: true, cashbookRecoveryApplied: true };
      await updatePortalDocument(models, (portal) => ({ ...portal, cashbookCollectionEnabled: true, cashbookRecoveryApplied: true }), { recovered: false });
    }
    try {
      const leaveDocuments = models.Leave
        ? await retryMongoOperation(() => models.Leave.find({}).sort({ appliedAt: -1, updatedAt: -1, _id: -1 }).lean())
        : [];
      const storedLeaves = leaveDocuments.map(toPortalLeaveRecord);
      leaves = normalizedPortal.leaveCollectionEnabled
        ? storedLeaves
        : mergeLeaveRecords(normalizedPortal.leaves || [], storedLeaves);
    } catch (error) {
      console.error("MongoDB leave read failed; using portalState leave fallback:", error.message);
    }
    return {
      ...normalizedPortal,
      tasks,
      cashbook,
      leaves,
      attendance: attendance
        .map((record) => normalizeAttendanceEmployee(record, normalizedPortal.employees))
    };
  }
  return readPortalFile();
}

async function getRecoveredPortalState() {
  const models = await getModelsOrNull();
  const portal = normalizePortalState(await getPortalState());
  if (!models) return portal;

  const [users, attendanceDocuments, billDocuments, payslipDocuments] = await Promise.all([
    retryMongoOperation(() => models.PortalUser.find({}).lean()),
    retryMongoOperation(() => models.Attendance.find({}).sort({ date: -1, updatedAt: -1, _id: -1 }).lean()),
    models.Bill ? retryMongoOperation(() => models.Bill.find({}).sort({ invoiceDate: -1, updatedAt: -1, _id: -1 }).lean()) : [],
    models.Payslip ? retryMongoOperation(() => models.Payslip.find({}).sort({ month: -1, updatedAt: -1, _id: -1 }).lean()) : []
  ]);
  // Accounts are authoritative for role/status, but a login that is already in
  // the portal keeps its own id (and employee link): replacing it with a
  // generated "LOGIN-email" id broke edits made from an already-open page.
  const existingLogins = new Map((portal.logins || []).map((login) => [String(login.email || "").trim().toLowerCase(), login]));
  const logins = mergePortalRecords(
    portal.logins || [],
    users.map((user) => {
      const existing = existingLogins.get(String(user.email || "").trim().toLowerCase());
      return {
        id: existing?.id || `LOGIN-${user.email}`,
        name: existing?.name || user.name || user.email,
        email: user.email,
        accessRole: normalizeRole(user.role),
        status: user.status || "Active"
      };
    })
  );
  const attendance = mergeAttendanceRecords(
    portal.attendance || [],
    attendanceDocuments.map(toPortalAttendanceRecord)
  );
  const bills = mergePortalRecords(portal.bills || [], billDocuments || []);
  const payslips = mergePortalRecords(portal.payslips || [], payslipDocuments || []);
  return normalizePortalState({ ...portal, logins, attendance, bills, payslips });
}

function normalizePortalState(payload) {
  const normalized = {
    ...emptyPortalState,
    ...(payload || {}),
    logins: payload?.logins || [],
    attendance: payload?.attendance || [],
    bills: payload?.bills || [],
    cashbook: payload?.cashbook || [],
    tasks: payload?.tasks || [],
    payslips: payload?.payslips || []
  };
  return ensureEmployeeProfilesForLogins(normalized);
}

function toPortalCashbookRecord(record) {
  const { _id, __v, ...entry } = record || {};
  return {
    ...entry,
    id: String(entry.id || ""),
    amount: Number(entry.amount || 0),
    attachment: entry.attachment || null
  };
}

function mergeCashbookRecords(currentEntries = [], storedEntries = []) {
  const byId = new Map();
  for (const entry of currentEntries || []) {
    if (entry?.id) byId.set(String(entry.id), entry);
  }
  for (const entry of storedEntries || []) {
    if (entry?.id) byId.set(String(entry.id), { ...byId.get(String(entry.id)), ...entry });
  }
  return [...byId.values()].sort((first, second) => (
    String(second.date || "").localeCompare(String(first.date || ""))
    || String(second.updatedAt || second.createdAt || "").localeCompare(String(first.updatedAt || first.createdAt || ""))
  ));
}

function toPortalLeaveRecord(record) {
  const { _id, __v, ...leave } = record || {};
  return {
    ...leave,
    id: String(leave.id || ""),
    employeeId: String(leave.employeeId || ""),
    appliedAt: String(leave.appliedAt || ""),
    createdAt: leave.createdAt || null,
    updatedAt: leave.updatedAt || null
  };
}

function mergeLeaveRecords(currentLeaves = [], storedLeaves = []) {
  const byId = new Map();
  for (const leave of currentLeaves || []) {
    if (leave?.id) byId.set(String(leave.id), leave);
  }
  for (const leave of storedLeaves || []) {
    if (leave?.id) byId.set(String(leave.id), { ...byId.get(String(leave.id)), ...leave });
  }
  return [...byId.values()].sort((first, second) => (
    String(second.appliedAt || "").localeCompare(String(first.appliedAt || ""))
    || String(second.updatedAt || second.createdAt || "").localeCompare(String(first.updatedAt || first.createdAt || ""))
  ));
}

function mergeAttendanceRecords(currentAttendance = [], sharedAttendance = []) {
  const byId = new Map();
  for (const record of currentAttendance || []) {
    if (record?.id) byId.set(String(record.id), record);
  }
  for (const record of sharedAttendance || []) {
    if (record?.id) byId.set(String(record.id), record);
  }
  return [...byId.values()].sort((first, second) => (
    String(second.date || "").localeCompare(String(first.date || ""))
    || String(second.checkIn || "").localeCompare(String(first.checkIn || ""))
    || String(second.id || "").localeCompare(String(first.id || ""))
  ));
}

function employeeIdForLogin(login) {
  const existingId = String(login.employeeId || "").trim();
  if (existingId) return existingId;
  return `LOGIN-${String(login.email || "").trim().toLowerCase()}`;
}

function employeeProfileFromLogin(login) {
  if (!login) return null;
  const email = String(login.email || "").trim().toLowerCase();
  if (!email || normalizeRole(login.accessRole) !== "employee") return null;
  return {
    id: employeeIdForLogin(login),
    name: String(login.name || email).trim(),
    email,
    accessRole: "employee",
    department: "General",
    role: roles.employee.title,
    salary: 0,
    joinedAt: "",
    birthday: "",
    mobile: "",
    alternativeNumber: "",
    aadhaar: "",
    pan: "",
    uan: "",
    experience: "",
    qualification: "",
    college: "",
    address: "",
    status: login.status || "Active",
    linkedFromLogin: true
  };
}

function ensureEmployeeProfilesForLogins(state) {
  const employees = [...(state.employees || [])];
  const employeeEmails = new Set(employees.map((employee) => employee.email?.trim().toLowerCase()).filter(Boolean));

  for (const login of state.logins || []) {
    const profile = employeeProfileFromLogin(login);
    if (!profile || employeeEmails.has(profile.email)) continue;
    employees.push(profile);
    employeeEmails.add(profile.email);
  }

  return { ...state, employees };
}

function mergePortalRecords(currentRecords = [], incomingRecords = []) {
  const byKey = new Map();
  for (const record of currentRecords || []) {
    const key = record?.email
      ? `email:${String(record.email).trim().toLowerCase()}`
      : record?.id
        ? `id:${String(record.id)}`
        : null;
    if (key) byKey.set(key, record);
  }
  for (const record of incomingRecords || []) {
    const key = record?.email
      ? `email:${String(record.email).trim().toLowerCase()}`
      : record?.id
        ? `id:${String(record.id)}`
        : null;
    if (key) byKey.set(key, { ...byKey.get(key), ...record });
  }
  return [...byKey.values()];
}

function mergeTaskRecords(currentTasks = [], incomingTasks = []) {
  const byId = new Map();
  for (const task of currentTasks || []) {
    if (task?.id) byId.set(String(task.id), task);
  }
  for (const task of incomingTasks || []) {
    if (!task?.id) continue;
    const id = String(task.id);
    byId.set(id, {
      ...byId.get(id),
      ...task,
      details: task.details || task.description || byId.get(id)?.details || ""
    });
  }
  return [...byId.values()].sort((first, second) => (
    String(second.date || "").localeCompare(String(first.date || ""))
    || String(second.updatedAt || second.createdAt || "").localeCompare(String(first.updatedAt || first.createdAt || ""))
  ));
}

function conflictError(message = "Someone else changed this data at the same time. Your view was refreshed; please try again.") {
  const error = new Error(message);
  error.status = 409;
  error.code = "PORTAL_CONFLICT";
  return error;
}

// Keep the portal document small: bill files live in the Cashbook collection
// or Cloudinary, so their embedded data URLs are never copied into it.
function compactPortalPayload(payload) {
  const { revision, ...rest } = payload || {};
  return {
    ...rest,
    cashbook: (rest.cashbook || []).map((entry) => (
      entry?.attachment?.dataUrl
        ? { ...entry, attachment: { name: entry.attachment.name, type: entry.attachment.type, stored: true } }
        : entry
    ))
  };
}

// Files saved inside portal records (receipts, Aadhaar scans uploaded without
// cloud storage) are moved to their own collection on write; the record keeps
// a small reference ({ fileId, stored: true }) and the file is fetched on demand.
const embeddedFileFields = [["employees", "aadhaarDocument"], ["expenses", "receipt"], ["ledger", "receipt"]];

function hasEmbeddedFiles(state) {
  return embeddedFileFields.some(([list, field]) => (state?.[list] || []).some((item) => item?.[field]?.dataUrl));
}

function referencedFileIds(state) {
  const ids = new Set();
  for (const [list, field] of embeddedFileFields) {
    for (const item of state?.[list] || []) if (item?.[field]?.fileId) ids.add(String(item[field].fileId));
  }
  return ids;
}

async function moveEmbeddedFiles(models, state) {
  if (!models?.PortalFile || !hasEmbeddedFiles(state)) return state;
  const next = { ...state };
  for (const [list, field] of embeddedFileFields) {
    if (!(state[list] || []).some((item) => item?.[field]?.dataUrl)) continue;
    next[list] = await Promise.all((state[list] || []).map(async (item) => {
      const file = item?.[field];
      if (!file?.dataUrl) return item;
      const fileId = crypto.createHash("sha256").update(file.dataUrl).digest("hex");
      try {
        await retryMongoOperation(() => models.PortalFile.updateOne(
          { fileId },
          { $setOnInsert: { fileId, name: file.name || "", type: file.type || "", dataUrl: file.dataUrl, createdAt: new Date() } },
          { upsert: true }
        ));
      } catch (error) {
        if (error?.code !== 11000) throw error; // saved at the same moment by another request
      }
      const { dataUrl, ...rest } = file;
      return { ...item, [field]: { ...rest, fileId, stored: true } };
    }));
  }
  return next;
}

// Removes files no record points to any more. Files younger than an hour are
// left alone so a save still in progress elsewhere never loses its file.
async function deleteUnreferencedFiles(models, state) {
  if (!models?.PortalFile) return;
  await models.PortalFile.deleteMany({
    fileId: { $nin: [...referencedFileIds(state)] },
    createdAt: { $lt: new Date(Date.now() - 60 * 60 * 1000) }
  });
}

async function readStoredFile(file) {
  if (file?.dataUrl || file?.url) return file;
  if (!file?.fileId) return null;
  const models = await getModelsOrNull();
  const stored = models?.PortalFile ? await models.PortalFile.findOne({ fileId: String(file.fileId) }).lean() : null;
  return stored?.dataUrl ? { ...file, dataUrl: stored.dataUrl } : null;
}

async function readPortalDocument(models) {
  const document = await retryMongoOperation(() => models.PortalState.findOne({ _id: "main" }).lean());
  return {
    revision: Number(document?.revision || 0),
    state: normalizePortalState(document?.dataJson ? JSON.parse(document.dataJson) : null)
  };
}

// Writes the portal document only if nobody else saved since `expectedRevision`
// was read, so concurrent saves cannot silently overwrite each other.
async function writePortalDocument(models, payload, expectedRevision) {
  const update = {
    $set: { dataJson: JSON.stringify(compactPortalPayload(payload)), savedAt: new Date() },
    $inc: { revision: 1 }
  };
  if (expectedRevision === undefined) {
    await retryMongoOperation(() => models.PortalState.updateOne({ _id: "main" }, update, { upsert: true }));
    return;
  }
  const filter = expectedRevision
    ? { _id: "main", revision: expectedRevision }
    : { _id: "main", $or: [{ revision: { $exists: false } }, { revision: 0 }, { revision: null }] };
  try {
    const result = await retryMongoOperation(() => models.PortalState.updateOne(filter, update, { upsert: !expectedRevision }));
    if (!result.matchedCount && !result.upsertedCount) throw conflictError();
  } catch (error) {
    if (error?.code === 11000) throw conflictError();
    throw error;
  }
}

// Read-modify-write of the shared portal document with optimistic locking.
// The mutator receives fresh state on every attempt; returning null skips the write.
async function updatePortalDocument(models, mutator, { recovered = true, attempts = 4 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const { revision, state: stored } = await readPortalDocument(models);
    const base = recovered ? await getRecoveredPortalState() : stored;
    const changed = await mutator(base);
    if (!changed) return base;
    const mutated = await moveEmbeddedFiles(models, changed);
    // Track a version per client-editable section so a browser holding an old
    // copy of finance/expense/bill lists cannot overwrite newer changes. Compare
    // with what is stored, which is what browsers were given.
    const sliceRevisions = { ...(stored.sliceRevisions || {}) };
    for (const slice of clientEditableSlices) {
      if (JSON.stringify(stored[slice] || []) !== JSON.stringify(mutated[slice] || [])) {
        sliceRevisions[slice] = Number(sliceRevisions[slice] || 0) + 1;
      }
    }
    const next = { ...mutated, sliceRevisions };
    try {
      await writePortalDocument(models, next, revision);
      const remaining = referencedFileIds(next);
      if ([...referencedFileIds(stored)].some((fileId) => !remaining.has(fileId))) {
        await deleteUnreferencedFiles(models, next).catch((error) => console.error("Cleaning up removed files failed", error));
      }
      return { ...next, revision: revision + 1 };
    } catch (error) {
      if (error?.status !== 409 || attempt === attempts - 1) throw error;
    }
  }
  throw conflictError();
}

async function retryMongoOperation(operation, attempts = 3) {
  let lastError;
  for (let index = 0; index < attempts; index += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      const retryable = error?.errorLabelSet?.has?.("RetryableWriteError")
        || error?.name === "MongoNetworkTimeoutError"
        || error?.codeName === "HostUnreachable";
      if (!retryable || index === attempts - 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * (index + 1)));
    }
  }
  throw lastError;
}

async function getPortalDocumentState(models) {
  const document = await retryMongoOperation(() => models.PortalState.findOne({ _id: "main" }).lean());
  return normalizePortalState(document?.dataJson ? JSON.parse(document.dataJson) : null);
}

function formatAttendanceTime(value) {
  if (!value) return "";
  if (typeof value === "string" && /^\d{2}:\d{2}$/.test(value)) return value;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-GB", { timeZone: appTimeZone, hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
}

function toPortalAttendanceRecord(record) {
  return {
    id: String(record.id || record._id),
    employeeId: record.employeeId,
    employeeName: record.employeeName || record.userName || "",
    userEmail: record.userEmail || "",
    date: record.date || "",
    status: record.status === "In" ? "Checked In" : record.status || "Checked In",
    checkIn: record.checkIn || formatAttendanceTime(record.checkInAt),
    checkOut: record.checkOut || formatAttendanceTime(record.checkOutAt)
  };
}

function findEmployeeForAttendance(record, employees = []) {
  const email = String(record.userEmail || "").trim().toLowerCase();
  if (email) {
    const emailMatch = employees.find((employee) => employee.email?.trim().toLowerCase() === email);
    if (emailMatch) return emailMatch;
  }

  const name = String(record.employeeName || "").trim().toLowerCase();
  if (!name) return null;
  return employees.find((employee) => employee.name?.trim().toLowerCase() === name) || null;
}

function normalizeAttendanceEmployee(record, employees = []) {
  const employee = findEmployeeForAttendance(record, employees);
  if (!employee) return record;
  return {
    ...record,
    employeeId: employee.id,
    employeeName: employee.name || record.employeeName,
    userEmail: employee.email || record.userEmail || ""
  };
}

function findEmployeeProfileForEmail(state, email) {
  const normalizedEmail = String(email || "").trim().toLowerCase();
  if (!normalizedEmail) return null;

  const employee = (state.employees || []).find((item) => item.email?.trim().toLowerCase() === normalizedEmail);
  if (employee) return employee;

  const login = (state.logins || []).find((item) => item.email?.trim().toLowerCase() === normalizedEmail);
  const loginProfile = employeeProfileFromLogin(login);
  if (loginProfile) return loginProfile;

  const attendanceRecord = (state.attendance || []).find((item) => item.userEmail?.trim().toLowerCase() === normalizedEmail);
  if (!attendanceRecord) return null;
  return {
    id: attendanceRecord.employeeId || `LOGIN-${normalizedEmail}`,
    name: attendanceRecord.employeeName || attendanceRecord.userName || normalizedEmail,
    email: normalizedEmail,
    accessRole: "employee",
    department: "General",
    role: roles.employee.title,
    salary: 0,
    status: "Active",
    linkedFromAttendance: true
  };
}

function toBillDocument(record, now = new Date()) {
  return {
    ...record,
    id: String(record.id),
    invoiceNo: String(record.invoiceNo || ""),
    invoiceDate: String(record.invoiceDate || ""),
    billingPeriod: String(record.billingPeriod || ""),
    dueDate: String(record.dueDate || ""),
    clientName: String(record.clientName || ""),
    clientAddress: String(record.clientAddress || ""),
    supplyType: String(record.supplyType || ""),
    placeOfSupply: String(record.placeOfSupply || ""),
    currency: String(record.currency || "USD"),
    exchangeRate: Number(record.exchangeRate || 0),
    subtotalUsd: Number(record.subtotalUsd || 0),
    totalUsd: Number(record.totalUsd || 0),
    totalInr: Number(record.totalInr || 0),
    status: String(record.status || "Draft"),
    updatedAt: now
  };
}

function toPayslipDocument(record, employees = [], now = new Date()) {
  const employee = employees.find((item) => String(item.id) === String(record.employeeId));
  return {
    ...record,
    id: String(record.id),
    employeeId: String(record.employeeId || ""),
    employeeEmail: String(record.employeeEmail || employee?.email || "").trim().toLowerCase(),
    employeeName: String(record.employeeName || employee?.name || ""),
    employeeRole: String(record.employeeRole || employee?.role || "Employee"),
    department: String(record.department || employee?.department || "General"),
    joinedAt: String(record.joinedAt || employee?.joinedAt || ""),
    month: String(record.month || ""),
    payDate: String(record.payDate || ""),
    paidDays: Number(record.paidDays || 0),
    leaveDays: Number(record.leaveDays || 0),
    lopDays: Number(record.lopDays || 0),
    lopDeduction: Math.max(0, Number(record.lopDeduction || 0)),
    basic: Number(record.basic || 0),
    allowances: Number(record.allowances || 0),
    allowanceNotes: String(record.allowanceNotes || ""),
    deductions: Number(record.deductions || 0),
    deductionNotes: String(record.deductionNotes || ""),
    notes: String(record.notes || ""),
    createdBy: String(record.createdBy || ""),
    verified: Boolean(record.verified),
    verifiedBy: String(record.verifiedBy || ""),
    verifiedAt: record.verifiedAt || null,
    updatedAt: record.updatedAt || now
  };
}

function toTaskDocument(record, employees = [], now = new Date()) {
  const employee = employees.find((item) => String(item.id) === String(record.employeeId));
  return {
    ...record,
    id: String(record.id),
    employeeId: String(record.employeeId || ""),
    employeeName: String(record.employeeName || employee?.name || ""),
    employeeEmail: String(record.employeeEmail || employee?.email || "").trim().toLowerCase(),
    title: String(record.title || ""),
    details: String(record.details || record.description || ""),
    date: String(record.date || ""),
    status: String(record.status || "todo"),
    updatedAt: record.updatedAt || now
  };
}

function isWebPushConfigured() {
  return Boolean(vapidPublicKey && vapidPrivateKey && vapidSubject);
}

function canReceiveLeaveAlerts(session) {
  return Boolean(session?.email && leaveAlertRecipientEmails.includes(String(session.email).trim().toLowerCase()));
}

async function notifyNewLeaveApplications(models, previousPortal, nextPortal) {
  if (!models?.PushSubscription || !isWebPushConfigured()) return;
  const existingIds = new Set((previousPortal?.leaves || []).map((leave) => String(leave.id)));
  const newLeaves = (nextPortal?.leaves || []).filter((leave) => (
    leave?.id && !existingIds.has(String(leave.id)) && leave.status === "Pending"
  ));
  if (!newLeaves.length) return;

  webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
  const subscriptions = await models.PushSubscription.find({ email: { $in: leaveAlertRecipientEmails } }).lean();
  await Promise.all(subscriptions.map(async (subscription) => {
    const leave = newLeaves[0];
    const payload = JSON.stringify({
      title: "New leave application",
      body: `${leave.employeeName || "An employee"} applied for ${leave.type || "leave"}.`,
      url: "/"
    });
    try {
      await webpush.sendNotification({ endpoint: subscription.endpoint, keys: subscription.keys }, payload);
    } catch (error) {
      if (error.statusCode === 404 || error.statusCode === 410) {
        await models.PushSubscription.deleteOne({ endpoint: subscription.endpoint });
      } else {
        console.error("Leave push notification failed:", error.message);
      }
    }
  }));
}

async function savePayslipRecord(record, session) {
  const models = await getModels();
  if (!models?.Payslip) {
    const error = new Error("MongoDB storage is required for payslips.");
    error.status = 503;
    throw error;
  }
  const portal = await getRecoveredPortalState();
  const employee = (portal.employees || []).find((item) => String(item.id) === String(record.employeeId));
  if (!employee) {
    const error = new Error("The selected employee was not found.");
    error.status = 400;
    throw error;
  }
  const now = new Date();
  const existing = record.id ? await models.Payslip.findOne({ id: String(record.id) }).lean() : null;
  const savedRecord = toPayslipDocument({
    ...record,
    id: String(record.id || crypto.randomUUID()),
    employeeName: employee.name,
    employeeRole: employee.role,
    employeeEmail: employee.email,
    department: employee.department,
    createdBy: session?.name || record.createdBy || "Admin",
    verified: Boolean(existing?.verified),
    verifiedBy: existing?.verifiedBy || "",
    verifiedAt: existing?.verifiedAt || null
  }, portal.employees, now);
  if (!/^\d{4}-\d{2}$/.test(savedRecord.month)) {
    const error = new Error("A valid salary month is required.");
    error.status = 400;
    throw error;
  }
  await models.Payslip.updateOne(
    { id: savedRecord.id },
    { $set: savedRecord, $setOnInsert: { createdAt: now } },
    { upsert: true }
  );
  await updatePortalDocument(models, (portal) => ({
    ...portal,
    payslips: [savedRecord, ...(portal.payslips || []).filter((item) => String(item.id) !== savedRecord.id)]
  }));
  return savedRecord;
}

async function verifyPayslipRecord(id, session) {
  const models = await getModels();
  if (!models?.Payslip) {
    const error = new Error("MongoDB storage is required for payslips.");
    error.status = 503;
    throw error;
  }
  const existing = await models.Payslip.findOne({ id: String(id) }).lean();
  if (!existing) {
    const error = new Error("The payslip was not found.");
    error.status = 404;
    throw error;
  }
  const verifiedAt = new Date();
  const savedRecord = {
    ...existing,
    verified: true,
    verifiedBy: session?.name || "Admin",
    verifiedAt,
    updatedAt: verifiedAt
  };
  await models.Payslip.updateOne(
    { id: savedRecord.id },
    { $set: { verified: true, verifiedBy: savedRecord.verifiedBy, verifiedAt, updatedAt: verifiedAt } }
  );
  const portal = await updatePortalDocument(models, (current) => ({
    ...current,
    payslips: [savedRecord, ...(current.payslips || []).filter((item) => String(item.id) !== savedRecord.id)]
  }));
  return toPayslipDocument(savedRecord, portal.employees || [], verifiedAt);
}

async function deletePayslipRecord(id) {
  const models = await getModels();
  if (!models?.Payslip) {
    const error = new Error("MongoDB storage is required for payslips.");
    error.status = 503;
    throw error;
  }
  await models.Payslip.deleteOne({ id: String(id) });
  await updatePortalDocument(models, (portal) => ({
    ...portal,
    payslips: (portal.payslips || []).filter((item) => String(item.id) !== String(id))
  }));
}

async function deleteBillRecord(id) {
  const models = await getModels();
  if (!models?.Bill) {
    const error = new Error("MongoDB storage is required to delete bills.");
    error.status = 503;
    throw error;
  }
  const billId = String(id);
  await models.Bill.deleteOne({ id: billId });
  await updatePortalDocument(models, (portal) => ({
    ...portal,
    bills: (portal.bills || []).filter((item) => String(item.id) !== billId)
  }));
}

async function saveCashbookRecord(record, session) {
  const models = await getModels();
  if (!models?.Cashbook) {
    const error = new Error("MongoDB storage is required for cashbook entries.");
    error.status = 503;
    throw error;
  }

  const amount = Number(record?.amount);
  const description = String(record?.description || "").trim();
  const date = String(record?.date || "").trim();
  if (!Number.isFinite(amount) || amount <= 0 || !description || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    const error = new Error("Enter a valid date, amount, and description for the cashbook entry.");
    error.status = 400;
    throw error;
  }

  const entryId = String(record.id || crypto.randomUUID());
  const existingDocument = await models.Cashbook.findOne({ id: entryId }).lean();
  const existing = existingDocument ? toPortalCashbookRecord(existingDocument) : null;
  const cloudinaryUrl = String(record?.attachment?.url || "").trim();
  const attachment = /^https:\/\/res\.cloudinary\.com\//i.test(cloudinaryUrl)
    ? {
      name: String(record.attachment.name || "attachment").slice(0, 180),
      type: String(record.attachment.type || "").slice(0, 120),
      url: cloudinaryUrl,
      publicId: String(record.attachment.publicId || "").slice(0, 300),
      resourceType: String(record.attachment.resourceType || "").slice(0, 40),
      size: Number(record.attachment.size || 0)
    }
    : record?.attachment?.dataUrl && String(record.attachment.dataUrl).length <= 3_000_000
    ? {
      name: String(record.attachment.name || "attachment").slice(0, 180),
      type: String(record.attachment.type || "").slice(0, 120),
      dataUrl: String(record.attachment.dataUrl)
    }
    : existing?.attachment || null;
  const now = new Date().toISOString();
  const savedRecord = {
    id: entryId,
    type: record.type === "In" ? "In" : "Out",
    amount,
    description,
    paymentMode: record.paymentMode === "Online" ? "Online" : "Cash",
    date,
    attachment,
    createdBy: session?.name || existing?.createdBy || "Admin",
    createdAt: existing?.createdAt || now,
    updatedAt: now
  };

  const { createdAt, ...entryUpdate } = savedRecord;
  await models.Cashbook.updateOne(
    { id: entryId },
    { $set: entryUpdate, $setOnInsert: { createdAt: createdAt || now } },
    { upsert: true }
  );
  // Store a compact per-entry backup instead of writing hundreds of backup
  // documents on every save. A backup failure must never prevent the actual
  // financial entry from being saved to MongoDB.
  try {
    await createCashbookBackup(models, [savedRecord], "after-save");
  } catch (error) {
    console.error("Cashbook after-save backup failed:", error.message);
  }
  return savedRecord;
}

async function createCashbookBackup(models, entries, reason = "manual") {
  if (!models?.CashbookBackup || !Array.isArray(entries) || !entries.length) return { count: 0 };
  const snapshotId = `CB-${new Date().toISOString().replace(/[^0-9]/g, "")}-${crypto.randomUUID()}`;
  const createdAt = new Date();
  await models.CashbookBackup.insertMany(entries.map((entry) => ({
    snapshotId,
    entryId: String(entry.id || ""),
    entry: toPortalCashbookRecord(entry),
    reason,
    createdAt
  })));
  return { snapshotId, count: entries.length };
}

async function deleteCashbookRecord(id) {
  const models = await getModels();
  if (!models?.Cashbook) {
    const error = new Error("MongoDB storage is required for cashbook entries.");
    error.status = 503;
    throw error;
  }
  const entryId = String(id);
  const existing = await models.Cashbook.findOne({ id: entryId }).lean();
  if (!existing) {
    const error = new Error("Cashbook transaction was not found.");
    error.status = 404;
    throw error;
  }
  await createCashbookBackup(models, [toPortalCashbookRecord(existing)], "before-delete");
  await models.Cashbook.deleteOne({ id: entryId });
  // The portal document keeps a recovery copy of the cashbook; remove the entry
  // there too, otherwise the merge in getPortalState would bring it back.
  await updatePortalDocument(models, (portal) => (
    (portal.cashbook || []).some((item) => String(item.id) === entryId)
      ? { ...portal, cashbook: portal.cashbook.filter((item) => String(item.id) !== entryId) }
      : null
  ), { recovered: false });
}

async function saveLeaveRecord(record, session, { allowStatusUpdate = false } = {}) {
  const models = await getModels();
  if (!models?.PortalState || !models?.Leave) {
    const error = new Error("MongoDB storage is required for leave requests.");
    error.status = 503;
    throw error;
  }

  const portal = await getRecoveredPortalState();
  const leaveId = String(record?.id || crypto.randomUUID());
  const existing = (portal.leaves || []).find((item) => String(item.id) === leaveId);
  const sessionEmployee = session?.role === "employee"
    ? findEmployeeProfileForEmail(portal, session.email)
    : null;
  if (session?.role === "employee" && !sessionEmployee) {
    const error = new Error("Your employee profile was not found. Ask Admin to link your login to an employee profile.");
    error.status = 403;
    throw error;
  }
  if (session?.role === "employee" && existing && (String(existing.employeeId) !== String(sessionEmployee?.id) || existing.status !== "Pending")) {
    const error = new Error("You can only change your own pending leave request.");
    error.status = 403;
    throw error;
  }
  const fromDate = String(record?.from || existing?.from || "");
  const toDate = String(record?.to || existing?.to || fromDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toDate) || toDate < fromDate) {
    const error = new Error("Choose a valid leave start and end date (the end date cannot be before the start date).");
    error.status = 400;
    throw error;
  }
  if (!String(record?.reason || existing?.reason || "").trim()) {
    const error = new Error("A leave reason is required.");
    error.status = 400;
    throw error;
  }

  const now = new Date().toISOString();
  const savedRecord = {
    ...existing,
    ...record,
    id: leaveId,
    employeeId: String(sessionEmployee?.id || existing?.employeeId || record?.employeeId || ""),
    employeeName: String(sessionEmployee?.name || existing?.employeeName || record?.employeeName || session?.name || ""),
    type: String(record?.type || existing?.type || "Casual Leave"),
    duration: String(record?.duration || existing?.duration || "Full Day Leave"),
    from: fromDate,
    to: toDate,
    reason: String(record?.reason || existing?.reason || "").trim(),
    status: allowStatusUpdate ? String(record?.status || existing?.status || "Pending") : (existing?.status || "Pending"),
    appliedAt: String(existing?.appliedAt || record?.appliedAt || toDateString()),
    createdAt: existing?.createdAt || now,
    updatedAt: now
  };
  if (!["Pending", "Approved", "Rejected"].includes(savedRecord.status)) savedRecord.status = "Pending";

  // Only this leave is written: rewriting every leave from a snapshot could
  // undo an approval made at the same moment.
  const { createdAt: leaveCreatedAt, ...leaveUpdate } = toPortalLeaveRecord(savedRecord);
  await models.Leave.updateOne(
    { id: leaveId },
    { $set: leaveUpdate, $setOnInsert: { createdAt: leaveCreatedAt || now } },
    { upsert: true }
  );
  await updatePortalDocument(models, (current) => ({
    ...current,
    leaves: [savedRecord, ...(current.leaves || []).filter((item) => String(item.id) !== leaveId)],
    leaveCollectionEnabled: true
  }));
  if (!existing) {
    try {
      await notifyNewLeaveApplications(models, portal, { leaves: [savedRecord] });
    } catch (error) {
      console.error("Leave push notification failed:", error.message);
    }
  }
  return savedRecord;
}

async function updateLeaveStatusRecord(id, status) {
  const models = await getModels();
  if (!models?.Leave) {
    const error = new Error("MongoDB storage is required for leave requests.");
    error.status = 503;
    throw error;
  }

  const leaveId = String(id || "");
  const nextStatus = String(status || "");
  if (!leaveId || !["Approved", "Rejected"].includes(nextStatus)) {
    const error = new Error("Choose Approved or Rejected for this leave request.");
    error.status = 400;
    throw error;
  }

  // Update the dedicated leave document directly. This avoids rewriting every
  // historical leave and avoids depending on a legacy portal-state snapshot.
  let existing = await models.Leave.findOne({ id: leaveId }).lean();
  if (!existing) {
    const portal = await getRecoveredPortalState();
    existing = (portal.leaves || []).find((leave) => String(leave.id) === leaveId) || null;
  }
  if (!existing) {
    const error = new Error("Leave request was not found.");
    error.status = 404;
    throw error;
  }

  const now = new Date().toISOString();
  const savedRecord = {
    ...toPortalLeaveRecord(existing),
    id: leaveId,
    status: nextStatus,
    updatedAt: now
  };
  const { createdAt, ...leaveUpdate } = savedRecord;
  await models.Leave.updateOne(
    { id: leaveId },
    { $set: leaveUpdate, $setOnInsert: { createdAt: createdAt || now } },
    { upsert: true }
  );
  return savedRecord;
}

async function deleteLeaveRecord(id, session) {
  const models = await getModels();
  if (!models?.PortalState || !models?.Leave) {
    const error = new Error("MongoDB storage is required for leave requests.");
    error.status = 503;
    throw error;
  }
  const leaveId = String(id);
  const portal = await getRecoveredPortalState();
  const existing = (portal.leaves || []).find((item) => String(item.id) === leaveId);
  if (!existing) return;
  if (session?.role === "employee") {
    const employee = findEmployeeProfileForEmail(portal, session.email);
    if (String(existing.employeeId) !== String(employee?.id) || existing.status !== "Pending") {
      const error = new Error("Only your pending leave request can be withdrawn.");
      error.status = 403;
      throw error;
    }
  }
  await models.Leave.deleteOne({ id: leaveId });
  await updatePortalDocument(models, (current) => ({
    ...current,
    leaves: (current.leaves || []).filter((item) => String(item.id) !== leaveId),
    leaveCollectionEnabled: true
  }));
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function requireValidEmail(email) {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw httpError(400, "Enter a valid email address.");
}

// Creates (or updates) the sign-in account. A new account gets a random
// temporary password, returned once so Admin can pass it on.
async function upsertPortalUser(models, { email, name, role, status }) {
  const { temporaryPassword, fields } = temporaryPasswordFields();
  const result = await models.PortalUser.updateOne(
    { email },
    {
      $set: { email, name, role: normalizeRole(role), status: status || "Active", updatedAt: new Date() },
      $setOnInsert: fields
    },
    { upsert: true }
  );
  return result?.upsertedCount ? temporaryPassword : "";
}

async function createLoginRecord(record) {
  const name = String(record?.name || "").trim();
  const email = String(record?.email || "").trim().toLowerCase();
  const accessRole = normalizeRole(record?.accessRole);
  if (!name || !email) throw httpError(400, "Name and email are required.");
  requireValidEmail(email);

  const models = await getModelsOrNull();
  const login = {
    id: `LOGIN-${crypto.randomUUID()}`,
    name,
    email,
    accessRole,
    status: "Active"
  };

  if (!models) {
    const portal = normalizePortalState(await getPortalState());
    if ((portal.logins || []).some((item) => String(item.email || "").trim().toLowerCase() === email)) {
      throw httpError(409, "Login access already exists for this email.");
    }
    const nextPortal = normalizePortalState({ ...portal, logins: [login, ...(portal.logins || [])] });
    await writePortalFile(nextPortal);
    return { login, employees: nextPortal.employees };
  }

  // Check the user collection too, so an existing account (for example the
  // Admin's) can never be silently re-created with a different role.
  if (await models.PortalUser.findOne({ email }).select("_id").lean()) {
    throw httpError(409, "Login access already exists for this email.");
  }
  const nextPortal = await updatePortalDocument(models, (portal) => {
    if ((portal.logins || []).some((item) => String(item.email || "").trim().toLowerCase() === email)) {
      throw httpError(409, "Login access already exists for this email.");
    }
    return normalizePortalState({ ...portal, logins: [login, ...(portal.logins || [])] });
  });
  const temporaryPassword = await upsertPortalUser(models, { email, name, role: accessRole, status: "Active" });
  return { login, employees: nextPortal.employees, temporaryPassword };
}

async function updateLoginRecord(id, record, session) {
  const models = await getModels();
  if (!models?.PortalUser) throw httpError(503, "MongoDB storage is required to update login access.");
  const loginId = String(id);
  const name = String(record?.name || "").trim();
  const email = String(record?.email || "").trim().toLowerCase();
  const accessRole = normalizeRole(record?.accessRole);
  const status = String(record?.status || "Active") === "Inactive" ? "Inactive" : "Active";
  if (!name || !email) throw httpError(400, "Name and email are required.");
  requireValidEmail(email);

  let previousEmail = "";
  let savedLogin = null;
  const nextPortal = await updatePortalDocument(models, (portal) => {
    const existing = (portal.logins || []).find((item) => String(item.id) === loginId);
    if (!existing) throw httpError(404, "Login access was not found.");
    previousEmail = String(existing.email || "").trim().toLowerCase();
    if (previousEmail === session.email && (accessRole !== "admin" || status !== "Active" || email !== previousEmail)) {
      throw httpError(400, "You cannot change your own Admin login. Ask another Admin to do it.");
    }
    if ((portal.logins || []).some((item) => String(item.id) !== loginId && String(item.email || "").trim().toLowerCase() === email)) {
      throw httpError(409, "Another login already uses this email.");
    }
    savedLogin = { ...existing, name, email, accessRole, status };
    return normalizePortalState({
      ...portal,
      logins: (portal.logins || []).map((item) => String(item.id) === loginId ? savedLogin : item)
    });
  });

  const previousUser = await models.PortalUser.findOne({ email: previousEmail }).lean();
  if (previousEmail && previousEmail !== email) await models.PortalUser.deleteOne({ email: previousEmail });
  const roleChanged = previousUser && normalizeRole(previousUser.role) !== accessRole;
  const issued = previousUser ? null : temporaryPasswordFields();
  await models.PortalUser.updateOne(
    { email },
    {
      $set: {
        email,
        name,
        role: accessRole,
        status,
        // The same person keeps their password when only the email changes.
        ...(previousUser?.passwordHash ? { passwordHash: previousUser.passwordHash } : {}),
        ...(previousUser ? { mustChangePassword: previousUser.mustChangePassword !== false } : {}),
        // A role change signs the user out so the new role applies immediately.
        ...(roleChanged || status === "Inactive" ? { passwordChangedAt: new Date() } : {}),
        updatedAt: new Date()
      },
      $setOnInsert: issued ? issued.fields : {}
    },
    { upsert: true }
  );
  return { login: savedLogin, employees: stripPortalAttachments(nextPortal).employees, temporaryPassword: issued?.temporaryPassword || "" };
}

async function deleteLoginRecord(id, session) {
  const models = await getModels();
  if (!models?.PortalUser) throw httpError(503, "MongoDB storage is required to delete login access.");
  const loginId = String(id);
  let email = "";
  await updatePortalDocument(models, (portal) => {
    const login = (portal.logins || []).find((item) => String(item.id) === loginId);
    const emailFromGeneratedId = loginId.startsWith("LOGIN-") ? loginId.slice("LOGIN-".length) : "";
    email = String(login?.email || emailFromGeneratedId || "").trim().toLowerCase();
    if (!email) return null;
    if (email === session?.email) throw httpError(400, "You cannot delete your own login.");
    return {
      ...portal,
      logins: (portal.logins || []).filter((item) => (
        String(item.id) !== loginId
        && String(item.email || "").trim().toLowerCase() !== email
      ))
    };
  });
  if (email) await models.PortalUser.deleteOne({ email });
}

async function createEmployeeRecord(record) {
  const models = await getModels();
  if (!models?.PortalUser) throw httpError(503, "MongoDB storage is required to add employees.");
  const name = String(record?.name || "").trim();
  const email = String(record?.email || "").trim().toLowerCase();
  if (!name || !email) throw httpError(400, "Enter employee name and email.");
  requireValidEmail(email);
  const accessRole = normalizeRole(record?.accessRole);
  const employeeId = `EMP-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const text = (value, max = 500) => String(value || "").trim().slice(0, max);
  const employee = {
    id: employeeId,
    name,
    email,
    accessRole,
    department: text(record?.department, 120) || "General",
    role: text(record?.role, 120) || "Employee",
    salary: Math.max(0, Number(record?.salary || 0)),
    joinedAt: text(record?.joinedAt, 20),
    birthday: text(record?.birthday, 20),
    bloodGroup: text(record?.bloodGroup, 10),
    address: text(record?.address, 1000),
    mobile: text(record?.mobile, 30),
    alternativeNumber: text(record?.alternativeNumber, 30),
    aadhaar: text(record?.aadhaar, 30),
    pan: text(record?.pan, 20),
    uan: text(record?.uan, 30),
    experience: text(record?.experience, 200),
    qualification: text(record?.qualification, 200),
    college: text(record?.college, 200),
    aadhaarDocument: record?.aadhaarDocument?.url && /^https:\/\/res\.cloudinary\.com\//i.test(String(record.aadhaarDocument.url))
      ? { name: text(record.aadhaarDocument.name, 180), type: text(record.aadhaarDocument.type, 120), url: String(record.aadhaarDocument.url) }
      : record?.aadhaarDocument?.dataUrl && String(record.aadhaarDocument.dataUrl).length <= 1_500_000
        ? { name: text(record.aadhaarDocument.name, 180), type: text(record.aadhaarDocument.type, 120), dataUrl: String(record.aadhaarDocument.dataUrl) }
        : null,
    status: "Active"
  };
  const login = { id: `LOGIN-${crypto.randomUUID()}`, name, email, accessRole, employeeId, status: "Active" };

  if (await models.PortalUser.findOne({ email }).select("_id").lean()) {
    throw httpError(409, "A login with this email already exists. Edit that login or employee instead.");
  }
  const nextPortal = await updatePortalDocument(models, (portal) => {
    if ((portal.employees || []).some((item) => String(item.email || "").trim().toLowerCase() === email)
      || (portal.logins || []).some((item) => String(item.email || "").trim().toLowerCase() === email)) {
      throw httpError(409, "An employee or login with this email already exists.");
    }
    return {
      ...portal,
      employees: [employee, ...(portal.employees || [])],
      logins: [login, ...(portal.logins || [])]
    };
  });
  const temporaryPassword = await upsertPortalUser(models, { email, name, role: accessRole, status: "Active" });
  return { employee: stripEmployeeFile(employee), login, employees: stripPortalAttachments(nextPortal).employees, temporaryPassword };
}

async function deleteEmployeeRecord(id, session) {
  const models = await getModels();
  if (!models) throw httpError(503, "MongoDB storage is required to delete employees.");
  const employeeId = String(id);
  let employeeEmail = "";
  let found = false;
  await updatePortalDocument(models, (portal) => {
    const employee = (portal.employees || []).find((item) => String(item.id) === employeeId);
    if (!employee) return null;
    found = true;
    employeeEmail = String(employee.email || "").trim().toLowerCase();
    if (employeeEmail && employeeEmail === session?.email) throw httpError(400, "You cannot delete your own employee profile.");
    const deletedExpenseIds = new Set((portal.expenses || [])
      .filter((expense) => String(expense.employeeId) === employeeId)
      .map((expense) => String(expense.id)));
    return {
      ...portal,
      employees: (portal.employees || []).filter((item) => String(item.id) !== employeeId),
      logins: (portal.logins || []).filter((item) => String(item.employeeId) !== employeeId && String(item.email || "").trim().toLowerCase() !== employeeEmail),
      leaves: (portal.leaves || []).filter((item) => String(item.employeeId) !== employeeId),
      expenses: (portal.expenses || []).filter((item) => String(item.employeeId) !== employeeId),
      ledger: (portal.ledger || []).filter((item) => !deletedExpenseIds.has(String(item.sourceExpenseId))),
      attendance: (portal.attendance || []).filter((item) => String(item.employeeId) !== employeeId),
      tasks: (portal.tasks || []).filter((item) => String(item.employeeId) !== employeeId),
      payslips: (portal.payslips || []).filter((item) => String(item.employeeId) !== employeeId)
    };
  });
  if (!found) return;
  // Older records may store the employee id as a number.
  const idValues = Number.isFinite(Number(employeeId)) ? [employeeId, Number(employeeId)] : [employeeId];
  await Promise.all([
    employeeEmail ? models.PortalUser?.deleteOne({ email: employeeEmail }) : null,
    models.Attendance?.deleteMany({ employeeId: { $in: idValues } }),
    models.Task?.deleteMany({ employeeId: { $in: idValues } }),
    models.Payslip?.deleteMany({ employeeId: { $in: idValues } }),
    models.Leave?.deleteMany({ employeeId: { $in: idValues } })
  ].filter(Boolean));
}

async function updateEmployeeRecord(previousId, record, session) {
  const models = await getModels();
  if (!models?.PortalState || !models?.PortalUser) {
    const error = new Error("MongoDB storage is required to update employees.");
    error.status = 503;
    throw error;
  }
  const portal = await getRecoveredPortalState();
  const oldId = String(previousId);
  const existing = (portal.employees || []).find((employee) => String(employee.id) === oldId);
  if (!existing) {
    const error = new Error("Employee was not found.");
    error.status = 404;
    throw error;
  }
  const employeeId = String(record?.id || oldId).trim();
  const email = String(record?.email || existing.email || "").trim().toLowerCase();
  const name = String(record?.name || "").trim();
  if (!employeeId || !email || !name) {
    const error = new Error("Employee ID, name, and email are required.");
    error.status = 400;
    throw error;
  }
  const duplicate = (portal.employees || []).find((employee) => String(employee.id) !== oldId && (String(employee.id) === employeeId || String(employee.email || "").trim().toLowerCase() === email));
  if (duplicate) {
    const error = new Error("Another employee already uses this ID or email.");
    error.status = 409;
    throw error;
  }

  const oldEmail = String(existing.email || "").trim().toLowerCase();
  const linkedLogin = (portal.logins || []).find((login) => (
    String(login.employeeId) === oldId || String(login.email || "").trim().toLowerCase() === oldEmail
  ));
  const updatedEmployee = {
    ...existing,
    ...record,
    aadhaarDocument: restoreAttachment(record?.aadhaarDocument === undefined ? existing.aadhaarDocument : record.aadhaarDocument, existing.aadhaarDocument),
    id: employeeId,
    name,
    email,
    // Only Admin may change which dashboard someone can open.
    accessRole: session?.role === "admin"
      ? normalizeRole(record?.accessRole || existing.accessRole)
      : normalizeRole(existing.accessRole),
    department: String(record?.department || existing.department || "General").trim() || "General",
    role: String(record?.role || existing.role || "Employee").trim() || "Employee",
    salary: Number(record?.salary || 0),
    status: record?.status || existing.status || "Active"
  };
  const syncedLogin = {
    id: linkedLogin?.id || `LOGIN-${crypto.randomUUID()}`,
    name,
    email,
    accessRole: updatedEmployee.accessRole,
    employeeId,
    status: updatedEmployee.status
  };
  if (oldEmail && oldEmail === session?.email && (updatedEmployee.accessRole !== normalizeRole(existing.accessRole) || email !== oldEmail)) {
    throw httpError(400, "You cannot change your own login email or dashboard access.");
  }
  const updateRelated = (item) => ({ ...item, employeeId, employeeName: name, ...(item.userEmail !== undefined ? { userEmail: email } : {}), ...(item.employeeEmail !== undefined ? { employeeEmail: email } : {}) });
  const applyEmployeeUpdate = (portal) => ({
    ...portal,
    employees: (portal.employees || []).map((employee) => String(employee.id) === oldId ? updatedEmployee : employee),
    logins: [syncedLogin, ...(portal.logins || []).filter((login) => String(login.id) !== String(linkedLogin?.id) && String(login.employeeId) !== oldId && String(login.email || "").trim().toLowerCase() !== oldEmail && String(login.email || "").trim().toLowerCase() !== email)],
    leaves: (portal.leaves || []).map((leave) => String(leave.employeeId) === oldId ? updateRelated(leave) : leave),
    expenses: (portal.expenses || []).map((expense) => String(expense.employeeId) === oldId ? updateRelated(expense) : expense),
    attendance: (portal.attendance || []).map((attendance) => String(attendance.employeeId) === oldId ? updateRelated(attendance) : attendance),
    tasks: (portal.tasks || []).map((task) => String(task.employeeId) === oldId ? updateRelated(task) : task),
    payslips: (portal.payslips || []).map((payslip) => String(payslip.employeeId) === oldId ? updateRelated(payslip) : payslip)
  });
  const previousUser = oldEmail ? await models.PortalUser.findOne({ email: oldEmail }).lean() : null;
  if (oldEmail && oldEmail !== email) await models.PortalUser.deleteOne({ email: oldEmail });
  // MongoDB cannot update the same path in both $set and $setOnInsert.
  // Keep an existing user's password-change requirement, while assigning the
  // default only when a profile is being linked to a new portal user.
  const userSet = {
    email,
    name,
    role: normalizeRole(updatedEmployee.accessRole),
    status: updatedEmployee.status,
    ...(previousUser?.passwordHash ? { passwordHash: previousUser.passwordHash } : {}),
    ...(previousUser?.mustChangePassword !== undefined ? { mustChangePassword: previousUser.mustChangePassword } : {}),
    // A role change signs the user out so the new role applies immediately.
    ...(previousUser && normalizeRole(previousUser.role) !== normalizeRole(updatedEmployee.accessRole) ? { passwordChangedAt: new Date() } : {}),
    updatedAt: new Date()
  };
  // Linking a profile to a brand-new account issues a temporary password.
  const issuedPassword = previousUser ? null : temporaryPasswordFields();
  const userSetOnInsert = issuedPassword ? issuedPassword.fields : {};
  await models.PortalUser.updateOne(
    { email },
    {
      $set: userSet,
      $setOnInsert: userSetOnInsert
    },
    { upsert: true }
  );
  await Promise.all([
    models.Attendance?.updateMany({ employeeId: oldId }, { $set: { employeeId, employeeName: name, userName: name, userEmail: email } }),
    models.Task?.updateMany({ employeeId: oldId }, { $set: { employeeId, employeeName: name, employeeEmail: email } }),
    models.Payslip?.updateMany({ employeeId: oldId }, { $set: { employeeId, employeeName: name, employeeEmail: email, employeeRole: updatedEmployee.role, department: updatedEmployee.department } }),
    models.Leave?.updateMany({ employeeId: oldId }, { $set: { employeeId, employeeName: name } })
  ].filter(Boolean));
  await updatePortalDocument(models, applyEmployeeUpdate);
  return { employee: stripEmployeeFile(updatedEmployee), login: syncedLogin, temporaryPassword: issuedPassword?.temporaryPassword || "" };
}

function isTaskOwnedBySession(task, session) {
  const ownerEmail = String(task?.employeeEmail || "").trim().toLowerCase();
  const sessionEmail = String(session?.email || "").trim().toLowerCase();
  return Boolean(ownerEmail && sessionEmail && ownerEmail === sessionEmail);
}

async function saveTaskRecord(record, session) {
  const models = await getModelsOrNull();
  const portal = await getRecoveredPortalState();
  const taskId = String(record.id || crypto.randomUUID());
  const existing = models?.Task
    ? await models.Task.findOne({ id: taskId }).lean()
    : (portal.tasks || []).find((item) => String(item.id) === taskId);
  if (existing && session?.role === "employee" && !isTaskOwnedBySession(existing, session)) {
    const error = new Error("You can only update your own task reports.");
    error.status = 403;
    throw error;
  }

  // Employees always file tasks for themselves, whatever the request says.
  const sessionEmployee = session?.role === "employee"
    ? findEmployeeProfileForEmail(portal, session.email) || { id: `LOGIN-${session.email}`, name: session.name || session.email, email: session.email }
    : null;
  const portalEmployee = sessionEmployee ? null : (portal.employees || []).find((item) => String(item.id) === String(record.employeeId));
  const fallbackEmployee = !models && record?.employeeId
    ? {
      id: String(record.employeeId),
      name: String(session?.role === "employee" ? session.name || record.employeeName : record.employeeName || "Employee"),
      email: String(session?.role === "employee" ? session.email : record.employeeEmail || "").trim().toLowerCase()
    }
    : null;
  const selectedEmployee = sessionEmployee || portalEmployee || fallbackEmployee;
  if (!selectedEmployee) {
    const error = new Error("The employee profile for this task was not found.");
    error.status = 400;
    throw error;
  }

  const now = new Date();
  const savedRecord = toTaskDocument({
    ...existing,
    ...record,
    id: taskId,
    employeeId: selectedEmployee.id,
    employeeName: selectedEmployee.name,
    employeeEmail: selectedEmployee.email,
    createdAt: existing?.createdAt || record.createdAt || now,
    updatedAt: now
  }, portal.employees, now);
  if (!savedRecord.title.trim()) {
    const error = new Error("A task title is required.");
    error.status = 400;
    throw error;
  }
  if (!["todo", "progress", "done"].includes(savedRecord.status)) savedRecord.status = "todo";

  const applyTask = (current) => ({
    ...current,
    tasks: [savedRecord, ...(current.tasks || []).filter((item) => String(item.id) !== taskId)]
  });
  if (models?.Task) {
    const { createdAt: taskCreatedAt, ...taskUpdate } = savedRecord;
    await models.Task.updateOne(
      { id: taskId },
      { $set: taskUpdate, $setOnInsert: { createdAt: taskCreatedAt } },
      { upsert: true }
    );
    await updatePortalDocument(models, applyTask);
  } else {
    await writePortalFile(applyTask(portal));
  }
  return savedRecord;
}

async function deleteTaskRecord(id, session) {
  const models = await getModelsOrNull();
  const taskId = String(id);
  const portal = await getRecoveredPortalState();
  const existing = models?.Task
    ? await models.Task.findOne({ id: taskId }).lean()
    : (portal.tasks || []).find((item) => String(item.id) === taskId);
  if (!existing) return;
  if (session?.role === "employee" && !isTaskOwnedBySession(existing, session)) {
    const error = new Error("You can only delete your own task reports.");
    error.status = 403;
    throw error;
  }
  const removeTask = (current) => ({
    ...current,
    tasks: (current.tasks || []).filter((item) => String(item.id) !== taskId)
  });
  if (models?.Task) {
    await models.Task.deleteOne({ id: taskId });
    await updatePortalDocument(models, removeTask);
  } else {
    await writePortalFile(removeTask(portal));
  }
}

// Large embedded files (receipts, Aadhaar scans) are not sent with the portal
// list; the browser loads one on demand from /api/attachments/... instead.
function attachmentStub(file) {
  if (!file?.dataUrl) return file || null;
  const { dataUrl, ...rest } = file;
  return { ...rest, stored: true };
}

function stripEmployeeFile(employee) {
  return employee?.aadhaarDocument?.dataUrl ? { ...employee, aadhaarDocument: attachmentStub(employee.aadhaarDocument) } : employee;
}

function stripPortalAttachments(portal) {
  return {
    ...portal,
    employees: (portal.employees || []).map((employee) => (
      employee?.aadhaarDocument?.dataUrl ? { ...employee, aadhaarDocument: attachmentStub(employee.aadhaarDocument) } : employee
    )),
    expenses: (portal.expenses || []).map((expense) => (
      expense?.receipt?.dataUrl ? { ...expense, receipt: attachmentStub(expense.receipt) } : expense
    )),
    ledger: (portal.ledger || []).map((entry) => (
      entry?.receipt?.dataUrl ? { ...entry, receipt: attachmentStub(entry.receipt) } : entry
    )),
    cashbook: (portal.cashbook || []).map((entry) => (
      entry?.attachment?.dataUrl ? { ...entry, attachment: attachmentStub(entry.attachment) } : entry
    ))
  };
}

// When the browser sends back a record holding only a stub, keep the stored file.
function restoreAttachment(incomingFile, currentFile) {
  if (incomingFile?.stored && !incomingFile.dataUrl && (currentFile?.dataUrl || currentFile?.fileId)) return currentFile;
  return incomingFile;
}

function restoreListAttachments(incoming = [], current = [], field) {
  const currentById = new Map((current || []).map((item) => [String(item?.id), item]));
  return incoming.map((item) => {
    const existing = currentById.get(String(item?.id));
    if (!existing || !item?.[field]?.stored) return item;
    return { ...item, [field]: restoreAttachment(item[field], existing[field]) };
  });
}

// Sections of the portal that Admin/HR still save as whole lists from the
// browser. Everything else (logins, employees, leaves, attendance, tasks,
// payslips, cashbook) has its own API and is never accepted here.
const clientEditableSlices = ["ledger", "expenses", "bills"];

function billInvoiceKey(bill) {
  return String(bill?.invoiceNo || "").trim().toLowerCase();
}

async function savePortalSlices(payload, session) {
  if (session?.role !== "admin" && session?.role !== "hr") throw httpError(403, "Only Admin or HR can save finance and billing records.");
  const incomingSlices = clientEditableSlices.filter((slice) => Array.isArray(payload?.[slice]));
  if (!incomingSlices.length) throw httpError(400, "Nothing to save.");
  const clientRevisions = payload?.sliceRevisions || {};

  for (const slice of incomingSlices) {
    for (const item of payload[slice]) {
      if (!item || typeof item !== "object" || !String(item.id || "").trim()) throw httpError(400, `Every ${slice} record needs an id.`);
    }
  }
  if (incomingSlices.includes("bills")) {
    const seen = new Set();
    for (const bill of payload.bills) {
      const key = billInvoiceKey(bill);
      if (!key) throw httpError(400, "Every bill needs an invoice number.");
      if (seen.has(key)) throw httpError(409, `Invoice number ${bill.invoiceNo} is already used by another bill.`);
      seen.add(key);
    }
  }

  const models = await getModelsOrNull();
  if (!models) {
    const current = normalizePortalState(await getPortalState());
    const next = { ...current };
    for (const slice of incomingSlices) next[slice] = payload[slice];
    await writePortalFile(next);
    return { saved: true, storage: "json", sliceRevisions: next.sliceRevisions || {}, savedAt: new Date().toISOString() };
  }

  let previousBills = [];
  const saved = await updatePortalDocument(models, (portal) => {
    const currentRevisions = portal.sliceRevisions || {};
    for (const slice of incomingSlices) {
      if (Number(clientRevisions[slice] || 0) !== Number(currentRevisions[slice] || 0)) {
        throw httpError(409, "Someone else changed these records at the same time. Your view was refreshed; please try again.");
      }
    }
    previousBills = portal.bills || [];
    const next = { ...portal };
    for (const slice of incomingSlices) next[slice] = payload[slice];
    if (next.expenses !== portal.expenses) next.expenses = restoreListAttachments(next.expenses, portal.expenses, "receipt");
    if (next.ledger !== portal.ledger) next.ledger = restoreListAttachments(next.ledger, portal.ledger, "receipt");
    return next;
    // Compare against the stored portal document itself: it is exactly what the
    // browser received from GET /api/portal, so no unseen record can be dropped.
  }, { recovered: false });

  if (incomingSlices.includes("bills") && models.Bill) {
    const now = new Date();
    const incomingIds = new Set(payload.bills.map((bill) => String(bill.id)));
    const previousById = new Map(previousBills.map((bill) => [String(bill.id), JSON.stringify(bill)]));
    for (const bill of payload.bills) {
      if (previousById.get(String(bill.id)) === JSON.stringify(bill)) continue;
      const savedRecord = toBillDocument(bill, now);
      await models.Bill.updateOne({ id: savedRecord.id }, { $set: savedRecord, $setOnInsert: { createdAt: now } }, { upsert: true });
    }
    const removedIds = previousBills.map((bill) => String(bill.id)).filter((id) => !incomingIds.has(id));
    if (removedIds.length) await models.Bill.deleteMany({ id: { $in: removedIds } });
  }
  return { saved: true, storage: "mongodb", sliceRevisions: saved.sliceRevisions || {}, savedAt: new Date().toISOString() };
}

// Employees submit their own expense claims here instead of saving the portal.
async function createExpenseRecord(record, session) {
  const models = await getModels();
  if (!models) throw httpError(503, "MongoDB storage is required to submit expenses.");
  const amount = Number(record?.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw httpError(400, "Enter a valid expense amount.");
  const date = String(record?.date || "").trim();
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw httpError(400, "Enter a valid expense date.");
  const receiptUrl = String(record?.receipt?.url || "").trim();
  const receiptDataUrl = String(record?.receipt?.dataUrl || "");
  let receipt = null;
  if (/^https:\/\/res\.cloudinary\.com\//i.test(receiptUrl)) {
    receipt = { name: String(record.receipt.name || "receipt").slice(0, 180), type: String(record.receipt.type || "").slice(0, 120), url: receiptUrl, size: Number(record.receipt.size || 0) };
  } else if (receiptDataUrl.startsWith("data:") && receiptDataUrl.length <= 1_000_000) {
    receipt = { name: String(record.receipt.name || "receipt").slice(0, 180), type: String(record.receipt.type || "").slice(0, 120), dataUrl: receiptDataUrl, size: Number(record.receipt.size || 0) };
  }
  if (!receipt) throw httpError(400, "Attach the receipt (image or PDF, up to 700 KB without cloud storage) before submitting.");

  let expense = null;
  await updatePortalDocument(models, (portal) => {
    const employee = findEmployeeProfileForEmail(portal, session.email);
    if (!employee) throw httpError(403, "Your employee profile was not found. Ask Admin to link your login.");
    expense = {
      id: `EXP-${crypto.randomUUID()}`,
      employeeId: employee.id,
      employeeName: employee.name,
      category: String(record?.category || "Other").slice(0, 80),
      amount,
      date: date || toDateString(),
      notes: String(record?.notes || "").trim().slice(0, 1000),
      receipt,
      status: "Pending",
      submittedAt: toDateString()
    };
    return { ...portal, expenses: [expense, ...(portal.expenses || [])] };
  }, { recovered: false });
  return expense;
}

// Employees only receive their own records, never other people's salaries,
// ID numbers, logins, finance or billing data.
function portalForEmployee(portal, session) {
  const email = String(session?.email || "").trim().toLowerCase();
  const employee = findEmployeeProfileForEmail(portal, email);
  const employeeId = String(employee?.id || "");
  const mine = (item) => (
    (employeeId && String(item?.employeeId) === employeeId)
    || String(item?.employeeEmail || item?.userEmail || "").trim().toLowerCase() === email
  );
  return {
    sliceRevisions: {},
    employees: employee ? [employee] : [],
    logins: [],
    ledger: [],
    bills: [],
    cashbook: [],
    expenses: (portal.expenses || []).filter(mine),
    leaves: (portal.leaves || []).filter(mine),
    attendance: (portal.attendance || []).filter(mine),
    tasks: (portal.tasks || []).filter(mine),
    payslips: (portal.payslips || []).filter(mine)
  };
}

// Local JSON mode only (no MongoDB configured).
async function savePortalState(payload) {
  await writePortalFile(payload);
  return { saved: true, storage: "json", savedAt: new Date().toISOString() };
}

async function savePortalAttendanceRecord(record, session) {
  const models = await getModelsOrNull();
  const currentPortal = models ? normalizePortalState(null) : normalizePortalState(await getPortalState());
  const normalizedInput = normalizeAttendanceEmployee(record, currentPortal.employees);
  if (models) {
    const now = new Date();
    const {
      _id: incomingId,
      createdAt: incomingCreatedAt,
      __v,
      checkInAt: incomingCheckInAt,
      checkOutAt: incomingCheckOutAt,
      ...incomingRecord
    } = normalizedInput;
    const recordId = String(normalizedInput.id);
    const existing = await retryMongoOperation(() => models.Attendance.findOne({ id: recordId }).lean());
    if (session?.role === "employee" && existing && String(existing.userEmail || "").trim().toLowerCase() !== session.email) {
      throw httpError(403, "You can only update your own attendance.");
    }
    const checkOut = String(normalizedInput.checkOut || "");
    const savedRecord = {
      ...incomingRecord,
      id: recordId,
      userEmail: String(normalizedInput.userEmail || "").trim().toLowerCase(),
      userName: normalizedInput.employeeName || normalizedInput.userName || "",
      employeeName: normalizedInput.employeeName || normalizedInput.userName || "",
      date: String(normalizedInput.date),
      status: String(normalizedInput.status || "Checked In"),
      checkIn: String(normalizedInput.checkIn || ""),
      checkOut,
      // Keep the original timestamps; only set them the first time.
      checkInAt: existing?.checkInAt || now,
      checkOutAt: checkOut ? (existing?.checkOutAt || now) : null,
      updatedAt: now
    };

    await retryMongoOperation(() => models.Attendance.updateOne(
      { id: savedRecord.id },
      { $set: savedRecord, $setOnInsert: { createdAt: now } },
      { upsert: true }
    ));
    const savedPortalRecord = toPortalAttendanceRecord(savedRecord);
    try {
      await updatePortalDocument(models, (portal) => ({
        ...portal,
        attendance: mergeAttendanceRecords(
          (portal.attendance || []).filter((item) => String(item.id) !== savedPortalRecord.id),
          [savedPortalRecord]
        )
      }), { recovered: false });
    } catch (error) {
      console.error("MongoDB portalState attendance backup failed:", error.message);
    }
    return {
      saved: true,
      storage: "mongodb",
      attendanceRecord: savedPortalRecord,
      savedAt: now.toISOString()
    };
  }

  const current = currentPortal;
  const attendance = [...current.attendance];
  const existingIndex = attendance.findIndex((item) => item.id === normalizedInput.id);
  if (existingIndex >= 0) {
    attendance[existingIndex] = normalizedInput;
  } else {
    attendance.unshift(normalizedInput);
  }
  const next = { ...current, attendance };
  await savePortalState(next);
  return next;
}

async function hydrateAttendanceRecordForSession(record, session) {
  if (session?.role !== "employee") return record;
  const portal = await getRecoveredPortalState();
  const employee = findEmployeeProfileForEmail(portal, session.email);
  if (!employee) throw httpError(403, "Your employee profile was not found. Ask Admin to link your login.");
  // Employees always mark attendance for themselves.
  return {
    ...record,
    employeeId: employee.id,
    employeeName: employee.name || session.name,
    userEmail: session.email
  };
}

async function deletePortalAttendanceRecord(recordId) {
  const id = String(recordId || "").trim();
  if (!id) throw httpError(400, "Attendance record id is required.");

  const models = await getModelsOrNull();
  if (models) {
    await retryMongoOperation(() => models.Attendance.deleteOne({ id }));
    await updatePortalDocument(models, (portal) => (
      (portal.attendance || []).some((record) => String(record.id) === id)
        ? { ...portal, attendance: portal.attendance.filter((record) => String(record.id) !== id) }
        : null
    ), { recovered: false });
    return {
      deleted: true,
      storage: "mongodb",
      deletedId: id,
      savedAt: new Date().toISOString()
    };
  }

  const current = normalizePortalState(await getPortalState());
  const next = {
    ...current,
    attendance: (current.attendance || []).filter((record) => record.id !== id)
  };
  await savePortalState(next);
  return next;
}

function findUserInPortalPayload(payload, email) {
  const users = [...(payload?.logins || []), ...(payload?.employees || [])];
  const user = users.find((item) => item.email?.trim().toLowerCase() === email);
  if (!user) return null;
  return { email, name: user.name || "", role: normalizeRole(user.accessRole), mustChangePassword: true, stored: true };
}

async function findRegisteredUser(email) {
  const normalizedEmail = String(email || "").trim().toLowerCase();
  if (!normalizedEmail) return null;

  const models = await getModelsOrNull();
  if (models) {
    // A stored portal user always wins, so a changed HR/Admin password is
    // honoured and a removed login stops working.
    const user = await models.PortalUser.findOne({ email: normalizedEmail }).lean();
    if (user) {
      return {
        email: normalizedEmail,
        name: user.name || "",
        role: normalizeRole(user.role),
        status: user.status || "Active",
        passwordHash: user.passwordHash || "",
        passwordChangedAt: user.passwordChangedAt || null,
        mustChangePassword: user.mustChangePassword !== false,
        stored: true
      };
    }
  }

  if (bootstrapAdmin.email && bootstrapAdmin.password && normalizedEmail === bootstrapAdmin.email) {
    return { email: normalizedEmail, name: bootstrapAdmin.name, role: "admin", passwordHash: "", mustChangePassword: true, builtIn: true };
  }
  if (models) return null;
  return findUserInPortalPayload(await readPortalFile(), normalizedEmail);
}

async function getNextId(model) {
  const latest = await model.findOne({ id: { $type: "number" } }).sort({ id: -1 }).lean();
  return Number(latest?.id || 0) + 1;
}

async function getPeopleModels() {
  const models = await getModels();
  if (!models) throw new Error("MongoDB connection string is missing. Set MONGODB_URI or MONGODB_CONNECTION_STRING.");
  return models;
}

const appTimeZone = process.env.APP_TIME_ZONE || "Asia/Kolkata";

// Calendar date in the company's time zone (servers run in UTC, which put
// early-morning check-ins on the previous day).
function toDateString(value = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: appTimeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(value);
}

const app = express();
const corsOrigins = (process.env.CORS_ORIGINS || "http://127.0.0.1:5174,http://localhost:5174")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

function isLocalDevOrigin(origin) {
  return /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin || "");
}

function isVercelOrigin(origin) {
  try {
    const { hostname, protocol } = new URL(origin);
    return protocol === "https:" && hostname.endsWith(".vercel.app");
  } catch {
    return false;
  }
}

app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" }
}));
app.use(cors({
  origin(origin, callback) {
    if (!origin || corsOrigins.includes(origin) || isLocalDevOrigin(origin) || isVercelOrigin(origin)) {
      callback(null, true);
      return;
    }
    callback(new Error("Origin is not allowed by CORS."));
  },
  credentials: false,
  exposedHeaders: ["X-Session-Token", "X-Attachment-Name"]
}));
app.use(express.json({ limit: "10mb" }));

app.use(async (req, res, next) => {
  // Express matches routes case-insensitively, so the access check must too.
  const pathValue = req.path.toLowerCase().replace(/\/+$/, "") || "/";
  const isPublicApi = pathValue.startsWith("/api/auth/")
    || pathValue.startsWith("/api/health")
    || pathValue === "/api/ping";
  if (!(pathValue === "/api" || pathValue.startsWith("/api/")) || isPublicApi) return next();

  try {
    const session = validateBearerToken(req.get("authorization"));
    if (!session) return res.status(401).json({ error: "Authentication required." });

    // Re-check the account on every request so deleted logins, role changes
    // and password changes/resets take effect immediately.
    const registered = await findRegisteredUser(session.email);
    if (!registered || registered.role !== session.role || String(registered.status || "Active").toLowerCase() === "inactive") {
      return res.status(401).json({ error: "Your login access has changed. Please sign in again." });
    }
    const passwordChangedAtMs = registered.passwordChangedAt ? new Date(registered.passwordChangedAt).getTime() : 0;
    const issuedAtMs = Number(session.issuedAtMs || 0) || Number(session.issuedAt || 0) * 1000;
    if (passwordChangedAtMs && issuedAtMs < passwordChangedAtMs) {
      return res.status(401).json({ error: "Your password was changed. Please sign in again." });
    }
    if (session.mustChangePassword) {
      return res.status(403).json({ error: "Change your initial password before continuing.", code: "PASSWORD_CHANGE_REQUIRED" });
    }
    if (!isAllowed(session, pathValue, req.method)) return res.status(403).json({ error: "This role cannot access this API route." });

    req.session = { ...session, name: registered.name || session.name };
    // Sliding sign-in: hand an active user a fresh token now and then, so only
    // a week without using the app signs them out.
    if (Math.floor(Date.now() / 1000) - Number(session.issuedAt || 0) >= sessionRenewAfterSeconds) {
      res.set("X-Session-Token", createToken({ email: session.email, name: req.session.name, role: session.role, provider: session.provider }));
    }
    next();
  } catch (error) {
    next(error);
  }
});

app.get("/", (_req, res) => res.json({ ok: true, service: "ProntotechPeople.Api.Node" }));
app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    checkedAt: new Date().toISOString(),
    mongoConfigured: isMongoConfigured()
  });
});

app.get("/api/health/mongodb", async (_req, res) => {
  if (getMongoConnectionStatus() === "connecting") {
    return res.json({
      ok: true,
      checkedAt: new Date().toISOString(),
      storage: "connecting"
    });
  }

  const models = await getModelsOrNull().catch(() => null);
  res.json({
    ok: true,
    checkedAt: new Date().toISOString(),
    storage: models ? "mongodb" : getMongoConnectionStatus() === "connecting" ? "connecting" : "fallback"
  });
});

app.get("/api/notifications/vapid-public-key", (req, res) => {
  if (!canReceiveLeaveAlerts(req.session)) return res.status(403).json({ error: "This login is not an approved leave-alert recipient." });
  if (!isWebPushConfigured()) return res.status(503).json({ error: "Phone notifications have not been configured on the server yet." });
  res.json({ publicKey: vapidPublicKey });
});

app.post("/api/notifications/subscriptions", async (req, res, next) => {
  try {
    if (!canReceiveLeaveAlerts(req.session)) return res.status(403).json({ error: "This login is not an approved leave-alert recipient." });
    const subscription = req.body?.subscription;
    const endpoint = String(subscription?.endpoint || "").trim();
    const p256dh = String(subscription?.keys?.p256dh || "").trim();
    const auth = String(subscription?.keys?.auth || "").trim();
    if (!endpoint || !p256dh || !auth) return res.status(400).json({ error: "A valid phone notification subscription is required." });
    const models = await getModels();
    if (!models?.PushSubscription) return res.status(503).json({ error: "MongoDB storage is required for phone notifications." });
    const now = new Date();
    await models.PushSubscription.updateOne(
      { endpoint },
      { $set: { endpoint, keys: { p256dh, auth }, email: req.session.email, role: "leave-alert-recipient", userAgent: String(req.get("user-agent") || ""), updatedAt: now }, $setOnInsert: { createdAt: now } },
      { upsert: true }
    );
    res.status(201).json({ saved: true });
  } catch (error) {
    next(error);
  }
});

app.get("/api/ping", async (_req, res) => {
  const checkedAt = new Date().toISOString();
  const models = await getModelsOrNull().catch(() => null);
  if (!models) {
    return res.json({
      ok: true,
      checkedAt,
      storage: "fallback",
      warmed: false
    });
  }

  await models.PortalState.findOne({ _id: "main" }).select("_id").lean();
  res.json({
    ok: true,
    checkedAt,
    storage: "mongodb",
    warmed: true
  });
});

app.post("/api/auth/password", async (req, res, next) => {
  try {
    if (!tokenSecret) throw authConfigError();
    const email = String(req.body?.email || "").trim().toLowerCase();
    const selectedRole = normalizeRole(req.body?.selectedRole);
    const password = String(req.body?.password || "").trim();

    const registered = await findRegisteredUser(email);
    const isInactive = String(registered?.status || "Active").toLowerCase() === "inactive";

    if (registered && !isInactive && isBootstrapAdminPassword(email, password, registered) && selectedRole === "admin") {
      const user = { email, name: registered.name || bootstrapAdmin.name, role: "admin", provider: "password", mustChangePassword: true };
      return res.json({ token: createToken(user), user });
    }

    if (!registered || isInactive || registered.role !== selectedRole || !verifyUserPassword(password, registered)) {
      return res.status(401).json({ error: "Invalid password login." });
    }

    // Upgrade legacy HMAC hashes to salted scrypt hashes on successful sign-in.
    if (registered.stored && isLegacyPasswordHash(registered.passwordHash)) {
      const models = await getModelsOrNull();
      await models?.PortalUser.updateOne({ email }, { $set: { passwordHash: hashPassword(password), updatedAt: new Date() } });
    }

    const user = {
      email,
      name: registered.name,
      role: selectedRole,
      provider: "password",
      mustChangePassword: !registered.passwordHash || registered.mustChangePassword === true
    };
    res.json({ token: createToken(user), user });
  } catch (error) {
    next(error);
  }
});

app.post("/api/auth/change-password", async (req, res, next) => {
  try {
  const session = validateBearerToken(req.get("authorization"));
  if (!session) return res.status(401).json({ error: "Authentication required." });

  const currentPassword = String(req.body?.currentPassword || "").trim();
  const newPassword = String(req.body?.newPassword || "").trim();
  if (newPassword.length < 8 || !/[A-Za-z]/.test(newPassword) || !/\d/.test(newPassword)) {
    return res.status(400).json({ error: "New password must be at least 8 characters and include letters and numbers." });
  }
  if (newPassword === currentPassword) return res.status(400).json({ error: "Choose a new password that is different from the initial password." });

  const models = await getModels();
  if (!models) return res.status(503).json({ error: "MongoDB storage is required to change passwords." });

  const registered = await findRegisteredUser(session.email);
  const currentPasswordValid = isBootstrapAdminPassword(session.email, currentPassword, registered)
    || verifyUserPassword(currentPassword, registered);
  if (!registered || registered.role !== session.role || !currentPasswordValid) {
    return res.status(401).json({ error: "Current password is incorrect." });
  }

  await models.PortalUser.updateOne(
    { email: session.email },
    {
      $set: {
        email: session.email,
        name: registered.name || session.name,
        role: session.role,
        passwordHash: hashPassword(newPassword),
        mustChangePassword: false,
        passwordChangedAt: new Date(),
        updatedAt: new Date()
      }
    },
    { upsert: true }
  );

  const user = { ...session, provider: "password", mustChangePassword: false };
  res.json({ token: createToken(user), user });
  } catch (error) {
    next(error);
  }
});

app.post("/api/auth/reset-password", async (req, res, next) => {
  try {
  const session = validateBearerToken(req.get("authorization"));
  if (!session || session.mustChangePassword) return res.status(401).json({ error: "Authentication required." });
  const sessionUser = await findRegisteredUser(session.email);
  if (session.role !== "admin" || sessionUser?.role !== "admin") return res.status(403).json({ error: "Only Admin can reset passwords." });

  const email = String(req.body.email || "").trim().toLowerCase();
  const role = normalizeRole(req.body.role || "employee");
  if (!email) return res.status(400).json({ error: "Email is required." });

  const models = await getModels();
  if (!models) return res.status(503).json({ error: "MongoDB storage is required to reset passwords." });

  const registered = await findRegisteredUser(email);
  if (!registered || registered.role !== role) {
    return res.status(404).json({ error: "Login user was not found for this dashboard." });
  }

  const { temporaryPassword, fields } = temporaryPasswordFields();
  await models.PortalUser.updateOne(
    { email },
    {
      $set: {
        email,
        name: registered.name || "",
        role,
        status: "Active",
        ...fields,
        // Signs out every existing session of this user.
        passwordChangedAt: new Date(),
        updatedAt: new Date()
      }
    },
    { upsert: true }
  );

  res.json({ reset: true, email, temporaryPassword });
  } catch (error) {
    next(error);
  }
});

app.post("/api/auth/google", async (req, res) => {
  if (!googleClientId) return res.status(401).json({ error: "Google client ID is missing on the server." });
  try {
    const ticket = await googleClient.verifyIdToken({ idToken: req.body.credential, audience: googleClientId });
    const payload = ticket.getPayload();
    if (!payload?.email || payload.email_verified !== true) return res.status(401).json({ error: "This Google account email is not verified." });
    const email = payload.email.trim().toLowerCase();
    const selectedRole = normalizeRole(req.body.selectedRole);
    const registered = await findRegisteredUser(email);
    const role = registered?.role;
    if (!registered || role !== selectedRole || String(registered.status || "Active").toLowerCase() === "inactive") return res.status(401).json({ error: "This Google account is not registered for dashboard access." });
    const user = { email, name: registered.name || payload.name || email, role, provider: "google", picture: payload.picture };
    res.json({ token: createToken(user), user });
  } catch {
    res.status(401).json({ error: "Invalid Google credential." });
  }
});

app.get("/api/portal", async (req, res, next) => {
  try {
    let state = await getPortalState();
    // One-time move of files saved inside records before they had their own
    // collection. A failure here never blocks loading the portal.
    if (hasEmbeddedFiles(state) && req.session?.role !== "employee") {
      const models = await getModelsOrNull();
      if (models?.PortalFile) {
        try {
          await updatePortalDocument(models, (portal) => portal, { recovered: false });
          state = await getPortalState();
        } catch (error) {
          console.error("Moving stored files to their own collection failed", error);
        }
      }
    }
    const portal = stripPortalAttachments(state);
    if (req.session?.role !== "employee") return res.json(portal);
    res.json(portalForEmployee(portal, req.session));
  } catch (error) {
    next(error);
  }
});

app.get("/api/attachments/:kind/:id", async (req, res, next) => {
  try {
    const kind = String(req.params.kind || "").toLowerCase();
    const id = String(req.params.id || "");
    const portal = await getPortalState();
    const isManager = req.session.role === "admin" || req.session.role === "hr";
    const ownEmployee = findEmployeeProfileForEmail(portal, req.session.email);
    let file = null;
    if (kind === "expense") {
      const expense = (portal.expenses || []).find((item) => String(item.id) === id)
        || (portal.ledger || []).find((item) => String(item.id) === id);
      if (expense && (isManager || String(expense.employeeId) === String(ownEmployee?.id))) file = expense.receipt;
    } else if (kind === "employee") {
      const employee = (portal.employees || []).find((item) => String(item.id) === id);
      if (employee && (isManager || String(employee.id) === String(ownEmployee?.id))) file = employee.aadhaarDocument;
    }
    file = await readStoredFile(file);
    if (!file?.dataUrl && !file?.url) return res.status(404).json({ error: "The file was not found." });
    res.set("Cache-Control", "private, max-age=300");
    res.json({ name: file.name || "attachment", type: file.type || "", dataUrl: file.dataUrl || "", url: file.url || "" });
  } catch (error) {
    next(error);
  }
});

app.get("/api/payslips", async (req, res, next) => {
  try {
    const models = await getModels();
    if (!models?.Payslip) return res.status(503).json({ error: "MongoDB storage is required for payslips." });
    const query = req.session.role === "employee" ? { employeeEmail: req.session.email } : {};
    res.json(await models.Payslip.find(query).sort({ month: -1, updatedAt: -1 }).lean());
  } catch (error) {
    next(error);
  }
});

app.post("/api/payslips", async (req, res, next) => {
  try {
    if (req.session.role !== "admin" && req.session.role !== "hr") return res.status(403).json({ error: "Only Admin or Accountant can issue payslips." });
    res.status(201).json(await savePayslipRecord(req.body, req.session));
  } catch (error) {
    if (error?.code === 11000) return res.status(409).json({ error: "A payslip already exists for this employee and month." });
    next(error);
  }
});

app.put("/api/payslips/:id", async (req, res, next) => {
  try {
    if (req.session.role !== "admin" && req.session.role !== "hr") return res.status(403).json({ error: "Only Admin or Accountant can update payslips." });
    res.json(await savePayslipRecord({ ...req.body, id: req.params.id }, req.session));
  } catch (error) {
    if (error?.code === 11000) return res.status(409).json({ error: "A payslip already exists for this employee and month." });
    next(error);
  }
});

app.patch("/api/payslips/:id/verify", async (req, res, next) => {
  try {
    if (req.session.role !== "admin") return res.status(403).json({ error: "Only Admin can verify payslips." });
    res.json(await verifyPayslipRecord(req.params.id, req.session));
  } catch (error) {
    next(error);
  }
});

app.delete("/api/payslips/:id", async (req, res, next) => {
  try {
    if (req.session.role !== "admin" && req.session.role !== "hr") return res.status(403).json({ error: "Only Admin or Accountant can delete payslips." });
    await deletePayslipRecord(req.params.id);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

app.delete("/api/bills/:id", async (req, res, next) => {
  try {
    if (req.session.role !== "admin" && req.session.role !== "hr") return res.status(403).json({ error: "Only Admin or Accountant can delete bills." });
    await deleteBillRecord(req.params.id);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

app.get("/api/cashbook", async (req, res, next) => {
  try {
    if (req.session.role !== "admin" && req.session.role !== "hr") return res.status(403).json({ error: "Only Admin or Accountant can view cashbook entries." });
    const models = await getModels();
    if (!models?.Cashbook) return res.status(503).json({ error: "MongoDB storage is required for cashbook entries." });
    const requestedPage = Number.parseInt(req.query.page, 10);
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const requestedMonth = String(req.query.month || "").trim();
    const page = Number.isFinite(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    // The Cashbook is filtered by month in the UI. Keep enough list capacity
    // for a complete month (or the current full history) without pagination.
    const limit = Math.min(Number.isFinite(requestedLimit) && requestedLimit > 0 ? requestedLimit : 1000, 1000);
    const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(requestedMonth) ? requestedMonth : "";
    const filter = month ? { date: { $regex: `^${month}-` } } : {};
    const [total, availableDates] = await Promise.all([
      models.Cashbook.countDocuments(filter),
      models.Cashbook.distinct("date")
    ]);
    // Select only list-safe fields. Older entries may contain large legacy
    // attachment payloads or extra fields; returning those can make a Vercel
    // response fail even though the MongoDB query itself succeeds.
    const entries = await models.Cashbook.find(filter, {
      id: 1,
      type: 1,
      amount: 1,
      description: 1,
      paymentMode: 1,
      date: 1,
      createdBy: 1,
      createdAt: 1,
      updatedAt: 1,
      "attachment.name": 1,
      "attachment.type": 1,
      "attachment.url": 1
    })
      .sort({ date: -1, updatedAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();
    // Do not return base64 bill files in the list response: hundreds of files
    // can exceed Vercel's response-size limit and hide the entire cashbook.
    const months = [...new Set(availableDates
      .map((date) => String(date || "").slice(0, 7))
      .filter((date) => /^\d{4}-(0[1-9]|1[0-2])$/.test(date)))]
      .sort((first, second) => second.localeCompare(first));
    res.json({ total, page, limit, month, months, totalPages: Math.max(1, Math.ceil(total / limit)), entries: entries.map((entry) => ({
      ...toPortalCashbookRecord(entry),
      // The list query intentionally excludes attachment.dataUrl so it stays
      // small. Use the retained file metadata to tell the client a bill is
      // available; the full data is fetched only after “View Bill” is clicked.
      attachment: entry.attachment?.name ? { name: entry.attachment.name, type: entry.attachment.type || "", url: entry.attachment.url || "" } : null
    })) });
  } catch (error) {
    next(error);
  }
});

app.get("/api/cashbook/:id/attachment", async (req, res, next) => {
  try {
    if (req.session.role !== "admin" && req.session.role !== "hr") return res.status(403).json({ error: "Only Admin or HR can view cashbook bills." });
    const models = await getModels();
    if (!models?.Cashbook) return res.status(503).json({ error: "MongoDB storage is required for cashbook bills." });
    const entry = await retryMongoOperation(() => (
      models.Cashbook.findOne({ id: String(req.params.id) }, { attachment: 1 }).lean()
    ));
    const attachment = entry?.attachment;
    if (attachment?.url && /^https:\/\/res\.cloudinary\.com\//i.test(String(attachment.url))) return res.redirect(302, String(attachment.url));
    if (!attachment?.dataUrl) return res.status(404).json({ error: "No bill is attached to this cashbook entry." });
    const dataUrl = String(attachment.dataUrl);
    const match = dataUrl.match(/^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!match) return res.status(422).json({ error: "This attached bill has an unsupported file format." });
    const file = Buffer.from(match[2].replace(/\s/g, ""), "base64");
    if (!file.length) return res.status(422).json({ error: "This attached bill is empty." });
    const fileName = String(attachment.name || "attachment").slice(0, 180).replace(/[\r\n"]/g, "_");
    const contentType = String(attachment.type || match[1] || "application/octet-stream").slice(0, 120);
    res.set({
      "Cache-Control": "private, max-age=300",
      "Content-Disposition": `inline; filename="${fileName}"`,
      "X-Attachment-Name": encodeURIComponent(fileName)
    });
    res.type(contentType).send(file);
  } catch (error) {
    next(error);
  }
});

app.post("/api/cashbook/upload-signature", (req, res) => {
  if (req.session.role !== "admin" && req.session.role !== "hr") return res.status(403).json({ error: "Only Admin or HR can upload cashbook bills." });
  const config = getCloudinaryConfig();
  if (!config) return res.status(503).json({ error: "Cloudinary bill storage is not configured yet." });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = crypto.createHash("sha1")
    .update(`folder=${cloudinaryFolder}&timestamp=${timestamp}${config.apiSecret}`)
    .digest("hex");
  res.json({ cloudName: config.cloudName, apiKey: config.apiKey, folder: cloudinaryFolder, timestamp, signature });
});

app.post("/api/uploads/receipt-signature", (req, res) => {
  const config = getCloudinaryConfig();
  if (!config) return res.status(503).json({ error: "Cloud receipt storage is not configured." });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = crypto.createHash("sha1")
    .update(`folder=${cloudinaryReceiptFolder}&timestamp=${timestamp}${config.apiSecret}`)
    .digest("hex");
  res.json({ cloudName: config.cloudName, apiKey: config.apiKey, folder: cloudinaryReceiptFolder, timestamp, signature });
});

app.post("/api/cashbook", async (req, res, next) => {
  try {
    if (req.session.role !== "admin" && req.session.role !== "hr") return res.status(403).json({ error: "Only Admin or Accountant can add cashbook entries." });
    res.status(201).json(await saveCashbookRecord(req.body, req.session));
  } catch (error) {
    next(error);
  }
});

app.put("/api/cashbook/:id", async (req, res, next) => {
  try {
    if (req.session.role !== "admin" && req.session.role !== "hr") return res.status(403).json({ error: "Only Admin or Accountant can update cashbook entries." });
    res.json(await saveCashbookRecord({ ...req.body, id: req.params.id }, req.session));
  } catch (error) {
    next(error);
  }
});

app.delete("/api/cashbook/:id", async (req, res, next) => {
  try {
    if (req.session.role !== "admin" && req.session.role !== "hr") return res.status(403).json({ error: "Only Admin or Accountant can delete cashbook entries." });
    await deleteCashbookRecord(req.params.id);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

app.post("/api/cashbook/backup", async (req, res, next) => {
  try {
    if (req.session.role !== "admin" && req.session.role !== "hr") return res.status(403).json({ error: "Only Admin or Accountant can back up cashbook entries." });
    const models = await getModels();
    if (!models?.CashbookBackup) return res.status(503).json({ error: "MongoDB storage is required for cashbook backups." });
    const storedEntries = await models.Cashbook.find({}).sort({ date: -1, updatedAt: -1, _id: -1 }).lean();
    let portalEntries = [];
    try {
      portalEntries = (await getPortalDocumentState(models)).cashbook || [];
    } catch (error) {
      console.error("Cashbook backup portal fallback read failed:", error.message);
    }
    const entries = mergeCashbookRecords(portalEntries, storedEntries.map(toPortalCashbookRecord));
    res.status(201).json(await createCashbookBackup(models, entries, "manual"));
  } catch (error) {
    next(error);
  }
});

app.post("/api/leaves", async (req, res, next) => {
  try {
    res.status(201).json(await saveLeaveRecord(req.body, req.session));
  } catch (error) {
    next(error);
  }
});

app.patch("/api/leaves/:id", async (req, res, next) => {
  try {
    if (req.session.role !== "admin" && req.session.role !== "hr") return res.status(403).json({ error: "Only Admin or HR can approve leave requests." });
    res.json(await updateLeaveStatusRecord(req.params.id, req.body?.status));
  } catch (error) {
    next(error);
  }
});

app.delete("/api/leaves/:id", async (req, res, next) => {
  try {
    await deleteLeaveRecord(req.params.id, req.session);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

app.post("/api/logins", async (req, res, next) => {
  try {
    if (req.session.role !== "admin") return res.status(403).json({ error: "Only Admin can add login access." });
    res.status(201).json(await createLoginRecord(req.body));
  } catch (error) {
    next(error);
  }
});

app.put("/api/logins/:id", async (req, res, next) => {
  try {
    if (req.session.role !== "admin") return res.status(403).json({ error: "Only Admin can change login access." });
    res.json(await updateLoginRecord(req.params.id, req.body, req.session));
  } catch (error) {
    next(error);
  }
});

app.post("/api/employees", async (req, res, next) => {
  try {
    if (req.session.role !== "admin") return res.status(403).json({ error: "Only Admin can add employees." });
    res.status(201).json(await createEmployeeRecord(req.body));
  } catch (error) {
    next(error);
  }
});

app.post("/api/expenses", async (req, res, next) => {
  try {
    if (req.session.role !== "employee") return res.status(403).json({ error: "Admin and HR add expenses from the finance screen." });
    res.status(201).json(await createExpenseRecord(req.body, req.session));
  } catch (error) {
    next(error);
  }
});

app.delete("/api/logins/:id", async (req, res, next) => {
  try {
    if (req.session.role !== "admin") return res.status(403).json({ error: "Only Admin can delete login access." });
    await deleteLoginRecord(req.params.id, req.session);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

app.delete("/api/employees/:id", async (req, res, next) => {
  try {
    if (req.session.role !== "admin") return res.status(403).json({ error: "Only Admin can delete employees." });
    await deleteEmployeeRecord(req.params.id, req.session);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

app.put("/api/employees/:id", async (req, res, next) => {
  try {
    if (req.session.role !== "admin" && req.session.role !== "hr") return res.status(403).json({ error: "Only Admin or HR can update employee details." });
    res.json(await updateEmployeeRecord(req.params.id, req.body, req.session));
  } catch (error) {
    next(error);
  }
});

app.get("/api/portal/me", async (req, res, next) => {
  try {
    const portal = await getRecoveredPortalState();
    const employee = findEmployeeProfileForEmail(portal, req.session?.email);
    if (!employee) return res.status(404).json({ error: "Employee profile was not found for this login." });
    const email = String(req.session.email || "").trim().toLowerCase();
    const attendance = (portal.attendance || [])
      .map((record) => normalizeAttendanceEmployee(record, portal.employees))
      .filter((record) => record.userEmail?.trim().toLowerCase() === email || record.employeeId === employee.id);
    res.json({ employee: stripPortalAttachments({ employees: [employee] }).employees[0], attendance });
  } catch (error) {
    next(error);
  }
});

app.get("/api/portal/recover", async (req, res, next) => {
  try {
    if (req.session?.role !== "admin") return res.status(403).json({ error: "Only Admin can recover portal data." });
    const models = await getModelsOrNull();
    if (!models) return res.status(503).json({ error: "Shared database storage is required for recovery." });
    res.json(stripPortalAttachments(await getRecoveredPortalState()));
  } catch (error) {
    next(error);
  }
});

app.get("/api/public/attendance", async (_req, res, next) => {
  try {
    const models = await getModelsOrNull();
    if (!models) {
      return res.status(503).json({ error: "Shared database storage is required for attendance." });
    }
    const portal = normalizePortalState(await getPortalState());
    res.json({
      employees: portal.employees || [],
      attendance: portal.attendance || []
    });
  } catch (error) {
    next(error);
  }
});

app.put("/api/portal", async (req, res, next) => {
  try {
    res.json(await savePortalSlices(req.body, req.session));
  } catch (error) {
    next(error);
  }
});

app.post("/api/portal/attendance-record", async (req, res, next) => {
  try {
    const models = await getModelsOrNull();
    if (!models) {
      return res.status(503).json({ error: "Shared database storage is required for attendance." });
    }
    const record = await hydrateAttendanceRecordForSession(req.body?.record, req.session);
    if (!record?.id || !record?.employeeId || !/^\d{4}-\d{2}-\d{2}$/.test(String(record?.date || ""))) {
      return res.status(400).json({ error: "Attendance record is incomplete." });
    }

    const savedPortal = await savePortalAttendanceRecord({
      ...record,
      employeeName: String(record.employeeName || ""),
      status: String(record.status || "Checked In"),
      checkIn: String(record.checkIn || ""),
      checkOut: String(record.checkOut || "")
    }, req.session);
    res.json(savedPortal);
  } catch (error) {
    next(error);
  }
});

app.post("/api/public/attendance-record", async (req, res, next) => {
  try {
    const models = await getModelsOrNull();
    if (!models) {
      return res.status(503).json({ error: "Shared database storage is required for attendance." });
    }
    const record = req.body?.record;
    if (!record?.id || !record?.employeeId || !/^\d{4}-\d{2}-\d{2}$/.test(String(record?.date || ""))) {
      return res.status(400).json({ error: "Attendance record is incomplete." });
    }

    const savedPortal = await savePortalAttendanceRecord({
      ...record,
      employeeName: String(record.employeeName || ""),
      status: String(record.status || "Checked In"),
      checkIn: String(record.checkIn || ""),
      checkOut: String(record.checkOut || "")
    }, req.session);
    res.json(savedPortal);
  } catch (error) {
    next(error);
  }
});

app.delete("/api/portal/attendance-record/:id", async (req, res, next) => {
  try {
    res.json(await deletePortalAttendanceRecord(req.params.id));
  } catch (error) {
    next(error);
  }
});

app.post("/api/attendance/check-in", async (req, res, next) => {
  try {
    const { Attendance } = await getPeopleModels();
    // Employees can only check themselves in; Admin/HR may name an employee.
    const userEmail = req.session.role === "employee"
      ? req.session.email
      : String(req.body?.userEmail || "").trim().toLowerCase();
    if (!userEmail) return res.status(400).json({ error: "Employee email is required." });
    const today = toDateString();
    const existing = await Attendance.findOne({ userEmail, date: today }).sort({ id: -1 }).lean();
    if (existing && !existing.checkOutAt) return res.status(201).json(existing);
    const record = {
      id: await getNextId(Attendance),
      employeeId: String(req.body?.employeeId || ""),
      userEmail,
      userName: String(req.body?.userName || userEmail),
      date: today,
      checkInAt: new Date(),
      checkOutAt: null,
      workedSeconds: existing?.workedSeconds || 0,
      status: String(req.body?.status || "In")
    };
    await Attendance.create(record);
    res.status(201).location(`/api/attendance/${record.id}`).json(record);
  } catch (error) {
    next(error);
  }
});

app.post("/api/attendance/check-out", async (req, res, next) => {
  try {
    const { Attendance } = await getPeopleModels();
    const today = toDateString();
    const userEmail = req.session.role === "employee"
      ? req.session.email
      : String(req.body?.userEmail || "").trim().toLowerCase();
    if (!userEmail) return res.status(400).json({ error: "Employee email is required." });
    const record = await Attendance.findOne({ userEmail, date: today, checkOutAt: null }).sort({ id: -1 }).lean();
    if (!record) {
      const latest = await Attendance.findOne({ userEmail, date: today }).sort({ id: -1 }).lean();
      return latest ? res.json(latest) : res.sendStatus(404);
    }
    const checkOutAt = new Date();
    const workedSeconds = Number(record.workedSeconds || 0) + Math.max(0, Math.floor((checkOutAt - record.checkInAt) / 1000));
    const updated = { ...record, checkOutAt, workedSeconds, status: "Checked out" };
    await Attendance.replaceOne({ id: record.id }, updated);
    res.json(updated);
  } catch (error) {
    next(error);
  }
});

app.get("/api/tasks", async (req, res, next) => {
  try {
    const models = await getModelsOrNull();
    const employeeEmail = String(req.session?.email || "").trim().toLowerCase();
    const records = models?.Task
      ? await models.Task.find(req.session?.role === "employee" ? { employeeEmail } : {}).sort({ date: -1, updatedAt: -1, _id: -1 }).lean()
      : (await getRecoveredPortalState()).tasks || [];
    const visibleRecords = req.session?.role === "employee"
      ? records.filter((task) => String(task.employeeEmail || "").trim().toLowerCase() === employeeEmail)
      : records;
    res.json(mergeTaskRecords([], visibleRecords));
  } catch (error) {
    next(error);
  }
});

app.post("/api/tasks", async (req, res, next) => {
  try {
    const task = await saveTaskRecord(req.body, req.session);
    res.status(201).location(`/api/tasks/${task.id}`).json(task);
  } catch (error) {
    next(error);
  }
});

app.put("/api/tasks/:id", async (req, res, next) => {
  try {
    res.json(await saveTaskRecord({ ...req.body, id: req.params.id }, req.session));
  } catch (error) {
    next(error);
  }
});

app.delete("/api/tasks/:id", async (req, res, next) => {
  try {
    await deleteTaskRecord(req.params.id, req.session);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

app.use((error, _req, res, _next) => {
  if (!error.status || error.status >= 500) console.error(error);
  res.status(error.status || 500).json({ error: error.status ? error.message : "Server error.", detail: process.env.NODE_ENV === "production" ? undefined : error.message });
});

export default app;
