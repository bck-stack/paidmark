extern crate std;

use soroban_sdk::{
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    Address, Env, IntoVal,
};

use crate::{DepositBox, DepositBoxClient};

fn setup() -> (Env, DepositBoxClient<'static>, Address, Address) {
    let env = Env::default();
    let owner = Address::generate(&env);
    let id = env.register(DepositBox, (owner.clone(),));
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    StellarAssetClient::new(&env, &token)
        .mock_all_auths()
        .mint(&id, &1_000);
    (env.clone(), DepositBoxClient::new(&env, &id), owner, token)
}

#[test]
fn the_owner_moves_tokens_out() {
    let (env, deposit_box, owner, token) = setup();
    let to = Address::generate(&env);
    deposit_box
        .mock_auths(&[MockAuth {
            address: &owner,
            invoke: &MockAuthInvoke {
                contract: &deposit_box.address,
                fn_name: "pay",
                args: (&token, &to, 400i128).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .pay(&token, &to, &400);
    let t = TokenClient::new(&env, &token);
    assert_eq!(t.balance(&to), 400);
    assert_eq!(t.balance(&deposit_box.address), 600);
    assert_eq!(deposit_box.owner(), owner);
}

#[test]
fn nobody_else_can_move_tokens() {
    let (env, deposit_box, _, token) = setup();
    let mallory = Address::generate(&env);
    assert!(deposit_box.try_pay(&token, &mallory, &400).is_err());
    assert!(deposit_box
        .mock_auths(&[MockAuth {
            address: &mallory,
            invoke: &MockAuthInvoke {
                contract: &deposit_box.address,
                fn_name: "pay",
                args: (&token, &mallory, 400i128).into_val(&env),
                sub_invokes: &[],
            },
        }])
        .try_pay(&token, &mallory, &400)
        .is_err());
    assert_eq!(
        TokenClient::new(&env, &token).balance(&deposit_box.address),
        1_000
    );
}
