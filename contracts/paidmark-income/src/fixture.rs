//! Written by `circuits/fixture.mjs`: a proof for the payments in `test.rs`.

use crate::hex;

pub const FIRST_OWNER: [u8; 32] =
    hex(b"0f9cebf54307bbb3646866aa15d2cd6e961caea77048b87f4261b7636240254e");
pub const SECOND_OWNER: [u8; 32] =
    hex(b"046057e5bf9cc266b10a3ebb901424f2acd84f77cc73e2cc1fbf0d7561c94179");
pub const ROOT: [u8; 32] = hex(b"21b5f60fe97e157f711e1fd01e47f36c7f730b742dc2e34e447b496abca62353");
pub const PURPOSE: [u8; 32] =
    hex(b"22b7887b3c2d24fa92ac8aaf63114e4ce29fc10f40429877930f9b9c525daf5f");
pub const NULLIFIER: [u8; 32] =
    hex(b"1ec092ac9b968e607bf7a6c01e2c5985715bccb2718920f4afc56dcbe07e22fb");
pub const PROOF_A: [u8; 64] = hex(b"1e87748faff4a3d0fd74b15fb45f2203224c42ddd6db4e0dccb1dabdf06f1dda100e3092f22caff0473a4217b823b80f3a10e55182a2eb40a280a81de4d3ccae");
pub const PROOF_B: [u8; 128] = hex(b"0b288c61d69a78fa18e5c2673a3f97b00ef9dcde5f27ac8eb9f048513ab554641a7b3afd4a2840f176354a013558cf231a8df9e9750d0782629892d3efbdea7c1c29da96ab886971cbd43c6a224b97eb3ce6fb87ba0d7e6ad034db88a156ccfe032ed58a9eab77653bc4b45edc533d4a6482f43d314bb0fed66bfde2d9908516");
pub const PROOF_C: [u8; 64] = hex(b"22518856874c93a4370fc5c38491a9f26552801ac6923415e40ea00a308911b4017034bfbd9e4f2cf1a475106c6c5b32beee0fdc645b93593c6fb4c2e1ad0bf9");
