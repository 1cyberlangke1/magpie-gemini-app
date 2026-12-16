// OAuth desktop profile normalization (input: unknown candidate; output: validated OAuthProfile or fault).
import { DEFAULT_OAUTH_PROFILE, fault } from './oauth-client-defaults.ts';


export interface OAuthProfile {
  context: 2;
  enableFst: true;
  clientId: string;
  clientSecret: string;
  scopes: string[];
}

export interface OAuthProfileLike {
  context?: unknown;
  enableFst?: unknown;
  clientId?: unknown;
  clientSecret?: unknown;
  scopes?: unknown;
}

export function normalizeOAuthProfile(input: unknown): OAuthProfile {
  const candidates: unknown[] = Array.isArray(input) ? input : [input];
  const p = candidates.find(
    (v): v is OAuthProfileLike =>
      typeof v === 'object' && v !== null && (v as OAuthProfileLike).context === 2 && (v as OAuthProfileLike).enableFst === true,
  );
  if (
    !p ||
    typeof p.clientId !== "string" ||
    !/^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(p.clientId) ||
    typeof p.clientSecret !== "string" ||
    !p.clientSecret ||
    !Array.isArray(p.scopes) ||
    !p.scopes.length ||
    p.scopes.some(
      (v) =>
        typeof v !== "string" ||
        !/^(https:\/\/www\.googleapis\.com\/auth\/\S+|openid|email|profile)$/.test(
          v,
        ),
    )
  )
    throw fault("INVALID_OAUTH_PROFILE");
  return {
    context: 2,
    enableFst: true,
    clientId: p.clientId as string,
    clientSecret: p.clientSecret as string,
    scopes: [...(p.scopes as string[])],
  };
}
export function resolveDefaultOAuthProfile(candidate: OAuthProfileLike | null | undefined = DEFAULT_OAUTH_PROFILE): OAuthProfile | null {
  if (candidate === null || candidate === undefined) return null;
  if (
    typeof candidate === "object" &&
    !Array.isArray(candidate) &&
    candidate.context === 2 &&
    candidate.enableFst === true &&
    candidate.clientId === "" &&
    candidate.clientSecret === "" &&
    Array.isArray(candidate.scopes) &&
    candidate.scopes.length === 0
  )
    return null;
  return normalizeOAuthProfile(candidate);
}
