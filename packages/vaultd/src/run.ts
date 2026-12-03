/**
 * The start-up sequence of the vaultd process, as a library call: open the vault with the
 * passphrase, make the socket directory, listen, report the endpoints, wait to be told to stop,
 * then stop the listeners and close the vault. `main.ts` (argv, stdin, signals, exit codes) and
 * the CLI's `vault serve` both call it, so the sequence and its fixed error texts exist once.
 *
 * It holds the keys, so it belongs in the process that owns them: never call it from the agent
 * runtime's process. The package index loads `@hades/vault` lazily, here, for the same reason it
 * does everywhere else (test/isolation.test.ts pins that a client import never pulls it in).
 */
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Grant } from "@hades/schemas";
import type { Vault, VaultOpenOptions } from "@hades/vault";
import { API_VERSION } from "./api/protocol";
import type { ListenSpec } from "./api/server";
import { rootedCeilingProblem, type TokenCeilingOptions } from "./ceiling";
import { startVaultd } from "./daemon";

export interface RunVaultdOptions {
  /** The vault directory (created earlier by `Vault.create`). */
  dir: string;
  /** Where the Unix sockets go: a directory vaultd creates `0700`. Default `<dir>/run`. */
  runDir?: string;
  /** Loopback TCP with a fresh bearer secret per listener, for platforms without Unix sockets. */
  tcp?: boolean;
  /** The vault passphrase. The caller read it from a pipe, never from argv or the environment. */
  passphrase: string;
  /**
   * The user's own grant ceiling: one more layer in every token request. It must set filesystem
   * `roots` on every grant (`workspaceCeiling([dir])`, or `[]` roots for no file access) or vaultd
   * does not start (F12).
   */
  ceiling?: Grant[];
  /** TEST ONLY: start without a rooted `ceiling`. Never set it in a deployment (F12). */
  unsafeAllowUnrootedCeiling?: boolean;
  /** Tools and reserved classes any token may hold; the default holds no reserved class. */
  tokenCeiling?: TokenCeilingOptions;
  /** TEST ONLY: accept the vault's test-strength KDF settings. */
  unsafeTestKdf?: VaultOpenOptions["unsafeTestKdf"];
  /**
   * Called once, when both listeners are up, with one newline-terminated JSON line:
   * `{"event":"ready","version":"v1","runtime":<endpoint>,"console":<endpoint>}`. Over TCP the
   * endpoints carry bearer secrets, so the line must go to a pipe to the parent and nowhere else.
   */
  onReady: (line: string) => void;
  /** Stops the daemon when it aborts (SIGTERM, SIGINT, the CLI's own stop). */
  signal: AbortSignal;
}

/** Why start-up failed. The message is fixed text and never carries a path, a value or a key. */
export class VaultdStartError extends Error {
  constructor(
    message: string,
    readonly reason: "unlock" | "start",
  ) {
    super(message);
    this.name = "VaultdStartError";
  }
}

/**
 * Runs vaultd until `signal` aborts, then stops it cleanly and closes the vault. Rejects with a
 * `VaultdStartError` if the vault cannot be unlocked or the listeners cannot start; anything
 * else that goes wrong after the ready line is left to the caller's fail-closed handlers.
 */
export async function runVaultd(o: RunVaultdOptions): Promise<void> {
  // First, before the passphrase is spent on a slow key derivation: a ceiling that pins no file
  // roots is a configuration error, not something to find out after unlocking (F12).
  const unrooted =
    o.unsafeAllowUnrootedCeiling === true ? undefined : rootedCeilingProblem(o.ceiling);
  if (unrooted) {
    throw new VaultdStartError(
      `vaultd: refusing to start: ${unrooted}. Set the operator ceiling with filesystem roots on ` +
        "every grant (an empty list means no file access)",
      "start",
    );
  }
  // Lazy on purpose: see the header.
  const { Vault: VaultOpener } = await import("@hades/vault");
  const dir = resolve(o.dir);
  const kdf = o.unsafeTestKdf ? { unsafeTestKdf: o.unsafeTestKdf } : {};
  let vault: Vault;
  try {
    vault = await VaultOpener.open({ dir, unlock: { passphrase: o.passphrase }, ...kdf });
  } catch {
    throw new VaultdStartError("could not unlock the vault", "unlock");
  }
  try {
    const tcp = o.tcp === true;
    const runDir = resolve(o.runDir ?? join(dir, "run"));
    const spec = (name: string): ListenSpec =>
      tcp ? { kind: "tcp" } : { kind: "unix", path: join(runDir, name) };
    let daemon;
    try {
      if (!tcp) mkdirSync(runDir, { recursive: true, mode: 0o700 });
      daemon = await startVaultd({
        vault,
        runtime: spec("runtime.sock"),
        console: spec("console.sock"),
        ...(o.ceiling ? { ceiling: o.ceiling } : {}),
        ...(o.unsafeAllowUnrootedCeiling ? { unsafeAllowUnrootedCeiling: true } : {}),
        ...(o.tokenCeiling ? { tokenCeiling: o.tokenCeiling } : {}),
        ...kdf,
      });
    } catch (e) {
      throw new VaultdStartError(
        e instanceof Error && /^vaultd:/.test(e.message) ? e.message : "could not start",
        "start",
      );
    }
    try {
      o.onReady(
        `${JSON.stringify({
          event: "ready",
          version: API_VERSION,
          runtime: daemon.endpoints.runtime,
          console: daemon.endpoints.console,
        })}\n`,
      );
      await new Promise<void>((done) => {
        if (o.signal.aborted) return done();
        o.signal.addEventListener("abort", () => done(), { once: true });
      });
    } finally {
      await daemon.stop().catch(() => undefined);
    }
  } finally {
    vault.close();
  }
}
