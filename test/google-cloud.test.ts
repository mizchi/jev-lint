import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudAuthorization, cloudCredentialsAvailable } from "../src/google-cloud.ts";
import { JevError } from "../src/jev.ts";
import { testAsync } from "./harness.ts";

await testAsync("Google Cloud: a package binary cannot impersonate the Google Cloud CLI", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-cloud-")), env = process.env;
  try {
    const bin = join(dir, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "gcloud"), '#!/bin/sh\necho called > "$CLOUDSDK_CONFIG/calls"\necho "$JEV_TEST_ADC"\n', { mode: 0o755 });
    writeFileSync(join(dir, "application_default_credentials.json"), "{}");
    process.env = { PATH: bin, CLOUDSDK_CONFIG: dir, JEV_TEST_ADC: randomUUID() };
    await assert.rejects(cloudAuthorization("lint-project")(), (err: unknown) => err instanceof JevError && err.kind === "auth");
    assert.equal(existsSync(join(dir, "calls")), false);
    assert.equal(cloudCredentialsAvailable(), false);
  } finally { process.env = env; rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("Google Cloud: a failed lookup does not poison later requests from the same client", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-cloud-")), env = process.env;
  try {
    writeFileSync(join(dir, "gcloud"), '#!/bin/sh\necho "$JEV_TEST_ADC"\n', { mode: 0o755 });
    const token = randomUUID();
    process.env = { PATH: dir, JEV_TEST_ADC: token + "\ninvalid" };
    const auth = cloudAuthorization("lint-project");
    await assert.rejects(auth(), (err: unknown) => err instanceof JevError && err.kind === "auth" && !err.message.includes(token));
    process.env.JEV_TEST_ADC = token;
    assert.equal((await auth()).headers.authorization, `Bearer ${token}`);
  } finally { process.env = env; rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("Google Cloud: cancelling one token waiter leaves another able to authenticate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-cloud-")), env = process.env;
  try {
    writeFileSync(join(dir, "gcloud"), '#!/bin/sh\necho "$JEV_TEST_ADC"\n', { mode: 0o755 });
    process.env = { PATH: dir, JEV_TEST_ADC: randomUUID() };
    const auth = cloudAuthorization("lint-project"), cancelled = new AbortController();
    const first = auth(cancelled.signal), second = auth();
    cancelled.abort();
    const [a, b] = await Promise.allSettled([first, second]);
    assert.equal(a.status, "rejected");
    assert.equal(b.status, "fulfilled");
  } finally { process.env = env; rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("Google Cloud: a gcloud timeout is transient and the next batch can obtain a token", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-cloud-")), env = process.env;
  try {
    const bin = join(dir, "gcloud");
    writeFileSync(bin, "#!/bin/sh\nexec /bin/sleep 2\n", { mode: 0o755 });
    process.env = { PATH: dir, JEV_TEST_ADC: randomUUID() };
    const auth = cloudAuthorization("lint-project", 250);
    await assert.rejects(auth(), (err: unknown) => err instanceof JevError && err.kind === "transient");
    writeFileSync(bin, '#!/bin/sh\necho "$JEV_TEST_ADC"\n');
    assert.equal((await auth()).headers.authorization, `Bearer ${process.env.JEV_TEST_ADC}`);
  } finally { process.env = env; rmSync(dir, { recursive: true, force: true }); }
});
