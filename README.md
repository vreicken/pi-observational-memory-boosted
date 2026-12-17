# observational-memory-boosted

Original system created by @amosblomqvist (Eero Alvar); maintained as a fork by @vreicken.

![pi engine](https://img.shields.io/badge/pi-%3E%3D%201.6.0-1f6feb?style=flat&label=engine)
![type-verified](https://img.shields.io/badge/type--verified-1.6.0%E2%80%931.10.0-2ea44f?style=flat&label=pi)
![run-verified](https://img.shields.io/badge/run--verified-1.8.0%20%C2%B7%201.9.1-2ea44f?style=flat&label=pi)
![license](https://img.shields.io/badge/license-MIT-blue?style=flat)

Tiered, subprocess-backed memory for pi.

## Compatibility

The extension refuses to load under pi versions outside its verified band — `pi < 1.6.0` lacks the markdown-transformer and package-metadata APIs this fork uses, and `pi >= 2.0.0` is untested. It fails at load with a clear message instead of crashing mid-session. Version-band claims are typecheck-verified against the real `@earendil-works/*` packages of each release; runtime-verified releases are marked in the badges above.

Parallel **observers** distill raw conversation chunks into atomic observations committed to the master's branch-local **ledger** (so memory stays correct under `/tree`); a deterministic, model-free **compaction** renders that buffer verbatim into the compaction block. A **consolidator** promotes the oldest observations into durable `.memory/<sessionId>/` topic files, bounding the buffer and giving each session its own durable, `grep`-able long-term memory (a fork seeds its memory from its parent).

## On/off gate (default ON)

The extension is installed globally (`pi install`), so it loads in every session and om runs
**by default** (`enabledByDefault: true` in the config). `/om on`/`/om off` persists an
explicit per-session override in the ledger; sessions with no override use the configured
default.

- `/om` — toggle for this session
- `/om on` / `/om off` — set explicitly

State persists per session in the ledger (`om.enabled`) and survives resume. Set
`"enabledByDefault": false` in the `observational-memory` settings namespace to go back to
opt-in; when off, every trigger, hook, widget, and subprocess returns immediately.

## How it works

```mermaid
flowchart LR
    A["raw chunks<br/><i>token-bounded, fixed slices</i>"]
    B["parallel observers<br/><i>subprocess pi, headless</i>"]
    C["observations<br/><i>{timestamp, content}</i>"]
    D["master ledger<br/><i>branch-local, /tree-correct</i>"]
    E["compaction block<br/><i>deterministic, model-free</i>"]
    F["consolidator<br/><i>subprocess pi, one at a time</i>"]
    G[".memory/&lt;session&gt;/&lt;topic&gt;.md + INDEX.md<br/><i>durable, per-session, grep-able;<br/>tombstones drain buffer</i>"]

    A --> B --> C --> D --> E
    D -- "oldest overflow<br/>(pool > consolidateAtPoolTokens)" --> F --> G
```

Pipeline: raw chunks → observers → observations → ledger → compaction block, with a
consolidator draining the oldest observations into durable per-session memory files.

- **Observer clock** (`turn_end` / `agent_start`): every `chunkTokens` of new raw history,
  cut a fixed-token slice and fire an observer subprocess. Observers are embarrassingly
  parallel pure mappers (capped by `observerConcurrency`); each commits its own
  `coversUpToId` watermark, so out-of-order completion is fine. An engagement floor
  (`observeFromTokens` × `engageObserverPercent`, see [Window-aware limits](#window-aware-limits))
  keeps the clock fully idle until raw history crosses it — crossing
  observes the whole pre-floor backlog from the first unobserved slice, so short sessions
  pay for no observers at all; keep the floor well below the compact limit
  (engage ~68k, compact at 150k on big windows) so observers drain the backlog before the first
  compaction.
- **Observation** = `{ timestamp, content, tokenCount }`. The precise event-`timestamp`
  doubles as the id; the orchestrator re-derives a unique, second-resolution id at commit
  (the observer only emits minute resolution).
- **Compaction** (`agent_end` over `compactAtContextTokens`, when idle): waits for in-flight
  observers, then renders the active buffer plus a **memory map** (rendered live from
  `.memory/<session>/` topic front-matter) and a **journey** section (`.memory/<session>/JOURNEY.md`, read
  verbatim). The cutoff snaps to an observation chunk boundary so the verbatim tail is never
  double-represented.
- **Consolidator clock** (`turn_end` / `agent_start`): when the active observation pool
  exceeds `consolidateAtPoolTokens`, a single background consolidator subprocess folds the
  **oldest** observations (above `poolTargetTokens`) into durable `.memory/<session>/<topic>.md`
  files, then the orchestrator tombstones exactly the observations it reports — draining the
  buffer back toward target. Topic files are **scoped per session** (`.memory/<sessionId>/`,
  keyed by the immutable session-header id, so two sessions in the same project never share
  output) and track the session, not the branch: they are **not** rolled back by `/tree`. On a
  fork/clone the new session's memory is **seeded once** from the parent (matching the ledger,
  which already travels with the fork). The orchestrator owns `INDEX.md` and re-renders it from
  topic front-matter after each run; the consolidator touches `<topic>.md` files plus
  `JOURNEY.md`, via its own `read`/`write`/`edit`/`ls`/`grep` tools scoped to the session dir.
- **Mid-cycle eviction** (optional, `evictObservedEntries`, default off): between compactions,
  raw content that observers have **already fully distilled** still rides verbatim in projected
  context (0.1× per-request cache-read). With the flag on, once a whole turn-span
  (user message → next turn boundary) is covered by a committed observation chunk, the
  orchestrator omits it from future provider context via an append-only `context_edit`
  omission at the next actionable boundary. Deterministic and script-owned; see
  [Mid-cycle eviction](#mid-cycle-eviction).
- **Journey** (`.memory/<session>/JOURNEY.md`): a single, whole-project, purely **descriptive** prose
  history of how the work got to its current state, maintained by the consolidator and pushed
  into every compaction block for **orientation** (not recall, not instructions). It is
  append-mostly: each consolidation adds a short dated segment and compresses the oldest
  segments only once the file exceeds `journeyTargetTokens`, so recent history stays detailed
  and the section stays bounded. Like the topic files it does **not** roll back under `/tree`.

Each worker is an **ordinary recorded pi session** in the global store
(`~/.pi/agent/sessions`, under the project path) — open it in the session browser to see the
exact input chunk, tool calls, and output. Transient handoff files live in
`<project>/.memory/<sessionId>/.runs/`.

### Cost tracking

Every worker is a `pi` subprocess, so its spend is captured from pi's **built-in**
`usage.cost.total` (reliable, already computed). The worker extension — *not* the model —
accumulates that figure and hands it back via the run's cost file
(`.memory/<session>/.runs/<runId>.cost.json`), alongside the existing observation IPC. The orchestrator
folds each run into an `om.cost` ledger entry.

- **Ephemeral-safe:** cost rides the result-file IPC, never a saved session log, so it works
  even if a worker session is not persisted.
- **Never rolls back:** the running total sums *all* `om.cost` entries across the whole
  session (every branch), so real money spent does not decrease under `/tree` — the same
  tier rule as the `.memory/` files.
- **Surfaced** in the footer (`$0.000`, right of the gauges) and in `/om:status`
  (`session cost: $X (N runs)`). Survives resume.

## Commands

| Command | Effect |
|---|---|
| `/om`, `/om on`, `/om off` | The per-session on/off gate |
| `/om:status` | Workers in flight, active observation count, next-observer progress, pool/consolidator state, **evictions (entries omitted / tokens freed)**, topic-file count, journey size, context usage, **session cost**, last error |
| `/om:compact` | Force a compaction now (ignores the threshold) |
| `/om:consolidate` | Force a consolidation now (ignores the pool threshold) |

## Configuration

Namespace `observational-memory` in `~/.pi/agent/settings.json` (global) or
`.pi/settings.json` (project; overrides global):

```jsonc
{
  "observational-memory": {
    "enabledByDefault": true,            // gate default for sessions with no /om override
    "chunkTokens": 5000,
    "chunkOverlapTokens": 0,
    "observeFromTokens": 68000,         // raw-history floor the observer clock engages at (0 = observe from the first chunk); keep well below the compact limit
    "compactWindowPercent": 75,          // compact limit also as a % OF THE MODEL WINDOW (min() with compactAtContextTokens)
    "engageObserverPercent": 30,         // engagement floor also as a % OF THE MODEL WINDOW (min() with observeFromTokens, clamped to the compact limit)
    "poolTargetTokens": 10000,           // buffer drains back toward this after consolidation
    "consolidateAtPoolTokens": 20000,    // pool size that triggers a consolidation (200% of target)
    "compactAtContextTokens": 100000,    // tune per model
    "dispatchBatchTokens": 5000,         // dispatch-batch budget absolute; effective batch budget = min(this, dispatchBatchPercent% × window)
    "dispatchBatchPercent": 5,           // dispatch-batch budget also as a % OF THE MODEL WINDOW (sizes one batch's serialized payload)
    "tipDispatchFloorTokens": 5000,      // the NEVER-waived minimum for ALL tip lanes (agent_end + both turn_end lanes; the open tail's uncovered delta dispatches only at/above this)
    "tipDispatchFreshnessLane": false,   // freshness lane: turn_end dispatches the open tail at ≥ the floor with no gauge condition (default off — respect the spin; off = only the forced lane at the imminence line)
    "tailTokens": 20000,                 // verbatim tail absolute; effective tail = min(this, tailPercent% × window, compact limit)
    "tailPercent": 10,                   // verbatim tail also as a % OF THE MODEL WINDOW (10 keeps today's 20k tail at the 200k reference window)
    "imminenceMarginPercent": 10,        // eviction imminence margin cap as a % OF THE MODEL WINDOW (margin = min(branch-measured reserve, this% × window))
    "journeyTargetTokens": 1000,         // pushed JOURNEY.md size; compress oldest segments past this
    "observerConcurrency": 4,
    "evictObservedEntries": false,       // mid-cycle eviction of fully-observed oversized spans
    "evictionMinTokens": 5000,           // span size below which eviction is skipped
    "evictionWindowTokens": 40000,       // only spans in the [resolved tail, evictionWindowTokens] depth band evict
    "workerExtensions": [],              // extension paths workers load on top of --no-extensions (package-registered providers)
    "models": {
      "observer":     { "provider": "commandcode", "id": "deepseek/deepseek-v4.1-flash", "thinking": "low" },
      "consolidator": { "provider": "commandcode", "id": "deepseek/deepseek-v4.1-flash", "thinking": "high" }
    },
    "passive": false,
    "debugLog": false
  }
}
```

`PI_OM_PASSIVE=1` forces `passive` (disables all triggers) for clean `/tree` testing.
`passive` is a power-user setting distinct from the on/off gate.

## Worker extensions (`workerExtensions`)

pi has no separate "provider" resource class: `registerProvider()` is a method on the
extension API, so a provider package IS an extension. om spawns workers with
`--no-extensions` (`-ne`), which excludes discovered, configured, built-in AND
package-provided extensions — so any model registered by a package (e.g.
`pi-commandcode-provider` registering `commandcode/*`) does not exist inside a worker:
every observer/consolidator spawn on such a model fails with
`Error: Model "..." not found`, and the failure used to hide behind a flood of
`No models match pattern "..."` startup warnings.

`workerExtensions` lists the extension paths a worker MUST load on top of `-ne` — the
provider-bearing package extensions. Empty by default (byte-identical worker argv for
static-provider setups);

```jsonc
"workerExtensions": [
  "npm:pi-commandcode-provider"   // sugar → ~/.pi/agent/npm/node_modules/pi-commandcode-provider
  // "C:/Users/me/.pi/agent/npm/node_modules/pi-commandcode-provider"  // absolute package root also works
  // "builtin:mcp"                    // built-in pass-through
]
```

- **One shared list** for observers, the consolidator and the tier-2 fallback chain: a
  worker needs whichever provider its own `--model` names plus any fallback chain member.
  If the MASTER session runs on a package provider, whitelist it too — tier-2 fallback
  maps the master's model into workers.
- **Entry forms:** absolute file paths, absolute package-root DIRECTORIES (pi reads the
  package's pi manifest), `builtin:<name>` pass-through, and `npm:<pkg>` sugar. Relative
  paths resolve against the master's cwd (the worker's cwd is the memory root).
- **Why not `pi`-native `npm:` in `-e`:** pi parses `-e npm:<pkg>` as a temporary-scope
  source — it installs into a hashed temp dir (not the user-scope install dir) and probes
  the network for updates on EVERY spawn. om resolves the sugar itself to
  `<agent dir>/npm/node_modules/<pkg>` and hands pi only resolved local paths.
- **Escape hatch:** the sugar only covers the user-scope install dir (`pi install`).
  Legacy/pnpm-global installs aren't resolved — a missing path surfaces pi's non-fatal
  `Extension path does not exist` error; use the raw absolute path instead.
- **Bare package names only:** the sugar takes the name segment under
  `<agent dir>/npm/node_modules/`, so write `npm:pi-commandcode-provider`, not
  `npm:pi-commandcode-provider@0.8.2` — a version suffix is not stripped (pi's user-scope
  install path carries no version) and would point at a directory that does not exist.
  Pin the version with `pi install` instead.
- **Failure diagnostics:** worker failure messages are tail-biased and drop the nonfatal
  `No models match pattern` startup warnings, so the fatal line stays visible; when it
  names a missing model/provider, the message appends a hint pointing at
  `om.workerExtensions`.
- **Footgun:** do NOT list om's own package here — under `-ne` the worker intentionally
  does not load it, and an explicit `-e` entry would re-load it (recursion vector).

### Rebuilding the list: `/om:reconnect-providers`

Hand-maintaining `workerExtensions` rots: you swap the master session across providers and
must remember to extend the list. The command scans the pi installation for
provider-registering extensions and offers to rebuild the whitelist (depends on the
`workerExtensions` config key + worker argv/stderr plumbing from task 69c6199a):

1. **Scan** via pi's own resolver (`DefaultPackageManager.resolve()` with missing sources
   skipped — nothing is installed) over agent-dir AND project packages, `extensions`
   settings arrays, and auto-discovered files.
2. **Detect** `registerProvider(` by read-only text scan of each entry file plus — for
   package-origin resources — all `.ts`/`.js` sources under the package root (the real
   call often lives outside the manifest entry, e.g. in `src/runtime.ts`). Provider names
   are extracted best-effort; every hit is a CANDIDATE (comments and runtime conditionals
   produce false positives), never a verified provider — the first real worker spawn is
   ground truth.
3. **Confirm + write**: the candidate table (provider → source kind → whitelist entry),
   then a confirmation before writing selected entries into `om.workerExtensions` in the
   GLOBAL settings — merging with, never replacing, existing entries (deduped by resolved
   form). A project-level `om.workerExtensions` triggers a shadowing warning. After a
   confirmed write the live runtime config reloads (no session restart needed).

`/om:reconnect-providers print` (or `--print`) shows the table and writes nothing.

The command never spawns a pi process, never executes extension code, and never touches
auth storage or credentials. om's own package is always excluded (the footgun above).

## Window-aware limits

The two dial families — the observer engagement floor and the compaction threshold — resolve
through a `min()` chain against the **current session model's context window**, re-evaluated at
every use site (observer trigger, compaction trigger, compaction hook, footer gauges,
`/om:status`, eviction flush). Stateless, so a mid-session model change is respected at the next
boundary automatically:

```
compactLimit  = min( compactAtContextTokens,  compactWindowPercent/100 × window )
observeFloor = min( observeFromTokens,       engageObserverPercent/100 × window,
                     compactLimit )   ← clamp
verbatim tail = min( tailTokens,             tailPercent/100 × window,
                     compactLimit )   ← clamp
imminence margin = min( scanReserve, imminenceMarginPercent/100 × window )
```

- **Independent dials.** All percents are OF THE MODEL WINDOW — you map the layers directly
  against your own view of window size ("1M window → compact 75%, engage 30%, tail 10%"). They
  are NOT chained through the compact limit; the consolidator is independent too (its clock is
  pool-denominated and has no window term).
- **The clamps are the honest cost of independence:** since the dials are independent, you CAN
  set `engageObserverPercent ≥ compactWindowPercent` (the floor silently clamps to the compact
  limit) or `tailPercent ≥ compactWindowPercent` with `tailTokens ≥ compactLimit` (the tail
  EQUALS the compact limit — the tail target then spans the whole compactable budget). The
  structural ordering guarantee `observeFloor ≤ compactLimit ≤ compactWindowPercent%·window ∧
  tail ≤ compactLimit` therefore holds for every config+model combination; the inverted-dial
  equality cases are accepted by design — if you go into config deliberately inverting handles,
  that is your geometry.
- **The imminence margin is measured, not just configured.** `scanReserve` is the raw mass the
  next compaction cannot legally fold: from the oldest blocking unit's start (unobserved-under-
  cap or in-flight) to the branch tip — the same bound the cutoff snap uses. When nothing
  blocks, it is the region the next snap keeps (measured with the snap arithmetic, landing near
  the resolved tail). The percent term caps it (uniform 0–100 metric); with a known window the
  guard line `compactLimit − margin` can only reach zero when the blocking backlog genuinely
  swallows the budget — and then eviction standing down is honest (the next compaction folds
  everything rootward of the blocker immediately; evicting first is pure redundancy).
- **Defaults need zero config** (75 / 30 / 10 / 10): on ≥ ~227k windows (262k, 1M) the
  68k/150k absolutes still dominate and the tail/margin land exactly on today's 20k; on smaller
  windows the percents win earlier (a 128k model engages at 38.4k, compacts at 96k and keeps a
  12.8k tail; an 8k local compacts at 6k with an 800-token tail — the legacy fixed 20k tail
  would have dwarfed the whole compactable budget and pinned eviction's guard negative). The
  30% engage default keeps ENGAGEMENT before pi's emergency line
  (window − `reserveTokens`, default 16 384) down to ~23k windows, and a full chunk
  dispatched-and-committed down to ~38k.
- **Unknown model/window** (e.g. some virtual models) → the configured absolute values only
  (tail → `tailTokens`; margin → the measured reserve alone, no percent term), no clamp —
  ordering then relies on your config, exactly as before the percent dials existed.

**Honest limitation.** The remaining absolute knobs (`chunkTokens` 10k, pool targets,
`evictionMinTokens`, `evictionWindowTokens`) do not scale with the window. With the default
percents the FULL pipeline (floor engaged + a chunk dispatched and committed) fits before pi's
emergency line only on windows above ~38k; below ~23k even ENGAGEMENT lands after pi's line.
Those are not supported targets for the full pipeline.
The survival fallback keeps them non-fatal: if a compaction fires while the rendered memory
block is still empty (nothing observed yet), a pi-initiated compaction falls back to pi's own
summary instead of an empty block, and a MANUAL compaction (`/compact`, `/om:compact`) is vetoed
with a warning naming both knob families
(`lower observeFromTokens/engageObserverPercent or raise
compactAtContextTokens/compactWindowPercent`) so you can retune either side.

## Mid-cycle eviction

Compaction compresses context at the resolved compact limit
(`min(compactAtContextTokens, compactWindowPercent% × window)`) and nothing before it
moves. Between compactions, raw content the observers have **already fully distilled** (each
chunk commits a `coversUpToId` watermark) rides verbatim — re-read at 0.1× cache-read price on
every single request for the rest of the cycle. Mid-cycle eviction closes that gap **without a
compaction and without any model call**: when a whole turn-span is (a) covered by a committed
observation chunk, (b) oversized (`evictionMinTokens`), (c) OUTSIDE the verbatim-tail window
(deeper than the resolved tail — `min(tailTokens, tailPercent% × window, compactLimit)` —
from the branch tip), and (d) shallow (`evictionWindowTokens`), the
orchestrator returns `context_edit` drafts (`replacement: null`) at the next actionable
boundary and those entries simply stop appearing in projected context.

**Cache economics.** An omission invalidates the provider cache prefix AT the omission point:
the suffix behind it is re-read at full price ONE time on the next request, and every
subsequent request saves 0.1× on the omitted bytes until compaction. The depth band makes that
one-time cost an honest, flat-bounded figure: the omission point always sits between the
resolved tail and `evictionWindowTokens` tokens from the branch tip, so the re-read is bounded
by `evictionWindowTokens` plus the unobserved backlog — the shallow guard exists exactly so no
omission ever forces a full-price re-read larger than the bytes it frees. Eviction is
metadata-only: no `om.cost` entries, no compaction entry, no LLM involvement anywhere.

**Safety rules.**
- Coverage is decided where the slice is exactly known — at observer commit — never inferred
  from bare ledger watermarks: parallel observers commit out of order and failed/
  zero-observation chunks commit no record, so a later watermark does not imply earlier entries
  were observed. And it is RE-checked at flush time: the covering chunk's committed
  `om.observations.recorded` entry must still be on the ACTIVE branch (a `/tree` rewind can
  strand it on an abandoned branch while its boundary entries survive there; the fold reads
  branch entries only, and the observer clock will not re-observe the rewound slice — so
  without this check the span could be evicted with nothing able to reach the model).
- Whole spans only: an assistant tool call is never omitted without its result; a span
  straddling the committed watermark is left verbatim.
- **A span inside the verbatim-tail window is never evicted.** The observation pool reaches the
  model ONLY through the compaction block (OM injects no context of its own); a span whose
  covering chunk will still sit in the kept verbatim tail at the next snap would lose its raw
  representation without gaining the distilled one — absent from both. The safety guard anchors
  at the covering chunk's committed boundary (`coversUpToId`) — not the span end, which sits
  rootward of it in a multi-span slice — and requires the boundary to be an actual snap
  candidate, measured with the same raw gauge the snap uses (the resolved tail —
  `min(tailTokens, tailPercent% × window, compactLimit)` — from the branch tip).
  The shallow `evictionWindowTokens` guard stays anchored at the span end, because the COST
  (the one-time suffix re-read) starts at the omission point.
- Nothing is appended without pre-validation (targets still on the active branch and of an
  editable type), so a stale target can never cause pi to drop other extensions' boundary
  drafts.
- After a resume the in-process slice knowledge is gone: eviction conservatively no-ops for
  pre-resume slices (they ride verbatim until the next compaction — deferred savings, never
  lost content, since raw history is immutable and untouched).
- Raw session log entries are never modified; omissions are branch-relative projections
  (`/tree` reveals the original again), deduplicated per target, and surface in `/om:status`
  ("evictions: N entries omitted (~X tok projected-context freed)"). The tally counts ONLY
  omissions OM itself appended this process (`Runtime.evictionRecords`): pi's own recovery
  path appends `context_edit` omissions too and they are indistinguishable on the branch, so
  counting the branch would report evictions OM never performed, and pi applies a boundary
  dispatch all-or-nothing — a dispatch that failed validation anywhere in the chain drops OM's
  drafts too. Records are therefore reconciled against the branch at every flush and re-checked
  by /om:status, so only omissions that actually landed are credited. The tally resets on
  resume rather than inventing credit.

## Development

```bash
npm install
npm test          # vitest
npm run typecheck # tsc --noEmit
```

Optional SonarQube scanning: create your own `sonar-project.properties` (not
committed — this repo ships none) and set `SONAR_SCANNER_TOKEN` in `.env`,
then `npm run sonar:scan`. Set `SONAR_SCANNER_BIN` if the scanner is not on
`PATH`.

Layout: `src/` is the master-side orchestrator (entry `src/index.ts`); `agent/` is the shared
worker extension loaded into subprocesses via `-e` (`OM_WORKER=observer|consolidator`).
Long-term memory lives under `<project>/.memory/<sessionId>/` (`INDEX.md` + `<topic>.md` +
`JOURNEY.md`), keyed by the immutable session-header id so sessions in the same project stay
isolated; a fork seeds its dir from the parent's on first touch. Transient worker IPC lives
under `<project>/.memory/<sessionId>/.runs/`.
