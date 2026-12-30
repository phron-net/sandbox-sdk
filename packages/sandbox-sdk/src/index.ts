/**
 * Phron Sandboxes for Sandbox SDK. Phron has an E2B-compatible API, so the `e2b` adapter of Sandbox
 * SDK does the work: commands, files, previews, pause, terminals, and the keys, labels, lifetimes and
 * environment that a sandbox keeps. This package replaces what differs:
 *
 * - The caller chooses CPU, memory and disk at create, and `idleTimeoutMs` pauses an idle sandbox.
 *   The adapter's create does neither, so create is a request of this package, with the same
 *   metadata tags and `envVars` that the adapter reads back.
 * - Snapshots, template builds, network rules and volume mounts are refused through this API, so
 *   they are not declared.
 */
import { e2b, type E2BNative } from "@opencoredev/sandbox-sdk/e2b";
import {
  SandboxError,
  createHttpClient,
  type CreateInput,
  type Provider,
  type SandboxInfo,
} from "@opencoredev/sandbox-sdk/provider";

export interface PhronOptions {
  /** Defaults to PHRON_API_KEY; required on first use. */
  apiKey?: string;
  /**
   * Template name or ID. Default: `base`, a Standard Sandbox. `computer` makes a Standard
   * Devbox, `computer@cpu=performance` a Performance Devbox. Add `@hel1` for Helsinki (`base@hel1`).
   */
  template?: string;
  /** Sandbox domain. Defaults to PHRON_DOMAIN, then phronsandbox.com. */
  domain?: string;
  /** API base URL. Defaults to PHRON_API_URL, then `https://api.<domain>`. */
  apiUrl?: string;
  /** Deadline for each API request. Default: 60 s. */
  requestTimeoutMs?: number;
}

export type PhronCapability = "pause" | "terminal" | "size";

export type PhronProvider = Provider<E2BNative, PhronCapability> &
  Required<Pick<Provider, "pause" | "resume" | "startProcess" | "terminal">>;

// The metadata tags of the `e2b` adapter, which it does not export.
const keyTag = "sandbox-sdk-key";
const deadlineTag = "sandbox-sdk-deadline";
const shortestLifetimeSeconds = 60;
const longestLifetimeSeconds = 365 * 24 * 60 * 60;
const longestIdleSeconds = 24 * 60 * 60;
/** Keeps the deadline of the longest `timeoutMs` under the longest lifetime Phron accepts. */
const longestDeadlineMarginMs = 5_000;

const presets = {
  small: { cpu: 1, memoryMb: 2048 },
  medium: { cpu: 2, memoryMb: 4096 },
  large: { cpu: 4, memoryMb: 8192 },
};

const fail = (message: string, code: SandboxError["code"], sandboxId?: string) =>
  new SandboxError(message, { code, provider: "phron", sandboxId });

/** Errors of the shared E2B transport name Phron and its variable instead. */
function renamed(cause: unknown): unknown {
  if (!(cause instanceof SandboxError) || cause.provider !== "e2b") return cause;

  const text = (value: string) =>
    value
      .replaceAll("E2B_API_KEY", "PHRON_API_KEY")
      .replaceAll("E2B_DOMAIN", "PHRON_DOMAIN")
      .replaceAll("E2B", "Phron");

  return new SandboxError(text(cause.message), {
    code: cause.code,
    provider: "phron",
    sandboxId: cause.sandboxId,
    retryable: cause.retryable,
    retryAfterMs: cause.retryAfterMs,
    hint: text(cause.hint),
    cause: cause.cause,
  });
}

async function call<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (cause) {
    throw renamed(cause);
  }
}

/** The create body's lifetime fields. Refuses what Phron cannot enforce as asked. */
function lifetime({ timeoutMs, idleTimeoutMs }: CreateInput) {
  if (idleTimeoutMs !== undefined && timeoutMs !== undefined)
    throw fail(
      "Phron takes timeoutMs or idleTimeoutMs at create, not both. Omit one.",
      "unsupported",
    );

  const asked = idleTimeoutMs ?? timeoutMs;

  // Phron's default: the sandbox is deleted 300 s after create.
  if (asked === undefined) return { autoPause: false };

  const seconds = Math.ceil(asked / 1000);
  const longest = idleTimeoutMs === undefined ? longestLifetimeSeconds : longestIdleSeconds;

  if (!(seconds >= shortestLifetimeSeconds && seconds <= longest))
    throw fail(
      `Phron enforces ${idleTimeoutMs === undefined ? "timeoutMs" : "idleTimeoutMs"} between ${shortestLifetimeSeconds} and ${longest} seconds.`,
      "unsupported",
    );

  return { autoPause: idleTimeoutMs !== undefined, timeout: seconds };
}

/**
 * The deadline tag of a sandbox asked for with `timeoutMs`, as the adapter reads it: epoch ms.
 *
 * A connect asks Phron for the time left until the tag, and Phron adds the sandbox's age and refuses
 * a lifetime under 60 s. The age starts when Phron records the sandbox, up to the request timeout
 * after `createdAt`, so a tag sooner than `shortestMs` could be refused.
 */
function deadlineOf(createdAt: number, timeoutMs: number | undefined, shortestMs: number) {
  if (timeoutMs === undefined) return undefined;

  const longest = longestLifetimeSeconds * 1000 - longestDeadlineMarginMs;

  return String(createdAt + Math.min(Math.max(timeoutMs, shortestMs), longest));
}

function sizeOf(size: CreateInput["size"]) {
  if (size === undefined) return {};
  const { cpu, memoryMb, diskGb } =
    typeof size === "string" ? { ...presets[size], diskGb: undefined } : size;
  const whole = (value: number) => Number.isInteger(value) && value > 0;

  if (
    !whole(cpu) ||
    !whole(memoryMb) ||
    memoryMb % 1024 ||
    (diskGb !== undefined && !whole(diskGb))
  )
    throw fail(
      "Phron sizes are whole vCPUs, memory in whole GiB (a multiple of 1024 MB) and disk in whole GiB.",
      "invalid_argument",
    );

  return {
    cpuCount: cpu,
    memoryMB: memoryMb,
    ...(diskGb === undefined ? {} : { diskSizeMB: diskGb * 1024 }),
  };
}

/** Phron: a Standard Sandbox by default, a Devbox from the `computer` template. */
export function phron(options: PhronOptions = {}): PhronProvider {
  const domain = options.domain ?? (process.env.PHRON_DOMAIN || "phronsandbox.com");
  const apiUrl = options.apiUrl ?? (process.env.PHRON_API_URL || `https://api.${domain}`);
  // Never undefined: the E2B adapter would then send E2B_API_KEY to Phron.
  const apiKey = options.apiKey ?? process.env.PHRON_API_KEY ?? "";
  const requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
  // The create is sent once and ends within the request timeout. See deadlineOf.
  const shortestDeadlineMs = shortestLifetimeSeconds * 1000 + requestTimeoutMs;

  // The E2B adapter reads this variable whenever it has no sandboxUrl, and would send it sandbox tokens.
  const checkEnvironment = () => {
    if (process.env.E2B_SANDBOX_URL)
      throw fail(
        "E2B_SANDBOX_URL is set and would redirect Phron sandbox traffic. Unset it.",
        "invalid_argument",
      );
  };

  /** `call` for what may reach a sandbox. */
  const run = <T>(action: () => Promise<T>) =>
    call(async () => {
      checkEnvironment();

      return action();
    });

  const base = e2b({ apiKey, domain, apiUrl, requestTimeoutMs, public: false });

  const http = createHttpClient<"api">({
    provider: "phron",
    label: "Phron",
    defaultPlane: "api",
    timeoutMs: requestTimeoutMs,
    authHint: "Set PHRON_API_KEY to a valid Phron API key.",
    secrets: () => [apiKey],
    planes: {
      api: {
        baseUrl: apiUrl,
        auth: () => {
          if (!apiKey.trim())
            throw fail("Phron API key is missing. Set PHRON_API_KEY or pass apiKey.", "auth");

          return { "x-api-key": apiKey };
        },
      },
    },
  });

  async function create(input: CreateInput): Promise<SandboxInfo> {
    if (input.network !== undefined && input.network !== "all")
      throw fail("Phron takes no network rules through this API. Omit network.", "unsupported");

    if (input.labels[keyTag] !== undefined || input.labels[deadlineTag] !== undefined)
      throw fail(
        `The labels ${keyTag} and ${deadlineTag} are reserved. Rename the label.`,
        "invalid_argument",
      );

    const createdAt = Date.now();
    const body = {
      templateID: input.from ?? options.template ?? "base",
      ...sizeOf(input.size),
      ...lifetime(input),
      autoResume: { enabled: true },
      metadata: {
        ...input.labels,
        "sandbox-sdk": "1",
        [keyTag]: input.key,
        [deadlineTag]: deadlineOf(createdAt, input.timeoutMs, shortestDeadlineMs),
      },
      envVars: input.env,
    };

    const created = await http.json({
      method: "POST",
      path: "/v2/sandboxes",
      body,
      // Phron's refusals name the field and the reason.
      detail: "message",
    });

    const id =
      typeof created === "object" && created !== null && "sandboxID" in created
        ? created.sandboxID
        : undefined;

    if (typeof id !== "string" || !id)
      throw fail("Phron returned a sandbox without an ID.", "provider");

    try {
      // No caller signal on the request above: an aborted create could still succeed remotely.
      const info = await base.connect(id);

      // That connect set the lifetime from the tag. Where the tag is later than timeoutMs, set what
      // was asked again. It counts from now, so it is never under Phron's minimum.
      if (input.timeoutMs !== undefined && input.timeoutMs < shortestDeadlineMs)
        await http.request({
          method: "POST",
          path: "/sandboxes/{id}/timeout",
          params: { id },
          sandboxId: id,
          body: { timeout: Math.ceil(input.timeoutMs / 1000) },
          idempotencyKey: "replayable",
        });

      if (input.signal?.aborted) throw fail("Creation aborted.", "aborted", id);

      return info;
    } catch (cause) {
      await base.destroy(id);
      throw cause;
    }
  }

  /**
   * The adapter's `find`. It deletes a match whose deadline has passed and reports it as not found,
   * so ask again: another sandbox may hold the key.
   */
  async function find(key: string) {
    for (let tries = 1; ; tries++) {
      try {
        return await base.find!(key);
      } catch (cause) {
        if (tries === 5 || !(cause instanceof SandboxError && cause.code === "not_found"))
          throw cause;
      }
    }
  }

  return {
    name: "phron",
    keyMode: "best-effort",
    capabilities: new Set<PhronCapability>(["pause", "terminal", "size"]),
    // Every command runs as root in the sandbox's single PID namespace.
    procActivity: true,
    create: (input) => run(() => create(input)),
    connect: (id) => run(() => base.connect(id)),
    list: (labels) => run(() => base.list!(labels)),
    find: (key) => run(() => find(key)),
    destroy: (id) => call(() => base.destroy(id)),
    close: (id) => call(async () => base.close?.(id)),
    exec: (id, input) => run(() => base.exec(id, input)),
    startProcess: (id, input) =>
      run(async () => {
        const process = await base.startProcess!(id, input);

        return {
          pid: process.pid,
          wait: () => call(() => process.wait()),
          stop: (settings) => call(() => process.stop(settings)),
        };
      }),
    terminal: (id, settings) => run(() => base.terminal(id, settings)),
    files: {
      writeCreatesParents: true,
      editInGuest: base.files.editInGuest,
      listOrder: base.files.listOrder,
      guestInput: (id) => run(() => base.files.guestInput!(id)),
      read: (id, path) => run(() => base.files.read(id, path)),
      write: (id, path, data) => run(() => base.files.write(id, path, data)),
      list: (id, path) => run(() => base.files.list(id, path)),
      stat: (id, path) => run(() => base.files.stat(id, path)),
      mkdir: (id, path) => run(() => base.files.mkdir(id, path)),
      remove: (id, path, settings) => run(() => base.files.remove(id, path, settings)),
      watch: (id, path, settings) => run(() => base.files.watch!(id, path, settings)),
    },
    previewUrl: (id, port) => run(() => base.previewUrl!(id, port)),
    native: (id) => base.native(id),
    pause: (id) => run(() => base.pause!(id)),
    resume: (id) => run(() => base.resume!(id)),
  };
}
