# Codex monitor, 2026-10-05

Quota rings use the documented `account/rateLimits/read` and
`account/rateLimits/updated` protocol, with the `codex` metered bucket preferred.
Windows are classified by their reported duration. A missing 5h window remains
unreported; a weekly percentage is never reused as a session percentage.

Cost 5h, Today and 7D are local **Standard API-equivalent estimates in USD**,
not subscription charges, account spend, or remaining credits. Prices were
verified against https://developers.openai.com/api/docs/pricing and the GPT-6
Astra, Sol and Luna model pages on 2026-10-05. `codexCosts.js` holds the rate
table and verification date. Update it when published prices change. Unsupported
models are unpriced; a partial subtotal has an asterisk and a coverage tooltip.
Service tier, region, tool fees and usage on other devices are not included.

Cost 5h covers the current official five-hour window when one is reported with
a fresh reset timestamp; otherwise it covers the preceding five hours. Today
starts at the collector machine's local midnight. 7D is the preceding 168 hours.

Weekly-first (2026-10-30): Claude's 5-hour limit is being retired, so weekly is
the primary window for both providers (`primaryWindow: 'weekly'`, outer ring).
Codex reports `windowStatus.session: 'not-reported'` and follows Claude's card:
while Claude still reports a 5h window both cards keep two rings and the Cost 5h
row; once Claude's session is `retired`, both draw the weekly ring alone and the
Cost 5h row is hidden on both, leaving Today and 7D.

The collector reads sessions and archived sessions, keeps per-response model
identity, deduplicates response IDs across copies, and accounts for cache hits,
cache writes and long context. Reasoning is already included in output tokens.
Legacy token_count records are used only for files without token_usage_record.
Only compact counters remain in memory; prompts and tool results are not served.

Collection runs in a worker owned by the independent quota sidecar on 4011.
After an initial scan, it reads only new bytes every 2.5 seconds. The existing
authenticated `/preview/4011/api/usage-quota` response adds `costs.codex` without
changing the quota contract. The UI polls every 2.5 seconds, rejects stale cost
samples after 15 seconds, and hides totals after a failed connection. Official
Codex quotas retain their 15-second refresh cadence.

Activation needs only a restart of `app.s0a.usage-quota`; the terminal daemon
and live sessions do not restart. The public site and installed UI share the
same narrow widget changes; other unpublished UI changes are preserved.
