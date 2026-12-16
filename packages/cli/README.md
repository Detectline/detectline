# Detectline CLI

Start a [Detectline](https://detectline.ai) test from your terminal or CI and wait for the result.

```bash
export DETECTLINE_API_KEY=dl_…   # Team page → API keys
npx @detectline/cli run --project acme/shop --url https://staging.acme.com \
  --instructions "Add a product to the cart, apply the code SAVE10 and check the total"
```

The command waits for the test and exits with `0` when it passes, `1` when it finds problems
and `2` when it couldn't run. Other commands: `detectline status <run-id>` and
`detectline projects`. Run `detectline --help` for every option.

Tests started with an API key don't wait for approval. They're paid from the team's balance
and count toward its monthly limit.
