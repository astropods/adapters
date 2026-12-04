# Keep the trace user on a Mastra turn that resumes after approval or input

## Summary

A Mastra turn that pauses lost its trace user for the rest of the turn. A turn pauses when a tool needs approval or asks the person for input. Say someone in a Slack channel asks the agent to delete a branch, and approves the tool call when the card appears. The spans from before the pause were filed under that person. The spans after it, including the tool run itself, had no `mastra.metadata.userId`. The Astro collector then fell back to `mastra.metadata.resourceId`, which in a channel is the conversation. One trace named two users, and the part that did the work was filed under the channel.

Mastra saves only the trace and span IDs when a run pauses (see `snapshot.tracingContext` in `@mastra/core`'s agent code). The resumed spans get their metadata only from the resume call's `tracingOptions`, and the adapter sent none on `approveToolCall`, `declineToolCall` or `resumeStream`. The session ID was dropped the same way.

## Design

`MastraAdapter.tracingOptions(options)` builds the turn's trace metadata (`userId`, `langfuse.user.id`, `langfuse.session.id`) from the stream options. The initial `stream` call and all three resume calls pass its result. Every call in a turn therefore sends the same metadata, the same way they already share `requestContext(options)`.

| Turn | Spans with the user before | Spans with the user after |
| --- | --- | --- |
| No pause | all | all |
| Paused, then approved, declined, or resumed with input | only those before the pause | all |

The tests in `packages/mastra/src/adapter.test.ts` under "resumed run tracing" run a real Mastra agent with a capturing exporter through each resume path. They assert that every span in the trace carries the user.

Resumed spans still hang off the pre-pause span Mastra saved rather than the turn's root span. This change does not affect that.

## Migration

None.
