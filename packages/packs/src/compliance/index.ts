/**
 * Compliance controls that sit in front of marketing's reserved actions: the consent and send
 * gate, the Legal approval check and the site-terms register for scraping. They narrow what a
 * run may do and never replace a human-approved card.
 */
export { ComplianceError, type Clock, type ComplianceErrorCode } from "./common";
export {
  CONSENT_CHANNELS,
  ConsentChannel,
  ConsentRecord,
  ConsentRegistry,
  LiftRequest,
  MAX_RECIPIENTS,
  SendCampaign,
  SendGate,
  SuppressionEntry,
  SuppressionReason,
  normalizeRecipient,
  type LiftEntry,
  type RefusalReason,
  type SendDecision,
  type SendGateOptions,
  type SendListResult,
} from "./consent";
export {
  LEGAL_APPROVAL_REF_PREFIX,
  LegalApprovalLedger,
  LegalApprovalRecord,
  legalApprovalIdFromRef,
  verifyLegalApproval,
  type LegalApprovalPort,
  type LegalCheck,
  type LegalRefusal,
  type LegalSubject,
} from "./legal-approval";
export {
  MAX_REGISTER_ENTRIES,
  SCRAPE_MARKERS,
  ScrapeGate,
  TERMS_VERDICTS,
  TermsEntry,
  TermsRegister,
  declaresScraping,
  normalizeHost,
  type ScrapeDecision,
  type ScrapeGateOptions,
  type ScrapeRefusal,
  type ScrapingSkill,
  type TermsLookup,
  type TermsVerdict,
} from "./terms-register";
