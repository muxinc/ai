import { APICallError, DownloadError, generateText, NoObjectGeneratedError, Output, RetryError } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  classifyModelCallError,
  extractContentPolicyBlock,
  getGeneratedOutputWithContentPolicyHandling,
  isIncompleteGenerationError,
  modelCallError,
  modelStepError,
  rethrowContentPolicyError,
  withContentPolicyAwareRetry,
  withContentPolicyErrorHandling,
} from "../../src/lib/content-policy-error.ts";
import { MuxAiError, serializeClassification } from "../../src/lib/mux-ai-error.ts";
import { toPublicError } from "../../src/lib/public-error.ts";

function createApiCallError(responseBody: string) {
  return new APICallError({
    message: "Invalid JSON response",
    url: "https://example.com/generate-content",
    requestBodyValues: {},
    statusCode: 200,
    responseBody,
  });
}

function createNoObjectGeneratedError(finishReason: "content-filter" | "error" | "stop") {
  return new NoObjectGeneratedError({
    message: "No object generated",
    response: {
      id: "response-id",
      modelId: "model-id",
      timestamp: new Date("2026-07-31T00:00:00.000Z"),
    },
    usage: {
      inputTokens: 10,
      outputTokens: 0,
      totalTokens: 10,
      inputTokenDetails: {
        noCacheTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: undefined,
      },
      outputTokenDetails: {
        textTokens: 0,
        reasoningTokens: 0,
      },
    },
    finishReason,
  });
}

// The model call the helpers classify failures for. Google has its own provider rules.
const CTX = { call: "analyze_video", provider: "google", model: "gemini-test" };
const BLOCKED = { code: "content_policy_blocked", type: "content_policy_error", source: "asset", retryable: false };

function captureThrown(operation: () => void): unknown {
  try {
    operation();
  } catch (error) {
    return error;
  }
  throw new Error("Expected operation to throw");
}

describe("content policy errors", () => {
  it("extracts a prompt block reason from an API call response body", () => {
    const error = createApiCallError(JSON.stringify({
      promptFeedback: {
        blockReason: "PROHIBITED_CONTENT",
        safetyRatings: [],
      },
      usageMetadata: {
        promptTokenCount: 100,
        totalTokenCount: 100,
      },
    }));

    expect(extractContentPolicyBlock(error)).toEqual({
      reason: "PROHIBITED_CONTENT",
      category: undefined,
    });
  });

  it("includes an explicitly blocked safety category", () => {
    const error = createApiCallError(JSON.stringify({
      promptFeedback: {
        blockReason: "SAFETY",
        safetyRatings: [
          {
            category: "HARM_CATEGORY_HARASSMENT",
            probability: "NEGLIGIBLE",
            blocked: false,
          },
          {
            category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
            probability: "HIGH",
            blocked: true,
          },
        ],
      },
    }));

    expect(extractContentPolicyBlock(error)).toEqual({
      reason: "SAFETY",
      category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
    });
  });

  it("extracts candidate-side content policy finish reasons", () => {
    const error = createApiCallError(JSON.stringify({
      candidates: [
        {
          content: {},
          finishReason: "PROHIBITED_CONTENT",
          safetyRatings: [],
        },
      ],
    }));

    expect(extractContentPolicyBlock(error)).toEqual({
      reason: "PROHIBITED_CONTENT",
      category: undefined,
    });
  });

  it("normalizes provider-agnostic content-filter finish reasons", () => {
    expect(extractContentPolicyBlock(createNoObjectGeneratedError("content-filter"))).toEqual({
      reason: "CONTENT_FILTER",
    });
  });

  it("throws a provider-agnostic non-retryable content policy error", async () => {
    const error = createApiCallError(JSON.stringify({
      promptFeedback: {
        blockReason: "PROHIBITED_CONTENT",
      },
    }));

    await expect(withContentPolicyErrorHandling(async () => {
      throw error;
    }, CTX)).rejects.toMatchObject({
      ...BLOCKED,
      name: "FatalError",
      facts: { ...CTX, reason: "PROHIBITED_CONTENT" },
    });
  });

  it("does not retry a content-policy API error marked retryable by the provider", async () => {
    const error = new APICallError({
      message: "Provider rejected the content",
      url: "https://example.com/generate-content",
      requestBodyValues: {},
      statusCode: 500,
      isRetryable: true,
      responseBody: JSON.stringify({
        promptFeedback: {
          blockReason: "PROHIBITED_CONTENT",
        },
      }),
    });
    let attempts = 0;

    await expect(withContentPolicyAwareRetry(async () => {
      attempts++;
      throw error;
    }, {
      maxRetries: 3,
      baseDelay: 0,
      maxDelay: 0,
    }, CTX)).rejects.toMatchObject(BLOCKED);

    expect(attempts).toBe(1);
  });

  it.each(["structured-output", "provider-api"] as const)("does not retry a refusal with nullable reasoning content (%s)", async (kind) => {
    const body = {
      output: [
        { type: "reasoning", content: null },
        { type: "message", content: [{ type: "refusal", refusal: "Unable to help." }] },
      ],
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    };
    const error = kind === "structured-output" ?
        createNoObjectGeneratedError("stop") :
        new APICallError({
          message: "Invalid provider response",
          url: "https://example.com/generate-content",
          requestBodyValues: {},
          statusCode: 200,
          isRetryable: true,
          responseBody: JSON.stringify(body),
        });
    if (NoObjectGeneratedError.isInstance(error))
      Object.assign(error.response!, { body });
    let attempts = 0;

    await expect(withContentPolicyAwareRetry(async () => {
      attempts++;
      throw error;
    }, { maxRetries: 3, baseDelay: 0, maxDelay: 0 }, CTX)).rejects.toMatchObject({
      ...BLOCKED,
      usage: { totalTokens: kind === "structured-output" ? 10 : 12 },
    });
    expect(attempts).toBe(1);
  });

  it("continues retrying transient provider API errors", async () => {
    const error = new APICallError({
      message: "Service unavailable",
      url: "https://example.com/generate-content",
      requestBodyValues: {},
      statusCode: 503,
      isRetryable: true,
    });
    let attempts = 0;

    const result = await withContentPolicyAwareRetry(async () => {
      attempts++;
      if (attempts === 1) {
        throw error;
      }
      return "generated";
    }, {
      maxRetries: 1,
      baseDelay: 0,
      maxDelay: 0,
    }, CTX);

    expect(result).toBe("generated");
    expect(attempts).toBe(2);
  });

  it("retries invalid structured JSON and returns the recovered output", async () => {
    let attempts = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        attempts++;
        return {
          content: [{
            type: "text",
            text: attempts === 1 ? "{\"result\":" : "{\"result\":\"recovered\"}",
          }],
          finishReason: { unified: "stop", raw: "STOP" },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 5, text: 5, reasoning: 0 },
          },
          warnings: [],
        };
      },
    });

    const response = await withContentPolicyAwareRetry(() => generateText({
      model,
      maxRetries: 0,
      output: Output.object({ schema: z.object({ result: z.string() }) }),
      prompt: "Return structured output",
    }), {
      maxRetries: 1,
      baseDelay: 0,
      maxDelay: 0,
    }, CTX);

    expect(response.output).toEqual({ result: "recovered" });
    expect(attempts).toBe(2);
  });

  it("preserves token usage when normalizing content policy errors", async () => {
    const normalizedError = await withContentPolicyErrorHandling(async () => {
      throw createNoObjectGeneratedError("content-filter");
    }, CTX).catch(error => error);

    expect(normalizedError).toMatchObject({
      ...BLOCKED,
      usage: {
        inputTokens: 10,
        outputTokens: 0,
        totalTokens: 10,
        reasoningTokens: 0,
        cachedInputTokens: 0,
      },
    });
  });

  it("preserves response-body usage when normalizing API content policy errors", async () => {
    const normalizedError = await withContentPolicyErrorHandling(async () => {
      throw createApiCallError(JSON.stringify({
        promptFeedback: {
          blockReason: "PROHIBITED_CONTENT",
        },
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 4,
          totalTokenCount: 106,
          cachedContentTokenCount: 25,
          thoughtsTokenCount: 2,
        },
      }));
    }, CTX).catch(error => error);

    expect(normalizedError).toMatchObject({
      ...BLOCKED,
      usage: {
        inputTokens: 100,
        outputTokens: 6,
        totalTokens: 106,
        reasoningTokens: 2,
        cachedInputTokens: 25,
      },
    });
  });

  it("normalizes a content policy error returned after an AI SDK retry", async () => {
    const transientError = new APICallError({
      message: "Service unavailable",
      url: "https://example.com/generate-content",
      requestBodyValues: {},
      statusCode: 503,
    });
    const contentPolicyError = createApiCallError(JSON.stringify({
      promptFeedback: {
        blockReason: "PROHIBITED_CONTENT",
      },
      usageMetadata: {
        promptTokenCount: 100,
        totalTokenCount: 100,
      },
    }));
    const retryError = new RetryError({
      message: "Failed after retrying",
      reason: "errorNotRetryable",
      errors: [transientError, contentPolicyError],
    });

    const normalizedError = await withContentPolicyErrorHandling(async () => {
      throw retryError;
    }, CTX).catch(error => error);

    expect(normalizedError).toMatchObject({
      ...BLOCKED,
      facts: { ...CTX, reason: "PROHIBITED_CONTENT" },
      usage: {
        inputTokens: 100,
        outputTokens: 0,
        totalTokens: 100,
        reasoningTokens: 0,
        cachedInputTokens: 0,
      },
    });
  });

  it("normalizes content-filter responses before reading structured output", () => {
    let outputRead = false;
    const response = {
      finishReason: "content-filter",
      rawFinishReason: "PROHIBITED_CONTENT",
      usage: {
        inputTokens: 100,
        outputTokens: 0,
        totalTokens: 100,
        reasoningTokens: 0,
        cachedInputTokens: 20,
      },
      get output(): never {
        outputRead = true;
        throw new Error("structured output getter should not be read");
      },
    };

    const normalizedError = captureThrown(() =>
      getGeneratedOutputWithContentPolicyHandling(response, CTX),
    );

    expect(outputRead).toBe(false);
    expect(normalizedError).toMatchObject({
      ...BLOCKED,
      facts: { ...CTX, reason: "PROHIBITED_CONTENT" },
      usage: response.usage,
    });
  });

  it("throws a finish-reason error instead of reading unresolved output", () => {
    let outputRead = false;
    const response = {
      finishReason: "length",
      rawFinishReason: "MAX_TOKENS",
      usage: { inputTokens: 23182, outputTokens: 65521, totalTokens: 88703 },
      get output(): never {
        outputRead = true;
        throw new Error("structured output getter should not be read");
      },
    };

    const error = captureThrown(() => getGeneratedOutputWithContentPolicyHandling(response, CTX));

    expect(outputRead).toBe(false);
    expect(isIncompleteGenerationError(error)).toBe(true);
    expect(error).toMatchObject({
      name: "FatalError",
      code: "model_output_truncated",
      type: "processing_error",
      retryable: false,
      facts: { ...CTX, finishReason: "length", rawFinishReason: "MAX_TOKENS" },
      finishReason: "length",
      rawFinishReason: "MAX_TOKENS",
      usage: response.usage,
    });
  });

  it("marks non-length incomplete generations as retryable and ignores unsafe raw reasons", () => {
    const error = captureThrown(() => getGeneratedOutputWithContentPolicyHandling({
      finishReason: "error",
      rawFinishReason: "<script>alert(1)</script>",
      output: undefined,
    }, CTX));

    expect(error).toMatchObject({
      code: "model_output_incomplete",
      retryable: true,
      finishReason: "error",
      facts: { ...CTX, finishReason: "error" },
    });
    expect(error).not.toHaveProperty("rawFinishReason");
    expect((error as MuxAiError).facts).not.toHaveProperty("rawFinishReason");
  });

  it("returns structured output for a normal stop", () => {
    const output = getGeneratedOutputWithContentPolicyHandling({
      finishReason: "stop",
      output: { translation: "hola" },
    }, CTX);

    expect(output).toEqual({ translation: "hola" });
  });

  it("preserves unrelated API failures", () => {
    const error = createApiCallError("upstream temporarily unavailable");

    expect(() => rethrowContentPolicyError(error, CTX)).toThrow(error);
  });

  it("preserves unrelated object generation failures", () => {
    const error = createNoObjectGeneratedError("error");

    expect(() => rethrowContentPolicyError(error, CTX)).toThrow(error);
  });

  it("preserves unrelated retry failures", () => {
    const apiError = createApiCallError("upstream temporarily unavailable");
    const retryError = new RetryError({
      message: "Retries exhausted",
      reason: "maxRetriesExceeded",
      errors: [apiError],
    });

    expect(() => rethrowContentPolicyError(retryError, CTX)).toThrow(retryError);
  });
});

describe("modelStepError", () => {
  function providerError(statusCode: number, url = "https://api.example.test/v1/chat") {
    return new APICallError({ message: `HTTP ${statusCode}`, url, requestBodyValues: {}, statusCode });
  }

  it("classifies a Google failure with the call's facts", () => {
    const error = modelStepError(providerError(429, "https://generativelanguage.googleapis.com/v1beta/models/gemini:generateContent"), "Detection failed", {
      call: "detect_profanity",
      provider: "google",
      model: "gemini-2.5-flash",
    });

    expect(error).toMatchObject({ dependency: "ai_provider", facts: { call: "detect_profanity", provider: "google", model: "gemini-2.5-flash" } });
  });

  it("codes a provider without its own rules by status, step-retried only when the AI SDK judges it retryable", () => {
    const facts = { call: "detect_profanity", provider: "anthropic" };

    expect(modelStepError(providerError(503), "Detection failed", facts)).toMatchObject({
      code: "dependency_server_error",
      dependency: "ai_provider",
      transient: true,
      facts: { ...facts, status: 503 },
    });
    expect(modelStepError(providerError(400), "Detection failed", facts)).toMatchObject({ code: "dependency_request_rejected", transient: false });
    // The AI SDK retries a 409; the status rules alone wouldn't.
    expect(modelStepError(providerError(409), "Detection failed", facts)).toMatchObject({ code: "dependency_request_rejected", transient: true, retryable: true });
    // Resubmittable exactly when step-retried, as before: the AI SDK doesn't retry a 425.
    expect(modelStepError(providerError(425), "Detection failed", facts)).toMatchObject({ code: "dependency_too_early", transient: false, retryable: false });
  });

  it("codes a failure no rule recognizes model_call_unclassified, not step-retried", () => {
    const facts = { call: "detect_profanity", provider: "google", model: "gemini-2.5-flash" };

    expect(modelStepError(new TypeError("Cannot read properties of undefined"), "Detection failed", facts)).toMatchObject({
      code: "model_call_unclassified",
      type: "server_error",
      source: "internal",
      transient: false,
      facts,
    });
  });

  it("adds the call's facts to an error that is already classified", () => {
    const classified = new MuxAiError("blocked", { code: "invalid_parameter", type: "validation_error", source: "request", facts: { reason: "x" } });

    expect(modelStepError(classified, "Detection failed", { call: "detect_profanity", provider: "openai" })).toBe(classified);
    expect(classified.facts).toMatchObject({ reason: "x", call: "detect_profanity", provider: "openai" });
  });
});

describe("openAI's intermittent prompt flag", () => {
  const context = { call: "translate_vtt_chunk", provider: "openai", model: "gpt-test" };
  const flagMessage = "Invalid prompt: your prompt was flagged as potentially violating our usage policy. Please try again with a different prompt.";

  function openAIError(statusCode: number, message: string) {
    return new APICallError({
      message,
      url: "https://api.openai.com/v1/responses",
      requestBodyValues: {},
      statusCode,
      responseBody: JSON.stringify({ error: { message, type: "invalid_request_error", code: "invalid_prompt" } }),
    });
  }

  function thrownBy(fn: () => unknown): unknown {
    try {
      fn();
    } catch (error) {
      return error;
    }
    return undefined;
  }

  it("is a content-policy block that the step runner retries", () => {
    expect(thrownBy(() => rethrowContentPolicyError(openAIError(400, flagMessage), context))).toMatchObject({
      code: "content_policy_blocked",
      type: "content_policy_error",
      transient: true,
      retryable: true,
      facts: { ...context, reason: "PROMPT_FLAGGED" },
      causes: [{ name: "AI_APICallError", status: 400, message: expect.stringContaining("flagged as potentially violating") }],
    });
  });

  it("is never retried inside the call, so each step attempt sends one request", async () => {
    let calls = 0;
    await expect(withContentPolicyAwareRetry(async () => {
      calls++;
      throw openAIError(400, flagMessage);
    }, { baseDelay: 0 }, context)).rejects.toMatchObject({ code: "content_policy_blocked", transient: true });
    expect(calls).toBe(1);
  });

  it("leaves every other failure as it was", () => {
    // Another provider, another OpenAI 400 and another status are not the flag.
    expect(APICallError.isInstance(thrownBy(() => rethrowContentPolicyError(openAIError(400, flagMessage), { ...context, provider: "anthropic" })))).toBe(true);
    expect(APICallError.isInstance(thrownBy(() => rethrowContentPolicyError(openAIError(400, "Invalid prompt: too long"), context)))).toBe(true);
    expect(APICallError.isInstance(thrownBy(() => rethrowContentPolicyError(openAIError(500, flagMessage), context)))).toBe(true);
  });
});

describe("classifyModelCallError image fetches", () => {
  const context = { call: "video_evidence", provider: "google", model: "gemini-2.5-flash" };
  const muxUrl = "https://image.mux.com/abc/thumbnail.jpg?time=1&token=SECRET_JWT";

  function downloadError(statusCode?: number, { url = muxUrl, cause }: { url?: string; cause?: unknown } = {}) {
    return new DownloadError({ url, statusCode, statusText: statusCode ? "status" : undefined, cause });
  }

  it("codes a failed download from Mux's delivery hosts as a Mux media fetch, by status", () => {
    expect(classifyModelCallError(downloadError(429), context)).toMatchObject({
      code: "dependency_rate_limited",
      dependency: "mux_video",
      transient: true,
      retryable: true,
      facts: { call: "video_evidence", provider: "google", model: "gemini-2.5-flash", status: 429, imageFetch: true },
    });
    expect(classifyModelCallError(downloadError(404), context)).toMatchObject({ code: "asset_resource_not_found", source: "asset", transient: false, retryable: false });
    expect(classifyModelCallError(downloadError(403), context)).toMatchObject({ code: "playback_access_denied", transient: false, retryable: false });
    expect(classifyModelCallError(downloadError(503), context)).toMatchObject({ code: "dependency_server_error", transient: true, retryable: true });
  });

  it("reads a network failure as no response, and our own deadline as a timeout", () => {
    expect(classifyModelCallError(downloadError(undefined, { cause: new TypeError("fetch failed") }), context)).toMatchObject({ code: "dependency_no_response", transient: true });
    const deadline = Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
    expect(classifyModelCallError(downloadError(undefined, { cause: deadline }), context)).toMatchObject({ code: "dependency_timeout", transient: true });
  });

  it("doesn't read a URL the AI SDK refused without a response as no response", () => {
    expect(classifyModelCallError(downloadError(), context)).toMatchObject({
      code: "model_call_unclassified",
      source: "internal",
      transient: false,
      facts: { imageFetch: true, reason: "refused" },
    });
  });

  it("counts a shot preview from Mux's shots manifest as Mux's", () => {
    expect(classifyModelCallError(downloadError(404, { url: "https://artifacts.mux.com/a/x/shot_0.webp" }), context)).toMatchObject({ code: "asset_resource_not_found", source: "asset" });
  });

  it("doesn't blame Mux or the asset for another host's image", () => {
    const own = downloadError(403, { url: "https://bucket.example.com/frame.jpg" });

    expect(classifyModelCallError(own, context)).toMatchObject({ code: "model_call_unclassified", source: "internal", facts: { imageFetch: true, status: 403 } });
    expect(modelCallError(own, context)).toMatchObject({ code: "model_call_unclassified", facts: { imageFetch: true, status: 403 } });
  });

  it("reads one inside the AI SDK's retries, and one revived across a step boundary by its name", () => {
    const retried = new RetryError({ message: "Failed after 3 attempts", reason: "maxRetriesExceeded", errors: [downloadError(429)] });
    expect(classifyModelCallError(retried, context)).toMatchObject({ code: "dependency_rate_limited" });
    const revived = Object.assign(new Error(`Failed to download ${muxUrl}: 429 Too Many Requests`), { name: "AI_DownloadError", statusCode: 429, url: muxUrl });
    expect(classifyModelCallError(revived, context)).toMatchObject({ code: "dependency_rate_limited", dependency: "mux_video" });
  });

  it("keeps the signed URL's token out of the message, facts, causes, the serialized record and the public view", () => {
    const error = modelCallError(downloadError(429), context);
    const serialized = JSON.stringify(serializeClassification(error));

    expect(error.message).not.toContain("SECRET_JWT");
    expect(JSON.stringify(error.facts)).not.toContain("SECRET_JWT");
    expect(JSON.stringify(error.causes)).not.toContain("SECRET_JWT");
    expect(serialized).not.toContain("SECRET_JWT");
    expect(JSON.stringify(toPublicError(error))).not.toContain("SECRET_JWT");
  });
});

describe("classifyModelCallError image fetches by the provider", () => {
  const storyboardUrl = "https://image.mux.com/abc/storyboard.png?width=640&token=SECRET_JWT";
  const openAI = { call: "generate_summary", provider: "openai", model: "gpt-test", imageUrls: [storyboardUrl] };
  const google = { call: "generate_summary", provider: "google", model: "gemini-2.5-flash", imageUrls: [storyboardUrl] };

  function fetchFailure(upstreamStatus: number, { provider = "openai", statusCode = 400, bodyOnly = false }: { provider?: "openai" | "google"; statusCode?: number; bodyOnly?: boolean } = {}) {
    const message = `Error while downloading file. Upstream status code: ${upstreamStatus}.`;
    return new APICallError({
      message: bodyOnly ? "Bad Request" : message,
      url: provider === "openai" ? "https://api.openai.com/v1/responses" : "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
      requestBodyValues: { input: [{ type: "input_image", image_url: storyboardUrl }] },
      statusCode,
      responseBody: JSON.stringify(provider === "openai" ?
          { error: { message, type: "invalid_request_error", code: "invalid_value" } } :
          { error: { code: 400, message, status: "INVALID_ARGUMENT" } }),
    });
  }

  it("codes the provider's failed fetch of a Mux image as a Mux media fetch, by the image host's status", () => {
    expect(classifyModelCallError(fetchFailure(404), openAI)).toMatchObject({
      code: "asset_resource_not_found",
      source: "asset",
      transient: false,
      retryable: false,
      facts: { call: "generate_summary", provider: "openai", model: "gpt-test", status: 404, imageFetch: true },
    });
    expect(classifyModelCallError(fetchFailure(503), openAI)).toMatchObject({ code: "dependency_server_error", dependency: "mux_video", transient: true });
    expect(classifyModelCallError(fetchFailure(404, { provider: "google" }), google)).toMatchObject({ code: "asset_resource_not_found", source: "asset" });
  });

  it("retries a rate limit on a Mux image, and reads a match in the response body alone", () => {
    expect(classifyModelCallError(fetchFailure(429), openAI)).toMatchObject({ code: "dependency_rate_limited", dependency: "mux_video", transient: true, retryable: true });
    expect(classifyModelCallError(fetchFailure(404, { bodyOnly: true }), openAI)).toMatchObject({ code: "asset_resource_not_found", source: "asset" });
  });

  it("counts a custom playback domain's images as Mux's when its origins are passed", () => {
    const stagingUrl = "https://image.staging.mux.com/abc/storyboard.png?width=640";
    const staging = { ...openAI, imageUrls: [stagingUrl] };
    const muxOrigins = ["https://image.staging.mux.com", "https://stream.staging.mux.com"];

    expect(classifyModelCallError(fetchFailure(404), staging)).toMatchObject({ code: "model_call_unclassified", source: "internal" });
    expect(classifyModelCallError(fetchFailure(404), { ...staging, muxOrigins })).toMatchObject({ code: "asset_resource_not_found", source: "asset" });
    const download = new DownloadError({ url: stagingUrl, statusCode: 404, statusText: "Not Found" });
    expect(classifyModelCallError(download, { ...openAI, muxOrigins })).toMatchObject({ code: "asset_resource_not_found", source: "asset" });
  });

  it("reads the answer only as OpenAI's or Gemini's 400", () => {
    expect(classifyModelCallError(fetchFailure(404, { statusCode: 500 }), openAI)).not.toMatchObject({ facts: { imageFetch: true } });
    expect(classifyModelCallError(fetchFailure(404), { ...openAI, provider: "anthropic" })).toBeUndefined();
  });

  it("counts shot previews from Mux's shots manifest as Mux's", () => {
    const withShots = { ...openAI, imageUrls: [storyboardUrl, "https://artifacts.mux.com/a/x/shot_0.webp"] };

    expect(classifyModelCallError(fetchFailure(404), withShots)).toMatchObject({ code: "asset_resource_not_found", source: "asset" });
  });

  it("reads one revived across a step boundary by its name", () => {
    const original = fetchFailure(404);
    const revived = Object.assign(new Error(original.message), { name: "AI_APICallError", statusCode: 400, responseBody: original.responseBody });

    expect(classifyModelCallError(revived, openAI)).toMatchObject({ code: "asset_resource_not_found", source: "asset" });
  });

  it("doesn't blame Mux or the asset, or retry, when the prompt's images aren't all on Mux's hosts, or aren't known", () => {
    const mixed = { ...openAI, imageUrls: [storyboardUrl, "https://bucket.example.com/frame.jpg"] };
    const { imageUrls: _, ...unknown } = openAI;
    const none = { ...openAI, imageUrls: [] };

    for (const context of [mixed, unknown, none]) {
      expect(classifyModelCallError(fetchFailure(404), context)).toMatchObject({ code: "model_call_unclassified", source: "internal", facts: { imageFetch: true, status: 404 } });
    }
    for (const status of [429, 503]) {
      expect(classifyModelCallError(fetchFailure(status), mixed)).toMatchObject({ code: "model_call_unclassified", transient: false });
    }
  });

  it("resolves the call's Mux origins only once the call has failed, and leaves them out if that fails", async () => {
    const staging = { ...openAI, imageUrls: ["https://image.staging.mux.com/abc/storyboard.png"] };
    const fail = async () => {
      throw fetchFailure(404);
    };

    await expect(withContentPolicyAwareRetry(fail, { maxRetries: 0 }, { ...staging, muxOrigins: async () => ["https://image.staging.mux.com"] }))
      .rejects
      .toMatchObject({ code: "asset_resource_not_found", source: "asset" });
    await expect(withContentPolicyAwareRetry(fail, { maxRetries: 0 }, { ...staging, muxOrigins: async () => Promise.reject(new TypeError("no credentials")) }))
      .rejects
      .toMatchObject({ code: "model_call_unclassified", source: "internal" });
  });

  it("doesn't resolve the call's Mux origins when it sent no images", async () => {
    const muxOrigins = vi.fn(async () => ["https://image.mux.com"]);
    const fail = async () => {
      throw fetchFailure(429);
    };

    await expect(withContentPolicyAwareRetry(fail, { maxRetries: 0 }, { ...openAI, imageUrls: [], muxOrigins })).rejects.toBeDefined();
    expect(muxOrigins).not.toHaveBeenCalled();
  });

  it("keeps the prompt's images through modelCallError", () => {
    expect(modelCallError(fetchFailure(404), openAI)).toMatchObject({
      code: "asset_resource_not_found",
      source: "asset",
      facts: { call: "generate_summary", provider: "openai", model: "gpt-test", status: 404, imageFetch: true },
    });
  });

  it("leaves the provider's other 400s to its own rules", () => {
    const other = new APICallError({
      message: "Invalid value for 'temperature'.",
      url: "https://api.openai.com/v1/responses",
      requestBodyValues: {},
      statusCode: 400,
      responseBody: JSON.stringify({ error: { message: "Invalid value for 'temperature'.", type: "invalid_request_error", code: "invalid_value" } }),
    });

    expect(classifyModelCallError(other, openAI)).toMatchObject({ code: "dependency_request_rejected", dependency: "ai_provider" });
  });

  it("keeps the prompt's image URLs out of the message, facts, causes, the serialized record and the public view", () => {
    const error = modelCallError(fetchFailure(404), openAI);

    for (const text of [error.message, JSON.stringify(error.facts), JSON.stringify(error.causes), JSON.stringify(serializeClassification(error)), JSON.stringify(toPublicError(error))]) {
      expect(text).not.toContain("SECRET_JWT");
      expect(text).not.toContain("image.mux.com");
    }
  });
});

describe("classifyModelCallError timeouts", () => {
  it("codes our own abortSignal deadline as the provider timing out, step-retried as before", () => {
    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");

    expect(classifyModelCallError(timeout, { call: "repair_length", provider: "openai", model: "gpt-test" })).toMatchObject({
      code: "dependency_timeout",
      type: "timeout_error",
      source: "upstream",
      dependency: "ai_provider",
      transient: true,
      retryable: true,
      facts: { call: "repair_length", provider: "openai", model: "gpt-test" },
    });
  });

  it("leaves a caller's own abort unclassified", () => {
    expect(classifyModelCallError(new DOMException("aborted", "AbortError"), { call: "c", provider: "openai" })).toBeUndefined();
  });
});

describe("modelCallError", () => {
  const context = { call: "analyze_structure", provider: "google", model: "gemini-test" };

  it("codes a content-policy block, with the call's facts", () => {
    const error = modelCallError(createApiCallError(JSON.stringify({ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } })), context);

    expect(error).toMatchObject({ code: "content_policy_blocked", source: "asset", dependency: "ai_provider", transient: false, facts: { ...context, reason: "PROHIBITED_CONTENT" } });
  });

  it("codes output that doesn't match its schema, keeping its usage", () => {
    const error = modelCallError(createNoObjectGeneratedError("stop"), context);

    expect(error).toMatchObject({ code: "model_output_invalid", dependency: "ai_provider", facts: context, usage: { inputTokens: 10, totalTokens: 10 } });
  });

  it("codes a provider failure by that provider's rules", () => {
    const quota = new APICallError({
      message: "quota",
      url: "https://generativelanguage.googleapis.com/v1beta/models/gemini:generateContent",
      requestBodyValues: {},
      statusCode: 429,
      responseBody: JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", details: [{ violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel" }] }] } }),
    });

    expect(modelCallError(quota, context)).toMatchObject({ code: "provider_quota_exhausted", transient: false, retryable: false, facts: { ...context, status: 429 } });
  });

  it("codes OpenAI's spent quota by its rules, not as a rate limit", () => {
    const spent = new APICallError({
      message: "You exceeded your current quota",
      url: "https://api.openai.com/v1/responses",
      requestBodyValues: {},
      statusCode: 429,
      responseBody: JSON.stringify({ error: { message: "You exceeded your current quota", type: "insufficient_quota", code: "insufficient_quota" } }),
      isRetryable: true,
    });

    expect(modelCallError(spent, { call: "synthesis", provider: "openai", model: "gpt-test" })).toMatchObject({ code: "provider_quota_exhausted", transient: false, retryable: false });
  });

  it("accepts the AI SDK model's own provider id", () => {
    const quota = new APICallError({
      message: "quota",
      url: "https://generativelanguage.googleapis.com/v1beta/models/gemini:generateContent",
      requestBodyValues: {},
      statusCode: 429,
      responseBody: JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", details: [{ violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel" }] }] } }),
    });
    const spent = new APICallError({
      message: "quota",
      url: "https://api.openai.com/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 429,
      responseBody: JSON.stringify({ error: { message: "quota", type: "insufficient_quota", code: "insufficient_quota" } }),
    });

    expect(modelCallError(quota, { call: "x", provider: "google.generative-ai", model: "gemini-test" })).toMatchObject({ code: "provider_quota_exhausted", facts: { provider: "google" } });
    expect(modelCallError(spent, { call: "x", provider: "openai.chat", model: "gpt-test" })).toMatchObject({ code: "provider_quota_exhausted", facts: { provider: "openai" } });
  });

  it("codes a provider without rules of its own by status, not uncoded", () => {
    const outage = new APICallError({
      message: "overloaded",
      url: "https://api.anthropic.com/v1/messages",
      requestBodyValues: {},
      statusCode: 529,
      responseHeaders: { "request-id": "req_a" },
      isRetryable: true,
    });
    const rejected = new APICallError({ message: "bad", url: "https://api.anthropic.com/v1/messages", requestBodyValues: {}, statusCode: 400, isRetryable: false });
    const anthropic = { call: "synthesis", provider: "anthropic", model: "claude-test" };

    expect(modelCallError(outage, anthropic)).toMatchObject({ code: "dependency_server_error", source: "upstream", dependency: "ai_provider", transient: true, facts: { ...anthropic, status: 529 } });
    expect(modelCallError(rejected, anthropic)).toMatchObject({ code: "dependency_request_rejected", source: "internal", transient: false });
  });

  it("codes anything else as internal", () => {
    const error = modelCallError(new Error("socket hang up"), context);

    expect(error).toMatchObject({ type: "server_error", source: "internal", facts: context });
  });

  it("keeps an error that's already classified", () => {
    const classified = new MuxAiError("already", { code: "model_output_missing", type: "processing_error", source: "upstream", dependency: "ai_provider", facts: { call: "x" } });

    expect(modelCallError(classified, context)).toBe(classified);
  });
});
