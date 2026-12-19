// Shared fixture for tests that need a plausible, already-validated analysis
// object without going through analyzeMessage()/OpenAI at all.
export function fakeAnalysis(overrides = {}) {
  return {
    category: "customer",
    urgency: "normal",
    sender_name: "Jane",
    sender_organization: "Example Corp",
    sender_description: "Appears to be Jane from Example Corp based on the signature.",
    intent_summary: "Asking a product question.",
    message_summary: "Product question.",
    relevance_score: 80,
    relevance_reason: "Direct customer question.",
    notification_opening: "This one looks worth a reply.",
    notification_briefing: "Jane from Example Corp has a direct product question. Worth a quick, helpful reply.",
    model: "test-model",
    prompt_version: "phase1-v1",
    ...overrides,
  };
}

export function fakeSuggestion(overrides = {}) {
  return {
    status: "suggested",
    bodyText: "Thanks for reaching out -- happy to help.",
    provider: "openai",
    model: "test-model",
    promptVersion: "phase3b-reply-v1",
    ...overrides,
  };
}
