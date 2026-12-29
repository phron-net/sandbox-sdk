/** Against an in-memory stand-in for the API and the in-sandbox agent. No network, no key. */
import { connectSandbox, createSandbox, listSandboxes } from "@opencoredev/sandbox-sdk";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { phron } from "../src/index.js";

interface Box {
  state: "running" | "paused";
  /** When Phron recorded the sandbox, and the lifetime it has from then, in seconds. */
  createdAt?: number;
  lifetime?: number;
  metadata: Record<string, string>;
  files: Map<string, Uint8Array>;
}

let boxes: Map<string, Box>;
let requests: { method: string; url: URL; body: unknown; headers: Headers }[];
let created: number;
/** Answers the next create instead of making a sandbox. */
let refusal: { status: number; message: string } | undefined;
/** How long after it was sent a create is recorded. Needs a mocked clock. */
let createDelayMs: number;

const reply = (body: unknown, status = 200) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const missing = () => reply({ code: 404, message: "not found" }, 404);

/** Phron's rule for a timeout: it adds the sandbox's age, and takes no lifetime under 60 s. */
function setLifetime(box: Box, timeout: number | undefined) {
  if (timeout === undefined) return undefined;

  const age = Math.max(0, Math.floor((Date.now() - box.createdAt!) / 1000));

  if (age + timeout < 60)
    return reply({ code: 400, message: "The maximum lifetime is 1 minute to 365 days." }, 400);

  box.lifetime = age + timeout;

  return undefined;
}

const describeBox = (sandboxID: string, box: Box) => ({
  sandboxID,
  state: box.state,
  metadata: box.metadata,
  startedAt: "2026-01-01T00:00:00Z",
});

/** The list's `metadata` query as Phron reads it: each half is encoded twice. */
const matches = (box: Box, filter: string | null) =>
  [...new URLSearchParams(filter ?? "")].every(
    ([key, value]) => box.metadata[decodeURIComponent(key)] === decodeURIComponent(value),
  );

async function fake(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(input);
  const method = init.method ?? "GET";
  const headers = new Headers(init.headers);
  const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
  requests.push({ method, url, body, headers });
  const agent = /^49983-([^.]+)\./.exec(url.host)?.[1];

  if (agent) {
    const box = boxes.get(agent);

    if (!box) return missing();

    if (url.pathname === "/files" && method === "POST") {
      for (const [, file] of body as FormData)
        box.files.set((file as File).name, new Uint8Array(await (file as File).arrayBuffer()));

      return reply([]);
    }

    // Stat: only written files exist.
    return box.files.has(body.path)
      ? reply({ entry: { name: "x", type: "FILE_TYPE_FILE", path: body.path } })
      : reply({ code: "not_found", message: "missing" }, 404);
  }

  const [, id, action] = /^(?:\/v2)?\/sandboxes(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(url.pathname)!;

  if (!id && method === "POST") {
    if (refusal) return reply({ code: refusal.status, message: refusal.message }, refusal.status);

    const sandboxID = `sb${++created}`;
    if (createDelayMs) vi.mocked(Date.now).mockReturnValue(Date.now() + createDelayMs);
    boxes.set(sandboxID, {
      state: "running",
      createdAt: Date.now(),
      lifetime: body.timeout,
      metadata: body.metadata,
      files: new Map(),
    });

    return reply(connection(sandboxID), 201);
  }

  // Newest first, as Phron answers.
  if (!id)
    return reply(
      [...boxes]
        .reverse()
        .filter(([, box]) => matches(box, url.searchParams.get("metadata")))
        .map(([sandboxID, box]) => describeBox(sandboxID, box)),
    );

  const box = boxes.get(id);

  if (!box) return missing();

  if (method === "DELETE") {
    boxes.delete(id);

    return new Response(null, { status: 204 });
  }

  if (action === "connect") {
    box.state = "running";

    return setLifetime(box, body.timeout) ?? reply(connection(id));
  }

  if (action === "pause") {
    box.state = "paused";

    return new Response(null, { status: 204 });
  }

  if (action === "timeout")
    return setLifetime(box, body.timeout) ?? new Response(null, { status: 204 });

  return reply(describeBox(id, box));
}

const connection = (sandboxID: string) => ({
  sandboxID,
  envdVersion: "0.5.7",
  envdAccessToken: `token-${sandboxID}`,
  trafficAccessToken: `token-${sandboxID}`,
  domain: "phronsandbox.com",
});

const createRequest = () =>
  requests.find((r) => r.method === "POST" && r.url.pathname === "/v2/sandboxes")!;

const sentTo = (suffix: string) => requests.filter((r) => r.url.pathname.endsWith(suffix));

const now = 1_800_000_000_000;

beforeEach(() => {
  boxes = new Map();
  requests = [];
  created = 0;
  refusal = undefined;
  createDelayMs = 0;
  vi.stubGlobal("fetch", fake);
  vi.stubEnv("PHRON_API_KEY", "phron-test-key");
  vi.stubEnv("PHRON_DOMAIN", "");
  vi.stubEnv("PHRON_API_URL", "");
  vi.stubEnv("E2B_API_KEY", "e2b-key-that-must-not-leave");
  vi.stubEnv("E2B_SANDBOX_URL", "");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("create", () => {
  test("sends size, lifetime, metadata and environment in one request", async () => {
    vi.spyOn(Date, "now").mockReturnValue(now);

    await createSandbox(phron(), {
      key: "user:1",
      labels: { team: "a" },
      env: { A: "1" },
      size: { cpu: 2, memoryMb: 4096, diskGb: 20 },
      timeoutMs: 600_000,
    });

    expect(createRequest().url.origin).toBe("https://api.phronsandbox.com");
    expect(createRequest().headers.get("x-api-key")).toBe("phron-test-key");
    expect(createRequest().body).toEqual({
      templateID: "base",
      cpuCount: 2,
      memoryMB: 4096,
      diskSizeMB: 20480,
      autoPause: false,
      timeout: 600,
      autoResume: { enabled: true },
      metadata: {
        team: "a",
        "sandbox-sdk": "1",
        "sandbox-sdk-key": "user:1",
        "sandbox-sdk-deadline": String(now + 600_000),
      },
      envVars: { A: "1" },
    });
  });

  test("turns idleTimeoutMs into a pause, without a deadline", async () => {
    await createSandbox(phron({ template: "base@hel1" }), { idleTimeoutMs: 120_000 });

    expect(createRequest().body).toMatchObject({
      templateID: "base@hel1",
      autoPause: true,
      timeout: 120,
    });
    expect((createRequest().body as { metadata: object }).metadata).toEqual({ "sandbox-sdk": "1" });
    expect(sentTo("/timeout")).toEqual([]);
  });

  test.each([
    [60_000, now + 120_000],
    [365 * 24 * 60 * 60 * 1000, now + 365 * 24 * 60 * 60 * 1000 - 5_000],
  ])("keeps the deadline of timeoutMs %i inside what Phron accepts", async (timeoutMs, tag) => {
    vi.spyOn(Date, "now").mockReturnValue(now);

    await createSandbox(phron(), { timeoutMs });

    expect(createRequest().body).toMatchObject({
      timeout: timeoutMs / 1000,
      metadata: { "sandbox-sdk-deadline": String(tag) },
    });
  });

  test.each([
    [{ network: "none" as const }, "unsupported"],
    [{ timeoutMs: 30_000 }, "unsupported"],
    [{ timeoutMs: 120_000, idleTimeoutMs: 120_000 }, "unsupported"],
    [{ size: { cpu: 1, memoryMb: 1500 } }, "invalid_argument"],
    [{ labels: { "sandbox-sdk-deadline": "1" } }, "invalid_argument"],
  ])("refuses %j before any request", async (options, code) => {
    await expect(createSandbox(phron(), options)).rejects.toMatchObject({ code });
    expect(requests).toEqual([]);
  });

  test("passes on what Phron refuses", async () => {
    refusal = { status: 400, message: "`envVars` is at most 64 KiB." };

    await expect(createSandbox(phron())).rejects.toMatchObject({
      provider: "phron",
      message: expect.stringContaining("at most 64 KiB"),
    });
  });

  test("never falls back to another service's key", async () => {
    vi.stubEnv("PHRON_API_KEY", undefined);

    await expect(createSandbox(phron())).rejects.toMatchObject({
      code: "auth",
      message: expect.stringContaining("PHRON_API_KEY"),
    });
    expect(requests).toEqual([]);
  });

  test("refuses a redirected sandbox URL, also after create", async () => {
    const box = await createSandbox(phron());
    const before = requests.length;
    vi.stubEnv("E2B_SANDBOX_URL", "https://elsewhere.example");

    await expect(createSandbox(phron())).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(box.preview(3000)).rejects.toMatchObject({ code: "invalid_argument" });
    expect(requests.length).toBe(before);
  });
});

describe("keys and labels", () => {
  test("another client finds a sandbox by key and label", async () => {
    const first = await createSandbox(phron(), { key: "user:1", labels: { team: "a" } });
    boxes.set("foreign", { state: "running", metadata: { team: "a" }, files: new Map() });

    const second = await createSandbox(phron(), { key: "user:1" });
    const listed = await listSandboxes(phron(), { labels: { team: "a" } });

    expect(second).toMatchObject({ id: first.id, created: false });
    expect(listed.map((box) => box.id)).toEqual([first.id]);
    expect(listed[0]).toMatchObject({ key: "user:1", labels: { team: "a" } });
  });

  test("a new client lists a paused sandbox without waking it", async () => {
    const box = await createSandbox(phron(), { labels: { team: "a" } });
    await box.pause!();
    const before = sentTo("/connect").length;

    expect(await listSandboxes(phron())).toMatchObject([{ id: box.id, state: "paused" }]);
    expect(sentTo("/connect").length).toBe(before);
  });

  test("find deletes an expired match and takes the next one", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const kept = await phron().create({ key: "user:1", labels: {}, timeoutMs: 600_000 });
    await phron().create({ key: "user:1", labels: {}, timeoutMs: 120_000 });
    clock.mockReturnValue(now + 121_000);

    expect(await phron().find!("user:1")).toMatchObject({ id: kept.id });
    expect([...boxes.keys()]).toEqual([kept.id]);
  });
});

test("the environment goes to Phron, and the sandbox records only the secret names", async () => {
  await createSandbox(phron(), { env: { A: "1" }, secrets: { TOKEN: "s3cret-value" } });

  expect(createRequest().body).toMatchObject({ envVars: { A: "1", TOKEN: "s3cret-value" } });

  const files = [...boxes.get("sb1")!.files.values()].map((file) => new TextDecoder().decode(file));
  expect(files).toContain('["TOKEN"]');
  expect(files.join()).not.toContain("s3cret-value");
});

describe("lifetime", () => {
  test("a connect never asks for less than Phron's minimum, however late the create lands", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    createDelayMs = 59_000;

    const box = await createSandbox(phron(), { timeoutMs: 60_000 });

    expect(createRequest().body).toMatchObject({
      timeout: 60,
      metadata: { "sandbox-sdk-deadline": String(now + 120_000) },
    });
    // Our own connect took the tag's time, then the create set back what was asked.
    expect(sentTo("/timeout").at(-1)!.body).toEqual({ timeout: 60 });
    expect(boxes.get(box.id)!.lifetime).toBe(60);

    // The last moment before the tag, where the least is left to ask for.
    clock.mockReturnValue(now + 119_999);
    await connectSandbox(phron(), box.id);

    expect(boxes.get(box.id)!.lifetime).toBeGreaterThanOrEqual(60);
  });

  test("the shortest deadline follows the request timeout", async () => {
    vi.spyOn(Date, "now").mockReturnValue(now);

    await createSandbox(phron({ requestTimeoutMs: 10_000 }), { timeoutMs: 60_000 });

    expect(createRequest().body).toMatchObject({
      metadata: { "sandbox-sdk-deadline": String(now + 70_000) },
    });
  });

  test("a reconnect restores what is left of timeoutMs", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const box = await createSandbox(phron(), { timeoutMs: 600_000 });
    clock.mockReturnValue(now + 100_000);
    requests = [];

    await connectSandbox(phron(), box.id);

    expect(sentTo("/timeout").map((r) => r.body)).toEqual([{ timeout: 500 }]);
  });

  test("an expired lifetime deletes the sandbox on connect", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const box = await createSandbox(phron(), { timeoutMs: 120_000 });
    clock.mockReturnValue(now + 121_000);

    await expect(connectSandbox(phron(), box.id)).rejects.toMatchObject({
      code: "not_found",
      provider: "phron",
    });
    expect(boxes.size).toBe(0);
  });
});

test("previews are private and carry their token", async () => {
  const box = await createSandbox(phron());

  expect(await box.preview(3000)).toMatchObject({
    url: `https://3000-${box.id}.phronsandbox.com`,
    headers: { "e2b-traffic-access-token": `token-${box.id}` },
  });
});

test("declares only what Phron does, under its own name", async () => {
  const provider = phron();

  expect([...provider.capabilities]).toEqual(["pause", "terminal", "size"]);
  await expect(connectSandbox(provider, "gone")).rejects.toMatchObject({
    code: "not_found",
    provider: "phron",
  });
  await createSandbox(provider);
  expect(requests.some((r) => r.headers.get("x-api-key") === "e2b-key-that-must-not-leave")).toBe(
    false,
  );
});
