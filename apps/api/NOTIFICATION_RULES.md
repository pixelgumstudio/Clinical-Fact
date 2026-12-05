# Notification rule startup and limits

After connecting MongoDB, await `initializeNotificationRuleIndexes()` from
`notificationRule.service` before starting the push delivery worker, the rule
scheduler, or other automated-notification producers. It creates the unique
PushDevice token, PushDelivery event-key, and NotificationRuleClaim rule/user
indexes. Treat an index creation failure as a startup failure.

Call `startNotificationRuleScheduler()` after initialization; the returned
function stops the scheduler. New rules are paused and must be activated by an
admin PATCH. Recurring rules require at least one day of cooldown.

Before sending a rule delivery, the push worker must await
`isRuleDeliveryEligible(data.ruleId, userId.toString(), data.ruleRevision)` and
suppress the delivery if it returns false. Errors must not result in a send.
The worker must run this after quiet-hours deferral and immediately before the
provider call. A completed broadcast records its revision so its queued messages
remain valid, while a manual edit or pause invalidates older revisions.

Optional learning suggestions, product updates and promotions share a rolling
limit of one logical notification per 24 hours and three per seven days per
user, across rules and campaigns. Multiple devices and retries for the same
logical event share its slot. Excess messages are suppressed, not delayed.
User-requested study reminders, account messages and results are excluded.
Keep per-rule cooldowns as an additional limit.

For rollout, stop all older API instances and workers that can submit pushes
before starting updated instances; old senders do not enforce the cap. Keep
at least seven days of delivery history. On a user's first optional send, prior
attempts are imported conservatively; legacy device rows without a shared
event identifier count separately and may temporarily suppress extra messages.
Startup creates the frequency collection's unique `_id` index, and account
deletion removes its user record. Keep server clocks synchronized. Reservation
occurs after ownership, preference, quiet-hours and eligibility checks. A late
retry refreshes its event timestamp; ambiguous outcomes and explicit provider
failures retain their slot. Errors accessing the cap store fail closed.
When rolling out the cap, stop older API workers before enabling new workers:
older code cannot participate in the shared limit. The first capped send for a
user conservatively incorporates recent existing delivery attempts.

Study reminders catch up only on the current local day and within 12 hours of
the selected time. A changed schedule can replace a queued reminder, but a
reminder already committed for provider submission is not replaced that day;
an ambiguous provider outcome is treated conservatively to avoid duplicates.

PushDelivery rows currently expire after 30 days, so their unique event keys do
not provide indefinite deduplication. Rule claims retain completed cooldown and
broadcast state, but recovery of an enqueue interrupted for more than 30 days
needs a durable event ledger or longer delivery retention.
