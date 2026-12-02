import { createContext, useContext, useEffect, useState, ReactNode } from "react";
import { User, Session } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";

interface AuthContextType {
  user: User | null;
  session: Session | null;
  loading: boolean;
  /** Returns true if the user is signed in immediately, false if they must confirm their email first. */
  signUp: (email: string, password: string, fullName: string, phone?: string) => Promise<boolean>;
  signIn: (email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
  resetPassword: (email: string) => Promise<void>;
  updatePassword: (password: string) => Promise<void>;
}

/** Public site address used in auth emails (sign-up confirmation, password reset). */
export const SITE_URL = (import.meta.env.VITE_SITE_URL || "https://www.yomiconnect.site").replace(/\/+$/, "");

const AuthContext = createContext<AuthContextType | undefined>(undefined);

/** Remove any saved Supabase session from this browser (fixes "stuck" logins caused by a broken old token). */
function clearStoredSession() {
  try {
    Object.keys(localStorage)
      .filter((k) => k.startsWith("sb-") && k.includes("-auth-token"))
      .forEach((k) => localStorage.removeItem(k));
  } catch {
    /* storage unavailable */
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let settled = false;
    const apply = (s: Session | null) => {
      settled = true;
      setSession(s);
      setUser(s?.user ?? null);
      setLoading(false);
    };

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, s) => {
      apply(s);
    });

    supabase.auth
      .getSession()
      .then(({ data: { session: s }, error }) => {
        if (error) {
          // An expired/invalid refresh token blocks the app from treating the user as logged out
          // cleanly. Clear it so the login form works again.
          console.warn("[auth] stored session invalid, clearing:", error.message);
          clearStoredSession();
          supabase.auth.signOut({ scope: "local" }).catch(() => {});
          apply(null);
          return;
        }
        apply(s);
      })
      .catch((err) => {
        console.warn("[auth] getSession failed:", err);
        clearStoredSession();
        apply(null);
      });

    // Never leave the app spinning forever if the backend is slow/unreachable.
    const failsafe = setTimeout(() => {
      if (!settled) setLoading(false);
    }, 8000);

    return () => {
      clearTimeout(failsafe);
      subscription.unsubscribe();
    };
  }, []);

  const signUp = async (email: string, password: string, fullName: string, phone?: string) => {
    const { data, error } = await supabase.auth.signUp({
      email: email.trim().toLowerCase(),
      password,
      options: {
        data: { full_name: fullName.trim(), ...(phone ? { phone } : {}) },
        emailRedirectTo: `${SITE_URL}/auth`,
      },
    });
    if (error) throw error;
    // Supabase returns a user with no identities when the email is already registered.
    if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
      throw new Error("User already registered");
    }
    return !!data.session;
  };

  const signIn = async (email: string, password: string) => {
    // Drop any half-broken old session before signing in again.
    await supabase.auth.signOut({ scope: "local" }).catch(() => {});
    clearStoredSession();
    const { error } = await supabase.auth.signInWithPassword({
      email: email.trim().toLowerCase(),
      password,
    });
    if (error) throw error;
  };

  const signOut = async () => {
    // Local sign-out always succeeds, even if the server session already expired.
    await supabase.auth.signOut({ scope: "local" }).catch(() => {});
    clearStoredSession();
    setSession(null);
    setUser(null);
  };

  const resetPassword = async (email: string) => {
    const { error } = await supabase.auth.resetPasswordForEmail(email.trim().toLowerCase(), {
      redirectTo: `${SITE_URL}/reset-password`,
    });
    if (error) throw error;
  };

  const updatePassword = async (password: string) => {
    const { error } = await supabase.auth.updateUser({ password });
    if (error) throw error;
  };

  return (
    <AuthContext.Provider
      value={{ user, session, loading, signUp, signIn, signOut, resetPassword, updatePassword }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}

/** Turn Supabase auth errors into messages a normal user understands. */
export function friendlyAuthError(err: unknown): string {
  const raw = (err as { message?: string })?.message || String(err || "");
  const m = raw.toLowerCase();
  if (m.includes("failed to fetch") || m.includes("networkerror") || m.includes("load failed")) {
    let host = "unknown";
    try { host = new URL(import.meta.env.VITE_SUPABASE_URL).host; } catch { /* missing/invalid URL */ }
    console.error("[auth] network error reaching", import.meta.env.VITE_SUPABASE_URL, err);
    return `Can't reach the server (${host}). If your internet works, this server address is wrong or offline.`;
  }
  if (m.includes("invalid login credentials")) return "Wrong email or password.";
  if (m.includes("email not confirmed")) return "Please confirm your email first — check your inbox (and spam) for the link.";
  if (m.includes("already registered") || m.includes("already been registered") || m.includes("already exists"))
    return "This email is already registered. Please sign in.";
  if (m.includes("rate limit") || m.includes("too many")) return "Too many attempts. Please wait a minute and try again.";
  if (m.includes("password should be") || m.includes("weak password")) return "Password is too weak. Use at least 6 characters.";
  if (m.includes("user not found")) return "No account found with this email.";
  if (m.includes("banned")) return "This account has been suspended.";
  if (m.includes("database error")) return "Server error while signing in. Please try again shortly.";
  return raw || "Something went wrong. Please try again.";
}
