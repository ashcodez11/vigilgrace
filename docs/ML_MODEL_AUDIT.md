# ML / Model Audit — Shipped Reality Check

_Date: 2026-10-21. Companion to `AI_MODEL_AND_DATASET_RESEARCH.md`, which
remains the research record; this file pins what is TRUE OF THE BUILD._

## Verified facts (re-checked this pass, with commands)

| Question | Finding | Evidence |
| --- | --- | --- |
| Are any pretrained model files bundled? | **No.** `find . -name '*.tflite' -o -name '*.onnx' -o -name '*.pt' -o -name '*.keras'` (excluding `node_modules`) returns nothing. | filesystem |
| Is any ML runtime a dependency? | **No.** `package.json` has no tensorflow/onnx/tflite packages. `tensorflow==2.15.1` appears only in `evaluation/requirements.txt` — an offline Python benchmark harness that is never shipped or run on-device. | package.json, evaluation/ |
| What does "distress detection" actually run? | A **rule-based DSP heuristic** (`src/core/voice/acoustic-analyzer.ts`): RMS dBFS + zero-crossing voicing heuristic, threshold presets, hysteresis + cooldown. Its own docs call it a prototype; no classifier is involved. | source + §1 of the research doc |
| Were accuracy metrics invented? | **No.** The measured tables in `AI_MODEL_AND_DATASET_RESEARCH.md` §(benchmark) come from `evaluation/results/results.json`, which carries asset SHA-256 digests, dataset manifest hash and environment record. The doc explicitly states scream recall is **unmeasured and unmeasurable** with open data, and refuses claims for unmeasured candidates. | evaluation/results/ |
| Does the manual SOS path depend on any model output? | **No.** Manual trigger → `use-sos-controller` → `SosMachine.trigger('manual')`. Voice/shake are *additional optional triggers* that call the same machine when enabled; with detection disabled or broken, the manual path is unchanged. This is pinned by the SOS machine/reliability tests, which never stub a detector. | tests/sos-machine.test.ts, sos-reliability.test.ts |
| Any UI surface claiming "AI"? | **No.** grep for AI/intelligent/smart across `src/app`, `src/ui`, README returns no feature claims. Voice surfaces describe threshold-based loudness detection with real preset values. | grep |

## Standing rules for this repo

1. **Manual SOS must never gain a model dependency.** If a future classifier is
   integrated, it may only *add* triggers; `trigger('manual')` must remain a
   direct, dependency-free path to dispatch.
2. **No accuracy claims without a reproducible measurement.** Any number in a
   doc must trace to `evaluation/results/` (or a successor) with dataset
   digests, or be labelled as a hypothesis.
3. **Licence gates before bundling.** YAMNet weights Apache-2.0 ✓ but ESC-50
   audio is CC BY-NC ✗ and AudioSet audio is not redistributable ✗ — the
   benchmark fetches assets locally for measurement only and does not
   redistribute them (see `evaluation/NOTICE.md`).
4. **Runtime compatibility is unverified on device.** The research doc says so;
   keep it that way until a development build actually loads a model.

## Conclusion

The app currently ships **no pretrained model**. Its automatic aids are
explicitly documented heuristics, the research into real models is honest about
what was and was not measured, and the emergency path a user presses with
their thumb does not touch any of it. Phase 6 requires no code change — the
audit itself is the deliverable, and it passes with the facts above.
