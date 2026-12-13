import { type LinkTargetPolicy, type AddressedAssemblySection } from "#core";
import type { TargetFactoryContext } from "#core/plugin";
/** Source mapper/checksum directives seed a recipe; sections themselves remain fully relocatable. */
export declare function createSnesSourceLinkRecipe(context: TargetFactoryContext, sections: readonly AddressedAssemblySection[]): {
    targetOptions?: Readonly<Record<string, unknown>>;
    assumptions?: readonly import("../../../core/src/linker.ts").LinkAssumption[];
    assertions?: readonly import("../../../core/src/linker.ts").LinkAssertion[];
    target: string;
    regions: readonly import("#core").LinkMemoryRegion[];
    placements: readonly import("#core").LinkSectionPlacement[];
    symbols?: readonly import("#core").LinkRecipeSymbol[];
    checksumPolicy: "preserve" | "recompute";
};
/** Existing mapper/checksum implementations are reused by the linker; container headers stay outside ROM arithmetic. */
export declare function createSnesLinkTarget(): LinkTargetPolicy;
//# sourceMappingURL=link-target.d.ts.map