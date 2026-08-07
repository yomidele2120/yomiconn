import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { paystack, PaystackError } from "../_shared/paystack.ts";

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status, headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const body = await req.json().catch(() => ({}));
    const accountNumber = String(body?.account_number ?? "").trim();
    const bankCode = String(body?.bank_code ?? "").trim();

    if (!/^\d{10}$/.test(accountNumber)) return json({ error: "Enter a valid 10-digit account number" }, 400);
    if (!bankCode) return json({ error: "Select a bank" }, 400);

    const res = await paystack<{ account_name: string; account_number: string }>(
      `/bank/resolve?account_number=${accountNumber}&bank_code=${encodeURIComponent(bankCode)}`,
    );
    if (!res.ok || !res.data) return json({ error: res.message || "Could not resolve account" }, 400);

    return json({ status: "success", data: res.data });
  } catch (e) {
    return json({ error: (e as Error).message }, e instanceof PaystackError ? e.status : 500);
  }
});
