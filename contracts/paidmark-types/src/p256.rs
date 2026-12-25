//! Is this public key a point of the P-256 curve?
//!
//! The host has no call that answers this: `secp256r1_verify` traps on a bad
//! key and on a bad signature alike. An account made with a key that lies
//! beside the curve could never sign, and its money would be stuck.

type Fe = [u64; 4];

/// The field prime, least significant limb first.
const P: Fe = [
    0xffff_ffff_ffff_ffff,
    0x0000_0000_ffff_ffff,
    0,
    0xffff_ffff_0000_0001,
];
const B: Fe = [
    0x3bce_3c3e_27d2_604b,
    0x651d_06b0_cc53_b0f6,
    0xb3eb_bd55_7698_86bc,
    0x5ac6_35d8_aa3a_93e7,
];

fn add(a: &Fe, b: &Fe) -> (Fe, bool) {
    let mut out = [0; 4];
    let mut carry = false;
    for i in 0..4 {
        let (s, c1) = a[i].overflowing_add(b[i]);
        let (s, c2) = s.overflowing_add(u64::from(carry));
        out[i] = s;
        carry = c1 | c2;
    }
    (out, carry)
}

fn sub(a: &Fe, b: &Fe) -> (Fe, bool) {
    let mut out = [0; 4];
    let mut borrow = false;
    for i in 0..4 {
        let (d, b1) = a[i].overflowing_sub(b[i]);
        let (d, b2) = d.overflowing_sub(u64::from(borrow));
        out[i] = d;
        borrow = b1 | b2;
    }
    (out, borrow)
}

fn add_mod(a: &Fe, b: &Fe) -> Fe {
    let (sum, carry) = add(a, b);
    let (less, borrow) = sub(&sum, &P);
    if carry || !borrow {
        less
    } else {
        sum
    }
}

/// Doubles and adds, bit by bit: slow, short, and called once per account.
fn mul_mod(a: &Fe, b: &Fe) -> Fe {
    let mut out = [0; 4];
    for limb in b.iter().rev() {
        for bit in (0..64).rev() {
            out = add_mod(&out, &out);
            if limb >> bit & 1 == 1 {
                out = add_mod(&out, a);
            }
        }
    }
    out
}

fn field(bytes: &[u8]) -> Fe {
    let mut out = [0; 4];
    for (i, b) in bytes.iter().enumerate() {
        out[3 - i / 8] = out[3 - i / 8] << 8 | u64::from(*b);
    }
    out
}

/// `key` is an uncompressed SEC 1 point: 0x04, x, y, with y^2 = x^3 - 3x + b.
pub fn is_on_curve(key: &[u8; 65]) -> bool {
    let (x, y) = (field(&key[1..33]), field(&key[33..]));
    if key[0] != 4 || !sub(&x, &P).1 || !sub(&y, &P).1 {
        return false;
    }
    // x^3 + b = y^2 + 3x
    let cube = mul_mod(&mul_mod(&x, &x), &x);
    let three_x = add_mod(&add_mod(&x, &x), &x);
    add_mod(&cube, &B) == add_mod(&mul_mod(&y, &y), &three_x)
}

#[cfg(test)]
mod test {
    use super::is_on_curve;
    use crate::test_support::SoftPasskey;

    #[test]
    fn real_keys_lie_on_the_curve_and_changed_ones_do_not() {
        for seed in 1..40 {
            let key = SoftPasskey::from_seed(seed).public_key_bytes();
            assert!(is_on_curve(&key));
            for at in [0, 1, 32, 33, 64] {
                let mut bent = key;
                bent[at] ^= 1;
                assert!(!is_on_curve(&bent), "seed {seed}, byte {at}");
            }
        }
    }

    #[test]
    fn coordinates_outside_the_field_are_refused() {
        let mut key = [0xff; 65];
        key[0] = 4;
        assert!(!is_on_curve(&key));
        assert!(!is_on_curve(&[0; 65]));
        let mut zero = [0; 65];
        zero[0] = 4;
        assert!(!is_on_curve(&zero));
    }
}
