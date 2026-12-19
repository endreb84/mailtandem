import { isManagedAddress } from "./managed-addresses.js";
import { SAM_ADDRESS, AGENT_NAME } from "./sam-identity.js";

const displayNames = new Map();
const raw = process.env.MAILBOX_DISPLAY_NAMES || "{}";
try {
  const values = JSON.parse(raw);
  if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error();
  for (const [address, value] of Object.entries(values)) {
    const key = address.trim().toLowerCase();
    if (!isManagedAddress(key) || displayNames.has(key) || typeof value !== "string"
        || !value.trim() || value.length > 120 || /[\x00-\x1f\x7f]/.test(value)) throw new Error();
    displayNames.set(key, value.trim());
  }
} catch {
  throw new Error("MAILBOX_DISPLAY_NAMES must be a JSON object mapping managed addresses to single-line names.");
}

export function displayNameForSender(address) {
  const key = String(address || "").trim().toLowerCase();
  return displayNames.get(key) ?? (key && key === SAM_ADDRESS ? AGENT_NAME : "");
}

export function formatSender(address, name = displayNameForSender(address)) {
  return name ? `${name} <${address}>` : address;
}
