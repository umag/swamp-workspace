---
name: good-planning
description: Operationalize Felipe Bovolon's "Good Planning Bad Planning" four-layer architecture as queryable swamp state. Use when converting a strategic choice into funded, synchronized, contingent, and revisable commitments — or auditing whether an existing plan can actually be steered. Triggers on "good planning", "build a plan", "audit a plan", "plan governability", "tripwire", "signpost", "pullback ladder", "first binding crux", "max tolerable loss", "trigger point", "commit gate", "do strategic planning", "convert strategy to action", "we just had an offsite", "how do we know if assumptions are breaking", "the plan looks good on paper but". Do NOT use for raw project scheduling, OKR drafting, or single-team sprint planning — this is for organization-level commitment design.
---

# Good Planning

Drives the `@magistr/good-planning` model. Strategy chooses; planning commits.
The model refuses to call a plan "committed" until every layer is materially
present.

If strategy is still open, stop: choosing it is upstream work. For the meaning
of each layer and the source article, see
[references/framework.md](references/framework.md).

## Workflow

### 0. Audit an existing plan (the fast path)

If the user already has a plan and wants to know whether it's actually
governable, audit first — don't ask them to rebuild from scratch.

```
swamp model method run <plan-name> audit     # answers the 4 diagnostic Qs
swamp model method run <plan-name> hydrate   # compact governability summary
swamp data get <plan-name> hydrate           # add --version <n> for history
```

The audit's `governabilityScore` (0..1) tells you which of the five layer
answers are missing. Zero on Layer 1 means the plan quietly assumes certainty.
Zero on Layer 4 floor means there is no tripwire system.

### 1. Build a plan from a strategic choice

```
swamp model create @magistr/good-planning eu-launch
swamp model method run eu-launch start \
  --input strategicChoice="Enter the EU mid-market" --input horizon="3y"
```

Then fill every layer:

- `add_assumption` — Layer 1 (statement + impact + vulnerability + signpost)
- `add_commitment` — Layers 2 and 3 (six properties, below)
- `add_allocation` — Layer 2 (protected budget per priority)
- `add_ceiling` — Layer 4a (crux + lead time + safety margin + signpost)
- `add_tripwire` — Layer 4b (signpost + threshold + pre-authorized action)
- `set_pullback_ladder` — Layer 4b (ordered cuts)
- `set_loss_budget` — Layer 4b (five components)

Each commitment needs an owner, a budget, a date, dependencies (may be empty), a
review cadence and a consequence if changed. An empty owner or a zero budget
fails the gate.

```
swamp model method run eu-launch add_commitment \
  --input kind=commitment \
  --input description="Open the Dublin support desk" \
  --input owner="Head of Support" --input budgetUsd=400000 \
  --input byDate=2027-09-30 --input reviewCadence=monthly \
  --input consequenceIfChanged="EU contracts cannot start"
```

Use `kind=commitment` for what the org can execute itself, and `kind=hypothesis`
for an outside response it can only influence. Hypotheses get tested, not
completed.

Compute the trigger point for each ceiling:

```
trigger_point = time_to_crux − lead_time_to_relieve − safety_margin
              = 40 weeks − 26 weeks − 6 weeks = 8 weeks left to act
```

A negative result means the plan is already late. State the max tolerable loss
_before_ stress arrives.

### 2. Commit (the gate)

```
swamp model method run <plan-name> commit
```

Refuses if any layer is empty or any commitment is missing properties. The error
names every gap. Do not weaken this gate — it IS the model.

### 3. Monitor on a cadence

```
swamp model method run <plan-name> monitor
swamp model method run <plan-name> evaluate \
  --input signpostName="…" --input reading="…" \
  --input tripwireState=fired
```

`evaluate` throws on unknown signpost names so typos surface fast.

### 4. Adapt when a tripwire fires or a ceiling is breached

```
swamp model method run <plan-name> trigger \
  --input signpostName="…" --input reason="…"
swamp model method run <plan-name> adapt \
  --input triggeredBy="…" --input actionTaken="…" --input reason="…"
```

Or, if the assumption itself broke:

```
swamp model method run <plan-name> revise \
  --input reason="…" --input brokenAssumptions='["…"]'
```

`revise` bumps `planVersion` and returns to `drafted`.

### 5. Scorecard

Run `audit` and `hydrate` again (step 0) after each adaptation. An autonomous
monitor loop reads the hydrate summary to decide whether to fire a tripwire or
page a human.

## What this skill will NOT do

- Pick the strategic choice for the user. That is upstream work.
- Weaken the commit gate via "force" or "skip" flags.
- Score a plan as governable when any layer is missing.
- Treat scenarios as governable if they don't change the first binding
  constraint or the action package — the article calls those "ranges," not
  scenarios.
