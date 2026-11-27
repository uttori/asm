//! SNES planar tile codecs over flat row-major indexes (64 bytes per tile).
//! Mirrors `decodePlanarTiles`/`encodePlanarTiles` in `packages/assets/src/snes.ts`.

use crate::CodecError;

/// Byte offset of `plane` for `row` within one tile of `depth` planes.
const fn plane_offset(depth: usize, plane: usize, row: usize) -> usize {
    // Single-plane glyphs store one byte per row.
    if depth == 1 {
        return row;
    }
    // Ordinary 3bpp stores plane 2 after both interleaved lower planes.
    if depth == 3 && plane == 2 {
        return 16 + row;
    }
    (plane / 2) * 16 + row * 2 + (plane % 2)
}

const fn supported(depth: usize) -> bool {
    matches!(depth, 1 | 2 | 3 | 4 | 8)
}

/// Decodes complete planar tiles into one index byte per pixel.
pub fn decode(bytes: &[u8], depth: usize) -> Result<Vec<u8>, CodecError> {
    let size = depth * 8;
    if !supported(depth) || bytes.len() % size != 0 {
        return Err(CodecError::InvalidInput);
    }
    let count = bytes.len() / size;
    let mut indexes = vec![0u8; count * 64];
    for tile in 0..count {
        let source = &bytes[tile * size..(tile + 1) * size];
        let target = &mut indexes[tile * 64..(tile + 1) * 64];
        for row in 0..8 {
            for plane in 0..depth {
                let byte = source[plane_offset(depth, plane, row)];
                for column in 0..8 {
                    target[row * 8 + column] |= ((byte >> (7 - column)) & 1) << plane;
                }
            }
        }
    }
    Ok(indexes)
}

/// Encodes flat 8x8 tiles; every index must fit in `depth` bits.
pub fn encode(indexes: &[u8], depth: usize) -> Result<Vec<u8>, CodecError> {
    let size = depth * 8;
    if !supported(depth) || indexes.len() % 64 != 0 {
        return Err(CodecError::InvalidInput);
    }
    let maximum = ((1u16 << depth) - 1) as u8;
    let count = indexes.len() / 64;
    let mut bytes = vec![0u8; count * size];
    for tile in 0..count {
        let source = &indexes[tile * 64..(tile + 1) * 64];
        let target = &mut bytes[tile * size..(tile + 1) * size];
        for row in 0..8 {
            for column in 0..8 {
                let pixel = source[row * 8 + column];
                if pixel > maximum {
                    return Err(CodecError::OutOfRange);
                }
                for plane in 0..depth {
                    if pixel & (1 << plane) != 0 {
                        target[plane_offset(depth, plane, row)] |= 1 << (7 - column);
                    }
                }
            }
        }
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_each_depth() {
        for depth in [1usize, 2, 3, 4, 8] {
            let bytes: Vec<u8> = (0..depth * 8 * 16).map(|i| (i * 37 + 11) as u8).collect();
            let indexes = decode(&bytes, depth).unwrap();
            assert_eq!(encode(&indexes, depth).unwrap(), bytes);
        }
    }
}
