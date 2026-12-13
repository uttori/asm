import { type SourceGenerationOptions } from "#disassembler/source-project";
/** Git-tracked declaration of the original inputs used to regenerate a source project. */
export interface GenerationRecipe {
    /** Recipe discriminator supplied by the selected source target. */
    readonly format: string;
    /** Version of the on-disk recipe envelope. */
    readonly version: 1;
    /** Declared project source root. Recipe paths are relative to this root. */
    readonly sourceRoot: string;
    /** Files to archive and pass to the generator in declaration order. */
    readonly recipes: readonly string[];
    /** Repository-relative asset paths with immutable content identities. */
    readonly pristineAssets: SourceGenerationOptions["pristineAssets"];
    /** Reviewed exceptions for withdrawing code compared with the previous generation. */
    readonly codeWithdrawals?: SourceGenerationOptions["codeWithdrawals"];
}
/** Reserved repository-relative location of the tracked recipe. */
export declare const SOURCE_GENERATION_RECIPE_FILE = ".uttori/generation-inputs.json";
/** Check declarations without reading ROM bytes or resolving immutable Git objects. */
export declare function assertGenerationRecipe(value: unknown, sourceRoots: readonly string[], expectedFormat: string): asserts value is GenerationRecipe;
//# sourceMappingURL=generation-recipe.d.ts.map