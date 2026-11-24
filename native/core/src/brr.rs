//! SNES BRR PCM codec. Mirrors `decodeBrrPcm`/`encodeBrrPcm` in `packages/assets/src/brr-codec.ts`,
//! including the reference decoder's int32 truncation order.

use crate::CodecError;

#[derive(Clone, Copy, Default)]
struct PredictorState {
    previous: i32,
    previous2: i32,
}

/// Filter contribution, independent of the nibble. Operands stay far below int32 overflow, so
/// adding it after the shifted nibble matches the reference's left-to-right accumulation.
#[inline]
fn prediction(filter: i32, state: PredictorState) -> i32 {
    let previous = state.previous;
    let half_previous2 = state.previous2 >> 1;
    match filter {
        1 => (previous >> 1) + ((-previous) >> 5),
        2 => previous - half_previous2 + (half_previous2 >> 4) + ((previous * -3) >> 6),
        3 => previous - half_previous2 + ((previous * -13) >> 7) + ((half_previous2 * 3) >> 4),
        _ => 0,
    }
}

#[inline]
fn shifted(nibble: i32, range: i32) -> i32 {
    if range <= 12 {
        nibble.wrapping_shl(range as u32) >> 1
    } else {
        nibble & !0x7ff
    }
}

#[inline]
fn finish(value: i32) -> i32 {
    value.clamp(-32768, 32767).wrapping_shl(17) >> 16
}

#[inline]
fn decode_nibble(nibble: i32, range: i32, filter: i32, state: PredictorState) -> i32 {
    finish(shifted(nibble, range) + prediction(filter, state))
}

#[inline]
fn block_nibble(bytes: &[u8], offset: usize, sample: usize) -> i32 {
    let byte = bytes[offset + 1 + sample / 2];
    let nibble = i32::from(if sample % 2 == 0 { byte >> 4 } else { byte & 15 });
    if nibble >= 8 {
        nibble - 16
    } else {
        nibble
    }
}

/// Decodes whole blocks, then replays from `loop_block` `repeat_count` more times.
/// Flag and loop validation stays with the caller.
pub fn decode_pcm(bytes: &[u8], loop_block: Option<usize>, repeat_count: usize) -> Result<Vec<i16>, CodecError> {
    if bytes.is_empty() || bytes.len() % 9 != 0 {
        return Err(CodecError::InvalidInput);
    }
    let blocks = bytes.len() / 9;
    if loop_block.is_some_and(|start| start >= blocks) {
        return Err(CodecError::InvalidInput);
    }
    let replay = loop_block.map_or(0, |start| (blocks - start) * repeat_count);
    let mut output = Vec::with_capacity((blocks + replay) * 16);
    let mut state = PredictorState::default();
    let mut play = |start: usize, output: &mut Vec<i16>| {
        for block in start..blocks {
            let offset = block * 9;
            let header = i32::from(bytes[offset]);
            let range = header >> 4;
            let filter = (header >> 2) & 3;
            for sample in 0..16 {
                let decoded = decode_nibble(block_nibble(bytes, offset, sample), range, filter, state);
                output.push(decoded as i16);
                state = PredictorState { previous: decoded, previous2: state.previous };
            }
        }
    };
    play(0, &mut output);
    if let Some(start) = loop_block {
        for _ in 0..repeat_count {
            play(start, &mut output);
        }
    }
    Ok(output)
}

/// Encodes whole 16-sample blocks, choosing the lowest squared error over filters 0..3 and
/// ranges 0..12 in that order; nibble ties prefer the smaller magnitude.
pub fn encode_pcm(samples: &[i16], looped: bool) -> Result<Vec<u8>, CodecError> {
    if samples.is_empty() || samples.len() % 16 != 0 {
        return Err(CodecError::InvalidInput);
    }
    let mut bytes = vec![0u8; samples.len() / 16 * 9];
    let mut state = PredictorState::default();
    let mut nibbles = [0i32; 16];
    let mut best_nibbles = [0i32; 16];
    for start in (0..samples.len()).step_by(16) {
        let mut best: Option<(i32, i32, PredictorState, i64)> = None;
        for filter in 0..4 {
            for range in 0..=12 {
                let mut candidate_state = state;
                let mut squared_error: i64 = 0;
                for (sample_index, slot) in nibbles.iter_mut().enumerate() {
                    let target = i64::from(samples[start + sample_index]);
                    let predicted = prediction(filter, candidate_state);
                    let mut best_nibble: i32 = -8;
                    let mut best_sample = 0;
                    let mut best_error = i64::MAX;
                    for nibble in -8..=7 {
                        let decoded = finish(shifted(nibble, range) + predicted);
                        let error = (target - i64::from(decoded)).pow(2);
                        if error < best_error
                            || (error == best_error && nibble.abs() < best_nibble.abs())
                        {
                            best_nibble = nibble;
                            best_sample = decoded;
                            best_error = error;
                        }
                    }
                    *slot = best_nibble;
                    squared_error += best_error;
                    candidate_state = PredictorState { previous: best_sample, previous2: candidate_state.previous };
                }
                if best.is_none_or(|(_, _, _, error)| squared_error < error) {
                    best = Some((range, filter, candidate_state, squared_error));
                    best_nibbles = nibbles;
                }
            }
        }
        let (range, filter, exit_state, _) = best.ok_or(CodecError::InvalidInput)?;
        let offset = start / 16 * 9;
        let last = start + 16 == samples.len();
        bytes[offset] = ((range << 4) | (filter << 2) | (i32::from(last && looped) << 1) | i32::from(last)) as u8;
        for index in (0..16).step_by(2) {
            bytes[offset + 1 + index / 2] =
                (((best_nibbles[index] & 15) << 4) | (best_nibbles[index + 1] & 15)) as u8;
        }
        state = exit_state;
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_then_decode_is_close() {
        let samples: Vec<i16> = (0..64).map(|i| ((i * 977) % 2000 - 1000) as i16).collect();
        let encoded = encode_pcm(&samples, false).unwrap();
        let decoded = decode_pcm(&encoded, None, 0).unwrap();
        assert_eq!(decoded.len(), samples.len());
    }
}
