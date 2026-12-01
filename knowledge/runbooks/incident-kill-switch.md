# Incident: pulling the kill switch

Use this when something may be acting that should not be: an agent doing things you did not ask for, a run spending far more than expected, a flood of approval cards, an external write you cannot explain, or a credential you think has leaked. The kill switch is the fastest way to stop every agent at once. It is a containment tool, not a cure.

hades-vault is pre-release and has had no external security review. This runbook describes what the code does today. Things that do not exist yet are marked **Status: planned**.

## 1. Engage it

```
hades kill --reason "short note for the audit log"
```

It needs no passphrase and no proof, so you can do it in a hurry. It asks vaultd to run `killAll`: every outstanding capability token is revoked and no new one is issued until the switch is reset. From then on the gateway and the egress broker deny every call. Both the engagement and the later reset are written to the audit chain. Add `--json` for a machine-readable result. If you set up with a different home, add `--home <dir>`.

You can also engage it from the approval console (`hades console`), on the kill page, with a reason and a confirmation.

If `hades kill` exits with code 4, vaultd is not reachable. Then stop the processes yourself:

```
hades vault stop
```

If that fails too, stop the process with your operating system's tools; its pid is in `<home>/run/vaultd.json`. Stopping vaultd also kills every token, because signing and receipt keys are generated per start and never written down. The kill switch state is persisted, so if it was engaged it is still engaged after a restart.

Also stop the process that is running agents (for example a `hades run` in another terminal).

## 2. What it does not do

Be clear about the limits before you rely on it:

- **Calls already sent are not recalled.** An HTTP request that left, a draft pull request already created, a message already delivered all stay done.
- **Processes started through a tool may keep running.** A command an agent launched is a process on your machine with your privileges. Look for it.
- **It does not rotate credentials.** A secret that leaked is still valid at the provider.
- **It does not clear taint, cancel cards or undo spending.** Pending cards stay pending until they expire to deny or you decide them.
- **Provider-side spend is not capped by this project.** Check each provider's console.

## 3. Look around, read-only

```
hades status               # vaultd, kill switch, cards, goals, runs, this month's budget
hades inbox --all          # every card, including decided ones
hades audit verify         # is the audit chain intact? exit code 6 means it is broken
hades doctor               # machine, config, permissions, vault, vaultd
```

`audit verify` asks for your passphrase (or `--passphrase-stdin`), because the log is encrypted and vaultd has no verify route. If you recorded an anchor earlier (`audit verify` prints the head to record), give it with `--anchor <seq>:<hash>` to catch a tail that was cut off.

The audit log is where the answers are. vaultd writes `gateway.allow`, `gateway.deny` and `gateway.needs-approval` entries with the tool, its class, the hash of the arguments and the reason; runtime entries are namespaced `runtime.`. Every external write should have exactly one consumed receipt; `receiptCoverage` in `@hades/vaultd` checks that, but nothing runs it for you and there is no command for it.

**Status: planned.** There is no `hades audit export` or `audit list` command. The library has `exportJsonl` and `list` on the audit log (`@hades/vault`) for someone with a checkout. Until a command exists, preserve evidence by copying the whole vault directory (with vaultd stopped) rather than by editing anything in place.

## 4. Decide what happened

| What you see                                                | Likely meaning                                              | Next                                                                                        |
| ----------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `gateway.deny` entries for reserved classes with `tainted`  | The controls worked. A tainted run tried a reserved action. | Find what content tainted the run and why it asked. Keep the evidence                       |
| A reserved action with an approved card you do not remember | Someone with your passphrase, or approval fatigue           | Treat the passphrase as exposed. Change it when a command exists (see the recovery runbook) |
| An external write without a matching receipt                | A bug or a bypass in the gateway                            | This is a vulnerability. Stop, preserve the vault copy and report it under SECURITY.md      |
| `audit verify` exits 6                                      | The chain was edited or truncated                           | Treat the machine as compromised. Preserve a copy. Do not keep using this vault             |
| A secret value in a log, trace or error                     | A leak                                                      | Rotate that secret at its provider now, then report it                                      |

## 5. Contain and recover

1. **Revoke at the provider first.** For any credential an agent could have reached, revoke or rotate it in the provider's own console. This is the step that actually ends the exposure.
2. **Update the vault.** The library can rotate a secret (`vault.secrets.rotate` in `@hades/vault`). **Status: planned:** there is no CLI command to store or rotate a key, and a second process writing the vault does not teach the running daemon's scrubber the new value, so restart vaultd after any such change.
3. **Fix the cause.** Remove the content that tainted the run, tighten the grant or department ceiling that was too wide, or revoke the skill (`hades skills list` shows whether each installed skill still verifies; revocation itself is library-only, in `@hades/skills`, with no command yet).
4. **Reset the switch.** When you are satisfied:

   ```
   hades kill reset
   ```

   It asks for your passphrase at a terminal and refuses a pipe, so a script or an agent's shell cannot do it. Use `--totp` only if a one-time code has been enrolled; enrolment is not built, so today it fails closed. After a reset, tokens are issued again for new runs; old tokens stay dead.

5. **Check.** Run `hades status` and `hades doctor`, and start one small, harmless run before you resume real work.

## 6. Afterwards

- Write down what happened, what you saw and what you did, while it is fresh.
- Add a test that fails without the fix, and if a control failed, update its row in the [threat model](../security/threat-model.md).
- If the failure was in this software, report it privately as described in [SECURITY.md](../../SECURITY.md). Do not post exploit details in a public issue.

## Practise it

Try it in a scratch home so the first time is not an emergency. See [dev setup](dev-setup.md) for the scratch home, then `hades kill --home <dir>`, `hades status --home <dir>` and `hades kill reset --home <dir>`. The CLI's end-to-end test (`packages/cli/test/e2e.test.ts`) does the same against a real daemon.
