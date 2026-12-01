# Steer a running turn

## Summary

A chat user can now add a message to an agent's reply while it runs. The messaging sidecar sends that message to the agent's running turn as `PlatformFeedback.steer` (astropods/messaging, protocol 0.5.0). The agent must add it before its next model call and answer whether it did. AI SDK agents get this with no code change. Other adapters keep working: the sidecar runs the message as the next turn.

## Design

**Core.** `AgentAdapter.steer(conversationId, { id, content })` is optional and returns `{ delivered, reason? }`. An adapter that implements it sets `AgentConfig.supportsSteering`, and the sidecar sends steers only to such agents. The bridge routes each `PlatformFeedback.steer` to `steer()`. It answers `unsupported` when the adapter has no `steer()`, and `error` when the call throws or its promise rejects.

The bridge reports each outcome as `AgentResponse.steerOutcome`, once per message. The sidecar uses a delivered outcome to place the user row in the reply, so it must arrive before the output of the model call that took the message. `StreamHooks.onSteerDelivered(messageId)` lets an adapter report it at that point in the stream. The bridge sends the first of the two reports for a message and drops the other. It tracks a steer only while the turn it arrived in runs. When that turn ends, it reports any steer still unanswered as undelivered (`finished`), so the sidecar runs it as the next turn. An adapter without the hook, or a `steer()` promise that never settles, leaves no state behind.

**AI SDK.** On ai 7, `stream()` creates a steering object with `experimental_createSteering()` and passes it as `experimental_steering`. `steer()` hands the message to that object, which adds it before the next step's model call. The `steering-message` stream part calls `onSteerDelivered`, which comes before the step's output. The SDK accepts a steer before that part streams, so `steer()` resolves only once the part has streamed, and the hook's report always comes first. A run that ends before the part streams answers `finished`, since the model never saw the message. With no running turn, `steer()` answers `no-run`, and on ai 6 the adapter does not report `supportsSteering`.

Memory keeps the order the model saw. Each step's steered messages go before that step's response messages in the saved history (`experimental_steeringMessages`).

## Migration

None. Agents on the AI SDK adapter with ai 7 start receiving steers once the sidecar supports them. Steering needs `@astropods/messaging` 0.5.0, which carries the new protocol messages. Until then, the bridge never receives a steer.
