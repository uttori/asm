import fs from "node:fs";

import { assemblerAstInventory } from "../../../../scripts/assembler-ast-inventory.js";
import { test } from "../../../../tests/ava-helper.js";
import { create65xxAssemblerEnvironment } from "../../../plugin-65xx/src/index.js";
import { createSnesAssemblerEnvironment } from "../../../plugin-snes/src/index.js";
import { Assembler } from "../../src/assembler.js";

test("AST ledger enumerates every registered target, CPU, directive and alias without workload inference", async (t) => {
  const ledger = await assemblerAstInventory();
  const byKey = new Map(ledger.rows.map((row) => [row.key, row]));
  t.is(byKey.size, ledger.rows.length);
  t.is(ledger.consumers, ledger.rows.length);
  t.is(
    ledger.supportedForms,
    ledger.rows.reduce((total, row) => total + row.supportedForms.length, 0),
  );

  // Check the live registries independently so an omitted target, CPU or alias fails
  // even when the inventory's own counts are internally consistent.
  const targets = new Set<string>();
  let addressingForms = 0;
  for (const environment of [
    await create65xxAssemblerEnvironment(),
    await createSnesAssemblerEnvironment(),
  ]) {
    for (const { id } of environment.getTargetSummaries()) {
      targets.add(id);
      const target = environment.getTarget(id)!;
      const prefix = `${target.syntaxProfile?.id ?? "native"}/${id}`;
      const catalog = environment.getToolingCatalog(id);
      for (const arch of catalog.getArchitectures()) {
        const instructions = catalog.getInstructions(arch.id);
        const key = `${prefix}/instruction/${arch.id}`;
        t.deepEqual(byKey.get(key)?.supportedForms, instructions, key);
        for (const instruction of instructions) {
          addressingForms += instruction.modes.length;
        }
      }
      for (const setId of target.directiveSets) {
        for (const directive of environment.getDirectiveSet(setId)!.directives) {
          const key = `${prefix}/plugin-directive/${directive.id}`;
          t.deepEqual(byKey.get(key)?.supportedForms, directive.keywords, key);
        }
      }
      const core = byKey.get(`${prefix}/core-directive/DirectiveRegistry`);
      t.deepEqual(core?.supportedForms, catalog.getDirectives(), id);
      const assembler = new Assembler({ environment, target: id });
      t.teardown(() => assembler.dispose());
      t.deepEqual(
        core?.registeredContributions?.map(({ keyword }) => keyword),
        [...assembler.directiveRegistry.handlers.keys()].toSorted(),
        id,
      );
    }
  }
  t.deepEqual(new Set(ledger.rows.map((row) => row.target)), targets);
  t.is(ledger.instructionAddressingForms, addressingForms);
  for (const row of ledger.rows) {
    t.true(fs.existsSync(row.sourceLocation), row.key);
    for (const fixture of [...row.positiveFixtures, ...row.negativeFixtures]) {
      t.true(fs.existsSync(fixture), fixture);
    }
    t.truthy(row.owner);
    t.regex(row.retirementMilestone, /^B\d+$/);
  }
});
