import { describe, expect, it } from "vitest";
import * as api from "../src";

/*
 * The public surface of @hades/skills. Other packages import only from the package root, so a
 * change here is a contract change: update this list on purpose, and the README with it.
 */
const PUBLIC_VALUES = [
  // codec
  "isSpdxExpression",
  "MAX_FRONT_MATTER_BYTES",
  "parseSkillMd",
  "serializeSkillMd",
  "validateManifest",
  // files and content hash
  "computeContentHash",
  "contentHashOfDir",
  "DEFAULT_LIMITS",
  "loadSkillDir",
  "loadSkillFromFiles",
  "readSkillFiles",
  "SIGNATURE_FILE",
  "SKILL_FILE",
  // scanner
  "DEFAULT_SCAN_POLICY",
  "frontMatterLineCount",
  "RULE_IDS",
  "ScanPolicy",
  "scanSkill",
  "SEVERITIES",
  // signing and revocation
  "keyIdFor",
  "Keyring",
  "KeyRole",
  "parseSignatureFile",
  "RevocationEntry",
  "RevocationList",
  "RevocationListBody",
  "roleMaySignFor",
  "serializeSignature",
  "SIGNATURE_REQUIRED_LEVELS",
  "SignedRevocationList",
  "signRevocationList",
  "signSkill",
  "SkillSignature",
  "verifySkill",
  // registry
  "LEVEL_ORDER",
  "levelRank",
  "SkillRegistry",
  // loader and router
  "grantLayer",
  "SkillLibrary",
  "tokenize",
  // evaluation
  "completeWith",
  "EvalCase",
  "EvalCheck",
  "EvalSuite",
  "runSkillEval",
  "skillSystemPrompt",
  // errors
  "SkillError",
];

describe("public API", () => {
  it("exports exactly the documented values", () => {
    expect(Object.keys(api).sort()).toEqual([...PUBLIC_VALUES].sort());
  });

  it("exports nothing that generates keys", () => {
    // Signing takes a key from the caller; nothing here makes or stores one.
    for (const name of Object.keys(api)) expect(name).not.toMatch(/generate|createKey|newKey/i);
  });
});
