const DECIMAL_ID = /^-?\d+$/;
const WEBHOOK_SECRET = /^[A-Za-z0-9_-]{32,256}$/;

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function parseTelegramConfig(env = process.env) {
  const config = {
    botToken: clean(env.TELEGRAM_BOT_TOKEN),
    webhookSecret: clean(env.TELEGRAM_WEBHOOK_SECRET),
    operatorUserId: clean(env.TELEGRAM_OPERATOR_USER_ID),
    operatorChatId: clean(env.TELEGRAM_OPERATOR_CHAT_ID),
  };
  const complete = Object.values(config).every(Boolean);
  const valid = complete
    && config.botToken.length <= 256
    && !/[\x00-\x20\x7f]/.test(config.botToken)
    && WEBHOOK_SECRET.test(config.webhookSecret)
    && DECIMAL_ID.test(config.operatorUserId)
    && DECIMAL_ID.test(config.operatorChatId);
  return { ...config, enabled: valid, problem: valid ? null : complete ? "invalid" : "incomplete" };
}

export const TELEGRAM_CONFIG = Object.freeze(parseTelegramConfig());

export function isTelegramConfigured() {
  return TELEGRAM_CONFIG.enabled;
}
