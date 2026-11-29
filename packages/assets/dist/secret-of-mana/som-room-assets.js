/** Editable room records with fixed ROM ownership and a native-data background preview. */
import { invariant as assert, equal, fail } from "../validation.js";
import { composeSomRoom, renderSomRoomComposition } from "./som-room-composition.js";
/** Narrow JSON values to plain objects during room parsing. */
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** Accept any object as a room entity pending field validation elsewhere. */
function isRoomEntity(value) {
    return isRecord(value);
}
/** Accept any object as a room piece pending field validation elsewhere. */
function isRoomPiece(value) {
    return isRecord(value);
}
/** Structural guard for a parsed room preview sidecar envelope. */
function isRoomPreview(value) {
    return (isRecord(value) &&
        value.format === "som.room.preview" &&
        value.version === 1 &&
        isRecord(value.tilesets) &&
        isRecord(value.layouts) &&
        (value.display === undefined || isRecord(value.display)));
}
/** Structural guard for room entities, pieces and triggers arrays. */
function isRoomAsset(value) {
    return (isRecord(value) &&
        Array.isArray(value.entities) &&
        value.entities.every(isRoomEntity) &&
        Array.isArray(value.pieces) &&
        value.pieces.every(isRoomPiece) &&
        Array.isArray(value.triggers) &&
        value.triggers.every((item) => typeof item === "number"));
}
/**
 * Reject truncation rather than silently masking a user's edited field.
 * @param value Field to check.
 * @param maximum Inclusive upper bound.
 * @param name Field name used in the error.
 * @returns The validated integer.
 */
function integer(value, maximum, name) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > maximum) {
        fail(`${name} must be 0..${maximum}.`);
    }
    return value;
}
/** Resolve a physical allocation in the USA ROM. The reader returns a little-endian word at a CPU address. */
export function somRoomSectionExtent(id, section, readWord) {
    integer(id, 0x1ff, "room id");
    // This independent copy ends where the second trigger allocation starts and has no directory slot.
    if (section === "storedTriggers" && id === 0x15a)
        return { address: 0xc889ee, bytes: 18 };
    const directory = { triggers: 0xc84000, assembly: 0xc85000, objects: 0xc87000 }[section];
    assert(directory !== undefined, "Unknown native room allocation.");
    const slot = directory + id * 2;
    const address = 0xc80000 + readWord(slot);
    if (id === 0x1ff) {
        // The word after slot $1FF is unrelated storage. All sixteen terminal entries share these starts.
        const terminal = {
            triggers: [0xc88fa8, 88],
            assembly: [0xc888f7, 247],
            objects: [0xc8e068, 8],
        }[section];
        equal(address, terminal[0], "Unrecognized terminal room allocation.");
        return { address, bytes: terminal[1] };
    }
    let end = 0xc80000 + readWord(slot + 2);
    // Two adjacent directory words straddle a separate table. Only the storage before that table belongs to the room.
    if (section === "assembly" && address < 0xc87000)
        end = Math.min(end, 0xc87000);
    if (section === "triggers" && address < 0xc85000)
        end = Math.min(end, 0xc85000);
    assert(end >= address, "Room section pointers decrease within a bank.");
    return { address, bytes: end - address };
}
/**
 * One room owns three discontiguous sections; shared layouts, graphics and palettes remain references.
 * @param source JSON room records.
 * @returns Validated room.
 */
export function parseRoomAsset(source) {
    equal(source.mediaType, "application/json", "Room source must be JSON.");
    const parsed = JSON.parse(new TextDecoder().decode(source.bytes));
    if (!isRecord(parsed)) {
        fail("Room source must be a JSON object.");
    }
    equal(parsed.format, "som.room");
    equal(parsed.version, 1);
    integer(parsed.id, 0x1ff, "room id");
    assert(Array.isArray(parsed.header) && parsed.header.length === 8, "Room header requires eight bytes.");
    for (const byte of parsed.header) {
        integer(byte, 255, "header byte");
    }
    for (const key of ["entities", "pieces", "triggers"]) {
        assert(Array.isArray(parsed[key]), `Missing room ${key}.`);
    }
    if (!isRoomAsset(parsed)) {
        fail("Room entities, pieces, and triggers must match the room record.");
    }
    if (parsed.assemblyStorage !== undefined) {
        assert(Array.isArray(parsed.assemblyStorage) &&
            parsed.assemblyStorage.length > 0 &&
            parsed.assemblyStorage.every(isRecord) &&
            !parsed.pieces.length, "Stored placement fragments and a playable placement list cannot own the same bytes.");
    }
    if (parsed.storedTriggers !== undefined || parsed.sections?.storedTriggers !== undefined) {
        assert(Array.isArray(parsed.storedTriggers) && parsed.sections?.storedTriggers, "A stored trigger copy requires both its words and its fixed extent.");
    }
    return parsed;
}
/**
 * Parse a captured preview sidecar. Render still checks tileset and layout contents.
 * @param bytes JSON bytes for a `som.room.preview` document.
 * @returns Preview envelope with tileset and layout records.
 */
export function parseRoomPreview(bytes) {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (!isRecord(parsed)) {
        fail("Room preview resource must be a JSON object.");
    }
    equal(parsed.format, "som.room.preview");
    equal(parsed.version, 1);
    if (!isRoomPreview(parsed)) {
        fail("Room preview resource must include tileset and layout records.");
    }
    return parsed;
}
/**
 * Encode whole-byte story predicates with packed inclusive nibbles, without changing their semantics.
 * @param record Story variable and inclusive nibble range.
 * @returns Variable byte and packed minimum/maximum.
 */
function condition(record) {
    const variable = integer(record.variable, 255, "story variable");
    const minimum = integer(record.minimum, 15, "story minimum"), maximum = integer(record.maximum, 15, "story maximum");
    assert(minimum <= maximum, "Story range is reversed.");
    return [variable, (minimum << 4) | maximum];
}
/**
 * Repack one fixed section. Changing record counts or adding layer markers requires relocation,
 * so length changes fail instead of silently overwriting an adjacent room's records.
 * @param room Editable room records.
 * @param section `objects`, `assembly`, or `triggers`.
 * @returns Native bytes for that fixed span.
 */
export function encodeRoomSection(room, section) {
    assert(["objects", "assembly", "triggers"].includes(section) ||
        (section === "storedTriggers" && room.storedTriggers !== undefined), "Unknown or absent room section.");
    const bytes = [];
    if (section === "objects") {
        // Equal adjacent pointers still select a shared display header, but this ID owns no object bytes.
        if (room.sections?.objects?.bytes === 0) {
            const owner = integer(room.sections.objects.ownerRoom, 0x1ff, "shared object owner");
            assert(owner !== room.id && !room.entities.length, "A shared header cannot own entities.");
        }
        else {
            bytes.push(...room.header);
        }
        for (const entity of room.entities) {
            const flags = integer(entity.flags, 255, "entity flags");
            equal(flags & 0x3f, 0, "Only packed entity flags 40/80 are defined.");
            const event = integer(entity.event, 4095, "entity event");
            bytes.push(...condition(entity), integer(entity.x, 127, "entity x") | ((flags & 0x40) << 1), integer(entity.y, 127, "entity y") | (flags & 0x80), integer(entity.orientationAndLayer, 255, "orientation/layer byte"), integer(entity.entity, 255, "entity id"), event & 255, (integer(entity.interaction, 15, "interaction flags") << 4) | (event >>> 8));
        }
    }
    else if (section === "assembly") {
        let layer = 1;
        for (const piece of room.assemblyStorage ?? room.pieces) {
            if ("bytes" in piece) {
                assert(Array.isArray(piece.bytes) &&
                    piece.bytes.length > 0 &&
                    typeof piece.description === "string" &&
                    piece.description.trim().length > 0, "A stored placement fragment requires bytes and a description.");
                for (const byte of piece.bytes)
                    bytes.push(integer(byte, 255, "placement fragment byte"));
                continue;
            }
            if (piece.marker !== undefined) {
                assert(piece.marker === 0xfe || piece.marker === 0xff, "Layer marker must be FE or FF.");
                bytes.push(piece.marker);
                layer = piece.marker - 0xfd;
            }
            // An incomplete donor slice may begin after its layer marker. A playable list always starts on layer one.
            if (piece.marker !== undefined || !room.assemblyStorage) {
                equal(piece.layer, layer, "A layer change requires an explicit marker.");
            }
            else {
                assert(piece.layer === 1 || piece.layer === 2, "Unknown stored placement layer.");
            }
            const predicate = condition(piece);
            assert(predicate[0] < 0xfe, "FE/FF are layer markers, not piece story indexes.");
            const layout = integer(piece.layout, 1023, "layout id");
            assert(layout > 0, "Native layout IDs are one-based.");
            bytes.push(...predicate, layout & 255, (integer(piece.x, 127, "piece x") << 1) | ((layout >>> 8) & 1), (integer(piece.y, 127, "piece y") << 1) | ((layout >>> 9) & 1));
        }
    }
    else {
        const words = section === "storedTriggers" ? room.storedTriggers : room.triggers;
        for (const trigger of words) {
            integer(trigger, 65535, "packed trigger word");
            bytes.push(trigger & 255, trigger >>> 8);
        }
    }
    const owner = room.sections?.[section];
    assert(owner && Number.isInteger(owner.address) && Number.isInteger(owner.bytes), "Missing fixed section ownership.");
    equal(bytes.length, owner.bytes, "Room edit changes its fixed ROM extent; relocation is required.");
    return Uint8Array.from(bytes);
}
/**
 * Validate every section, so an invalid edit cannot hide behind a different include.
 * @param source Serialized editable room records.
 * @param options Selects one of the three fixed ROM spans.
 * @returns Validated native bytes for all spans.
 */
export function convertRoomAsset(source, options) {
    const room = parseRoomAsset(source);
    const outputs = {};
    for (const section of ["objects", "assembly", "triggers"]) {
        outputs[section] = { bytes: encodeRoomSection(room, section) };
    }
    if (room.storedTriggers !== undefined) {
        outputs.storedTriggers = { bytes: encodeRoomSection(room, "storedTriggers") };
    }
    const selected = options.section;
    assert(typeof selected === "string" && Object.hasOwn(outputs, selected), "Select a room section.");
    return { primaryOutput: selected, outputs };
}
/**
 * Validate the selected captured tileset and compose current conditional placements at native scale.
 * @param room Editable room records.
 * @param preview Captured tilesets and layouts.
 * @param [layer] Background layer 1, 2, or both when omitted.
 * @param [story] Story-variable overrides.
 * @returns Native-scale preview.
 */
export function renderRoomAsset(room, preview, { layer, story } = {}) {
    if (layer !== undefined && layer !== 1 && layer !== 2) {
        throw new Error("Preview layer must be 1 or 2.");
    }
    const composition = composeSomRoom(room, preview, story);
    return {
        ...renderSomRoomComposition(composition, layer),
        tileset: composition.tileset,
        activePieces: composition.activePieces.map((piece) => piece.layout),
        limitation: composition.limitation,
    };
}
//# sourceMappingURL=som-room-assets.js.map