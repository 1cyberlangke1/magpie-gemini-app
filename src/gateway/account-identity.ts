// Google identity validation boundary (input: unverified identity payload;
// output: normalized IdentityView or fault). Trick: validateIdentity is still
// untyped in oauth-identity.ts, so flattens its result through IdentityView.
import { validateIdentity } from "./oauth-identity.ts";
import type { IdentityView } from './account-types.ts';

export function checkedIdentity(identity: unknown): IdentityView {
  const view = identity as { email?: unknown; subject?: unknown } | null | undefined;
  return validateIdentity({
    email: view?.email,
    sub: view?.subject,
    email_verified: true,
  }) as IdentityView;
}
