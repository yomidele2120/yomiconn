// ─────────────────────────────────────────────────────────────────────────────
// CheapDataHub — the single VTU provider for airtime, data, electricity & cable.
// Docs: https://www.cheapdatahub.ng/api/docs/   IDs: https://www.cheapdatahub.ng/api/plan-ids/
// Every purchase path (app + reseller API) goes through processPurchase() below.
// ─────────────────────────────────────────────────────────────────────────────

export const CDH_BASE_URL = "https://www.cheapdatahub.ng/api/v1/resellers";
export const PROVIDER = "cheapdatahub";

export type ServiceType = "airtime" | "data" | "electricity" | "cable";

export type ProviderResult = {
  ok: boolean;
  pending?: boolean;
  providerRef?: string | null;
  token?: string | null;
  units?: string | null;
  data: any;
  message?: string;
  httpStatus?: number;
};

/** Reads the API key (also accepts the old misspelt secret name so nothing breaks). */
export function getCdhApiKey(): string | undefined {
  return Deno.env.get("CHEAPDATAHUB_API_KEY") || Deno.env.get("CHEAPDATAHUH_API_KEY") || undefined;
}

// Our app's network IDs: 1=MTN, 2=Airtel, 3=Glo, 4=9mobile
// CheapDataHub provider_id: 1=MTN, 2=Glo, 3=Airtel, 4=9mobile
const NETWORK_TO_CDH: Record<string, number> = { "1": 1, "2": 3, "3": 2, "4": 4 };

// App disco slugs → CheapDataHub disco_id
export const DISCO_TO_CDH: Record<string, number> = {
  "abuja-electric": 1,
  "eko-electric": 2,
  "ibadan-electric": 3,
  "ikeja-electric": 4,
  "kaduna-electric": 5,
  "port-harcourt-electric": 6,
  "jos-electric": 7,
  "enugu-electric": 8,
  "yola-electric": 9,
  "benin-electric": 10,
};

export function cdhNetworkId(appNetworkId: unknown): number | null {
  return NETWORK_TO_CDH[String(appNetworkId ?? "").trim()] ?? null;
}

export function cdhDiscoId(disco: unknown): number | null {
  const s = String(disco ?? "").trim().toLowerCase();
  if (DISCO_TO_CDH[s]) return DISCO_TO_CDH[s];
  const n = Number(s);
  return Number.isInteger(n) && n >= 1 && n <= 10 ? n : null;
}

/** "+2348012345678" / "2348012345678" / "8012345678" → "08012345678" */
export function localPhone(raw: unknown): string {
  let d = String(raw ?? "").replace(/\D/g, "");
  if (d.startsWith("234")) d = d.slice(3);
  if (d.length === 10) d = "0" + d;
  return d;
}

export function sellingPrice(cost: number, flat: number, percent: number): number {
  return Math.round((Number(cost) + Number(flat) + (Number(cost) * Number(percent)) / 100) * 100) / 100;
}

// ── Response evaluation ──────────────────────────────────────────────────────
function messageOf(data: any, fallback: string): string {
  return String(data?.message ?? data?.detail ?? data?.error ?? data?.data?.message ?? fallback);
}

export function evaluateResponse(res: Response, data: any): ProviderResult {
  const raw = data?.status ?? data?.data?.status;
  const s = String(raw ?? "").toLowerCase();
  const message = messageOf(data, `HTTP ${res.status}`);
  const m = message.toLowerCase();

  let ok = res.ok && (raw === true || ["true", "success", "successful", "completed", "delivered"].includes(s));
  let pending = res.ok && ["pending", "processing", "initiated", "queued"].includes(s);

  const failWords = /(fail|error|invalid|insufficient|declined|rejected|not found|could not)/;
  if (!ok && !pending && res.ok && /(success|successful|delivered|completed)/.test(m) && !failWords.test(m)) ok = true;
  if (!ok && !pending && res.ok && /(pending|processing|queued)/.test(m) && !failWords.test(m)) pending = true;

  const providerRef =
    data?.reference ?? data?.transaction_id ?? data?.data?.reference ?? data?.data?.transaction_id ?? data?.id ?? null;
  const token = data?.data?.token ?? data?.token ?? data?.data?.electricity_token ?? null;
  const units = data?.data?.units ?? data?.units ?? null;

  return {
    ok, pending,
    providerRef: providerRef != null ? String(providerRef) : null,
    token: token != null ? String(token) : null,
    units: units != null ? String(units) : null,
    data, message, httpStatus: res.status,
  };
}

export async function cdhRequest(method: "GET" | "POST", path: string, body?: Record<string, unknown>) {
  const apiKey = getCdhApiKey();
  if (!apiKey) throw new Error("CHEAPDATAHUB_API_KEY is not configured");
  const res = await fetch(`${CDH_BASE_URL}${path}`, {
    method,
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: any;
  try { data = JSON.parse(text); } catch { data = { message: "Non-JSON response from CheapDataHub", detail: text.slice(0, 300) }; }
  return { res, data };
}

// ── Purchase ────────────────────────────────────────────────────────────────
export interface PurchaseInput {
  userId: string;
  serviceType: ServiceType;
  /** Raw fields from the app / reseller request */
  params: Record<string, any>;
  /** Amount the client sent. Only trusted for airtime & electricity (user-chosen amounts). */
  clientAmount: number;
  reference: string;
  /** Tag stored in metadata, e.g. "app" or "reseller_api:<partner>" */
  channel: string;
}

export interface PurchaseOutcome {
  status: number;
  body: Record<string, any>;
}

const LIMITS = {
  airtime: { min: 50, max: 50000 },
  electricity: { min: 500, max: 500000 },
};

/** Works out the real price + the exact CheapDataHub request. Throws a user-friendly Error on bad input. */
async function prepare(admin: any, input: PurchaseInput) {
  const { serviceType, params } = input;

  switch (serviceType) {
    case "airtime": {
      const providerId = cdhNetworkId(params.provider_id ?? params.network_id);
      if (!providerId) throw new Error("Select a valid network");
      const phone = localPhone(params.phone_number);
      if (phone.length !== 11) throw new Error("Enter a valid 11-digit phone number");
      const amount = Math.round(Number(input.clientAmount));
      if (!(amount >= LIMITS.airtime.min && amount <= LIMITS.airtime.max))
        throw new Error(`Airtime amount must be between ₦${LIMITS.airtime.min} and ₦${LIMITS.airtime.max}`);
      return {
        amount, phone,
        endpoint: "/airtime/purchase/",
        body: { provider_id: providerId, phone_number: phone, amount },
      };
    }

    case "data": {
      const planId = String(params.provider_plan_id ?? params.bundle_id ?? params.plan_id ?? "").trim();
      if (!planId) throw new Error("Select a data plan");
      const phone = localPhone(params.phone_number);
      if (phone.length !== 11) throw new Error("Enter a valid 11-digit phone number");
      const { data: plan } = await admin
        .from("provider_plans")
        .select("provider_cost, profit_amount, profit_percent, name, network_id")
        .eq("service_type", "data").eq("provider_source", PROVIDER)
        .eq("provider_plan_id", planId).eq("is_active", true)
        .maybeSingle();
      if (!plan) throw new Error("This data plan is not available. Please pick another one.");
      return {
        amount: sellingPrice(plan.provider_cost, plan.profit_amount, plan.profit_percent),
        phone, planName: plan.name,
        endpoint: "/data/purchase/",
        body: { bundle_id: Number(planId), phone_number: phone },
      };
    }

    case "electricity": {
      const discoId = cdhDiscoId(params.disco ?? params.disco_id);
      if (!discoId) throw new Error("Select a supported electricity company");
      const meter = String(params.meter_no ?? params.meter_number ?? "").replace(/\s/g, "");
      if (!meter) throw new Error("Enter your meter number");
      const meterType = String(params.meter_type || "prepaid").toLowerCase() === "postpaid" ? "postpaid" : "prepaid";
      let phone = localPhone(params.phone_number ?? params.phone);
      if (phone.length !== 11) phone = await profilePhone(admin, input.userId);
      if (phone.length !== 11) throw new Error("Enter a valid phone number for the token SMS");
      const amount = Math.round(Number(input.clientAmount));
      if (!(amount >= LIMITS.electricity.min && amount <= LIMITS.electricity.max))
        throw new Error(`Electricity amount must be between ₦${LIMITS.electricity.min} and ₦${LIMITS.electricity.max}`);
      return {
        amount, phone,
        endpoint: "/electricity/purchase/",
        body: { disco_id: discoId, meter_number: meter, amount, meter_type: meterType, phone },
      };
    }

    case "cable": {
      const planId = String(params.provider_plan_id ?? params.plan_id ?? "").trim();
      if (!planId) throw new Error("Select a cable plan");
      const card = String(params.smartcard_no ?? params.cardnumber ?? params.smart_card_number ?? "").replace(/\s/g, "");
      if (!card) throw new Error("Enter your smartcard / IUC number");
      let phone = localPhone(params.phone_number ?? params.phone);
      if (phone.length !== 11) phone = await profilePhone(admin, input.userId);
      if (phone.length !== 11) throw new Error("Add your phone number in Profile before buying cable");
      const { data: plan } = await admin
        .from("provider_plans")
        .select("provider_cost, profit_amount, profit_percent, name")
        .eq("service_type", "cable").eq("provider_source", PROVIDER)
        .eq("provider_plan_id", planId).eq("is_active", true)
        .maybeSingle();
      if (!plan) throw new Error("This cable plan is not available. Please pick another one.");
      return {
        amount: sellingPrice(plan.provider_cost, plan.profit_amount, plan.profit_percent),
        phone, planName: plan.name,
        endpoint: "/cable/purchase/",
        body: { plan_id: Number(planId), cardnumber: card, phone },
      };
    }

    default:
      throw new Error("Invalid service type");
  }
}

async function profilePhone(admin: any, userId: string): Promise<string> {
  const { data } = await admin.from("profiles").select("phone").eq("user_id", userId).maybeSingle();
  return localPhone(data?.phone);
}

/**
 * Full purchase flow: validate → price from DB → record → call CheapDataHub →
 * settle (debit only on success) / fail (no debit) / leave pending for webhook.
 */
export async function processPurchase(admin: any, input: PurchaseInput): Promise<PurchaseOutcome> {
  let prep: Awaited<ReturnType<typeof prepare>>;
  try {
    prep = await prepare(admin, input);
  } catch (e) {
    return { status: 400, body: { error: e instanceof Error ? e.message : "Invalid request" } };
  }

  if (!getCdhApiKey()) {
    console.error("[CDH] CHEAPDATAHUB_API_KEY missing");
    return { status: 503, body: { error: "Service temporarily unavailable. Please try again later." } };
  }

  // Balance check (the real debit happens atomically at settlement)
  const { data: wallet } = await admin.from("wallets").select("balance").eq("user_id", input.userId).single();
  if (!wallet || Number(wallet.balance) < prep.amount) {
    return { status: 402, body: { error: "Insufficient wallet balance", required: prep.amount, balance: Number(wallet?.balance ?? 0) } };
  }

  const { reference } = input;
  const { error: insertErr } = await admin.from("service_transactions").insert({
    user_id: input.userId,
    service_type: input.serviceType,
    amount: prep.amount,
    reference,
    provider: PROVIDER,
    phone_number: prep.phone || "",
    status: "initiated",
    metadata: { ...input.params, channel: input.channel, plan_name: (prep as any).planName ?? null, cdh_request: prep.body },
  });
  if (insertErr) {
    if (String(insertErr.message).toLowerCase().includes("duplicate"))
      return { status: 409, body: { error: "This transaction was already submitted", reference } };
    console.error("[CDH] insert error", insertErr.message);
    return { status: 500, body: { error: "Could not start the transaction. Please try again." } };
  }

  let result: ProviderResult;
  try {
    console.log(`[CDH] POST ${prep.endpoint}`, JSON.stringify(prep.body));
    const { res, data } = await cdhRequest("POST", prep.endpoint, prep.body);
    result = evaluateResponse(res, data);
    console.log(`[CDH] http=${res.status} ok=${result.ok} pending=${!!result.pending} msg="${(result.message || "").slice(0, 120)}"`);
  } catch (e) {
    // Network failure: we don't know if CheapDataHub processed it → keep pending, webhook/reconciliation settles.
    const msg = e instanceof Error ? e.message : "Provider unreachable";
    console.error("[CDH] request error", msg);
    await admin.from("service_transactions").update({ status: "pending", api_response: { error: msg } }).eq("reference", reference);
    return { status: 202, body: { success: true, pending: true, reference, message: "Your request is processing. We'll update it shortly." } };
  }

  if (!result.ok && !result.pending) {
    await admin.rpc("settle_service_transaction_failure", {
      p_reference: reference,
      p_reason: result.message || "Provider rejected the request",
      p_api_response: result.data,
    });
    return { status: 502, body: { error: friendlyProviderError(result.message), reference } };
  }

  if (result.pending && !result.ok) {
    await admin.from("service_transactions").update({
      status: "pending", api_response: result.data, provider_reference: result.providerRef,
    }).eq("reference", reference);
    return { status: 200, body: { success: true, pending: true, reference, amount: prep.amount, message: "Processing — you'll be notified when it completes." } };
  }

  const { data: settle, error: settleErr } = await admin.rpc("settle_service_transaction_success", {
    p_reference: reference, p_provider_reference: result.providerRef, p_api_response: result.data,
  });
  if (settleErr) {
    console.error("[CDH] settle error", settleErr.message);
    return { status: 500, body: { error: "Purchase completed but wallet update failed. Contact support.", reference } };
  }
  if (settle?.status === "no_debit") {
    return { status: 500, body: { error: "Purchase delivered but wallet had insufficient balance. Contact support.", reference } };
  }

  return {
    status: 200,
    body: {
      success: true, reference, amount: prep.amount,
      token: result.token, units: result.units,
      message: result.message, data: result.data,
    },
  };
}

function friendlyProviderError(msg?: string): string {
  const m = String(msg || "").toLowerCase();
  if (m.includes("insufficient") || m.includes("low balance") || m.includes("wallet"))
    return "Service is temporarily unavailable. Please try again shortly."; // our CDH float is low — don't expose it
  if (m.includes("could not be validated") || m.includes("invalid meter") || m.includes("invalid smartcard"))
    return "The meter / smartcard number could not be verified. Please check it.";
  return msg && msg.length < 160 ? msg : "Purchase failed. You were not charged. Please try again.";
}
