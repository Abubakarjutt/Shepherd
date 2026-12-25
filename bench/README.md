# Task benchmark

Seven tasks that say whether the agent finishes work, not whether its parts behave.
Each has a starting tree, a prompt, a hidden check and a reference answer.
`site-audit` and `rule-book` are long: they need more reading than fits comfortably in the window,
so they exercise what happens to history, and they report a score as well as pass or fail.
Their files are written by `generate.py`, and their
`permissions.json` switches off search and shell reading, or the model answers them without reading. Give them time: `--tasks site-audit,rule-book --minutes 25`.

```bash
bun bench/run.ts --label before --provider splash --model local/qwen4 --trials 3
```

`--provider` names an entry in `~/.shepherd.yaml`; `--shepherd <checkout>` grades another
version of Shepherd on the same tasks. The run calls that model, so a hosted one costs money.
The agent gets every tool pre-approved, and macOS `sandbox-exec` keeps its writes inside a
temporary folder. Results go to `bench/results/` (not committed). macOS only.

Three trials of seven tasks is a small sample: read a difference of one or two passes as noise.
