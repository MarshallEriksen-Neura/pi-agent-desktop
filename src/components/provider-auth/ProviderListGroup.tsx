"use client";

import { Button } from "@appica/ui-react/button";
import { LogIn } from "lucide-react";
import type { AuthProviderDto } from "@/lib/backend/ports";
import { InsetGroup, GroupRow } from "@/components/settings-ui";
import { useT } from "@/lib/i18n";
import { StatusPill } from "./primitives";

/**
 * Providers whose row carries an extra caveat. Keyed by provider id; the value
 * is an i18n key. Only ids listed here render a note — `t()` falls back to the
 * key's last segment for unknown keys, so "render if it resolves" would print
 * junk like "xai".
 */
const PROVIDER_NOTE_KEYS: Record<string, string> = {
  anthropic: "providerAuth.note.anthropic",
};

export type OAuthProvider = AuthProviderDto & { oauth: NonNullable<AuthProviderDto["oauth"]> };

function ProviderRow({
  provider,
  busy,
  disabled,
  first,
  onLogin,
  onLogout,
}: {
  provider: OAuthProvider;
  busy: boolean;
  disabled: boolean;
  first: boolean;
  onLogin: () => void;
  onLogout: () => void;
}) {
  const t = useT();
  const signedIn = provider.storedCredentialType === "oauth";
  const noteKey = PROVIDER_NOTE_KEYS[provider.id];
  const method = provider.oauth.name;

  return (
    <GroupRow
      first={first}
      title={provider.name}
      detail={noteKey ? `${method} — ${t(noteKey)}` : method}
      trailing={
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            flexWrap: "wrap",
            justifyContent: "flex-end",
          }}
        >
          <StatusPill tone={signedIn ? "signed-in" : "idle"}>
            {t(signedIn ? "providerAuth.signedIn" : "providerAuth.notSignedIn")}
          </StatusPill>

          <Button
            variant="secondary"
            size="sm"
            disabled={disabled || busy}
            onClick={onLogin}
          >
            <LogIn size={13} />
            <span style={{ marginLeft: 6 }}>
              {provider.oauth.loginLabel ?? t("providerAuth.signIn")}
            </span>
          </Button>

          {signedIn && (
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled || busy}
              onClick={onLogout}
            >
              {t("providerAuth.signOut")}
            </Button>
          )}
        </div>
      }
    />
  );
}

export function ProviderListGroup({
  providers,
  loggingOut,
  disabled,
  onLogin,
  onLogout,
}: {
  providers: OAuthProvider[];
  loggingOut: string | null;
  disabled: boolean;
  onLogin: (providerId: string) => void;
  onLogout: (providerId: string) => void;
}) {
  const t = useT();

  return (
    <InsetGroup header={t("providerAuth.oauth")} footer={t("providerAuth.oauthFooter")}>
      {providers.map((provider, index) => (
        <ProviderRow
          key={provider.id}
          provider={provider}
          busy={loggingOut === provider.id}
          disabled={disabled}
          first={index === 0}
          onLogin={() => onLogin(provider.id)}
          onLogout={() => onLogout(provider.id)}
        />
      ))}
    </InsetGroup>
  );
}
