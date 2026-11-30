import { hashArgs, ToolSpec } from "@hades/schemas";
import { z } from "zod";
import type { ConnectorManifest } from "./types";

/** `<connector id>.<operation>`: the name the gateway and the model use. */
export const toolName = (m: Pick<ConnectorManifest, "id">, operation: string): string =>
  `${m.id}.${operation}`;

/** Runtime tool specs for a connector's operations (the model-facing half). */
export function connectorToolSpecs(m: ConnectorManifest): ToolSpec[] {
  return Object.entries(m.operations).map(([op, def]) => {
    const schema = z.toJSONSchema(def.input, { io: "input" }) as Record<string, unknown>;
    delete schema.$schema;
    return ToolSpec.parse({
      name: toolName(m, op),
      description: def.description,
      inputSchema: schema,
      actionClass: def.actionClass,
    });
  });
}

/**
 * What vaultd's catalog needs for each operation (the authoritative half). Connector output is
 * always untrusted. The wiring registers these inside vaultd; a connector cannot register itself.
 */
export function connectorCatalogEntries(m: ConnectorManifest) {
  return Object.entries(m.operations).map(([op, def]) => ({
    name: toolName(m, op),
    actionClass: def.actionClass,
    untrustedOutput: true as const,
  }));
}

/**
 * A stable idempotency key for one logical call: the same run, call id and arguments give the same
 * key, so a retry after a timeout cannot be taken for a new request.
 */
export function deriveIdempotencyKey(c: {
  runId: string;
  callId: string;
  tool: string;
  args: unknown;
}): string {
  return `hv1-${hashArgs(c.tool, { run: c.runId, call: c.callId, args: c.args }).slice(0, 40)}`;
}
