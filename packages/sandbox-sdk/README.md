# Phron provider for Sandbox SDK

Run [Sandbox SDK](https://sandbox-sdk.app) on [Phron Sandboxes](https://phron.net/products/sandboxes/).

```sh
npm install @opencoredev/sandbox-sdk @phron/sandbox-sdk
export PHRON_API_KEY=<a Phron API key>
```

```ts
import { createSandbox } from "@opencoredev/sandbox-sdk";
import { phron } from "@phron/sandbox-sdk";

await using box = await createSandbox(phron());

console.log((await box.run("echo hello")).stdout);
```

Phron has an E2B-compatible API. This package uses the `e2b` adapter of Sandbox SDK for commands,
files, processes, previews, pause and terminals, and needs no other dependency. See also
[the Phron docs](https://phron.net/docs/sandboxes/) and
[pricing](https://phron.net/pricing/sandboxes/).

## Three types of Sandbox

You choose the type with the template.

| Type                   | What it is                                                              | Option                                             |
| ---------------------- | ----------------------------------------------------------------------- | -------------------------------------------------- |
| **Standard Sandbox**   | An isolated environment for running code (default)                      | `phron()`                                          |
| **Standard Devbox**    | A full Linux machine with its own kernel, Docker, systemd and a desktop | `phron({ template: "computer" })`                  |
| **Performance Devbox** | The same Devbox on faster processors, with more sizes                   | `phron({ template: "computer@cpu=performance" })`  |

Devboxes come in fixed sizes and have their own [prices](https://phron.net/pricing/devbox/).

Sandboxes run in Europe, by default in Falkenstein. `phron({ template: "base@hel1" })` selects
Helsinki. The Performance Devbox is offered in Germany only.

## Environment variables

| Variable        | Use                                                                        |
| --------------- | -------------------------------------------------------------------------- |
| `PHRON_API_KEY` | The API key. Required unless you pass `apiKey`.                            |
| `PHRON_DOMAIN`  | Sandbox domain. Default: `phronsandbox.com`.                               |
| `PHRON_API_URL` | API base URL. Default: `https://api.<domain>`.                             |

Keep `E2B_SANDBOX_URL` unset: the adapter refuses to run with it, because it would send sandbox
traffic elsewhere. `E2B_API_KEY` is never sent to Phron.

## Options

| Option             | Default                                      |
| ------------------ | -------------------------------------------- |
| `apiKey`           | `PHRON_API_KEY`                              |
| `template`         | `base`                                       |
| `domain`           | `PHRON_DOMAIN`, then `phronsandbox.com`      |
| `apiUrl`           | `PHRON_API_URL`, then `https://api.<domain>` |
| `requestTimeoutMs` | 60 000                                       |

`createSandbox` options:

- `size`: `"small"` (1 vCPU, 2 GiB), `"medium"` (2, 4), `"large"` (4, 8), or
  `{ cpu, memoryMb, diskGb? }`. [Which sizes exist](https://phron.net/docs/sandboxes/quotas-and-limits/).
- `timeoutMs`: the sandbox is deleted after this time (60 s to 365 days). **Without it or
  `idleTimeoutMs`, Phron deletes a sandbox 5 minutes after create.** It still pauses when it has
  been idle for its template's idle timeout. Under 2 minutes, connecting to the sandbox again (from
  another client, or on resume) can extend it to 2 minutes after create.
- `idleTimeoutMs`: the sandbox pauses after this time without activity (60 s to 24 hours) and is
  kept. Not together with `timeoutMs`. A background process with no client attached is not activity.
- `env` and `secrets`: set as environment variables of the sandbox, up to 64 KiB together. A pause
  keeps them. Sandbox SDK records the names of the secrets in a file inside the sandbox, not their
  values.

`box.pause()` keeps memory, processes and files. Previews are private: send the headers that
`box.preview(port)` returns.

## Keys and labels

A sandbox's key and labels are its metadata on Phron, up to 16 KiB:

- `list`, `find` by key and `reapSandboxes` cover the running and paused sandboxes of the API key's
  Workspace that were created through Sandbox SDK. Listing does not resume a paused one.
- Keys are best effort: two creates at the same time can make two sandboxes. Pass a
  [`locator`](https://sandbox-sdk.app/docs/concepts/sandboxes-and-keys#exact-and-best-effort-keys)
  with a lock to `createSandbox` where that matters.
- A pause ends Phron's own `timeoutMs` timer. The adapter puts it back on the next connect or
  resume, so a sandbox left paused is kept past its `timeoutMs`.

## What it does not support

- Snapshots, so no `box.snapshot()` and no `from`. Phron can fork a sandbox; this package does not
  expose it.
- Network rules (`network` other than `"all"`).
- Volume mounts.
- Template builds.
- GPUs.
- `box.usage()` reports the SDK's own counters only, no sandbox metrics.

## Develop

```sh
npm ci --ignore-scripts
npm run typecheck
npm test                             # no network, no key
PHRON_API_KEY=... npm run test:live  # conformance suite; creates billed sandboxes
```

## License

Apache-2.0
