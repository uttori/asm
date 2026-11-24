//! Secret of Mana `$C14C30` LZ stream encoder. Mirrors `packages/assets/src/secret-of-mana/som-lz.ts`.

use std::collections::{HashMap, VecDeque};
use std::hash::{BuildHasherDefault, Hasher};

/// Multiplicative hash for 24-bit trigram keys; SipHash's DoS resistance buys nothing here.
#[derive(Default)]
struct KeyHasher(u64);

impl Hasher for KeyHasher {
    fn finish(&self) -> u64 {
        self.0
    }
    fn write(&mut self, bytes: &[u8]) {
        for &byte in bytes {
            self.0 = (self.0.rotate_left(5) ^ u64::from(byte)).wrapping_mul(0x51_7c_c1_b7_27_22_0a_95);
        }
    }
    fn write_u32(&mut self, value: u32) {
        self.0 = u64::from(value).wrapping_mul(0x9e37_79b9_7f4a_7c15);
    }
}

const LZ_COPY_FLAG: u8 = 0x80;
const LZ_TOKEN_PAYLOAD_MASK: usize = (LZ_COPY_FLAG - 1) as usize;
const LZ_MIN_COPY_BYTES: usize = 3;
const LZ_MAX_LITERAL_BYTES: usize = LZ_COPY_FLAG as usize;
const LZ_DISTANCE_LOW_VALUES: usize = 0x100;
const MATCH_CANDIDATE_LIMIT: usize = 128;

/// Distance masks indexed by stream mode.
pub const DISTANCE_MASKS: [usize; 6] = [0x1f, 0x0f, 0x07, 0x03, 0x01, 0x00];

/// Encodes `source` with the shortest stream among `modes`, preferring the earliest mode on ties.
/// `mode` of `None` searches every mode.
pub fn compress(source: &[u8], mode: Option<usize>, unused_header_byte: u8) -> Vec<u8> {
    match mode {
        Some(selected) => encode_mode(source, selected, unused_header_byte),
        None => {
            let mut best: Option<Vec<u8>> = None;
            for selected in 0..DISTANCE_MASKS.len() {
                let encoded = encode_mode(source, selected, unused_header_byte);
                if best.as_ref().is_none_or(|current| encoded.len() < current.len()) {
                    best = Some(encoded);
                }
            }
            best.unwrap_or_default()
        }
    }
}

/// Lowest-cost token parse for one distance mode, with the reference tie-breaking: longer literal
/// runs win equal-cost literals, and a copy replaces an equal-cost choice only when it is longer.
fn encode_mode(source: &[u8], mode: usize, unused_header_byte: u8) -> Vec<u8> {
    let mask = DISTANCE_MASKS[mode];
    let max_distance = (mask + 1) * LZ_DISTANCE_LOW_VALUES;
    let max_length = LZ_TOKEN_PAYLOAD_MASK / (mask + 1) + LZ_MIN_COPY_BYTES;
    let stride = max_length + 1;
    let length = source.len();
    let mut seen: HashMap<u32, VecDeque<usize>, BuildHasherDefault<KeyHasher>> = HashMap::default();
    let mut matches = vec![0u16; length * stride];
    for cursor in 0..length {
        if cursor + 2 < length {
            let key = (u32::from(source[cursor]) << 16)
                | (u32::from(source[cursor + 1]) << 8)
                | u32::from(source[cursor + 2]);
            let positions = seen.entry(key).or_default();
            // Candidates arrive nearest first, so each length slot keeps the first distance that
            // reaches it; this equals the reference's per-slot minimum over all candidates.
            let row = &mut matches[cursor * stride..(cursor + 1) * stride];
            let mut filled = LZ_MIN_COPY_BYTES - 1;
            for &previous in positions.iter().rev() {
                let candidate_distance = cursor - previous;
                if candidate_distance > max_distance || filled == max_length {
                    break;
                }
                let mut candidate_length = LZ_MIN_COPY_BYTES;
                while candidate_length < max_length
                    && cursor + candidate_length < length
                    && source[cursor + candidate_length]
                        == source[cursor + candidate_length - candidate_distance]
                {
                    candidate_length += 1;
                }
                if candidate_length > filled {
                    row[filled + 1..=candidate_length].fill(candidate_distance as u16);
                    filled = candidate_length;
                }
            }
            // Older candidates cannot become useful again; keep search work bounded.
            positions.push_back(cursor);
            while positions.len() > MATCH_CANDIDATE_LIMIT
                || positions.front().is_some_and(|&first| cursor - first >= max_distance)
            {
                positions.pop_front();
            }
        }
    }

    let mut cost = vec![0u64; length + 1];
    let mut choice = vec![0i32; length];
    let mut distance = vec![0u16; length];
    for cursor in (0..length).rev() {
        let mut best_cost = u64::MAX;
        let mut best_choice: i32 = 0;
        let mut run = 1;
        while run <= LZ_MAX_LITERAL_BYTES && cursor + run <= length {
            let candidate = 1 + run as u64 + cost[cursor + run];
            if candidate < best_cost || (candidate == best_cost && run as i32 > best_choice) {
                best_cost = candidate;
                best_choice = run as i32;
            }
            run += 1;
        }
        let mut run = LZ_MIN_COPY_BYTES;
        while run <= max_length && cursor + run <= length {
            let match_distance = matches[cursor * stride + run];
            if match_distance != 0 {
                let candidate = 2 + cost[cursor + run];
                if candidate < best_cost
                    || (candidate == best_cost && run as i32 > best_choice.abs())
                {
                    best_cost = candidate;
                    best_choice = -(run as i32);
                    distance[cursor] = match_distance;
                }
            }
            run += 1;
        }
        cost[cursor] = best_cost;
        choice[cursor] = best_choice;
    }

    let mut output = Vec::with_capacity(4 + cost[0] as usize);
    output.extend_from_slice(&[
        mode as u8,
        unused_header_byte,
        (length >> 8) as u8,
        (length & 255) as u8,
    ]);
    let mut cursor = 0;
    while cursor < length {
        let run = choice[cursor];
        if run > 0 {
            let run = run as usize;
            output.push((run - 1) as u8);
            output.extend_from_slice(&source[cursor..cursor + run]);
            cursor += run;
        } else {
            let run = (-run) as usize;
            let encoded_distance = usize::from(distance[cursor]) - 1;
            output.push(
                LZ_COPY_FLAG
                    | (((run - LZ_MIN_COPY_BYTES) * (mask + 1)) as u8)
                    | ((encoded_distance >> 8) as u8),
            );
            output.push((encoded_distance & 255) as u8);
            cursor += run;
        }
    }
    output
}

/// Decodes one stream into `size` bytes. Returns the decoded bytes and the consumed length.
pub fn decompress(source: &[u8], mode: usize, size: usize) -> Option<(Vec<u8>, usize)> {
    let mask = *DISTANCE_MASKS.get(mode)?;
    let mut data = vec![0u8; size];
    let mut cursor = 4;
    let mut written = 0;
    while written < size {
        let token = *source.get(cursor)?;
        cursor += 1;
        if token < LZ_COPY_FLAG {
            let run = usize::from(token) + 1;
            if cursor + run > source.len() || written + run > size {
                return None;
            }
            data[written..written + run].copy_from_slice(&source[cursor..cursor + run]);
            cursor += run;
            written += run;
        } else {
            let low = usize::from(*source.get(cursor)?);
            cursor += 1;
            let back = ((usize::from(token) & mask) << 8) + low + 1;
            let run = (usize::from(token) & LZ_TOKEN_PAYLOAD_MASK) / (mask + 1) + LZ_MIN_COPY_BYTES;
            if back > written || written + run > size {
                return None;
            }
            // Forward copying deliberately permits overlap: distance 1 repeats the last byte.
            for _ in 0..run {
                data[written] = data[written - back];
                written += 1;
            }
        }
    }
    Some((data, cursor))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_every_mode() {
        let source: Vec<u8> = (0..4096u32).map(|i| ((i * 7) ^ (i >> 3)) as u8 & 0x1f).collect();
        for mode in 0..DISTANCE_MASKS.len() {
            let encoded = compress(&source, Some(mode), 0);
            let (decoded, end) = decompress(&encoded, mode, source.len()).expect("valid stream");
            assert_eq!(decoded, source);
            assert_eq!(end, encoded.len());
        }
    }
}
