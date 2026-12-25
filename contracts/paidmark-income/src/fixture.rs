//! Written by `circuits/fixture.mjs`: a proof for the payments in `test.rs`.

use crate::hex;

pub const FIRST_OWNER: [u8; 32] =
    hex(b"0f9cebf54307bbb3646866aa15d2cd6e961caea77048b87f4261b7636240254e");
pub const SECOND_OWNER: [u8; 32] =
    hex(b"046057e5bf9cc266b10a3ebb901424f2acd84f77cc73e2cc1fbf0d7561c94179");
pub const ROOT: [u8; 32] = hex(b"1b23ba942833996bb04f529070001e24f1c0fa55dc1b29cdba29b5779fd0b202");
pub const PURPOSE: [u8; 32] =
    hex(b"22b7887b3c2d24fa92ac8aaf63114e4ce29fc10f40429877930f9b9c525daf5f");
pub const PROOF_A: [u8; 64] = hex(b"1e9ce687259a891d9bb8e1750a6987fd77556e1b2d297830972e61a9cba444cf0bea0ed7ebaa68dcb06c9b851fe7ac3d91e991499092a8817549cde532f83edb");
pub const PROOF_B: [u8; 128] = hex(b"2b2c36c2c498cb48f213524f6f7577bbea632bdb4a5b2e4839bb7a6d25c015720e939c7f881bf81f408513dbbdeec3cf02868a35dc73ed7f75bda40d5357e53f03618827ff8099ac471e4462fa6f4bcc56c25a4a509cee5cdfcbb6c6e3d28aa21cf5fb9c5c7a868360cafbcea9b40133a5e693e68ea5b3751c9cf577dd193e00");
pub const PROOF_C: [u8; 64] = hex(b"0e4bb6db603622e15596cf7358d8c00163cde83679ae84a03cd158598308fd650cd31b7d0a4863b029d0f9e4b5b7b4ea763d384013ee0e4033d28a93b5089c46");
