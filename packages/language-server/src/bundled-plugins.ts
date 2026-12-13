import type { AssemblerPlugin } from "#core/plugin";
import somPlugin from "#game-secret-of-mana";
import plugin65xx from "#plugin-65xx";
import snesPlugin, { SNES_TARGET_ID } from "#plugin-snes";

/** Protocol and indexing processes activate the same explicit host contributions. */
export const bundledProjectOptions = {
  bundledPlugins: new Map<string, AssemblerPlugin>([
    ["secret-of-mana", somPlugin],
    ["snes", snesPlugin],
    ["65xx", plugin65xx],
  ]),
  activateBundledPlugins: true,
  defaults: {
    plugins: [{ module: "snes" }],
    target: SNES_TARGET_ID,
    includePaths: ["./"],
  },
};
