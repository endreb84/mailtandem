import { isManagedAddress } from "./managed-addresses.js";

const configuredAddress = (process.env.MAIL_AGENT_ADDRESS || "").trim().toLowerCase();

// Only the deployment operator chooses the agent mailbox. Inbound mail,
// model results, browser fields and Telegram text cannot override it.
export const SAM_ADDRESS = isManagedAddress(configuredAddress) ? configuredAddress : "";
export const AGENT_NAME = (process.env.MAIL_AGENT_NAME || "").trim() || "Mail assistant";
export const ORGANIZATION_NAME = (process.env.MAIL_AGENT_ORGANIZATION || "").trim();
export const OPERATOR_NAME = (process.env.MAIL_AGENT_OPERATOR_NAME || "").trim();
export const BUSINESS_NAME = ORGANIZATION_NAME || "the organization";
export const OPERATOR_LABEL = OPERATOR_NAME || "the operator";

export function validateAgentIdentity() {
  if (!SAM_ADDRESS) throw new Error("MAIL_AGENT_ADDRESS must be one of MANAGED_ADDRESSES.");
  for (const [key, value] of Object.entries({
    MAIL_AGENT_NAME: AGENT_NAME,
    MAIL_AGENT_ORGANIZATION: ORGANIZATION_NAME,
    MAIL_AGENT_OPERATOR_NAME: OPERATOR_NAME,
  })) {
    if (value.length > 120 || /[\x00-\x1f\x7f]/.test(value)) {
      throw new Error(key + " must be a single line of at most 120 characters.");
    }
  }
}
