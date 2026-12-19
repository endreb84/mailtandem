import { readFileSync } from "node:fs";

const CONTEXT_PATH = process.env.MAIL_AGENT_CONTEXT_PATH;

/**
 * Re-read on every call rather than cached at boot: this file is meant to be
 * editable by the operator without a code change or a restart, per its own
 * "keep this easy to edit" requirement. It's small and only read once per
 * analysis, so the extra disk read is not worth optimizing away.
 */
export function loadAgentContext() {
  if (!CONTEXT_PATH) return "";
  try {
    return readFileSync(CONTEXT_PATH, "utf8");
  } catch (err) {
    console.warn(
      `mail agent: could not read the configured context file (${err.code || "read failed"}); continuing with empty business context.`,
    );
    return "";
  }
}
