# Compute regression and benchmark

```powershell
node --test tests/geometry-engine.test.js tests/skin-sampling.test.js
python -X utf8 tests/compute_regression.py
python -X utf8 tests/compute_benchmark.py --output tests/reports/compute-current.json
```

The browser commands use the existing `Browser` helper: local Chrome, an isolated
profile, the project server, and Python `websocket-client`. They require no external
images or network services. The regression runner checks Worker outputs against
uncached CPU outputs, cache invalidation/eviction, restoration masks, protected dark
features and GPU/CPU detail agreement.

The recorded benchmark compares deterministic textured images with an elliptical
mask, using identical source objects and three consecutive full-resolution commits
per stage. Timings include input preparation/transfer, computation and output canvas
construction. Correctness hashing runs outside the timed section. The first commit
for each stage is followed by two warm commits; inputs may already be cached from
an earlier stage. Retained Worker cache budget is 128 MiB.

Measured in Chrome 158 on Windows on the same machine. Full browser/device details,
per-run timings, transfer counts and pixel hashes are in
`reports/compute-baseline.json` and `reports/compute-current.json`. The current report
also records hashes of the implementation files used. The baseline was captured
before adding the persistent Worker cache.

| Image size | Stage | Baseline warm mean | Current warm mean | Reduction |
| --- | --- | ---: | ---: | ---: |
| 640×800 | Merge | 171.1 ms | 105.3 ms | 38.5% |
| 640×800 | Details | 61.0 ms | 25.1 ms | 58.8% |
| 640×800 | Skin | 244.9 ms | 66.1 ms | 73.0% |
| 1280×1600 | Merge | 492.1 ms | 344.9 ms | 29.9% |
| 1280×1600 | Details | 149.4 ms | 65.0 ms | 56.5% |
| 1280×1600 | Skin | 795.3 ms | 215.9 ms | 72.8% |
| 1920×2400 | Merge | 1069.3 ms | 789.5 ms | 26.2% |
| 1920×2400 | Details | 351.6 ms | 139.1 ms | 60.4% |
| 1920×2400 | Skin | 1621.8 ms | 372.7 ms | 77.0% |

Every repeated commit transferred **0 input bytes** in the current run. Previously
the largest fixture transferred 64,512,000 bytes per merge and 46,080,000 bytes per
details/skin commit. Output pixels still return from the Worker on each commit.
Baseline and current output hashes matched for every fixture. The 73 browser checks
also passed; GPU detail errors on the tested fixture were at most 1/255 per channel.

These are small synthetic measurements with two warm samples, not statistical
guarantees for photographs, mobile hardware or all options. Cold cache initialization
can be slower (for example the smallest merge took 333 ms versus 199.9 ms before).
The cache budget bounds retained data after a job; temporary algorithm buffers,
output canvases, decoded originals and GPU textures consume additional memory.

## Cache lifecycle

Canvas and mask identities are immutable by default. Call
`SplitMergeEngine.invalidateResource(object)` after mutating an input in place.
Restoration painting supplies `restoreMaskVersion`; legacy calls without a version
upload that mask each time. Geometry identity changes invalidate derived EDT,
seam-region and skin analysis caches. Repeated color/strength changes reuse them.

`setMemoryBudget(bytes)` limits retention, `clearComputeCache()` releases all retained
Worker data and cancels pending work, and `cancelProcessing(stage)` terminates an
active synchronous calculation. Cancellation returns `null`, so callers must retain
their previous valid output rather than treating it as an engine failure.
`getPerformanceMetrics()` exposes timings, cache hits/bytes and transfer counters;
`subscribeStatus(listener)` supplies progress phases. Progress is coarse (prepare,
distance, process, encode), not a per-pixel percentage.
