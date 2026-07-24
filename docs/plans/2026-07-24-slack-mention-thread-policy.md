# Slack mention-claimed thread policy

## Policy

`connectors.slack.channelPolicy` controls Slack channel routing:

- `open-threads` is the default and preserves legacy routing: a channel thread reply is processed without a mention.
- `mention` requires an explicit bot mention to start a channel conversation. Channel roots without a mention are ignored. A valid mention in a root or existing thread is processed and claims that thread; later replies in the claimed thread do not need another mention.
- Direct messages (`channel_type: im`) always process normally, including when claim lookup is unavailable or fails. `mpim` and group DMs are deliberately treated as channels and therefore use the stricter policy.

The `channelPolicy` field is typed and documented on `SlackConnectorConfig`. Invalid runtime values log one warning and behave as `mention`, so a misconfigured attempt to request strict routing fails closed.

## Durable claims

A thread is claimed when the active gateway sessions database has a row whose `session_key` is the Slack thread key (`slack:<channel>:<rootTs>`). The connector receives a read-only `hasClaimedSession` dependency from the gateway; it does not import the session registry itself. `SessionManager.route()` creates sessions only after the connector's `allowFrom` check, so an unauthorized message cannot create a claim.

This is deliberately a local SQLite fact rather than an in-memory set or Slack history lookup. Claims survive restarts, require no Slack API call to decide whether a follow-up may proceed, and have zero Slack API cost for ignored threads. Claim lifetime follows the session lifecycle: deleting or archiving the session un-claims its thread; a fresh valid mention can claim it again.

Existing, pre-policy sessions already have matching keys, so enabling `mention` preserves continuity for their old threads by treating them as claimed.

## Scoped session lookup semantics

`getSessionBySessionKey()` remains archived-inclusive because it is also the durable identity lookup for delegation idempotency receipts, cron bridge repair, and workflow probes or stops. Those paths need historical rows even when a session is no longer routable. Routing and Slack claim checks instead use `getRoutableSessionBySessionKey()`, which excludes archived rows so archiving a session un-claims its thread without breaking durable replay or audit behavior.

For channel roots, `thread_ts === ts` is treated as a root just like an absent `thread_ts`. Ordinary `thread_broadcast` replies retain a distinct root timestamp and are unaffected.

## Dispatch and failure behavior

Channel message events first reject roots, duplicate deliveries, and messages that contain the bot mention (the `app_mention` event owns those). The short-lived, bounded delivery map has a ten-minute TTL and a maximum of 500 entries; it prevents only near-simultaneous duplicate event deliveries. It is not claim storage.

In `mention` mode, an unclaimed channel follow-up is dropped before parent-context fetches, attachment downloads, or channel-name resolution. Missing or throwing claim lookup also drops the channel follow-up and logs a warning where appropriate. DMs bypass all of those policy and claim checks.

`app_mention` events always dispatch after their normal validation and atomically mark the delivery as seen before asynchronous enrichment. This also fixes the previous double-processing of thread mentions in default `open-threads` mode: Slack's paired `app_mention` and `message` events now produce one dispatch.

Reaction-triggered sessions and bot-authored root posts do not count as a user mention claim. Their threads require a valid mention before an ordinary channel follow-up is accepted.
