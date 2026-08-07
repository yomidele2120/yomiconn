// Shared Paystack API client for Yomiconnect edge functions.
// Secret key never leaves the server.

export const PAYSTACK_BASE_URL = Deno.env.get("PAYSTACK_BASE_URL") || "https://api.paystack.co";
const SECRET_KEY = Deno.env.get("PAYSTACK_SECRET_KEY") || "";

export interface PaystackResult<T = unknown> {
  ok: boolean;
  status: number;
  message: string;
  data: T | null;
}

export class PaystackError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
    this.name = "PaystackError";
  }
}

export async function paystack<T = unknown>(
  path: string,
  init: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<PaystackResult<T>> {
  if (!SECRET_KEY) throw new PaystackError("Payment provider is not configured", 500);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), init.timeoutMs ?? 20000);

  try {
    const res = await fetch(`${PAYSTACK_BASE_URL}${path}`, {
      method: init.method || "GET",
      headers: {
        Authorization: `Bearer ${SECRET_KEY}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: controller.signal,
    });

    const text = await res.text();
    let json: Record<string, unknown> = {};
    try { json = text ? JSON.parse(text) : {}; } catch { /* non-json */ }

    const message = String(json?.message ?? (res.ok ? "ok" : "Request failed"));
    return {
      ok: res.ok && json?.status !== false,
      status: res.status,
      message,
      data: (json?.data as T) ?? null,
    };
  } catch (e) {
    if ((e as Error).name === "AbortError") {
      throw new PaystackError("Payment provider timed out. Please try again.", 504);
    }
    throw new PaystackError((e as Error).message || "Network error contacting payment provider", 502);
  } finally {
    clearTimeout(timeout);
  }
}

/** Verify a Paystack webhook signature (HMAC SHA-512 of raw body with the secret key). */
export async function verifyPaystackSignature(rawBody: string, signature: string | null): Promise<boolean> {
  if (!signature || !SECRET_KEY) return false;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(Deno.env.get("PAYSTACK_WEBHOOK_SECRET") || SECRET_KEY),
    { name: "HMAC", hash: "SHA-512" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(rawBody));
  const expected = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

export function newReference(prefix: string, userId: string) {
  return `${prefix}-${userId.slice(0, 8)}-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}
