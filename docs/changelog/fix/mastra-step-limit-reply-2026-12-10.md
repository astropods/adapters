# Say so when a run stops at its step limit

## Summary

Mastra stops a run after 5 model steps unless the agent sets `maxSteps`. When the last of those steps called a tool, the model never got a step to read the result and answer. The run ended with empty text, and the bridge sent nothing: in Slack the agent read the message and never replied.

One agent hit this on a search. The model rewrote its graph query four times, the fifth query ran, and the turn ended silently.

## Design

The adapter reads the reason on Mastra's final `finish` chunk. `"stop"` means the model answered. `"tool-calls"` means the run was cut off while the model was still calling tools. In that case the adapter sends `STEP_LIMIT_MESSAGE` before `onFinish`:

> I ran out of steps before I could answer. Ask again, or narrow the question.

Text the model wrote before it ran out of steps stays, and the message follows it after a blank line. The adapter ignores every chunk after a pause (a tool approval or a form), so a paused run never gets the message. It's checked again when the run resumes.

`STEP_LIMIT_MESSAGE` is exported from `@astropods/adapter-mastra`.

The adapter can't see the run's limit, so `"tool-calls"` is a heuristic. An agent can end a run on a tool call on purpose, with a custom `stopWhen` such as `hasToolCall("submit_answer")` or with a client-side tool. The new `stepLimitMessage` option, on `serve()` and `MastraAdapter`, takes replacement text, or `false` to send nothing.

## Migration

None required. To avoid the limit, set `defaultOptions: { maxSteps: N }` on the `Agent`. See "Steps per turn" in the package README.
