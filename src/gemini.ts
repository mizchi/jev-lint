import { Jev, JevError, fromEnv, type JevOptions } from "./jev.ts";
import type { Criterion, Question, SystemOneResponse } from "./types.ts";

export const GEMINI_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/decisions";
export const GEMINI_MODELS = ["gemini-decision-1", "gemini-decision-2"] as const;
export type GeminiModel = typeof GEMINI_MODELS[number];
export const DEFAULT_GEMINI_MODEL = GEMINI_MODELS[0];
export const isGeminiModel = (id: string): id is GeminiModel => GEMINI_MODELS.some(model => model === id);
export const GEMINI_USD_PER_MTOK = 0.10;
export const GEMINI_KEY_SETUP = "Create a Gemini API key at https://aistudio.google.com/apikey, then set GEMINI_API_KEY";
export interface GeminiOptions extends Omit<JevOptions, "model" | "baseUrl"> { model?: GeminiModel }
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

export class Gemini extends Jev {
  readonly nativeModel: GeminiModel;
  constructor({ model = DEFAULT_GEMINI_MODEL, apiKey, fetch: transport = globalThis.fetch, ...options }: GeminiOptions = {}) {
    if (!isGeminiModel(model)) throw new JevError("unknown Google decisions model");
    const key = apiKey ?? fromEnv(["GEMINI_API_KEY"]) ?? "";
    super({ ...options, model, apiKey: key, baseUrl: GEMINI_ENDPOINT,
      fetch: async (_url, init) => {
        const original = JSON.parse(String(init?.body));
        const ids = Object.keys(original.questions);
        const response = await transport(GEMINI_ENDPOINT, { ...init,
          headers: { "content-type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify(requestBody(model, original.state, original.questions)),
        });
        if (!response.ok) return response;
        let value: unknown;
        try { value = await response.json(); } catch { throw new JevError("Gemini returned invalid JSON"); }
        if (!record(value) || !record(value.answers) || !record(value.usage)
          || ![value.usage.total_input_tokens, value.usage.total_output_tokens].every(n => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)
          || value.usage.total_output_tokens !== 0) throw new JevError("Gemini returned invalid answers or token usage");
        const answers = value.answers;
        return Response.json({
          // Decisions does not echo the model. Retain the requested ID for replay.
          model,
          answers: Object.fromEntries(ids.flatMap((id, i) => Object.hasOwn(answers, `q${i}`) ? [[id, answers[`q${i}`]]] : [])),
          usage: { input_tokens: value.usage.total_input_tokens, output_tokens: 0 },
        });
      },
    });
    this.nativeModel = model;
  }
  override get usd(): number { return this.estimateUsd(this.inputTokens); }
  override get endpointIdentity(): string { return GEMINI_ENDPOINT; }
  protected override estimateUsd(tokens: number): number { return tokens / 1_000_000 * GEMINI_USD_PER_MTOK; }
  override async ask(state: unknown, questions: Record<string, Question>): Promise<SystemOneResponse> {
    if (!Object.keys(questions).length) return { answers: {}, usage: { input_tokens: 0, output_tokens: 0 } };
    if (!this.apiKey) throw new JevError(GEMINI_KEY_SETUP, { kind: "auth" });
    if (Object.keys(questions).length > 1000 || Buffer.byteLength(JSON.stringify(requestBody(this.nativeModel, state, questions)), "utf8") > 262144 - 1024) {
      throw new JevError("max_tokens_exceeded: conservative Gemini context guard", { kind: "too_big" });
    }
    return super.ask(state, questions);
  }
}
