import { AsyncLocalStorage } from "node:async_hooks";
import { describeUrl } from "../trace";

export type BackendTraceStage = "backend" | "sandbox" | "response";
export type BackendTraceLevel = "info" | "ok" | "warn" | "error";

export interface BackendTraceStep {
  at: string;
  stage: BackendTraceStage;
  level: BackendTraceLevel;
  label: string;
  detail: string;
  durationMs?: number;
}

export interface CaptureBackendOptions {
  /** Escenario a inyectar por cabecera `x-simulator-scenario` hacia rutas `/v1/sim/*`. */
  simulatorScenario?: string;
}

interface CaptureStore {
  steps: BackendTraceStep[];
  simulatorScenario?: string;
}

const storage = new AsyncLocalStorage<CaptureStore>();
let activeCaptures = 0;
let baseFetch: typeof globalThis.fetch | undefined;
let wrappedFetch: typeof globalThis.fetch | undefined;

export function traceStep(
  stage: BackendTraceStage,
  level: BackendTraceLevel,
  label: string,
  detail: string,
  durationMs?: number,
): BackendTraceStep {
  return {
    at: new Date().toISOString(),
    stage,
    level,
    label,
    detail,
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

/** Lee solo el campo de estado nativo de una respuesta JSON sin consumir el cuerpo original. */
async function nativeStatusOf(response: Response): Promise<string | undefined> {
  if (!response.headers.get("content-type")?.includes("json")) return undefined;
  try {
    const body = (await response.clone().json()) as Record<string, unknown>;
    const data = body.data as Record<string, unknown> | undefined;
    const status = data?.status ?? body.status;
    return typeof status === "string" ? status : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Ejecuta una operación del SDK capturando por petición las llamadas HTTP salientes hacia
 * la pasarela o el simulador, sin tocar el módulo de pagos ni exponer llaves o cuerpos.
 */
export async function captureBackendCalls<T>(
  operation: () => Promise<T>,
  options?: CaptureBackendOptions,
): Promise<{ result?: T; error?: unknown; steps: BackendTraceStep[] }> {
  const steps: BackendTraceStep[] = [];
  if (activeCaptures === 0) {
    const currentFetch = globalThis.fetch;
    baseFetch = currentFetch;
    wrappedFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const store = storage.getStore();
      if (!store) return currentFetch(input, init);
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      const target = describeUrl(url);
      let nextInput: string | URL | Request = input;
      let nextInit: RequestInit | undefined = init;
      if (store.simulatorScenario && /\/v1\/sim\//i.test(url)) {
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        headers.set("x-simulator-scenario", store.simulatorScenario);
        if (input instanceof Request) {
          nextInput = new Request(input, { ...init, headers });
          nextInit = undefined;
        } else {
          nextInit = { ...init, headers };
        }
      }
      const started = Date.now();
      try {
        const response = await currentFetch(nextInput, nextInit);
        const durationMs = Date.now() - started;
        const nativeStatus = await nativeStatusOf(response);
        store.steps.push(
          traceStep(
            "sandbox",
            response.ok ? "ok" : "warn",
            `${method} ${target}`,
            `HTTP ${response.status}${nativeStatus ? ` · nativo ${nativeStatus}` : ""}`,
            durationMs,
          ),
        );
        return response;
      } catch (error) {
        const durationMs = Date.now() - started;
        store.steps.push(
          traceStep(
            "sandbox",
            "error",
            `${method} ${target}`,
            `Error de red: ${error instanceof Error ? error.message : String(error)}`,
            durationMs,
          ),
        );
        throw error;
      }
    };
    globalThis.fetch = wrappedFetch;
  }
  activeCaptures += 1;
  try {
    const result = await storage.run({ steps, simulatorScenario: options?.simulatorScenario }, operation);
    return { result, steps };
  } catch (error) {
    return { error, steps };
  } finally {
    activeCaptures -= 1;
    if (activeCaptures === 0) {
      if (globalThis.fetch === wrappedFetch && baseFetch) {
        globalThis.fetch = baseFetch;
      }
      baseFetch = undefined;
      wrappedFetch = undefined;
    }
  }
}
