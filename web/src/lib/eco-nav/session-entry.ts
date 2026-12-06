import { runShellWhoami, scopeChoices, type ShellEntryFailure, type ShellWhoamiResult, type WorkScope } from "@/lib/productShell";

export type CrmSessionEntry =
  | { kind: "ready"; scopes: WorkScope[]; session: ShellWhoamiResult }
  | { kind: "choose"; scopes: WorkScope[] }
  | { kind: "failed"; failure: ShellEntryFailure };

export type SilentSsoOutcome =
  | { kind: "authenticated" }
  | { kind: "membership_required" }
  | { kind: "none" };

export interface ResolveCrmSessionOptions {
  /** 允许在初次未登录时尝试一次同源静默跨产品 SSO（URL 不含 logged_out=1 与 sso_error= 时开启）。 */
  allowSilentSso?: boolean;
}

export async function attemptSilentSso(fetchImpl: typeof fetch = fetch): Promise<SilentSsoOutcome> {
  try {
    const response = await fetchImpl("/api/auth/sso/silent", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { accept: "application/json" },
    });
    if (response.status === 404) return { kind: "none" };
    const body = (await response.json().catch(() => null)) as {
      authenticated?: unknown;
      reason?: unknown;
      error?: unknown;
    } | null;
    if (response.ok && body?.authenticated === true) {
      return { kind: "authenticated" };
    }
    if (
      (body?.authenticated === false && body?.reason === "membership_required") ||
      (response.status === 403 && (body?.reason === "membership_required" || body?.error === "membership_required"))
    ) {
      return { kind: "membership_required" };
    }
    return { kind: "none" };
  } catch {
    return { kind: "none" };
  }
}

async function resolveCrmSessionEntryOnce(
  preferredTenant: string | null,
  fetchImpl: typeof fetch,
): Promise<CrmSessionEntry> {
  try {
    const response = await fetchImpl("/api/session/memberships", { cache: "no-store" });
    if (!response.ok) {
      return { kind: "failed", failure: response.status === 401 ? "unauthenticated" : response.status >= 500 ? "unreachable" : "no_scope" };
    }
    const body = await response.json() as { items?: unknown };
    if (!Array.isArray(body.items) || !body.items.every((item) => item && typeof item.tenant_id === "string" && item.tenant_id.trim() && typeof item.display_name === "string")) {
      return { kind: "failed", failure: "unreachable" };
    }
    const scopes = scopeChoices(body.items);
    if (scopes.length === 0) return { kind: "failed", failure: "no_scope" };
    const preferred = scopes.find((item) => item.tenant_id === preferredTenant?.trim());
    const selected = preferred ?? (scopes.length === 1 ? scopes[0] : null);
    if (!selected) return { kind: "choose", scopes };

    const session = await runShellWhoami({
      storedId: selected.tenant_id,
      membershipScopes: scopes,
      fetchImpl: async (path, init) => {
        const result = await fetchImpl(path, { ...init, cache: "no-store" });
        return { ok: result.ok, status: result.status, body: await result.json().catch(() => ({})) };
      },
    });
    if (!session.ok || session.failure || session.sessionTenant !== selected.tenant_id) {
      return { kind: "failed", failure: session.failure ?? "no_scope" };
    }
    return { kind: "ready", scopes, session };
  } catch {
    return { kind: "failed", failure: "unreachable" };
  }
}

// Discover only the current identity's authorized memberships before choosing
// a workspace. The ordinary scoped whoami still confirms the chosen tenant.
export async function resolveCrmSessionEntry(
  preferredTenant: string | null,
  fetchImpl: typeof fetch = fetch,
  options?: ResolveCrmSessionOptions,
): Promise<CrmSessionEntry> {
  const initial = await resolveCrmSessionEntryOnce(preferredTenant, fetchImpl);
  if (initial.kind === "failed" && initial.failure === "unauthenticated" && options?.allowSilentSso) {
    const silent = await attemptSilentSso(fetchImpl);
    if (silent.kind === "authenticated") {
      return resolveCrmSessionEntryOnce(preferredTenant, fetchImpl);
    }
    if (silent.kind === "membership_required") {
      return { kind: "failed", failure: "no_scope" };
    }
  }
  return initial;
}
