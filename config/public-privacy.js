import { resolvePrivacy } from "./privacy.js";
const esc = (v) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

// One processor for all mail, or one for transactional mail and another
// for newsletters when the newsletter profile sends campaign mail.
function emailProcessing(email, labels) {
  const line = (label, { processor, region }) =>
    label
      .replace("{processor}", processor)
      .replace("{region}", region || labels.unknownRegion);
  const main = {
    processor: email.processor || email.provider,
    region: email.region,
  };
  if (email.campaign?.profile !== "newsletter")
    return line(labels.emailProcessing, main);
  return `${line(labels.transactionalProcessing, main)} ${line(labels.campaignProcessing, email.campaign)}`;
}

export function renderPrivacy(config) {
  const facts = resolvePrivacy(config);
  const labels = config.ui.privacy;
  const email = emailProcessing(config.email, labels);
  const analytics =
    config.publication?.analytics === "builtin"
      ? labels.builtinProcessing
      : config.meta.analytics?.src
        ? labels.externalProcessing
        : labels.analyticsDisabled;
  const values = {
    ...facts,
    controllerName: config.legal.entityName,
    controllerContact: config.legal.contactName,
    controllerAddress: config.legal.addressInline,
    controllerEmail: config.legal.contactEmail,
    emailProcessing: email,
    analyticsProcessing: analytics,
  };
  return String(config.legal.privacyHtml || "").replace(
    /\{\{(\w+)\}\}/g,
    (all, key) => (key in values ? esc(values[key]) : all),
  );
}
