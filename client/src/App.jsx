import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import { jsPDF } from "jspdf";
import brandLogoImage from "./assets/prontotech-logo.png";

// Browser storage keys keep their original names so signed-in users are not
// logged out by the rebrand.
const STORAGE_KEY = "inspite.people.role.portal";
const SESSION_KEY = "inspite.people.role.session";
const LOCAL_PASSWORDS_KEY = "inspite.people.local.passwords";
const REMEMBERED_EMAIL_KEY = "inspite.people.remembered.email";
const API_URL = import.meta.env.VITE_API_URL || (import.meta.env.DEV ? "http://127.0.0.1:5018" : "");
// Browser-only password logins were removed: every sign-in goes through the API.
const LOCAL_PASSWORD_FALLBACK_ENABLED = false;
const CASHBOOK_BACKUP_KEY = "inspite-cashbook-backup";
const COMPANY_DISPLAY_NAME = "Prontotech AI Solutions";
// Name printed on new invoices; existing invoices keep the name they were saved with.
const COMPANY_LEGAL_NAME = "Prontotech AI Solutions";
// Sections of the shared portal that Admin/HR save through PUT /api/portal.
const EDITABLE_PORTAL_SLICES = ["ledger", "expenses", "bills"];
const CHECKIN_LOCATION = {
  latitude: Number(import.meta.env.VITE_CHECKIN_LATITUDE || 10.0005506),
  longitude: Number(import.meta.env.VITE_CHECKIN_LONGITUDE || 76.3495145),
  radiusMeters: Number(import.meta.env.VITE_CHECKIN_RADIUS_METERS || 200)
};

const roles = {
  admin: { title: "Admin" },
  hr: { title: "HR / Accountant" },
  employee: { title: "Employee" }
};

const seedState = {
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

function today() {
  return dateInputValue(new Date());
}

function uid(prefix) {
  if (window.crypto?.randomUUID) return `${prefix}-${window.crypto.randomUUID()}`;
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function readState() {
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    return ensureEmployeeProfilesForLogins(saved ? { ...seedState, ...JSON.parse(saved) } : seedState);
  } catch {
    return seedState;
  }
}

function writeState(value) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    // The UI remains usable even if browser storage is unavailable.
  }
}

// Remove every cached copy of portal data from this browser, so the next
// person who signs in on the same device cannot see it.
function clearLocalPortalData() {
  try {
    [STORAGE_KEY, SESSION_KEY, LOCAL_PASSWORDS_KEY, CASHBOOK_BACKUP_KEY].forEach((key) => window.localStorage.removeItem(key));
  } catch {
    // Nothing else to clear.
  }
}

function readRememberedEmail() {
  try {
    return window.localStorage.getItem(REMEMBERED_EMAIL_KEY) || "";
  } catch {
    return "";
  }
}

function writeRememberedEmail(email) {
  try {
    const normalizedEmail = String(email || "").trim();
    if (normalizedEmail) window.localStorage.setItem(REMEMBERED_EMAIL_KEY, normalizedEmail);
  } catch {
    // Remembering the email is only a convenience.
  }
}

function hasPortalData(value) {
  return Boolean(value?.employees && value?.ledger && value?.expenses && value?.leaves && value?.attendance);
}

function hasAttendanceData(value) {
  return Array.isArray(value?.attendance);
}

function mergeAttendanceRecords(currentAttendance = [], sharedAttendance = []) {
  const byId = new Map();
  for (const record of currentAttendance) {
    if (record?.id) byId.set(String(record.id), record);
  }
  for (const record of sharedAttendance) {
    if (record?.id) byId.set(String(record.id), record);
  }
  return [...byId.values()].sort((a, b) => (
    String(b.date || "").localeCompare(String(a.date || ""))
    || String(b.checkIn || "").localeCompare(String(a.checkIn || ""))
    || String(b.id || "").localeCompare(String(a.id || ""))
  ));
}

function mergeRecordsByIdOrEmail(currentRecords = [], sharedRecords = []) {
  const byKey = new Map();
  for (const record of currentRecords) {
    const key = record?.email ? `email:${String(record.email).trim().toLowerCase()}` : record?.id ? `id:${record.id}` : null;
    if (key) byKey.set(key, record);
  }
  for (const record of sharedRecords) {
    const key = record?.email ? `email:${String(record.email).trim().toLowerCase()}` : record?.id ? `id:${record.id}` : null;
    if (key) byKey.set(key, { ...byKey.get(key), ...record });
  }
  return [...byKey.values()];
}

function mergeSharedAttendance(currentStore, payload) {
  return {
    ...currentStore,
    employees: Array.isArray(payload?.employees) && payload.employees.length ? payload.employees : currentStore.employees,
    attendance: mergeAttendanceRecords(currentStore.attendance || [], payload?.attendance || [])
  };
}

function mergeEmployeePortal(currentStore, payload) {
  if (!payload?.employee) return currentStore;
  const employeeEmail = payload.employee.email?.trim().toLowerCase();
  const employees = [
    payload.employee,
    ...(currentStore.employees || []).filter((employee) => employee.email?.trim().toLowerCase() !== employeeEmail)
  ];
  return ensureEmployeeProfilesForLogins({
    ...currentStore,
    employees,
    attendance: mergeAttendanceRecords(currentStore.attendance || [], payload.attendance || [])
  });
}

function employeeIdForLogin(login) {
  const existingId = String(login.employeeId || "").trim();
  if (existingId) return existingId;
  return `LOGIN-${String(login.email || "").trim().toLowerCase()}`;
}

function employeeProfileFromLogin(login) {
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

function ensureEmployeeProfilesForLogins(store) {
  const employees = [...(store.employees || [])];
  const employeeEmails = new Set(employees.map((employee) => employee.email?.trim().toLowerCase()).filter(Boolean));

  for (const login of store.logins || []) {
    const profile = employeeProfileFromLogin(login);
    if (!profile || employeeEmails.has(profile.email)) continue;
    employees.push(profile);
    employeeEmails.add(profile.email);
  }

  return { ...store, employees };
}

function readSession() {
  try {
    const saved = window.localStorage.getItem(SESSION_KEY);
    const session = saved ? JSON.parse(saved) : null;
    if (!LOCAL_PASSWORD_FALLBACK_ENABLED && (session?.provider === "local-password" || String(session?.token || "").startsWith("local-"))) {
      window.localStorage.removeItem(SESSION_KEY);
      return null;
    }
    return session?.token ? session : null;
  } catch {
    return null;
  }
}

function writeSession(value) {
  try {
    if (value) {
      window.localStorage.setItem(SESSION_KEY, JSON.stringify(value));
    } else {
      window.localStorage.removeItem(SESSION_KEY);
    }
  } catch {
    // Session persistence is a convenience; the current tab can still continue.
  }
}

function isInstalledWebApp() {
  return window.matchMedia?.("(display-mode: standalone)")?.matches || window.navigator.standalone === true;
}

function normalizeRole(role) {
  return role?.trim().toLowerCase() === "hr / accountant" ? "hr" : role?.trim().toLowerCase() || "employee";
}

// The server hands active users a renewed token now and then, so only a week
// without using the app signs them out.
function storeRenewedToken(response) {
  const renewed = response.headers.get("X-Session-Token");
  if (!renewed) return;
  const current = readSession();
  if (current?.token) writeSession({ ...current, token: renewed });
}

// ---- Request activity ----
// A button that starts an API request shows a spinner in place of its label
// until the request finishes, and ignores further presses meanwhile.
// Background refreshes pass { silent: true } so they never mark a button.
const ACTIVITY_TRIGGER_WINDOW_MS = 30000;
const activity = { pending: 0, trigger: null, triggerAt: 0, busy: null, idleTimer: 0 };

function rememberActivityTrigger(element) {
  if (!element) return;
  activity.trigger = element;
  activity.triggerAt = Date.now();
}

function releaseBusyTrigger() {
  if (!activity.busy) return;
  activity.busy.removeAttribute("data-loading");
  activity.busy.removeAttribute("aria-busy");
  if (activity.trigger === activity.busy) activity.trigger = null;
  activity.busy = null;
}

function beginRequest(silent) {
  if (silent) return;
  window.clearTimeout(activity.idleTimer);
  activity.pending += 1;
  const trigger = activity.trigger;
  if (!activity.busy && trigger?.isConnected && Date.now() - activity.triggerAt < ACTIVITY_TRIGGER_WINDOW_MS) {
    trigger.setAttribute("data-loading", "true");
    trigger.setAttribute("aria-busy", "true");
    activity.busy = trigger;
  }
}

function endRequest(silent) {
  if (silent) return;
  activity.pending = Math.max(0, activity.pending - 1);
  if (activity.pending > 0) return;
  // Requests often run back to back (save, then upload); wait a moment so the
  // spinner does not flicker between them.
  window.clearTimeout(activity.idleTimer);
  activity.idleTimer = window.setTimeout(() => {
    if (activity.pending === 0) releaseBusyTrigger();
  }, 150);
}

async function trackRequest(work, silent = false) {
  beginRequest(silent);
  try {
    return await work();
  } finally {
    endRequest(silent);
  }
}

if (typeof document !== "undefined") {
  // Menu links only switch screens; their data loads inside the screen itself.
  const pressable = "button:not(.nav-link), [role='button'], a.table-action, a.primary-button, a.secondary-button";
  document.addEventListener("click", (event) => {
    const element = event.target instanceof Element ? event.target.closest(pressable) : null;
    if (!element) return;
    if (element.getAttribute("data-loading") === "true") {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    rememberActivityTrigger(element);
  }, true);
  document.addEventListener("submit", (event) => {
    const form = event.target;
    const submitter = event.submitter || (form instanceof HTMLFormElement ? form.querySelector("button[type='submit'], button:not([type])") : null);
    rememberActivityTrigger(submitter);
  }, true);
}

// True while the current screen's data is being fetched from the server.
const DataLoadingContext = createContext(false);

function useDataLoading() {
  return useContext(DataLoadingContext);
}

// Empty-state for a table or list: shows a loader in its place while the
// data is still being fetched, and the message once it is known to be empty.
function EmptyState({ children, loading }) {
  const screenLoading = useDataLoading();
  if (loading ?? screenLoading) return <TableLoader />;
  return <p className="empty-note">{children}</p>;
}

function TableLoader({ label = "Loading…" }) {
  return (
    <div className="table-loader" role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

function PageLoader({ label = "Loading…" }) {
  return (
    <div className="page-loader" role="status" aria-live="polite">
      <span className="spinner spinner-large" aria-hidden="true" />
      <p>{label}</p>
    </div>
  );
}

function apiJson(path, { silent = false, ...options } = {}) {
  return trackRequest(() => requestJson(path, options), silent);
}

function apiFile(path) {
  return trackRequest(() => requestFile(path));
}

async function requestJson(path, options = {}) {
  const session = readSession();
  const response = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(session?.token ? { Authorization: `Bearer ${session.token}` } : {}),
      ...(options.headers || {})
    }
  });
  storeRenewedToken(response);
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    const error = new Error(payload.error || payload.detail || `API request failed: ${response.status}`);
    error.status = response.status;
    throw error;
  }
  if (response.status === 204) return null;
  return response.json();
}

async function requestFile(path) {
  const session = readSession();
  const response = await fetch(`${API_URL}${path}`, {
    headers: session?.token ? { Authorization: `Bearer ${session.token}` } : {}
  });
  storeRenewedToken(response);
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    const error = new Error(payload.error || payload.detail || `API request failed: ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return {
    file: await response.blob(),
    name: decodeURIComponent(response.headers.get("X-Attachment-Name") || "attachment")
  };
}

async function uploadCashbookBill(file) {
  return uploadToCloudinary(file, "/api/cashbook/upload-signature");
}

// Receipts go to cloud storage when it is configured; otherwise small files
// (up to 700 KB) are kept inline so expense claims still work.
async function readReceiptFile(file) {
  try {
    return await uploadToCloudinary(file, "/api/uploads/receipt-signature");
  } catch (error) {
    if (error.status !== 503) throw error;
    if (file.size > 700 * 1024) throw new Error("Cloud receipt storage is not configured, so receipts must be 700 KB or smaller.");
    return { name: file.name, type: file.type, size: file.size, dataUrl: await fileToDataUrl(file) };
  }
}

async function uploadToCloudinary(file, signaturePath) {
  const credentials = await apiJson(signaturePath, { method: "POST" });
  const formData = new FormData();
  formData.append("file", file);
  formData.append("api_key", credentials.apiKey);
  formData.append("timestamp", String(credentials.timestamp));
  formData.append("folder", credentials.folder);
  formData.append("signature", credentials.signature);
  const { response, payload } = await trackRequest(async () => {
    const uploadResponse = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(credentials.cloudName)}/auto/upload`, { method: "POST", body: formData });
    return { response: uploadResponse, payload: await uploadResponse.json().catch(() => ({})) };
  });
  if (!response.ok || !payload.secure_url) throw new Error(payload.error?.message || "Bill upload to Cloudinary failed.");
  return {
    name: file.name,
    type: file.type || payload.format || "application/octet-stream",
    url: payload.secure_url,
    publicId: payload.public_id || "",
    resourceType: payload.resource_type || "",
    size: Number(payload.bytes || file.size || 0)
  };
}

function urlBase64ToUint8Array(value) {
  const padded = `${value}${"=".repeat((4 - (value.length % 4)) % 4)}`.replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(padded);
  return Uint8Array.from(raw, (character) => character.charCodeAt(0));
}

async function enableAdminPhoneAlerts() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    throw new Error("This browser does not support phone notifications.");
  }
  const permission = await Notification.requestPermission();
  if (permission !== "granted") throw new Error("Allow notifications in your browser settings to receive leave alerts.");
  const { publicKey } = await apiJson("/api/notifications/vapid-public-key");
  const registration = await navigator.serviceWorker.register("/sw.js");
  await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription() || await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(publicKey)
  });
  await apiJson("/api/notifications/subscriptions", {
    method: "POST",
    body: JSON.stringify({ subscription: subscription.toJSON() })
  });
}

async function savePortalState(value) {
  const normalizedValue = ensureEmployeeProfilesForLogins(value);
  writeState(normalizedValue);
  try {
    await apiJson("/api/portal", {
      method: "PUT",
      body: JSON.stringify(normalizedValue)
    });
  } catch {
    toast("Saved on this device only. Connect shared database storage before employees use it on another device.", "error");
  }
}

function findChangedAttendanceRecord(previousAttendance = [], nextAttendance = []) {
  return nextAttendance.find((record) => {
    const previous = previousAttendance.find((item) => item.id === record.id);
    return !previous || JSON.stringify(previous) !== JSON.stringify(record);
  });
}

function money(value) {
  return `Rs. ${Number(value || 0).toLocaleString("en-IN")}`;
}

function moneyInr(value) {
  return `Rs. ${Number(value || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

function invoiceMoneyInr(value) {
  return `₹${Number(value || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function moneyUsd(value) {
  return `$${Number(value || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function billPrimaryCurrency(bill) {
  return bill?.currency === "INR" ? "INR" : "USD";
}

function billCurrencyAmounts(bill, usdValue, inrValue) {
  const exchangeRate = Number(bill?.exchangeRate || 0);
  const usd = Number(usdValue || 0);
  const inr = Number(inrValue || 0) || (usd * exchangeRate);
  return { usd, inr };
}

function billPrimaryMoney(bill, usdValue, inrValue) {
  const amounts = billCurrencyAmounts(bill, usdValue, inrValue);
  return billPrimaryCurrency(bill) === "INR" ? invoiceMoneyInr(amounts.inr) : moneyUsd(amounts.usd);
}

function billSecondaryMoney(bill, usdValue, inrValue) {
  const amounts = billCurrencyAmounts(bill, usdValue, inrValue);
  return billPrimaryCurrency(bill) === "INR" ? moneyUsd(amounts.usd) : invoiceMoneyInr(amounts.inr);
}

function billDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric" });
}

function calculateBillTotals(bill) {
  const exchangeRate = Number(bill.exchangeRate || 0);
  const subtotalUsd = (bill.items || []).reduce((sum, item) => sum + Number(item.amountUsd || 0), 0);
  const subtotalInr = (bill.items || []).reduce((sum, item) => sum + Number(item.amountInr || 0), 0);
  const igstUsd = Number(bill.igstUsd || 0);
  const totalUsd = subtotalUsd + igstUsd;
  const totalInr = subtotalInr || totalUsd * exchangeRate;
  return { subtotalUsd, igstUsd, totalUsd, totalInr };
}

function nextInvoiceNumber(bills = []) {
  const year = new Date().getFullYear();
  const latest = bills
    .map((bill) => String(bill.invoiceNo || "").match(/INS-\d{4}-\d{2}-(\d+)/)?.[1])
    .filter(Boolean)
    .map(Number)
    .reduce((max, value) => Math.max(max, value), 0);
  return `INS-${year}-${String(new Date().getMonth() + 1).padStart(2, "0")}-${String(latest + 1).padStart(3, "0")}`;
}

function billFilename(bill) {
  return `${String(bill.invoiceNo || bill.id || "invoice").replace(/[^a-z0-9-]+/gi, "_")}.html`;
}

const financePrimaryColumns = [
  { key: "buyerSupplierPincode", label: "Buyer/Supplier - Pincode" },
  { key: "ledgerName", label: "Ledger Name" },
  { key: "ledgerAmount", label: "Ledger Amount", currency: true },
  { key: "ledgerAmountDrCr", label: "Ledger Amount Dr/Cr" },
  { key: "itemName", label: "Item Name" },
  { key: "billedQuantity", label: "Billed Quantity" },
  { key: "itemRate", label: "Item Rate", currency: true },
  { key: "itemRatePer", label: "Item Rate per" },
  { key: "itemAmount", label: "Item Amount", currency: true },
  { key: "changeMode", label: "Change Mode" },
  { key: "narration", label: "Narration" }
];
const financeRegisterColumns = [{ key: "date", label: "Date" }, ...financePrimaryColumns];
const ledgerCsvColumns = ["id", "type", "date", "account", "category", "amount", "note", "createdBy", ...financePrimaryColumns];
const expenseCsvColumns = ["id", "employeeId", "employeeName", "category", "date", "amount", "notes", "status", "submittedAt", "createdBy", "receiptName"];
const financeExportColumns = financeRegisterColumns;
const TOAST_EVENT = "inspite-toast";
const TEMPORARY_PASSWORD_EVENT = "prontotech-temporary-password";
const cashbookColumns = [
  { key: "time", label: "Time" },
  { key: "paymentMode", label: "Payment Mode" },
  { key: "description", label: "Description" },
  { key: "out", label: "Out", currency: true },
  { key: "in", label: "In", currency: true },
  { key: "createdBy", label: "Created By" },
  { key: "receiptName", label: "Bill" }
];

function toast(message, type = "success") {
  window.dispatchEvent(new CustomEvent(TOAST_EVENT, { detail: { id: uid("TOAST"), message, type } }));
}

// Shows a new account's one-time password to Admin until they close it.
function showTemporaryPassword(email, password) {
  if (!password) return;
  window.dispatchEvent(new CustomEvent(TEMPORARY_PASSWORD_EVENT, { detail: { email, password } }));
}

function TemporaryPasswordNotice() {
  const [notice, setNotice] = useState(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const onNotice = (event) => { setNotice(event.detail); setCopied(false); };
    window.addEventListener(TEMPORARY_PASSWORD_EVENT, onNotice);
    return () => window.removeEventListener(TEMPORARY_PASSWORD_EVENT, onNotice);
  }, []);

  if (!notice) return null;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(notice.password);
      setCopied(true);
    } catch {
      toast("Copy failed. Select the password and copy it instead.", "error");
    }
  };
  return (
    <div className="receipt-modal-backdrop" role="presentation">
      <section className="receipt-modal temporary-password-modal" role="dialog" aria-modal="true" aria-label="Temporary password">
        <header><div><h2>Temporary password</h2><p>{notice.email}</p></div></header>
        <p>Give this password to the person privately. It is shown only once. They must choose their own password when they first sign in.</p>
        <code className="temporary-password-value">{notice.password}</code>
        <div className="modal-form-actions">
          <button type="button" className="secondary-button" onClick={copy}>{copied ? "Copied" : "Copy password"}</button>
          <button type="button" className="primary-button" onClick={() => setNotice(null)}>Done</button>
        </div>
      </section>
    </div>
  );
}

function ToastHost() {
  const [items, setItems] = useState([]);

  useEffect(() => {
    const onToast = (event) => {
      const item = event.detail;
      setItems((current) => [...current, item]);
      window.setTimeout(() => {
        setItems((current) => current.filter((toastItem) => toastItem.id !== item.id));
      }, 3200);
    };
    window.addEventListener(TOAST_EVENT, onToast);
    return () => window.removeEventListener(TOAST_EVENT, onToast);
  }, []);

  return (
    <>
      <div className="toast-stack" role="status" aria-live="polite">
        {items.map((item) => (
          <div className={`toast-message ${item.type}`} key={item.id}>{item.message}</div>
        ))}
      </div>
      <TemporaryPasswordNotice />
    </>
  );
}

function columnKey(column) {
  return typeof column === "string" ? column : column.key;
}

function columnLabel(column) {
  return typeof column === "string" ? column : column.label || column.key;
}

function isCurrencyColumn(column) {
  const key = columnKey(column);
  return Boolean(column?.currency || key === "amount" || key === "salary");
}

function downloadCsv(filename, rows, columns) {
  const resolvedColumns = (columns || Object.keys(rows[0] || {})).map((column) => (
    typeof column === "string" ? { key: column, label: column } : column
  ));
  if (!resolvedColumns.length) {
    toast("No records available to export.", "error");
    return;
  }
  const exportRows = rows.map((row) => ({
    ...row,
    receiptName: row.receipt?.name || ""
  }));
  const csv = [
    resolvedColumns.map((column) => columnLabel(column)).join(","),
    ...exportRows.map((row) => resolvedColumns.map((column) => `"${String(row[columnKey(column)] ?? "").replace(/"/g, '""')}"`).join(","))
  ].join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  toast("CSV export downloaded.");
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function parseRecordDate(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : new Date(value);
  const raw = String(value).trim();
  const yyyymmdd = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (yyyymmdd) {
    const [, year, month, day] = yyyymmdd;
    const parsed = new Date(Number(year), Number(month) - 1, Number(day));
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const ddmmyyyy = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (ddmmyyyy) {
    const [, day, month, year] = ddmmyyyy;
    const parsed = new Date(Number(year), Number(month) - 1, Number(day));
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function dateInputValue(value) {
  const date = parseRecordDate(value);
  if (!date) return "";
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function isWithinDateRange(value, from, to) {
  const date = parseRecordDate(value);
  if (!date) return false;
  date.setHours(12, 0, 0, 0);
  const start = from ? parseRecordDate(from) : null;
  const end = to ? parseRecordDate(to) : null;
  if (start) start.setHours(0, 0, 0, 0);
  if (end) end.setHours(23, 59, 59, 999);
  return (!start || date >= start) && (!end || date <= end);
}

function isSameRecordDate(value, selectedDate) {
  if (!selectedDate) return true;
  return dateInputValue(value) === selectedDate;
}

function isSameRecordMonth(value, selectedMonth) {
  if (!selectedMonth) return true;
  return dateInputValue(value).startsWith(selectedMonth);
}

function getPeriodRange(period) {
  const now = new Date();
  const start = new Date(now);
  const end = new Date(now);
  start.setHours(0, 0, 0, 0);
  end.setHours(23, 59, 59, 999);

  if (period === "weekly") {
    const mondayOffset = (start.getDay() + 6) % 7;
    start.setDate(start.getDate() - mondayOffset);
    end.setTime(start.getTime());
    end.setDate(start.getDate() + 6);
    end.setHours(23, 59, 59, 999);
  } else if (period === "monthly") {
    start.setDate(1);
    end.setFullYear(start.getFullYear(), start.getMonth() + 1, 0);
  } else if (period === "yearly") {
    start.setMonth(0, 1);
    end.setFullYear(start.getFullYear(), 11, 31);
  }

  return { start, end };
}

function isWithinPeriod(value, period) {
  const date = parseRecordDate(value);
  if (!date) return false;
  const { start, end } = getPeriodRange(period);
  return date >= start && date <= end;
}

function distanceBetweenMeters(first, second) {
  const earthRadiusMeters = 6371000;
  const toRadians = (degrees) => degrees * Math.PI / 180;
  const deltaLatitude = toRadians(second.latitude - first.latitude);
  const deltaLongitude = toRadians(second.longitude - first.longitude);
  const startLatitude = toRadians(first.latitude);
  const endLatitude = toRadians(second.latitude);
  const value = Math.sin(deltaLatitude / 2) ** 2
    + Math.cos(startLatitude) * Math.cos(endLatitude) * Math.sin(deltaLongitude / 2) ** 2;
  return 2 * earthRadiusMeters * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}

function requestCurrentLocation() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error("Location is not available on this device."));
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (position) => resolve({
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
        accuracy: position.coords.accuracy
      }),
      () => reject(new Error("Allow location permission to check in.")),
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 }
    );
  });
}

async function verifyCheckInLocation() {
  const currentLocation = await requestCurrentLocation();
  const distanceMeters = distanceBetweenMeters(currentLocation, CHECKIN_LOCATION);
  if (distanceMeters > CHECKIN_LOCATION.radiusMeters) {
    throw new Error(`Check-in is allowed only at the office location. You are about ${Math.round(distanceMeters)}m away.`);
  }
  return {
    ...currentLocation,
    distanceMeters: Math.round(distanceMeters),
    allowedRadiusMeters: CHECKIN_LOCATION.radiusMeters
  };
}

function ledgerEntryFromExpense(expense, createdBy = expense.createdBy || "Admin") {
  return {
    id: uid("TXN"),
    type: "Debit",
    date: expense.date || expense.submittedAt || today(),
    account: expense.ledgerName || expense.employeeName || "Admin / Company",
    category: expense.itemName || expense.category,
    amount: Number(expense.amount || 0),
    note: expense.narration || expense.notes || "",
    createdBy,
    sourceExpenseId: expense.id,
    buyerSupplierPincode: expense.buyerSupplierPincode || "",
    ledgerName: expense.ledgerName || expense.employeeName || "",
    ledgerAmount: Number(expense.ledgerAmount || expense.amount || 0),
    ledgerAmountDrCr: expense.ledgerAmountDrCr || "Dr",
    itemName: expense.itemName || expense.category || "",
    billedQuantity: expense.billedQuantity || "",
    itemRate: expense.itemRate || "",
    itemRatePer: expense.itemRatePer || "",
    itemAmount: Number(expense.itemAmount || expense.amount || 0),
    changeMode: expense.changeMode || "",
    narration: expense.narration || expense.notes || ""
  };
}

function buildFinanceRows(store) {
  const ledgerRows = (store.ledger || [])
    .filter((item) => String(item.type || "Debit").toLowerCase() === "debit")
    .map((item) => ({
    source: "Ledger",
    id: item.id,
    type: "Debit",
    date: item.date,
    employeeName: "",
    account: item.account,
    category: item.category,
    amount: Number(item.amount || 0),
    status: "Recorded",
    note: item.note,
    createdBy: item.createdBy || "HR",
    receiptName: "",
    sourceExpenseId: item.sourceExpenseId || "",
    buyerSupplierPincode: item.buyerSupplierPincode || "",
    ledgerName: item.ledgerName || item.account || "",
    ledgerAmount: Number(item.ledgerAmount || item.amount || 0),
    ledgerAmountDrCr: item.ledgerAmountDrCr || "Dr",
    itemName: item.itemName || item.category || "",
    billedQuantity: item.billedQuantity || "",
    itemRate: item.itemRate || "",
    itemRatePer: item.itemRatePer || "",
    itemAmount: Number(item.itemAmount || item.amount || 0),
    changeMode: item.changeMode || "",
    narration: item.narration || item.note || ""
  }));

  const ledgerExpenseIds = new Set((store.ledger || []).map((item) => item.sourceExpenseId).filter(Boolean));
  const expenseRows = (store.expenses || [])
    .filter((item) => item.status === "Approved" && !ledgerExpenseIds.has(item.id))
    .map((item) => ({
    source: "Expense",
    id: item.id,
    type: "Debit",
    date: item.date || item.submittedAt,
    employeeName: item.employeeName,
    account: item.employeeId,
    category: item.category,
    amount: Number(item.amount || 0),
    status: item.status,
    note: item.notes,
    createdBy: item.createdBy || "Employee",
    receiptName: item.receipt?.name || "",
    buyerSupplierPincode: item.buyerSupplierPincode || "",
    ledgerName: item.ledgerName || item.employeeName || "",
    ledgerAmount: Number(item.ledgerAmount || item.amount || 0),
    ledgerAmountDrCr: item.ledgerAmountDrCr || "Dr",
    itemName: item.itemName || item.category || "",
    billedQuantity: item.billedQuantity || "",
    itemRate: item.itemRate || "",
    itemRatePer: item.itemRatePer || "",
    itemAmount: Number(item.itemAmount || item.amount || 0),
    changeMode: item.changeMode || "",
    narration: item.narration || item.notes || ""
  }));

  return [...ledgerRows, ...expenseRows].sort((a, b) => {
    const first = parseRecordDate(a.date)?.getTime() || 0;
    const second = parseRecordDate(b.date)?.getTime() || 0;
    return second - first;
  });
}

function downloadExcelReport(filename, title, sheets) {
  const hasRows = sheets.some((sheet) => sheet.rows.length);
  if (!hasRows) {
    toast("No records available for this report.", "error");
    return;
  }

  const body = sheets.map((sheet) => `
    <h2>${escapeHtml(sheet.title)}</h2>
    <table>
      <thead><tr>${sheet.columns.map((column) => `<th>${escapeHtml(columnLabel(column))}</th>`).join("")}</tr></thead>
      <tbody>
        ${sheet.rows.map((row) => `<tr>${sheet.columns.map((column) => {
          const key = columnKey(column);
          const value = row[key];
          return `<td>${escapeHtml(isCurrencyColumn(column) ? (value === "" || value === null || value === undefined ? "" : Number(value || 0)) : value ?? "")}</td>`;
        }).join("")}</tr>`).join("")}
      </tbody>
    </table>
  `).join("");

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:Arial,sans-serif}h1,h2{margin:12px 0}table{border-collapse:collapse;margin-bottom:24px}th,td{border:1px solid #b8c2cf;padding:6px 8px;white-space:nowrap}th{background:#e9eef6}</style></head><body><h1>${escapeHtml(title)}</h1>${body}</body></html>`;
  const blob = new Blob([html], { type: "application/vnd.ms-excel;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  toast("Excel report downloaded.");
}

function downloadFinanceRegisterExcel(filename, rows) {
  if (!rows.length) {
    toast("No finance records available for this report.", "error");
    return;
  }

  const headerRow = financePrimaryColumns
    .map((column) => `<th>${escapeHtml(column.label)}</th>`)
    .join("");
  const bodyRows = rows.map((row) => `
    <tr>${financePrimaryColumns.map((column) => {
      const value = row[column.key];
      return `<td>${escapeHtml(isCurrencyColumn(column) ? (value === "" || value === null || value === undefined ? "" : Number(value || 0)) : value ?? "")}</td>`;
    }).join("")}</tr>
  `).join("");

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:Arial,sans-serif;margin:0}table{border-collapse:collapse}th,td{border:1px solid #d0d0d0;padding:4px 8px;white-space:nowrap}th{background:#ffcc33;color:#000;font-weight:400}</style></head><body><table><thead><tr>${headerRow}</tr></thead><tbody>${bodyRows}</tbody></table></body></html>`;
  const blob = new Blob([html], { type: "application/vnd.ms-excel;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  toast("Finance Excel report downloaded.");
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

const supportedUploadAccept = "image/png,image/jpeg,image/jpg,application/pdf,.png,.jpg,.jpeg,.pdf";

function isSupportedUploadFile(file) {
  const extension = String(file?.name || "").trim().toLowerCase().split(".").pop();
  return ["image/png", "image/jpeg", "image/jpg", "application/pdf"].includes(file?.type)
    || ["png", "jpg", "jpeg", "pdf"].includes(extension);
}

async function readEmployeeDocument(file) {
  if (!file) return null;
  if (!isSupportedUploadFile(file)) throw new Error("Upload a PNG, JPG, JPEG, or PDF Aadhaar document.");
  if (file.size > 2 * 1024 * 1024) throw new Error("Aadhaar card document must be 2 MB or smaller.");
  return { name: file.name, type: file.type, size: file.size, dataUrl: await fileToDataUrl(file) };
}

function EmployeeDocumentLinks({ document, employeeId }) {
  const [opening, setOpening] = useState(false);
  const directSource = document?.dataUrl || document?.url || "";
  if (!directSource && !document?.stored) return <span>--</span>;

  const openStored = async (download) => {
    setOpening(true);
    try {
      const file = await apiJson(`/api/attachments/employee/${encodeURIComponent(employeeId)}`);
      const source = file.dataUrl || file.url;
      const link = window.document.createElement("a");
      link.href = source;
      link.target = "_blank";
      link.rel = "noreferrer";
      if (download) link.download = file.name || "document";
      link.click();
    } catch (error) {
      toast(error.message || "The document could not be opened.", "error");
    } finally {
      setOpening(false);
    }
  };

  if (!directSource) {
    return (
      <span className="document-links">
        <button type="button" className="table-action" disabled={opening} onClick={() => openStored(false)}>View</button>
        <button type="button" className="table-action" disabled={opening} onClick={() => openStored(true)}>Download</button>
      </span>
    );
  }
  return (
    <span className="document-links">
      <a href={directSource} target="_blank" rel="noreferrer" title={`View ${document.name}`}>View</a>
      <a href={directSource} download={document.name} title={`Download ${document.name}`}>Download</a>
    </span>
  );
}

function App() {
  const [store, setStoreState] = useState(readState);
  // Always-current copy of the store for async saves (avoids stale closures).
  const storeRef = useRef(store);
  const setStore = (updater) => {
    setStoreState((current) => {
      const next = typeof updater === "function" ? updater(current) : updater;
      storeRef.current = next;
      return next;
    });
  };
  const [session, setSession] = useState(readSession);
  const [activePage, setActivePage] = useState("home");
  const [apiStatus, setApiStatus] = useState("connecting");
  const [installPrompt, setInstallPrompt] = useState(null);
  const [initialLoading, setInitialLoading] = useState(false);
  const [screenLoads, setScreenLoads] = useState(0);
  // Fetches that a screen waits on (first load, opening Attendance) show
  // loaders inside that screen's tables; refreshes after a save do not.
  const loadScreenData = () => {
    setScreenLoads((count) => count + 1);
    return refreshPortalState().finally(() => setScreenLoads((count) => Math.max(0, count - 1)));
  };
  const healthFailuresRef = useRef(0);
  const healthRetryCountRef = useRef(0);

  useEffect(() => {
    const handleInstallPrompt = (event) => {
      event.preventDefault();
      setInstallPrompt(event);
    };

    window.addEventListener("beforeinstallprompt", handleInstallPrompt);
    return () => window.removeEventListener("beforeinstallprompt", handleInstallPrompt);
  }, []);

  const refreshBackendHealth = () => fetch(`${API_URL}/api/health/mongodb`)
    .then((response) => response.ok ? response.json() : Promise.reject(new Error(`Health check failed: ${response.status}`)))
    .then((payload) => {
      if (payload.storage === "mongodb") {
        healthFailuresRef.current = 0;
        healthRetryCountRef.current = 0;
        setApiStatus("connected");
      } else if (payload.storage === "connecting") {
        healthFailuresRef.current = 0;
        setApiStatus((current) => current === "connected" ? "connected" : "connecting");
        // A Vercel function can answer the first health request while its
        // MongoDB connection is still warming up. Poll briefly instead of
        // leaving the UI permanently stuck on "connecting".
        if (healthRetryCountRef.current < 5) {
          healthRetryCountRef.current += 1;
          window.setTimeout(refreshBackendHealth, 2000);
        }
      } else {
        healthFailuresRef.current += 1;
        if (healthFailuresRef.current >= 2) setApiStatus("offline");
      }
      return payload;
    })
    .catch(() => {
      healthFailuresRef.current += 1;
      if (healthFailuresRef.current >= 2) setApiStatus("offline");
      return null;
    });

  const refreshSharedAttendance = () => apiJson("/api/public/attendance", { silent: true })
    .then((payload) => {
      if (!hasAttendanceData(payload)) return null;
      const nextPayload = mergeSharedAttendance(readState(), payload);
      setStore(nextPayload);
      writeState(nextPayload);
      return nextPayload;
    })
    .catch(() => null);

  const applyEmployeeProfilePayload = (payload) => {
      const nextPayload = mergeEmployeePortal(readState(), payload);
      setStore(nextPayload);
      writeState(nextPayload);
      return nextPayload;
  };

  const refreshEmployeeProfile = () => apiJson("/api/portal/me", { silent: true })
    .then(applyEmployeeProfilePayload);

  const refreshCashbook = () => apiJson("/api/cashbook", { silent: true })
    .then((payload) => {
      const cashbook = Array.isArray(payload) ? payload : payload?.entries;
      if (!Array.isArray(cashbook)) return null;
      setStore((current) => {
        const next = { ...current, cashbook };
        writeState(next);
        return next;
      });
      return cashbook;
    });

  const refreshPortalState = () => {
    if (session?.provider === "local-password" || String(session?.token || "").startsWith("local-")) {
      return LOCAL_PASSWORD_FALLBACK_ENABLED ? refreshSharedAttendance() : Promise.resolve(null);
    }

    const applyPortalPayload = (payload) => {
      const localPayload = readState();
        const nextPayload = ensureEmployeeProfilesForLogins({
          ...seedState,
          ...localPayload,
          ...payload,
          // Login access and employee profiles are shared MongoDB records.
          // Do not merge an old browser cache into these lists, otherwise a
          // just-deleted login can appear again after the next refresh.
          logins: payload.logins || [],
          employees: payload.employees || [],
          attendance: mergeAttendanceRecords(localPayload.attendance || [], payload.attendance || [])
        });
      setStore(nextPayload);
      writeState(nextPayload);
      return nextPayload;
    };

    return apiJson("/api/portal", { silent: true })
      .then((payload) => {
        if (!hasPortalData(payload)) return null;
        const hasSharedEmployees = Array.isArray(payload.employees) && payload.employees.length > 0;
        if (session?.role === "admin" && !hasSharedEmployees) {
          return apiJson("/api/portal/recover", { silent: true })
            .then((recoveredPayload) => hasPortalData(recoveredPayload) ? applyPortalPayload(recoveredPayload) : applyPortalPayload(payload))
            .catch(() => applyPortalPayload(payload));
        }
        const nextPayload = applyPortalPayload(payload);
        if (session?.role === "admin" || session?.role === "hr") {
          return refreshCashbook().then(() => nextPayload).catch(() => nextPayload);
        }
        if (session?.role === "employee" && !getEmployeeForSession(nextPayload, session)) {
          return refreshEmployeeProfile().catch(() => nextPayload);
        }
        return nextPayload;
      })
      .catch((error) => {
        if (error.status === 401) {
          signOut();
          toast(error.message || "Please sign in again.", "error");
          return null;
        }
        if (session?.role === "employee") {
          return refreshEmployeeProfile().catch(() => refreshSharedAttendance());
        }
        if (session?.role === "admin" || session?.role === "hr") {
          return refreshCashbook().catch(() => refreshSharedAttendance());
        }
        return refreshSharedAttendance();
      });
  };

  useEffect(() => {
    if (!session?.token || session.mustChangePassword) return;
    let cancelled = false;

    refreshBackendHealth();
    setInitialLoading(true);
    loadScreenData().finally(() => {
      if (!cancelled) setInitialLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [session?.token]);

  useEffect(() => {
    if (!session?.token || activePage !== "attendance") return;
    loadScreenData();
  }, [activePage, session?.token]);

  useEffect(() => {
    if (!session) return;
    const allowed = getNavItemsForRole(session.role).some((item) => item.id === activePage);
    if (!allowed) setActivePage("home");
  }, [activePage, session]);

  const signOut = () => {
    clearLocalPortalData();
    storeRef.current = seedState;
    setStoreState(seedState);
    setSession(null);
  };

  // Saves a change made by `updater`. Finance, expense and bill lists are sent
  // to the server (only the sections that changed, with their versions); all
  // other sections have their own APIs, so those changes are applied locally.
  // Resolves to true only once the server has accepted the change.
  const commit = async (updater, { localOnly = false } = {}) => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const current = storeRef.current;
      const next = ensureEmployeeProfilesForLogins(typeof updater === "function" ? updater(current) : updater);
      const changedSlices = localOnly || session?.role === "employee"
        ? []
        : EDITABLE_PORTAL_SLICES.filter((slice) => JSON.stringify(current[slice] || []) !== JSON.stringify(next[slice] || []));
      if (!changedSlices.length) {
        storeRef.current = next;
        setStoreState(next);
        writeState(next);
        return true;
      }
      const body = { sliceRevisions: current.sliceRevisions || {} };
      changedSlices.forEach((slice) => { body[slice] = next[slice]; });
      try {
        const result = await apiJson("/api/portal", { method: "PUT", body: JSON.stringify(body) });
        const saved = { ...next, sliceRevisions: result?.sliceRevisions || next.sliceRevisions };
        storeRef.current = saved;
        setStoreState(saved);
        writeState(saved);
        return true;
      } catch (error) {
        if (error.status === 409 && attempt === 0 && /changed these records/i.test(error.message || "")) {
          // Someone else saved first: reload and re-apply this change on top.
          await refreshPortalState();
          continue;
        }
        toast(error.message || "The change was not saved. Please try again.", "error");
        await refreshPortalState();
        return false;
      }
    }
    return false;
  };

  const commitAttendance = async (updater, attendanceRecord) => {
    const currentStore = storeRef.current;
    const next = ensureEmployeeProfilesForLogins(typeof updater === "function" ? updater(currentStore) : updater);
    const changedRecord = attendanceRecord || findChangedAttendanceRecord(currentStore.attendance, next.attendance);
    if (!changedRecord) {
      toast("No attendance change found.", "error");
      return false;
    }

    const saveLocalAttendance = () => {
      writeState(next);
      setStore(next);
      return true;
    };

    const saveSharedAttendance = async (path) => {
      const savedPortal = await apiJson(path, {
        method: "POST",
        body: JSON.stringify({ record: changedRecord })
      });
      if (hasPortalData(savedPortal)) {
        const nextPortal = ensureEmployeeProfilesForLogins({ ...seedState, ...savedPortal, logins: savedPortal.logins || [] });
        writeState(nextPortal);
        setStore(nextPortal);
      } else if (savedPortal?.attendanceRecord) {
        saveLocalAttendance();
      }
      window.setTimeout(refreshPortalState, 250);
      return true;
    };

    const saveAttendanceFallback = async () => {
      const isCheckOut = changedRecord.status === "Checked Out" || Boolean(changedRecord.checkOut);
      await apiJson(isCheckOut ? "/api/attendance/check-out" : "/api/attendance/check-in", {
        method: "POST",
        body: JSON.stringify({
          employeeId: changedRecord.employeeId,
          userEmail: changedRecord.userEmail || session.email,
          userName: changedRecord.employeeName || session.name,
          status: changedRecord.status
        })
      });
      saveLocalAttendance();
      window.setTimeout(refreshPortalState, 250);
      return true;
    };

    try {
      if (session?.provider === "local-password" || String(session?.token || "").startsWith("local-")) {
        if (!LOCAL_PASSWORD_FALLBACK_ENABLED) throw new Error("Sign in again before marking attendance.");
        return await saveSharedAttendance("/api/portal/attendance-record");
      }

      return await saveSharedAttendance("/api/portal/attendance-record");
    } catch (error) {
      console.warn("Attendance server sync failed.", error);
      try {
        return await saveAttendanceFallback();
      } catch (fallbackError) {
        console.warn("Attendance fallback sync failed.", fallbackError);
      }
      toast(error.status === 503
        ? "Attendance cannot be marked until shared database storage is connected."
        : "Attendance was not saved to Admin records. Please try again.");
      return false;
    }
  };

  const deleteAttendance = async (attendanceId) => {
    try {
      const savedPortal = await apiJson(`/api/portal/attendance-record/${encodeURIComponent(attendanceId)}`, {
        method: "DELETE"
      });
      if (hasPortalData(savedPortal)) {
        const nextPortal = ensureEmployeeProfilesForLogins({ ...seedState, ...savedPortal, logins: savedPortal.logins || [] });
        writeState(nextPortal);
        setStore(nextPortal);
      } else {
        setStore((current) => ({
          ...current,
          attendance: (current.attendance || []).filter((record) => record.id !== attendanceId)
        }));
      }
      window.setTimeout(refreshPortalState, 250);
      toast("Attendance deleted.");
      return true;
    } catch (error) {
      toast(error.message || "Attendance was not deleted from the shared database. Please try again.", "error");
      return false;
    }
  };

  const saveCashbookEntry = async (entry, isUpdate = false) => {
    try {
      const savedEntry = await apiJson(isUpdate ? `/api/cashbook/${encodeURIComponent(entry.id)}` : "/api/cashbook", {
        method: isUpdate ? "PUT" : "POST",
        body: JSON.stringify(entry)
      });
      setStore((current) => {
        const next = ensureEmployeeProfilesForLogins({
          ...current,
          cashbook: [savedEntry, ...(current.cashbook || []).filter((item) => item.id !== savedEntry.id)]
        });
        writeState(next);
        return next;
      });
      return true;
    } catch (error) {
      toast(error.message || "Cashbook entry was not saved to MongoDB. Please try again.", "error");
      return false;
    }
  };

  const deleteCashbookEntry = async (entryId) => {
    try {
      await apiJson(`/api/cashbook/${encodeURIComponent(entryId)}`, { method: "DELETE" });
      setStore((current) => {
        const next = { ...current, cashbook: (current.cashbook || []).filter((item) => item.id !== entryId) };
        writeState(next);
        return next;
      });
      toast("Cashbook transaction deleted.");
      return true;
    } catch (error) {
      toast(error.message || "Cashbook transaction was not deleted from MongoDB. Please try again.", "error");
      return false;
    }
  };

  const saveLeaveRequest = async (leave) => {
    try {
      const savedLeave = await apiJson("/api/leaves", {
        method: "POST",
        body: JSON.stringify(leave)
      });
      setStore((current) => {
        const next = {
          ...current,
          leaves: [savedLeave, ...(current.leaves || []).filter((item) => item.id !== savedLeave.id)]
        };
        writeState(next);
        return next;
      });
      window.setTimeout(refreshPortalState, 250);
      return true;
    } catch (error) {
      toast(error.message || "Leave application was not saved to MongoDB. Please try again.", "error");
      return false;
    }
  };

  const updateLeaveStatus = async (leaveId, status) => {
    try {
      const savedLeave = await apiJson(`/api/leaves/${encodeURIComponent(leaveId)}`, {
        method: "PATCH",
        body: JSON.stringify({ status })
      });
      setStore((current) => {
        const next = { ...current, leaves: (current.leaves || []).map((item) => item.id === savedLeave.id ? savedLeave : item) };
        writeState(next);
        return next;
      });
      window.setTimeout(refreshPortalState, 250);
      toast(`Leave ${status.toLowerCase()}.`);
      return true;
    } catch (error) {
      toast(error.message || "Leave status was not updated in MongoDB. Please try again.", "error");
      return false;
    }
  };

  const deleteLeaveRequest = async (leaveId) => {
    try {
      await apiJson(`/api/leaves/${encodeURIComponent(leaveId)}`, { method: "DELETE" });
      setStore((current) => {
        const next = { ...current, leaves: (current.leaves || []).filter((item) => item.id !== leaveId) };
        writeState(next);
        return next;
      });
      window.setTimeout(refreshPortalState, 250);
      toast("Leave request withdrawn.");
      return true;
    } catch (error) {
      toast(error.message || "Leave request was not withdrawn from MongoDB. Please try again.", "error");
      return false;
    }
  };

  const deleteEmployeeProfile = async (employeeId) => {
    try {
      await apiJson(`/api/employees/${encodeURIComponent(employeeId)}`, { method: "DELETE" });
      setStore((current) => {
        const employee = (current.employees || []).find((item) => String(item.id) === String(employeeId));
        const employeeEmail = String(employee?.email || "").trim().toLowerCase();
        const next = {
          ...current,
          employees: (current.employees || []).filter((item) => String(item.id) !== String(employeeId)),
          leaves: (current.leaves || []).filter((item) => String(item.employeeId) !== String(employeeId)),
          expenses: (current.expenses || []).filter((item) => String(item.employeeId) !== String(employeeId)),
          attendance: (current.attendance || []).filter((item) => String(item.employeeId) !== String(employeeId)),
          tasks: (current.tasks || []).filter((item) => String(item.employeeId) !== String(employeeId)),
          payslips: (current.payslips || []).filter((item) => String(item.employeeId) !== String(employeeId)),
          logins: (current.logins || []).filter((item) => String(item.employeeId) !== String(employeeId) && String(item.email || "").trim().toLowerCase() !== employeeEmail)
        };
        writeState(next);
        return next;
      });
      window.setTimeout(refreshPortalState, 250);
      toast("Employee deleted.");
      return true;
    } catch (error) {
      toast(error.message || "Employee could not be deleted from MongoDB. Please try again.", "error");
      return false;
    }
  };

  const addLoginAccess = async (login) => {
    try {
      const saved = await apiJson("/api/logins", {
        method: "POST",
        body: JSON.stringify(login)
      });
      setStore((current) => {
        const savedEmail = String(saved.login.email || "").trim().toLowerCase();
        const next = ensureEmployeeProfilesForLogins({
          ...current,
          logins: [saved.login, ...(current.logins || []).filter((item) => String(item.email || "").trim().toLowerCase() !== savedEmail)],
          employees: saved.employees || current.employees
        });
        writeState(next);
        return next;
      });
      window.setTimeout(refreshPortalState, 250);
      toast("Login access added.");
      showTemporaryPassword(saved.login.email, saved.temporaryPassword);
      return true;
    } catch (error) {
      toast(error.message || "Login access could not be added. Please try again.", "error");
      return false;
    }
  };

  const deleteLoginAccess = async (loginId) => {
    try {
      await apiJson(`/api/logins/${encodeURIComponent(loginId)}`, { method: "DELETE" });
      setStore((current) => {
        const next = {
          ...current,
          logins: (current.logins || []).filter((item) => String(item.id) !== String(loginId))
        };
        writeState(next);
        return next;
      });
      window.setTimeout(refreshPortalState, 250);
      toast("Login access deleted.");
      return true;
    } catch (error) {
      toast(error.message || "Login access could not be deleted. Please try again.", "error");
      return false;
    }
  };

  const saveEmployeeProfile = async (previousId, employee) => {
    try {
      const saved = await apiJson(`/api/employees/${encodeURIComponent(previousId)}`, {
        method: "PUT",
        body: JSON.stringify(employee)
      });
      const savedEmployee = saved.employee;
      const savedLogin = saved.login;
      showTemporaryPassword(savedLogin?.email, saved.temporaryPassword);
      setStore((current) => {
        const next = {
          ...current,
          employees: (current.employees || []).map((item) => String(item.id) === String(previousId) ? savedEmployee : item),
          logins: [savedLogin, ...(current.logins || []).filter((item) => String(item.id) !== String(savedLogin.id) && String(item.employeeId) !== String(previousId) && String(item.email || "").trim().toLowerCase() !== String(savedLogin.email || "").trim().toLowerCase())],
          leaves: (current.leaves || []).map((item) => String(item.employeeId) === String(previousId) ? { ...item, employeeId: savedEmployee.id, employeeName: savedEmployee.name } : item),
          expenses: (current.expenses || []).map((item) => String(item.employeeId) === String(previousId) ? { ...item, employeeId: savedEmployee.id, employeeName: savedEmployee.name } : item),
          attendance: (current.attendance || []).map((item) => String(item.employeeId) === String(previousId) ? { ...item, employeeId: savedEmployee.id, employeeName: savedEmployee.name, userEmail: savedEmployee.email } : item),
          tasks: (current.tasks || []).map((item) => String(item.employeeId) === String(previousId) ? { ...item, employeeId: savedEmployee.id, employeeName: savedEmployee.name, employeeEmail: savedEmployee.email } : item),
          payslips: (current.payslips || []).map((item) => String(item.employeeId) === String(previousId) ? { ...item, employeeId: savedEmployee.id, employeeName: savedEmployee.name, employeeEmail: savedEmployee.email } : item)
        };
        writeState(next);
        return next;
      });
      window.setTimeout(refreshPortalState, 250);
      toast("Employee profile updated.");
      return true;
    } catch (error) {
      toast(error.message || "Employee details were not saved to MongoDB. Please try again.", "error");
      return false;
    }
  };

  if (!session) {
    return <><LoginScreen store={store} onLogin={(nextSession) => { writeSession(nextSession); setSession(nextSession); setActivePage("home"); }} /><ToastHost /></>;
  }

  if (session.mustChangePassword) {
    return <><PasswordChangeScreen session={session} onChanged={(nextSession) => { writeSession(nextSession); setSession(nextSession); setActivePage("home"); }} onLogout={signOut} /><ToastHost /></>;
  }

  // Nothing cached yet for this sign-in: show a loader rather than empty screens.
  const showInitialLoader = initialLoading && !(store.employees || []).length && !(store.logins || []).length;

  return (
    <div className={`portal-shell ${activePage === "cashbook" ? "cashbook-workspace" : ""}`.trim()}>
      <Sidebar session={session} activePage={activePage} onPageChange={setActivePage} onLogout={signOut} />
      <main className="portal-main" data-loading-screen={screenLoads > 0 ? "true" : undefined}>
        <Header session={session} store={store} activePage={activePage} apiStatus={apiStatus} />
        {session.role === "employee" && <InstallAppNotice installPrompt={installPrompt} onPromptUsed={() => setInstallPrompt(null)} />}
        <DataLoadingContext.Provider value={screenLoads > 0}>
        {showInitialLoader ? <PageLoader label="Loading your workspace…" /> : <RolePage session={session} activePage={activePage} store={store} commit={commit} commitAttendance={commitAttendance} deleteAttendance={deleteAttendance} saveCashbookEntry={saveCashbookEntry} deleteCashbookEntry={deleteCashbookEntry} saveLeaveRequest={saveLeaveRequest} updateLeaveStatus={updateLeaveStatus} deleteLeaveRequest={deleteLeaveRequest} deleteEmployeeProfile={deleteEmployeeProfile} addLoginAccess={addLoginAccess} deleteLoginAccess={deleteLoginAccess} saveEmployeeProfile={saveEmployeeProfile} onEmployeeProfileLoaded={applyEmployeeProfilePayload} apiStatus={apiStatus} />}
        </DataLoadingContext.Provider>
      </main>
      <ToastHost />
    </div>
  );
}

function InstallAppNotice({ installPrompt, onPromptUsed }) {
  const [visible, setVisible] = useState(() => !isInstalledWebApp());
  const isIos = /iphone|ipad|ipod/i.test(window.navigator.userAgent || "");

  if (!visible) return null;

  const installApp = async () => {
    if (!installPrompt) {
      toast(isIos ? "Tap Share, then Add to Home Screen." : "Open browser menu and choose Add to Home screen.", "error");
      return;
    }

    installPrompt.prompt();
    await installPrompt.userChoice.catch(() => null);
    onPromptUsed();
    setVisible(false);
  };

  return (
    <section className="install-app-notice" aria-label="Install mobile app notice">
      <div>
        <strong>Download Prontotech People on your phone</strong>
        <span>{isIos ? "Tap Share, then Add to Home Screen." : "Install it as a mobile web app for faster check-in."}</span>
      </div>
      <button type="button" className="primary-button" onClick={installApp}>{installPrompt ? "Install App" : "How to Install"}</button>
      <button type="button" className="icon-action" aria-label="Dismiss install notice" title="Dismiss" onClick={() => setVisible(false)}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M6 6l12 12" />
          <path d="M18 6L6 18" />
        </svg>
      </button>
    </section>
  );
}

function LoginScreen({ store, onLogin }) {
  const [selectedRole, setSelectedRole] = useState("admin");
  const [form, setForm] = useState({ email: readRememberedEmail(), password: "" });
  const [error, setError] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const selectRole = (role) => {
    setSelectedRole(role);
    setForm((current) => ({ ...current, password: "" }));
    setError("");
  };

  const submit = async (event) => {
    event.preventDefault();
    try {
      const login = await apiJson("/api/auth/password", {
        method: "POST",
        body: JSON.stringify({ email: form.email, password: form.password, selectedRole })
      });
      writeRememberedEmail(form.email);
      toast("Signed in successfully.");
      onLogin({ ...login.user, token: login.token });
    } catch (error) {
      setError(error.status === 401
        ? "Check the selected role, email, and password."
        : error.status === 500
          ? error.message
          : "The server is unavailable right now. Please try again in a moment.");
    }
  };

  return (
    <div className="login-page">
      <section className="login-copy">
        <img src={brandLogoImage} alt="Prontotech AI Solutions" />
        <h1>Work smarter. Track better. Approve faster.</h1>
        <p>Choose one of the three logins to manage employee records, finance entries, approvals, attendance, leave, and reimbursements.</p>
      </section>
      <form className="login-panel" onSubmit={submit} autoComplete="on">
        <h2>Sign in</h2>
        <div className="role-picker" aria-label="Select login role">
          {Object.entries(roles).map(([key, role]) => (
            <button type="button" key={key} className={selectedRole === key ? "active" : ""} onClick={() => selectRole(key)}>
              {role.title}
            </button>
          ))}
        </div>
        <label>Email<input type="email" name="email" autoComplete="username" value={form.email} onChange={(event) => setForm({ ...form, email: event.target.value })} /></label>
        <label>Password
          <span className="password-field">
            <input type={showPassword ? "text" : "password"} name="password" autoComplete="current-password" value={form.password} onChange={(event) => setForm({ ...form, password: event.target.value })} />
            <button type="button" aria-label={showPassword ? "Hide password" : "Show password"} title={showPassword ? "Hide password" : "Show password"} onClick={() => setShowPassword((value) => !value)}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                {showPassword ? (
                  <>
                    <path d="M3 3l18 18" />
                    <path d="M10.6 10.6a2 2 0 0 0 2.8 2.8" />
                    <path d="M9.9 5.1A9.8 9.8 0 0 1 12 5c5 0 8.5 4.2 10 7a15.7 15.7 0 0 1-3.1 4" />
                    <path d="M6.6 6.6A15.5 15.5 0 0 0 2 12c1.5 2.8 5 7 10 7 1.4 0 2.7-.3 3.8-.8" />
                  </>
                ) : (
                  <>
                    <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" />
                    <circle cx="12" cy="12" r="3" />
                  </>
                )}
              </svg>
            </button>
          </span>
        </label>
        {error && <p className="form-error">{error}</p>}
        <button className="primary-button" type="submit">Open Dashboard</button>
        <div className="credential-list">
          <span>First time? Use the temporary password Admin gave you.</span>
          <span>Use the email assigned by Admin.</span>
        </div>
      </form>
    </div>
  );
}

function PasswordChangeScreen({ session, onChanged, onLogout }) {
  const [form, setForm] = useState({ currentPassword: "", newPassword: "", confirmPassword: "" });
  const [error, setError] = useState("");

  const submit = async (event) => {
    event.preventDefault();
    if (form.newPassword !== form.confirmPassword) {
      setError("New password and confirmation must match.");
      toast("New password and confirmation must match.", "error");
      return;
    }
    const newPassword = form.newPassword.trim();
    if (newPassword.length < 8 || !/[A-Za-z]/.test(newPassword) || !/\d/.test(newPassword)) {
      setError("New password must be at least 8 characters and include letters and numbers.");
      toast("New password must be at least 8 characters and include letters and numbers.", "error");
      return;
    }

    try {
      const { response, payload } = await trackRequest(async () => {
        const changeResponse = await fetch(`${API_URL}/api/auth/change-password`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${session.token}`
          },
          body: JSON.stringify({ currentPassword: form.currentPassword, newPassword: form.newPassword })
        });
        return { response: changeResponse, payload: await changeResponse.json().catch(() => ({})) };
      });
      if (!response.ok) throw new Error(payload.error || "Password change failed.");
      toast("Password changed successfully.");
      onChanged({ ...payload.user, token: payload.token });
    } catch (error) {
      setError(error.message);
      toast(error.message, "error");
    }
  };

  return (
    <div className="login-page password-change-page">
      <section className="login-copy">
        <img src={brandLogoImage} alt="Prontotech AI Solutions" />
        <h1>Set your new password</h1>
        <p>Your first password is only for the first sign in. Create a private password before opening the dashboard.</p>
      </section>
      <form className="login-panel" onSubmit={submit}>
        <h2>Password required</h2>
        <p className="change-note">Signed in as {session.email}</p>
        <label>Current password<input type="password" value={form.currentPassword} onChange={(event) => setForm({ ...form, currentPassword: event.target.value })} /></label>
        <label>New password<input type="password" value={form.newPassword} onChange={(event) => setForm({ ...form, newPassword: event.target.value })} /></label>
        <label>Confirm password<input type="password" value={form.confirmPassword} onChange={(event) => setForm({ ...form, confirmPassword: event.target.value })} /></label>
        {error && <p className="form-error">{error}</p>}
        <button className="primary-button" type="submit">Change Password</button>
        <button className="secondary-button" type="button" onClick={onLogout}>Sign out</button>
      </form>
    </div>
  );
}

const navItems = [
  { id: "home", label: "Home" },
  { id: "logins", label: "Add Login", roles: ["admin"] },
  { id: "employees", label: "Employees" },
  { id: "cashbook", label: "Cashbook", roles: ["admin", "hr"] },
  { id: "finance", label: "Finance", roles: ["admin", "hr"] },
  { id: "billing", label: "Billing", roles: ["admin", "hr"] },
  { id: "tasks", label: "Tasks & Reports" },
  { id: "payslips", label: "Payslips" },
  { id: "leave", label: "Leave" },
  { id: "expenses", label: "Expenses" },
  { id: "attendance", label: "Attendance" }
];

function getNavItemsForRole(role) {
  return navItems.filter((item) => !item.roles || item.roles.includes(role));
}

function Sidebar({ session, activePage, onPageChange, onLogout }) {
  const availableItems = getNavItemsForRole(session.role);
  const navRef = useRef(null);
  // On small screens the menu is a horizontal strip: keep the current page in view.
  useEffect(() => {
    const nav = navRef.current;
    const current = nav?.querySelector(".nav-link.active");
    if (!nav || !current || nav.scrollWidth <= nav.clientWidth) return;
    nav.scrollTo({ left: current.offsetLeft - (nav.clientWidth - current.offsetWidth) / 2, behavior: "smooth" });
  }, [activePage]);
  return (
    <aside className="sidebar">
      <img src={brandLogoImage} alt="" />
      <nav ref={navRef}>
        <span className="nav-pill">{session.name}</span>
        {availableItems.map((item) => (
          <button
            type="button"
            key={item.id}
            className={`nav-link ${activePage === item.id ? "active" : ""}`}
            onClick={() => onPageChange(item.id)}
          >
            {item.label}
          </button>
        ))}
      </nav>
      <button onClick={onLogout}>Sign out</button>
    </aside>
  );
}

function Header({ session, store, activePage, apiStatus }) {
  const [attendanceDate, setAttendanceDate] = useState(today());
  useEffect(() => {
    const timer = window.setInterval(() => setAttendanceDate(today()), 60 * 1000);
    return () => window.clearInterval(timer);
  }, []);
  const approvedExpenses = store.expenses.filter((item) => item.status === "Approved").reduce((sum, item) => sum + Number(item.amount), 0);
  const pendingApprovals = store.expenses.filter((item) => item.status === "Pending").length + store.leaves.filter((item) => item.status === "Pending").length;
  const activeEmployees = (store.employees || []).filter((employee) => normalizeRole(employee.accessRole) === "employee" && employee.status !== "Inactive");
  const checkedInToday = new Set((store.attendance || []).filter((record) => (
    record.date === attendanceDate && (record.checkIn || record.status === "Checked In" || record.status === "Checked Out")
  )).map((record) => String(record.employeeId || record.userEmail || record.employeeName || "")).filter(Boolean)).size;
  const pageTitle = getNavItemsForRole(session.role).find((item) => item.id === activePage)?.label || "Home";
  const statusLabel = apiStatus === "connected"
    ? "Backend storage connected"
    : apiStatus === "connecting"
      ? "Backend storage connecting"
      : "Offline fallback storage";
  return (
    <header className="page-header">
      <div>
        <p>{session.email}</p>
        <h1>{session.name} - {pageTitle}</h1>
        <div className="header-actions">
          <span className={`api-status ${apiStatus}`}>{statusLabel}</span>
          <button type="button" className="secondary-button header-alert-button" onClick={() => enableAdminPhoneAlerts().then(() => toast("Phone leave alerts enabled.")).catch((error) => toast(error.message || "Could not enable phone alerts.", "error"))}>Enable Phone Alerts</button>
        </div>
      </div>
      {session.role !== "employee" && (
        <div className="header-metrics">
          <Metric label="Employees" value={store.employees.length} />
          {session.role === "admin" ? <Metric className="checkin-metric" label="Today's Check-ins" value={`${Math.min(checkedInToday, activeEmployees.length)}/${activeEmployees.length} IN`} /> : null}
          <Metric label="Pending Approvals" value={pendingApprovals} />
          <Metric label="Approved Expenses" value={money(approvedExpenses)} />
        </div>
      )}
    </header>
  );
}

function RolePage({ session, activePage, store, commit, commitAttendance, deleteAttendance, saveCashbookEntry, deleteCashbookEntry, saveLeaveRequest, updateLeaveStatus, deleteLeaveRequest, deleteEmployeeProfile, addLoginAccess, deleteLoginAccess, saveEmployeeProfile, onEmployeeProfileLoaded, apiStatus }) {
  if (session.role === "admin") return <AdminPage activePage={activePage} store={store} commit={commit} commitAttendance={commitAttendance} deleteAttendance={deleteAttendance} saveCashbookEntry={saveCashbookEntry} deleteCashbookEntry={deleteCashbookEntry} updateLeaveStatus={updateLeaveStatus} deleteEmployeeProfile={deleteEmployeeProfile} addLoginAccess={addLoginAccess} deleteLoginAccess={deleteLoginAccess} saveEmployeeProfile={saveEmployeeProfile} session={session} apiStatus={apiStatus} />;
  if (session.role === "hr") return <HrPage activePage={activePage} store={store} commit={commit} commitAttendance={commitAttendance} deleteAttendance={deleteAttendance} saveCashbookEntry={saveCashbookEntry} deleteCashbookEntry={deleteCashbookEntry} updateLeaveStatus={updateLeaveStatus} saveEmployeeProfile={saveEmployeeProfile} session={session} apiStatus={apiStatus} />;
  return <EmployeePage activePage={activePage} store={store} commit={commit} commitAttendance={commitAttendance} saveLeaveRequest={saveLeaveRequest} deleteLeaveRequest={deleteLeaveRequest} session={session} onEmployeeProfileLoaded={onEmployeeProfileLoaded} apiStatus={apiStatus} />;
}

function AdminPage({ activePage, store, commit, commitAttendance, deleteAttendance, saveCashbookEntry, deleteCashbookEntry, updateLeaveStatus, deleteEmployeeProfile, addLoginAccess, deleteLoginAccess, saveEmployeeProfile, session, apiStatus }) {
  if (activePage === "logins") return <DashboardGrid><AddLoginPanel onAddLogin={addLoginAccess} /><LoginAccessTable logins={store.logins || []} commit={commit} onDeleteLogin={deleteLoginAccess} className="full-row-panel" /></DashboardGrid>;
  if (activePage === "employees") return <DashboardGrid><AddEmployeePanel commit={commit} /><EmployeeTable employees={store.employees} commit={commit} onSaveEmployee={saveEmployeeProfile} onDeleteEmployee={deleteEmployeeProfile} canEdit canDelete className="full-row-panel" /></DashboardGrid>;
  if (activePage === "finance") return <DashboardGrid><AdminExpenseFormPanel store={store} commit={commit} createdBy="Admin" title="Add Debit Expense" /><FinancePanel store={store} commit={commit} canManage canExport className="full-row-panel" /></DashboardGrid>;
  if (activePage === "billing") return <BillingPage store={store} commit={commit} createdBy="Admin" />;
  if (activePage === "cashbook") return <CashbookPage store={store} createdBy="Admin" onSaveEntry={saveCashbookEntry} onDeleteEntry={deleteCashbookEntry} />;
  if (activePage === "tasks") return <TaskManagerPage store={store} commit={commit} session={session} apiStatus={apiStatus} />;
  if (activePage === "payslips") return <PayslipManagerPage store={store} commit={commit} createdBy="Admin" canVerify />;
  if (activePage === "leave") return <DashboardGrid><ApprovalPanel title="Leave Applications" items={store.leaves} kind="leaves" commit={commit} onLeaveStatusChange={updateLeaveStatus} className="full-row-panel" /><LeaveTable leaves={store.leaves} /></DashboardGrid>;
  if (activePage === "expenses") return <DashboardGrid><AdminExpenseFormPanel store={store} commit={commit} /><ApprovalPanel title="Expense Approvals" items={store.expenses} kind="expenses" commit={commit} className="full-row-panel" /><ExpenseTable expenses={store.expenses} className="full-row-panel" /></DashboardGrid>;
  if (activePage === "attendance") return <AttendancePage store={store} commit={commit} commitAttendance={commitAttendance} deleteAttendance={deleteAttendance} session={session} />;
  return <AdminHome store={store} commit={commit} onLeaveStatusChange={updateLeaveStatus} />;
}

function HrPage({ activePage, store, commit, commitAttendance, deleteAttendance, saveCashbookEntry, deleteCashbookEntry, updateLeaveStatus, saveEmployeeProfile, session, apiStatus }) {
  if (activePage === "employees") return <DashboardGrid><EmployeeTable employees={store.employees} commit={commit} onSaveEmployee={saveEmployeeProfile} canEdit /></DashboardGrid>;
  if (activePage === "leave") return <DashboardGrid><ApprovalPanel title="Leave Applications" items={store.leaves} kind="leaves" commit={commit} onLeaveStatusChange={updateLeaveStatus} className="full-row-panel" /><LeaveTable leaves={store.leaves} /></DashboardGrid>;
  if (activePage === "expenses") return <DashboardGrid><ApprovalPanel title="Expense Approval Queue" items={store.expenses} kind="expenses" commit={commit} /><ExpenseTable expenses={store.expenses} /></DashboardGrid>;
  if (activePage === "attendance") return <AttendancePage store={store} commit={commit} commitAttendance={commitAttendance} deleteAttendance={deleteAttendance} session={session} />;
  if (activePage === "finance") return <DashboardGrid><AdminExpenseFormPanel store={store} commit={commit} createdBy="HR" title="Add Debit Expense" /><FinancePanel store={store} canExport className="full-row-panel" /></DashboardGrid>;
  if (activePage === "billing") return <BillingPage store={store} commit={commit} createdBy="Accountant" />;
  if (activePage === "cashbook") return <CashbookPage store={store} createdBy="Accountant" onSaveEntry={saveCashbookEntry} onDeleteEntry={deleteCashbookEntry} />;
  if (activePage === "tasks") return <TaskManagerPage store={store} commit={commit} session={session} apiStatus={apiStatus} />;
  if (activePage === "payslips") return <PayslipManagerPage store={store} commit={commit} createdBy="Accountant" />;
  return <DashboardGrid><FinancePanel store={store} canExport className="full-row-panel" /><ApprovalPanel title="Expense Approval Queue" items={store.expenses} kind="expenses" commit={commit} className="full-row-panel" /></DashboardGrid>;
}

function EmployeePage({ activePage, store, commit, commitAttendance, saveLeaveRequest, deleteLeaveRequest, session, onEmployeeProfileLoaded, apiStatus }) {
  const currentEmployee = getEmployeeForSession(store, session);
  if (!currentEmployee && activePage === "tasks") return <TaskManagerPage store={store} commit={commit} session={session} currentEmployee={taskEmployeeFromSession(session)} apiStatus={apiStatus} />;
  if (!currentEmployee) return <EmployeeProfileMissing session={session} onEmployeeProfileLoaded={onEmployeeProfileLoaded} />;
  if (activePage === "employees") return <DashboardGrid><EmployeeProfilePanel employee={currentEmployee} /></DashboardGrid>;
  if (activePage === "leave") return <DashboardGrid><LeaveFormPanel currentEmployee={currentEmployee} onApply={saveLeaveRequest} /><LeaveTable leaves={store.leaves.filter((item) => item.employeeId === currentEmployee.id)} onDelete={(leaveId) => { if (!window.confirm("Withdraw this pending leave request?")) return; deleteLeaveRequest(leaveId); }} /></DashboardGrid>;
  if (activePage === "expenses") return <DashboardGrid><ExpenseFormPanel store={store} commit={commit} currentEmployee={currentEmployee} /><ExpenseTable expenses={store.expenses.filter((item) => item.employeeId === currentEmployee.id)} /></DashboardGrid>;
  if (activePage === "attendance") return <DashboardGrid><EmployeeAttendancePanel store={store} commit={commitAttendance} currentEmployee={currentEmployee} /></DashboardGrid>;
  if (activePage === "tasks") return <TaskManagerPage store={store} commit={commit} session={session} currentEmployee={currentEmployee} apiStatus={apiStatus} />;
  if (activePage === "payslips") return <EmployeePayslipsPage store={store} employee={currentEmployee} />;
  return <EmployeeHome store={store} commit={commit} commitAttendance={commitAttendance} saveLeaveRequest={saveLeaveRequest} currentEmployee={currentEmployee} />;
}

function EmployeeProfilePanel({ employee }) {
  const fields = [
    ["Employee ID", employee.id],
    ["Name", employee.name],
    ["Email", employee.email],
    ["Dashboard Access", roles[employee.accessRole]?.title || employee.accessRole || "Employee"],
    ["Department", employee.department],
    ["Role", employee.role],
    ["Salary", money(employee.salary)],
    ["Date of Joining", employee.joinedAt],
    ["Birthday", employee.birthday],
    ["Blood Group", employee.bloodGroup],
    ["Mobile", employee.mobile],
    ["Alternative Number", employee.alternativeNumber],
    ["Aadhaar Number", employee.aadhaar],
    ["PAN", employee.pan],
    ["UAN", employee.uan],
    ["Experience", employee.experience],
    ["Qualification", employee.qualification],
    ["College", employee.college],
    ["Address", employee.address],
    ["Status", employee.status]
  ];

  return (
    <Panel title="My Profile" className="full-row-panel employee-profile-panel">
      <div className="profile-detail-grid">
        {fields.map(([label, value]) => (
          <div className="profile-detail" key={label}>
            <span>{label}</span>
            <strong>{value || "--"}</strong>
          </div>
        ))}
        <div className="profile-detail">
          <span>Aadhaar Card</span>
          <strong><EmployeeDocumentLinks document={employee.aadhaarDocument} employeeId={employee.id} /></strong>
        </div>
      </div>
    </Panel>
  );
}

function EmployeeProfileMissing({ session, onEmployeeProfileLoaded }) {
  const [loadingProfile, setLoadingProfile] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);

  const loadEmployeeProfile = async () => {
    setLoadingProfile(true);
    setLoadFailed(false);
    try {
      const payload = await apiJson("/api/portal/me");
      onEmployeeProfileLoaded(payload);
    } catch {
      setLoadFailed(true);
    } finally {
      setLoadingProfile(false);
    }
  };

  useEffect(() => {
    loadEmployeeProfile();
  }, [session.email]);

  return (
    <DashboardGrid>
      <Panel title="Employee Profile Required" className="full-row-panel">
        <div className="empty-note">
          {loadingProfile ? (
            <PageLoader label="Loading your employee profile…" />
          ) : loadFailed ? (
            <>
              <p>No employee profile is registered for {session.email}. Ask Admin to confirm this email in the Employee Directory.</p>
              <button type="button" className="primary-button" onClick={loadEmployeeProfile}>Retry Profile Load</button>
            </>
          ) : (
            <PageLoader label="Loading your employee profile…" />
          )}
        </div>
      </Panel>
    </DashboardGrid>
  );
}

function getEmployeeForSession(store, session) {
  const email = session.email?.toLowerCase();
  const employee = store.employees.find((item) => item.email?.toLowerCase() === email);
  if (employee) return employee;

  const login = (store.logins || []).find((item) => item.email?.toLowerCase() === email);
  if (!login) return null;

  return {
    id: login.employeeId || `LOGIN-${login.email}`,
    name: login.name || session.name,
    email: login.email,
    accessRole: login.accessRole || session.role,
    department: "General",
    role: roles[login.accessRole]?.title || "Employee",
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
    status: login.status || "Active"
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
  if (!employee) return { ...record, employeeId: record.employeeId || record.id };
  return {
    ...record,
    employeeId: employee.id,
    employeeName: employee.name || record.employeeName,
    userEmail: employee.email || record.userEmail || ""
  };
}

function AttendancePage({ store, commit, commitAttendance, deleteAttendance, session }) {
  const currentEmployee = getEmployeeForSession(store, session);
  const canManagePayroll = session.role === "admin" || session.role === "hr";
  return (
    <DashboardGrid>
      {currentEmployee ? (
        <EmployeeAttendancePanel store={store} commit={commitAttendance || commit} currentEmployee={currentEmployee} />
      ) : (
        <Panel title="My Attendance" className="full-row-panel">
          <p className="empty-note">No employee profile is linked to {session.email}. Add this email in Employee Directory to mark attendance.</p>
        </Panel>
      )}
      {canManagePayroll ? <MonthlyAttendancePayrollReport employees={store.employees} attendance={store.attendance} leaves={store.leaves} /> : null}
      <AttendanceTable
        attendance={store.attendance}
        employees={store.employees}
        canEdit={session.role === "admin"}
        onSaveAttendance={commitAttendance || commit}
        onDeleteAttendance={deleteAttendance}
        className="full-row-panel"
      />
    </DashboardGrid>
  );
}

function AdminHome({ store, commit, onLeaveStatusChange }) {
  const totals = getTotals(buildFinanceRows(store));
  return (
    <DashboardGrid>
      <Panel title="Admin Overview" className="full-row-panel">
        <div className="overview-grid">
          <Metric label="Employees" value={store.employees.length} />
          <Metric label="Credit" value={money(totals.credit)} />
          <Metric label="Debit" value={money(totals.debit)} />
          <Metric label="Total" value={money(totals.credit - totals.debit)} />
          <Metric label="Pending Leaves" value={store.leaves.filter((item) => item.status === "Pending").length} />
          <Metric label="Pending Expenses" value={store.expenses.filter((item) => item.status === "Pending").length} />
        </div>
      </Panel>
      <ApprovalPanel title="Leave Applications" items={store.leaves.filter((item) => item.status === "Pending")} kind="leaves" commit={commit} onLeaveStatusChange={onLeaveStatusChange} className="full-row-panel" />
      <ApprovalPanel title="Expense Approvals" items={store.expenses.filter((item) => item.status === "Pending")} kind="expenses" commit={commit} className="full-row-panel" />
      <AttendanceTable attendance={store.attendance.slice(0, 5)} employees={store.employees} title="Recent Attendance" className="full-row-panel" showReports={false} />
    </DashboardGrid>
  );
}

const taskStatuses = [
  { id: "todo", label: "To Do" },
  { id: "progress", label: "In Progress" },
  { id: "done", label: "Done" }
];

function taskStatusLabel(status) {
  return taskStatuses.find((item) => item.id === status)?.label || "To Do";
}

function taskEmployeeName(task, employees = []) {
  return task.employeeName || employees.find((employee) => employee.id === task.employeeId)?.name || task.employeeEmail || "Employee";
}

function taskEmployeeFromSession(session) {
  return {
    id: `SESSION-${String(session.email || "employee").trim().toLowerCase()}`,
    name: session.name || session.email || "Employee",
    email: session.email || "",
    accessRole: "employee"
  };
}

function taskReportRows(tasks = [], employees = []) {
  return [...tasks]
    .sort((first, second) => String(second.date || "").localeCompare(String(first.date || "")) || String(second.updatedAt || "").localeCompare(String(first.updatedAt || "")))
    .map((task) => ({
      id: task.id,
      date: billDate(task.date),
      employee: taskEmployeeName(task, employees),
      title: task.title,
      details: task.details,
      status: taskStatusLabel(task.status),
      updatedAt: task.updatedAt ? new Date(task.updatedAt).toLocaleString("en-IN") : ""
    }));
}

function TaskManagerPage({ store, commit, session, currentEmployee }) {
  const isAdminView = session.role !== "employee";
  const employee = currentEmployee || getEmployeeForSession(store, session);
  const [taskDraft, setTaskDraft] = useState({ title: "", details: "", date: today() });
  const [dateFilter, setDateFilter] = useState("");
  const [employeeFilter, setEmployeeFilter] = useState("all");
  const [printReportOpen, setPrintReportOpen] = useState(false);
  const allTasks = store.tasks || [];
  const scopedTasks = isAdminView
    ? allTasks
    : allTasks.filter((task) => task.employeeId === employee?.id || task.employeeEmail?.toLowerCase() === session.email?.toLowerCase());
  const visibleTasks = scopedTasks.filter((task) => (
    (!dateFilter || task.date === dateFilter) &&
    (employeeFilter === "all" || task.employeeId === employeeFilter)
  ));
  const reportRows = taskReportRows(visibleTasks, store.employees || []);
  const totals = taskStatuses.reduce((summary, status) => ({
    ...summary,
    [status.id]: visibleTasks.filter((task) => task.status === status.id).length
  }), {});

  const addTask = async (event) => {
    event.preventDefault();
    if (!employee) {
      toast("Employee profile is required before adding tasks.", "error");
      return;
    }
    if (!taskDraft.title.trim()) {
      toast("Enter a task before adding it.", "error");
      return;
    }
    const now = new Date().toISOString();
    const nextTask = {
      id: uid("TASK"),
      employeeId: employee.id,
      employeeName: employee.name,
      employeeEmail: employee.email || session.email,
      title: taskDraft.title.trim(),
      details: taskDraft.details.trim(),
      date: taskDraft.date || today(),
      status: "todo",
      createdAt: now,
      updatedAt: now
    };
    try {
      const savedTask = await apiJson("/api/tasks", { method: "POST", body: JSON.stringify(nextTask) });
      await commit((current) => ({ ...current, tasks: [savedTask, ...(current.tasks || []).filter((item) => item.id !== savedTask.id)] }), { localOnly: true });
      setTaskDraft({ title: "", details: "", date: today() });
      toast("Task added to To Do.");
    } catch (error) {
      toast(error.message || "Task could not be added. Please try again.", "error");
    }
  };

  const updateTaskStatus = async (taskId, status) => {
    const task = scopedTasks.find((item) => item.id === taskId);
    if (!task || task.status === status) return;
    if (!isAdminView && task.employeeId !== employee?.id) return;
    try {
      const savedTask = await apiJson(`/api/tasks/${encodeURIComponent(taskId)}`, { method: "PUT", body: JSON.stringify({ ...task, status }) });
      await commit((current) => ({
        ...current,
        tasks: (current.tasks || []).map((item) => item.id === taskId ? savedTask : item)
      }), { localOnly: true });
      toast(`Task moved to ${taskStatusLabel(status)}.`);
    } catch (error) {
      toast(error.message || "Task could not be updated. Please try again.", "error");
    }
  };

  const deleteTask = async (taskId) => {
    const task = scopedTasks.find((item) => item.id === taskId);
    if (!task || (!isAdminView && task.employeeId !== employee?.id)) return;
    if (!window.confirm("Delete this task?")) return;
    try {
      await apiJson(`/api/tasks/${encodeURIComponent(taskId)}`, { method: "DELETE" });
      await commit((current) => ({ ...current, tasks: (current.tasks || []).filter((item) => item.id !== taskId) }), { localOnly: true });
      toast("Task deleted.");
    } catch (error) {
      toast(error.message || "Task could not be deleted. Please try again.", "error");
    }
  };

  const openConsolidatedReport = () => {
    if (!reportRows.length) {
      toast("No task records available for this report.", "error");
      return;
    }
    setPrintReportOpen(true);
  };

  if (!isAdminView && !employee) {
    return (
      <DashboardGrid>
        <Panel title="Task Manager" className="full-row-panel">
          <p className="empty-note">No employee profile is linked to {session.email}. Ask Admin to add this email before creating daily tasks.</p>
        </Panel>
      </DashboardGrid>
    );
  }

  if (isAdminView && printReportOpen) {
    const generatedAt = new Date().toLocaleString("en-IN", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "short", year: "numeric" });
    const periodLabel = dateFilter ? billDate(dateFilter) : "All dates";
    const employeeLabel = employeeFilter === "all"
      ? "All employees"
      : store.employees.find((item) => item.id === employeeFilter)?.name || "Selected employee";

    return (
      <section className="task-print-page">
        <div className="task-print-actions no-print">
          <button type="button" className="secondary-button" onClick={() => setPrintReportOpen(false)}>Back</button>
          <button type="button" className="primary-button" onClick={() => window.print()}>Print / Save PDF</button>
        </div>
        <section className="task-print-brand">
          <img src={brandLogoImage} alt={COMPANY_DISPLAY_NAME} />
          <div>
            <h1>Task Consolidated Report</h1>
            <p>{employeeLabel}</p>
            <p>{periodLabel}</p>
          </div>
        </section>
        <section className="task-print-metrics">
          <div><strong>{totals.todo || 0}</strong><span>To Do</span></div>
          <div><strong>{totals.progress || 0}</strong><span>In Progress</span></div>
          <div><strong>{totals.done || 0}</strong><span>Done</span></div>
          <div><strong>{reportRows.length}</strong><span>Total Tasks</span></div>
        </section>
        <table className="task-print-table">
          <thead><tr><th>Date</th><th>Employee</th><th>Task</th><th>Details</th><th>Status</th><th>Last Updated</th></tr></thead>
          <tbody>
            {reportRows.map((row) => (
              <tr key={row.id}>
                <td>{row.date}</td>
                <td>{row.employee}</td>
                <td>{row.title}</td>
                <td>{row.details || "--"}</td>
                <td>{row.status}</td>
                <td>{row.updatedAt || "--"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="task-print-footer">Report generated : {generatedAt}</p>
      </section>
    );
  }

  return (
    <DashboardGrid>
      <Panel title={isAdminView ? "Task Report" : "Add Daily Task"} className="full-row-panel">
        <div className="task-toolbar">
          <div className="task-metrics">
            <Metric label="To Do" value={totals.todo || 0} />
            <Metric label="In Progress" value={totals.progress || 0} />
            <Metric label="Done" value={totals.done || 0} />
          </div>
          {isAdminView ? (
            <button type="button" className="primary-button" onClick={openConsolidatedReport}>Consolidated Report</button>
          ) : null}
        </div>
        {isAdminView ? (
          <div className="task-filters">
            <label>Date<input type="date" value={dateFilter} onChange={(event) => setDateFilter(event.target.value)} /></label>
            <label>Employee<select value={employeeFilter} onChange={(event) => setEmployeeFilter(event.target.value)}><option value="all">All employees</option>{(store.employees || []).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
            <button type="button" className="secondary-button" onClick={() => { setDateFilter(""); setEmployeeFilter("all"); }}>Clear Filters</button>
          </div>
        ) : (
          <form className="task-form" onSubmit={addTask}>
            <input placeholder="Task title" value={taskDraft.title} onChange={(event) => setTaskDraft({ ...taskDraft, title: event.target.value })} />
            <input type="date" value={taskDraft.date} onChange={(event) => setTaskDraft({ ...taskDraft, date: event.target.value })} />
            <textarea placeholder="Task details" value={taskDraft.details} onChange={(event) => setTaskDraft({ ...taskDraft, details: event.target.value })} />
            <button className="primary-button">Add To Do</button>
          </form>
        )}
      </Panel>
      <Panel title={isAdminView ? "Team Task Board" : "My Task Board"} className="full-row-panel">
        <TaskBoard
          tasks={visibleTasks}
          employees={store.employees || []}
          canMove={!isAdminView}
          canDelete
          showEmployee={isAdminView}
          onMove={updateTaskStatus}
          onDelete={deleteTask}
        />
      </Panel>
      {isAdminView ? (
        <Panel title="Consolidated Task Report" className="full-row-panel">
          <DataTable rows={reportRows} columns={[
            { key: "date", label: "Date" },
            { key: "employee", label: "Employee" },
            { key: "title", label: "Task" },
            { key: "details", label: "Details" },
            { key: "status", label: "Status" },
            { key: "updatedAt", label: "Last Updated" }
          ]} className="task-report-table" />
        </Panel>
      ) : null}
    </DashboardGrid>
  );
}

function TaskBoard({ tasks, employees, canMove, canDelete, showEmployee, onMove, onDelete }) {
  const [dragOverStatus, setDragOverStatus] = useState("");
  const tasksByStatus = taskStatuses.reduce((grouped, status) => ({
    ...grouped,
    [status.id]: tasks.filter((task) => task.status === status.id)
  }), {});

  const dropTask = (event, status) => {
    event.preventDefault();
    setDragOverStatus("");
    const taskId = event.dataTransfer.getData("text/plain");
    if (taskId) onMove(taskId, status);
  };

  return (
    <div className="task-board">
      {taskStatuses.map((status) => (
        <section
          className={`task-column ${dragOverStatus === status.id ? "drag-over" : ""}`}
          key={status.id}
          onDragOver={(event) => { if (canMove) { event.preventDefault(); setDragOverStatus(status.id); } }}
          onDragLeave={() => setDragOverStatus("")}
          onDrop={(event) => canMove && dropTask(event, status.id)}
        >
          <header><h3>{status.label}</h3><span>{tasksByStatus[status.id].length}</span></header>
          <div className="task-card-list">
            {tasksByStatus[status.id].length ? tasksByStatus[status.id].map((task) => (
              <article
                className="task-card"
                key={task.id}
                draggable={canMove}
                onDragStart={(event) => event.dataTransfer.setData("text/plain", task.id)}
              >
                <div>
                  <strong>{task.title}</strong>
                  {showEmployee ? <span>{taskEmployeeName(task, employees)}</span> : null}
                  <small>{billDate(task.date)}</small>
                </div>
                {task.details ? <p>{task.details}</p> : null}
                <div className="task-card-actions">
                  {canMove ? taskStatuses.filter((item) => item.id !== task.status).map((item) => (
                    <button type="button" className="secondary-button" key={item.id} onClick={() => onMove(task.id, item.id)}>{item.label}</button>
                  )) : <Status status={taskStatusLabel(task.status)} />}
                  {canDelete ? <button type="button" className="icon-action danger" title="Delete task" onClick={() => onDelete(task.id)}>x</button> : null}
                </div>
              </article>
            )) : <EmptyState>No tasks here.</EmptyState>}
          </div>
        </section>
      ))}
    </div>
  );
}

function EmployeeHome({ store, commit, commitAttendance, saveLeaveRequest, currentEmployee }) {
  const leaves = store.leaves.filter((item) => item.employeeId === currentEmployee.id);
  const expenses = store.expenses.filter((item) => item.employeeId === currentEmployee.id);
  return (
    <DashboardGrid>
      <Panel title="My Overview">
        <div className="overview-grid">
          <Metric label="Leave Requests" value={leaves.length} />
          <Metric label="Expense Claims" value={expenses.length} />
          <Metric label="Approved Amount" value={money(expenses.filter((item) => item.status === "Approved").reduce((sum, item) => sum + Number(item.amount), 0))} />
        </div>
      </Panel>
      <EmployeeAttendancePanel store={store} commit={commitAttendance || commit} currentEmployee={currentEmployee} />
      <LeaveFormPanel currentEmployee={currentEmployee} onApply={saveLeaveRequest} />
      <ExpenseFormPanel store={store} commit={commit} currentEmployee={currentEmployee} />
    </DashboardGrid>
  );
}

function payslipMonthLabel(month) {
  return month ? new Date(`${month}-01T12:00:00`).toLocaleDateString("en-IN", { month: "long", year: "numeric" }) : "";
}

// Loss-of-pay deduction: basic salary per calendar day x LOP days. Payslips
// saved before this existed have no lopDeduction and keep their net pay.
function calculateLopDeduction(basic, lopDays, month) {
  const days = payslipCalendarDays(month);
  if (!days || !Number(lopDays)) return 0;
  return Math.round((Number(basic || 0) / days) * Number(lopDays) * 100) / 100;
}

function payslipLopDeduction(payslip) {
  return Number(payslip.lopDeduction || 0);
}

function payslipNetAmount(payslip) {
  return Number(payslip.basic || 0) + Number(payslip.allowances || 0) - Number(payslip.deductions || 0) - payslipLopDeduction(payslip);
}

function payslipCalendarDays(month) {
  const match = String(month || "").match(/^(\d{4})-(\d{2})$/);
  return match ? new Date(Number(match[1]), Number(match[2]), 0).getDate() : 0;
}

function defaultPayslipPayDate(month) {
  const match = String(month || "").match(/^(\d{4})-(\d{2})$/);
  if (!match) return "";
  return `${match[1]}-${match[2]}-${String(payslipCalendarDays(month)).padStart(2, "0")}`;
}

function payslipPaidDays(payslip) {
  return Number.isFinite(Number(payslip.paidDays)) && Number(payslip.paidDays) > 0
    ? Number(payslip.paidDays)
    : Math.max(0, payslipCalendarDays(payslip.month) - Number(payslip.lopDays || 0));
}

function payslipHtml(payslip) {
  const logoUrl = new URL(brandLogoImage, window.location.origin).href;
  const allowanceNote = payslip.allowanceNotes ? `<p class="line-note">${escapeHtml(payslip.allowanceNotes)}</p>` : "";
  const deductionNote = payslip.deductionNotes ? `<p class="line-note">${escapeHtml(payslip.deductionNotes)}</p>` : "";
  const notes = payslip.notes ? `<section class="notes"><strong>Payroll Notes</strong><p>${escapeHtml(payslip.notes)}</p></section>` : "";
  const payDate = payslip.payDate || defaultPayslipPayDate(payslip.month);
  return `<!doctype html><html><head><meta charset="utf-8"><title>Payslip ${escapeHtml(payslipMonthLabel(payslip.month))}</title><style>@page{size:A4;margin:0}*{box-sizing:border-box}html,body{min-height:100%}body{font-family:Inter,Arial,sans-serif;background:#eef3f8;color:#17243a;margin:0;padding:24px;display:flex;justify-content:center}.payslip{width:210mm;min-height:297mm;background:#fff;border:1px solid #d9e3ee;border-radius:12px;padding:15mm;box-shadow:0 16px 38px rgba(22,39,64,.1)}.top{display:flex;justify-content:space-between;gap:28px;align-items:center;margin:-15mm -15mm 0;padding:10mm 15mm;background:#0b0b0c;border-bottom:3px solid #d4a62a;border-radius:12px 12px 0 0}.top .label{color:#f5c84c;font-weight:800;font-size:16px}.top .brand p,.top .muted{color:#d6cebe}.top .period strong{color:#f5c84c}.brand{display:flex;gap:16px;align-items:center}.brand img{width:120px;height:auto;object-fit:contain}.brand p,.muted{color:#687789;font-size:13px}.period{text-align:right}.period strong{display:block;font-size:18px;color:#132d52}.period p{margin:6px 0 0}.summary{display:grid;grid-template-columns:minmax(0,1.55fr) minmax(190px,.85fr);gap:20px;margin:24px 0}.summary-title{margin:0 0 9px;color:#687789;font-size:11px;font-weight:800;letter-spacing:.08em;text-transform:uppercase}.summary-table{width:100%;border-collapse:collapse;font-size:13px}.summary-table td{padding:4px 0;vertical-align:top}.summary-table td:first-child{width:36%;color:#687789}.summary-table td:nth-child(2){width:16px;color:#687789}.net-summary{background:#edfbf2;border:1px solid #ccefd8;border-left:4px solid #169456;border-radius:8px;padding:16px 18px}.net-summary strong{display:block;color:#12643f;font-size:25px;line-height:1.1}.net-summary span{display:block;color:#526c60;font-size:11px;margin-top:4px}.net-summary hr{border:0;border-top:1px solid #cce6d5;margin:14px 0 10px}.days{display:grid;grid-template-columns:1fr auto;gap:7px;font-size:12px}.days span{margin:0;color:#526c60}.days b{color:#17243a}.amounts{width:100%;border-collapse:collapse;margin-top:4px}.amounts td{padding:15px 14px;border-bottom:1px solid #e2e9f1}.amounts td:last-child{text-align:right;font-weight:700}.total td{background:#eaf7ef;color:#12643f;border-top:2px solid #169456;border-bottom:0;font-size:18px;font-weight:800}.line-note{margin:4px 14px 13px;color:#687789;font-size:12px}.notes{margin-top:26px;padding:16px 18px;border-left:4px solid #b8892b;background:#fbf7ec;color:#45566d}.notes p{margin:7px 0 0;line-height:1.5}.footer{margin-top:34px;padding-top:16px;border-top:1px solid #e2e9f1;color:#78869a;font-size:11px;text-align:center}@media print{body{background:#fff;padding:0;display:block;-webkit-print-color-adjust:exact;print-color-adjust:exact}.payslip{border:0;box-shadow:none;border-radius:0;padding:15mm}.top{border-radius:0}.summary{gap:14px;margin:18px 0}}</style></head><body><main class="payslip"><header class="top"><div class="brand"><img src="${logoUrl}" alt="${escapeHtml(COMPANY_DISPLAY_NAME)}"><div><p class="label">${escapeHtml(COMPANY_DISPLAY_NAME)}</p><p>Salary Payroll</p></div></div><div class="period"><strong>${escapeHtml(payslipMonthLabel(payslip.month))}</strong><p class="muted">Issued ${escapeHtml(billDate(payslip.updatedAt || today()))}</p></div></header><section class="summary"><div><p class="summary-title">Employee Summary</p><table class="summary-table"><tbody><tr><td>Employee Name</td><td>:</td><td>${escapeHtml(payslip.employeeName)}</td></tr><tr><td>Designation</td><td>:</td><td>${escapeHtml(payslip.employeeRole || "Employee")}</td></tr><tr><td>Employee ID</td><td>:</td><td>${escapeHtml(payslip.employeeId)}</td></tr><tr><td>Date of Joining</td><td>:</td><td>${escapeHtml(billDate(payslip.joinedAt) || "--")}</td></tr><tr><td>Pay Period</td><td>:</td><td>${escapeHtml(payslipMonthLabel(payslip.month))}</td></tr><tr><td>Pay Date</td><td>:</td><td>${escapeHtml(billDate(payDate) || "--")}</td></tr></tbody></table></div><aside class="net-summary"><strong>${moneyInr(payslipNetAmount(payslip))}</strong><span>Employee Net Pay</span><hr><div class="days"><span>Paid Days</span><b>${payslipPaidDays(payslip)}</b><span>Leaves Taken</span><b>${Number(payslip.leaveDays || 0)}</b><span>LOP Days</span><b>${Number(payslip.lopDays || 0)}</b></div></aside></section><table class="amounts"><tbody><tr><td>Basic Salary</td><td>${moneyInr(payslip.basic)}</td></tr><tr><td>Allowances</td><td>${moneyInr(payslip.allowances)}</td></tr></tbody></table>${allowanceNote}<table class="amounts"><tbody><tr><td>Deductions</td><td>− ${moneyInr(payslip.deductions)}</td></tr></tbody></table>${deductionNote}${payslipLopDeduction(payslip) ? `<table class="amounts"><tbody><tr><td>Loss of Pay (${Number(payslip.lopDays || 0)} day${Number(payslip.lopDays || 0) === 1 ? "" : "s"})</td><td>− ${moneyInr(payslipLopDeduction(payslip))}</td></tr></tbody></table>` : ""}<table class="amounts"><tbody><tr class="total"><td>Total Salary (After Deductions)</td><td>${moneyInr(payslipNetAmount(payslip))}</td></tr></tbody></table>${notes}<footer class="footer">This is a system-generated payslip from ${escapeHtml(COMPANY_DISPLAY_NAME)}.</footer></main></body></html>`;
}

function openPayslipPreview(payslip) {
  const printWindow = window.open("", "_blank");
  if (!printWindow) { toast("Allow pop-ups to print or save this payslip.", "error"); return; }
  printWindow.document.write(payslipHtml(payslip));
  printWindow.document.close();
  printWindow.focus();
}

async function downloadPayslip(payslip) {
  const pdf = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const pageWidth = pdf.internal.pageSize.getWidth();
  const margin = 16;
  const contentWidth = pageWidth - (margin * 2);
  const right = pageWidth - margin;
  const drawLine = (y) => {
    pdf.setDrawColor(219, 228, 239);
    pdf.line(margin, y, right, y);
  };
  const drawRow = (label, value, y, { accent = false } = {}) => {
    if (accent) {
      pdf.setFillColor(234, 247, 239);
      pdf.rect(margin, y - 7, contentWidth, 12, "F");
      pdf.setTextColor(18, 100, 63);
    } else {
      pdf.setTextColor(27, 42, 64);
    }
    pdf.setFont("helvetica", accent ? "bold" : "normal");
    pdf.setFontSize(accent ? 14 : 11);
    pdf.text(label, margin + 5, y);
    pdf.setFont("helvetica", "bold");
    pdf.text(value, right - 5, y, { align: "right" });
    if (!accent) drawLine(y + 5);
    pdf.setTextColor(27, 42, 64);
  };

  pdf.setFillColor(255, 255, 255);
  pdf.rect(0, 0, pageWidth, pdf.internal.pageSize.getHeight(), "F");
  // Black brand band: the Prontotech logo is gold on black.
  pdf.setFillColor(11, 11, 12);
  pdf.rect(0, 0, pageWidth, 33, "F");
  try {
    const response = await fetch(brandLogoImage);
    if (response.ok) {
      const logoData = await fileToDataUrl(await response.blob());
      pdf.addImage(logoData, "PNG", margin, 5, 35, 23);
    }
  } catch {
    // The PDF remains valid even if the optional logo asset cannot be loaded.
  }

  pdf.setTextColor(245, 200, 76);
  pdf.setFont("helvetica", "bold");
  pdf.setFontSize(15);
  pdf.text(COMPANY_DISPLAY_NAME, margin + 40, 16);
  pdf.setFont("helvetica", "normal");
  pdf.setFontSize(10);
  pdf.setTextColor(214, 206, 190);
  pdf.text("Salary Payroll", margin + 40, 23);
  pdf.setFont("helvetica", "bold");
  pdf.setFontSize(14);
  pdf.setTextColor(245, 200, 76);
  pdf.text(payslipMonthLabel(payslip.month), right, 16, { align: "right" });
  pdf.setFont("helvetica", "normal");
  pdf.setFontSize(9);
  pdf.setTextColor(214, 206, 190);
  pdf.text(`Issued ${billDate(payslip.updatedAt || today())}`, right, 23, { align: "right" });
  pdf.setDrawColor(212, 166, 42);
  pdf.setLineWidth(0.9);
  pdf.line(0, 33, pageWidth, 33);

  const summaryY = 43;
  const netWidth = 57;
  const netX = right - netWidth;
  const summaryWidth = contentWidth - netWidth - 8;
  pdf.setFont("helvetica", "bold");
  pdf.setFontSize(8);
  pdf.setTextColor(104, 119, 137);
  pdf.text("EMPLOYEE SUMMARY", margin, summaryY + 4);
  const drawSummaryRow = (label, value, index) => {
    const y = summaryY + 11 + (index * 6);
    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(8.5);
    pdf.setTextColor(92, 106, 124);
    pdf.text(label, margin, y);
    pdf.text(":", margin + 31, y);
    pdf.setTextColor(28, 40, 60);
    pdf.text(String(value || "--"), margin + 36, y);
  };
  const payDate = payslip.payDate || defaultPayslipPayDate(payslip.month);
  drawSummaryRow("Employee Name", payslip.employeeName, 0);
  drawSummaryRow("Designation", payslip.employeeRole || "Employee", 1);
  drawSummaryRow("Employee ID", payslip.employeeId, 2);
  drawSummaryRow("Date of Joining", billDate(payslip.joinedAt) || "--", 3);
  drawSummaryRow("Pay Period", payslipMonthLabel(payslip.month), 4);
  drawSummaryRow("Pay Date", billDate(payDate) || "--", 5);
  pdf.setDrawColor(218, 228, 238);
  pdf.line(margin, summaryY + 56, margin + summaryWidth, summaryY + 56);
  pdf.setFillColor(237, 251, 242);
  pdf.setDrawColor(204, 239, 216);
  pdf.roundedRect(netX, summaryY, netWidth, 56, 2, 2, "FD");
  pdf.setDrawColor(22, 148, 86);
  pdf.setLineWidth(1.2);
  pdf.line(netX, summaryY + 2, netX, summaryY + 54);
  pdf.setFont("helvetica", "bold");
  pdf.setFontSize(14);
  pdf.setTextColor(18, 100, 63);
  pdf.text(moneyInr(payslipNetAmount(payslip)), netX + 5, summaryY + 12);
  pdf.setFont("helvetica", "normal");
  pdf.setFontSize(7.5);
  pdf.setTextColor(82, 108, 96);
  pdf.text("Employee Net Pay", netX + 5, summaryY + 18);
  pdf.setDrawColor(204, 230, 213);
  pdf.setLineWidth(0.2);
  pdf.line(netX + 5, summaryY + 25, right - 5, summaryY + 25);
  pdf.setTextColor(82, 108, 96);
  pdf.text("Paid Days", netX + 5, summaryY + 33);
  pdf.text("Leaves Taken", netX + 5, summaryY + 40);
  pdf.text("LOP Days", netX + 5, summaryY + 47);
  pdf.setFont("helvetica", "bold");
  pdf.setTextColor(23, 36, 58);
  pdf.text(String(payslipPaidDays(payslip)), right - 5, summaryY + 33, { align: "right" });
  pdf.text(String(Number(payslip.leaveDays || 0)), right - 5, summaryY + 40, { align: "right" });
  pdf.text(String(Number(payslip.lopDays || 0)), right - 5, summaryY + 47, { align: "right" });

  let y = 112;
  drawRow("Basic Salary", moneyInr(payslip.basic), y); y += 12;
  drawRow("Allowances", moneyInr(payslip.allowances), y); y += 8;
  if (payslip.allowanceNotes) {
    pdf.setFont("helvetica", "italic");
    pdf.setFontSize(8.5);
    pdf.setTextColor(104, 119, 137);
    pdf.text(pdf.splitTextToSize(payslip.allowanceNotes, contentWidth - 12), margin + 6, y);
    y += 10;
  }
  drawRow("Deductions", `- ${moneyInr(payslip.deductions)}`, y); y += 8;
  if (payslip.deductionNotes) {
    pdf.setFont("helvetica", "italic");
    pdf.setFontSize(8.5);
    pdf.setTextColor(104, 119, 137);
    pdf.text(pdf.splitTextToSize(payslip.deductionNotes, contentWidth - 12), margin + 6, y);
    y += 10;
  }
  if (payslipLopDeduction(payslip)) {
    drawRow(`Loss of Pay (${Number(payslip.lopDays || 0)} days)`, `- ${moneyInr(payslipLopDeduction(payslip))}`, y); y += 12;
  }
  drawRow("Total Salary (After Deductions)", moneyInr(payslipNetAmount(payslip)), y, { accent: true });
  y += 18;
  if (payslip.notes) {
    const noteLines = pdf.splitTextToSize(payslip.notes, contentWidth - 14);
    const noteHeight = Math.max(20, 11 + (noteLines.length * 5));
    pdf.setFillColor(184, 137, 43);
    pdf.rect(margin, y, 1.5, noteHeight, "F");
    pdf.setFillColor(251, 247, 236);
    pdf.rect(margin + 1.5, y, contentWidth - 1.5, noteHeight, "F");
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(9);
    pdf.setTextColor(27, 42, 64);
    pdf.text("Payroll Notes", margin + 6, y + 7);
    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(8.5);
    pdf.setTextColor(72, 89, 109);
    pdf.text(noteLines, margin + 6, y + 13);
  }
  pdf.setFont("helvetica", "normal");
  pdf.setFontSize(8);
  pdf.setTextColor(120, 134, 154);
  pdf.text(`This is a system-generated payslip from ${COMPANY_DISPLAY_NAME}.`, pageWidth / 2, 280, { align: "center" });
  pdf.save(`payslip-${payslip.employeeName}-${payslip.month}.pdf`.replace(/[^a-z0-9._-]+/gi, "-"));
}

function EmployeePayslipsPage({ store, employee }) {
  const slips = (store.payslips || []).filter((item) => item.employeeId === employee.id).sort((a, b) => String(b.month).localeCompare(String(a.month)));
  return <DashboardGrid><Panel title="My Payslips" className="full-row-panel"><p className="change-note">Your payslips are issued by Admin or the Accountant. They are view-only.</p><PayslipTable payslips={slips} /></Panel></DashboardGrid>;
}

function PayslipManagerPage({ store, commit, createdBy, canVerify = false }) {
  const employees = (store.employees || []).filter((employee) => employee.accessRole === "employee");
  const initialMonth = today().slice(0, 7);
  const blankForm = () => ({ employeeId: employees[0]?.id || "", month: initialMonth, payDate: defaultPayslipPayDate(initialMonth), paidDays: payslipCalendarDays(initialMonth), leaveDays: 0, lopDays: 0, basic: employees[0]?.salary || "", allowances: "", allowanceNotes: "", deductions: "", deductionNotes: "", notes: "" });
  const [form, setForm] = useState(blankForm);
  const [editingId, setEditingId] = useState(null);
  const slips = [...(store.payslips || [])].sort((a, b) => String(b.month).localeCompare(String(a.month)) || String(a.employeeName).localeCompare(String(b.employeeName)));
  const selectedEmployee = employees.find((employee) => employee.id === form.employeeId);
  const update = (field, value) => setForm((current) => field === "month"
    ? { ...current, month: value, payDate: defaultPayslipPayDate(value), paidDays: payslipCalendarDays(value), leaveDays: 0, lopDays: 0 }
    : ({ ...current, [field]: value }));
  const chooseEmployee = (employeeId) => {
    const employee = employees.find((item) => item.id === employeeId);
    setForm((current) => ({ ...current, employeeId, basic: employee?.salary || current.basic }));
  };
  const save = async (event) => {
    event.preventDefault();
    if (!selectedEmployee || !form.month) { toast("Select an employee and salary month.", "error"); return; }
    const duplicate = slips.find((item) => item.employeeId === selectedEmployee.id && item.month === form.month && item.id !== editingId);
    if (duplicate) { toast("A payslip already exists for this employee and month. Edit it instead.", "error"); return; }
    const calendarDays = payslipCalendarDays(form.month);
    if (Number(form.paidDays || 0) + Number(form.lopDays || 0) > calendarDays) { toast(`Paid days plus LOP days cannot exceed ${calendarDays} days in this month.`, "error"); return; }
    const lopDeduction = calculateLopDeduction(form.basic, form.lopDays, form.month);
    if (Number(form.basic || 0) + Number(form.allowances || 0) - Number(form.deductions || 0) - lopDeduction < 0) { toast("Deductions cannot be more than the salary.", "error"); return; }
    const payslip = { id: editingId || uid("PAY"), employeeId: selectedEmployee.id, employeeName: selectedEmployee.name, employeeRole: selectedEmployee.role, department: selectedEmployee.department, joinedAt: selectedEmployee.joinedAt || "", month: form.month, payDate: form.payDate, paidDays: Number(form.paidDays || 0), leaveDays: Number(form.leaveDays || 0), lopDays: Number(form.lopDays || 0), lopDeduction, basic: Number(form.basic || 0), allowances: Number(form.allowances || 0), allowanceNotes: String(form.allowanceNotes || "").trim(), deductions: Number(form.deductions || 0), deductionNotes: String(form.deductionNotes || "").trim(), notes: String(form.notes || "").trim(), createdBy, updatedAt: new Date().toISOString() };
    try {
      const savedPayslip = await apiJson(editingId ? `/api/payslips/${encodeURIComponent(editingId)}` : "/api/payslips", { method: editingId ? "PUT" : "POST", body: JSON.stringify(payslip) });
      commit((current) => ({ ...current, payslips: [savedPayslip, ...(current.payslips || []).filter((item) => item.id !== savedPayslip.id)] }));
    } catch (error) { toast(error.message || "Could not save payslip to the shared database.", "error"); return; }
    setEditingId(null);
    setForm(blankForm());
    toast("Payslip saved.");
  };
  const edit = (payslip) => { setEditingId(payslip.id); setForm({ employeeId: payslip.employeeId, month: payslip.month, payDate: payslip.payDate || defaultPayslipPayDate(payslip.month), paidDays: payslipPaidDays(payslip), leaveDays: Number(payslip.leaveDays || 0), lopDays: Number(payslip.lopDays || 0), basic: payslip.basic, allowances: payslip.allowances, allowanceNotes: payslip.allowanceNotes || "", deductions: payslip.deductions, deductionNotes: payslip.deductionNotes || "", notes: payslip.notes || "" }); window.scrollTo({ top: 0, behavior: "smooth" }); };
  const remove = async (id) => { if (!window.confirm("Delete this payslip?")) return; try { await apiJson(`/api/payslips/${encodeURIComponent(id)}`, { method: "DELETE" }); commit((current) => ({ ...current, payslips: (current.payslips || []).filter((item) => item.id !== id) })); toast("Payslip deleted."); } catch (error) { toast(error.message || "Could not delete the payslip.", "error"); } };
  const verify = async (id) => { if (!window.confirm("Mark this payslip as verified?")) return; try { const savedPayslip = await apiJson(`/api/payslips/${encodeURIComponent(id)}/verify`, { method: "PATCH" }); commit((current) => ({ ...current, payslips: [savedPayslip, ...(current.payslips || []).filter((item) => item.id !== savedPayslip.id)] })); toast("Payslip verified."); } catch (error) { toast(error.message || "Could not verify the payslip.", "error"); } };
  return <DashboardGrid><Panel title={editingId ? "Update Payslip" : "Generate Monthly Payslip"} className="full-row-panel"><form className="form-grid payslip-form" onSubmit={save}><label>Employee<select value={form.employeeId} onChange={(event) => chooseEmployee(event.target.value)}><option value="">Select employee</option>{employees.map((employee) => <option key={employee.id} value={employee.id}>{employee.name}</option>)}</select></label><label>Salary Month<input type="month" value={form.month} onChange={(event) => update("month", event.target.value)} /></label><label>Pay Date<input type="date" value={form.payDate} onChange={(event) => update("payDate", event.target.value)} /></label><label>Paid Days<input type="number" min="0" step="0.5" value={form.paidDays} onChange={(event) => update("paidDays", event.target.value)} /></label><label>Leaves Taken<input type="number" min="0" step="0.5" value={form.leaveDays} onChange={(event) => update("leaveDays", event.target.value)} /></label><label>LOP Days<input type="number" min="0" step="0.5" value={form.lopDays} onChange={(event) => update("lopDays", event.target.value)} /></label><label>Basic Salary<input type="number" min="0" value={form.basic} onChange={(event) => update("basic", event.target.value)} /></label><label>Allowances<input type="number" min="0" value={form.allowances} onChange={(event) => update("allowances", event.target.value)} /></label><label>Allowance Reason / Details<input value={form.allowanceNotes} onChange={(event) => update("allowanceNotes", event.target.value)} placeholder="e.g. Travel allowance" /></label><label>Deductions<input type="number" min="0" value={form.deductions} onChange={(event) => update("deductions", event.target.value)} /></label><label>Deduction Reason / Details<input value={form.deductionNotes} onChange={(event) => update("deductionNotes", event.target.value)} placeholder="e.g. Professional tax" /></label><Metric label={Number(form.lopDays || 0) ? `Net Pay (after ${moneyInr(calculateLopDeduction(form.basic, form.lopDays, form.month))} LOP)` : "Net Pay"} value={moneyInr(Number(form.basic || 0) + Number(form.allowances || 0) - Number(form.deductions || 0) - calculateLopDeduction(form.basic, form.lopDays, form.month))} /><label className="wide-input">Notes<textarea value={form.notes} onChange={(event) => update("notes", event.target.value)} placeholder="Optional payroll note" /></label><button type="submit" className="primary-button">{editingId ? "Update Payslip" : "Save Payslip"}</button>{editingId ? <button type="button" className="secondary-button" onClick={() => { setEditingId(null); setForm(blankForm()); }}>Cancel</button> : null}</form></Panel><Panel title="Issued Payslips" className="full-row-panel"><PayslipTable payslips={slips} canManage canVerify={canVerify} onEdit={edit} onDelete={remove} onVerify={verify} /></Panel></DashboardGrid>;
}

function PayslipTable({ payslips, canManage = false, canVerify = false, onEdit, onDelete, onVerify }) {
  const [preview, setPreview] = useState(null);
  if (!payslips.length) return <EmptyState>No payslips have been issued yet.</EmptyState>;
  return <><div className="payslip-records-scroll"><div className="data-table payslip-records"><div className="data-head"><span>Employee</span><span>Month</span><span>Net Pay</span><span>Issued By</span><span>Verification</span><span>Actions</span></div>{payslips.map((payslip) => <div className="data-row" key={payslip.id}><span>{payslip.employeeName}</span><span>{payslipMonthLabel(payslip.month)}</span><span>{moneyInr(payslipNetAmount(payslip))}</span><span>{payslip.createdBy || "--"}</span><span><span className={`verification-badge ${payslip.verified ? "verified" : "pending"}`}>{payslip.verified ? "Verified" : "Pending"}</span></span><span className="payslip-actions"><button type="button" className="secondary-button" onClick={() => setPreview(payslip)}>Preview</button><button type="button" className="secondary-button" onClick={() => downloadPayslip(payslip)}>Download</button>{canVerify && !payslip.verified ? <button type="button" className="table-action verify-action" onClick={() => onVerify(payslip.id)}>✓ Verify</button> : null}{canManage ? <><button type="button" className="table-action" onClick={() => onEdit(payslip)}>Edit</button><button type="button" className="table-action danger-text" onClick={() => onDelete(payslip.id)}>Delete</button></> : null}</span></div>)}</div></div>{preview ? <div className="receipt-modal-backdrop" role="presentation" onClick={() => setPreview(null)}><section className="receipt-modal payslip-preview-modal" role="dialog" aria-modal="true" aria-label="Payslip preview" onClick={(event) => event.stopPropagation()}><header><div><h2>Payslip Preview</h2><p>{preview.employeeName} · {payslipMonthLabel(preview.month)}</p></div><button className="icon-action" type="button" aria-label="Close preview" onClick={() => setPreview(null)}>×</button></header><div className="receipt-preview-frame payslip-preview-frame"><iframe title={`Payslip for ${preview.employeeName}`} srcDoc={payslipHtml(preview)} /></div><div className="modal-form-actions"><button type="button" className="secondary-button" onClick={() => downloadPayslip(preview)}>Download</button><button type="button" className="primary-button" onClick={() => setPreview(null)}>Close</button></div></section></div> : null}</>;
}

const defaultBillItems = [
  {
    id: "ITEM-1",
    description: "Development Services & Salaries",
    details: "Design, development, integration and delivery across the platform.",
    amountUsd: "",
    amountInr: ""
  }
];

function blankBill(store) {
  return {
    id: uid("BILL"),
    invoiceNo: nextInvoiceNumber(store.bills || []),
    invoiceDate: today(),
    billingPeriod: "",
    dueDate: "On receipt",
    exchangeRate: 94.9,
    clientName: "",
    clientAddress: "",
    supplyType: "Export of Services",
    placeOfSupply: "Outside India",
    currency: "USD",
    serviceMonth: "",
    companyName: COMPANY_LEGAL_NAME,
    companyAddress: "Thapasya Building, Thapasya Rd, Infopark Campus, Infopark, Kochi, Kakkanad, Kerala 682042, India",
    companySummary: "Software development, AI infrastructure & cloud engineering services.",
    bankDetails: "Bank transfer details can be shared with the client separately.",
    paymentTerms: "Payable on receipt via bank transfer. Please reference invoice no. with your remittance.",
    notes: "Supply meant for export under LUT without payment of IGST. INR equivalents are indicative at the stated exchange rate.",
    status: "Draft",
    items: defaultBillItems
  };
}

function normalizeBillForSave(bill, createdBy) {
  const totals = calculateBillTotals(bill);
  return {
    ...bill,
    invoiceNo: String(bill.invoiceNo || "").trim(),
    clientName: String(bill.clientName || "").trim(),
    clientAddress: String(bill.clientAddress || "").trim(),
    billingPeriod: String(bill.billingPeriod || "").trim(),
    serviceMonth: String(bill.serviceMonth || "").trim(),
    companyName: String(bill.companyName || COMPANY_LEGAL_NAME).trim(),
    companyAddress: String(bill.companyAddress || "").trim(),
    companySummary: String(bill.companySummary || "").trim(),
    bankDetails: String(bill.bankDetails || "").trim(),
    paymentTerms: String(bill.paymentTerms || "").trim(),
    notes: String(bill.notes || "").trim(),
    currency: billPrimaryCurrency(bill),
    exchangeRate: Number(bill.exchangeRate || 0),
    items: (bill.items || []).map((item) => ({
      ...item,
      description: String(item.description || "").trim(),
      details: String(item.details || "").trim(),
      amountUsd: Number(item.amountUsd || 0),
      amountInr: Number(item.amountInr || 0)
    })),
    ...totals,
    createdBy,
    updatedAt: new Date().toISOString()
  };
}

function invoiceHtml(bill) {
  const totals = calculateBillTotals(bill);
  const exchangeRate = Number(bill.exchangeRate || 0);
  const primaryCurrency = billPrimaryCurrency(bill);
  const itemRows = (bill.items || []).map((item, index) => {
    const usd = Number(item.amountUsd || 0);
    const inr = Number(item.amountInr || 0) || usd * exchangeRate;
    return `
    <tr>
      <td>
        <strong>${escapeHtml(item.description)}</strong>
        <p>${escapeHtml(item.details)}</p>
      </td>
      <td class="amount"><strong>${billPrimaryMoney(bill, usd, inr)}</strong><span>${billSecondaryMoney(bill, usd, inr)}</span></td>
    </tr>
  `;
  }).join("");
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(bill.invoiceNo || "Invoice")}</title>
  <style>
    @page{size:A4;margin:0}
    body{font-family:Arial,sans-serif;margin:0;color:#202431;background:#eef2f6}
    .invoice{width:210mm;min-height:297mm;margin:24px auto;background:#fff;padding:13mm 12mm 7mm;box-sizing:border-box;border:1px solid #d7e0eb;font-size:101.5%}
    header{display:grid;grid-template-columns:minmax(0,1fr) 42mm;gap:22mm;align-items:start}
    h1{margin:0;color:#202431;font-size:30px;line-height:1;font-weight:800;letter-spacing:0;text-align:left}
    h2{font-size:8px;text-transform:uppercase;letter-spacing:.32em;color:#a8791a;margin:0 0 4px}
    p{margin:2px 0;line-height:1.45}
    .brand{display:grid;gap:9mm;color:#687184;font-size:9px}
    .brand img{width:42mm;height:auto;border-radius:6px;background:#000}
    .company strong{display:block;color:#202431;font-size:9px;margin-bottom:3px}
    .invoice-title{display:grid;gap:4px;justify-items:start}
    .invoice-title p{color:#687184;font-size:9px}
    .invoice-title .gstin{color:#202431;font-weight:700}
    .meta{width:100%;margin-top:5px;font-size:7px}
    .meta div,.totals div{display:grid;grid-template-columns:1fr 1fr;gap:8px;padding:2px 0}
    .meta span{color:#687184;text-align:left}
    .meta strong{text-align:left}
    .totals span{color:#687184;text-align:right}
    .totals strong{text-align:right}
    .divider{height:2px;margin:9mm 0 5mm;border-radius:999px;background:linear-gradient(90deg,#a8791a,#0b0b0c)}
    .section-grid{display:grid;grid-template-columns:1fr 1fr;gap:5mm;margin:0 0 5mm}
    .box{border:1px solid #eadfc4;border-radius:8px;padding:5mm;min-height:24mm}
    .box strong{font-size:9px;color:#202431}
    .box p{color:#4f5a6d;font-size:8px}
    .amount-due{background:linear-gradient(90deg,#fbf3dc,#f6f1e6);border:1px solid #eadfc4;border-radius:8px;padding:5mm;margin:0 0 5mm;display:grid;grid-template-columns:1fr auto;gap:12px;align-items:center}
    .amount-copy strong{display:block;color:#a8791a;font-size:8px;letter-spacing:.32em;margin-bottom:2px;text-transform:uppercase}
    .amount-copy span{color:#4f5a6d;font-size:8px}
    .amount-total{text-align:right}
    .amount-total strong{display:inline-block;color:#202431;font-size:22px;line-height:1}
    .amount-total em{color:#0b0b0c;font-style:normal;font-weight:800;font-size:9px;margin-left:5px}
    .amount-total span{display:block;color:#687184;font-size:8px;margin-top:4px}
    table{width:100%;border-collapse:collapse;margin-top:2mm;font-size:7px}
    th{color:#687184;font-size:6px;letter-spacing:.22em;text-align:left;text-transform:uppercase;padding:3mm 0;border-bottom:1px solid #e3e9f1}
    td{padding:4mm 0;border-bottom:1px solid #e3e9f1;vertical-align:top}
    td p{color:#59667a;margin-top:2px}
    .amount{text-align:right;white-space:nowrap;width:34mm}
    .amount span{display:block;color:#687184;font-size:6px;margin-top:1px}
    .totals{margin-left:auto;width:45mm;margin-top:5mm;font-size:7px;border-bottom:2px solid #a8791a}
    .grand{font-size:13px;font-weight:700;color:#a8791a}
    footer{display:grid;grid-template-columns:1fr 1fr;gap:18mm;margin-top:8mm;padding-top:5mm}
    footer p{font-size:6px;color:#4f5a6d}
    .signature{margin-top:5mm;text-align:center;color:#59667a;font-size:6px}
    @media print{body{background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}.invoice{margin:0;border:0}.no-print{display:none}}
  </style>
</head>
<body>
  <main class="invoice">
    <header>
      <div class="brand">
        <img src="${brandLogoImage}" alt="${escapeHtml(COMPANY_DISPLAY_NAME)}">
        <p>${escapeHtml(bill.companySummary || "Software development, AI infrastructure & cloud engineering services.")}</p>
        <div class="company">
          <strong>${escapeHtml(bill.companyName || COMPANY_LEGAL_NAME)}</strong>
          <p>${escapeHtml(bill.companyAddress || "").replace(/\n/g, "<br>")}</p>
        </div>
      </div>
      <div class="invoice-title">
        <h1>INVOICE</h1>
        <p>Tax Invoice / Bill of Services</p>
        <p class="gstin">GSTIN- 32AAGCI0782C1Z0</p>
        <div class="meta">
          <div><span>Invoice No.</span><strong>${escapeHtml(bill.invoiceNo)}</strong></div>
          <div><span>Invoice Date</span><strong>${escapeHtml(billDate(bill.invoiceDate))}</strong></div>
          <div><span>Billing Period</span><strong>${escapeHtml(bill.billingPeriod)}</strong></div>
          <div><span>Due Date</span><strong>${escapeHtml(bill.dueDate)}</strong></div>
          <div><span>Exchange Rate</span><strong>1 USD = ${invoiceMoneyInr(bill.exchangeRate)}</strong></div>
        </div>
      </div>
    </header>
    <div class="divider"></div>
    <section class="section-grid">
      <div class="box">
        <h2>Bill To</h2>
        <p><strong>${escapeHtml(bill.clientName)}</strong></p>
        <p>${escapeHtml(bill.clientAddress).replace(/\n/g, "<br>")}</p>
      </div>
      <div class="box">
        <h2>Supply Type</h2>
        <p><strong>${escapeHtml(bill.supplyType)}</strong></p>
        <p>Place of supply: ${escapeHtml(bill.placeOfSupply)}</p>
        <p>Primary currency: ${escapeHtml(primaryCurrency)} (${invoiceMoneyInr(bill.exchangeRate)}/USD shown).</p>
      </div>
    </section>
    <section class="amount-due">
      <div class="amount-copy">
        <strong>Amount Due</strong>
        <span>For services delivered in ${escapeHtml(bill.serviceMonth || bill.billingPeriod)}</span>
      </div>
      <div class="amount-total">
        <strong>${billPrimaryMoney(bill, totals.totalUsd, totals.totalInr)}</strong><em>${escapeHtml(primaryCurrency)}</em>
        <span>${billSecondaryMoney(bill, totals.totalUsd, totals.totalInr)}</span>
      </div>
    </section>
    <table>
      <thead><tr><th>Description</th><th class="amount">Amount</th></tr></thead>
      <tbody>${itemRows}</tbody>
    </table>
    <section class="totals">
      <div><span>Subtotal</span><strong>${billPrimaryMoney(bill, totals.subtotalUsd, totals.subtotalInr)}</strong></div>
      <div><span>IGST (export under LUT)</span><strong>${billPrimaryMoney(bill, totals.igstUsd, totals.igstUsd * exchangeRate)}</strong></div>
      <div class="grand"><span>Total Due (${escapeHtml(primaryCurrency)})</span><strong>${billPrimaryMoney(bill, totals.totalUsd, totals.totalInr)}</strong></div>
      <div><span>${primaryCurrency === "USD" ? "INR Equivalent" : "USD Equivalent"}</span><strong>${billSecondaryMoney(bill, totals.totalUsd, totals.totalInr)}</strong></div>
    </section>
    <footer>
      <div><h2>Payment Terms</h2><p>${escapeHtml(bill.paymentTerms)}</p></div>
      <div><h2>Bank / Notes</h2><p>${escapeHtml(bill.bankDetails)}</p><p>${escapeHtml(bill.notes)}</p></div>
    </footer>
    <div class="signature">For ${escapeHtml(bill.companyName || COMPANY_LEGAL_NAME)}</div>
  </main>
</body>
</html>`;
}

function openBillForPrint(bill) {
  const existingFrame = document.getElementById("bill-print-frame");
  if (existingFrame) existingFrame.remove();
  const frame = document.createElement("iframe");
  frame.id = "bill-print-frame";
  frame.title = "Bill print frame";
  frame.style.position = "fixed";
  frame.style.left = "-10000px";
  frame.style.top = "0";
  frame.style.width = "794px";
  frame.style.height = "1123px";
  frame.style.border = "0";
  frame.style.visibility = "hidden";
  document.body.appendChild(frame);

  const printFrame = () => {
    const printWindow = frame.contentWindow;
    if (!printWindow) {
      toast("Unable to prepare bill for printing.", "error");
      frame.remove();
      return;
    }
    printWindow.focus();
    printWindow.print();
    setTimeout(() => frame.remove(), 1500);
  };

  frame.onload = () => setTimeout(printFrame, 300);
  const printDocument = frame.contentDocument || frame.contentWindow?.document;
  if (!printDocument) {
    toast("Unable to prepare bill for printing.", "error");
    frame.remove();
    return;
  }
  printDocument.open();
  printDocument.write(invoiceHtml(bill));
  printDocument.close();
}

function downloadBillHtml(bill) {
  const blob = new Blob([invoiceHtml(bill)], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = billFilename(bill);
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  toast("Bill downloaded.");
}

function blankCashbookEntry() {
  return { id: uid("CASH"), type: "Out", amount: "", description: "", paymentMode: "Cash", date: today(), attachment: null };
}

function cashbookTotals(entries) {
  return entries.reduce((totals, entry) => {
    const amount = Number(entry.amount || 0);
    if (entry.type === "In") totals.in += amount;
    else totals.out += amount;
    return totals;
  }, { in: 0, out: 0 });
}

function cashbookReportHtml(entries, fromDate, toDate) {
  const totals = cashbookTotals(entries);
  const rows = entries.map((entry) => `<tr><td>${escapeHtml(billDate(entry.date))}</td><td>${escapeHtml(entry.description)}</td><td>${escapeHtml(entry.paymentMode)}</td><td>${entry.type === "In" ? moneyInr(entry.amount) : "—"}</td><td>${entry.type === "Out" ? moneyInr(entry.amount) : "—"}</td></tr>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>Cashbook Report</title><style>body{font-family:Arial,sans-serif;color:#18212f;padding:32px}h1{margin:0 0 6px}p{color:#667387}table{width:100%;border-collapse:collapse;margin-top:24px}th,td{padding:10px;border-bottom:1px solid #d7e0eb;text-align:left}th{background:#eef4ff}.in{color:#138a53}.out{color:#c83d49}@media print{body{padding:0}}</style></head><body><h1>Cashbook Report</h1><p>${escapeHtml(fromDate || "All dates")} — ${escapeHtml(toDate || "Today")}</p><p><strong class="in">Total In: ${moneyInr(totals.in)}</strong> &nbsp;&nbsp; <strong class="out">Total Out: ${moneyInr(totals.out)}</strong> &nbsp;&nbsp; <strong>Net Balance: ${moneyInr(totals.in - totals.out)}</strong></p><table><thead><tr><th>Date</th><th>Description</th><th>Payment mode</th><th>In</th><th>Out</th></tr></thead><tbody>${rows || '<tr><td colspan="5">No transactions in this period.</td></tr>'}</tbody></table></body></html>`;
}

function currentMonthRange() {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), 1);
  const end = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  return { start: dateInputValue(start), end: dateInputValue(end) };
}

function cashbookSummaryRows(entries, sortMode = "recent") {
  const byDate = new Map();
  for (const entry of entries) {
    const key = dateInputValue(entry.date);
    if (!key) continue;
    const current = byDate.get(key) || { id: key, date: key, totalIn: 0, totalOut: 0, balance: 0, entries: 0 };
    const amount = Number(entry.amount || 0);
    if (entry.type === "In") current.totalIn += amount;
    else current.totalOut += amount;
    current.balance = current.totalIn - current.totalOut;
    current.entries += 1;
    byDate.set(key, current);
  }
  return [...byDate.values()].sort((first, second) => (
    sortMode === "oldest" ? first.date.localeCompare(second.date) : second.date.localeCompare(first.date)
  ));
}

function CashbookPage({ store, createdBy, onSaveEntry, onDeleteEntry }) {
  const [entry, setEntry] = useState(blankCashbookEntry);
  const [editingEntryId, setEditingEntryId] = useState(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isUploadingBill, setIsUploadingBill] = useState(false);
  const [filterDate, setFilterDate] = useState("");
  const [visibleMonth, setVisibleMonth] = useState("");
  const [paymentMode, setPaymentMode] = useState("All");
  const [reportOpen, setReportOpen] = useState(false);
  const [pageData, setPageData] = useState(null);
  const [pageError, setPageError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [pageLoading, setPageLoading] = useState(false);
  const [billPreview, setBillPreview] = useState(null);

  useEffect(() => {
    let active = true;
    const search = new URLSearchParams({ limit: "1000" });
    if (visibleMonth) search.set("month", visibleMonth);
    setPageLoading(true);
    apiJson(`/api/cashbook?${search.toString()}`, { silent: true })
      .then((payload) => {
        if (!active || !payload || !Array.isArray(payload.entries)) return;
        setPageData(payload);
        setPageError("");
      })
      .catch(() => active && setPageError("Cashbook entries could not be loaded."))
      .finally(() => active && setPageLoading(false));
    return () => { active = false; };
  }, [visibleMonth, reloadKey]);

  const entries = [...(pageData?.entries || store.cashbook || [])].sort((first, second) => String(second.date || "").localeCompare(String(first.date || "")) || String(second.createdAt || "").localeCompare(String(first.createdAt || "")));
  const filteredEntries = entries.filter((item) => (!filterDate || item.date === filterDate) && (paymentMode === "All" || item.paymentMode === paymentMode));
  const visibleTotals = cashbookTotals(filteredEntries);
  const allTotals = cashbookTotals(entries);
  const todayTotals = cashbookTotals(entries.filter((item) => item.date === today()));

  const backupEntries = async () => {
    if (!entries.length) {
      toast("There are no cashbook entries available to back up.", "error");
      return;
    }
    const backup = {
      exportedAt: new Date().toISOString(),
      application: "Prontotech People Cashbook",
      entryCount: entries.length,
      entries
    };
    const backupBlob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
    const backupUrl = URL.createObjectURL(backupBlob);
    const downloadLink = document.createElement("a");
    downloadLink.href = backupUrl;
    downloadLink.download = `prontotech-cashbook-backup-${today()}.json`;
    document.body.appendChild(downloadLink);
    downloadLink.click();
    downloadLink.remove();
    URL.revokeObjectURL(backupUrl);
    try {
      localStorage.setItem(CASHBOOK_BACKUP_KEY, JSON.stringify(backup));
    } catch {
      // The browser copy is optional (storage may be full); the download and
      // the server backup below still run.
    }
    try {
      const result = await apiJson("/api/cashbook/backup", { method: "POST" });
      toast(`${result.count || entries.length} cashbook entries backed up and downloaded.`);
    } catch (error) {
      // The downloadable file and device copy have already been created, so a
      // temporary server issue cannot leave the user without a usable backup.
      toast("Cashbook backup downloaded. The server backup did not complete; please try again later.", "error");
    }
  };

  const addEntry = async (event) => {
    event.preventDefault();
    if (isUploadingBill) {
      toast("Wait for the bill upload to finish.", "error");
      return;
    }
    if (!Number(entry.amount) || !String(entry.description).trim()) {
      toast("Enter an amount and description.", "error");
      return;
    }
    setIsSaving(true);
    const saved = await onSaveEntry({
      ...entry,
      amount: Number(entry.amount),
      description: entry.description.trim(),
      createdBy
    }, Boolean(editingEntryId));
    setIsSaving(false);
    if (!saved) return;
    setEntry(blankCashbookEntry());
    setEditingEntryId(null);
    setReloadKey((current) => current + 1);
    toast(`${entry.type} transaction ${editingEntryId ? "updated" : "saved"}.`);
  };

  const selectAttachment = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!isSupportedUploadFile(file) || file.size > 2 * 1024 * 1024) {
      toast("Attach a PNG, JPG, JPEG, or PDF file no larger than 2 MB.", "error");
      event.target.value = "";
      return;
    }
    setIsUploadingBill(true);
    try {
      const attachment = await uploadCashbookBill(file);
      setEntry((current) => ({ ...current, attachment }));
      toast("Bill uploaded securely.");
    } catch (error) {
      toast(error.message || "The bill could not be uploaded.", "error");
      event.target.value = "";
    } finally {
      setIsUploadingBill(false);
    }
  };

  const deleteEntry = async (id) => {
    if (!window.confirm("Delete this cashbook transaction?")) return;
    const deleted = await onDeleteEntry(id);
    if (deleted) setReloadKey((current) => current + 1);
    if (deleted && editingEntryId === id) {
      setEntry(blankCashbookEntry());
      setEditingEntryId(null);
    }
  };

  const editEntry = (item) => {
    setEntry({
      ...blankCashbookEntry(),
      ...item,
      amount: String(item.amount ?? ""),
      attachment: item.attachment || null
    });
    setEditingEntryId(item.id);
  };

  const viewBill = async (item) => {
    try {
      if (item.attachment?.url) {
        setBillPreview({ name: item.attachment.name, type: item.attachment.type || "application/octet-stream", dataUrl: item.attachment.url });
        return;
      }
      const payload = await apiFile(`/api/cashbook/${encodeURIComponent(item.id)}/attachment`);
      if (!payload.file.size) throw new Error("No bill is attached to this cashbook entry.");
      setBillPreview((current) => {
        if (current?.objectUrl) URL.revokeObjectURL(current.dataUrl);
        return { name: payload.name, type: payload.file.type || "application/octet-stream", dataUrl: URL.createObjectURL(payload.file), objectUrl: true };
      });
    } catch (error) {
      toast(error.message || "The attached bill could not be opened.", "error");
    }
  };

  const closeBillPreview = () => {
    if (billPreview?.objectUrl) URL.revokeObjectURL(billPreview.dataUrl);
    setBillPreview(null);
  };

  if (reportOpen) return <CashbookReportPage entries={entries} onBack={() => setReportOpen(false)} />;

  return (
    <DashboardGrid>
      <Panel title="Cashbook" className="full-row-panel">
        <div className="cashbook-summary">
          <Metric label="Total Balance" value={moneyInr(allTotals.in - allTotals.out)} />
          <Metric label="Today's Balance" value={moneyInr(todayTotals.in - todayTotals.out)} />
          <button type="button" className="secondary-button" onClick={() => setReportOpen(true)}>View Report</button>
          <button type="button" className="secondary-button" onClick={backupEntries}>Back Up Entries</button>
        </div>
        <div className="cashbook-filters">
          <label>Visible month<select value={visibleMonth} onChange={(event) => setVisibleMonth(event.target.value)}><option value="">All months</option>{(pageData?.months || []).map((month) => <option key={month} value={month}>{cashbookMonthLabel(month)}</option>)}</select></label>
          <label>Date<input type="date" value={filterDate} onChange={(event) => setFilterDate(event.target.value)} /></label>
          <label>Payment Mode<select value={paymentMode} onChange={(event) => setPaymentMode(event.target.value)}><option>All</option><option>Cash</option><option>Online</option></select></label>
          <button type="button" className="secondary-button" onClick={() => { setVisibleMonth(""); setFilterDate(""); setPaymentMode("All"); }}>Clear Filters</button>
        </div>
        <div className="cashbook-totals"><span>Visible entries: {filteredEntries.length}</span><strong className="cash-in">In {moneyInr(visibleTotals.in)}</strong><strong className="cash-out">Out {moneyInr(visibleTotals.out)}</strong></div>
        {pageError ? <p className="empty-note">{pageError}</p> : null}
        <div className="cashbook-layout">
          <div className="cashbook-list" data-refreshing={pageLoading && pageData ? "true" : undefined}>
            {filteredEntries.length ? filteredEntries.map((item) => <article className="cashbook-entry" key={item.id}>
              <div><strong>{item.description}</strong><span>{billDate(item.date)} · {item.paymentMode}{item.attachment?.dataUrl ? " · Bill attached" : ""}</span></div>
              <strong className={item.type === "In" ? "cash-in" : "cash-out"}>{item.type === "In" ? "+" : "−"}{moneyInr(item.amount)}</strong>
              <div className="cashbook-entry-actions"><button className="table-action" type="button" onClick={() => editEntry(item)}>Edit</button>{item.attachment?.name ? <button className="table-action" type="button" onClick={() => viewBill(item)}>View Bill</button> : null}<button className="icon-action danger" type="button" title="Delete transaction" onClick={() => deleteEntry(item.id)}>×</button></div>
            </article>) : <EmptyState loading={!pageData && !pageError}>No cashbook transactions found.</EmptyState>}
          </div>
          <form className="cashbook-entry-form" onSubmit={addEntry}>
            <h3>{editingEntryId ? "Edit transaction" : "Add transaction"}</h3>
            <div className="transaction-type-picker"><button className={entry.type === "Out" ? "selected out" : "out"} type="button" onClick={() => setEntry((current) => ({ ...current, type: "Out" }))}>OUT</button><button className={entry.type === "In" ? "selected in" : "in"} type="button" onClick={() => setEntry((current) => ({ ...current, type: "In" }))}>IN</button></div>
            <label>Amount<input type="number" min="0" step="0.01" placeholder="₹ Enter amount" value={entry.amount} onChange={(event) => setEntry((current) => ({ ...current, amount: event.target.value }))} /></label>
            <label>Description<textarea placeholder="Enter details (item name, bill no., quantity, etc.)" value={entry.description} onChange={(event) => setEntry((current) => ({ ...current, description: event.target.value }))} /></label>
            <fieldset><legend>Payment mode</legend><label><input type="radio" checked={entry.paymentMode === "Cash"} onChange={() => setEntry((current) => ({ ...current, paymentMode: "Cash" }))} /> Cash</label><label><input type="radio" checked={entry.paymentMode === "Online"} onChange={() => setEntry((current) => ({ ...current, paymentMode: "Online" }))} /> Online</label></fieldset>
            <label>Date<input type="date" value={entry.date} onChange={(event) => setEntry((current) => ({ ...current, date: event.target.value }))} /></label>
            <label>Attach Bill <input type="file" accept={supportedUploadAccept} disabled={isUploadingBill} onChange={selectAttachment} /></label>
            {isUploadingBill ? <p className="attachment-note">Uploading bill…</p> : null}{entry.attachment ? <p className="attachment-note">Attached: {entry.attachment.name}{editingEntryId ? " (kept unless you choose a replacement)" : ""}</p> : null}
            <div className="modal-form-actions"><button className="primary-button" type="submit" disabled={isSaving || isUploadingBill}>{isUploadingBill ? "Uploading Bill…" : isSaving ? "Saving…" : editingEntryId ? "Update Entry" : `Save ${entry.type} Entry`}</button>{editingEntryId ? <button className="secondary-button" type="button" onClick={() => { setEntry(blankCashbookEntry()); setEditingEntryId(null); }}>Cancel Edit</button> : null}</div>
          </form>
        </div>
      </Panel>
      {billPreview ? <div className="receipt-modal-backdrop" role="presentation" onClick={closeBillPreview}><section className="receipt-modal" role="dialog" aria-modal="true" aria-label={`Bill: ${billPreview.name}`} onClick={(event) => event.stopPropagation()}><header><div><h2>Attached Bill</h2><p>{billPreview.name}</p></div><button className="icon-action" type="button" aria-label="Close bill" onClick={closeBillPreview}>×</button></header><div className="receipt-preview-frame">{billPreview.type.startsWith("image/") ? <img src={billPreview.dataUrl} alt={billPreview.name} /> : <iframe title={billPreview.name} src={billPreview.dataUrl} />}</div><div className="modal-form-actions"><a className="secondary-button" href={billPreview.dataUrl} download={billPreview.name}>Download Bill</a><button className="primary-button" type="button" onClick={closeBillPreview}>Close</button></div></section></div> : null}
    </DashboardGrid>
  );
}

function CashbookReportPage({ entries, onBack }) {
  const monthRange = currentMonthRange();
  const [period, setPeriod] = useState("month");
  const [fromDate, setFromDate] = useState(monthRange.start);
  const [toDate, setToDate] = useState(monthRange.end);
  const [sortMode, setSortMode] = useState("recent");
  const [downloadDialogOpen, setDownloadDialogOpen] = useState(false);
  const [downloadType, setDownloadType] = useState("detailed");
  const [printViewType, setPrintViewType] = useState(null);
  const reportEntries = entries.filter((item) => isWithinDateRange(item.date, fromDate, toDate));
  const totals = cashbookTotals(reportEntries);
  const cashIn = reportEntries.filter((item) => item.type === "In" && item.paymentMode === "Cash").reduce((sum, item) => sum + Number(item.amount || 0), 0);
  const onlineIn = reportEntries.filter((item) => item.type === "In" && item.paymentMode === "Online").reduce((sum, item) => sum + Number(item.amount || 0), 0);
  const cashOut = reportEntries.filter((item) => item.type === "Out" && item.paymentMode === "Cash").reduce((sum, item) => sum + Number(item.amount || 0), 0);
  const onlineOut = reportEntries.filter((item) => item.type === "Out" && item.paymentMode === "Online").reduce((sum, item) => sum + Number(item.amount || 0), 0);
  const reportRows = cashbookSummaryRows(reportEntries, sortMode);

  const changePeriod = (value) => {
    setPeriod(value);
    const now = new Date();
    if (value === "month") {
      const range = currentMonthRange();
      setFromDate(range.start);
      setToDate(range.end);
    } else if (value === "today") {
      setFromDate(today());
      setToDate(today());
    } else if (value === "year") {
      setFromDate(`${now.getFullYear()}-01-01`);
      setToDate(`${now.getFullYear()}-12-31`);
    }
  };

  const openPrintableReport = () => {
    setPrintViewType(downloadType);
    setDownloadDialogOpen(false);
  };

  const downloadReport = () => downloadExcelReport("cashbook-report.xls", "Cashbook Report", [{
    title: "Daily Summary",
    rows: reportRows,
    columns: [
      { key: "date", label: "Date" },
      { key: "totalIn", label: "Total In", currency: true },
      { key: "totalOut", label: "Total Out", currency: true },
      { key: "balance", label: "Balance", currency: true }
    ]
  }]);

  if (printViewType) {
    const generatedAt = new Date().toLocaleString("en-IN", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "short", year: "2-digit" });
    const printRows = printViewType === "detailed"
      ? reportEntries.map((entry) => ({
        id: entry.id,
        date: billDate(entry.date),
        note: entry.description,
        inAmount: entry.type === "In" ? moneyInr(entry.amount) : "",
        outAmount: entry.type === "Out" ? moneyInr(entry.amount) : "",
        balance: moneyInr(entry.type === "In" ? entry.amount : -Number(entry.amount || 0))
      }))
      : reportRows.map((row) => ({
        id: row.id,
        date: billDate(row.date),
        note: `${row.entries} Entries`,
        inAmount: moneyInr(row.totalIn),
        outAmount: moneyInr(row.totalOut),
        balance: moneyInr(row.balance)
      }));

    return (
      <section className="cashbook-print-page">
        <div className="cashbook-print-actions no-print">
          <button type="button" className="secondary-button" onClick={() => setPrintViewType(null)}>Back</button>
          <button type="button" className="primary-button" onClick={() => window.print()}>Print / Save PDF</button>
        </div>
        <section className="cashbook-print-brand">
          <img src={brandLogoImage} alt={COMPANY_DISPLAY_NAME} />
          <div>
            <h1>Cashbook Report</h1>
            <p>My Business</p>
          </div>
        </section>
        <p className="cashbook-print-range">{billDate(fromDate)} to {billDate(toDate)}</p>
        <section className="cashbook-print-metrics">
          <div><strong className="cash-in">{moneyInr(totals.in)}</strong><span>Total IN (+)</span></div>
          <div><strong className="cash-out">{moneyInr(totals.out)}</strong><span>Total OUT (-)</span></div>
          <div><strong>{moneyInr(totals.in - totals.out)}</strong><span>Net Balance</span></div>
        </section>
        <section className="cashbook-print-split">
          <div>Cash : {moneyInr(cashIn)}<br />Online : {moneyInr(onlineIn)}<br />No. of entries : {reportEntries.length}</div>
          <div>Cash : {moneyInr(cashOut)}<br />Online : {moneyInr(onlineOut)}</div>
        </section>
        <table className="cashbook-print-table">
          <thead><tr><th>Date</th><th>Total In</th><th>Total Out</th><th>Balance</th></tr></thead>
          <tbody>
            {printRows.length ? printRows.map((row) => <tr key={row.id}><td>{row.date}<br /><small>{row.note}</small></td><td>{row.inAmount}</td><td>{row.outAmount}</td><td>{row.balance}</td></tr>) : <tr><td colSpan="4">No transactions in this period.</td></tr>}
          </tbody>
          <tfoot><tr><td>Grand Total</td><td>{moneyInr(totals.in)}</td><td>{moneyInr(totals.out)}</td><td>{moneyInr(totals.in - totals.out)}</td></tr></tfoot>
        </table>
        <p className="cashbook-print-footer">Report generated : {generatedAt}</p>
      </section>
    );
  }

  return (
    <section className="cashbook-report-page">
      <aside className="cashbook-report-sidebar">
        <h2>Reports</h2>
        <span>PARTIES REPORTS</span>
        <button type="button" className="report-menu-item" disabled><span className="report-icon muted">TR</span><strong>Transaction Report</strong><small>All customers, All Transactions</small></button>
        <button type="button" className="report-menu-item active"><span className="report-icon">CB</span><strong>Cashbook Report</strong></button>
      </aside>
      <div className="cashbook-report-content">
        <div className="cashbook-report-header">
          <button type="button" className="icon-action" aria-label="Back to cashbook" title="Back to cashbook" onClick={onBack}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H5" /><path d="M12 19l-7-7 7-7" /></svg></button>
          <h2>Cashbook Report</h2>
          <div className="cashbook-report-actions"><button type="button" className="secondary-button" onClick={() => setDownloadDialogOpen(true)}>Download PDF</button><button type="button" className="secondary-button" onClick={downloadReport}>Download Excel</button></div>
        </div>
        <div className="cashbook-report-filters">
          <label>Period<select value={period} onChange={(event) => changePeriod(event.target.value)}><option value="month">This Month</option><option value="today">Today</option><option value="year">This Year</option><option value="custom">Custom</option></select></label>
          <label>Start<input type="date" value={fromDate} onChange={(event) => { setPeriod("custom"); setFromDate(event.target.value); }} /></label>
          <label>End<input type="date" value={toDate} onChange={(event) => { setPeriod("custom"); setToDate(event.target.value); }} /></label>
          <label>Sort<select value={sortMode} onChange={(event) => setSortMode(event.target.value)}><option value="recent">Most Recent</option><option value="oldest">Oldest First</option></select></label>
        </div>
        <div className="cashbook-report-metrics"><Metric label="Total In" value={moneyInr(totals.in)} /><Metric label="Total Out" value={moneyInr(totals.out)} /><Metric label="Net Balance" value={moneyInr(totals.in - totals.out)} /></div>
        <div className="data-table cashbook-report-table"><div className="data-head"><span>Date</span><span>Total In</span><span>Total Out</span><span>Balance</span></div>{reportRows.length ? reportRows.map((row) => <div className="data-row" key={row.id}><span>{billDate(row.date)}</span><span className="cash-in">{moneyInr(row.totalIn)}</span><span className="cash-out">{moneyInr(row.totalOut)}</span><span className={row.balance >= 0 ? "cash-in" : "cash-out"}>{moneyInr(row.balance)}</span></div>) : <p className="empty-note">No cashbook transactions in this period.</p>}</div>
      </div>
      {downloadDialogOpen ? <div className="receipt-modal-backdrop" role="presentation" onClick={() => setDownloadDialogOpen(false)}><section className="receipt-modal cashbook-download-dialog" role="dialog" aria-modal="true" aria-label="Download PDF" onClick={(event) => event.stopPropagation()}><header><div><h2>Download PDF</h2></div><button className="icon-action" type="button" onClick={() => setDownloadDialogOpen(false)}>x</button></header><div className="cashbook-download-options"><label><input type="radio" checked={downloadType === "detailed"} onChange={() => setDownloadType("detailed")} /> Detailed report with all entries</label><label><input type="radio" checked={downloadType === "summary"} onChange={() => setDownloadType("summary")} /> Day wise summary report</label></div><div className="modal-form-actions"><button className="primary-button" type="button" onClick={openPrintableReport}>Download</button></div></section></div> : null}
    </section>
  );
}

function BillingPage({ store, commit, createdBy }) {
  const [bill, setBill] = useState(() => blankBill(store));
  const [previewBill, setPreviewBill] = useState(null);
  const bills = [...(store.bills || [])].sort((a, b) => String(b.invoiceDate || "").localeCompare(String(a.invoiceDate || "")));
  const totals = calculateBillTotals(bill);

  const updateBill = (field, value) => setBill((current) => ({ ...current, [field]: value }));
  const updateItem = (id, field, value) => setBill((current) => ({
    ...current,
    items: current.items.map((item) => item.id === id ? { ...item, [field]: value } : item)
  }));
  const addItem = () => setBill((current) => ({
    ...current,
    items: [...current.items, { id: uid("ITEM"), description: "", details: "", amountUsd: "", amountInr: "" }]
  }));
  const removeItem = (id) => setBill((current) => ({
    ...current,
    items: current.items.length === 1 ? current.items : current.items.filter((item) => item.id !== id)
  }));

  const saveBill = async (event) => {
    event.preventDefault();
    if (!String(bill.invoiceNo || "").trim() || !String(bill.clientName || "").trim() || !bill.items.some((item) => String(item.description || "").trim())) {
      toast("Enter invoice number, client, and at least one bill item.", "error");
      return;
    }
    const savedBill = normalizeBillForSave(bill, createdBy);
    const invoiceKey = String(savedBill.invoiceNo || "").trim().toLowerCase();
    if ((store.bills || []).some((item) => item.id !== savedBill.id && String(item.invoiceNo || "").trim().toLowerCase() === invoiceKey)) {
      toast(`Invoice number ${savedBill.invoiceNo} is already used. Choose another number.`, "error");
      return;
    }
    const saved = await commit((current) => ({
      ...current,
      bills: [savedBill, ...(current.bills || []).filter((item) => item.id !== savedBill.id)]
    }));
    if (!saved) return;
    setPreviewBill(savedBill);
    setBill(blankBill({ ...store, bills: [savedBill, ...(store.bills || [])] }));
    toast("Bill saved.");
  };

  const editBill = (record) => {
    setBill({ ...blankBill(store), ...record, items: record.items?.length ? record.items : defaultBillItems });
    window.scrollTo({ top: 0, behavior: "smooth" });
    document.querySelector(".portal-main")?.scrollTo({ top: 0, behavior: "smooth" });
  };
  const deleteBill = async (billId) => {
    if (!window.confirm("Delete this bill from the billing records?")) return;
    try {
      await apiJson(`/api/bills/${encodeURIComponent(billId)}`, { method: "DELETE" });
      await commit((current) => ({
        ...current,
        bills: (current.bills || []).filter((item) => item.id !== billId)
      }), { localOnly: true });
      toast("Bill deleted.");
    } catch (error) {
      toast(error.message || "Bill could not be deleted. Please try again.", "error");
    }
  };

  return (
    <DashboardGrid>
      <Panel title="Generate Bill" className="full-row-panel">
        <form className="form-grid billing-form" onSubmit={saveBill}>
          <label>Invoice No.<input value={bill.invoiceNo} onChange={(event) => updateBill("invoiceNo", event.target.value)} /></label>
          <label>Invoice Date<input type="date" value={dateInputValue(bill.invoiceDate)} onChange={(event) => updateBill("invoiceDate", event.target.value)} /></label>
          <label>Billing Period<input placeholder="June 2026" value={bill.billingPeriod} onChange={(event) => updateBill("billingPeriod", event.target.value)} /></label>
          <label>Due Date<input value={bill.dueDate} onChange={(event) => updateBill("dueDate", event.target.value)} /></label>
          <label>Exchange Rate<input type="number" step="0.01" value={bill.exchangeRate} onChange={(event) => updateBill("exchangeRate", event.target.value)} /></label>
          <label>Service Month<input placeholder="JUNE 2026" value={bill.serviceMonth} onChange={(event) => updateBill("serviceMonth", event.target.value)} /></label>
          <label className="wide-input">Client Name<input value={bill.clientName} onChange={(event) => updateBill("clientName", event.target.value)} /></label>
          <label className="wide-input">Client Address<textarea value={bill.clientAddress} onChange={(event) => updateBill("clientAddress", event.target.value)} /></label>
          <label>Supply Type<input value={bill.supplyType} onChange={(event) => updateBill("supplyType", event.target.value)} /></label>
          <label>Place of Supply<input value={bill.placeOfSupply} onChange={(event) => updateBill("placeOfSupply", event.target.value)} /></label>
          <label>Primary Currency<select value={billPrimaryCurrency(bill)} onChange={(event) => updateBill("currency", event.target.value)}><option value="USD">USD — US Dollar</option><option value="INR">INR — Indian Rupee</option></select></label>
          <label>Status<select value={bill.status} onChange={(event) => updateBill("status", event.target.value)}><option>Draft</option><option>Sent</option><option>Paid</option></select></label>
          <label className="wide-input">Company Name<input value={bill.companyName} onChange={(event) => updateBill("companyName", event.target.value)} /></label>
          <label className="wide-input">Company Address<textarea value={bill.companyAddress} onChange={(event) => updateBill("companyAddress", event.target.value)} /></label>
          <label className="wide-input">Company Summary<textarea value={bill.companySummary} onChange={(event) => updateBill("companySummary", event.target.value)} /></label>
          <label className="wide-input">Bank Details<textarea value={bill.bankDetails} onChange={(event) => updateBill("bankDetails", event.target.value)} /></label>
          <label className="wide-input">Payment Terms<textarea value={bill.paymentTerms} onChange={(event) => updateBill("paymentTerms", event.target.value)} /></label>
          <label className="wide-input">Notes<textarea value={bill.notes} onChange={(event) => updateBill("notes", event.target.value)} /></label>
          <div className="bill-items-editor">
            <div className="bill-items-header">
              <strong>Bill Items</strong>
              <button type="button" className="secondary-button" onClick={addItem}>Add Item</button>
            </div>
            {bill.items.map((item) => (
              <div className="bill-item-row" key={item.id}>
                <input placeholder="Description" value={item.description} onChange={(event) => updateItem(item.id, "description", event.target.value)} />
                <input placeholder="Details" value={item.details} onChange={(event) => updateItem(item.id, "details", event.target.value)} />
                <input type="number" step="0.01" placeholder="USD" value={item.amountUsd} onChange={(event) => updateItem(item.id, "amountUsd", event.target.value)} />
                <input type="number" step="0.01" placeholder="INR" value={item.amountInr} onChange={(event) => updateItem(item.id, "amountInr", event.target.value)} />
                <button type="button" className="icon-action danger" title="Remove item" aria-label="Remove bill item" onClick={() => removeItem(item.id)}>
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /></svg>
                </button>
              </div>
            ))}
          </div>
          <div className="billing-total-strip">
            <Metric label={`${billPrimaryCurrency(bill)} Total`} value={billPrimaryMoney(bill, totals.totalUsd, totals.totalInr)} />
            <Metric label={`${billPrimaryCurrency(bill) === "USD" ? "INR" : "USD"} Equivalent`} value={billSecondaryMoney(bill, totals.totalUsd, totals.totalInr)} />
            <Metric label="Items" value={bill.items.length} />
          </div>
          <button type="submit" className="primary-button">Save Bill</button>
          <button type="button" className="secondary-button" onClick={() => setPreviewBill(normalizeBillForSave(bill, createdBy))}>Preview</button>
        </form>
      </Panel>
      <Panel title="Saved Bills" className="full-row-panel">
        <div className="data-table billing-records">
          <div className="data-head"><span>Invoice</span><span>Client</span><span>Date</span><span>Total</span><span>Status</span><span>Action</span></div>
          {bills.length ? bills.map((record) => {
            const recordTotals = calculateBillTotals(record);
            return (
              <div className="data-row" key={record.id}>
                <span>{record.invoiceNo}</span>
                <span>{record.clientName}</span>
                <span>{record.invoiceDate}</span>
                <span>{billPrimaryMoney(record, recordTotals.totalUsd, recordTotals.totalInr)}</span>
                <span>{record.status}</span>
                <span className="employee-action-buttons">
                  <button className="icon-action" type="button" title="Preview bill" aria-label={`Preview ${record.invoiceNo}`} onClick={() => setPreviewBill(record)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></svg></button>
                  <button className="icon-action" type="button" title="Edit bill" aria-label={`Edit ${record.invoiceNo}`} onClick={() => editBill(record)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z" /></svg></button>
                  <button className="icon-action" type="button" title="Print bill" aria-label={`Print ${record.invoiceNo}`} onClick={() => openBillForPrint(record)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9V2h12v7" /><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" /><path d="M6 14h12v8H6z" /></svg></button>
                  <button className="icon-action danger" type="button" title="Delete bill" aria-label={`Delete ${record.invoiceNo}`} onClick={() => deleteBill(record.id)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /></svg></button>
                </span>
              </div>
            );
          }) : <EmptyState>No bills yet.</EmptyState>}
        </div>
      </Panel>
      {previewBill ? <BillPreviewModal bill={previewBill} onClose={() => setPreviewBill(null)} /> : null}
    </DashboardGrid>
  );
}

function BillPreviewModal({ bill, onClose }) {
  return (
    <div className="receipt-modal-backdrop" role="presentation" onClick={onClose}>
      <section className="receipt-modal bill-preview-modal" role="dialog" aria-modal="true" aria-label="Bill preview" onClick={(event) => event.stopPropagation()}>
        <header>
          <div>
            <h2>{bill.invoiceNo}</h2>
            <p>{bill.clientName}</p>
          </div>
          <button type="button" className="icon-action" aria-label="Close bill preview" title="Close" onClick={onClose}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12" /><path d="M18 6L6 18" /></svg>
          </button>
        </header>
        <div className="bill-preview-frame" dangerouslySetInnerHTML={{ __html: invoiceHtml(bill).match(/<main class="invoice">([\s\S]*)<\/main>/)?.[1] || "" }} />
        <div className="modal-form-actions">
          <button type="button" className="secondary-button" onClick={() => downloadBillHtml(bill)}>Download HTML</button>
          <button type="button" className="primary-button" onClick={() => openBillForPrint(bill)}>Print / Save PDF</button>
        </div>
      </section>
    </div>
  );
}

function AddLoginPanel({ onAddLogin }) {
  const blankLogin = { name: "", email: "", accessRole: "employee" };
  const [login, setLogin] = useState(blankLogin);
  const [saving, setSaving] = useState(false);

  const addLogin = async (event) => {
    event.preventDefault();
    if (saving) return;
    if (!login.name.trim() || !login.email.trim()) {
      toast("Enter name and email before adding login.", "error");
      return;
    }
    setSaving(true);
    const saved = await onAddLogin({
      name: login.name.trim(),
      email: login.email.trim().toLowerCase(),
      accessRole: login.accessRole
    });
    setSaving(false);
    if (saved) setLogin(blankLogin);
  };

  return (
    <Panel title="Add Login" className="full-row-panel">
      <form className="form-grid" onSubmit={addLogin}>
        <input placeholder="Name" value={login.name} onChange={(event) => setLogin({ ...login, name: event.target.value })} />
        <input placeholder="Email" value={login.email} onChange={(event) => setLogin({ ...login, email: event.target.value })} />
        <select value={login.accessRole} onChange={(event) => setLogin({ ...login, accessRole: event.target.value })}>
          <option value="admin">Admin dashboard</option>
          <option value="hr">HR / Accountant dashboard</option>
          <option value="employee">Employee dashboard</option>
        </select>
        <button className="primary-button" disabled={saving}>{saving ? "Adding..." : "Add Login"}</button>
      </form>
    </Panel>
  );
}

function LoginAccessTable({ logins, commit, onDeleteLogin, className = "" }) {
  const [editingLogin, setEditingLogin] = useState(null);

  const resetLoginPassword = async (login) => {
    const confirmed = window.confirm(`Reset the password for ${login.email}? They will be signed out and get a new temporary password.`);
    if (!confirmed) return;
    try {
      const payload = await apiJson("/api/auth/reset-password", {
        method: "POST",
        body: JSON.stringify({ email: login.email, role: login.accessRole })
      });
      toast("Password reset.");
      showTemporaryPassword(payload.email, payload.temporaryPassword);
    } catch (error) {
      toast(error.message || "Password reset failed.", "error");
    }
  };

  const deleteLogin = async (login) => {
    if (!window.confirm(`Delete login access for ${login.email}?`)) return;
    try {
      if (!onDeleteLogin) return;
      await onDeleteLogin(login.id);
    } catch (error) {
      toast(error.message || "Login access could not be deleted. Please try again.", "error");
    }
  };

  const updateLogin = async (updatedLogin) => {
    try {
      const saved = await apiJson(`/api/logins/${encodeURIComponent(updatedLogin.id)}`, {
        method: "PUT",
        body: JSON.stringify(updatedLogin)
      });
      await commit((current) => ({
        ...current,
        logins: (current.logins || []).map((login) => (
          login.id === saved.login.id ? saved.login : login
        )),
        employees: saved.employees || current.employees
      }), { localOnly: true });
      setEditingLogin(null);
      toast("Login access updated.");
      showTemporaryPassword(saved.login?.email, saved.temporaryPassword);
    } catch (error) {
      toast(error.message || "Login access could not be updated. Please try again.", "error");
    }
  };

  if (!logins.length) return <Panel title="Login Access" className={className}><EmptyState>No login access added yet.</EmptyState></Panel>;

  return (
    <Panel title="Login Access" className={className}>
      <div className="data-table login-records">
        <div className="data-head">
          <span>name</span>
          <span>email</span>
          <span>dashboard</span>
          <span>status</span>
          <span>action</span>
        </div>
        {logins.map((login) => (
          <div className="data-row" key={login.id}>
            <span>{login.name}</span>
            <span>{login.email}</span>
            <span>{roles[login.accessRole]?.title || "Employee"}</span>
            <span>{login.status}</span>
            <span className="employee-action-buttons">
              <button className="icon-action" type="button" aria-label={`Edit ${login.email}`} title="Edit login" onClick={() => setEditingLogin(login)}>
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M12 20h9" />
                  <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z" />
                </svg>
              </button>
              <button className="icon-action" type="button" aria-label={`Reset password for ${login.email}`} title="Reset password" onClick={() => resetLoginPassword(login)}>
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M15 7a4 4 0 1 1-3.46 6" />
                  <path d="M12 13l-8 8" />
                  <path d="M7 18l3 3" />
                  <path d="M9 16l2 2" />
                </svg>
              </button>
              <button className="icon-action danger" type="button" aria-label={`Delete ${login.email}`} title="Delete login" onClick={() => deleteLogin(login)}>
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M4 7h16" />
                  <path d="M9 7V5h6v2" />
                  <path d="M6 7l1 14h10l1-14" />
                  <path d="M10 11v6" />
                  <path d="M14 11v6" />
                </svg>
              </button>
            </span>
          </div>
        ))}
      </div>
      {editingLogin ? (
        <LoginEditModal
          login={editingLogin}
          onClose={() => setEditingLogin(null)}
          onSave={updateLogin}
        />
      ) : null}
    </Panel>
  );
}

function LoginEditModal({ login, onClose, onSave }) {
  const [form, setForm] = useState({
    name: login.name || "",
    email: login.email || "",
    accessRole: login.accessRole || "employee",
    status: login.status || "Active"
  });

  const updateField = (field, value) => {
    setForm((current) => ({ ...current, [field]: value }));
  };

  const submitEdit = (event) => {
    event.preventDefault();
    if (!form.name.trim() || !form.email.trim()) {
      toast("Enter login name and email.", "error");
      return;
    }

    onSave({
      ...login,
      name: form.name.trim(),
      email: form.email.trim().toLowerCase(),
      accessRole: form.accessRole,
      status: form.status || "Active"
    });
  };

  return (
    <div className="receipt-modal-backdrop" role="presentation" onClick={onClose}>
      <section className="receipt-modal login-edit-modal" role="dialog" aria-modal="true" aria-label="Edit login access" onClick={(event) => event.stopPropagation()}>
        <header>
          <div>
            <h2>Edit Login Access</h2>
            <p>{login.email}</p>
          </div>
          <button type="button" className="icon-action" aria-label="Close login edit" title="Close" onClick={onClose}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M6 6l12 12" />
              <path d="M18 6L6 18" />
            </svg>
          </button>
        </header>
        <form className="form-grid employee-edit-form" onSubmit={submitEdit}>
          <label>Name<input value={form.name} onChange={(event) => updateField("name", event.target.value)} /></label>
          <label>Email<input type="email" value={form.email} onChange={(event) => updateField("email", event.target.value)} /></label>
          <label>Dashboard Access<select value={form.accessRole} onChange={(event) => updateField("accessRole", event.target.value)}><option value="employee">Employee</option><option value="hr">HR / Accountant</option><option value="admin">Admin</option></select></label>
          <label>Status<select value={form.status} onChange={(event) => updateField("status", event.target.value)}><option value="Active">Active</option><option value="Inactive">Inactive</option></select></label>
          <div className="modal-form-actions">
            <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
            <button type="submit" className="primary-button">Save Login</button>
          </div>
        </form>
      </section>
    </div>
  );
}

function AddEmployeePanel({ commit }) {
  const blankEmployee = {
    name: "",
    email: "",
    accessRole: "employee",
    department: "",
    role: "",
    salary: "",
    joinedAt: "",
    birthday: "",
    bloodGroup: "",
    address: "",
    mobile: "",
    alternativeNumber: "",
    aadhaar: "",
    pan: "",
    uan: "",
    experience: "",
    qualification: "",
    college: "",
    aadhaarDocument: null
  };
  const [employee, setEmployee] = useState(blankEmployee);

  const handleDocumentUpload = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const document = await readEmployeeDocument(file);
      setEmployee((current) => ({ ...current, aadhaarDocument: document }));
    } catch (error) {
      toast(error.message, "error");
      event.target.value = "";
    }
  };

  const [savingEmployee, setSavingEmployee] = useState(false);
  const addEmployee = async (event) => {
    event.preventDefault();
    if (savingEmployee) return;
    if (!employee.name.trim() || !employee.email.trim()) {
      toast("Enter employee name and email.", "error");
      return;
    }
    const nextEmployee = {
      name: employee.name.trim(),
      email: employee.email.trim().toLowerCase(),
      accessRole: employee.accessRole,
      department: employee.department || "General",
      role: employee.role || "Employee",
      salary: Number(employee.salary || 0),
      joinedAt: employee.joinedAt,
      birthday: employee.birthday,
      bloodGroup: employee.bloodGroup,
      address: employee.address.trim(),
      mobile: employee.mobile.trim(),
      alternativeNumber: employee.alternativeNumber.trim(),
      aadhaar: employee.aadhaar.trim(),
      pan: employee.pan.trim(),
      uan: employee.uan.trim(),
      experience: employee.experience.trim(),
      qualification: employee.qualification.trim(),
      college: employee.college.trim(),
      aadhaarDocument: employee.aadhaarDocument,
      status: "Active"
    };
    setSavingEmployee(true);
    try {
      const saved = await apiJson("/api/employees", { method: "POST", body: JSON.stringify(nextEmployee) });
      await commit((current) => ({
        ...current,
        employees: saved.employees || [saved.employee, ...(current.employees || [])],
        logins: [saved.login, ...(current.logins || []).filter((login) => login.email?.toLowerCase() !== saved.login.email)]
      }), { localOnly: true });
      toast("Employee added to directory.");
      showTemporaryPassword(saved.login?.email, saved.temporaryPassword);
      setEmployee(blankEmployee);
    } catch (error) {
      toast(error.message || "Employee could not be added. Please try again.", "error");
    } finally {
      setSavingEmployee(false);
    }
  };

  return (
    <Panel title="Add Employee" className="full-row-panel">
      <form className="form-grid employee-form-grid" onSubmit={addEmployee}>
        <input placeholder="Employee name" value={employee.name} onChange={(event) => setEmployee({ ...employee, name: event.target.value })} />
        <input placeholder="Email" value={employee.email} onChange={(event) => setEmployee({ ...employee, email: event.target.value })} />
        <select value={employee.accessRole} onChange={(event) => setEmployee({ ...employee, accessRole: event.target.value })}>
          <option value="admin">Admin dashboard</option>
          <option value="hr">HR / Accountant dashboard</option>
          <option value="employee">Employee dashboard</option>
        </select>
        <input placeholder="Department" value={employee.department} onChange={(event) => setEmployee({ ...employee, department: event.target.value })} />
        <input placeholder="Role" value={employee.role} onChange={(event) => setEmployee({ ...employee, role: event.target.value })} />
        <input type="number" placeholder="Salary" value={employee.salary} onChange={(event) => setEmployee({ ...employee, salary: event.target.value })} />
        <label>Date of joining<input type="date" value={dateInputValue(employee.joinedAt)} onChange={(event) => setEmployee({ ...employee, joinedAt: event.target.value })} /></label>
        <label>Birthday<input type="date" value={dateInputValue(employee.birthday)} onChange={(event) => setEmployee({ ...employee, birthday: event.target.value })} /></label>
        <select value={employee.bloodGroup} onChange={(event) => setEmployee({ ...employee, bloodGroup: event.target.value })}>
          <option value="">Blood group</option>
          <option value="A+">A+</option>
          <option value="A-">A-</option>
          <option value="B+">B+</option>
          <option value="B-">B-</option>
          <option value="AB+">AB+</option>
          <option value="AB-">AB-</option>
          <option value="O+">O+</option>
          <option value="O-">O-</option>
        </select>
        <input placeholder="Mobile number" value={employee.mobile} onChange={(event) => setEmployee({ ...employee, mobile: event.target.value })} />
        <input placeholder="Alternative number" value={employee.alternativeNumber} onChange={(event) => setEmployee({ ...employee, alternativeNumber: event.target.value })} />
        <input placeholder="Aadhaar number" value={employee.aadhaar} onChange={(event) => setEmployee({ ...employee, aadhaar: event.target.value })} />
        <input placeholder="PAN optional" value={employee.pan} onChange={(event) => setEmployee({ ...employee, pan: event.target.value })} />
        <input placeholder="UAN optional" value={employee.uan} onChange={(event) => setEmployee({ ...employee, uan: event.target.value })} />
        <input placeholder="Experience" value={employee.experience} onChange={(event) => setEmployee({ ...employee, experience: event.target.value })} />
        <input placeholder="Latest qualification" value={employee.qualification} onChange={(event) => setEmployee({ ...employee, qualification: event.target.value })} />
        <input placeholder="College" value={employee.college} onChange={(event) => setEmployee({ ...employee, college: event.target.value })} />
        <input className="wide-input" placeholder="Address" value={employee.address} onChange={(event) => setEmployee({ ...employee, address: event.target.value })} />
        <label className="receipt-field wide-input">Aadhaar card document<input type="file" accept={supportedUploadAccept} onChange={handleDocumentUpload} /><small>{employee.aadhaarDocument ? employee.aadhaarDocument.name : "PNG, JPG, JPEG, or PDF, max 2 MB"}</small></label>
        <button className="primary-button employee-submit-button">Add Employee</button>
      </form>
    </Panel>
  );
}

function initialFinanceEntry() {
  return {
    employeeId: "company",
    buyerSupplierPincode: "",
    ledgerName: "",
    ledgerAmount: "",
    ledgerAmountDrCr: "Dr",
    itemName: "",
    billedQuantity: "",
    itemRate: "",
    itemRatePer: "",
    itemAmount: "",
    changeMode: "",
    narration: "",
    date: ""
  };
}

function AdminExpenseFormPanel({ store, commit, createdBy = "Admin", title = "Add Expense" }) {
  const [expense, setExpense] = useState(initialFinanceEntry);
  const [receipt, setReceipt] = useState(null);
  const [receiptError, setReceiptError] = useState("");

  const handleReceiptUpload = async (event) => {
    const file = event.target.files?.[0];
    setReceiptError("");
    if (!file) {
      setReceipt(null);
      return;
    }
    if (!isSupportedUploadFile(file)) {
      setReceiptError("Upload a PNG, JPG, JPEG, or PDF receipt.");
      toast("Upload a PNG, JPG, JPEG, or PDF receipt.", "error");
      event.target.value = "";
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setReceiptError("Receipt must be 2 MB or smaller.");
      toast("Receipt must be 2 MB or smaller.", "error");
      event.target.value = "";
      return;
    }
    try {
      setReceipt(await readReceiptFile(file));
      toast("Receipt uploaded.");
    } catch (error) {
      setReceiptError(error.message || "Could not upload this receipt. Please try another file.");
      toast(error.message || "Could not upload this receipt.", "error");
      event.target.value = "";
    }
  };

  const addExpense = async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const calculatedItemAmount = Number(expense.itemAmount || 0) || (Number(expense.billedQuantity || 0) * Number(expense.itemRate || 0));
    const ledgerAmount = Number(expense.ledgerAmount || 0) || calculatedItemAmount;
    if (!expense.ledgerName.trim() || !ledgerAmount) {
      toast("Enter ledger name and ledger amount before adding.", "error");
      return;
    }
    const selectedEmployee = store.employees.find((employee) => employee.id === expense.employeeId);
    const itemAmount = calculatedItemAmount || ledgerAmount;
    const expenseRecord = {
        id: uid("EXP"),
        employeeId: selectedEmployee?.id || "ADMIN",
        employeeName: selectedEmployee?.name || `${createdBy} / Company`,
        category: expense.itemName || "Finance Entry",
        amount: ledgerAmount,
        date: expense.date,
        notes: expense.narration.trim(),
        receipt,
        status: "Approved",
        submittedAt: today(),
        createdBy,
        buyerSupplierPincode: expense.buyerSupplierPincode.trim(),
        ledgerName: expense.ledgerName.trim(),
        ledgerAmount,
        ledgerAmountDrCr: expense.ledgerAmountDrCr,
        itemName: expense.itemName.trim(),
        billedQuantity: expense.billedQuantity,
        itemRate: expense.itemRate,
        itemRatePer: expense.itemRatePer.trim(),
        itemAmount,
        changeMode: expense.changeMode.trim(),
        narration: expense.narration.trim()
    };
    const ledgerRecord = ledgerEntryFromExpense(expenseRecord, createdBy);
    const saved = await commit((current) => ({
      ...current,
      expenses: [expenseRecord, ...(current.expenses || [])],
      ledger: [ledgerRecord, ...(current.ledger || [])]
    }));
    if (!saved) return;
    toast("Debit expense added to finance and ledger.");
    setExpense(initialFinanceEntry());
    setReceipt(null);
    setReceiptError("");
    form.reset();
  };

  return (
    <Panel title={title} className="full-row-panel">
      <form className="form-grid admin-expense-form" onSubmit={addExpense}>
        <select value={expense.employeeId} onChange={(event) => setExpense({ ...expense, employeeId: event.target.value })}>
          <option value="company">Admin / Company Expense</option>
          {store.employees.map((employee) => <option key={employee.id} value={employee.id}>{employee.name}</option>)}
        </select>
        <input placeholder="Buyer/Supplier - Pincode" value={expense.buyerSupplierPincode} onChange={(event) => setExpense({ ...expense, buyerSupplierPincode: event.target.value })} />
        <input placeholder="Ledger Name" value={expense.ledgerName} onChange={(event) => setExpense({ ...expense, ledgerName: event.target.value })} />
        <input type="number" placeholder="Ledger Amount" value={expense.ledgerAmount} onChange={(event) => setExpense({ ...expense, ledgerAmount: event.target.value })} />
        <select value={expense.ledgerAmountDrCr} onChange={(event) => setExpense({ ...expense, ledgerAmountDrCr: event.target.value })}>
          <option>Dr</option>
          <option>Cr</option>
        </select>
        <input placeholder="Item Name" value={expense.itemName} onChange={(event) => setExpense({ ...expense, itemName: event.target.value })} />
        <input type="number" placeholder="Billed Quantity" value={expense.billedQuantity} onChange={(event) => setExpense({ ...expense, billedQuantity: event.target.value })} />
        <input type="number" placeholder="Item Rate" value={expense.itemRate} onChange={(event) => setExpense({ ...expense, itemRate: event.target.value })} />
        <input placeholder="Item Rate per" value={expense.itemRatePer} onChange={(event) => setExpense({ ...expense, itemRatePer: event.target.value })} />
        <input type="number" placeholder="Item Amount" value={expense.itemAmount} onChange={(event) => setExpense({ ...expense, itemAmount: event.target.value })} />
        <input placeholder="Change Mode" value={expense.changeMode} onChange={(event) => setExpense({ ...expense, changeMode: event.target.value })} />
        <input type="date" value={dateInputValue(expense.date)} onChange={(event) => setExpense({ ...expense, date: event.target.value })} />
        <input className="wide-input" placeholder="Narration" value={expense.narration} onChange={(event) => setExpense({ ...expense, narration: event.target.value })} />
        <label className="receipt-field">
          <span>Receipt</span>
          <input type="file" accept={supportedUploadAccept} onChange={handleReceiptUpload} />
          <small>{receipt ? receipt.name : "PNG, JPG, JPEG, or PDF, max 2 MB"}</small>
          {receiptError && <em>{receiptError}</em>}
        </label>
        <button className="primary-button compact-submit-button">Add Expense</button>
      </form>
    </Panel>
  );
}

function EmployeeAttendancePanel({ store, commit, currentEmployee }) {
  const [savingAttendance, setSavingAttendance] = useState(false);
  const employeeAttendance = store.attendance
    .map((record) => normalizeAttendanceEmployee(record, store.employees))
    .filter((item) => item.employeeId === currentEmployee.id);
  const activeAttendance = employeeAttendance.find((item) => item.date === today() && item.status !== "Checked Out" && !item.checkOut);
  const checkInDisabled = Boolean(activeAttendance);
  const checkOutDisabled = !activeAttendance;

  const markAttendance = async (status) => {
    if (checkInDisabled || savingAttendance) return;
    setSavingAttendance(true);
    try {
      const checkInLocation = status === "Checked In" ? await verifyCheckInLocation() : null;
      const record = {
        id: uid("ATT"),
        employeeId: currentEmployee.id,
        employeeName: currentEmployee.name,
        userEmail: currentEmployee.email,
        date: today(),
        status,
        checkIn: new Date().toTimeString().slice(0, 5),
        checkOut: "",
        checkInLocation
      };
      const saved = await commit((current) => {
        const attendance = (current.attendance || []).filter((item) => item.id !== record.id);
        attendance.unshift(record);
        return { ...current, attendance };
      }, record);
      if (saved !== false) toast(status === "Work From Home" ? "Work from home marked." : "Check-in marked.");
    } catch (error) {
      toast(error.message || "Could not verify your check-in location.", "error");
    } finally {
      setSavingAttendance(false);
    }
  };

  const checkoutAttendance = async () => {
    if (checkOutDisabled || savingAttendance) return;
    const now = new Date().toTimeString().slice(0, 5);
    const updatedRecord = {
      ...activeAttendance,
      employeeId: currentEmployee.id,
      employeeName: currentEmployee.name,
      userEmail: currentEmployee.email,
      status: "Checked Out",
      checkOut: now
    };
    setSavingAttendance(true);
    try {
      const saved = await commit((current) => {
        const existingIndex = (current.attendance || []).findIndex((item) => item.id === activeAttendance.id);
        if (existingIndex < 0) return current;
        const attendance = [...current.attendance];
        attendance[existingIndex] = updatedRecord;
        return { ...current, attendance };
      }, updatedRecord);
      if (saved !== false) toast("Check-out marked.");
    } finally {
      setSavingAttendance(false);
    }
  };

  return (
    <Panel title="Today Attendance">
      <div className="attendance-actions">
        <button className="primary-button" onClick={() => markAttendance("Checked In")} disabled={checkInDisabled || savingAttendance}>Check In</button>
        <button className="secondary-button" onClick={() => markAttendance("Work From Home")} disabled={checkInDisabled || savingAttendance}>Work From Home</button>
        <button className="secondary-button checkout-button" onClick={checkoutAttendance} disabled={checkOutDisabled || savingAttendance}>Check Out</button>
      </div>
      <DataTable rows={employeeAttendance} columns={["date", "status", "checkIn", "checkOut"]} className="today-attendance-records" />
    </Panel>
  );
}

function LeaveFormPanel({ currentEmployee, onApply }) {
  const [leave, setLeave] = useState({ type: "Casual Leave", duration: "Full Day Leave", from: "", to: "", reason: "" });
  const [isSubmitting, setIsSubmitting] = useState(false);

  const applyLeave = async (event) => {
    event.preventDefault();
    const from = dateInputValue(leave.from);
    const to = dateInputValue(leave.to) || from;
    if (!from) {
      toast("Choose the leave start date.", "error");
      return;
    }
    if (to < from) {
      toast("The leave end date cannot be before the start date.", "error");
      return;
    }
    if (!leave.reason.trim()) {
      toast("Enter a leave reason before applying.", "error");
      return;
    }
    setIsSubmitting(true);
    const saved = await onApply({ id: uid("LV"), employeeId: currentEmployee.id, employeeName: currentEmployee.name, ...leave, from, to, status: "Pending", appliedAt: today() });
    setIsSubmitting(false);
    if (!saved) return;
    toast("Leave application submitted.");
    setLeave({ type: "Casual Leave", duration: "Full Day Leave", from: "", to: "", reason: "" });
  };

  return (
    <Panel title="Apply Leave" className="full-row-panel">
      <form className="form-grid" onSubmit={applyLeave}>
        <select value={leave.type} onChange={(event) => setLeave({ ...leave, type: event.target.value })}><option>Casual Leave</option><option>Sick Leave</option><option>Earned Leave</option></select>
        <select value={leave.duration} onChange={(event) => setLeave({ ...leave, duration: event.target.value })}><option>Full Day Leave</option><option>Half Day Leave</option></select>
        <input type="date" aria-label="Leave from" required value={dateInputValue(leave.from)} onChange={(event) => setLeave({ ...leave, from: event.target.value })} />
        <input type="date" aria-label="Leave to" min={dateInputValue(leave.from) || undefined} value={dateInputValue(leave.to)} onChange={(event) => setLeave({ ...leave, to: event.target.value })} />
        <input placeholder="Reason" value={leave.reason} onChange={(event) => setLeave({ ...leave, reason: event.target.value })} />
        <button className="primary-button" disabled={isSubmitting}>{isSubmitting ? "Applying…" : "Apply Leave"}</button>
      </form>
    </Panel>
  );
}

function ExpenseFormPanel({ commit, currentEmployee }) {
  const [expense, setExpense] = useState({ category: "Uber", amount: "", date: "", notes: "" });
  const [receipt, setReceipt] = useState(null);
  const [receiptError, setReceiptError] = useState("");

  const handleReceipt = async (event) => {
    const file = event.target.files?.[0];
    setReceipt(null);
    setReceiptError("");
    if (!file) return;
    if (!isSupportedUploadFile(file)) {
      setReceiptError("Upload a PNG, JPG, JPEG, or PDF receipt.");
      toast("Upload a PNG, JPG, JPEG, or PDF receipt.", "error");
      event.target.value = "";
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setReceiptError("Receipt must be 2 MB or smaller.");
      toast("Receipt must be 2 MB or smaller.", "error");
      event.target.value = "";
      return;
    }
    try {
      setReceipt(await readReceiptFile(file));
      toast("Receipt uploaded.");
    } catch (error) {
      setReceiptError(error.message || "Could not upload this receipt. Please try another file.");
      toast(error.message || "Could not upload this receipt.", "error");
      event.target.value = "";
    }
  };

  const [submittingExpense, setSubmittingExpense] = useState(false);
  const submitExpense = async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    if (submittingExpense) return;
    if (!expense.amount || !receipt) {
      if (!receipt) setReceiptError("Add the receipt before submitting the expense.");
      toast(!expense.amount ? "Enter expense amount before submitting." : "Add the receipt before submitting.", "error");
      return;
    }
    setSubmittingExpense(true);
    try {
      const savedExpense = await apiJson("/api/expenses", {
        method: "POST",
        body: JSON.stringify({ ...expense, amount: Number(expense.amount), receipt })
      });
      await commit((current) => ({ ...current, expenses: [savedExpense, ...(current.expenses || [])] }), { localOnly: true });
      toast("Expense submitted for approval.");
      setExpense({ category: "Uber", amount: "", date: "", notes: "" });
      setReceipt(null);
      setReceiptError("");
      form.reset();
    } catch (error) {
      toast(error.message || "Expense was not submitted. Please try again.", "error");
    } finally {
      setSubmittingExpense(false);
    }
  };

  return (
    <Panel title="Add Expense" className="full-row-panel">
      <form className="form-grid expense-entry-form" onSubmit={submitExpense}>
        <select value={expense.category} onChange={(event) => setExpense({ ...expense, category: event.target.value })}>
          <option>Uber</option><option>Travel</option><option>Food</option><option>Hotel</option><option>Internet</option><option>Other</option>
        </select>
        <input type="number" placeholder="Amount" value={expense.amount} onChange={(event) => setExpense({ ...expense, amount: event.target.value })} />
        <input type="date" value={dateInputValue(expense.date)} onChange={(event) => setExpense({ ...expense, date: event.target.value })} />
        <input placeholder="Notes" value={expense.notes} onChange={(event) => setExpense({ ...expense, notes: event.target.value })} />
        <label className="receipt-field">
          <span>Receipt</span>
          <input type="file" accept={supportedUploadAccept} onChange={handleReceipt} />
          <small>{receipt ? receipt.name : "PNG, JPG, JPEG, or PDF, max 2 MB"}</small>
          {receiptError && <em>{receiptError}</em>}
        </label>
        <button className="primary-button expense-submit-button">Submit Expense</button>
      </form>
    </Panel>
  );
}

function DashboardGrid({ children }) {
  return <section className="dashboard-grid">{children}</section>;
}

function Panel({ title, children, className = "" }) {
  return (
    <section className={`panel ${className}`.trim()}>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

function Metric({ label, value, className = "" }) {
  return <div className={`metric ${className}`.trim()}><span>{label}</span><strong>{value}</strong></div>;
}

const employeeColumns = ["id", "name", "email", "accessRole", "department", "role", "salary", "joinedAt", "birthday", "bloodGroup", "mobile", "alternativeNumber", "aadhaar", "pan", "uan", "experience", "qualification", "college", "address", "status"];

function EmployeeTable({ employees, commit, onSaveEmployee, onDeleteEmployee, canEdit = false, canDelete = false, className = "" }) {
  const [editingEmployee, setEditingEmployee] = useState(null);

  const deleteEmployee = async (employeeId) => {
    if (!canDelete || !onDeleteEmployee) return;
    const employeeToDelete = employees.find((employee) => employee.id === employeeId);
    if (!employeeToDelete || !window.confirm(`Delete ${employeeToDelete.name || "this employee"} and their related records? This cannot be undone.`)) return;
    await onDeleteEmployee(employeeId);
  };

  const updateEmployee = async (updatedEmployee) => {
    if (!canEdit || !onSaveEmployee || !editingEmployee) return;
    const previousId = editingEmployee.id;
    const nextId = updatedEmployee.id;
    if (employees.some((employee) => employee.id !== previousId && String(employee.id) === String(nextId))) {
      toast("Another employee already uses this ID.", "error");
      return;
    }
    const saved = await onSaveEmployee(previousId, updatedEmployee);
    if (saved) setEditingEmployee(null);
  };

  if (!canEdit) {
    return (
      <Panel title="Employee Directory" className={className}>
        <DataTable rows={employees} columns={employeeColumns} className="employee-records" />
      </Panel>
    );
  }

  return (
    <Panel title="Employee Directory" className={className}>
      {employees.length ? (
        <div className="data-table employee-records">
          <div className="data-head">
            <span>id</span>
            <span>name</span>
            <span>email</span>
            <span>login</span>
            <span>department</span>
            <span>role</span>
            <span>salary</span>
            <span>joining</span>
            <span>birthday</span>
            <span>blood group</span>
            <span>mobile</span>
            <span>alt number</span>
            <span>Aadhaar</span>
            <span>PAN</span>
            <span>UAN</span>
            <span>experience</span>
            <span>qualification</span>
            <span>college</span>
            <span>address</span>
            <span>status</span>
            <span>Aadhaar card</span>
            <span>action</span>
          </div>
          {employees.map((employee) => (
            <div className="data-row" key={employee.id}>
              <span>{employee.id}</span>
              <span>{employee.name}</span>
              <span>{employee.email}</span>
              <span>{roles[employee.accessRole]?.title || "Employee"}</span>
              <span>{employee.department}</span>
              <span>{employee.role}</span>
              <span>{money(employee.salary)}</span>
              <span>{employee.joinedAt || "--"}</span>
              <span>{employee.birthday || "--"}</span>
              <span>{employee.bloodGroup || "--"}</span>
              <span>{employee.mobile || "--"}</span>
              <span>{employee.alternativeNumber || "--"}</span>
              <span>{employee.aadhaar || "--"}</span>
              <span>{employee.pan || "--"}</span>
              <span>{employee.uan || "--"}</span>
              <span>{employee.experience || "--"}</span>
              <span>{employee.qualification || "--"}</span>
              <span>{employee.college || "--"}</span>
              <span>{employee.address || "--"}</span>
              <span>{employee.status}</span>
              <span><EmployeeDocumentLinks document={employee.aadhaarDocument} employeeId={employee.id} /></span>
              <span className="employee-action-buttons">
                <button className="icon-action" type="button" aria-label={`Edit ${employee.name}`} title="Edit employee" onClick={() => setEditingEmployee(employee)}>
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M12 20h9" />
                    <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z" />
                  </svg>
                </button>
                {canDelete ? <button className="icon-action danger" type="button" aria-label={`Delete ${employee.name}`} title="Delete employee" onClick={() => deleteEmployee(employee.id)}>
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M4 7h16" />
                    <path d="M9 7V5h6v2" />
                    <path d="M6 7l1 14h10l1-14" />
                    <path d="M10 11v6" />
                    <path d="M14 11v6" />
                  </svg>
                </button> : null}
              </span>
            </div>
          ))}
        </div>
      ) : <EmptyState>No employees yet.</EmptyState>}
      {editingEmployee ? (
        <EmployeeEditModal
          employee={editingEmployee}
          onClose={() => setEditingEmployee(null)}
          onSave={updateEmployee}
        />
      ) : null}
    </Panel>
  );
}

function EmployeeEditModal({ employee, onClose, onSave }) {
  const [form, setForm] = useState({
    id: employee.id || "",
    name: employee.name || "",
    email: employee.email || "",
    accessRole: employee.accessRole || "employee",
    department: employee.department || "",
    role: employee.role || "",
    salary: employee.salary ?? "",
    joinedAt: employee.joinedAt || "",
    birthday: employee.birthday || "",
    bloodGroup: employee.bloodGroup || "",
    mobile: employee.mobile || "",
    alternativeNumber: employee.alternativeNumber || "",
    aadhaar: employee.aadhaar || "",
    pan: employee.pan || "",
    uan: employee.uan || "",
    experience: employee.experience || "",
    qualification: employee.qualification || "",
    college: employee.college || "",
    address: employee.address || "",
    aadhaarDocument: employee.aadhaarDocument || null,
    status: employee.status || "Active"
  });

  const updateField = (field, value) => {
    setForm((current) => ({ ...current, [field]: value }));
  };

  const handleDocumentUpload = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const document = await readEmployeeDocument(file);
      updateField("aadhaarDocument", document);
    } catch (error) {
      toast(error.message, "error");
      event.target.value = "";
    }
  };

  const submitEdit = (event) => {
    event.preventDefault();
    if (!String(form.id).trim() || !form.name.trim() || !form.email.trim()) {
      toast("Enter employee ID, name, and email.", "error");
      return;
    }

    onSave({
      ...employee,
      id: String(form.id).trim(),
      name: form.name.trim(),
      email: form.email.trim().toLowerCase(),
      accessRole: form.accessRole,
      department: form.department.trim() || "General",
      role: form.role.trim() || "Employee",
      salary: Number(form.salary || 0),
      joinedAt: form.joinedAt.trim(),
      birthday: form.birthday.trim(),
      bloodGroup: form.bloodGroup,
      mobile: form.mobile.trim(),
      alternativeNumber: form.alternativeNumber.trim(),
      aadhaar: form.aadhaar.trim(),
      pan: form.pan.trim(),
      uan: form.uan.trim(),
      experience: form.experience.trim(),
      qualification: form.qualification.trim(),
      college: form.college.trim(),
      address: form.address.trim(),
      aadhaarDocument: form.aadhaarDocument,
      status: form.status || "Active"
    });
  };

  return (
    <div className="receipt-modal-backdrop" role="presentation" onClick={onClose}>
      <section className="receipt-modal employee-edit-modal" role="dialog" aria-modal="true" aria-label="Edit employee profile" onClick={(event) => event.stopPropagation()}>
        <header>
          <div>
            <h2>Edit Employee Profile</h2>
            <p>{employee.email}</p>
          </div>
          <button type="button" className="icon-action" aria-label="Close employee editor" title="Close" onClick={onClose}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M6 6l12 12" />
              <path d="M18 6L6 18" />
            </svg>
          </button>
        </header>
        <form className="form-grid employee-form-grid employee-edit-form" onSubmit={submitEdit}>
          <label>Employee ID<input value={form.id} onChange={(event) => updateField("id", event.target.value)} /></label>
          <label>Name<input value={form.name} onChange={(event) => updateField("name", event.target.value)} /></label>
          <label>Email<input type="email" value={form.email} onChange={(event) => updateField("email", event.target.value)} /></label>
          <label>Dashboard Access<select value={form.accessRole} onChange={(event) => updateField("accessRole", event.target.value)}><option value="employee">Employee</option><option value="hr">HR / Accountant</option><option value="admin">Admin</option></select></label>
          <label>Department<input value={form.department} onChange={(event) => updateField("department", event.target.value)} /></label>
          <label>Role<input value={form.role} onChange={(event) => updateField("role", event.target.value)} /></label>
          <label>Salary<input type="number" min="0" value={form.salary} onChange={(event) => updateField("salary", event.target.value)} /></label>
          <label>Date of Joining<input type="date" value={dateInputValue(form.joinedAt)} onChange={(event) => updateField("joinedAt", event.target.value)} /></label>
          <label>Birthday<input type="date" value={dateInputValue(form.birthday)} onChange={(event) => updateField("birthday", event.target.value)} /></label>
          <label>Blood Group<select value={form.bloodGroup} onChange={(event) => updateField("bloodGroup", event.target.value)}><option value="">Select blood group</option><option value="A+">A+</option><option value="A-">A-</option><option value="B+">B+</option><option value="B-">B-</option><option value="AB+">AB+</option><option value="AB-">AB-</option><option value="O+">O+</option><option value="O-">O-</option></select></label>
          <label>Mobile<input value={form.mobile} onChange={(event) => updateField("mobile", event.target.value)} /></label>
          <label>Alternative Number<input value={form.alternativeNumber} onChange={(event) => updateField("alternativeNumber", event.target.value)} /></label>
          <label>Aadhaar Number<input value={form.aadhaar} onChange={(event) => updateField("aadhaar", event.target.value)} /></label>
          <label>PAN<input value={form.pan} onChange={(event) => updateField("pan", event.target.value)} /></label>
          <label>UAN<input value={form.uan} onChange={(event) => updateField("uan", event.target.value)} /></label>
          <label>Experience<input value={form.experience} onChange={(event) => updateField("experience", event.target.value)} /></label>
          <label>Qualification<input value={form.qualification} onChange={(event) => updateField("qualification", event.target.value)} /></label>
          <label>College<input value={form.college} onChange={(event) => updateField("college", event.target.value)} /></label>
          <label>Status<select value={form.status} onChange={(event) => updateField("status", event.target.value)}><option value="Active">Active</option><option value="Inactive">Inactive</option></select></label>
          <label className="wide-input">Address<textarea value={form.address} onChange={(event) => updateField("address", event.target.value)} /></label>
          <label className="receipt-field wide-input">Aadhaar card document<input type="file" accept={supportedUploadAccept} onChange={handleDocumentUpload} /><small>{form.aadhaarDocument ? form.aadhaarDocument.name : "PNG, JPG, JPEG, or PDF, max 2 MB"}</small></label>
          <div className="modal-form-actions">
            <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
            <button type="submit" className="primary-button">Save Profile</button>
          </div>
        </form>
      </section>
    </div>
  );
}

function LedgerTable({ store, className = "" }) {
  const debitLedger = (store.ledger || []).filter((item) => String(item.type || "Debit").toLowerCase() === "debit");
  return (
    <Panel title="Debit Ledger Records" className={className}>
      <DataTable rows={debitLedger} columns={financeRegisterColumns} />
    </Panel>
  );
}

function LeaveTable({ leaves, title = "Leave Records", onDelete }) {
  const columns = ["id", "employeeName", "type", "duration", "from", "to", "reason", "status"];
  if (onDelete) columns.push({ key: "action", label: "Action", render: (leave) => leave.status === "Pending" ? <button className="icon-action danger" type="button" aria-label="Withdraw leave request" title="Withdraw leave request" onClick={() => onDelete(leave.id)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /><path d="M10 11v5" /><path d="M14 11v5" /></svg></button> : "--" });
  const [selectedMonth, setSelectedMonth] = useState("");
  // A leave belongs to every month its From–To range touches.
  const filteredLeaves = leaves.filter((leave) => isLeaveInMonth(leave, selectedMonth));

  if (!leaves.length) {
    return (
      <Panel title={title} className="full-row-panel">
        <EmptyState>No records yet.</EmptyState>
      </Panel>
    );
  }

  return (
    <Panel title={title} className="full-row-panel">
      <div className="table-filter-bar">
        <label>Month<input type="month" value={selectedMonth} onChange={(event) => setSelectedMonth(event.target.value)} /></label>
        <button type="button" className="secondary-button" onClick={() => setSelectedMonth("")} disabled={!selectedMonth}>Clear</button>
      </div>
      {filteredLeaves.length
        ? <DataTable rows={filteredLeaves} columns={columns} className={onDelete ? "leave-records" : ""} />
        : <EmptyState>No leave records in {attendanceMonthLabel(selectedMonth)}.</EmptyState>}
    </Panel>
  );
}

function isLeaveInMonth(leave, month) {
  if (!month) return true;
  const start = dateInputValue(leave.from || leave.appliedAt).slice(0, 7);
  const end = dateInputValue(leave.to || leave.from || leave.appliedAt).slice(0, 7);
  if (!start) return false;
  return start <= month && month <= (end || start);
}

function ExpenseTable({ expenses, title = "Expense Records", className = "" }) {
  const [receiptPreview, setReceiptPreview] = useState(null);
  const [selectedMonth, setSelectedMonth] = useState("");
  const [selectedDate, setSelectedDate] = useState("");
  const filteredExpenses = expenses.filter((expense) => (
    isSameRecordMonth(expense.date || expense.submittedAt, selectedMonth) &&
    isSameRecordDate(expense.date || expense.submittedAt, selectedDate)
  ));

  if (!expenses.length) {
    return (
      <Panel title={title} className={className}>
        <EmptyState>No records yet.</EmptyState>
      </Panel>
    );
  }

  return (
    <Panel title={title} className={className}>
      <div className="table-filter-bar">
        <label>Month<input type="month" value={selectedMonth} onChange={(event) => setSelectedMonth(event.target.value)} /></label>
        <label>Date<input type="date" value={selectedDate} onChange={(event) => setSelectedDate(event.target.value)} /></label>
        <button type="button" className="secondary-button" onClick={() => { setSelectedMonth(""); setSelectedDate(""); }}>Clear</button>
      </div>
      {filteredExpenses.length ? (
        <div className="data-table expense-records">
          <div className="data-head">
            <span>id</span>
            <span>employee</span>
            <span>category</span>
            <span>date</span>
            <span>amount</span>
            <span>notes</span>
            <span>receipt</span>
            <span>status</span>
          </div>
          {filteredExpenses.map((expense) => (
            <div className="data-row" key={expense.id}>
              <span>{expense.id}</span>
              <span>{expense.employeeName}</span>
              <span>{expense.category}</span>
              <span>{expense.date || expense.submittedAt || "--"}</span>
              <span>{money(expense.amount)}</span>
              <span>{expense.notes || "--"}</span>
              <span>{expense.receipt ? <button type="button" className="table-action" onClick={() => setReceiptPreview({ receipt: expense.receipt, ownerId: expense.id })}>View Receipt</button> : "--"}</span>
              <span><Status status={expense.status} /></span>
            </div>
          ))}
        </div>
      ) : <EmptyState>No records match the selected date filters.</EmptyState>}
      {receiptPreview && (
        <ReceiptPreviewModal receipt={receiptPreview.receipt} ownerId={receiptPreview.ownerId} onClose={() => setReceiptPreview(null)} />
      )}
    </Panel>
  );
}

// Loads a file that the server keeps out of the portal lists ({ stored: true }).
function useAttachmentFile(file, kind, ownerId) {
  const [loaded, setLoaded] = useState(file?.dataUrl || file?.url ? file : null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (file?.dataUrl || file?.url) {
      setLoaded(file);
      return undefined;
    }
    if (!file?.stored || !ownerId) return undefined;
    let cancelled = false;
    apiJson(`/api/attachments/${kind}/${encodeURIComponent(ownerId)}`, { silent: true })
      .then((payload) => { if (!cancelled) setLoaded({ ...file, ...payload }); })
      .catch((loadError) => { if (!cancelled) setError(loadError.message || "The file could not be loaded."); });
    return () => { cancelled = true; };
  }, [file, kind, ownerId]);
  return { file: loaded, error, source: loaded?.dataUrl || loaded?.url || "" };
}

function ReceiptPreviewModal({ receipt: receiptRecord, ownerId, onClose }) {
  const { file: loadedReceipt, error: loadError, source } = useAttachmentFile(receiptRecord, "expense", ownerId);
  const receipt = loadedReceipt || receiptRecord;
  const isPdf = receipt.type === "application/pdf" || receipt.name?.toLowerCase().endsWith(".pdf");

  return (
    <div className="receipt-modal-backdrop" role="presentation" onClick={onClose}>
      <section className="receipt-modal" role="dialog" aria-modal="true" aria-label="Receipt preview" onClick={(event) => event.stopPropagation()}>
        <header>
          <div>
            <h2>Receipt Preview</h2>
            <p>{receipt.name || "Uploaded receipt"}</p>
          </div>
          <button type="button" className="icon-action" aria-label="Close receipt preview" title="Close" onClick={onClose}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M6 6l12 12" />
              <path d="M18 6L6 18" />
            </svg>
          </button>
        </header>
        <div className="receipt-preview-frame">
          {!source ? (
            loadError || !receiptRecord?.stored
              ? <p className="empty-note">{loadError || "Receipt data is unavailable for this record."}</p>
              : <PageLoader label="Loading receipt…" />
          ) : isPdf ? (
            <iframe title={receipt.name || "Receipt PDF"} src={source} />
          ) : (
            <img src={source} alt={receipt.name || "Receipt"} />
          )}
        </div>
        {source && (
          <a className="secondary-button receipt-download-link" href={source} download={receipt.name || "receipt"} target="_blank" rel="noreferrer">
            Download Receipt
          </a>
        )}
      </section>
    </div>
  );
}

function AttendanceTable({ attendance, employees = [], title = "Attendance Records", className = "", canEdit = false, showReports = true, onSaveAttendance, onDeleteAttendance }) {
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [employeeName, setEmployeeName] = useState("");
  const [editingAttendance, setEditingAttendance] = useState(null);
  const normalizedAttendance = attendance.map((record) => normalizeAttendanceEmployee(record, employees));
  const employeeNames = [...new Set([
    ...employees.map((employee) => employee.name).filter(Boolean),
    ...normalizedAttendance.map((record) => record.employeeName).filter(Boolean)
  ])].sort((a, b) => a.localeCompare(b));
  const filteredAttendance = normalizedAttendance.filter((record) => (
    (!fromDate && !toDate ? true : isWithinDateRange(record.date, fromDate, toDate))
    && (!employeeName || record.employeeName === employeeName)
  ));
  const attendanceRows = filteredAttendance;
  const weeklyRows = showReports ? buildAttendanceReportRows(attendanceRows, "weekly") : [];
  const monthlyRows = showReports ? buildAttendanceReportRows(attendanceRows, "monthly") : [];

  const saveAttendanceEdit = async (updatedRecord) => {
    if (!onSaveAttendance) return;
    const normalizedRecord = normalizeAttendanceEmployee(updatedRecord, employees);
    const saved = await onSaveAttendance((current) => ({
      ...current,
      attendance: (current.attendance || []).map((record) => (
        record.id === normalizedRecord.id ? normalizedRecord : record
      ))
    }), normalizedRecord);
    if (saved !== false) {
      setEditingAttendance(null);
      toast("Attendance updated.");
    }
  };

  const deleteAttendanceRecord = async (record) => {
    if (!onDeleteAttendance || !record?.id) return;
    const confirmed = window.confirm(`Delete attendance record for ${record.employeeName || "this employee"} on ${record.date || "this date"}?`);
    if (!confirmed) return;
    await onDeleteAttendance(record.id);
  };

  return (
    <Panel title={title} className={className}>
      <div className="table-filter-bar">
        <label>Name<select value={employeeName} onChange={(event) => setEmployeeName(event.target.value)}>
          <option value="">All employees</option>
          {employeeNames.map((name) => <option key={name} value={name}>{name}</option>)}
        </select></label>
        <label>From<input type="date" value={fromDate} onChange={(event) => setFromDate(event.target.value)} /></label>
        <label>To<input type="date" value={toDate} onChange={(event) => setToDate(event.target.value)} /></label>
        <button type="button" className="secondary-button" onClick={() => { setEmployeeName(""); setFromDate(""); setToDate(""); }}>Clear</button>
      </div>
      {showReports && (
        <div className="attendance-report-grid">
          <div className="attendance-report-card">
            <h3>Weekly Report</h3>
            <DataTable rows={weeklyRows} columns={["employeeName", "period", "records", "checkedIn", "checkedOut", "workFromHome"]} />
          </div>
          <div className="attendance-report-card">
            <h3>Monthly Report</h3>
            <DataTable rows={monthlyRows} columns={["employeeName", "period", "records", "checkedIn", "checkedOut", "workFromHome"]} />
          </div>
        </div>
      )}
      {canEdit ? (
        <div className="data-table attendance-records editable-attendance-records">
          <div className="data-head">
            <span>EmployeeId</span>
            <span>EmployeeName</span>
            <span>Date</span>
            <span>Status</span>
            <span>CheckIn</span>
            <span>CheckOut</span>
            <span>Action</span>
          </div>
          {attendanceRows.length ? attendanceRows.map((record, index) => (
            <div className="data-row" key={record.id || index}>
              <span>{record.employeeId || "--"}</span>
              <span>{record.employeeName || "--"}</span>
              <span>{record.date || "--"}</span>
              <span>{record.status || "--"}</span>
              <span>{record.checkIn || "--"}</span>
              <span>{record.checkOut || "--"}</span>
              <span className="employee-action-buttons">
                <button className="icon-action" type="button" aria-label={`Edit attendance for ${record.employeeName}`} title="Edit attendance" onClick={() => setEditingAttendance(record)}>
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M12 20h9" />
                    <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z" />
                  </svg>
                </button>
                <button className="icon-action danger" type="button" aria-label={`Delete attendance for ${record.employeeName}`} title="Delete attendance" onClick={() => deleteAttendanceRecord(record)}>
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M3 6h18" />
                    <path d="M8 6V4h8v2" />
                    <path d="M19 6l-1 14H6L5 6" />
                    <path d="M10 11v5" />
                    <path d="M14 11v5" />
                  </svg>
                </button>
              </span>
            </div>
          )) : <EmptyState>No records yet.</EmptyState>}
        </div>
      ) : (
        <DataTable rows={attendanceRows} columns={["employeeId", "employeeName", "date", "status", "checkIn", "checkOut"]} className="attendance-records" />
      )}
      {editingAttendance ? (
        <AttendanceEditModal
          record={editingAttendance}
          employees={employees}
          onClose={() => setEditingAttendance(null)}
          onSave={saveAttendanceEdit}
        />
      ) : null}
    </Panel>
  );
}

function AttendanceEditModal({ record, employees, onClose, onSave }) {
  const [form, setForm] = useState({
    employeeId: record.employeeId || "",
    employeeName: record.employeeName || "",
    userEmail: record.userEmail || "",
    date: record.date || "",
    status: record.status || "Checked In",
    checkIn: record.checkIn || "",
    checkOut: record.checkOut || ""
  });

  const updateField = (field, value) => {
    setForm((current) => ({ ...current, [field]: value }));
  };

  const selectEmployee = (employeeId) => {
    const employee = employees.find((item) => item.id === employeeId);
    setForm((current) => ({
      ...current,
      employeeId,
      employeeName: employee?.name || current.employeeName,
      userEmail: employee?.email || current.userEmail
    }));
  };

  const submitEdit = (event) => {
    event.preventDefault();
    if (!String(form.employeeId).trim() || !form.employeeName.trim() || !form.date) {
      toast("Employee, name, and date are required.", "error");
      return;
    }

    onSave({
      ...record,
      employeeId: String(form.employeeId).trim(),
      employeeName: form.employeeName.trim(),
      userEmail: form.userEmail || record.userEmail || "",
      date: form.date,
      status: form.status,
      checkIn: form.checkIn.trim(),
      checkOut: form.checkOut.trim()
    });
  };

  return (
    <div className="receipt-modal-backdrop" role="presentation" onClick={onClose}>
      <section className="receipt-modal login-edit-modal" role="dialog" aria-modal="true" aria-label="Edit attendance" onClick={(event) => event.stopPropagation()}>
        <header>
          <div>
            <h2>Edit Attendance</h2>
            <p>{record.employeeName}</p>
          </div>
          <button type="button" className="icon-action" aria-label="Close attendance editor" title="Close" onClick={onClose}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M6 6l12 12" />
              <path d="M18 6L6 18" />
            </svg>
          </button>
        </header>
        <form className="form-grid employee-edit-form" onSubmit={submitEdit}>
          <label>Employee<select value={form.employeeId} onChange={(event) => selectEmployee(event.target.value)}>
            <option value={form.employeeId}>{form.employeeName || form.employeeId}</option>
            {employees
              .filter((employee) => employee.id !== form.employeeId)
              .map((employee) => <option key={employee.id} value={employee.id}>{employee.name}</option>)}
          </select></label>
          <label>Employee Name<input value={form.employeeName} onChange={(event) => updateField("employeeName", event.target.value)} /></label>
          <label>Date<input type="date" value={dateInputValue(form.date)} onChange={(event) => updateField("date", event.target.value)} /></label>
          <label>Status<select value={form.status} onChange={(event) => updateField("status", event.target.value)}>
            <option value="Checked In">Checked In</option>
            <option value="Checked Out">Checked Out</option>
            <option value="Work From Home">Work From Home</option>
          </select></label>
          <label>Check In<input type="time" value={form.checkIn} onChange={(event) => updateField("checkIn", event.target.value)} /></label>
          <label>Check Out<input type="time" value={form.checkOut} onChange={(event) => updateField("checkOut", event.target.value)} /></label>
          <div className="modal-form-actions">
            <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
            <button type="submit" className="primary-button">Save Attendance</button>
          </div>
        </form>
      </section>
    </div>
  );
}

function getWeekReportPeriod(date) {
  const start = new Date(date);
  const mondayOffset = (start.getDay() + 6) % 7;
  start.setDate(start.getDate() - mondayOffset);
  const end = new Date(start);
  end.setDate(start.getDate() + 6);
  return `${dateInputValue(start)} to ${dateInputValue(end)}`;
}

function buildAttendanceReportRows(records, periodType) {
  const groups = new Map();

  for (const record of records) {
    const date = parseRecordDate(record.date);
    if (!date) continue;
    const period = periodType === "weekly"
      ? getWeekReportPeriod(date)
      : dateInputValue(date).slice(0, 7);
    const key = `${record.employeeName || "Unknown"}|${period}`;
    const current = groups.get(key) || {
      id: key,
      employeeName: record.employeeName || "Unknown",
      period,
      records: 0,
      checkedIn: 0,
      checkedOut: 0,
      workFromHome: 0
    };
    const status = String(record.status || "").toLowerCase();
    current.records += 1;
    if (status.includes("work from home")) current.workFromHome += 1;
    else if (status.includes("checked out")) current.checkedOut += 1;
    else current.checkedIn += 1;
    groups.set(key, current);
  }

  return [...groups.values()].sort((first, second) => (
    second.period.localeCompare(first.period) || first.employeeName.localeCompare(second.employeeName)
  ));
}

function attendanceMonthLabel(month) {
  if (!/^\d{4}-\d{2}$/.test(String(month || ""))) return "Selected Month";
  return new Date(`${month}-01T12:00:00`).toLocaleDateString("en-IN", { month: "long", year: "numeric" });
}

function attendanceMonthDates(month) {
  const [year, monthNumber] = String(month || "").split("-").map(Number);
  if (!year || !monthNumber) return [];
  const days = new Date(year, monthNumber, 0).getDate();
  return Array.from({ length: days }, (_, index) => `${year}-${String(monthNumber).padStart(2, "0")}-${String(index + 1).padStart(2, "0")}`);
}

function leaveDaysInAttendanceMonth(leave, month) {
  const monthDates = new Set(attendanceMonthDates(month));
  const start = dateInputValue(leave.from || leave.appliedAt);
  const end = dateInputValue(leave.to || leave.from || leave.appliedAt);
  if (!start || !end) return 0;
  const cursor = new Date(`${start}T12:00:00`);
  const finish = new Date(`${end}T12:00:00`);
  let days = 0;
  while (cursor <= finish) {
    if (monthDates.has(dateInputValue(cursor))) days += 1;
    cursor.setDate(cursor.getDate() + 1);
  }
  // A half-day leave counts half a day for every date it covers.
  return String(leave.duration || "").toLowerCase().includes("half") ? days * 0.5 : days;
}

function buildMonthlyAttendancePayrollRows(employees = [], attendance = [], leaves = [], month) {
  const monthDates = attendanceMonthDates(month);
  const monthDateSet = new Set(monthDates);
  const employeeById = new Map((employees || []).map((employee) => [String(employee.id), employee]));
  const employeeIds = new Set((employees || []).filter((employee) => employee.status !== "Inactive").map((employee) => String(employee.id)));
  for (const record of attendance || []) if (monthDateSet.has(dateInputValue(record.date)) && record.employeeId) employeeIds.add(String(record.employeeId));
  for (const leave of leaves || []) if (leave.status === "Approved" && leave.employeeId && leaveDaysInAttendanceMonth(leave, month)) employeeIds.add(String(leave.employeeId));

  return [...employeeIds].map((employeeId) => {
    const employee = employeeById.get(employeeId) || {};
    const attendanceDates = new Set((attendance || [])
      .filter((record) => String(record.employeeId) === employeeId && monthDateSet.has(dateInputValue(record.date)))
      .map((record) => dateInputValue(record.date)));
    const workFromHomeDays = new Set((attendance || [])
      .filter((record) => String(record.employeeId) === employeeId && monthDateSet.has(dateInputValue(record.date)) && String(record.status || "").toLowerCase().includes("work from home"))
      .map((record) => dateInputValue(record.date)));
    const approvedLeaves = (leaves || []).filter((leave) => String(leave.employeeId) === employeeId && leave.status === "Approved" && leaveDaysInAttendanceMonth(leave, month));
    const leaveDays = approvedLeaves.reduce((sum, leave) => sum + leaveDaysInAttendanceMonth(leave, month), 0);
    const attendanceDays = attendanceDates.size;
    const payrollDays = Math.min(monthDates.length, attendanceDays + leaveDays);
    return {
      id: employeeId,
      employeeName: employee.name || (attendance || []).find((record) => String(record.employeeId) === employeeId)?.employeeName || "Unknown Employee",
      department: employee.department || "General",
      monthlySalary: Number(employee.salary || 0),
      calendarDays: monthDates.length,
      attendanceDays,
      workFromHomeDays: workFromHomeDays.size,
      approvedLeaveDays: leaveDays,
      payrollDays,
      unrecordedDays: Math.max(0, monthDates.length - payrollDays)
    };
  }).sort((first, second) => first.employeeName.localeCompare(second.employeeName));
}

function MonthlyAttendancePayrollReport({ employees, attendance, leaves }) {
  const [month, setMonth] = useState(today().slice(0, 7));
  const rows = buildMonthlyAttendancePayrollRows(employees, attendance.map((record) => normalizeAttendanceEmployee(record, employees)), leaves, month);
  const leaveDetails = leaves.filter((leave) => leave.status === "Approved" && leaveDaysInAttendanceMonth(leave, month));
  const downloadPdf = () => {
    const pdf = new jsPDF({ orientation: "landscape", unit: "mm", format: "a4" });
    const pageWidth = pdf.internal.pageSize.getWidth();
    const pageHeight = pdf.internal.pageSize.getHeight();
    let y = 16;
    const drawHeader = () => {
      pdf.setFillColor(11, 11, 12);
      pdf.rect(0, 0, pageWidth, 10, "F");
      pdf.setFillColor(212, 166, 42);
      pdf.rect(0, 10, pageWidth, 0.8, "F");
      pdf.setTextColor(24, 33, 47);
      pdf.setFont("helvetica", "bold");
      pdf.setFontSize(16);
      pdf.text(COMPANY_DISPLAY_NAME, 14, y);
      pdf.setFontSize(12);
      pdf.text("Monthly Attendance & Leave Report", 14, y + 7);
      pdf.setFont("helvetica", "normal");
      pdf.setFontSize(9);
      pdf.text(`${attendanceMonthLabel(month)} • Generated ${new Date().toLocaleDateString("en-IN")}`, 14, y + 13);
      y += 22;
    };
    const drawTableHeader = () => {
      pdf.setFillColor(232, 239, 249);
      pdf.rect(14, y - 5, pageWidth - 28, 7, "F");
      pdf.setTextColor(24, 33, 47);
      pdf.setFont("helvetica", "bold");
      pdf.setFontSize(7.5);
      ["Employee", "Salary", "Attend.", "WFH", "Approved leave", "Payroll days", "Unrecorded"].forEach((label, index) => {
        const positions = [16, 100, 129, 146, 161, 194, 222];
        pdf.text(label, positions[index], y);
      });
      pdf.setFont("helvetica", "normal");
      y += 7;
    };
    drawHeader();
    drawTableHeader();
    rows.forEach((row) => {
      if (y > pageHeight - 20) {
        pdf.addPage();
        y = 16;
        drawHeader();
        drawTableHeader();
      }
      pdf.setFontSize(8);
      pdf.text(String(row.employeeName).slice(0, 38), 16, y);
      pdf.text(moneyInr(row.monthlySalary), 100, y, { align: "right" });
      pdf.text(String(row.attendanceDays), 134, y, { align: "center" });
      pdf.text(String(row.workFromHomeDays), 150, y, { align: "center" });
      pdf.text(String(row.approvedLeaveDays), 177, y, { align: "center" });
      pdf.text(`${row.payrollDays}/${row.calendarDays}`, 204, y, { align: "center" });
      pdf.text(String(row.unrecordedDays), 232, y, { align: "center" });
      y += 6;
    });
    if (leaveDetails.length) {
      if (y > pageHeight - 35) { pdf.addPage(); y = 16; }
      y += 5;
      pdf.setFont("helvetica", "bold");
      pdf.setFontSize(10);
      pdf.text("Approved leave included in this report", 14, y);
      y += 6;
      pdf.setFont("helvetica", "normal");
      pdf.setFontSize(8);
      leaveDetails.forEach((leave) => {
        if (y > pageHeight - 14) { pdf.addPage(); y = 16; }
        const name = employees.find((employee) => String(employee.id) === String(leave.employeeId))?.name || leave.employeeName || "Employee";
        pdf.text(`${name} — ${leave.type || "Leave"} (${leave.duration || "Full day"}), ${billDate(leave.from)} to ${billDate(leave.to || leave.from)}: ${leave.reason || "--"}`.slice(0, 180), 14, y);
        y += 5;
      });
    }
    pdf.setFontSize(7);
    pdf.setTextColor(95, 108, 125);
    pdf.text("Attendance and approved leave summary for payroll review. Salary values are reference amounts and do not change payslips.", 14, pageHeight - 8);
    pdf.save(`attendance-leave-report-${month}.pdf`);
  };

  return (
    <Panel title="Monthly Attendance & Leave Report" className="full-row-panel">
      <div className="table-filter-bar">
        <label>Salary month<input type="month" value={month} onChange={(event) => setMonth(event.target.value)} /></label>
        <button type="button" className="primary-button" onClick={downloadPdf}>Download PDF</button>
      </div>
      <p className="empty-note">Includes approved leave for the selected month. Salary amounts are shown for payroll review and do not modify payslips.</p>
      <div className="data-table attendance-payroll-report">
        <div className="data-head"><span>Employee</span><span>Monthly Salary</span><span>Attendance</span><span>WFH</span><span>Approved Leave</span><span>Payroll Days</span><span>Unrecorded</span></div>
        {rows.length ? rows.map((row) => <div className="data-row" key={row.id}><span>{row.employeeName}<small>{row.department}</small></span><span>{moneyInr(row.monthlySalary)}</span><span>{row.attendanceDays}</span><span>{row.workFromHomeDays}</span><span>{row.approvedLeaveDays}</span><span>{row.payrollDays}/{row.calendarDays}</span><span>{row.unrecordedDays}</span></div>) : <EmptyState>No employees or attendance records found for this month.</EmptyState>}
      </div>
    </Panel>
  );
}

function getTotals(rows) {
  return rows.reduce((summary, item) => {
    if (item.source === "Expense" && item.status !== "Approved") return summary;
    summary[item.type.toLowerCase()] += Number(item.amount);
    return summary;
  }, { credit: 0, debit: 0 });
}

function formatCashbookDate(value) {
  const date = parseRecordDate(value);
  if (!date) return value || "--";
  return date.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

function cashbookMonthLabel(value) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(value || ""))) return value || "";
  return new Date(`${value}-01T12:00:00`).toLocaleDateString("en-IN", { month: "long", year: "numeric" });
}

function buildCashbookRows(store) {
  return (store.ledger || [])
    .filter((item) => item.cashbook || item.source === "Cashbook")
    .map((item) => {
      const type = String(item.type || "Credit").toLowerCase();
      const amount = Number(item.amount || 0);
      return {
        id: item.id,
        date: item.date,
        time: item.time || "--",
        paymentMode: item.paymentMode || item.changeMode || "Cash",
        description: item.note || item.narration || item.category || "--",
        out: type === "debit" ? amount : "",
        in: type === "credit" ? amount : "",
        amount,
        type,
        createdBy: item.createdBy || "--",
        receipt: item.receipt,
        receiptName: item.receipt?.name || "--"
      };
    })
    .sort((a, b) => {
      const first = `${a.date || ""} ${a.time || ""}`;
      const second = `${b.date || ""} ${b.time || ""}`;
      return second.localeCompare(first);
    });
}

function cashbookBalance(rows) {
  return rows.reduce((sum, row) => sum + Number(row.in || 0) - Number(row.out || 0), 0);
}

function CashbookEntryModal({ entryMode, selectedDate, onClose, onSave }) {
  const [form, setForm] = useState({ amount: "", description: "", mode: "Cash", date: selectedDate || today() });
  const [receipt, setReceipt] = useState(null);
  const [receiptError, setReceiptError] = useState("");
  const isOut = entryMode === "out";

  const handleReceiptUpload = async (event) => {
    const file = event.target.files?.[0];
    setReceiptError("");
    if (!file) {
      setReceipt(null);
      return;
    }
    if (!isSupportedUploadFile(file)) {
      setReceiptError("Upload a PNG, JPG, JPEG, or PDF bill.");
      toast("Upload a PNG, JPG, JPEG, or PDF bill.", "error");
      event.target.value = "";
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setReceiptError("Bill must be 2 MB or smaller for web storage.");
      toast("Bill must be 2 MB or smaller.", "error");
      event.target.value = "";
      return;
    }
    try {
      setReceipt({ name: file.name, type: file.type, size: file.size, dataUrl: await fileToDataUrl(file) });
      toast("Bill uploaded.");
    } catch {
      setReceiptError("Could not read this bill. Please try another file.");
      toast("Could not read this bill.", "error");
    }
  };

  const submitEntry = (event) => {
    event.preventDefault();
    const saved = onSave({
      amount: form.amount,
      description: form.description,
      mode: form.mode,
      date: form.date,
      receipt
    });
    if (saved) {
      setForm({ amount: "", description: "", mode: "Cash", date: selectedDate || today() });
      setReceipt(null);
      setReceiptError("");
    }
  };

  return (
    <div className="receipt-modal-backdrop cashbook-modal-backdrop" role="presentation" onClick={onClose}>
      <section className="receipt-modal login-edit-modal cashbook-entry-modal" role="dialog" aria-modal="true" aria-label={`${isOut ? "Out" : "In"} cashbook entry`} onClick={(event) => event.stopPropagation()}>
        <header>
          <div>
            <h2 className={isOut ? "cashbook-out-title" : "cashbook-in-title"}>{isOut ? "Out Entry" : "In Entry"}</h2>
          </div>
          <button type="button" className="icon-action" aria-label="Close cashbook entry" title="Close" onClick={onClose}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M6 6l12 12" />
              <path d="M18 6L6 18" />
            </svg>
          </button>
        </header>
        <form className="cashbook-entry-form" onSubmit={submitEntry}>
          <label>Amount<input type="number" min="0" step="0.01" placeholder="Enter Amount" value={form.amount} onChange={(event) => setForm({ ...form, amount: event.target.value })} /></label>
          <label>Description<textarea placeholder="Enter Details (Item Name, Bill No, Quantity, etc)" value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} /></label>
          <fieldset className="cashbook-payment-options">
            <legend>Payment Mode</legend>
            <label><input type="radio" name="paymentMode" value="Cash" checked={form.mode === "Cash"} onChange={(event) => setForm({ ...form, mode: event.target.value })} /> Cash</label>
            <label><input type="radio" name="paymentMode" value="Online" checked={form.mode === "Online"} onChange={(event) => setForm({ ...form, mode: event.target.value })} /> Online</label>
          </fieldset>
          <label>Date<input type="date" value={dateInputValue(form.date)} onChange={(event) => setForm({ ...form, date: event.target.value })} /></label>
          <label className="receipt-field cashbook-bill-field">
            <span>Attach Bill</span>
            <input type="file" accept={supportedUploadAccept} onChange={handleReceiptUpload} />
            <small>{receipt ? receipt.name : "PNG, JPG, or PDF up to 2 MB"}</small>
            {receiptError && <em>{receiptError}</em>}
          </label>
          <div className="modal-form-actions">
            <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
            <button type="submit" className="primary-button">{isOut ? "Save Out Entry" : "Save In Entry"}</button>
          </div>
        </form>
      </section>
    </div>
  );
}

function FinancePanel({ store, commit, canManage = false, canExport = false, className = "" }) {
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [editingFinance, setEditingFinance] = useState(null);
  const financeRows = buildFinanceRows(store);
  const totals = getTotals(financeRows);
  const approvedExpenses = (store.expenses || []).filter((item) => item.status === "Approved").reduce((sum, item) => sum + Number(item.amount || 0), 0);
  const pendingExpenses = (store.expenses || []).filter((item) => item.status === "Pending").reduce((sum, item) => sum + Number(item.amount || 0), 0);
  const adminHrExpenses = (store.expenses || []).filter((item) => item.status === "Approved" && item.createdBy !== "Employee").reduce((sum, item) => sum + Number(item.amount || 0), 0);
  const filteredFinanceRows = financeRows.filter((row) => (
    !fromDate && !toDate ? true : isWithinDateRange(row.date, fromDate, toDate)
  ));

  const downloadPeriodReport = (period) => {
    const periodFinanceRows = financeRows.filter((row) => isWithinPeriod(row.date, period));
    downloadFinanceRegisterExcel(`prontotech-${period}-finance-register.xls`, periodFinanceRows);
  };

  const downloadRangeReport = () => {
    if (!fromDate && !toDate) {
      toast("Select From or To date before downloading selected days.", "error");
      return;
    }
    const rangeLabel = `${fromDate || "start"}-to-${toDate || "today"}`;
    downloadFinanceRegisterExcel(`prontotech-finance-register-${rangeLabel}.xls`, filteredFinanceRows);
  };

  const deleteFinanceRecord = async (row) => {
    const confirmed = window.confirm(`Delete finance record for ${row.ledgerName || row.itemName || row.date || "this entry"}?`);
    if (!confirmed) return;
    const saved = await commit((current) => ({
      ...current,
      ledger: (current.ledger || []).filter((item) => item.id !== row.id),
      expenses: (current.expenses || []).filter((expense) => (
        row.sourceExpenseId ? expense.id !== row.sourceExpenseId : row.source === "Expense" ? expense.id !== row.id : true
      ))
    }));
    if (saved) toast("Finance record deleted.");
  };

  const saveFinanceRecord = async (updatedRow) => {
    const amount = Number(updatedRow.ledgerAmount || updatedRow.itemAmount || 0);
    const saved = await commit((current) => ({
      ...current,
      ledger: (current.ledger || []).map((item) => (
        item.id === updatedRow.id ? {
          ...item,
          date: updatedRow.date,
          account: updatedRow.ledgerName,
          category: updatedRow.itemName,
          amount,
          note: updatedRow.narration,
          buyerSupplierPincode: updatedRow.buyerSupplierPincode,
          ledgerName: updatedRow.ledgerName,
          ledgerAmount: amount,
          ledgerAmountDrCr: updatedRow.ledgerAmountDrCr,
          itemName: updatedRow.itemName,
          billedQuantity: updatedRow.billedQuantity,
          itemRate: updatedRow.itemRate,
          itemRatePer: updatedRow.itemRatePer,
          itemAmount: Number(updatedRow.itemAmount || amount),
          changeMode: updatedRow.changeMode,
          narration: updatedRow.narration
        } : item
      )),
      expenses: (current.expenses || []).map((expense) => (
        expense.id === updatedRow.sourceExpenseId || (updatedRow.source === "Expense" && expense.id === updatedRow.id) ? {
          ...expense,
          date: updatedRow.date,
          category: updatedRow.itemName || expense.category,
          amount,
          notes: updatedRow.narration,
          buyerSupplierPincode: updatedRow.buyerSupplierPincode,
          ledgerName: updatedRow.ledgerName,
          ledgerAmount: amount,
          ledgerAmountDrCr: updatedRow.ledgerAmountDrCr,
          itemName: updatedRow.itemName,
          billedQuantity: updatedRow.billedQuantity,
          itemRate: updatedRow.itemRate,
          itemRatePer: updatedRow.itemRatePer,
          itemAmount: Number(updatedRow.itemAmount || amount),
          changeMode: updatedRow.changeMode,
          narration: updatedRow.narration
        } : expense
      ))
    }));
    if (!saved) return;
    setEditingFinance(null);
    toast("Finance record updated.");
  };

  return (
    <Panel title="Debit Finance Register" className={className}>
      <div className="finance-summary">
        <Metric label="Debit" value={money(totals.debit)} />
        <Metric label="Approved Expenses" value={money(approvedExpenses)} />
        <Metric label="Pending Expenses" value={money(pendingExpenses)} />
        <Metric label="Admin / HR Expenses" value={money(adminHrExpenses)} />
        <Metric label="Finance Rows" value={financeRows.length} />
      </div>
      <div className="finance-export-actions">
        <button className="secondary-button" onClick={() => downloadPeriodReport("weekly")}>Weekly Excel</button>
        <button className="secondary-button" onClick={() => downloadPeriodReport("monthly")}>Monthly Excel</button>
        <button className="secondary-button" onClick={() => downloadPeriodReport("yearly")}>Yearly Excel</button>
      </div>
      <div className="table-filter-bar finance-date-filter">
        <label>From<input type="date" value={fromDate} onChange={(event) => setFromDate(event.target.value)} /></label>
        <label>To<input type="date" value={toDate} onChange={(event) => setToDate(event.target.value)} /></label>
        <button type="button" className="secondary-button" onClick={() => { setFromDate(""); setToDate(""); }}>Clear</button>
        <button type="button" className="secondary-button" onClick={downloadRangeReport}>Download Selected Days</button>
      </div>
      {canManage ? (
        <FinanceRegisterTable rows={filteredFinanceRows} onEdit={setEditingFinance} onDelete={deleteFinanceRecord} />
      ) : (
        <DataTable rows={filteredFinanceRows} columns={financeExportColumns} />
      )}
      {editingFinance ? (
        <FinanceEditModal record={editingFinance} onClose={() => setEditingFinance(null)} onSave={saveFinanceRecord} />
      ) : null}
    </Panel>
  );
}

function FinanceRegisterTable({ rows, onEdit, onDelete }) {
  const columns = [...financeExportColumns, { key: "action", label: "Action" }];
  if (!rows.length) return <EmptyState>No records yet.</EmptyState>;

  return (
    <div className="data-table finance-records">
      <div className="data-head" style={{ gridTemplateColumns: `repeat(${columns.length}, minmax(130px, 1fr))` }}>
        {columns.map((column) => <span key={columnKey(column)}>{columnLabel(column)}</span>)}
      </div>
      {rows.map((row, index) => (
        <div className="data-row" key={row.id || index} style={{ gridTemplateColumns: `repeat(${columns.length}, minmax(130px, 1fr))` }}>
          {financeExportColumns.map((column) => {
            const key = columnKey(column);
            const value = row[key];
            return <span key={key}>{isCurrencyColumn(column) ? (value === "" || value === null || value === undefined ? "--" : money(value)) : value || "--"}</span>;
          })}
          <span className="employee-action-buttons">
            <button className="icon-action" type="button" aria-label="Edit finance record" title="Edit finance record" onClick={() => onEdit(row)}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 20h9" />
                <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z" />
              </svg>
            </button>
            <button className="icon-action danger" type="button" aria-label="Delete finance record" title="Delete finance record" onClick={() => onDelete(row)}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M3 6h18" />
                <path d="M8 6V4h8v2" />
                <path d="M19 6l-1 14H6L5 6" />
                <path d="M10 11v5" />
                <path d="M14 11v5" />
              </svg>
            </button>
          </span>
        </div>
      ))}
    </div>
  );
}

function FinanceEditModal({ record, onClose, onSave }) {
  const [form, setForm] = useState({
    ...record,
    date: record.date || "",
    buyerSupplierPincode: record.buyerSupplierPincode || "",
    ledgerName: record.ledgerName || "",
    ledgerAmount: record.ledgerAmount || "",
    ledgerAmountDrCr: record.ledgerAmountDrCr || "Dr",
    itemName: record.itemName || "",
    billedQuantity: record.billedQuantity || "",
    itemRate: record.itemRate || "",
    itemRatePer: record.itemRatePer || "",
    itemAmount: record.itemAmount || "",
    changeMode: record.changeMode || "",
    narration: record.narration || ""
  });

  const updateField = (field, value) => {
    setForm((current) => ({ ...current, [field]: value }));
  };

  const submitEdit = (event) => {
    event.preventDefault();
    if (!String(form.ledgerName || "").trim() || !Number(form.ledgerAmount || form.itemAmount || 0)) {
      toast("Enter ledger name and ledger amount before saving.", "error");
      return;
    }
    onSave({
      ...form,
      buyerSupplierPincode: String(form.buyerSupplierPincode || "").trim(),
      ledgerName: String(form.ledgerName || "").trim(),
      ledgerAmount: Number(form.ledgerAmount || form.itemAmount || 0),
      ledgerAmountDrCr: form.ledgerAmountDrCr || "Dr",
      itemName: String(form.itemName || "").trim(),
      billedQuantity: form.billedQuantity,
      itemRate: form.itemRate,
      itemRatePer: String(form.itemRatePer || "").trim(),
      itemAmount: Number(form.itemAmount || form.ledgerAmount || 0),
      changeMode: String(form.changeMode || "").trim(),
      narration: String(form.narration || "").trim()
    });
  };

  return (
    <div className="receipt-modal-backdrop" role="presentation" onClick={onClose}>
      <section className="receipt-modal login-edit-modal" role="dialog" aria-modal="true" aria-label="Edit finance record" onClick={(event) => event.stopPropagation()}>
        <header>
          <div>
            <h2>Edit Finance Record</h2>
            <p>{record.ledgerName || record.itemName || record.date}</p>
          </div>
          <button type="button" className="icon-action" aria-label="Close finance editor" title="Close" onClick={onClose}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M6 6l12 12" />
              <path d="M18 6L6 18" />
            </svg>
          </button>
        </header>
        <form className="form-grid employee-edit-form" onSubmit={submitEdit}>
          <label>Date<input type="date" value={dateInputValue(form.date)} onChange={(event) => updateField("date", event.target.value)} /></label>
          <label>Buyer/Supplier - Pincode<input value={form.buyerSupplierPincode} onChange={(event) => updateField("buyerSupplierPincode", event.target.value)} /></label>
          <label>Ledger Name<input value={form.ledgerName} onChange={(event) => updateField("ledgerName", event.target.value)} /></label>
          <label>Ledger Amount<input type="number" value={form.ledgerAmount} onChange={(event) => updateField("ledgerAmount", event.target.value)} /></label>
          <label>Ledger Amount Dr/Cr<select value={form.ledgerAmountDrCr} onChange={(event) => updateField("ledgerAmountDrCr", event.target.value)}><option>Dr</option><option>Cr</option></select></label>
          <label>Item Name<input value={form.itemName} onChange={(event) => updateField("itemName", event.target.value)} /></label>
          <label>Billed Quantity<input type="number" value={form.billedQuantity} onChange={(event) => updateField("billedQuantity", event.target.value)} /></label>
          <label>Item Rate<input type="number" value={form.itemRate} onChange={(event) => updateField("itemRate", event.target.value)} /></label>
          <label>Item Rate per<input value={form.itemRatePer} onChange={(event) => updateField("itemRatePer", event.target.value)} /></label>
          <label>Item Amount<input type="number" value={form.itemAmount} onChange={(event) => updateField("itemAmount", event.target.value)} /></label>
          <label>Change Mode<input value={form.changeMode} onChange={(event) => updateField("changeMode", event.target.value)} /></label>
          <label className="wide-input">Narration<input value={form.narration} onChange={(event) => updateField("narration", event.target.value)} /></label>
          <div className="modal-form-actions">
            <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
            <button type="submit" className="primary-button">Save Finance Record</button>
          </div>
        </form>
      </section>
    </div>
  );
}

function ApprovalPanel({ title, items, kind, commit, onLeaveStatusChange, className = "" }) {
  const updateStatus = async (id, status) => {
    if (kind === "leaves" && onLeaveStatusChange) {
      await onLeaveStatusChange(id, status);
      return;
    }
    const saved = await commit((current) => {
      const targetItem = current[kind].find((item) => item.id === id);
      const nextItems = current[kind].map((item) => item.id === id ? { ...item, status } : item);
      if (kind !== "expenses" || status !== "Approved" || !targetItem) {
        return { ...current, [kind]: nextItems };
      }

      const alreadyInLedger = (current.ledger || []).some((ledgerItem) => ledgerItem.sourceExpenseId === targetItem.id);
      if (alreadyInLedger) {
        return { ...current, [kind]: nextItems };
      }

      const approvedExpense = { ...targetItem, status };
      return {
        ...current,
        [kind]: nextItems,
        ledger: [ledgerEntryFromExpense(approvedExpense, "Approval"), ...(current.ledger || [])]
      };
    });
    if (saved) toast(`${kind === "leaves" ? "Leave" : "Expense"} ${status.toLowerCase()}.`);
  };

  const removeExpense = async (id) => {
    if (!window.confirm("Delete this expense? This cannot be undone.")) return;
    const saved = await commit((current) => ({
      ...current,
      expenses: (current.expenses || []).filter((item) => item.id !== id),
      ledger: (current.ledger || []).filter((item) => item.sourceExpenseId !== id)
    }));
    if (saved) toast("Expense deleted.");
  };

  return (
    <Panel title={title} className={className}>
      <div className="approval-list">
        {items.length ? items.map((item) => (
          <article className={`approval-row ${kind === "expenses" ? "expense-approval" : ""}`} key={item.id}>
            <div>
              <strong>{item.employeeName}</strong>
              <span>{item.type || item.category} {item.duration ? `- ${item.duration}` : ""} {item.amount ? `- ${money(item.amount)}` : ""}</span>
              <small>{item.reason || item.notes || `${item.from || item.date} to ${item.to || item.date}`}</small>
            </div>
            <div className="approval-actions"><Status status={item.status} /><button onClick={() => updateStatus(item.id, "Approved")} disabled={item.status === "Approved"}>Approve</button><button onClick={() => updateStatus(item.id, "Rejected")} disabled={item.status === "Rejected"}>Reject</button>{kind === "expenses" ? <button className="icon-action danger" type="button" aria-label={`Delete expense for ${item.employeeName}`} title="Delete expense" onClick={() => removeExpense(item.id)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /><path d="M10 11v5" /><path d="M14 11v5" /></svg></button> : null}</div>
          </article>
        )) : <EmptyState>No records yet.</EmptyState>}
      </div>
    </Panel>
  );
}

function Status({ status }) {
  return <span className={`status ${String(status).toLowerCase()}`}>{status}</span>;
}

function DataTable({ rows, columns, className = "" }) {
  if (!rows.length) return <EmptyState>No records yet.</EmptyState>;
  const resolvedColumns = columns.map((column) => (
    typeof column === "string" ? { key: column, label: column } : column
  ));
  return (
    <div className={`data-table ${className}`.trim()}>
      <div className="data-head" style={{ gridTemplateColumns: `repeat(${resolvedColumns.length}, minmax(130px, 1fr))` }}>
        {resolvedColumns.map((column) => <span key={columnKey(column)}>{columnLabel(column)}</span>)}
      </div>
      {rows.map((row, index) => (
        <div className="data-row" key={row.id || index} style={{ gridTemplateColumns: `repeat(${resolvedColumns.length}, minmax(130px, 1fr))` }}>
          {resolvedColumns.map((column) => {
            const key = columnKey(column);
            const value = row[key];
            const rendered = typeof column === "object" && typeof column.render === "function" ? column.render(row) : null;
            return <span key={key}>{rendered ?? (isCurrencyColumn(column) ? (value === "" || value === null || value === undefined ? "--" : money(value)) : value || "--")}</span>;
          })}
        </div>
      ))}
    </div>
  );
}

export default App;
