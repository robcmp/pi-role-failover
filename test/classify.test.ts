import { test } from "node:test";
import assert from "node:assert/strict";

import { classifyFailure, type FailureKind } from "../src/classify.ts";

interface Case {
  name: string;
  message: string | undefined;
  stopReason: string | undefined;
  expected: FailureKind;
}

const cases: Case[] = [
  // --- required realistic strings from the task spec -----------------------
  {
    name: "OpenAI insufficient_quota JSON on a 429 is hard-quota",
    message: '429 {"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}',
    stopReason: "error",
    expected: "hard-quota",
  },
  {
    name: "OpenAI 429 rate limit reached is transient, not hard-quota",
    message: "429 Rate limit reached for requests",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "Anthropic overloaded_error is transient",
    message: "overloaded_error",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "ChatGPT shared subscription limit is hard-quota",
    message: "subscription_sharing_usage_limit_exceeded",
    stopReason: "error",
    expected: "hard-quota",
  },
  {
    name: "Claude Code usage limit text is hard-quota",
    message: "Claude AI usage limit reached|1760000000",
    stopReason: "error",
    expected: "hard-quota",
  },
  {
    name: "maximum context length is context overflow, not a failure",
    message: "This model's maximum context length is 128000 tokens",
    stopReason: "error",
    expected: "none",
  },
  {
    name: "a token count must not match status code 500",
    message: "used 1500 tokens",
    stopReason: "error",
    expected: "none",
  },

  // --- none ----------------------------------------------------------------
  {
    name: "none when stopReason is not error",
    message: "insufficient_quota",
    stopReason: "stop",
    expected: "none",
  },
  {
    name: "none when stopReason is undefined",
    message: "429 rate limit exceeded",
    stopReason: undefined,
    expected: "none",
  },
  {
    name: "none when stopReason is aborted",
    message: "Aborted",
    stopReason: "aborted",
    expected: "none",
  },
  {
    name: "none when message is undefined",
    message: undefined,
    stopReason: "error",
    expected: "none",
  },
  {
    name: "none when message is empty",
    message: "",
    stopReason: "error",
    expected: "none",
  },
  {
    name: "none when message is whitespace",
    message: "   ",
    stopReason: "error",
    expected: "none",
  },
  {
    name: "context_length_exceeded is none",
    message: "context_length_exceeded",
    stopReason: "error",
    expected: "none",
  },
  {
    name: "prompt too long is none",
    message: "The prompt is too long for this model",
    stopReason: "error",
    expected: "none",
  },
  {
    name: "too many tokens is none",
    message: "too many tokens in the conversation",
    stopReason: "error",
    expected: "none",
  },
  {
    name: "maximum context is none",
    message: "maximum context reached",
    stopReason: "error",
    expected: "none",
  },
  {
    name: "user abort is none",
    message: "user aborted the request",
    stopReason: "error",
    expected: "none",
  },

  // --- hard-quota ----------------------------------------------------------
  {
    name: "quota exceeded is hard-quota",
    message: "quota exceeded",
    stopReason: "error",
    expected: "hard-quota",
  },
  {
    name: "out of budget is hard-quota",
    message: "You are out of budget for this month",
    stopReason: "error",
    expected: "hard-quota",
  },
  {
    name: "billing is hard-quota",
    message: "billing hard limit reached",
    stopReason: "error",
    expected: "hard-quota",
  },
  {
    name: "402 payment required is hard-quota",
    message: "402 Payment Required",
    stopReason: "error",
    expected: "hard-quota",
  },
  {
    name: "credit balance is hard-quota",
    message: "Your credit balance is too low",
    stopReason: "error",
    expected: "hard-quota",
  },
  {
    name: "GoUsageLimitError is hard-quota",
    message: "GoUsageLimitError: usage limit exhausted",
    stopReason: "error",
    expected: "hard-quota",
  },
  {
    name: "FreeUsageLimitError is hard-quota",
    message: "FreeUsageLimitError",
    stopReason: "error",
    expected: "hard-quota",
  },
  {
    name: "usage_not_included is hard-quota",
    message: "usage_not_included",
    stopReason: "error",
    expected: "hard-quota",
  },
  {
    name: "usage_limit_reached is hard-quota",
    message: "usage_limit_reached",
    stopReason: "error",
    expected: "hard-quota",
  },
  {
    name: "monthly usage limit reached is hard-quota",
    message: "Monthly usage limit reached",
    stopReason: "error",
    expected: "hard-quota",
  },
  {
    name: "hit your limit is hard-quota",
    message: "You have hit your limit for the day",
    stopReason: "error",
    expected: "hard-quota",
  },
  {
    name: "you've reached your quota is hard-quota",
    message: "You've reached your usage limit",
    stopReason: "error",
    expected: "hard-quota",
  },
  {
    name: "available balance is hard-quota",
    message: "Enable available balance usage",
    stopReason: "error",
    expected: "hard-quota",
  },
  {
    name: "Claude extra usage exhaustion is hard-quota",
    message: "You're out of extra usage \u00b7 resets 6:30pm",
    stopReason: "error",
    expected: "hard-quota",
  },
  {
    name: "a generic message mentioning out of something else is not hard-quota",
    message: "The tool ran out of retries",
    stopReason: "error",
    expected: "none",
  },

  // --- transient -----------------------------------------------------------
  {
    name: "429 is transient",
    message: "HTTP 429",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "rate limit without the word reached is transient",
    message: "rate-limited by upstream",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "too many requests is transient",
    message: "429 Too Many Requests",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "overloaded is transient",
    message: "The model is overloaded",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "server_busy is transient",
    message: "server_busy",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "at capacity is transient",
    message: "model is at capacity",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "high demand is transient",
    message: "currently experiencing high demand",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "503 service unavailable is transient",
    message: "503 Service Unavailable",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "520 is transient",
    message: "520",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "524 is transient",
    message: "error 524",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "529 is transient",
    message: "529 overloaded",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "internal error is transient",
    message: "internal_error",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "ResourceExhausted is transient",
    message: "ResourceExhausted",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "timeout is transient",
    message: "request timeout",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "timed out is transient",
    message: "the request timed out",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "fetch failed is transient",
    message: "fetch failed",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "ECONNRESET is transient",
    message: "read ECONNRESET",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "ECONNREFUSED is transient",
    message: "connect ECONNREFUSED 127.0.0.1:443",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "ENOTFOUND is transient",
    message: "getaddrinfo ENOTFOUND api.example.com",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "EAI_AGAIN is transient",
    message: "getaddrinfo EAI_AGAIN api.example.com",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "socket hang up is transient",
    message: "socket hang up",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "network error is transient",
    message: "network error",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "connection error is transient",
    message: "connection error while reading response",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "terminated is transient",
    message: "stream terminated",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "401 is transient so auth failures fail over",
    message: "401 Unauthorized",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "403 is transient so auth failures fail over",
    message: "403 Forbidden",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "invalid api key is transient",
    message: "invalid api key",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "authentication failed is transient",
    message: "authentication failed",
    stopReason: "error",
    expected: "transient",
  },
  {
    name: "not logged in is transient",
    message: "not logged in",
    stopReason: "error",
    expected: "transient",
  },
];

for (const testCase of cases) {
  test(testCase.name, () => {
    assert.equal(classifyFailure(testCase.message, testCase.stopReason), testCase.expected);
  });
}

test("hard-quota wins when a message matches both transient and quota patterns", () => {
  assert.equal(
    classifyFailure("429 insufficient_quota: quota exceeded", "error"),
    "hard-quota",
  );
});

test("rate limit reached stays transient despite the generic limit-reached pattern", () => {
  assert.equal(classifyFailure("Rate limit reached", "error"), "transient");
  assert.equal(classifyFailure("rate_limit_reached", "error"), "transient");
});

test("status codes only match as whole tokens", () => {
  assert.equal(classifyFailure("processed 1500 tokens", "error"), "none");
  assert.equal(classifyFailure("1502 items", "error"), "none");
  assert.equal(classifyFailure("error code 5001", "error"), "none");
});

test("bare numbers are not status codes without HTTP context", () => {
  assert.equal(classifyFailure("prompt used 500 tokens", "error"), "none");
  assert.equal(classifyFailure("max_tokens 429 is below the minimum", "error"), "none");
  assert.equal(classifyFailure("tool returned 402 rows", "error"), "none");
});

test("status codes match with HTTP context", () => {
  assert.equal(classifyFailure("500 Internal Server Error", "error"), "transient");
  assert.equal(classifyFailure("HTTP 503", "error"), "transient");
  assert.equal(classifyFailure("request failed with status 502", "error"), "transient");
  assert.equal(classifyFailure('{"error":{"code":529}}', "error"), "transient");
  assert.equal(classifyFailure("402 Payment Required", "error"), "hard-quota");
  assert.equal(classifyFailure("Provider error (status code: 401)", "error"), "transient");
});

test("transport failures recognised by Pi fail over", () => {
  for (const message of [
    "connect ECONNREFUSED 127.0.0.1:443",
    "Error: connection refused",
    "upstream connect error or disconnect/reset before headers",
    "server error",
    "Anthropic stream ended before message_stop",
    "websocket closed",
    "other side closed",
  ]) {
    assert.equal(classifyFailure(message, "error"), "transient", message);
  }
});

test("a 429 status keeps a generic limit-reached message transient", () => {
  assert.equal(classifyFailure("429 limit reached, retry later", "error"), "transient");
});

test("a model unavailable to the account fails over with the long cooldown", () => {
  for (const message of [
    `OpenAI API error (400): 400 {"detail":"The 'gpt-4' model is not supported when using Codex with a ChatGPT account."}`,
    `404 {"error":{"code":"model_not_found","message":"The model does not exist or you do not have access to it."}}`,
    "Error: model gemini-9 not found",
    "You do not have access to model claude-opus-9",
  ]) {
    assert.equal(classifyFailure(message, "error"), "hard-quota", message);
  }
});

test("a generic 400 bad request does not fail over", () => {
  assert.equal(classifyFailure("400 Invalid schema for function 'read'", "error"), "none");
});

test("a bare extra-usage message is hard-quota", () => {
  assert.equal(
    classifyFailure("You're out of extra usage · resets 6:30pm", "error"),
    "hard-quota",
  );
});

test("a Claude rate limit prefix plus extra usage is hard-quota", () => {
  assert.equal(
    classifyFailure(
      "Claude rate limit (five_hour) \u2014 resets 6:30pm: You're out of extra usage \u00b7 resets 6:30pm",
      "error",
    ),
    "hard-quota",
  );
});

test("a plain five_hour rate limit with no explicit quota stays transient", () => {
  assert.equal(
    classifyFailure("Claude rate limit (five_hour) \u2014 resets 6:30pm: rate limit exceeded", "error"),
    "transient",
  );
});

test("generic Claude Code bridge errors do not fail over", () => {
  assert.equal(classifyFailure("Claude Code reported an error", "error"), "none");
  assert.equal(classifyFailure("Claude Code failed: error_max_turns", "error"), "none");
});

test("an aborted operation is none", () => {
  assert.equal(classifyFailure("Operation aborted", "aborted"), "none");
});
