//! Written by `circuits/fixture.mjs`: a proof for the payments in `test.rs`.

use crate::hex;

pub const FIRST_OWNER: [u8; 32] =
    hex(b"0f9cebf54307bbb3646866aa15d2cd6e961caea77048b87f4261b7636240254e");
pub const SECOND_OWNER: [u8; 32] =
    hex(b"046057e5bf9cc266b10a3ebb901424f2acd84f77cc73e2cc1fbf0d7561c94179");
pub const ROOT: [u8; 32] = hex(b"1d4ee185635cc555333d6fd13e0deef38312843d4c4d4a85229a1575a5bb447e");
pub const PURPOSE: [u8; 32] =
    hex(b"22b7887b3c2d24fa92ac8aaf63114e4ce29fc10f40429877930f9b9c525daf5f");
pub const NULLIFIER: [u8; 32] =
    hex(b"0e9a074be8070ebea57036dfcd1105e57981e7df7c491f83b283b909df78529b");
pub const PROOF_A: [u8; 64] = hex(b"212f49da8eead77dce51526a9afac76503d209099f9067d9b9ce27f0fc78c805295ffb4f0bb965fab5a937349c5554c78a3699b413341237e56762fd72b21053");
pub const PROOF_B: [u8; 128] = hex(b"141c091796d9887a322213ef0564e835cb95dfe70dba117d1b3703e33e92a54306caeb2a72faac64b6995b77f0b393e3e6eaf8e737541e80be5c90ef0b631eb2087487ab618e876f758b2e45f7287c45fb49c89b9693128063b8421cd5284d0917e6ea8d359e3ad226a4d8b602563940637540a38818f33cc9eaecffe5810a22");
pub const PROOF_C: [u8; 64] = hex(b"02e7ef7f592cab7160b168b6cb1e156227b5c1c12914fb2c66320249348cec3d0209ff914708a805537317a8a93c8ee039b042542df7a0ddfdba358cf5aa9024");
