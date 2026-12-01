// The mail services the server reaches over HTTP, with where it sends to and
// where their outages are posted.
export const API_PROVIDERS = {
  resend: {
    destination: "Resend (api.resend.com)",
    status: "status.resend.com",
  },
  scaleway: {
    destination: "Scaleway (api.scaleway.com)",
    status: "status.scaleway.com",
  },
};

export function emailProfileBlockers(profile) {
  const issues = [];
  const api = API_PROVIDERS[profile?.provider];
  if (!profile?.from) issues.push("Die Kampagnen-Absenderadresse fehlt.");
  if (!profile?.hasCredential)
    issues.push(
      api ? "Der API-Schlüssel fehlt." : "Das Passwort / App-Passwort fehlt.",
    );
  if (profile?.provider === "scaleway" && !profile.user)
    issues.push("Die Projekt-ID fehlt.");
  if (!api) {
    if (!profile?.host) issues.push("Der SMTP-Server fehlt.");
    if (!profile?.user)
      issues.push("Die Hauptadresse für die Anmeldung fehlt.");
  }
  return issues;
}
