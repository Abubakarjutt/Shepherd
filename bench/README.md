# Task benchmark

Five small tasks that say whether the agent finishes work, not whether its parts behave.
Each has a starting tree, a prompt, a hidden check and a reference answer.

```bash
bun bench/run.ts --label before --provider splash --model local/qwen4 --trials 3
```

`--provider` names an entry in `~/.shepherd.yaml`; `--shepherd <checkout>` grades another
version of Shepherd on the same tasks. The run calls that model, so a hosted one costs money.
The agent gets every tool pre-approved, and macOS `sandbox-exec` keeps its writes inside a
temporary folder. Results go to `bench/results/` (not committed). macOS only.

Three trials of five tasks is a small sample: read a difference of one or two passes as noise.
