use soroban_sdk::Vec;

use crate::{MilestoneSpec, SplitRule, WaybillError};

/// Maximum number of split recipients and milestones per invoice.
pub const MAX_PARTS: u32 = 5;
/// Maximum milestone label length in bytes.
pub const MAX_LABEL_LEN: u32 = 64;

/// 1 to 5 recipients, each `bps > 0`, no duplicates, sum exactly 10,000.
pub fn validate_splits(splits: &Vec<SplitRule>) -> Result<(), WaybillError> {
    let n = splits.len();
    if n == 0 || n > MAX_PARTS {
        return Err(WaybillError::InvalidSplitBps);
    }
    let mut sum: u32 = 0;
    for i in 0..n {
        let rule = splits.get_unchecked(i);
        if rule.bps == 0 || rule.bps > 10_000 {
            return Err(WaybillError::InvalidSplitBps);
        }
        sum = sum
            .checked_add(rule.bps)
            .ok_or(WaybillError::InvalidSplitBps)?;
        for j in (i + 1)..n {
            if splits.get_unchecked(j).recipient == rule.recipient {
                return Err(WaybillError::InvalidSplitBps);
            }
        }
    }
    if sum != 10_000 {
        return Err(WaybillError::InvalidSplitBps);
    }
    Ok(())
}

/// 1 to 5 milestones, each `bps > 0`, label 1 to 64 bytes, sum exactly 10,000.
pub fn validate_milestones(milestones: &Vec<MilestoneSpec>) -> Result<(), WaybillError> {
    let n = milestones.len();
    if n == 0 || n > MAX_PARTS {
        return Err(WaybillError::InvalidMilestoneBps);
    }
    let mut sum: u32 = 0;
    for m in milestones.iter() {
        if m.bps == 0 || m.bps > 10_000 {
            return Err(WaybillError::InvalidMilestoneBps);
        }
        let len = m.label.len();
        if len == 0 || len > MAX_LABEL_LEN {
            return Err(WaybillError::InvalidMilestoneBps);
        }
        sum = sum
            .checked_add(m.bps)
            .ok_or(WaybillError::InvalidMilestoneBps)?;
    }
    if sum != 10_000 {
        return Err(WaybillError::InvalidMilestoneBps);
    }
    Ok(())
}
