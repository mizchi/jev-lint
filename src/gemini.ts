import { Jev, JevError, fromEnv, type JevOptions } from "./jev.ts";
import { CLOUD_MODEL, cloudAuthorization, cloudEndpoint, cloudModelIdentity, cloudProject, type CloudAuthorization } from "./google-cloud.ts";
import type { Criterion, Question, SystemOneResponse } from "./types.ts";

export const GEMINI_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/decisions";
export const GEMINI_MODELS = ["gemini-decision-1", "gemini-decision-2"] as const;
export type GeminiModel = typeof GEMINI_MODELS[number];
export const DEFAULT_GEMINI_MODEL = GEMINI_MODELS[0];
export const isGeminiModel = (id: string): id is GeminiModel => GEMINI_MODELS.some(model => model === id);
export const GEMINI_USD_PER_MTOK = 0.10;
export const GEMINI_KEY_SETUP = "Create a Gemini API key at https://aistudio.google.com/apikey, then set GEMINI_API_KEY";
export interface GeminiOptions extends Omit<JevOptions, "model" | "baseUrl"> { model?: GeminiModel; cloudProject?: string }
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const criterionText = (criterion: Criterion): string => typeof criterion === "string" ? criterion : JSON.stringify(criterion);

function requestBody(model: GeminiModel, state: unknown, questions: Record<string, Question>) {
  return {
    model,
    input: typeof state === "string" ? state : JSON.stringify(state),
    questions: Object.fromEntries(Object.values(questions).map((question, i) => [`q${i}`, {
      type: question.type,
      instructions: JSON.stringify(question.instructions),
      criteria: question.type === "noul"
        ? { true_description: criterionText(question.criteria.true), false_description: criterionText(question.criteria.false) }
        : question.criteria,
    }])),
  };
}

class RejectedAdcToken extends JevError {}

export class Gemini extends Jev {
  readonly nativeModel: GeminiModel;
  private readonly endpoint: string;
  private readonly cloudProject?: string;
  constructor({ model = DEFAULT_GEMINI_MODEL, cloudProject: project, apiKey, fetch: transport = globalThis.fetch, ...options }: GeminiOptions = {}) {
    if (!isGeminiModel(model)) throw new JevError("unknown Google decisions model");
    if (project !== undefined) {
      cloudProject(project);
      if (model !== CLOUD_MODEL) throw new JevError("unknown Google Cloud decisions model");
      if (apiKey != null) throw new JevError("Google Cloud requires OAuth credentials instead of an API key");
    }
    const key = project ? "" : apiKey ?? fromEnv(["GEMINI_API_KEY"]) ?? "";
    const endpoint = project ? cloudEndpoint(project) : GEMINI_ENDPOINT;
    const identity = project ? cloudModelIdentity(project) : model;
    const authorize = project ? cloudAuthorization(project) : null;
    const send = (auth?: CloudAuthorization): typeof fetch => async (_url, init) => {
      const original = JSON.parse(String(init?.body));
      const ids = Object.keys(original.questions);
      const response = await transport(endpoint, { ...init, ...(authorize && { redirect: "error" }),
        headers: { "content-type": "application/json", ...(auth?.headers ?? { "x-goog-api-key": key }) },
        body: JSON.stringify(requestBody(model, original.state, original.questions)),
      });
      if (auth && response.status === 403 && response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "application/json") {
        void response.body?.cancel().catch(() => {});
        throw new JevError("Google Cloud HTTP 403: check Google Cloud credentials and project permissions", { kind: "auth", status: 403 });
      }
      if (response.status === 401 && auth) {
        void response.body?.cancel().catch(() => {});
        const Refusal = auth.invalidate ? RejectedAdcToken : JevError;
        auth.invalidate?.();
        throw new Refusal("Google Cloud HTTP 401: check credentials", { kind: "auth", status: 401 });
      }
      if (!response.ok) return response;
      let value: unknown;
      try { value = await response.json(); } catch { throw new JevError("Gemini returned invalid JSON"); }
      if (!record(value) || !record(value.answers) || !record(value.usage)
        || ![value.usage.total_input_tokens, value.usage.total_output_tokens].every(n => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)
        || value.usage.total_output_tokens !== 0) throw new JevError("Gemini returned invalid answers or token usage");
      const answers = value.answers;
      return Response.json({
        // Decisions does not echo the model. Retain the requested ID for replay.
        model: identity,
        answers: Object.fromEntries(ids.flatMap((id, i) => Object.hasOwn(answers, `q${i}`) ? [[id, answers[`q${i}`]]] : [])),
        usage: { input_tokens: value.usage.total_input_tokens, output_tokens: 0 },
      });
    };
    super({ ...options, model: identity, apiKey: key, baseUrl: endpoint, fetch: send() });
    if (authorize) this.beforeRequest = async signal =>
      send(await authorize(AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)])));
    this.nativeModel = model;
    this.endpoint = endpoint;
    this.cloudProject = project;
  }
  override get endpointIdentity(): string { return this.endpoint; }
  override get usd(): number { return this.estimateUsd(this.inputTokens); }
  protected override httpErrorDetail(status: number, body: string, kind = Jev.classify(status, body)): string {
    if (this.cloudProject && (status === 401 || status === 403)) {
      return kind === "auth" ? "check Google Cloud credentials and project permissions" : "Google Cloud request blocked";
    }
    return super.httpErrorDetail(status, body);
  }
  protected override checkCredentials(): void {
    if (!this.cloudProject && !this.apiKey) throw new JevError(GEMINI_KEY_SETUP, { kind: "auth" });
  }
  protected override estimateUsd(tokens: number): number { return tokens / 1_000_000 * GEMINI_USD_PER_MTOK; }
  override async ask(state: unknown, questions: Record<string, Question>, untilRefused?: AbortSignal): Promise<SystemOneResponse> {
    if (!Object.keys(questions).length) return { answers: {}, usage: { input_tokens: 0, output_tokens: 0 } };
    this.checkCredentials();
    if (Object.keys(questions).length > 1000 || Buffer.byteLength(JSON.stringify(requestBody(this.nativeModel, state, questions)), "utf8") > 262144 - 1024) {
      throw new JevError("max_tokens_exceeded: conservative Gemini context guard", { kind: "too_big" });
    }
    try {
      return await super.ask(state, questions, untilRefused);
    } catch (err) {
      if (!(err instanceof RejectedAdcToken)) throw err;
      untilRefused?.throwIfAborted();
      this.retried++;
      return super.ask(state, questions, untilRefused);
    }
  }
}
