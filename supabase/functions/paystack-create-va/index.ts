import { createClient } from "npm:@supabase/supabase-js@2";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { paystack, PaystackError } from "../_shared/paystack.ts";

const PREFERRED_BANKS = ["wema-bank", "titan-bank", "paystack-titan"];

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

interface Customer { customer_code: string; id: number | string }
interface DedicatedAccount {
  id: number | string;
  account_number: string;
  account_name: string;
  bank: { name: string; slug?: string };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "Unauthorized" }, 401);

    const userClient = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } },
    );
    const { data: { user }, error: userErr } = await userClient.auth.getUser();
    if (userErr || !user) return json({ error: "Unauthorized" }, 401);

    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    // Already provisioned?
    const { data: existing } = await admin
      .from("virtual_accounts").select("*").eq("user_id", user.id).maybeSingle();
    if (existing) return json({ status: "success", data: existing });

    const { data: profile } = await admin
      .from("profiles").select("full_name, phone, email").eq("user_id", user.id).maybeSingle();

    const fullName = String(profile?.full_name || user.email?.split("@")[0] || "Yomiconnect User").trim();
    const parts = fullName.split(/\s+/);
    const firstName = parts[0] || "Yomiconnect";
    const lastName = parts.slice(1).join(" ") || "User";
    const email = profile?.email || user.email;
    if (!email) return json({ error: "An email address is required to create a virtual account" }, 400);

    // 1. Create (or fetch) the Paystack customer
    let customer: Customer | null = null;
    const created = await paystack<Customer>("/customer", {
      method: "POST",
      body: { email, first_name: firstName, last_name: lastName, phone: profile?.phone || undefined },
    });
    if (created.ok && created.data) {
      customer = created.data;
    } else {
      const fetched = await paystack<Customer>(`/customer/${encodeURIComponent(email)}`);
      if (!fetched.ok || !fetched.data) {
        console.error("paystack customer failed", created.message, fetched.message);
        return json({ error: created.message || "Could not create customer profile" }, 400);
      }
      customer = fetched.data;
    }

    // 2. Assign a dedicated NUBAN, trying each supported bank
    let account: DedicatedAccount | null = null;
    let lastMessage = "";
    for (const bank of PREFERRED_BANKS) {
      const res = await paystack<DedicatedAccount>("/dedicated_account", {
        method: "POST",
        body: { customer: customer.customer_code, preferred_bank: bank },
      });
      if (res.ok && res.data?.account_number) { account = res.data; break; }
      lastMessage = res.message;
      console.warn("dedicated_account attempt failed", bank, res.status, res.message);
    }

    if (!account) {
      const isUnavailable = /not.*(available|enabled)|permission|activate/i.test(lastMessage);
      if (isUnavailable) {
        return json({
          status: "unavailable",
          available: false,
          message: "Dedicated accounts are not enabled on this Paystack business yet. Please request Dedicated NUBAN access from Paystack.",
        });
      }

      return json({ error: lastMessage || "Could not create a virtual account right now" }, 400);
    }

    const { data: saved, error: saveErr } = await admin.from("virtual_accounts").upsert({
      user_id: user.id,
      customer_code: customer.customer_code,
      customer_id: String(customer.id),
      dedicated_account_id: String(account.id),
      account_number: account.account_number,
      account_name: account.account_name,
      bank_name: account.bank?.name || "Paystack Partner Bank",
      assigned_bank: account.bank?.slug || null,
      status: "active",
      provider: "paystack",
      metadata: account as unknown as Record<string, unknown>,
    }, { onConflict: "user_id" }).select().single();

    if (saveErr) {
      console.error("save virtual account failed", saveErr);
      return json({ error: "Account created but could not be saved. Please refresh." }, 500);
    }

    return json({ status: "success", data: saved });
  } catch (e) {
    const status = e instanceof PaystackError ? e.status : 500;
    console.error("paystack-create-va error", e);
    return json({ error: (e as Error).message }, status);
  }
});
