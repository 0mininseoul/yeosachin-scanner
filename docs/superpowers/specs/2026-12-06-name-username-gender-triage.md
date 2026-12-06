# Name + username gender first pass (AI policy v2.13): decision rule for approval

Written 2026-12-06. Scope: new paid orders only, with the policy version pinned per order. Verdicts on existing v2.11 orders do not change.

## 1. Current state (saved data)

- Paid v2.11 orders since 12/4 already run "display name first" triage.
  - An account with a display name is triaged on the name alone; an account without one gets image triage. The username is in no prompt.
  - Name triage is capped at low/medium confidence, and nothing lets it settle a male and skip feature analysis. Every name-triaged account therefore goes to the expensive feature analysis.
  - A name verdict of "unknown" does not fall back to image triage (it goes straight to feature analysis).
- 11 name-triage orders, 1,113 public accounts: 946 with a display name (85%), 130 without (12%), 37 unavailable.
- Precision of the current name triage (accounts whose final verdict was confirmed from images):
  - male/medium → actual male 238 / female 11 (precision 95.6%), 105 left unresolved.
  - female/medium → actual female 83 / male 14 (85.6%), 24 unresolved.
  - unknown/low → male 195 / female 97, 137 unresolved.
- AI cost (Basic, orders completed normally since 12/2): image-triage orders about $1.68, name-triage orders about $1.90.
  - Name-triage orders run about 17 more feature analyses per order (70.5 → 87.0). Accounts that image triage would have excluded as "male, high, same person" cannot be excluded by name triage.
- For reference (#1, separate PR): showing unresolved accounts whose first pass read "male, medium" as male cuts "기타" from 44.0% to 25.9% over the latest 145 orders.

## 2. Proposed decision rule

### 2-1. Step 1: text triage (no images)

- Scope: every public account whose profile was fetched.
- Input: the display name (when present) and the username. Without a display name, the username alone.
- Output: female / male / unknown, with confidence low / medium / high.
- The prompt limits "high" to names or usernames that clearly point to one gender.
- When the display name and the username point to different genders, the result is "unknown, low". **(Question 3)**

### 2-2. Step 2: image first pass (the existing cheap triage)

- Scope: only accounts with an empty display name whose step 1 result is "unknown" or "low confidence". **(Question 4)**
- The method is unchanged: male/high/same person is settled as male and excluded; everything else goes to feature analysis.

### 2-3. Handling per verdict

| Step 1 text verdict | Handling |
| --- | --- |
| male/high | Settled as male. Feature analysis skipped. **(Question 1)** |
| male/medium | Feature analysis checks the images. If the images settle it, that verdict is used; if not, it counts as male under gender rule v2 (#1). **(Question 2)** |
| female (any confidence) | Feature analysis. The female candidate path is unchanged. If the images do not settle it, it stays "기타". |
| unknown / low | With a display name: feature analysis. Without one: step 2 image first pass, then the existing rule. |

### 2-4. When text and images disagree

- An image-based verdict, when present, always wins. There are three: a feature-analysis verdict, the image first pass's male exclusion, and the gender resolver.
- The text verdict stays in the result only when there is no image verdict.
- Accounts settled by text male/high are never shown to the image stages, so no conflict arises.

### 2-5. Gate and result display

- Gender rule v2 stays as it is (unresolved cap 30%; unresolved accounts with zero posts leave the denominator).
- Text male/high counts as settled; male/medium counts as male when it stays unresolved (same as #1).
- v2.13 orders use this rule by default, without a separate flag (display-name advisory and rule v2 included).

### 2-6. Cost limits

- Text triage costs about $0.0002 per account, about $0.02 per Basic order. Adding the username adds only about 10 tokens per account.
- Feature-analysis calls stay at or below the current v2.11 name-triage orders. Question 1 lowers them by the text male/high share.
- The per-order Vertex budget cap ($5) and per-run cap ($2) do not change.

## 3. Pre-launch evaluation (saved data)

- Sample: about 1,500 public accounts whose gender was confirmed from images in recent orders, plus at least 300 accounts without a display name.
  - Names and usernames are read from each order's Apify datasets (kept 31 days).
  - The ground truth is the final gender in the order audit.
- Comparison: run the current name prompt and the new name+username prompt on the same sample, with the same model and settings (gemini-3.1-flash-lite, MINIMAL).
- Expected cost: under about $1 of Gemini. Reading the Apify datasets needs no new runs.
- Pass bars:
  1. Actual-female rate among male/high at or below 1%, judged separately for accounts with a display name and username-only accounts. Where it fails, Question 1 is turned off and those accounts go to feature analysis.
  2. male/medium precision at or above the current 95.6%.
  3. Report: expected AI cost per order, change in the "기타" share, and expected missed female candidates per order.

## 4. Out of scope (follow-up proposal)

- About 460 accounts over the latest 145 orders (about 3 per order) look female in images but stay unresolved because they miss the settle bar (high confidence + two evidence images). They drop out of the female candidates, which is worth a separate review.

## 5. Decisions (user answers, 2026-12-06)

- Question 1: apply. Text male/high is settled as male and skips feature analysis, but only for the side that passes the evaluation bar of at most 1% actual females (display name / username only, judged separately).
- Question 2: text male/medium keeps the image check in feature analysis. If unresolved, it counts as male under gender rule v2 (#1, PR #1043, applied in production).
- Question 3: when the display name and the username point to different genders, the result is "unknown, low".
- Question 4: the image first pass for accounts without a display name runs when the text result is "unknown" or "low confidence".
- Remaining prerequisite: the saved-data evaluation in section 3. Local credentials get 403 from Vertex, so it runs through MonoGPT (OpenRouter), the provider production uses.

## 6. Questions that needed approval (record)

1. If the text verdict is male/high, settle it as male without an image check and skip feature analysis? Applied only to the side that passes the bar (at most 1% actual females).
2. Keep checking text male/medium with images in feature analysis? Settling without the check saves cost, but about 4% are actually female in current data.
3. When the display name and the username point to different genders, leave it unknown, or follow the display name?
4. Run the image first pass for accounts without a display name only when the text result is "unknown", or also when it is "low confidence"?

## 7. Evaluation result (2026-12-06, MonoGPT)

- Run: production MonoGPT transport, production response schema, gemini-3.1-flash-lite MINIMAL, two accounts per batch. 2,195 calls, no gaps left after retrying failures, cost $1.355 (OpenRouter actuals).
- Sample: 1,500 accounts with a display name (1,200 image-confirmed + 300 unresolved) and 1,388 without one (1,188 image-confirmed + 200 unresolved). The ground truth is the order audit's final gender.
- Current prompt (A, display name): male/medium precision 96.2% (480 male / 19 female), matching the 95.6% measured in production.
- New prompt (B):
  - With a display name: male/high actual female 11/462 = 2.4% (95% upper bound 3.9%), so bar 1 fails. male/medium precision 88.3%, so bar 2 fails. male high+medium together reach 95.6% precision, about the same as A, with about 18% more male verdicts.
  - Username only: male/high actual female 5/61 = 8.2%, male/medium precision 81.0%. Both bars fail, and it is less accurate than the image first pass.
- Estimates for a Basic order (about 95 public accounts):
  - Text triage costs $0.00031 per account, about $0.03 per order (the same level as the current name triage).
  - Under the approved rule (bar failed, so Question 1 is off): AI cost +$0.013 per order, no missed women, "기타" down about 2.6 points.
  - If Question 1 were turned on for named accounts despite the bar: AI cost −$0.60 per order (about 34 fewer feature analyses, about −36%), about 0.41 actual women per order settled as male and dropped from the female candidates (out of about 18.8 confirmed women per order among named accounts), "기타" down about 3.5 points.
- Conclusion: neither segment passes the pre-registered bars. Under the approved rule there is no cost saving, and "기타" drops only about 2.6 points.

## 8. Arm C: display name + username + profile picture (2026-12-06)

- Added at the user's suggestion. Pre-registered definition of "meaningful" (accounts with a display name, either one):
  - (a) actual-female rate among male/high at or below 1%;
  - (b) male/high count at least 80% of B's, with missed women per order at most half of B's.
- Setup: same sample, same model. Profile pictures at 384 px, JPEG quality 75, MEDIUM resolution. 2,058 accounts with a real picture, 788 default avatars, 42 failed downloads. 1,444 calls, $1.553, 1 account missing.
- Results:
  - With a display name: male/high actual female 3/406 = 0.7%, so bar 1 passes. male/medium precision 96.7%, so bar 2 passes. female/high precision 99.0%.
  - Username only: male/high actual female 9/168 = 5.4%, male/medium precision 93.9%. Both fail, so the confident-male exclusion applies only to accounts with a display name.
  - Both (a) and (b) hold: male/high count is 88% of B's; missed women 0.11 per order (B: 0.42).
- Basic order estimates (Question 1 for named accounts only):
  - C: AI cost −$0.40 per order (about −24%, about 24 fewer feature analyses), 0.11 missed women per order, "기타" down about 5.0 more points. Text+picture triage costs $0.00054 per account.
  - B (comparison): −$0.60 per order, 0.41 missed women per order, "기타" down about 3.5 points.
- Caveat: the ground truth (the order audit's final gender) comes from the later image analysis, which also sees the same profile picture. C's accuracy may therefore be measured somewhat high.
- Conclusion: by the pre-registered bar, C is meaningfully better. Per the user's instruction, C is chosen as the first-pass method.

## 9. Implementation decision (approved 2026-12-06: the recommended approach)

- Switch: a pinned per-order flag instead of a new AI policy version (v2.13), as for display-name triage, the display-name advisory and gender rule v2.
  - Add `analysis_requests.public_profile_text_triage`. It turns on only for orders pinned with display-name triage and gender rule v2 whose payment time is at or after a new start time.
  - The start time is set after the worker that reads this flag is deployed. Earlier orders keep today's behavior.
- Accounts with a display name: the current "display name only" triage is replaced by arm C (display name + username + one profile picture).
  - The prompt reuses the arm C wording from the evaluation.
  - male/high settles the account as male and skips feature analysis. Everything else goes to feature analysis as today.
  - male/medium that stays unresolved counts as male under gender rule v2 (#1).
- Accounts without a display name: the current flow (image first pass) stays as it is.
  - In the evaluation, username-only accounts failed the bar under arm C too, so arm C cannot settle them as male. Running arm C on them would add cost without changing any verdict.
  - Both "text first, then images" (Question 4) and "run both at once" are therefore no longer needed. The current structure, where the gender triage plan is pinned once, stays as it is.

### 9.1 As built (PR on `codex/profile-text-gender-triage`)

- Which accounts get arm C: a public account with a display name and a profile picture that loaded. The worker sends the display name, the username and that one picture (prompt `gender-triage-name-username-profile-v1`, same model and settings as today's image first pass: gemini-3.1-flash-lite, MINIMAL, MEDIUM resolution).
  - A named account without a profile picture, or whose picture did not load, keeps the name-only first pass. The pinned media receipt keeps that choice when the job is retried.
  - An unnamed account keeps the image first pass.
- Decision: male/high excludes the account (routing reason `profile_text_high_confidence_male`). Anything else goes to feature analysis with the full feature media, the profile picture included.
  - Arm C keeps the model's confidence as returned. The rule that "high" needs two images does not apply, because the model reads the names and the picture together.
  - Arm C uses only the gender and confidence. If the answer also sets owner consistency, image evidence or account context, those fields are cleared (not_visible, none, uncertain) and the answer is kept, so a paid response is not rejected for both accounts in the call.
  - Feature analysis is told that the first pass came from the display name, username and profile picture.
- Stored data: the triage result carries `evidenceBasis: 'profile_text'`. Result rows keep the image-triage shape (one triage selection, the profile picture), so no result validator changes.
- Batches: name-only, arm C and image accounts are never mixed in one model call. The gender triage plan pins them in separate groups. Arm C groups need no new plan marker, because their operation key already binds the arm C prompt.
- Database (migration `20261206200000`): adds `analysis_requests.public_profile_text_triage` and `analysis_v2_display_name_triage_rollout.profile_text_triage_starts_at`, pins the flag in the existing pin trigger after gender rule v2, makes it immutable, and has `load_analysis_v2_ai_runtime_policy_v1` emit `publicProfileTextTriage`.
  - Rehearsed on production in a rolled-back transaction: trigger and loader patched, trigger watches 4 columns, the flag cannot be changed later, no request is flagged.
- Rollout order (each step needs the user's approval): apply the migration → deploy the paid worker → set `profile_text_triage_starts_at`.
