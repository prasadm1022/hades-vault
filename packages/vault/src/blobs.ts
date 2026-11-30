/**
 * Encrypted, content-addressed blob store under `<dir>/blobs/<aa>/<rest>`.
 *
 * Address = hex HMAC-SHA256(artifacts/blob-address key, plaintext). Keyed, so someone holding
 * the files cannot test whether a blob equals content they know (a plain hash would let them).
 * File = "HVB1" || AES-256-GCM envelope, with AAD = "hades-vault/v1/blob/" + address, so a file
 * renamed to a different address fails. Every read decrypts and recomputes the HMAC.
 * Garbage collection is mark-and-sweep: the caller passes the set of live addresses.
 */
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { aeadDecrypt, aeadEncrypt, constantTimeEqual, hmacSha256 } from "./crypto";
import { VaultError } from "./errors";
import { atomicWriteFile, ensureDir, removeStaleTemps, type AtomicWriteHooks } from "./fsutil";
import type { KeyRing } from "./keystore";

export const BLOB_MAGIC = Buffer.from("HVB1");
const ADDRESS_RE = /^[a-f0-9]{64}$/;

export type BlobAddress = string;

export class BlobStore {
  readonly root: string;
  readonly #keys: KeyRing;
  /** Test seam for crash simulation. */
  hooks: AtomicWriteHooks = {};

  constructor(root: string, keys: KeyRing) {
    this.root = root;
    this.#keys = keys;
    ensureDir(root);
  }

  static isAddress(s: string): boolean {
    return ADDRESS_RE.test(s);
  }

  #path(address: BlobAddress): string {
    if (!ADDRESS_RE.test(address)) throw new VaultError("INVALID", "not a blob address");
    return join(this.root, address.slice(0, 2), address.slice(2));
  }

  #address(plaintext: Uint8Array): BlobAddress {
    return hmacSha256(this.#keys.key("artifacts", "blob-address"), plaintext).toString("hex");
  }

  /** Stores the content and returns its address. Storing the same content twice is a no-op. */
  put(content: Uint8Array | string): BlobAddress {
    const plain = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    const address = this.#address(plain);
    const path = this.#path(address);
    if (existsSync(path)) return address; // Dedupe. A damaged existing copy is caught on read.
    const env = aeadEncrypt(
      this.#keys.key("artifacts", "blob-encryption"),
      plain,
      `hades-vault/v1/blob/${address}`,
    );
    ensureDir(join(this.root, address.slice(0, 2)));
    atomicWriteFile(path, Buffer.concat([BLOB_MAGIC, env]), { mode: 0o600, hooks: this.hooks });
    return address;
  }

  has(address: BlobAddress): boolean {
    return existsSync(this.#path(address));
  }

  /** Decrypts and verifies the content against its address. Throws INTEGRITY on any mismatch. */
  get(address: BlobAddress): Buffer {
    const path = this.#path(address);
    let file: Buffer;
    try {
      file = readFileSync(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        throw new VaultError("NOT_FOUND", "no blob at this address");
      }
      throw e;
    }
    if (file.byteLength < BLOB_MAGIC.byteLength || !file.subarray(0, 4).equals(BLOB_MAGIC)) {
      throw new VaultError("INTEGRITY", "blob file has a bad header");
    }
    const plain = aeadDecrypt(
      this.#keys.key("artifacts", "blob-encryption"),
      file.subarray(4),
      `hades-vault/v1/blob/${address}`,
    );
    if (
      !constantTimeEqual(Buffer.from(address, "utf8"), Buffer.from(this.#address(plain), "utf8"))
    ) {
      // Unreachable without the key, but checked anyway: the address is the content's identity.
      throw new VaultError("INTEGRITY", "blob content does not match its address");
    }
    return plain;
  }

  delete(address: BlobAddress): boolean {
    const path = this.#path(address);
    if (!existsSync(path)) return false;
    rmSync(path, { force: true });
    return true;
  }

  /** Every stored address. Files that do not look like blobs are skipped. */
  *list(): Generator<BlobAddress> {
    if (!existsSync(this.root)) return;
    for (const pre of readdirSync(this.root)) {
      if (!/^[a-f0-9]{2}$/.test(pre)) continue;
      const sub = join(this.root, pre);
      if (!statSync(sub).isDirectory()) continue;
      for (const rest of readdirSync(sub)) {
        const a = pre + rest;
        if (ADDRESS_RE.test(a)) yield a;
      }
    }
  }

  /** Removes temp files left by an interrupted write. Run on open. */
  recover(): number {
    let n = 0;
    if (!existsSync(this.root)) return 0;
    for (const pre of readdirSync(this.root)) {
      const sub = join(this.root, pre);
      if (/^[a-f0-9]{2}$/.test(pre) && statSync(sub).isDirectory()) n += removeStaleTemps(sub);
    }
    return n;
  }

  /**
   * Mark-and-sweep: deletes every blob whose address is not in `live`, plus stale temp files.
   * The caller must pass the complete live set (for example every address its tables reference).
   */
  gc(live: Iterable<BlobAddress>): { removed: BlobAddress[]; kept: number; temps: number } {
    const keep = new Set<string>();
    for (const a of live) {
      if (!ADDRESS_RE.test(a)) throw new VaultError("INVALID", "live set contains a non-address");
      keep.add(a);
    }
    const temps = this.recover();
    const removed: BlobAddress[] = [];
    let kept = 0;
    for (const a of [...this.list()]) {
      if (keep.has(a)) kept++;
      else {
        this.delete(a);
        removed.push(a);
      }
    }
    return { removed, kept, temps };
  }
}
