# Trace Slack channel turns under the person who asked

## Summary

A Mastra agent's turn in a Slack channel or thread showed up in Astro as an unknown user: the trace's user was the conversation ID, such as `C08RB1RP492-1796389701.354529`. A DM or web chat turn showed the right person.

The adapter did send the user, as trace metadata under `langfuse.user.id`. Mastra exports every metadata key as `mastra.metadata.<key>`, so it arrived as `mastra.metadata.langfuse.user.id`, which the Astro collector does not read. The collector takes the trace user from `mastra.metadata.userId`, then `mastra.metadata.resourceId`. In a channel the adapter makes the conversation the memory resource, so the thread shares one memory, and the trace fell back to it.

## Design

The adapter now also sends `userId` in `tracingOptions.metadata`, with the same value as `langfuse.user.id`: the turn's user, or `anonymous` when there is none. The collector checks it before `resourceId`, so every turn traces under its user, while memory stays scoped as before:

| Turn | Memory resource | Trace user before | Trace user after |
| --- | --- | --- | --- |
| DM or web chat | the user | the user | the user |
| Channel mention or thread reply | the conversation | the conversation | the user |

The LangChain adapters were not affected. They set `langfuse.user.id` directly on an OpenTelemetry span they open for the turn, and the collector never overwrites it. Mastra creates and exports its own spans, so metadata is the only way the adapter can reach them.
