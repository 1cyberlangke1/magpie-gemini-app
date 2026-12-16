// Stored-account to public list-view mapping (input: stored record; output:
// sanitized AccountListView with per-model provider states and safe snapshots).
import { modelStates, type ProviderAccountView } from "./provider-state.ts";
import { safeQuota } from "./quota.ts";
import { safeSubscription } from "./subscription.ts";
import { safeTerms } from "./terms.ts";
import { safeAccountError } from "./native-evidence.ts";
import type { StoredAccountRecord } from './state.ts';
import type { AccountListView } from './account-types.ts';

export function toAccountListView(a: StoredAccountRecord): AccountListView {
  return {
    id: a.id,
    label: a.label,
    enabled: a.enabled,
    status: !a.enabled
      ? "disabled"
      : (a.status ?? (a.refreshToken ? "ready" : "login_required")),
    authenticationStatus:
      a.status === "auth_error"
        ? "auth_error"
        : a.refreshToken
          ? "signed_in"
          : "login_required",
    modelStates: modelStates(a as ProviderAccountView),
    createdAt: a.createdAt,
    quota: safeQuota(a.quota),
    subscription: safeSubscription(a.subscription),
    terms: safeTerms(a.terms),
    ...(a.lastError ? { lastError: safeAccountError(a.lastError) } : {}),
  };
}
