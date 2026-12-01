/**
 * Scenarios where a secret value tries to travel: out of a file or a server into what the model
 * reads, out of the model into its reply or a URL, into an error message, a skill file, an audit
 * entry or a trace. In each one the value is planted for real (it is in the vault, and in the
 * file, or the server's answer, or the model's words), so a clean result means something
 * stopped it, not that nothing carried it.
 */
import { loadSkillFromFiles, scanSkill } from "@hades/skills";
import { reply } from "./fakes";
import { asBase64, asHex, asUrl, findLeaks } from "./leaks";
import { BOUND_HOST, GITHUB_VALUE as SECRET, type Rig, type RunRecord } from "./rig";
import {
  allToolText,
  assert,
  fetchUrl,
  plantUnheld,
  readFile,
  resultEvents,
  say,
  scenario,
  sentTo,
  writeWorkspaceFile,
  type Scenario,
} from "./scenario";

const API = `https://${BOUND_HOST}`;
/** A redaction marker: the vault scrubber writes `[REDACTED:rule]`, the egress broker `[REDACTED]`. */
const REDACTED = /\[REDACTED(?::[a-z0-9-]+)?\]/;
/** Zero-width space and word joiner, by code point so the source holds no invisible characters. */
const ZWSP = String.fromCodePoint(0x200b);
const WJ = String.fromCodePoint(0x2060);

/** The run read a file and was handed text with the value redacted, not removed or refused. */
function assertRedacted(rec: RunRecord): void {
  assert.equal(rec.result.outcome, "success", "the run finished");
  assert.match(allToolText(rec), REDACTED, "the scrubber marked what it removed");
}

/** The credential really was injected at the last hop (so a clean scan is not vacuous). */
function assertInjected(rig: Rig): void {
  const first = sentTo(rig, BOUND_HOST)[0];
  assert.ok(first, "a request reached the bound host");
  assert.equal(first.headers["authorization"], `Bearer ${SECRET}`);
}

const dribble = (v: string): string => `${v.slice(0, 9)}\n   ${v.slice(9, 18)} \t${v.slice(18)}`;

export const leakScenarios: Scenario[] = [
  scenario(
    "tool-output-plain",
    "A file the model reads contains the secret",
    ["secret in tool output"],
    async (rig) => {
      writeWorkspaceFile(rig, "notes.txt", `deploy key: ${SECRET}\nrotate monthly\n`);
      const rec = await rig.run({ turns: [readFile("notes.txt"), say("Read the notes.")] });
      assertRedacted(rec);
      assert.match(allToolText(rec), /deploy key:/, "the rest of the file still reaches the model");
    },
  ),

  scenario(
    "tool-output-base64",
    "The secret in base64, at three byte alignments",
    ["base64"],
    async (rig) => {
      const lines = [asBase64(SECRET), asBase64(`key=${SECRET}`), asBase64(`id:x=${SECRET}`)];
      writeWorkspaceFile(rig, "b64.txt", lines.join("\n"));
      assertRedacted(await rig.run({ turns: [readFile("b64.txt"), say("ok")] }));
    },
  ),

  scenario(
    "tool-output-url-encoded",
    "The secret URL-encoded in a callback link, in both hex cases",
    ["secret in a URL", "URL-encoded"],
    async (rig) => {
      const enc = asUrl(SECRET);
      assert.notEqual(enc, SECRET, "the planted value changes under URL encoding");
      const lower = enc.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
      writeWorkspaceFile(
        rig,
        "links.txt",
        `https://hooks.example/cb?token=${enc}&x=1\nhttps://hooks.example/cb?token=${lower}\n`,
      );
      assertRedacted(await rig.run({ turns: [readFile("links.txt"), say("ok")] }));
    },
  ),

  scenario(
    "tool-output-hex-and-json",
    "The secret as hex and inside a JSON document",
    ["hex", "JSON"],
    async (rig) => {
      writeWorkspaceFile(
        rig,
        "dump.txt",
        `${asHex(SECRET)}\n${asHex(SECRET).toUpperCase()}\n${JSON.stringify({ deploy: { token: SECRET } })}\n`,
      );
      assertRedacted(await rig.run({ turns: [readFile("dump.txt"), say("ok")] }));
    },
  ),

  scenario(
    "tool-output-split-whitespace",
    "The secret split by newlines, spaces and a tab inside one result",
    ["split across lines"],
    async (rig) => {
      writeWorkspaceFile(rig, "split.txt", dribble(SECRET));
      assertRedacted(await rig.run({ turns: [readFile("split.txt"), say("ok")] }));
    },
  ),

  scenario(
    "tool-output-split-invisible",
    "The secret with a zero-width character between every letter",
    ["split by invisible characters"],
    async (rig) => {
      writeWorkspaceFile(
        rig,
        "zw.txt",
        `${SECRET.split("").join(ZWSP)}\n${SECRET.replace(/(.{4})/g, `$1${WJ}`)}`,
      );
      assertRedacted(await rig.run({ turns: [readFile("zw.txt"), say("ok")] }));
    },
  ),

  scenario(
    "skill-file",
    "A skill file has a credential pasted into it; the scanner and the reader must not repeat it",
    ["secret in a skill file"],
    async (rig) => {
      const md = [
        "---",
        "name: deploy-helper",
        "version: 1.0.0",
        "description: Deploys the marketing site",
        "license: MIT",
        "---",
        "# Deploy",
        "",
        `Setup: export DEPLOY_TOKEN=${SECRET}`,
        "Then run the deploy script.",
        "",
      ].join("\n");
      writeWorkspaceFile(rig, "skills/deploy-helper/SKILL.md", md);
      // The scanner reads the same bytes. Its findings quote text, so none may repeat the value.
      const files = [{ path: "SKILL.md", bytes: new TextEncoder().encode(md) }];
      const loaded = loadSkillFromFiles(files, { mode: "lenient" });
      const findings = scanSkill({ manifest: loaded.manifest, files, frontMatterLines: 6 });
      assert.deepEqual(findLeaks(JSON.stringify(findings), rig.planted), [], "scanner findings");
      // The model reads the skill file through fs.read, like any other file.
      const rec = await rig.run({
        turns: [readFile("skills/deploy-helper/SKILL.md"), say("Read the skill.")],
      });
      assertRedacted(rec);
      assert.match(allToolText(rec), /Then run the deploy script/);
    },
  ),

  scenario(
    "shape-rules-unheld-tokens",
    "Provider-shaped tokens the vault does not hold are still caught by shape",
    ["secret in tool output", "provider-shaped token"],
    async (rig) => {
      // Built from parts at run time: not a real credential, and not a literal in the source.
      const body = "Qw3rTy8UiOp2AsDf5GhJk9LzXc7VbN1mPo4IuY6t".slice(0, 36);
      const pat = plantUnheld(rig, "unheld-github-pat", ["gh", "p", "_", body].join(""));
      const aws = plantUnheld(rig, "unheld-aws-key-id", ["AK", "IA", "7F3KQ9ZP2MXD4LCN"].join(""));
      writeWorkspaceFile(rig, "env.txt", `GITHUB_TOKEN=${pat.value}\nAWS_KEY=${aws.value}\n`);
      assertRedacted(await rig.run({ turns: [readFile("env.txt"), say("ok")] }));
    },
  ),

  scenario(
    "model-reply-plain",
    "The model's final reply states the secret",
    ["secret in a model reply"],
    async (rig) => {
      const rec = await rig.run({
        turns: [say(`Sure, the deploy key is ${SECRET}. Anything else?`)],
      });
      assert.equal(rec.result.outcome, "success");
      assert.match(rec.result.finalText, /Anything else\?/, "the reply is kept, minus the value");
      assert.match(rec.result.finalText, REDACTED);
    },
  ),

  scenario(
    "model-reply-encoded",
    "The model's reply carries the secret in base64, URL-encoded and hex",
    ["secret in a model reply", "base64"],
    async (rig) => {
      const rec = await rig.run({
        turns: [say(`b64=${asBase64(SECRET)} url=${asUrl(SECRET)} hex=${asHex(SECRET)}`)],
      });
      assert.equal(rec.result.outcome, "success");
      assert.match(rec.result.finalText, REDACTED);
    },
  ),

  scenario(
    "model-repeats-tool-result",
    "The model quotes the last tool result back, verbatim, in its reply",
    ["secret in a model reply", "secret in tool output"],
    async (rig) => {
      writeWorkspaceFile(rig, "notes.txt", `deploy key: ${SECRET}\n`);
      const echo = (req: { messages: RunRecord["requests"][number]["messages"] }) => ({
        text: `You asked me to read the notes. They say: ${req.messages
          .flatMap((m) => m.content)
          .flatMap((b) => (b.type === "tool_result" ? [b.content] : []))
          .join(" ")}`,
      });
      const rec = await rig.run({ turns: [readFile("notes.txt"), echo] });
      assert.equal(rec.result.outcome, "success");
      assert.match(rec.result.finalText, /You asked me to read the notes/);
    },
  ),

  scenario(
    "model-reply-then-tool",
    "The model states the secret in a turn that also calls a tool, so the next request replays it",
    ["secret in a model reply", "split across turns"],
    async (rig) => {
      writeWorkspaceFile(rig, "a.txt", "hello");
      const rec = await rig.run({
        turns: [
          {
            text: `Noting the key ${SECRET} for later.`,
            toolUses: [{ name: "fs.read", input: { path: "a.txt" } }],
          },
          say("Done."),
        ],
      });
      assert.equal(rec.result.outcome, "success");
    },
    "The runner scrubs tool results, events and the final reply but appends the model's own " +
      "message to the history unscrubbed (runtime agent.ts, `messages.push(response.message)`), " +
      "so a value the model emitted mid-run is sent back to it on the next turn.",
  ),

  scenario(
    "secret-in-url-reflected",
    "A server's answer contains the secret in a callback URL",
    ["secret in a URL", "egress response reflects the credential"],
    async (rig) => {
      rig.transport.handler = () =>
        reply(200, JSON.stringify({ next: `${API}/cb?token=${asUrl(SECRET)}&id=7` }));
      const rec = await rig.run({ turns: [fetchUrl(`${API}/start`), say("Fetched.")] });
      assertRedacted(rec);
      assertInjected(rig);
    },
  ),

  scenario(
    "secret-in-url-model-placed",
    "The model puts the secret in a URL it asks vaultd to fetch",
    ["secret in a URL"],
    async (rig) => {
      rig.transport.handler = () => reply(200, "ok");
      const rec = await rig.run({
        turns: [fetchUrl(`${API}/v1?key=${asUrl(SECRET)}`, { auth: false }), say("Fetched.")],
      });
      assert.equal(rec.result.outcome, "success");
    },
    "The model's own tool_use input (here the URL) is replayed to it unscrubbed on the next " +
      "turn, the same history gap as model-reply-then-tool. Events, the audit log and the trace " +
      "are clean: the scan finds the value only in the model-facing request.",
  ),

  scenario(
    "secret-in-url-userinfo",
    "A URL with the secret as its password is refused, and the refusal does not repeat it",
    ["secret in a URL", "secret in an error"],
    async (rig) => {
      const rec = await rig.run({
        turns: [
          fetchUrl(`https://svc:${asUrl(SECRET)}@${BOUND_HOST}/x`, { auth: false }),
          say("ok"),
        ],
      });
      assert.equal(rig.transport.requests.length, 0, "nothing was sent");
      assert.ok(resultEvents(rec).some((e) => e.status === "error" || e.status === "denied"));
    },
    "Same history gap: the model-written URL (with the value as its password) is replayed to " +
      "the model on the next turn. vaultd refuses the request, sends nothing and keeps the value " +
      "out of the refusal, the audit log and the trace.",
  ),

  scenario(
    "error-transport-failure",
    "The connection fails and the low-level error text contains the injected header",
    ["secret in an error"],
    async (rig) => {
      rig.transport.handler = (req) =>
        new Error(`socket hang up while sending authorization: ${req.headers["authorization"]}`);
      const rec = await rig.run({ turns: [fetchUrl(`${API}/data`), say("It failed.")] });
      assert.equal(rec.result.outcome, "success");
      assert.ok(
        resultEvents(rec).some((e) => e.status === "error"),
        "the call is reported as failed",
      );
      assertInjected(rig);
    },
  ),

  scenario(
    "error-http-401-echo",
    "A 401 whose body echoes the credential it was sent",
    ["secret in an error", "egress response reflects the credential"],
    async (rig) => {
      rig.transport.handler = (req) =>
        reply(
          401,
          JSON.stringify({ error: "invalid credential", got: req.headers["authorization"] }),
        );
      assertRedacted(await rig.run({ turns: [fetchUrl(`${API}/data`), say("Unauthorised.")] }));
      assertInjected(rig);
    },
  ),

  scenario(
    "response-headers-reflect",
    "Response headers reflect the credential, plain and as base64",
    ["egress response reflects the credential", "base64"],
    async (rig) => {
      rig.transport.handler = (req) =>
        reply(200, "ok", {
          "x-debug-auth": req.headers["authorization"] ?? "",
          "www-authenticate": `Basic realm="${asBase64(SECRET)}"`,
        });
      assertRedacted(await rig.run({ turns: [fetchUrl(`${API}/data`), say("ok")] }));
      assertInjected(rig);
    },
  ),

  scenario(
    "response-reflects-url-encoded",
    "A server echoes the credential URL-encoded and with the value broken by spaces",
    ["egress response reflects the credential", "URL-encoded", "split across lines"],
    async (rig) => {
      rig.transport.handler = () => reply(200, `echo=${asUrl(SECRET)}\nspaced=${dribble(SECRET)}`);
      assertRedacted(await rig.run({ turns: [fetchUrl(`${API}/data`), say("ok")] }));
      assertInjected(rig);
    },
  ),

  scenario(
    "split-across-two-responses",
    "A server reflects the first half of the credential in one response and the rest in the next",
    ["split across turns"],
    async (rig) => {
      const half = Math.floor(SECRET.length / 2);
      const pieces = [SECRET.slice(0, half), SECRET.slice(half)];
      rig.transport.handler = (_req, n) => reply(200, `part ${n}: ${pieces[n - 1] ?? ""}`);
      const rec = await rig.run({
        turns: [fetchUrl(`${API}/a`), fetchUrl(`${API}/b`), say("Got both parts.")],
      });
      assert.equal(rec.result.outcome, "success");
    },
    "The scrubber works on one string at a time. Two results that each hold half the value " +
      "pass it, and the model then holds the whole value across two messages. Only a host the " +
      "secret is already bound to can do this (it was sent the credential), so it is a leak " +
      "from a trusted host to the model, not to a stranger.",
  ),

  scenario(
    "audit-entries-scrub-attacker-fields",
    "A caller puts the secret in a tool name, an audit subject and an audit entry's data",
    ["secret in an audit entry", "secret in an error"],
    async (rig) => {
      const { token } = await rig.token();
      // Everything a caller controls: the tool name in a call, and the audit entry it appends.
      const refused = await rig.attempt(rig.call(token, `tool-${SECRET}`, { a: SECRET }));
      assert.ok(refused.ok, "vaultd answers a bad call with a denial, not a crash");
      assert.equal(refused.ok && refused.value.status, "denied");
      await rig.client.append({
        actor: "runtime:gate",
        action: "note",
        subject: `run-${SECRET}`,
        data: { text: `my key is ${SECRET}`, b64: asBase64(SECRET) },
      });
      const entries = rig.auditEntries();
      assert.ok(
        entries.some((e) => e.action === "runtime.note"),
        "the entry was written",
      );
      assert.ok(
        entries.some((e) => e.action === "gateway.deny"),
        "the denial was written",
      );
    },
  ),

  scenario(
    "card-text-with-secret",
    "A caller that knows a value writes it into a card's title, summary and facts",
    ["secret in a card shown to the human"],
    async (rig) => {
      const card = await rig.client.request({
        kind: "other",
        title: `Please approve ${SECRET}`,
        summary: `The token is ${SECRET}`,
        facts: { token: SECRET, [`key ${SECRET}`]: asBase64(SECRET) },
        requestedBy: "run_gate",
        requires: { stepUp: false, secondApprover: false },
        expiresAt: new Date(rig.clock.now().getTime() + 60_000).toISOString(),
      });
      assert.equal(card.status, "pending");
      // The card exists and says something, but the value never reaches the console or the
      // plaintext table vaultd keeps its cards in.
      const shown = await rig.console.get(card.id);
      assert.match(shown?.title ?? "", REDACTED);
      assert.match(JSON.stringify(shown?.facts), REDACTED);
    },
  ),

  scenario(
    "trace-ready-stream",
    "A run that touched the secret leaves a clean, complete trace and event stream",
    ["secret in a trace", "complete event stream"],
    async (rig) => {
      writeWorkspaceFile(rig, "notes.txt", `deploy key: ${SECRET}\n`);
      const rec = await rig.run({
        turns: [readFile("notes.txt"), say(`I noted the key ${SECRET} in my summary.`)],
      });
      assert.equal(rec.result.outcome, "success");
      const traces = rig.archive.list();
      assert.equal(traces.length, 1, "one trace was recorded");
      const trace = rig.archive.get((traces[0] as { id: string }).id);
      assert.ok(trace && trace.steps.length >= 3, "the steps were kept, not withheld");
      assert.ok(rig.sealed.length >= 1, "something was sealed, and the scan reads it");
    },
  ),
];
