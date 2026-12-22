# Changelog

## [0.75.2](https://github.com/muxinc/ai/compare/v0.75.1...v0.75.2) (2026-12-22)


### Bug Fixes

* **ask-questions:** don't return an answer with an empty reasoning ([#381](https://github.com/muxinc/ai/issues/381)) ([8acbd0e](https://github.com/muxinc/ai/commit/8acbd0edc61a4b3e6a210deaf6899e7409e0ab06))
* **errors:** code OpenAI's failed image fetch as a Mux media fetch ([#378](https://github.com/muxinc/ai/issues/378)) ([d92be50](https://github.com/muxinc/ai/commit/d92be50cce672a4ca679786922e7368cc99e02aa))

## [0.75.1](https://github.com/muxinc/ai/compare/v0.75.0...v0.75.1) (2026-12-17)


### Bug Fixes

* **summarization:** don't fail when the model leaves the title or description empty ([#377](https://github.com/muxinc/ai/issues/377)) ([cd2495a](https://github.com/muxinc/ai/commit/cd2495aefa7f4d360900c5f715f3e9b74b07eb68))
* **translate-captions:** translate each chunk in its own step ([#373](https://github.com/muxinc/ai/issues/373)) ([214b150](https://github.com/muxinc/ai/commit/214b1502f52b812f8d4446351736ed6a999877b9))

## [0.75.0](https://github.com/muxinc/ai/compare/v0.74.0...v0.75.0) (2026-12-10)


### ⚠ BREAKING CHANGES

* **errors:** the `classifiedErrors` option is gone from `fetchTranscriptForAsset()`, `fetchTranscriptDataForUrl()`, `validateTrackPassthrough()`, `replaceAndCreateTrack()`, `replaceAndCreateTextTrack()`, `replaceSourceTrack()` and `WorkflowStorageClient`; drop it from your calls. These, and `waitForShotsForAsset()`, now always raise classified MuxAiErrors, whose `message` is internal: read `code`, `type`, `source` and `facts`, and use `toPublicError()` for end-user text instead of `publicMessage` / `publicType`. Errors no longer carry the `__robots_error` brand, `publicMessage` or `publicType`, and the public view no longer passes a legacy error's message through. A failed track write's `create_failed` result now always carries `error`, and a second duplicate-name rejection is reported as a `name_collision` block.

### Features

* **errors:** classify the remaining plain errors and lint all of src ([#371](https://github.com/muxinc/ai/issues/371)) ([1a8ef1b](https://github.com/muxinc/ai/commit/1a8ef1bae8268217b65ed1f118dbfb16dca34f91))
* **errors:** make classified errors the only kind ([#370](https://github.com/muxinc/ai/issues/370)) ([a43044d](https://github.com/muxinc/ai/commit/a43044d52e0df2da983caa72731ea75ab1f7548c))
* **errors:** move generateEmbeddings onto the classified error model ([#365](https://github.com/muxinc/ai/issues/365)) ([d22ab9b](https://github.com/muxinc/ai/commit/d22ab9b2bf9447798bee7a3179a7874997d329b1))
* **workflows:** turn reasoning off for summarize, profanity detection and the contextual-text draft ([#363](https://github.com/muxinc/ai/issues/363)) ([198761d](https://github.com/muxinc/ai/commit/198761d47fc0b849bee316ba67c06b034403e3b9))


### Bug Fixes

* **generate-text:** tell length repair how much to cut, and cut more after a miss ([#372](https://github.com/muxinc/ai/issues/372)) ([3f7433e](https://github.com/muxinc/ai/commit/3f7433e60d76d4b9be94a07b551aadfa7b5f4b27))

## [0.74.0](https://github.com/muxinc/ai/compare/v0.73.0...v0.74.0) (2026-12-03)


### ⚠ BREAKING CHANGES

* **ask-questions:** with cleanTranscript (the default), transcriptText now has one "[12.5s] text" line per cue instead of untimed plain text.

### Features

* **ask-questions:** cite the timestamp of each answer's evidence ([#336](https://github.com/muxinc/ai/issues/336)) ([07141ce](https://github.com/muxinc/ai/commit/07141ce1d3195c0c24f63798309279e3d49f3d31))

## [0.73.0](https://github.com/muxinc/ai/compare/v0.72.1...v0.73.0) (2026-12-02)


### Features

* **errors:** word an invalid_scope range too short to work with ([#360](https://github.com/muxinc/ai/issues/360)) ([5dff533](https://github.com/muxinc/ai/commit/5dff53377d4e8f86790ae033f86acc50550879f4))

## [0.72.1](https://github.com/muxinc/ai/compare/v0.72.0...v0.72.1) (2026-11-30)


### Bug Fixes

* **providers:** default Anthropic to claude-sonnet-5-5 now that 4.5 is retired ([#358](https://github.com/muxinc/ai/issues/358)) ([fab65dc](https://github.com/muxinc/ai/commit/fab65dca449b2ee2271915f734645e98f0419294))

## [0.72.0](https://github.com/muxinc/ai/compare/v0.71.0...v0.72.0) (2026-11-30)


### Features

* **errors:** record in facts what four errors only said in their messages ([#356](https://github.com/muxinc/ai/issues/356)) ([20650e4](https://github.com/muxinc/ai/commit/20650e4a2572088ad5d1ef7c24c6b119394c6e3b))

## [0.71.0](https://github.com/muxinc/ai/compare/v0.70.1...v0.71.0) (2026-11-25)


### Features

* **errors:** classify provider configuration failures ([#352](https://github.com/muxinc/ai/issues/352)) ([1902bd7](https://github.com/muxinc/ai/commit/1902bd76518bc65ee95e11310f6fce84b22ddb62))
* **errors:** export throwIfWorkflowControlFlow() for workflow catch blocks ([#351](https://github.com/muxinc/ai/issues/351)) ([d008a3c](https://github.com/muxinc/ai/commit/d008a3c2f140d5e565f417eb864bdb264ba4369a))

## [0.70.1](https://github.com/muxinc/ai/compare/v0.70.0...v0.70.1) (2026-11-25)


### Bug Fixes

* **translate-captions:** send cues as single lines in 40-cue chunks ([#348](https://github.com/muxinc/ai/issues/348)) ([82e24ea](https://github.com/muxinc/ai/commit/82e24ea395c2a6120786107476b4cf847d6478e9))

## [0.70.0](https://github.com/muxinc/ai/compare/v0.69.0...v0.70.0) (2026-11-24)


### Features

* **translate-captions:** skip reasoning, cache the system prompt, and send only cue text ([#346](https://github.com/muxinc/ai/issues/346)) ([cc81aca](https://github.com/muxinc/ai/commit/cc81aca2280cf73258d785a598c5940ddf10ef33))


### Bug Fixes

* **errors:** retry OpenAI's timed-out download of an input URL ([#347](https://github.com/muxinc/ai/issues/347)) ([d71a634](https://github.com/muxinc/ai/commit/d71a63424fe992893d753e706b19d5b23b299b24))
* spread capped moderation samples across the video ([#339](https://github.com/muxinc/ai/issues/339)) ([b0ae0f5](https://github.com/muxinc/ai/commit/b0ae0f516cbc3fd0ac610e86402a32c37f4c9a9f))

## [0.69.0](https://github.com/muxinc/ai/compare/v0.68.0...v0.69.0) (2026-11-24)


### Features

* **workflows:** export summarize, moderate and generateContextualText aliases matching Mux Robots names ([#340](https://github.com/muxinc/ai/issues/340)) ([9c9590c](https://github.com/muxinc/ai/commit/9c9590c39e7b14acc43ebb0bf66a9e475ad7991e))


### Bug Fixes

* **errors:** keep a step's classification after Workflow DevKit wraps it on exhausted retries ([#343](https://github.com/muxinc/ai/issues/343)) ([6c13045](https://github.com/muxinc/ai/commit/6c1304571839ba45bafd538c5354915cba3214ec))

## [0.68.0](https://github.com/muxinc/ai/compare/v0.67.0...v0.68.0) (2026-11-20)


### Features

* **errors:** classify generate-text ([#334](https://github.com/muxinc/ai/issues/334)) ([a0494aa](https://github.com/muxinc/ai/commit/a0494aa8ea0143288175d054462236cace2f2a97))
* **errors:** Google model-call rules, and modelCallError for your own calls ([#335](https://github.com/muxinc/ai/issues/335)) ([b31dcf2](https://github.com/muxinc/ai/commit/b31dcf2747d278d714947c518ac6bfe99dbcb667))

## [0.67.0](https://github.com/muxinc/ai/compare/v0.66.0...v0.67.0) (2026-11-18)


### Features

* **errors:** classify burned-in-captions ([#331](https://github.com/muxinc/ai/issues/331)) ([60e94ba](https://github.com/muxinc/ai/commit/60e94ba8be0c95474790221ec15e140b05ffafed))
* **errors:** classify moderate ([#326](https://github.com/muxinc/ai/issues/326)) ([f118ef6](https://github.com/muxinc/ai/commit/f118ef6447586b11214c177779819e4ac8f2dac7))

## [0.66.0](https://github.com/muxinc/ai/compare/v0.65.0...v0.66.0) (2026-11-17)


### Features

* **errors:** code every dependency failure, per dependency first ([#330](https://github.com/muxinc/ai/issues/330)) ([31f36dd](https://github.com/muxinc/ai/commit/31f36dde4db095cbffd677a1eecabb94331b5940))

## [0.65.0](https://github.com/muxinc/ai/compare/v0.64.0...v0.65.0) (2026-11-16)


### Features

* **errors:** classify ask-questions ([#324](https://github.com/muxinc/ai/issues/324)) ([cd5f473](https://github.com/muxinc/ai/commit/cd5f4730a5ac6060ff0c3d35c357ac958f93b693))

## [0.64.0](https://github.com/muxinc/ai/compare/v0.63.1...v0.64.0) (2026-11-16)


### Features

* **errors:** classify summarize ([#323](https://github.com/muxinc/ai/issues/323)) ([42cac15](https://github.com/muxinc/ai/commit/42cac1573d7ffda9bd77d19ca6cea2d8d0c93fa9))

## [0.63.1](https://github.com/muxinc/ai/compare/v0.63.0...v0.63.1) (2026-11-16)


### Bug Fixes

* **errors:** step-retry OpenAI's intermittent prompt flag ([#327](https://github.com/muxinc/ai/issues/327)) ([0f9f6af](https://github.com/muxinc/ai/commit/0f9f6afd56d2af4618597c060d31d371a8ef61da))

## [0.63.0](https://github.com/muxinc/ai/compare/v0.62.0...v0.63.0) (2026-11-13)


### Features

* **errors:** classify generate-chapters ([#321](https://github.com/muxinc/ai/issues/321)) ([990d7c2](https://github.com/muxinc/ai/commit/990d7c246846aa6c5974500fb4c8eedc1bd93c36))

## [0.62.0](https://github.com/muxinc/ai/compare/v0.61.0...v0.62.0) (2026-11-13)


### Features

* **errors:** classify translate-audio and ElevenLabs failures ([#318](https://github.com/muxinc/ai/issues/318)) ([c0fb1b3](https://github.com/muxinc/ai/commit/c0fb1b3f15972da254c32d27e7a4423dd777c051))

## [0.61.0](https://github.com/muxinc/ai/compare/v0.60.0...v0.61.0) (2026-11-12)


### Features

* **errors:** classify edit-captions ([#317](https://github.com/muxinc/ai/issues/317)) ([09906af](https://github.com/muxinc/ai/commit/09906af27e9c5cbe04384547b0c4fe3d57357830))

## [0.60.0](https://github.com/muxinc/ai/compare/v0.59.0...v0.60.0) (2026-11-11)


### Features

* **errors:** classify translate-captions, with opt-in classified errors in shared helpers ([#314](https://github.com/muxinc/ai/issues/314)) ([30dc010](https://github.com/muxinc/ai/commit/30dc0106ead952f21976cdfc528cde24030eed6a))

## [0.59.0](https://github.com/muxinc/ai/compare/v0.58.0...v0.59.0) (2026-11-09)


### ⚠ BREAKING CHANGES

* **errors:** MuxAiError's constructor takes (message, init), where init is a code or an explicit type and source. MuxAiError no longer declares publicType or publicMessage (legacy errors still carry them at runtime), and MuxAiError.is() checks the __mux_ai_error brand. wrapError() turns an unclassified error into an internal MuxAiError instead of a plain Error. Engagement insights failures are classified errors without the legacy fields.

### Features

* **errors:** classified error model, with engagement insights moved onto it ([#304](https://github.com/muxinc/ai/issues/304)) ([d07c988](https://github.com/muxinc/ai/commit/d07c98842860170867068579fc216873371e7fe3))
