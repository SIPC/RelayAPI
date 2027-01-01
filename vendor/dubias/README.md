# Dubias offline engine

MIT, Ikaleio/dubias at a83878c97a1f4a99168e02ad1b4f760ea99dde1e. Keep LICENSE alongside these files. No network client, update checks or tokenizer probes are bundled.

To refresh, copy data/shared_detector.bin and run `jq '{built_at,models:[.models[]|{id,display_name,family,family_name,response_count}]}' data/unified_bank.json > bank.json` in that checkout. Bundle the following entry with `bun build relay-offline.ts --target node --outfile offline.mjs`:

```ts
export { generateChallenges } from './shared/challenge-browser.js'
export { decodeDetector } from './shared/detector-codec'
export { analyzeSharedOutputs, supportsSharedDetector } from './shared/shared-detector'
```

Run the upstream holdout groups against the new engine before changing the pinned version. Rankings are relative to the bank, never proof of identity.
