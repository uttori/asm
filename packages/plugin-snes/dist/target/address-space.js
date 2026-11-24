/** Default 1 MiB ROM windows for $00–3F and $80–BF. The intervening banks do not select ROM. */
export const DEFAULT_SA1_BANKS = [0, 0x100000, -1, -1, 0x200000, 0x300000, -1, -1];
/** Existing SNES mapper behavior expressed through the target contract. */
export const snesRomAddressSpace = {
    name: "snes-rom",
    addressWidth: 24,
    defaultOrigin: 0x008000,
    unmappedWriteBehavior: "allow",
    normalizeForWrite(address) {
        return address | 0;
    },
    advance(address, amount, context) {
        const prefix = address & 0xff000000;
        const logicalAddress = address & 0xffffff;
        const newAddress = logicalAddress + amount;
        // Asar: with `check bankcross on` (the default), pc() is linear, including
        // one-past-end $xxFFFF → $xy0000. Wrapping to $xy8000 only happens when
        // bankcross is off (see asar's bankcross test / `print pc` after $80FFFF).
        if ((logicalAddress & 0xff0000) !== (newAddress & 0xff0000)) {
            const wrapOnBankCross = context.bankCrossCheckMode !== "full" && context.bankCrossCheckMode !== "half";
            switch (context.mapper) {
                case "lorom":
                    if (wrapOnBankCross) {
                        return prefix | (newAddress & 0xff0000) | ((newAddress & 0xffff) + 0x8000);
                    }
                    return prefix | newAddress;
                case "hirom":
                case "exhirom":
                case "sfxrom":
                case "sa1rom":
                    if (wrapOnBankCross && (logicalAddress & 0x400000) === 0) {
                        return prefix | (newAddress & 0xff0000) | ((newAddress & 0xffff) + 0x8000);
                    }
                    return prefix | newAddress;
                case "exlorom":
                case "bigsa1rom": {
                    if (!wrapOnBankCross) {
                        return prefix | newAddress;
                    }
                    const offset = this.toOutputOffset(logicalAddress, context);
                    const mapped = offset < 0 ? -1 : this.fromOutputOffset(offset + amount, context);
                    return mapped < 0 ? -1 : prefix | mapped;
                }
                case "norom":
                    return prefix | newAddress;
                default:
                    throw new Error(`Unknown mapper type: ${context.mapper}`);
            }
        }
        return prefix | newAddress;
    },
    /**
     * CPU bus → ROM file offset. Returns `-1` for WRAM, SRAM, or unmapped holes.
     * Formulas match Asar's `snestopc` (not a hardware bus trace).
     *
     * @param address The address to convert.
     * @param context The address space context.
     * @returns The output offset.
     */
    toOutputOffset(address, context) {
        if (address < 0 || address > 0xffffff) {
            return -1;
        }
        if (context.mapper === "lorom") {
            // $7E/7F WRAM, $00-3F/$80-BF low 32K (system), $70-7D SRAM - not ROM.
            if ((address & 0xfe0000) === 0x7e0000 ||
                (address & 0x408000) === 0x000000 ||
                (address & 0x708000) === 0x700000) {
                return -1;
            }
            // 32 KiB banks: drop A15, pack A22-16 into file bits 21-15.
            return ((address & 0x7f0000) >> 1) | (address & 0x7fff);
        }
        if (context.mapper === "hirom") {
            if ((address & 0xfe0000) === 0x7e0000 || (address & 0x408000) === 0x000000) {
                return -1;
            }
            // 64 KiB banks in $C0-$FF / mirrored $40-$7D. File offset is A21-0.
            return address & 0x3fffff;
        }
        if (context.mapper === "exlorom") {
            if ((address & 0xf00000) === 0x700000 || (address & 0x408000) === 0x000000) {
                return -1;
            }
            // LoROM packing. $00-$7F image sits at +$400000 so $80-$FF is the low 4 MiB.
            const mapped = ((address & 0x7f0000) >> 1) | (address & 0x7fff);
            return address & 0x800000 ? mapped : mapped + 0x400000;
        }
        if (context.mapper === "exhirom") {
            if ((address & 0xfe0000) === 0x7e0000 || (address & 0x408000) === 0x000000) {
                return -1;
            }
            // Fast HiROM ($80+) is the low 4 MiB. Slow ($00-$7D) is the high 4 MiB.
            return (address & 0x800000) === 0 ? (address & 0x3fffff) | 0x400000 : address & 0x3fffff;
        }
        if (context.mapper === "sfxrom") {
            // Super FX: $60-$7D GSU RAM, $80+ unused, low 32K system - unmapped.
            if ((address & 0x600000) === 0x600000 ||
                (address & 0x408000) === 0x000000 ||
                (address & 0x800000) === 0x800000) {
                return -1;
            }
            return address & 0x400000
                ? address & 0x3fffff
                : ((address & 0x7f0000) >> 1) | (address & 0x7fff);
        }
        if (context.mapper === "sa1rom") {
            // LoROM window $xx8000 uses sa1banks[A23-21]. HiROM $C0-$CF uses banks 0/1/4/5.
            if ((address & 0x408000) === 0x008000) {
                return (context.sa1banks[(address & 0xe00000) >> 21] |
                    ((address & 0x1f0000) >> 1) |
                    (address & 0x007fff));
            }
            if ((address & 0xc00000) === 0xc00000) {
                return (context.sa1banks[((address & 0x100000) >> 20) | ((address & 0x200000) >> 19)] |
                    (address & 0x0fffff));
            }
            return -1;
        }
        if (context.mapper === "bigsa1rom") {
            if ((address & 0xc00000) === 0xc00000) {
                return (address & 0x3fffff) | 0x400000;
            }
            if ((address & 0xc00000) === 0x000000 || (address & 0xc00000) === 0x800000) {
                if ((address & 0x008000) === 0) {
                    return -1;
                }
                return ((address & 0x800000) >> 2) | ((address & 0x3f0000) >> 1) | (address & 0x7fff);
            }
            return -1;
        }
        return context.mapper === "norom" ? address : -1;
    },
    /**
     * Inverse of {@link snesRomAddressSpace.toOutputOffset}: file offset → a
     * canonical CPU address (usually the FastROM mirror). `-1` if the offset
     * cannot exist for this mapper.
     * @param offset The offset to convert.
     * @param context The address space context.
     * @returns The canonical CPU address.
     */
    fromOutputOffset(offset, context) {
        if (offset < 0) {
            return -1;
        }
        let address = offset;
        if (context.mapper === "lorom") {
            if (address >= 0x400000) {
                return -1;
            }
            address = ((address << 1) & 0x7f0000) | (address & 0x7fff) | 0x8000;
            return address | 0x800000;
        }
        if (context.mapper === "hirom") {
            return address >= 0x400000 ? -1 : address | 0xc00000;
        }
        if (context.mapper === "exlorom") {
            if (address >= 0x800000) {
                return -1;
            }
            if (address & 0x400000) {
                address -= 0x400000;
                return ((address << 1) & 0x7f0000) | (address & 0x7fff) | 0x8000;
            }
            address = ((address << 1) & 0x7f0000) | (address & 0x7fff) | 0x8000;
            return address | 0x800000;
        }
        if (context.mapper === "exhirom") {
            if (address >= 0x800000) {
                return -1;
            }
            return address & 0x400000 ? address : address | 0xc00000;
        }
        if (context.mapper === "sa1rom") {
            if (address >= 0x800000) {
                return -1;
            }
            for (let index = 0; index < 8; index++) {
                if (context.sa1banks[index] === (address & 0x700000)) {
                    return 0x008000 | (index << 21) | ((address & 0x0f8000) << 1) | (address & 0x7fff);
                }
            }
            return -1;
        }
        if (context.mapper === "bigsa1rom") {
            if (address >= 0x800000) {
                return -1;
            }
            if ((address & 0x400000) === 0x400000) {
                return address | 0xc00000;
            }
            if ((address & 0x600000) === 0x000000) {
                return ((address << 1) & 0x3f0000) | 0x8000 | (address & 0x7fff);
            }
            return 0x800000 | ((address << 1) & 0x3f0000) | 0x8000 | (address & 0x7fff);
        }
        if (context.mapper === "sfxrom") {
            return address >= 0x200000 ? -1 : ((address << 1) & 0x7f0000) | (address & 0x7fff) | 0x8000;
        }
        return context.mapper === "norom" ? address : -1;
    },
};
//# sourceMappingURL=address-space.js.map