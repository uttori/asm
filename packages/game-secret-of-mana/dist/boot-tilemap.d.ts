import type { AssetFormatContribution } from "@uttori/asm-core/plugin";
/** Both title maps use the same VRAM allocation. The ending loads a different set at tile zero. */
declare const sheets: {
    ending: {
        image: string;
        columns: number;
        tilecount: number;
        firstgid: number;
    }[];
    title: {
        image: string;
        columns: number;
        tilecount: number;
        firstgid: number;
    }[];
};
/** Expand one native map to Tiled JSON with the PNGs that the boot program loads into VRAM. */
export declare function createBootTilemap(bytes: Uint8Array, kind: keyof typeof sheets): {
    type: string;
    version: string;
    orientation: string;
    renderorder: string;
    width: number;
    height: number;
    tilewidth: number;
    tileheight: number;
    infinite: boolean;
    nextlayerid: number;
    nextobjectid: number;
    layers: {
        id: number;
        name: string;
        type: string;
        x: number;
        y: number;
        width: number;
        height: number;
        visible: boolean;
        opacity: number;
        data: number[];
    }[];
    tilesets: {
        image: string;
        columns: number;
        tilecount: number;
        firstgid: number;
        name: string;
        tilewidth: number;
        tileheight: number;
        imagewidth: number;
        imageheight: number;
        margin: number;
        spacing: number;
    }[];
};
/** Keep a physical tile row on each line so an individual map edit is also readable in Git. */
export declare function stringifyBootTilemap(bytes: Uint8Array, kind: keyof typeof sheets): string;
/** Build the native one-byte tile plane. The runtime supplies the separate attribute byte. */
export declare const bootTilemapFormat: AssetFormatContribution;
export {};
//# sourceMappingURL=boot-tilemap.d.ts.map