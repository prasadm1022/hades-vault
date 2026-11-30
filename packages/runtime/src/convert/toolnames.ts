import type { ToolSpec } from "@hades/schemas";

/**
 * Our tool names use dots ("fs.read"); Anthropic and OpenAI only accept [A-Za-z0-9_-]. We encode
 * "." as "__" on the way out and decode through a table built from the request's tool list, so a
 * name that already contains "__" is never mis-decoded. Collisions fail loudly.
 */
export class ToolNameCodec {
  private readonly toWire = new Map<string, string>();
  private readonly fromWire = new Map<string, string>();

  constructor(names: Iterable<string> = []) {
    for (const n of names) this.add(n);
  }

  static forTools(tools: readonly ToolSpec[] | undefined): ToolNameCodec {
    return new ToolNameCodec((tools ?? []).map((t) => t.name));
  }

  add(name: string): void {
    if (this.toWire.has(name)) return;
    const wire = name.replace(/\./g, "__");
    const prior = this.fromWire.get(wire);
    if (prior !== undefined && prior !== name) {
      throw new Error(
        `tool name collision on the wire: "${prior}" and "${name}" both encode to "${wire}"`,
      );
    }
    this.toWire.set(name, wire);
    this.fromWire.set(wire, name);
  }

  encode(name: string): string {
    return this.toWire.get(name) ?? name.replace(/\./g, "__");
  }

  /** Names the model invents are returned as-is; the runner rejects tools it did not offer. */
  decode(wire: string): string {
    return this.fromWire.get(wire) ?? wire;
  }
}
