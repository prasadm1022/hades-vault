# Security policy

hades-vault is a pre-release project built to keep secrets away from agents and to stop any agent approving its own money or irreversible actions. It is a security product in intent, so reports are welcome.

**No external security review has happened.** The adversarial internal review (HV-110) has not run, and the external review (HV-108) needs an independent firm and has not started. Treat every control as a design claim until the review is done, and do not use this software to protect anything you cannot afford to lose. The [threat model](knowledge/security/threat-model.md) lists what is defended, what is only partly defended and what is not defended at all.

## Reporting a vulnerability

Report privately. Do not open a public issue, pull request or discussion for a vulnerability, and do not post exploit details anywhere public.

1. Open the repository's **Security** tab and choose **Report a vulnerability** ([direct link](../../security/advisories/new)). This creates a private GitHub security advisory that only the maintainers can see.
2. If that button is missing, open a public issue that says only "security contact request", with no details. A maintainer will reply with a private channel.

A useful report has:

- the package and commit (`git rev-parse HEAD`) or release;
- what you did, step by step, and what happened instead of what should have happened;
- which [security invariant](knowledge/policies/security-invariants.md) or threat-model row it breaks, if you can tell;
- a failing test, if you can write one.

Use synthetic secrets in your reproduction. Never send a real key, token or passphrase, and never test against a system you do not own. Run your tests on your own machine with your own vault.

## What we expect from you and from us

This is a small project with no security team and no bounty program. The times below are intentions, not guarantees.

- We aim to acknowledge a report within 7 days.
- We aim to say within 30 days whether we agree it is a vulnerability, and what we plan to do.
- We prefer to fix first and disclose together. If we have not fixed it in 90 days, you may disclose; tell us beforehand and we will help you describe it accurately.
- We credit reporters in the changelog and the advisory unless you ask us not to.

## Scope

In scope: anything in this repository that lets someone break one of the nine security invariants, for example:

- an agent or the runtime obtaining a secret value, a signing key or a receipt, or any secret appearing in a log, trace, error or snapshot;
- a way to widen a grant, replay or re-target a receipt, approve a card without a human or a presence check, clear taint, or get around the kill switch;
- server-side request forgery, DNS rebinding or allowlist bypass in the egress broker;
- a skill that is loaded, signed or promoted without the scan, hash and signature checks, or a quarantined skill that gets a tool or the network;
- request forgery, script injection or session problems in the approval console;
- a goal from a coding agent that becomes active without console confirmation;
- anything that routes a live trading order;
- weaknesses in the keystore, encryption at rest, the audit chain or the CLI that the documentation does not already list as a gap.

Out of scope:

- what the [threat model](knowledge/security/threat-model.md) lists under "Not defended": a compromised machine, a malicious user who holds the passphrase, a compromised browser on the approver's machine, a hostile model provider, and similar;
- bugs in third-party dependencies that do not change how this project uses them (report those upstream, and tell us if we should pin or patch);
- model quality: a model that writes a wrong or silly answer is not a vulnerability unless it gets past a control;
- the offline demo, which uses a deliberately weak key derivation and a public passphrase;
- findings that need a vault you have already unlocked and a hostile process running as the same user.

If you are not sure, report it. We would rather read a report that turns out to be out of scope.

## Supported versions

v3.0.0 is published as a pre-release. Only that release and the default branch are supported. Treat every control as a design claim until the external review (HV-108) is done.

## For contributors

Changes to the trust kernel, the gateway, egress, tokens, receipts, approvals, taint, skills, the learning plane, connectors, the console or goal intake follow the extra rules in [CONTRIBUTING.md](CONTRIBUTING.md). Never commit a real secret, even in a test or an example; `npm run check:secrets` fails on a complete provider token.
