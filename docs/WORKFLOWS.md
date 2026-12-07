# Workflows

Detailed documentation for each pre-built workflow.

## What are Workflows?

Workflows are production-ready functions that orchestrate complete video AI tasks from start to finish. Each workflow handles the entire process: fetching video data from Mux (transcripts, storyboards, thumbnails), formatting it appropriately for AI providers, making the AI call with optimized prompts, and returning structured, typed results.

For audio-only assets (no video track), see [Audio-Only Workflows](./AUDIO-ONLY.md).

Internally, every workflow is composed from [primitives](./PRIMITIVES.md) - the low-level building blocks that provide direct access to Mux video data. This layered architecture means you can start with workflows for common tasks, and when you need more control, drop down to primitives to build custom solutions. Think of workflows as the "batteries included" layer and primitives as the foundation you can build on.

Workflows in this project are exported with the `"use workflow"` directive, which makes them compatible with [Workflow DevKit](https://useworkflow.dev). See the [Workflow DevKit guide](./WORKFLOW-DEVKIT.md) for integration details.

## Mux Robots Workflow Names

[Mux Robots](https://www.mux.com/docs/guides/robots) runs hosted versions of many of these workflows as API jobs. Where an SDK workflow has a different name from its Robots workflow, it is also exported under the Robots name in camelCase, so `summarize` and `getSummaryAndTags` are the same function. The original names stay available.

| Robots workflow | SDK export |
| :-- | :-- |
| `ask-questions` | `askQuestions` |
| `edit-captions` | `editCaptions` |
| `generate-chapters` | `generateChapters` |
| `generate-contextual-text` | `generateContextualText` (alias of `generateText`) |
| `generate-engagement-insights` | `generateEngagementInsights` |
| `moderate` | `moderate` (alias of `getModerationScores`) |
| `summarize` | `summarize` (alias of `getSummaryAndTags`) |
| `translate-audio` | `translateAudio` |
| `translate-captions` | `translateCaptions` |
| `analyze-structure`, `find-best-thumbnails`, `find-key-moments`, `generate-premium-captions` | None. These run only in Robots. |

`hasBurnedInCaptions` and `generateEmbeddings` have no public Robots workflow.

The names match, but the interfaces don't. The SDK takes camelCase options, runs in your own code with your own provider keys, and returns its result directly. Robots takes snake_case `parameters` over HTTP, picks the provider and model itself, and returns results through a job you poll or receive by webhook. Robots also exposes a narrower set of controls than the SDK (for example `output_steering` rather than full prompt overrides), and the SDK offers options Robots doesn't, such as choosing a provider or a moderation service.

## Scoped Execution

Content-analysis workflows can be limited to an asset-relative time range:

```typescript
const result = await getSummaryAndTags(assetId, {
  scope: {
    startTime: 30, // Inclusive, in seconds
    endTime: 90, // Exclusive, in seconds
  },
});
```

Either boundary can be omitted. Scoped execution is available for
summarization, moderation, burned-in caption detection, question answering,
chapter generation, embeddings, and text generation. Visual workflows request a scoped
storyboard or scoped thumbnails, and transcript-based workflows include only
cues that overlap the range. Returned timestamps remain relative to the full
asset.

## Video Summarization

Generate AI-powered titles, descriptions, and tags from video content.

```typescript
import { getSummaryAndTags } from "@mux/ai/workflows";

const result = await getSummaryAndTags("your-mux-asset-id", {
  provider: "anthropic",
  tone: "professional"
});

console.log(result.title); // Short, descriptive title
console.log(result.description); // Detailed description
console.log(result.tags); // Array of relevant keywords
```

### Image Submission Modes

Choose between two methods for submitting images to AI providers:

**URL Mode (Default):**

- Fast initial response
- Lower bandwidth usage
- Relies on AI provider's image downloading
- May encounter timeouts with slow/unreliable image sources

**Base64 Mode (Recommended for Production):**

- Downloads images locally with robust retry logic
- Eliminates AI provider timeout issues
- Better control over slow TTFB and network issues
- Slightly higher bandwidth usage but more reliable results
- For OpenAI: submits images as base64 data URIs
- For Anthropic/Google: the AI SDK handles converting the base64 payload into the provider-specific format automatically

```typescript
// High reliability mode - recommended for production
const result = await getSummaryAndTags(assetId, {
  imageSubmissionMode: "base64",
  imageDownloadOptions: {
    timeout: 15000, // 15s timeout per image
    retries: 3, // Retry failed downloads 3x
    retryDelay: 1000, // 1s base delay with exponential backoff
    exponentialBackoff: true
  }
});
```

### Custom Prompts

Customize specific sections of the prompt for different use cases:

```typescript
// SEO-optimized metadata
const seoResult = await getSummaryAndTags(assetId, {
  promptOverrides: {
    task: "Generate SEO-optimized metadata for search engines.",
    title: "Create a search-optimized title (50-60 chars) with primary keyword.",
    keywords: "Focus on high search volume and long-tail keywords.",
  },
});
```

See [API Reference](./API.md#custom-prompts-with-promptoverrides) for more examples.

## Content Moderation

Analyze a Mux asset for inappropriate material using OpenAI, Hive, or Google Vision SafeSearch.

By default both surfaces are moderated where available, and anything skipped is reported in the result:

- **Thumbnails** — sampled video frames. Skipped for audio-only assets (`thumbnailModeration.skipReason: "no_video_track"`) or when there is no thumbnail timestamp within `scope` (`"no_video_in_scope"`).
- **Transcript** — caption text in time windows. Skipped when there's no ready caption track or nothing to moderate (`transcriptModeration.skipReason`). Only OpenAI supports text moderation — Hive and Google Vision are image-only and skip it. Pass `includeTranscript: false` to moderate video assets on thumbnails only (`skipReason: "disabled"`); audio-only assets ignore it.

A surface that ran but errored on every item is reported as `failed` (with an `errorMessage`) rather than `completed`, and `coverage.isLowConfidence` is set. The call throws if nothing can be moderated at all.

```typescript
import { getModerationScores } from "@mux/ai/workflows";

// Analyze with OpenAI (default)
const result = await getModerationScores("your-mux-asset-id", {
  thresholds: { sexual: 0.7, violence: 0.8 }
});

console.log(result.maxScores); // Highest scores across all thumbnails and transcript windows
console.log(result.exceedsThreshold); // true if content should be flagged
console.log(result.thumbnailModeration, result.transcriptModeration); // per-surface status + skip reason
console.log(result.coverage); // thumbnail sample coverage and low-confidence metadata

// Use Hive for visual moderation
const hiveResult = await getModerationScores("your-mux-asset-id", {
  provider: "hive",
  thresholds: { sexual: 0.9, violence: 0.9 },
});

// Use Google Vision SafeSearch
const visionResult = await getModerationScores("your-mux-asset-id", {
  provider: "google-vision-api",
});
```

### Provider Comparison

- **OpenAI**: Uses the `omni-moderation-latest` model with dedicated moderation API. The only provider that moderates transcript text (multilingual).
- **Hive**: Visual moderation only in this workflow. The transcript surface is skipped (`unsupported_provider`), so audio-only assets throw because nothing can be moderated.
- **Google Vision API**: SafeSearch detection. Image-only — the transcript surface is skipped and audio-only assets throw a clear error. SafeSearch returns discrete `Likelihood` buckets (`UNKNOWN`..`VERY_LIKELY`) which are linearly mapped onto 0..1 (so `LIKELY` ≈ 0.8, `VERY_LIKELY` = 1.0). Only `adult` and `violence` likelihoods are surfaced; `racy`, `spoof`, and `medical` are ignored. We've observed some instability in the `adult` measurement that can produce false positives, so you may want to tune your `sexual` threshold up when using Google Vision.

## Burned-in Caption Detection

Detect hardcoded subtitles permanently embedded in video frames.

```typescript
import { hasBurnedInCaptions } from "@mux/ai/workflows";

const result = await hasBurnedInCaptions("your-mux-asset-id", {
  provider: "openai"
});

console.log(result.hasBurnedInCaptions); // true/false
console.log(result.confidence); // 0.0-1.0 confidence score
console.log(result.detectedLanguage); // Language if captions detected
```

### Detection Logic

- Analyzes video storyboard frames to identify text overlays
- Distinguishes between actual captions and marketing/end-card text
- Text appearing only in final 1-2 frames is classified as marketing copy
- Caption text must appear across multiple frames throughout the timeline
- Optimized prompts minimize false positives

## Ask Questions

For video classification and structured questions about assets hosted on Mux, start with the [Mux Robots `ask-questions` API](https://www.mux.com/docs/guides/robots-ask-questions) when its controls fit your task. It returns answers, confidence scores, and reasoning using your Mux credentials, with no separate AI-provider key. Mux prepares the video inputs and runs the model; receive completed results through a webhook or poll the job.

Use the SDK's `askQuestions` workflow below when you need your own provider, model, prompts, or custom pipeline running in your application.

Answer questions about asset content by analyzing storyboard frames and optional transcripts. For audio-only assets, this workflow analyzes transcript text only. By default, answers are "yes"/"no", but you can specify different allowed answers per question.

```typescript
import { askQuestions } from "@mux/ai/workflows";

// Single question
const result = await askQuestions("your-mux-asset-id", [
  { question: "Does this video contain cooking?" }
], {
  provider: "openai"
});

console.log(result.answers[0].answer); // "yes" or "no" by default
console.log(result.answers[0].confidence); // 0.0-1.0 confidence score
console.log(result.answers[0].reasoning); // AI's explanation
console.log(result.answers[0].timestamp); // Seconds from the start of the asset to the supporting moment (omitted if none)
```

### Multiple Questions

Process multiple questions in a single API call for efficiency:

```typescript
const result = await askQuestions(assetId, [
  { question: "Does this video contain people?" },
  { question: "Is this video in color?" },
  { question: "Does this video contain violence?" },
  { question: "Is this suitable for children?" }
]);

// Process all answers
result.answers.forEach(answer => {
  console.log(`Q: ${answer.question}`);
  console.log(`A: ${answer.answer} (${Math.round(answer.confidence * 100)}% confident)`);
  console.log(`Reasoning: ${answer.reasoning}\n`);
});
```

### Use Cases

- **Content Classification:** "Is this a product demo?", "Does this contain advertisements?"
- **Content Moderation:** "Does this show violence?", "Is there inappropriate content?"
- **Quality Checks:** "Is the audio clear?", "Is the lighting professional?"
- **Accessibility Audits:** "Are there visual text elements?", "Does this rely only on audio?"
- **Metadata Validation:** "Does the content match the title?", "Is this in English?"

### Per-question Answer Options

Each question can specify its own allowed answers, so classification scales and enumerations can sit alongside simple yes/no checks in a single call. Questions without `answerOptions` default to `["yes", "no"]`:

```typescript
const result = await askQuestions(assetId, [
  { question: "Does this video contain people?" }, // answer options default to yes/no
  { question: "What is the primary content type?", answerOptions: ["tutorial", "entertainment", "news", "advertisement"] },
  { question: "What is the production quality?", answerOptions: ["amateur", "semi-pro", "professional"] },
  { question: "What is the primary spoken language?", answerOptions: ["english", "spanish", "french", "other"] },
]);
```

### Configuration Options

```typescript
const result = await askQuestions(assetId, questions, {
  provider: "openai", // "openai", "anthropic", "google", "baseten", or "openai-compatible" (default: "openai")
  model: "gpt-5-mini", // Override default model
  includeTranscript: true, // Include transcript (default: true)
  cleanTranscript: true, // Convert the transcript from WebVTT to timestamped plain text (default: true)
  storyboardWidth: 640 // Storyboard resolution in pixels (default: 640)
});
```

### Free-form Replies (Experimental)

> ⚠️ **Experimental**
>
> By default, answers are constrained to the values in `answerOptions` (or
> `["yes", "no"]`). Setting `freeFormReply: true` on a question lets the
> model reply with open-ended prose instead. `freeFormReply` and
> `answerOptions` are mutually exclusive — setting both throws a
> validation error.
>
> Use this only when you genuinely need open-ended answers (describing a
> scene, extracting a quoted line, summarising a segment). The
> constrained-enum mode is the safer default — restricting answers to a
> fixed set prevents arbitrary prose on the output channel. Free-form
> answers are still length-capped (`maxFreeFormAnswerLength`, default 500)
> and still pass through the output-safety scrubber.

```typescript
const result = await askQuestions(assetId, [
  { question: "Is this video about glasses?" }, // constrained yes/no
  {
    question: "Describe the primary subject of the video in one sentence.",
    freeFormReply: true,
  },
  {
    question: "What is the primary subject?",
    answerOptions: ["glasses", "watches", "shoes", "hats"],
  }, // constrained enum
], {
  maxFreeFormAnswerLength: 300,
});

console.log(result.answers[1].answer); // e.g. "A pair of tortoiseshell glasses..."
```

### Tips for Effective Questions

- **Be specific:** "Does this show a person cooking in a kitchen?" vs "Does this have food?"
- **Frame positively:** "Is this video in color?" vs "Is this video not black and white?"
- **Avoid ambiguity:** Questions should have clear answers that map to your allowed options
- **Use objective criteria:** Focus on observable evidence rather than subjective opinions

### Transcript Integration

When `includeTranscript` is enabled (default), the AI considers both visual frames and audio/dialogue:

```typescript
// Without transcript - visual analysis only
const visualOnly = await askQuestions(assetId, [
  { question: "Does someone speak in this video?" }
], {
  includeTranscript: false
});

// With transcript - analyzes both visual and audio
const withAudio = await askQuestions(assetId, [
  { question: "Does someone speak in this video?" }
], {
  includeTranscript: true
});
```

The AI will prioritize visual evidence when transcript and visuals conflict.

For audio-only assets, transcript support is required:

```typescript
const audioOnlyResult = await askQuestions(audioOnlyAssetId, [
  { question: "Is there spoken dialogue in this content?" }
], {
  includeTranscript: true
});
```

## Engagement Insights

Generate AI-powered explanations of viewer engagement patterns by analyzing hotspot data, heatmap statistics, visual frames, and transcripts.

```typescript
import { generateEngagementInsights } from "@mux/ai/workflows";

const result = await generateEngagementInsights("your-mux-asset-id", {
  provider: "openai",
  hotspotLimit: 5
});

// Per-moment insights
result.momentInsights.forEach(insight => {
  console.log(`${insight.timestamp}: ${insight.insight}`);
});

// Overall analysis
console.log(result.overallInsight.summary);
console.log("Trends:", result.overallInsight.trends);
```

### Requirements

- Asset must have engagement data (views with re-watch activity)
- Engagement data is pulled from the specified timeframe (default: 7 days)
- For audio-only assets, visual analysis is skipped

### Configuration Options

```typescript
const result = await generateEngagementInsights(assetId, {
  provider: "openai", // "openai", "anthropic", "google", "baseten", or "openai-compatible"
  hotspotLimit: 5, // Moments per direction (1-10, default: 5). Up to 2x total.
  timeframe: "7:days", // "1:hour", "24:hours", "7:days", "30:days"
  skipShots: false, // Skip shots polling, use thumbnails (default: false)
});
```

### How It Works

The workflow combines multiple data sources for comprehensive analysis:

1. **Fetches engagement data** - Both peaks (high engagement) and valleys (low engagement) from Mux Data API
2. **Fetches visual context** - Scene-representative frames via shots API (falls back to thumbnails if unavailable)
3. **Fetches heatmap data** - Full engagement curve for context
4. **Analyzes transcript** - Matches transcript segments to engagement moments
5. **Generates AI insights** - Explains patterns based on observable evidence from visuals and transcript

### Output Structure

```typescript
{
  assetId: "abc123",
  momentInsights: [
    {
      startMs: 86922,
      endMs: 90331,
      timestamp: "1:26",
      engagementScore: 0.875, // 0-1 normalized score
      insight: "The cooking demonstration shows...",
    }
  ],
  overallInsight: {
    summary: "This video has strong engagement during...",
    trends: [
      "Engagement peaks during visual demonstrations",
      "Significant 40% drop after intro"
    ],
  },
  usage: {...} // Token usage stats
}
```

### Use Cases

- **Content Optimization**: Identify what works and what doesn't in your videos
- **Audience Analysis**: Understand which content types drive re-watching
- **Pacing Improvements**: Find moments where viewers drop off
- **A/B Testing**: Compare engagement patterns across video variations
- **Creator Insights**: Provide engagement feedback to content creators

### Best Practices

- Use a **7-day timeframe** (default) for stable engagement data
- Increase **timeframe** for newer videos that haven't accumulated views
- Use **`skipShots: true`** for latency-sensitive API endpoints (saves up to 30s)
- Videos need sufficient view data — new or low-view videos may not have engagement data
- Audio-only assets work but lack visual analysis
- The heatmap is 100 data points regardless of video length — each point represents 1/100th of the video

## Chapter Generation

Generate AI-powered chapter markers from video or audio transcripts.

```typescript
import { generateChapters } from "@mux/ai/workflows";

const result = await generateChapters("your-mux-asset-id", {
  provider: "openai"
});

console.log(result.chapters); // Array of {startTime: number, title: string}

// Use with Mux Player
const player = document.querySelector("mux-player");
player.addChapters(result.chapters);
```

### Requirements

- Asset must have a ready caption/transcript track
- When `languageCode` is omitted, prefers an English track if available
- Uses existing auto-generated or uploaded captions/transcripts

## Embeddings

Generate vector embeddings for semantic search over video or audio transcripts.

```typescript
import { generateEmbeddings } from "@mux/ai/workflows";

// Token-based chunking
const result = await generateEmbeddings("your-mux-asset-id", {
  provider: "openai",
  chunkingStrategy: {
    type: "token",
    maxTokens: 500,
    overlap: 100
  }
});

console.log(result.chunks); // Array of chunk embeddings with timestamps
console.log(result.averagedEmbedding); // Single embedding for entire transcript

// Store chunks in vector database for timestamp-accurate search
for (const chunk of result.chunks) {
  await vectorDB.insert({
    id: `${result.assetId}:${chunk.chunkId}`,
    embedding: chunk.embedding,
    startTime: chunk.metadata.startTime,
    endTime: chunk.metadata.endTime
  });
}
```

### Chunking Strategies

**Token-based Chunking:**

- Splits transcript by token count
- Simple overlap between chunks
- Good for general semantic search

**VTT-based Chunking:**

- Respects caption cue boundaries
- Overlap measured in cues
- Better preserves natural speech breaks

```typescript
// VTT-based chunking
const vttResult = await generateEmbeddings("your-mux-asset-id", {
  provider: "google",
  chunkingStrategy: {
    type: "vtt",
    maxTokens: 500,
    overlapCues: 2
  }
});
```

## Text Generation

Write a set of source-grounded text artifacts (social posts, blog posts, newsletter entries) from a video or audio asset. One editorial brief is extracted from the transcript first, and every requested artifact is written from that shared brief, so the whole set stays coherent and grounded in what the source actually says.

```typescript
import { generateText } from "@mux/ai/workflows";

const result = await generateText("your-mux-asset-id", {
  provider: "openai",
  variants: [
    { key: "product_led", instructions: "Use a promotional, product-led angle." },
    { key: "insight_led" }, // an independent take on the same brief
  ],
  artifacts: [
    { key: "x_post", channel: "x" },
    { key: "blog_post", maxLength: { unit: "words", value: 800 }, format: "markdown" },
  ],
  audience: "Video developers",
  voice: "conversational",
  callToAction: "soft",
  brandTerms: ["Mux"],
});

for (const variant of result.variants) {
  for (const artifact of variant.artifacts) {
    console.log(variant.key, artifact.key, artifact.content);
  }
}
```

### Requirements

- Asset must have a ready caption/transcript track. The transcript is the authoritative source for names, claims, and meaning.
- Video assets attach a scoped storyboard to the brief as visual context. Audio-only assets write from the transcript alone.

### Artifacts and Variants

- `artifacts` (1-5, unique snake_case keys) are the deliverables. Each accepts an optional `channel` (`generic`, `x`, `linkedin`, `facebook`, `instagram`, `tiktok`, `youtube`) whose conventions guide the writing and set a default length cap, an optional `maxLength` hard cap in characters or words, an optional `format`, and optional bounded `instructions`. With the `generic` channel, the composition scales with the length budget: a short cap produces a tight standalone piece, a large cap produces developed prose.
- `format` is `plain` (default) or `markdown`. Plain text forbids Markdown syntax entirely, so the output can be dropped into any text field; choose `markdown` for blog posts and newsletters that render it.
- `variants` (1-5, unique keys) each receive the complete artifact set. A variant key is only an identifier. Omit `instructions` for an independent take on the same brief, or supply them for a deliberate angle. When `variants` is omitted a single `default` variant is written.
- Length caps are enforced after generation using Unicode code points and locale-aware word segmentation. Prompts aim for about 85% of each cap to leave headroom for model miscounting: a 300-word cap asks for about 255 words, while text up to 300 words is accepted. An over-cap draft uses the shared paragraph repair API: select spans, allocate budgets, send only those paragraphs, assemble locally, and recheck every cap. It allows at most two repair calls and preserves attempt usage on failure. Unresolved limits produce a retryable `processing_error`; typed failures retain their public classification and retryability. Policy blocks/refusals remain non-retryable `content_policy_error`s, output-limit truncation remains a non-retryable `processing_error`, and provider failures retain their retryability. It uses the selected provider/model, disabling reasoning for supported OpenAI models. Empty or double-escaped drafts retain one full-prompt generation/format correction. Final artifacts still pass through the output-safety scrubber. `x` artifacts are held to 280 characters regardless of the requested unit.
- Artifacts are written in parallel batches of five, and token usage from every completed call is preserved on the error when one fails.

| Channel | Default cap |
| --- | --- |
| `generic` | 300 words |
| `x` | 280 characters (hard ceiling) |
| `linkedin` | 300 words |
| `facebook` | 250 words |
| `instagram` | 1500 characters |
| `tiktok` | 100 words |
| `youtube` | 250 words |

### Reusing paragraph repair

The same API used by `generateText` is exported from `@mux/ai/workflows` for
use in other workflows and applications. It currently handles word/character caps by editing
paragraphs; it is not a generic arbitrary-output repair system.

```typescript
import { createOpenAI } from "@ai-sdk/openai";
import { repairText } from "@mux/ai/workflows";

const repaired = await repairText({
  content: draft,
  limits: [{ unit: "words", value: 150 }],
  protectedTerms: ["Mux"],
  model: createOpenAI().responses("gpt-6-luna"),
  providerOptions: { openai: { reasoningEffort: "none", store: false } },
});
if (repaired.status === "valid") {
  // Run the caller's output-safety checks before delivery.
  useRepairedText(repaired.content);
}
// Retain repaired.attempts[*].call.usage, including failures.
```

`runTextRepairLoop` accepts a generation callback with caller-owned usage data;
`createTextRepairGenerator` supplies an AI SDK callback, and
`repairText` combines them. `planTextRepair`, `repairJsonSchema`, and
`applyTextRepair` expose the current planning/assembly operations. Their typed
plans and results keep generation independent of local validation, allowing
other models and orchestration later without duplicating this policy.

Untouched text/separators and protected literal terms are preserved. Exact
length validity does not prove factual equivalence or editorial quality;
callers own semantic review and output-safety filtering. When using Workflow
DevKit, invoke model-backed repair inside a durable step; these helpers do not
create steps or persist usage themselves. `generateText` already calls it from
its artifact step and accounts every attempt. Helpers use the supplied model
without switching providers, so callers own per-provider usage attribution.

The repair adapter disables AI SDK transport retries and stops on provider
failure. Callers own transient retry/backoff at the job orchestration level and
must respect the failure's retryability. Wrapping the repair callback in a retry
loop would expand the bounded two-call repair budget.

### Steering

`audience`, `voice`, `callToAction`, and `brandTerms` apply to every artifact and are best-effort guidance. They are bounded (audience 160 characters; up to 10 brand terms of 40 characters, 240 combined) and are rendered into dedicated prompt sections, so they cannot override the grounding and safety rules.

### Shot Frames

Set `useShots: true` on a video asset to attach an evenly distributed sample of up to 24 shot frames alongside the storyboard. The workflow only reads shots that are already generated; it never requests or waits for them. When shots are not ready it logs a warning and continues with the storyboard alone, matching `generateEngagementInsights`. To guarantee shots are used, generate them first with `waitForShotsForAsset` from `@mux/ai/primitives`. Not supported for audio-only assets.

### Output Safety

The editorial brief is scrubbed before any artifact is written: leaked list entries are dropped and a leaked headline field fails the run with a retryable `processing_error`, so a transcript-borne injection is caught after one model call rather than multiplied across the set. Every artifact then passes through the same scrubber. A suppressed artifact is returned with empty `content`, and `result.safety.scrubbedFields` names it, so callers can retry or fall back rather than publish a leaked prompt.

`audience`, `voice`, `callToAction`, `brandTerms`, and per-item `instructions` are rendered into the user turn in dedicated sections, never into the system prompt, and `languageCode` / `outputLanguageCode` must be well-formed BCP 47 tags.

## Caption Translation

Translate existing captions to different languages and add as new tracks (video or audio-only assets).

```typescript
import { translateCaptions } from "@mux/ai/workflows";

// Translate a caption track to Spanish and upload to Mux
const result = await translateCaptions(
  "your-mux-asset-id",
  "your-track-id", // source caption track ID
  "es", // target language
  {
    provider: "google",
    model: "gemini-3-flash-preview"
  }
);

console.log(result.uploadedTrackId); // New Mux track ID
console.log(result.presignedUrl); // S3 file URL
console.log(result.translatedVtt); // Translated VTT content
```

By default, `translateCaptions` uses VTT-aware chunking. Every asset is split into cue-aligned chunks bounded by `maxCuesPerChunk` and `maxCueTextTokensPerChunk`; assets longer than `minimumAssetDurationSeconds` are additionally grouped into duration-based chunks. The final VTT is rebuilt locally.

```typescript
// Override chunking behavior for large assets
const result = await translateCaptions("your-mux-asset-id", "your-track-id", "es", {
  provider: "anthropic",
  chunking: {
    enabled: true,
    minimumAssetDurationSeconds: 20 * 60,
    targetChunkDurationSeconds: 15 * 60,
    maxConcurrentTranslations: 3,
    maxCuesPerChunk: 60,
    maxCueTextTokensPerChunk: 1500,
  },
});
```

Set `chunking.enabled` to `false` if you want to force a single structured translation request for the full caption file.

Use `neverTranslate` to keep brand names, product names, or other proper nouns verbatim in the translated output:

```typescript
const result = await translateCaptions("your-mux-asset-id", "your-track-id", "es", {
  provider: "openai",
  neverTranslate: ["Mux", "GIF"],
});

if (result.neverTranslateTermsPreserved === false) {
  // At least one term did not survive translation verbatim
}
```

Enforcement is prompt-based: the terms are passed to the model with an instruction to preserve them verbatim, then each term's occurrence count in the source is compared against the translated output. Shortfalls set `neverTranslateTermsPreserved` to `false` — the library never rewrites the translation to repair them.

### Replacing Existing Tracks

Mux requires text track names to be unique on an asset (case-insensitive), and a track that is still `preparing` or has `errored` holds its name. By default `translateCaptions` rejects before translating if the asset already has a subtitles track in the target language or a text track with the target name. Use `replaceExistingTracks` to replace them instead:

```typescript
const result = await translateCaptions("your-mux-asset-id", "your-track-id", "es", {
  provider: "openai",
  replaceExistingTracks: "replace_generated", // or "replace_all"
  trackName: "Español", // optional, defaults to "Spanish (Auto-translated)"
});

console.log(result.replacedTracks); // Tracks deleted to make room for the new one
```

`"replace_generated"` only removes Mux-generated (ASR) tracks and rejects if a human-uploaded track is in the way; `"replace_all"` removes everything in the same language or with the same name. The check runs against a fresh copy of the asset immediately before the track is created. Language matching ignores region subtags, so `en-US` and `en` are treated as the same language.

### S3-Compatible Storage Requirements

Caption translation requires S3-compatible storage to host VTT files for Mux ingestion.

**Supported Providers:**

- **AWS S3** - Amazon's object storage
- **DigitalOcean Spaces** - S3-compatible with CDN
- **Cloudflare R2** - Zero egress fees
- **MinIO** - Self-hosted S3 alternative
- **Backblaze B2** - Cost-effective storage
- **Wasabi** - Hot cloud storage

**Configuration:**

Set environment variables:

```bash
S3_ENDPOINT=https://your-s3-endpoint.com
S3_REGION=auto
S3_BUCKET=your-bucket-name
S3_ACCESS_KEY_ID=your-access-key
S3_SECRET_ACCESS_KEY=your-secret-key
```

`s3Endpoint`, `s3Region` and `s3Bucket` can also be used to override the environment varialbes

```typescript
const result = await translateCaptions(assetId, "your-track-id", "es", {
  provider: "anthropic",
  s3Endpoint: "https://your-endpoint.com",
  s3Region: "auto",
  s3Bucket: "your-bucket",
});
```

> **⚠️ Important:** Workflow Dev Kit serializes workflow inputs/outputs. Do not pass plaintext secrets as workflow args.
> Use the `encryptForWorkflow` helper and pass `credentials` to workflows when running multi-tenant.
> `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` must still be set as ENV vars on the execution host.


**Why S3 Storage?**

Mux requires a publicly accessible URL to ingest subtitle tracks. The translation workflow:

1. Uploads translated VTT to your S3 storage
2. Generates a presigned URL for secure access
3. Mux fetches the file using the presigned URL
4. File remains in your storage for future use

### Supported Languages

All ISO 639-1 language codes are automatically supported using `Intl.DisplayNames`. Examples: Spanish (es), French (fr), German (de), Italian (it), Portuguese (pt), Polish (pl), Japanese (ja), Korean (ko), Chinese (zh), Russian (ru), Arabic (ar), Hindi (hi), Thai (th), Swahili (sw), and many more.

## Caption Editing

Edit existing captions with LLM-powered profanity censorship, static find/replace, speaker-label replacement, or a combination of these operations. Optionally upload the edited track to Mux.

```typescript
import { editCaptions } from "@mux/ai/workflows";

const result = await editCaptions("your-mux-asset-id", "track-id", {
  provider: "anthropic",
  autoCensorProfanity: { mode: "blank" },
  replacements: [
    { find: "Mucks", replace: "Mux" },
  ],
  speakerReplacements: [
    { find: "speaker_0", replace: "Alice" },
  ],
});

console.log(result.totalReplacementCount); // Total replacements across all operations
console.log(result.autoCensorProfanity?.replacements); // Each censored word with cue timing
console.log(result.editedVtt); // Edited VTT content
console.log(result.uploadedTrackId); // New Mux track ID
```

### Auto-Censor Profanity

LLM-powered profanity detection and censorship. Requires a `provider`.

#### Censor Modes

Choose how profanity is replaced:

| Mode | Example | Description |
| --- | --- | --- |
| `"blank"` (default) | `shit` → `[____]` | Bracketed underscores matching word length |
| `"remove"` | `shit` → *(removed)* | Word removed entirely |
| `"mask"` | `shit` → `????` | Question marks matching word length |

#### Override Lists

Fine-tune what gets censored with `alwaysCensor` and `neverCensor`:

```typescript
const result = await editCaptions(assetId, trackId, {
  provider: "openai",
  autoCensorProfanity: {
    mode: "mask",
    alwaysCensor: ["brandname", "competitor"], // Always censor these, even if LLM doesn't flag them
    neverCensor: ["damn", "hell"], // Never censor these, even if LLM flags them
  },
});
```

`neverCensor` takes precedence when a word appears in both lists.

### Static Replacements

Apply deterministic find/replace pairs without an LLM. No `provider` needed when used alone:

```typescript
const result = await editCaptions(assetId, trackId, {
  replacements: [
    { find: "Mucks", replace: "Mux" },
    { find: "gonna", replace: "going to" },
  ],
});
```

Replacements use word-boundary matching and are case-sensitive by default. Set `caseSensitive: false` on an individual entry to match regardless of case:

```typescript
const result = await editCaptions(assetId, trackId, {
  replacements: [
    { find: "Mucks", replace: "Mux" }, // case-sensitive (default)
    { find: "gonna", replace: "going to", caseSensitive: false }, // matches "Gonna", "GONNA", etc.
  ],
});
```

### Speaker Replacements

Rename bracketed speaker labels without replacing matching text elsewhere in a cue:

```typescript
const result = await editCaptions(assetId, trackId, {
  speakerReplacements: [
    { find: "speaker_0", replace: "Alice" },
  ],
});
```

The `find` and `replace` values omit the surrounding brackets. For example, the configuration above changes a leading `[speaker_0]` cue label to `[Alice]`.

### Application Order

1. `autoCensorProfanity` applied first (LLM analyses original text, censorship applied to VTT)
2. `speakerReplacements` applied second and only to bracketed labels at the start of cues
3. Static `replacements` applied last (deterministic, operates on the post-censorship VTT)

### How It Works

1. Downloads the VTT caption track from Mux
2. Extracts plain text from the original VTT and sends it to the LLM for profanity detection (if `autoCensorProfanity` is set)
3. The LLM returns a list of profane words (not a rewritten VTT) — this guarantees format preservation
4. Merges `alwaysCensor` and filters `neverCensor` from the detected list
5. Applies profanity censorship to the VTT
6. Applies speaker-label replacements and static replacements (if provided)
7. Uploads the edited VTT to S3
8. Replaces the source track on Mux with the edited one, under the same name and language (configurable, see below)

### Replacing or Keeping the Source Track

By default (`replaceExistingTracks: "replace"`) the edited track takes the source track's place: the source is deleted and the edited track is created under the source's name, language, and `closed_captions` flag. No other track is touched. If Mux rejects the new track after the source was deleted, the source is restored from the VTT that was fetched.

With `replaceExistingTracks: "fail"` nothing is deleted and the edited track is added alongside the source, so `trackName` is required and must differ from the source's name.

Mux requires text track names to be unique on an asset, so `editCaptions` checks the edited track's name (`trackName`, or the source's name by default) before doing any editing. If a track other than the source already has that name, it rejects with a validation error before any tokens are spent or anything is deleted. Other tracks in the same language don't matter: an auto-generated track next to the one you're editing is left alone.

The name is checked again right before the edited track is written. If a track with that name appeared in the meantime, nothing is written, and a source that was already deleted is restored.

```typescript
// Keep the source and add a cleaned copy alongside it.
const kept = await editCaptions(assetId, trackId, {
  replacements: [{ find: "Mucks", replace: "Mux" }],
  replaceExistingTracks: "fail",
  trackName: "English (clean)",
});
```

`deleteOriginalTrack` and `trackNameSuffix` are deprecated. Setting either keeps the previous behaviour (create `<source name> (edited)`, then delete the source) and cannot be combined with `replaceExistingTracks` or `trackName`.

### S3-Compatible Storage Requirements

Caption editing requires the same S3-compatible storage as [caption translation](#caption-translation) when uploading to Mux. See that section for supported providers and configuration.

### Configuration

```typescript
const result = await editCaptions(assetId, trackId, {
  provider: "anthropic", // Required when using autoCensorProfanity
  model: "claude-sonnet-5-5", // Override default model
  autoCensorProfanity: {
    mode: "blank", // "blank", "remove", or "mask" (default: "blank")
    alwaysCensor: [], // Words to always censor
    neverCensor: [], // Words to never censor
  },
  replacements: [ // Static find/replace pairs
    { find: "Mucks", replace: "Mux" },
  ],
  speakerReplacements: [ // Leading bracketed speaker-label replacements
    { find: "speaker_0", replace: "Alice" },
  ],
  uploadToMux: true, // Upload edited track to Mux (default: true)
  replaceExistingTracks: "replace", // "replace" (default) or "fail"
  trackName: "English", // Defaults to the source track's name
});
```

## Audio Dubbing

Create AI-dubbed audio tracks using ElevenLabs voice cloning (video or audio-only assets).

```typescript
import { translateAudio } from "@mux/ai/workflows";

// Create dubbed audio and upload to Mux
// Uses default audio track; source language auto-detected unless provided
const result = await translateAudio(
  "your-mux-asset-id",
  "es", // target language
  {
    provider: "elevenlabs",
    fromLanguageCode: "en", // optional source language
    numSpeakers: 0 // Auto-detect speakers
  }
);

console.log(result.dubbingId); // ElevenLabs project ID
console.log(result.uploadedTrackId); // New Mux audio track ID
console.log(result.presignedUrl); // S3 audio file URL; extension matches the audio format
```

### Requirements

- Asset must have an `audio.m4a` static rendition (auto-requested if missing; a rendition the workflow creates is deleted afterwards by default, configurable via `staticRenditionCleanup: "delete" | "keep"`)
- Assets on the deprecated [`mp4_support`](https://www.mux.com/docs/guides/enable-static-mp4-renditions-using-mp4-support) option are dubbed from their existing files, never modified: `audio.m4a` for `audio-only` and `audio-only,capped-1080p`, `capped-1080p.mp4` for `capped-1080p`, and `low.mp4` for `standard`. A file over 1 GB is rejected before dubbing; move the asset to the [Static Renditions API](https://www.mux.com/docs/guides/enable-static-mp4-renditions) and add an `audio-only` rendition instead.
- An audio track to dub (video-only assets are rejected with a `validation_error`)
- Mux does not support adding audio tracks to clips, assets from a live stream (including finished recordings), or audio-only assets. With the default `uploadToMux: true` these are rejected with a `validation_error` before dubbing starts; pass `uploadToMux: false, uploadToS3: true` to dub them and use the file from `presignedUrl`
- ElevenLabs API key with access to Dubbing v1
- S3-compatible storage (same as caption translation)

### Supported Languages

`translateAudio` uses ElevenLabs' `dubbing_v1` model. See its [supported languages](https://elevenlabs.io/docs/help-center/product/dubbing/which-languages-are-supported-in-dubbing#dubbing-v1) and pass a language tag such as `es` (Spanish), `ur` (Urdu), or `yue` (Cantonese). Known ISO 639-3 aliases, such as `spa` and `urd`, are normalized automatically.

Tags with region or script subtags are accepted, but dubbing uses only the primary language. For example, `pt-BR` requests Portuguese dubbing while the Mux track retains `pt-br`; it does not select a Brazilian Portuguese dialect. ElevenLabs validates the primary target language when the project is created, after any required Mux rendition preparation. Track names are generated from the language name, such as `"Spanish (Auto-dubbed)"`, unless `trackName` is provided.

### Audio Dubbing Workflow

1. Checks asset has audio.m4a static rendition (requests one if missing, waiting up to 30 minutes for it; `mp4_support` assets use their existing files instead)
2. Hands ElevenLabs the default audio rendition URL, signing it for signed playback assets
3. Creates an ElevenLabs project with `dubbing_v1` and the first target language (source language auto-detected unless `fromLanguageCode` is set)
4. Polls the project and language target until the target completes (default two-hour dubbing timeout)
5. Downloads the dubbed audio from the target's signed URL, preserving its format, such as FLAC
6. Uploads to S3-compatible storage
7. Generates presigned URL (default 24-hour expiry, configurable via `s3SignedUrlExpirySeconds`)
8. Adds new audio track to Mux asset, replacing existing same-language or same-name audio tracks according to `replaceExistingTracks`
9. Track name: "{Language} (Auto-dubbed)", or `trackName`
10. Deletes the static rendition if this run created it (default; set `staticRenditionCleanup: "keep"` to retain it). Runs on failure paths too, and the outcome is reported in `result.staticRenditionCleanup`.

ElevenLabs charges for the first language when a project is created. If creation times out or its response is lost, check your ElevenLabs account before starting another run. The workflow does not automatically retry creation. See the [API reference](./API.md#translateaudioassetid-tolanguagecode-options) for output fields, retry behavior, and timeout options.

### Replacing Existing Tracks

By default `translateAudio` rejects before dubbing starts if the asset already has an audio track in the target language or with the target name, so a re-dub never pays ElevenLabs only to fail at Mux. Pass `replaceExistingTracks: "replace_all"` to delete the old dub first. The asset's primary audio track is never deleted, under any policy. With `uploadCaptionsToMux`, that policy also applies to subtitles unless `captionsReplaceExistingTracks` overrides it. Use `captionsTrackName` to name subtitles independently, for example `Spanish (dub)` to identify the audio they follow. The SDK retains the shared audio name when this override is omitted. Only audio conflicts reject before dubbing starts. A subtitle conflict fails caption attachment and is reported in `captionsOutcome`, preserving the dubbed audio and staged downloads. `captionsOutcome` records transcript availability and subtitle attachment failures without failing a completed dub.

```typescript
const result = await translateAudio(assetId, "es", {
  replaceExistingTracks: "replace_all",
  uploadCaptionsToMux: true,
  captionsTrackName: "Spanish (dub)",
  captionsReplaceExistingTracks: "fail",
});

console.log(result.replacedTracks); // [{ id, type: "audio", name: "Spanish (Auto-dubbed)", ... }, ...]
```

`uploadToMux` controls the primary audio output; `uploadCaptionsToMux` independently controls the optional subtitle upload. With `uploadToMux: false, uploadCaptionsToMux: true`, only subtitles are attached and the dubbed audio is available through its staged download URL.

A failure creating the audio track fails the workflow, with the staged S3 URL in the error so the track can be attached manually. The captions track stays best-effort: a paid dub is never failed over its transcript.

> [!WARNING]
> Concurrent `translateAudio` runs on the same asset share one static rendition, and the run that created it deletes it without knowing about its peers — the delete can race another run's ElevenLabs source fetch and fail that dub. When dubbing multiple languages concurrently, either create the `audio.m4a` rendition before fanning out (a pre-existing rendition is never deleted) or pass `staticRenditionCleanup: "keep"` and clean up after the batch.

## Multi-Provider Support

All workflows support multiple AI providers with consistent interfaces.

### Comparing Providers

Run the same workflow across different providers to compare results:

```typescript
import { getSummaryAndTags } from "@mux/ai/workflows";

const assetId = "your-mux-asset-id";

// OpenAI analysis (default: gpt-5.6-luna at medium reasoning)
const openaiResult = await getSummaryAndTags(assetId, {
  provider: "openai",
  tone: "professional"
});

// Anthropic analysis (default: claude-sonnet-5-5)
const anthropicResult = await getSummaryAndTags(assetId, {
  provider: "anthropic",
  tone: "professional"
});

// Google Gemini analysis (default: gemini-3-flash-preview)
const googleResult = await getSummaryAndTags(assetId, {
  provider: "google",
  tone: "professional"
});

// Baseten analysis (requires BASETEN_MODEL or explicit model)
const basetenResult = await getSummaryAndTags(assetId, {
  provider: "baseten",
  tone: "professional"
});

// Any OpenAI-compatible endpoint, e.g. vLLM, Ollama, Together AI
// (requires OPENAI_COMPATIBLE_BASE_URL and OPENAI_COMPATIBLE_MODEL or explicit model)
const compatibleResult = await getSummaryAndTags(assetId, {
  provider: "openai-compatible",
  tone: "professional"
});

// Compare results
console.log("OpenAI:", openaiResult.title);
console.log("Anthropic:", anthropicResult.title);
console.log("Google:", googleResult.title);
console.log("Baseten:", basetenResult.title);
console.log("OpenAI-compatible:", compatibleResult.title);
```

Works with any workflow:

```typescript
import { generateChapters } from "@mux/ai/workflows";

// OpenAI (default: gpt-5.6-luna at medium reasoning)
const openaiChapters = await generateChapters(assetId, {
  provider: "openai"
});

// Anthropic (default: claude-sonnet-5-5)
const anthropicChapters = await generateChapters(assetId, {
  provider: "anthropic"
});

// Google (default: gemini-3-flash-preview)
const googleChapters = await generateChapters(assetId, {
  provider: "google"
});

// Baseten (requires BASETEN_MODEL or explicit model)
const basetenChapters = await generateChapters(assetId, {
  provider: "baseten"
});

// Any OpenAI-compatible endpoint (requires OPENAI_COMPATIBLE_BASE_URL)
const compatibleChapters = await generateChapters(assetId, {
  provider: "openai-compatible"
});
```

### Overriding Default Models

Override default models when you need different cost or capability trade-offs:

```typescript
import { getSummaryAndTags } from "@mux/ai/workflows";

// Use a more powerful model
const result = await getSummaryAndTags(assetId, {
  provider: "openai",
  model: "gpt-5.4" // Instead of default gpt-5.6-luna
});

// Use a faster/cheaper model
const fastResult = await getSummaryAndTags(assetId, {
  provider: "google",
  model: "gemini-3.1-flash-lite" // Smallest/fastest Gemini
});
```

**Cost Optimization Tip:** The defaults (`gpt-5.6-luna` at medium reasoning, `claude-sonnet-5-5`, `gemini-3-flash-preview`) are optimized for cost/quality balance. Only upgrade to more powerful models when quality needs justify the higher cost.
