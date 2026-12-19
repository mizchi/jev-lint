import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, normalize, sep } from "node:path";
import { promisify } from "node:util";
import { fromEnv, JevError } from "./jev.ts";

export const CLOUD_MODEL = "gemini-decision-2";
export const CLOUD_ACCESS_TOKEN_ENV = "JEV_LINT_GOOGLE_ACCESS_TOKEN";
const ADC_SETUP = "Install gcloud and run gcloud auth application-default login";
const TOKEN_SETUP = `Set ${CLOUD_ACCESS_TOKEN_ENV} to a Google OAuth access token`;
const validToken = (token: string) => /^[A-Za-z0-9._~+/-]+=*$/.test(token);

export function cloudSetup(): string {
  return process.env[CLOUD_ACCESS_TOKEN_ENV] === undefined ? ADC_SETUP : TOKEN_SETUP;
}

export function isCloudModel(model?: string | null): boolean {
  return !!model?.startsWith("google-cloud:");
}

export function cloudProject(project = fromEnv(["JEV_LINT_GOOGLE_CLOUD_PROJECT"])): string {
  if (!project || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)) {
    throw new Error("Set JEV_LINT_GOOGLE_CLOUD_PROJECT to a Google Cloud project ID");
  }
  return project;
}

export function cloudEndpoint(project: string): string {
  return `https://aiplatform.googleapis.com/v1beta1/projects/${project}/locations/global/decisions`;
}

export function cloudModelIdentity(project: string): string {
  return `google-cloud:${CLOUD_MODEL}@${project}`;
}

function gcloudPath(): string {
  return (process.env.PATH ?? "").split(delimiter)
    .filter(dir => isAbsolute(dir) && !normalize(dir).split(sep).includes("node_modules")).join(delimiter);
}

export function cloudCredentialsAvailable(): boolean {
  const token = process.env[CLOUD_ACCESS_TOKEN_ENV];
  if (token !== undefined) return validToken(token.trim());
  const config = fromEnv(["CLOUDSDK_CONFIG"]) ?? join(homedir(), ".config", "gcloud");
  const file = fromEnv(["GOOGLE_APPLICATION_CREDENTIALS"]) ?? join(config, "application_default_credentials.json");
  return existsSync(file) && gcloudPath().split(delimiter).some(dir => {
    if (!dir) return false;
    try { accessSync(join(dir, "gcloud"), constants.X_OK); return true; }
    catch { return false; }
  });
}

async function adcToken(timeout: number): Promise<string> {
  try {
    const path = gcloudPath();
    if (!path) throw new Error();
    const { stdout } = await promisify(execFile)("gcloud", ["auth", "application-default", "print-access-token", "--quiet"],
      { env: { ...process.env, PATH: path }, timeout, maxBuffer: 64 * 1024 });
    const token = stdout.trim();
    if (validToken(token)) return token;
  } catch (err) {
    if (err instanceof Error && "killed" in err && err.killed) {
      throw new JevError("Google Cloud credential lookup timed out", { kind: "transient" });
    }
  }
  throw new JevError(ADC_SETUP, { kind: "auth" });
}

export interface CloudAuthorization {
  headers: Record<string, string>;
  invalidate?: () => void;
}

function waitForToken(lookup: Promise<string>, signal?: AbortSignal): Promise<string> {
  if (!signal) return lookup;
  return new Promise<string>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    lookup.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export function cloudAuthorization(project: string, lookupTimeoutMs = 15_000) {
  const supplied = process.env[CLOUD_ACCESS_TOKEN_ENV]?.trim();
  let pending: Promise<string> | undefined;
  return async (signal?: AbortSignal): Promise<CloudAuthorization> => {
    signal?.throwIfAborted();
    if (supplied !== undefined) {
      if (!validToken(supplied)) throw new JevError(TOKEN_SETUP, { kind: "auth" });
      return { headers: { authorization: `Bearer ${supplied}` } };
    }
    const current = pending ??= adcToken(lookupTimeoutMs).catch(err => {
      pending = undefined;
      throw err;
    });
    const token = await waitForToken(current, signal);
    signal?.throwIfAborted();
    return {
      headers: { authorization: `Bearer ${token}`, "x-goog-user-project": project },
      invalidate() { if (pending === current) pending = undefined; },
    };
  };
}
