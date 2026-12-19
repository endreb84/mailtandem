// Explicit, fictional settings for the inherited integration suite.
for (const key of Object.keys(process.env)) {
  if (/^(SMTP_|MAIL_AGENT_|OPENAI_|TELEGRAM_|OPERATOR_|MAILBOX_|INBOUND_|MANAGED_ADDRESSES$|DB_PATH$)/.test(key)) {
    delete process.env[key];
  }
}
process.env.DB_PATH = ":memory:";
process.env.MANAGED_ADDRESSES = "info@studio.example.test,sam@studio.example.test";
process.env.MAIL_AGENT_ADDRESS = "sam@studio.example.test";
process.env.MAIL_AGENT_NAME = "Sam";
process.env.MAIL_AGENT_OPERATOR_NAME = "Robin";
process.env.MAIL_AGENT_ORGANIZATION = "Cedar Kite Studio";
process.env.MAIL_AGENT_CONTEXT_PATH = new URL("../config/agent-context.example.md", import.meta.url).pathname;
process.env.MAILBOX_DISPLAY_NAMES = '{"info@studio.example.test":"Cedar Kite Studio","sam@studio.example.test":"Sam | Cedar Kite Studio"}';
process.env.OPERATOR_USERNAME = "operator";
