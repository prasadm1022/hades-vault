# ADR 0005: Receipts inside the gateway

- Status: accepted
- Date: 2026-11-29

## Context

Invariant 3 says every external write needs a single-use receipt bound to `hashArgs(tool, args)`. A receipt is the proof that this exact call was allowed. If the runtime held receipts, a hijacked runtime could hoard them, replay them, pass them to another process or try to forge them. The first sketch had approval return a receipt to the runtime, which then presented it with the tool call.

## Decision

The runtime never holds a receipt. It only ever names an approved card.

1. The runtime calls the gateway. For a call that needs approval, the gateway answers `needs-approval` with a card id. The card is built by the vault from its own data, not from model text.
2. A human decides the card in the console. An undecided card expires to deny.
3. The runtime retries the same call with `approvalCardId` set (`ToolCall` in `@hades/schemas`).
4. The gateway redeems the approved card (`ApprovalPort.redeem(cardId, tool, args)`). That mints a receipt bound to `hashArgs(tool, args)`, signed with a key only `vaultd` holds and short-lived. The gateway checks it and consumes it in one atomic step, executes or authorises the call, and audits the card, the receipt and the result. The card then moves from `approved` to `consumed`.
5. A call the policy allows without a card, such as a draft pull request (HV-067), gets a receipt minted by the gateway itself. `Receipt.cardId` is optional for that reason. The exact rules are in HV-024 and the vaultd README.

## Consequences

- The runtime cannot mint, forge, hold or pass a receipt, so the replay and argument-swap attacks depend on bugs inside the gateway rather than on runtime behaviour.
- A card approves one call with exactly the arguments the human saw. A retry with different arguments needs a new card.
- One extra round trip for approved actions, and the runtime has to pause and resume on `needs-approval`.
- The atomic consume must hold under concurrency. This needs property and race tests, and review (threat T07).
- Every external write leaves a card, a receipt and an audit entry that can be checked against each other.
