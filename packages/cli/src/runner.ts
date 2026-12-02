/** Builds the agent runner the CLI and the demo share: one provider, vaultd's gateway, waits on cards. */
import {
  AgentRunner,
  ModelRouter,
  PricingTable,
  ToolRegistry,
  type RegisteredTool,
  type RunEventSink,
  type ScrapePreflight,
} from "@hades/runtime";
import { newId } from "@hades/schemas";
import type { VaultPorts } from "@hades/vaultd";
import type { ProviderChoice } from "./context";

export function buildRunner(o: {
  ports: VaultPorts;
  choice: ProviderChoice;
  tools: RegisteredTool[];
  now: () => Date;
  sink?: RunEventSink;
  /** The site-terms gate (`openScrapeGuard`): asked about every host a fetch or browser call touches. */
  scrapePreflight?: ScrapePreflight;
}): AgentRunner {
  const clock = { now: o.now };
  const pricing = o.choice.pricing ?? PricingTable.default();
  return new AgentRunner({
    models: ModelRouter.single(o.choice.provider, o.choice.model, { clock, pricing }),
    tools: new ToolRegistry(o.tools),
    gateway: o.ports.gateway,
    // With an approval port a run that hits a card waits for the human in the same run, then
    // retries the call with that card. vaultd only honours a card for the run that asked.
    approvals: o.ports.approvals,
    clock,
    ids: { next: (prefix) => newId(prefix, o.now()) },
    pricing,
    ...(o.sink ? { sink: o.sink } : {}),
    ...(o.scrapePreflight ? { scrapePreflight: o.scrapePreflight } : {}),
  });
}
