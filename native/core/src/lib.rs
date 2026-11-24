//! Pure byte codecs shared by the WASM and Node-API bindings.
//!
//! Every function mirrors a TypeScript reference implementation in `packages/assets` bit for bit.
//! Argument validation that produces user-facing messages stays in TypeScript; these functions
//! assume validated inputs and report only structural failures through [`CodecError`].

pub mod brr;
pub mod planar;
pub mod som_lz;

/// Structural failure inside a codec. The binding layer maps each variant to a stable code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodecError {
    /// Input length or shape does not satisfy the codec's framing.
    InvalidInput,
    /// A pixel or sample exceeds the format's representable range.
    OutOfRange,
}

impl CodecError {
    /// Negative status code returned across the C ABI.
    pub const fn code(self) -> i32 {
        match self {
            CodecError::InvalidInput => -1,
            CodecError::OutOfRange => -2,
        }
    }
}
