import { isMailboxAddress } from "./email-address.js";

export const MANAGED_ADDRESSES = Object.freeze([...new Set((process.env.MANAGED_ADDRESSES || "")
  .split(",")
  .map((address) => address.trim().toLowerCase())
  .filter(Boolean))]);

export function validateManagedAddresses() {
  if (!MANAGED_ADDRESSES.length || !MANAGED_ADDRESSES.every(isMailboxAddress)) {
    throw new Error("MANAGED_ADDRESSES must contain one or more plain mailbox addresses.");
  }
}

export function isManagedAddress(address) {
  return MANAGED_ADDRESSES.includes(String(address || "").trim().toLowerCase());
}
