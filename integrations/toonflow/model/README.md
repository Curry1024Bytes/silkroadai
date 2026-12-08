# LLmRoute managed models for Toonflow v2.0.12

Apply this integration to a fresh checkout at `2112d7cd65374d11ce67f64790705618c261f597`.

```sh
python3 integrations/toonflow/model/apply.py /path/to/toonflow-source
```

Build the patched Toonflow source with its official Dockerfile. Enable the managed provider in the Studio container using `TOONFLOW_LLMROUTE_HOSTED=true`. It contacts the single fixed loopback address `http://127.0.0.1:39101/v1` with the public marker `llmroute-managed`. The trusted bridge supplies the account's applicable server-side model credential.

- The model catalog uses the actual GET /v1/models response, with all permitted chat/vision models and the implemented image/video adapters when their corresponding model is active.
- Text uses the configured OpenAI-compatible chat completions endpoint.
- Images and videos use the existing asynchronous LLmRoute adapter, including persistent task IDs, poll-only resumption and bounded media results.
- Image delivery requires image base64 or a data URI in the completed task result. Video delivery requires MP4 bytes from the authenticated content endpoint.
- Provider settings are managed by the service. Existing stored preferences and project files are preserved.

To reproduce the mock contract smoke, apply the patch and copy `smoke.ts.txt` into the checkout as `apps/server/src/managed-model-smoke.ts`. In the built Toonflow image run the following with the patched source mounted at `/app/apps/server/src`.

```sh
TOONFLOW_LLMROUTE_HOSTED=true TOONFLOW_DATA_DIR=/tmp/toonflow-managed \
  bun --cwd apps/server run src/managed-model-smoke.ts
```

The smoke binds the local bridge port, uses a fake catalog and mocked media results, and checks model configuration, managed read-only settings, submission, task checkpoints and polling. It incurs no real model costs.
