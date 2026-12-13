import { type InitializeSourceOptions } from "#disassembler/source-project";
/** Verify a complete cartridge in staging before adding an editable Git project beside original inputs. */
export declare function initializeNesSourceProject(options: InitializeSourceOptions): Promise<{
    directory: string;
    entrySource: string;
    generation: string;
    verification: import("#disassembler/source-project").SourceBuildVerification;
    analysis: {
        status: "complete" | "incomplete";
        instructions: number;
        incompleteReasons: readonly import("#disassembler").StaticAnalysisIncompleteReason[];
    };
}>;
//# sourceMappingURL=source-initialize.d.ts.map