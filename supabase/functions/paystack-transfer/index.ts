import { createClient } from "npm:@supabase/supabase-js@2";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { paystack, PaystackError, newReference } from "../_shared/paystack.ts";

const MIN_AMOUNT = 1000;

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status, headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "Unauthorized" }, 401);

    const userClient = createClient(
      Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } },
    );
    const { data: { user }, error: userErr } = await userClient.auth.getUser();
    if (userErr || !user) return json({ error: "Unauthorized" }, 401);

    const body = await req.json().catch(() => ({}));
    const amount = Math.floor(Number(body?.amount ?? 0));
    const bankCode = String(body?.bank_code ?? "").trim();
    const bankName = String(body?.bank_name ?? "").trim();
    const accountNumber = String(body?.account_number ?? "").trim();
    const reason = String(body?.reason ?? "Yomiconnect wallet withdrawal").slice(0, 100);

    if (!Number.isFinite(amount) || amount < MIN_AMOUNT) return json({ error: `Minimum withdrawal is ₦${MIN_AMOUNT.toLocaleString()}` }, 400);
    if (!bankCode) return json({ error: "Select a bank" }, 400);
    if (!/^\d{10}$/.test(accountNumber)) return json({ error: "Enter a valid 10-digit account number" }, 400);

    // Fraud / freeze checks
    const { data: fraud } = await admin.rpc("check_fraud", { p_user_id: user.id });
    if (fraud && (fraud as { blocked?: boolean }).blocked) {
      return json({ error: (fraud as { reason?: string }).reason || "Withdrawals are blocked on this account" }, 403);
    }
    const { data: allowed } = await admin.rpc("check_rate_limit", {
      p_user_id: user.id, p_action: "withdraw", p_max_count: 5, p_window_seconds: 300,
    });
    if (allowed === false) return json({ error: "Too many withdrawal attempts. Please wait a few minutes." }, 429);

    // Re-resolve the account server-side (never trust the client name)
    const resolved = await paystack<{ account_name: string }>(
      `/bank/resolve?account_number=${accountNumber}&bank_code=${encodeURIComponent(bankCode)}`,
    );
    if (!resolved.ok || !resolved.data?.account_name) {
      return json({ error: resolved.message || "Could not verify that bank account" }, 400);
    }
    const accountName = resolved.data.account_name;

    const reference = newReference("YOMI-WD", user.id);

    // Debit first — funds are held while the transfer runs, refunded on failure
    const { data: debit, error: debitErr } = await admin.rpc("debit_wallet_for_transfer", {
      p_user_id: user.id, p_amount: amount, p_reference: reference,
    });
    if (debitErr) {
      console.error("debit_wallet_for_transfer error", debitErr);
      return json({ error: "Could not process withdrawal. Please try again." }, 500);
    }
    const debitResult = debit as { status: string; message?: string };
    if (debitResult.status === "error") return json({ error: debitResult.message || "Withdrawal failed" }, 400);

    await admin.from("transfers").insert({
      user_id: user.id, reference, amount, bank_code: bankCode,
      bank_name: bankName || null, account_number: accountNumber, account_name: accountName,
      status: "pending", reason,
    });

    const fail = async (message: string) => {
      await admin.rpc("reverse_transfer", { p_reference: reference, p_reason: message });
      return json({ error: message }, 400);
    };

    // 1. Transfer recipient
    const recipient = await paystack<{ recipient_code: string }>("/transferrecipient", {
      method: "POST",
      body: { type: "nuban", name: accountName, account_number: accountNumber, bank_code: bankCode, currency: "NGN" },
    });
    if (!recipient.ok || !recipient.data?.recipient_code) {
      return await fail(recipient.message || "Could not create transfer recipient");
    }

    // 2. Initiate transfer
    const transfer = await paystack<{ transfer_code: string; status: string }>("/transfer", {
      method: "POST",
      body: {
        source: "balance", amount: amount * 100, reason,
        recipient: recipient.data.recipient_code, reference,
      },
    });
    if (!transfer.ok || !transfer.data?.transfer_code) {
      const msg = /insufficient/i.test(transfer.message)
        ? "Withdrawals are temporarily unavailable. Please try again shortly."
        : transfer.message || "Transfer could not be initiated";
      console.error("paystack transfer failed", transfer.status, transfer.message);
      return await fail(msg);
    }

    await admin.from("transfers").update({
      recipient_code: recipient.data.recipient_code,
      transfer_code: transfer.data.transfer_code,
      status: transfer.data.status === "success" ? "success" : "processing",
      provider_response: transfer.data as unknown as Record<string, unknown>,
    }).eq("reference", reference);

    return json({
      status: "success",
      data: { reference, amount, account_name: accountName, transfer_status: transfer.data.status },
    });
  } catch (e) {
    console.error("paystack-transfer error", e);
    return json({ error: (e as Error).message }, e instanceof PaystackError ? e.status : 500);
  }
});
