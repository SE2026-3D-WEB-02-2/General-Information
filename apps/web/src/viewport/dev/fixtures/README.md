# Compressed glTF fixtures for B5 (Draco / Meshopt)

These two files are generated from `../../assets/demo-model.glb` with [glTF-Transform](https://gltf-transform.dev).
They are small (a few KB) and can be committed once generated.

Run from the repository root:

```bash
npx @gltf-transform/cli meshopt apps/web/src/viewport/assets/demo-model.glb apps/web/src/viewport/dev/fixtures/demo-model.meshopt.glb
npx @gltf-transform/cli draco apps/web/src/viewport/assets/demo-model.glb apps/web/src/viewport/dev/fixtures/demo-model.draco.glb
```

Then verify:

1. `npm run test:web`: `B5-C1` (Meshopt decode in Node) and `B5-C2` (Draco extension present) must pass, not be skipped.
2. Draco decoding needs a browser Worker. Run `npm run dev:web` and open
   `http://localhost:5173/src/viewport/dev/index.html?model=/src/viewport/dev/fixtures/demo-model.draco.glb`.
   The same model as the default demo must appear (plinth, tower, roof), with no error overlay.
3. Do the same with `?model=/src/viewport/dev/fixtures/demo-model.meshopt.glb`.

Until step 1–3 have been run, Draco/Meshopt decoding counts as **not verified**.
