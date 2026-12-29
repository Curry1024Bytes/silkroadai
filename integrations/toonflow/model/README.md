# LLmRoute managed models for Toonflow v2.0.12

Apply this integration to a fresh checkout at `2112d7cd65374d11ce67f64790705618c261f597`.

```sh
python3 integrations/toonflow/model/apply.py /path/to/toonflow-source
```

For local verification, apply the UI patches in the order used by `build-toonflow-amd64.yml`. Run these commands from the patched Toonflow checkout with Bun 1.4.5. The `--bun` flag runs Vite under Bun so it can load the TypeScript scaffold entry points even when Node is installed.

```sh
bun install --frozen-lockfile
bun run --bun build
bun run --bun build:server
bun apps/desktop/node_modules/electrobun/bin/electrobun.cjs prepare
bun run typecheck
```

The full type check includes the desktop SDK. If Hutch cannot download its runtime, use the platform-specific core archive listed in the Electrobun 2.0.7 release manifest `electrobun-artifacts.json`. Verify its size and SHA-256 against the manifest, then extract the archive's `api/` directory into `.hutch/devkit/` for type checking. Keep that SDK local to the verification checkout.

Build the patched Toonflow source with its official Dockerfile. Enable the managed provider in the Studio container using `TOONFLOW_LLMROUTE_HOSTED=true`. It contacts the single fixed loopback address `http://127.0.0.1:39101/v1` with the public marker `llmroute-managed`. The trusted bridge supplies the account's applicable server-side model credential.

- The model catalog uses the actual GET /v1/models response, with all permitted chat/vision models and the implemented image/video adapters when their corresponding model is active.
- Text uses the configured OpenAI-compatible chat completions endpoint.
- Images and videos use the existing asynchronous LLmRoute adapter, including persistent task IDs, poll-only resumption and bounded media results. Images support the GPT Image 2, GPT Image 2.5 Flare and GPT Image 2.5 Sunburst model IDs when offered by the account catalog. The legacy GPT Image 2 fixed-size SKUs remain compatible when available.
- Variable image models expose 1K, 2K and 4K size choices, with 1:1, 3:2, 2:3, 16:9 and 9:16 aspect ratios. The provider maps these to explicit supported pixel dimensions. GPT Image 2 exposes low, medium and high quality. GPT Image 2.5 adds xhigh and max quality. Each submission generates one image and can include one reference image.
- The account-scoped video catalog exposes reference-audio input for `sd-2-vip` and `sd-2.5-flash`, which have successful reference-audio tasks in the acceptance record. A workspace audio file is signed through the current workspace bridge, while a manually entered HTTPS URL remains supported. The provider forwards either form as an audio reference, optionally alongside the existing image reference. Reference-audio input does not prescribe the generated video's audio track.
- Image delivery requires image base64 or a data URI in the completed task result. Missing media produces the original task ID for recovery. Video delivery requires MP4 bytes from the authenticated content endpoint.
- Provider settings are managed by the service. Existing stored preferences and project files are preserved.
- Opening or resuming a workspace, saving project edits, and storing files within the workspace allowance are free. Model generation uses the signed-in account's existing LLmRoute balance and model pricing. Insufficient balance prevents new chargeable model requests while project editing and catalog access remain available.
- Hosted media generation creates a persistent execution record even when a client omits the task ID. Before submission the workspace saves a submission UUID, and Portal records that UUID with the account, billing group, workspace and eventual provider task ID. Browser disconnection leaves the media task recoverable. Reopening a workspace can recover the provider ID after the original response was lost and poll the existing task using its original billing group. If the upstream response never identifies an accepted task, the submission record retains the unknown outcome and any available request ID for checking the existing billing log before requesting generation again.

To reproduce the mock contract smoke, apply the patch and copy `smoke.ts.txt` into the checkout as `apps/server/src/managed-model-smoke.ts`. In the built Toonflow image run the following with the patched source mounted at `/app/apps/server/src`.

```sh
TOONFLOW_LLMROUTE_HOSTED=true TOONFLOW_DATA_DIR=/tmp/toonflow-managed \
  bun --cwd apps/server run src/managed-model-smoke.ts
```

The smoke binds the local bridge port, uses a fake catalog and mocked media results, and checks model configuration, managed read-only settings, submission, task checkpoints and polling. It incurs no real model costs.

Copy `recovery-smoke.ts.txt` as `apps/server/src/recovery-smoke.ts` to exercise the persistent task manager through ten fresh Bun processes sharing an isolated data directory. The mock covers lost image and reference-video submission responses, confirmed rejections, delayed media delivery and a disconnected wait. It checks that the six original submissions each issue one POST and every recovery uses only GET requests.

```sh
TOONFLOW_LLMROUTE_HOSTED=true TOONFLOW_DATA_DIR=/tmp/toonflow-recovery \
  bun --cwd /app/apps/server run ./src/recovery-smoke.ts
```
