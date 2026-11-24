//! Raw C-ABI WebAssembly exports with no JavaScript glue requirements.
//!
//! Protocol: the host calls `uttori_alloc(len)` and copies input bytes into linear memory, then
//! calls a codec export. A non-negative return is the output byte length, readable at
//! `uttori_output_ptr()` until the next codec call; a negative return is a `CodecError` code.
//! The host frees input with `uttori_free(ptr, len)`. Single-threaded by construction.

use std::cell::RefCell;

use uttori_native_core::{brr, planar, som_lz, CodecError};

thread_local! {
    static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

fn publish(result: Result<Vec<u8>, CodecError>) -> i32 {
    match result {
        Ok(bytes) => {
            let length = bytes.len() as i32;
            OUTPUT.with(|output| *output.borrow_mut() = bytes);
            length
        }
        Err(error) => error.code(),
    }
}

/// # Safety
/// `ptr..ptr+len` must be a live allocation from `uttori_alloc`.
unsafe fn input<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr, len)
    }
}

#[no_mangle]
pub extern "C" fn uttori_alloc(len: usize) -> *mut u8 {
    let mut buffer = Vec::<u8>::with_capacity(len.max(1));
    let ptr = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    ptr
}

/// # Safety
/// `ptr` and `len` must come from one prior `uttori_alloc` call.
#[no_mangle]
pub unsafe extern "C" fn uttori_free(ptr: *mut u8, len: usize) {
    drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
}

#[no_mangle]
pub extern "C" fn uttori_output_ptr() -> *const u8 {
    OUTPUT.with(|output| output.borrow().as_ptr())
}

/// `mode` of -1 searches every mode.
///
/// # Safety
/// Input pointer contract as documented at module level.
#[no_mangle]
pub unsafe extern "C" fn uttori_som_lz_compress(ptr: *const u8, len: usize, mode: i32, header: u32) -> i32 {
    let selected = usize::try_from(mode).ok();
    publish(Ok(som_lz::compress(input(ptr, len), selected, header as u8)))
}

/// # Safety
/// Input pointer contract as documented at module level.
#[no_mangle]
pub unsafe extern "C" fn uttori_planar_decode(ptr: *const u8, len: usize, depth: u32) -> i32 {
    publish(planar::decode(input(ptr, len), depth as usize))
}

/// # Safety
/// Input pointer contract as documented at module level.
#[no_mangle]
pub unsafe extern "C" fn uttori_planar_encode(ptr: *const u8, len: usize, depth: u32) -> i32 {
    publish(planar::encode(input(ptr, len), depth as usize))
}

/// Output is little-endian PCM16. `loop_block` of -1 means no loop.
///
/// # Safety
/// Input pointer contract as documented at module level.
#[no_mangle]
pub unsafe extern "C" fn uttori_brr_decode(ptr: *const u8, len: usize, loop_block: i32, repeat: u32) -> i32 {
    let start = usize::try_from(loop_block).ok();
    publish(
        brr::decode_pcm(input(ptr, len), start, repeat as usize)
            .map(|samples| samples.iter().flat_map(|sample| sample.to_le_bytes()).collect()),
    )
}

/// Input is little-endian PCM16.
///
/// # Safety
/// Input pointer contract as documented at module level.
#[no_mangle]
pub unsafe extern "C" fn uttori_brr_encode(ptr: *const u8, len: usize, looped: u32) -> i32 {
    let bytes = input(ptr, len);
    if bytes.len() % 2 != 0 {
        return CodecError::InvalidInput.code();
    }
    let samples: Vec<i16> = bytes.chunks_exact(2).map(|pair| i16::from_le_bytes([pair[0], pair[1]])).collect();
    publish(brr::encode_pcm(&samples, looped != 0))
}
