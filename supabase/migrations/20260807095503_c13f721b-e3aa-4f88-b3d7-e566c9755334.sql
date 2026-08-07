
CREATE TABLE public.virtual_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  customer_code text,
  customer_id text,
  dedicated_account_id text,
  account_number text NOT NULL,
  account_name text NOT NULL,
  bank_name text NOT NULL,
  assigned_bank text,
  status text NOT NULL DEFAULT 'active',
  provider text NOT NULL DEFAULT 'paystack',
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT ON public.virtual_accounts TO authenticated;
GRANT ALL ON public.virtual_accounts TO service_role;
ALTER TABLE public.virtual_accounts ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users view own virtual account" ON public.virtual_accounts FOR SELECT TO authenticated USING (auth.uid() = user_id);
CREATE POLICY "Admins view all virtual accounts" ON public.virtual_accounts FOR SELECT TO authenticated USING (public.has_role(auth.uid(), 'admin'));
CREATE INDEX idx_virtual_accounts_account_number ON public.virtual_accounts(account_number);
CREATE INDEX idx_virtual_accounts_customer_code ON public.virtual_accounts(customer_code);
CREATE TRIGGER update_virtual_accounts_updated_at BEFORE UPDATE ON public.virtual_accounts FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TABLE public.transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  reference text NOT NULL UNIQUE,
  transfer_code text,
  recipient_code text,
  amount numeric NOT NULL,
  bank_code text,
  bank_name text,
  account_number text,
  account_name text,
  status text NOT NULL DEFAULT 'pending',
  reason text,
  failure_reason text,
  provider_response jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT ON public.transfers TO authenticated;
GRANT ALL ON public.transfers TO service_role;
ALTER TABLE public.transfers ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users view own transfers" ON public.transfers FOR SELECT TO authenticated USING (auth.uid() = user_id);
CREATE POLICY "Admins view all transfers" ON public.transfers FOR SELECT TO authenticated USING (public.has_role(auth.uid(), 'admin'));
CREATE INDEX idx_transfers_user_id ON public.transfers(user_id);
CREATE INDEX idx_transfers_status ON public.transfers(status);
CREATE INDEX idx_transfers_transfer_code ON public.transfers(transfer_code);
CREATE TRIGGER update_transfers_updated_at BEFORE UPDATE ON public.transfers FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TABLE public.funding_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  amount numeric NOT NULL,
  reference text NOT NULL UNIQUE,
  transaction_id text,
  payment_channel text,
  bank text,
  status text NOT NULL DEFAULT 'success',
  paid_at timestamptz,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT ON public.funding_logs TO authenticated;
GRANT ALL ON public.funding_logs TO service_role;
ALTER TABLE public.funding_logs ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users view own funding logs" ON public.funding_logs FOR SELECT TO authenticated USING (auth.uid() = user_id);
CREATE POLICY "Admins view all funding logs" ON public.funding_logs FOR SELECT TO authenticated USING (public.has_role(auth.uid(), 'admin'));
CREATE INDEX idx_funding_logs_user_id ON public.funding_logs(user_id);
CREATE INDEX idx_funding_logs_status ON public.funding_logs(status);

CREATE TABLE public.paystack_webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event text NOT NULL,
  event_key text NOT NULL UNIQUE,
  reference text,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  processed boolean NOT NULL DEFAULT false,
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
GRANT ALL ON public.paystack_webhook_events TO service_role;
ALTER TABLE public.paystack_webhook_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Admins view paystack webhook events" ON public.paystack_webhook_events FOR SELECT TO authenticated USING (public.has_role(auth.uid(), 'admin'));
GRANT SELECT ON public.paystack_webhook_events TO authenticated;
CREATE INDEX idx_paystack_webhook_events_reference ON public.paystack_webhook_events(reference);

DROP TABLE IF EXISTS public.bridgenetic_events;
ALTER TABLE public.profiles
  DROP COLUMN IF EXISTS bn_va_id,
  DROP COLUMN IF EXISTS bn_account_number,
  DROP COLUMN IF EXISTS bn_account_name,
  DROP COLUMN IF EXISTS bn_bank_name,
  DROP COLUMN IF EXISTS bn_created_at;

-- Atomic debit for outgoing transfers (reuses wallet ledger, idempotent by reference)
CREATE OR REPLACE FUNCTION public.debit_wallet_for_transfer(p_user_id uuid, p_amount numeric, p_reference text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_balance numeric;
BEGIN
  IF EXISTS (SELECT 1 FROM wallet_transactions WHERE reference = p_reference AND type = 'debit') THEN
    RETURN jsonb_build_object('status','duplicate');
  END IF;

  SELECT balance INTO v_balance FROM wallets WHERE user_id = p_user_id FOR UPDATE;
  IF v_balance IS NULL THEN
    RETURN jsonb_build_object('status','error','message','Wallet not found');
  END IF;
  IF v_balance < p_amount THEN
    RETURN jsonb_build_object('status','error','message','Insufficient wallet balance');
  END IF;

  UPDATE wallets SET balance = balance - p_amount, updated_at = now() WHERE user_id = p_user_id;
  INSERT INTO wallet_transactions (user_id, type, amount, reference, description, status)
  VALUES (p_user_id, 'debit', p_amount, p_reference, 'Bank transfer withdrawal', 'successful');

  RETURN jsonb_build_object('status','success','new_balance', v_balance - p_amount);
END;
$$;

-- Reverse a failed/reversed transfer exactly once
CREATE OR REPLACE FUNCTION public.reverse_transfer(p_reference text, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_tr transfers%ROWTYPE;
BEGIN
  SELECT * INTO v_tr FROM transfers WHERE reference = p_reference FOR UPDATE;
  IF v_tr.id IS NULL THEN
    RETURN jsonb_build_object('status','not_found');
  END IF;

  IF EXISTS (
    SELECT 1 FROM wallet_transactions
    WHERE reference = p_reference AND type = 'credit' AND status = 'successful'
  ) THEN
    RETURN jsonb_build_object('status','duplicate');
  END IF;

  IF EXISTS (SELECT 1 FROM wallet_transactions WHERE reference = p_reference AND type = 'debit' AND status = 'successful') THEN
    UPDATE wallets SET balance = balance + v_tr.amount, updated_at = now() WHERE user_id = v_tr.user_id;
    INSERT INTO wallet_transactions (user_id, type, amount, reference, description, status)
    VALUES (v_tr.user_id, 'credit', v_tr.amount, p_reference, 'Refund: failed bank transfer', 'successful');
  END IF;

  UPDATE transfers SET status = 'reversed', failure_reason = COALESCE(p_reason, failure_reason), updated_at = now()
  WHERE id = v_tr.id;

  RETURN jsonb_build_object('status','success');
END;
$$;

REVOKE EXECUTE ON FUNCTION public.debit_wallet_for_transfer(uuid, numeric, text) FROM public, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.reverse_transfer(text, text) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.debit_wallet_for_transfer(uuid, numeric, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.reverse_transfer(text, text) TO service_role;
