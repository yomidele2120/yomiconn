import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { supabase } from "@/integrations/supabase/client";
import { useAuth, friendlyAuthError } from "@/contexts/AuthContext";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";
import { Loader2, Lock, Zap } from "lucide-react";

export default function ResetPasswordPage() {
  const { session, loading: authLoading, updatePassword } = useAuth();
  const navigate = useNavigate();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);

  useEffect(() => {
    // Supabase puts errors (e.g. expired link) in the URL hash.
    const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    const desc = hash.get("error_description");
    if (desc) setLinkError(desc.replace(/\+/g, " "));

    // Newer links use ?code=... (PKCE) — exchange it for a session.
    const code = new URLSearchParams(window.location.search).get("code");
    if (code) {
      supabase.auth.exchangeCodeForSession(code).then(({ error }) => {
        if (error) setLinkError(error.message);
      });
    }
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password.length < 6) { toast.error("Password must be at least 6 characters"); return; }
    if (password !== confirm) { toast.error("Passwords do not match"); return; }
    setSaving(true);
    try {
      await updatePassword(password);
      toast.success("Password updated. You're signed in.");
      navigate("/dashboard", { replace: true });
    } catch (err) {
      toast.error(friendlyAuthError(err));
    } finally {
      setSaving(false);
    }
  };

  const ready = !authLoading && !!session;

  return (
    <div className="min-h-screen w-full bg-background flex flex-col items-center px-6 pt-12 pb-10">
      <div className="flex flex-col items-center mb-8">
        <div className="w-12 h-12 rounded-2xl wallet-gradient flex items-center justify-center shadow-premium mb-3">
          <Zap className="w-6 h-6 text-white" fill="white" />
        </div>
        <span className="text-2xl font-bold text-primary">YomiConnect</span>
      </div>

      <div className="w-full max-w-md bg-card rounded-3xl shadow-premium p-7">
        <h1 className="text-[24px] font-bold text-foreground">Set a new password</h1>

        {linkError ? (
          <>
            <p className="text-sm text-destructive mt-3">
              This reset link is invalid or has expired ({linkError}). Request a new one from the login page.
            </p>
            <button onClick={() => navigate("/auth")} className="mt-6 w-full h-[52px] rounded-xl wallet-gradient text-white font-semibold">
              Back to login
            </button>
          </>
        ) : !ready ? (
          <div className="flex items-center gap-2 text-muted-foreground mt-6">
            <Loader2 className="w-4 h-4 animate-spin" /> Checking your reset link…
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="mt-6 space-y-4">
            {[["New password", password, setPassword], ["Confirm password", confirm, setConfirm]].map(([label, value, set]) => (
              <div key={label as string} className="space-y-1.5">
                <Label className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{label as string}</Label>
                <div className="relative">
                  <Lock className="w-4 h-4 absolute left-4 top-1/2 -translate-y-1/2 text-muted-foreground" />
                  <Input type="password" className="h-14 rounded-2xl pl-11" minLength={6} required
                    value={value as string} onChange={(e) => (set as (v: string) => void)(e.target.value)} />
                </div>
              </div>
            ))}
            <button type="submit" disabled={saving}
              className="w-full h-[52px] rounded-xl wallet-gradient text-white font-semibold flex items-center justify-center gap-2 disabled:opacity-70">
              {saving && <Loader2 className="w-4 h-4 animate-spin" />} Update password
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
