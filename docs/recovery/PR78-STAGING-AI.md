# PR #78 fresh staging inference evidence

Staging only; no production queue or model was touched. See `scripts/recovery/ai-clock/pr78-fresh-evidence.json` for the captured request and complete provider output.

- Worker version `f7711489-55f1-4d90-824c-561adc7e5454`, Workflow class `nexa-rc-clock-staging`.
- Original automatic invocation `rc-29962268`; recovery invocation `rc-29962276` completed with `persisted`. Intermediate `rc-29962272` failed its commit with HTTP 400 and remains in history; it was not relabeled as a pass.
- Job `33cda41c-eac3-473e-ace8-f67349a28100` (Himalayas Student Recruitment Advisor), run `8c6670f9-2ce0-4e04-8a37-14f40376c140`.
- One provider reservation and one request only. Provider: Cloudflare, requested model `@cf/meta/llama-3.3-70b-instruct-fp8-fast`; provider response identified `@cf/meta/llama-3.3-70b-instruct-sd`. No paid fallback or plan/resource change.
- Actual input: temperature 0, maximum 8 tokens, system instruction to return one source-choice index, and ten archived source excerpts. Choice 9 is the Student/Program Advisor duty quoted in the persisted result.
- Actual output: chat completion `chatcmpl-cd5dbf5b-ea39-4202-8609-864510906527`, content and normalized `response` both `9`; finish `stop`; 274 prompt + 2 completion tokens, provider-reported 276 total and 7.716552257537842 neurons.
- Initial parser rejected the numeric response and correctly persisted no intelligence. Recovery reused the immutable response, did not call the model again, and persisted only the exact source substring. Eligibility, pay and legitimacy remain unknown; independent and disputed evidence arrays remain empty.

| R2 object | SHA-256 |
|---|---|
| `recovery/clock/8c6670f9-2ce0-4e04-8a37-14f40376c140/evidence.json` | `8dc976f509597b7e41a81e1765eeb473d8eb43f4bb2769c8f947656ee6746495` |
| `recovery/clock/8c6670f9-2ce0-4e04-8a37-14f40376c140/inference.json` | `4498164b8eed28fa2c67207e378e641a19c38cbc21f109bf04eef8739bb155e5` |
| `recovery/clock/8c6670f9-2ce0-4e04-8a37-14f40376c140/result.json` | `b312171c406b795189f54cd0583f16b7ac9087d203466eb4401e032e542c7283` |
| `recovery/clock/8c6670f9-2ce0-4e04-8a37-14f40376c140/accounting.json` | `7f74ee351725757b56fa3ab3a94871e25d731849578a183b44e6b553ac3732a1` |

Final direct Supabase readback: one Cloudflare request with `outcome=success`, pilot `closed`, `requests_reserved=1`; queue `completed/persisted`, attempts 1, no error; intelligence model and evidence references matched. Queue totals became 6 completed and 673 pending; active pilots 0. The finalizer now records the required non-null `last_verified_at`. R2 writes accept only an identical retry and reject conflicting content.
