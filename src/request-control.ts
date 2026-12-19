import { setTimeout as delay } from "node:timers/promises";

export interface RequestBudget {
  maxRequests?: number;
  maxInputTokens?: number;
  maxUsd?: number;
  maxMs?: number;
}
export interface SendPermit { request: number; estimatedInputTokens: number; estimatedUsd: number }
export interface RequestControls {
  signal?: AbortSignal;
  budget?: RequestBudget;
  beforeSend?: (permit: Readonly<SendPermit>) => Promise<void>;
}

export function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

/** A client-wide budget. Reservations happen before awaiting consent, including retries. */
export class RequestControl {
  readonly signal: AbortSignal;
  private readonly pending = new Set<Readonly<SendPermit>>();
  private requests = 0;
  private permitId = 0;
  private tokens = 0;
  private usd = 0;
  private readonly deadline: number;
  private readonly options: RequestControls;

  constructor(options: RequestControls = {}) {
    this.options = options;
    this.deadline = options.budget?.maxMs === undefined ? Infinity : Date.now() + options.budget.maxMs;
    for (const [key, value] of Object.entries(options.budget ?? {})) {
      if (!Number.isFinite(value) || value < 0 || (key !== "maxUsd" && !Number.isSafeInteger(value))) throw new Error(`invalid request budget: ${key}`);
    }
    const signals = [options.signal, options.budget?.maxMs === undefined ? undefined : AbortSignal.timeout(options.budget.maxMs)].filter((s): s is AbortSignal => !!s);
    this.signal = signals.length ? AbortSignal.any(signals) : new AbortController().signal;
  }

  async authorize(tokens: number, usd: number, signal = this.signal): Promise<void> {
    const reservation = await this.reserve(tokens, usd, signal);
    reservation.commit();
  }

  async reserve(tokens: number, usd: number, signal = this.signal) {
    if (signal !== this.signal) signal = AbortSignal.any([signal, this.signal]);
    const check = () => {
      signal.throwIfAborted();
      if (Date.now() >= this.deadline) throw new Error("request time budget exhausted");
    };
    check();
    const budget = this.options.budget;
    if (budget) {
      let reservedTokens = this.tokens, reservedUsd = this.usd;
      for (const pending of this.pending) {
        reservedTokens += pending.estimatedInputTokens;
        reservedUsd += pending.estimatedUsd;
      }
      if (this.requests + this.pending.size + 1 > (budget.maxRequests ?? Infinity)
        || reservedTokens + tokens > (budget.maxInputTokens ?? Infinity)
        || reservedUsd + usd > (budget.maxUsd ?? Infinity)) throw new Error("request budget exhausted");
    }
    const permit = Object.freeze({ request: ++this.permitId, estimatedInputTokens: tokens, estimatedUsd: usd });
    this.pending.add(permit);
    const release = () => this.pending.delete(permit);
    const commit = () => {
      if (!release()) return;
      check();
      this.requests++;
      this.tokens += tokens;
      this.usd += usd;
    };
    const revalidate = async () => {
      check();
      if (this.options.beforeSend) await abortable(this.options.beforeSend(permit), signal);
      check();
    };
    try {
      await revalidate();
      return { commit, release, revalidate };
    } catch (error) {
      release();
      throw error;
    }
  }

  async wait(ms: number, signal = this.signal): Promise<void> {
    try { await delay(ms, undefined, { signal }); }
    catch (error) { signal.throwIfAborted(); throw error; }
  }

  settle(estimatedTokens: number, actualTokens: number, actualUsd: number, estimatedUsd: number): void {
    this.tokens += actualTokens - estimatedTokens;
    this.usd += actualUsd - estimatedUsd;
  }
}
