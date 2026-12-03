# The recovery key

What the recovery key is, how to keep it, how to check that it works, and what you can and cannot do when the passphrase is gone. Read this before you create a vault you care about.

hades-vault is pre-release and has had no external security review. Several recovery features do not exist yet; they are marked **Status: planned**, and this page says so plainly rather than describing a tool that is not there.

## What it is

When you run `hades init`, the vault makes a random master key and wraps it twice. One wrapper opens with your **passphrase** (stretched with Argon2id). The other opens with a **recovery key**, which `hades init` prints once. Either one unlocks the vault. They are independent: changing or losing one does not touch the other. The master key then derives six independent keys, one each for secrets, memory, knowledge, business data, artifacts and the audit log.

The recovery key is 160 bits of randomness written as nine groups of four characters (`XXXX-XXXX-...`), in an alphabet without easily confused letters. The last four characters are a checksum that catches a typo. The checksum says nothing about any vault.

**It is shown once and stored nowhere.** Not in a file, a log, the config or a later command's output (the CLI's tests pin this). The keystore holds only the wrapped master key, never the recovery key. There is no escrow, no copy held by the project and no reset service. That is deliberate: nobody but you can open your vault.

## Keep it

- **Write it on paper at the moment it is printed.** Do not rely on terminal scrollback. Do not photograph it, paste it into a chat, email it to yourself or store it in a note that syncs with the machine that holds the vault.
- **Keep it offline and apart from the passphrase.** Someone who has both has everything. A stolen recovery key is as bad as a stolen passphrase: it unlocks the vault directly. The vault does not rate limit or record failed unlock attempts (the log is encrypted, so there is nowhere to write one).
- **Keep a second copy somewhere else** that survives a fire or a move, if losing the vault would cost you more than a second copy risks.
- **Do not put it in this repository, in the vault folder or in the `hades` home,** and never in a test, a fixture or a document. The repository's secret check fails on realistic tokens, but a recovery key is not a provider token and nothing would catch it.

If you ran `hades init` with the output going somewhere that keeps it, such as a CI log or a recorded session, treat the key as exposed.

## If you lose it

- **You still have the passphrase.** The vault opens as usual. Today you cannot make a new recovery key for the same vault: there is no command or public API that rotates it (**Status: planned**; the keystore has an internal re-wrap step, `rewrap`, but it is not exported). The practical choice is to accept that the passphrase is now the only way in, or to create a new vault with `hades init` and move across by hand.
- **You have neither.** The vault cannot be opened, by anyone, ever. That is the design, and it is the main risk the plan names for this feature ("losing both the passphrase and the printed recovery key loses the vault, because nobody else holds a copy").

## If you forget the passphrase but have the key

**Status: planned.** No command accepts the recovery key. `hades vault start` takes the passphrase. The library can open a vault with it:

```ts
const vault = await Vault.open({ dir, unlock: { recoveryKey } }); // @hades/vault
```

But there is no public API or command to **set a new passphrase** afterwards, so the recovery key lets someone with a checkout of this repository open the vault in a script, and nothing more today. The secret store also has no API that lists or returns a stored value, by design, so you cannot copy your secrets out with it. In practice, recovery from a forgotten passphrase today means starting a new vault and re-issuing each credential at its provider. Treat the recovery key as the way in once passphrase change is built, and as insurance in the meantime.

## Check that your copy works (do this now)

A recovery key you have never tried is a hope, not a backup. The check below opens a **copy** of your vault with the key you wrote down, and prints only `ok` or `failed`. It uses the library, so it needs a checkout of this repository with dependencies installed (see [dev setup](dev-setup.md)).

1. Stop vaultd (`hades vault stop`), so nothing else owns the vault folder.
2. Copy the vault folder (`<home>/vault` unless you passed `--vault-dir` to `init`) somewhere private. Opening a vault writes an audit entry (`vault.unlock`), so never test on the original.
3. Save this as `check-recovery.mts` at the root of your checkout, where `@hades/vault` resolves. Do not commit it; delete it when you are done. It was run against a scratch vault and prints `ok` for the right key and `failed` for a mistyped one:

   ```ts
   import { Vault } from "@hades/vault";

   const dir = process.argv[2];
   if (!dir) throw new Error("usage: check-recovery.mts <copy of the vault folder>");
   // The key is read from stdin so it never appears on a command line or in shell history.
   let key = "";
   for await (const chunk of process.stdin) key += chunk;
   try {
     const vault = await Vault.open({ dir, unlock: { recoveryKey: key.trim() } });
     vault.close();
     console.log("ok");
   } catch {
     console.log("failed");
     process.exitCode = 1;
   }
   ```

   ```
   node --import tsx check-recovery.mts <copy of the vault folder>
   ```

   Type or paste the key when it waits for input, then press Ctrl-D.

4. Delete the copy and clear your terminal history if the key was pasted anywhere that records it.

`ok` means the key you wrote down opens that copy. `failed` means a typo, a wrong folder or a different vault. Do not guess: write the key down again from the original source if you still have one, and try again. A failed attempt reveals nothing about which part was wrong.

## Change the passphrase

**Status: planned.** There is no `hades` command and no public `Vault` method for it. The keystore supports it (the master key is wrapped, so a new passphrase re-wraps without touching any data; HV-012 tests the primitive), but it is not exposed. Until it is, the passphrase you chose in `hades init` is the passphrase of that vault. Choose a long one. `hades init` requires at least twelve characters (the vault library itself accepts eight), and a long phrase is far better.

## Related

- [Incident: the kill switch](incident-kill-switch.md): if you think the passphrase is exposed, engage it first.
- [Trust kernel](../architecture/trust-kernel.md): how keys are derived and held.
- [Threat model](../security/threat-model.md), T15 (loss of passphrase and recovery key) and T22 (data at rest).
- Package README: [`@hades/vault`](../../packages/vault/README.md), known gaps.
