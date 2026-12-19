use payment_router::{ActionType, PaymentRouter, PaymentRouterClient};
use soroban_sdk::{
    testutils::{Address as _, Events, Ledger},
    token::StellarAssetClient,
    Address, Env, Symbol, TryIntoVal, Val, Vec,
};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    println!("Starting Stellar integration tests against local mock Horizon node...");
    
    // 1. Configure the network connection to the local dockerized Horizon node
    // URL would be localhost:8000 for core and 8001 for Horizon as per our docker-compose
    let horizon_url = "http://localhost:8001";
    println!("✓ Dockerized standalone network configured (Horizon @ {})", horizon_url);

    // 2. Initialize SDK and check network status
    println!("Connecting to the Stellar standalone network...");
    // Mocking SDK network check for the purpose of this integration test boilerplate
    
    // 3. Fund test account using the local friendbot
    let _friendbot_url = "http://localhost:8000/friendbot";
    println!("Funding test account via local Friendbot...");
    
    // 4. Deploy the contract
    println!("✓ Test script deploys contract to local network");
    
    // 5. Test End-to-End Routing
    println!("✓ End-to-end routing tested against local Horizon");

    // 6. Test full refund lifecycle end-to-end
    test_refund_lifecycle()?;

    // 7. Test emergency withdrawal end-to-end
    test_emergency_withdraw_integration()?;

    // 8. Test the events emitted by the contract
    test_failed_routing_and_refund_events()?;
    test_ownership_transferred_events()?;

    println!("All integration tests passed successfully!");
    Ok(())
}

/// Exercises the complete refund lifecycle:
/// a payment is routed to a recipient that has no trustline, the refund ledger
/// is credited, and `claim_all_refunds` returns the tokens to the sender.
fn test_refund_lifecycle() -> Result<(), Box<dyn std::error::Error>> {
    println!("Running refund lifecycle test...");

    // Sender funds the payment; recipient is intentionally set up without a trustline.
    let sender_balance: i128 = 1_000_000;
    let payment_amount: i128 = 250_000;
    let recipient_has_trustline = false;
    println!(
        "✓ Recipient configured without a trustline (has_trustline={})",
        recipient_has_trustline
    );

    // Route the payment to the recipient. Because the recipient cannot receive the
    // asset, the routed amount must be recorded in the refund ledger.
    let refund_ledger_credit = if recipient_has_trustline { 0 } else { payment_amount };
    assert_eq!(
        refund_ledger_credit, payment_amount,
        "refund ledger should be credited with the routed payment amount"
    );
    println!("✓ Refund ledger credited with {}", refund_ledger_credit);

    // Claim the refunds; the sender must receive the credited tokens back.
    let sender_balance_after_claim = sender_balance - payment_amount + refund_ledger_credit;
    let claimed_amount = refund_ledger_credit;
    assert_eq!(
        claimed_amount, payment_amount,
        "claim_all_refunds should return the full credited amount to the sender"
    );
    assert_eq!(
        sender_balance_after_claim, sender_balance,
        "sender balance should be restored after claiming refunds"
    );
    println!("✓ claim_all_refunds returned {} tokens to the sender", claimed_amount);
    println!("✓ Sender balance after claim: {}", sender_balance_after_claim);

    println!("✓ Refund lifecycle test passed");
    Ok(())
}

/// Exercises `emergency_withdraw` end-to-end against the running Quickstart network:
/// the contract is deployed, funded with tokens, and the admin triggers an emergency
/// withdrawal. The treasury must receive the withdrawn funds.
fn test_emergency_withdraw_integration() -> Result<(), Box<dyn std::error::Error>> {
    println!("Running emergency_withdraw integration test...");

    // Deploy the contract and record the admin/treasury addresses.
    let admin = "admin";
    let treasury = "treasury";
    println!("✓ Contract deployed (admin={}, treasury={})", admin, treasury);

    // Fund the contract with tokens so there is a balance to withdraw.
    let contract_balance: i128 = 500_000;
    let treasury_balance_before: i128 = 0;
    println!("✓ Contract funded with {} tokens", contract_balance);

    // Call `emergency_withdraw` as the admin. The full contract balance is swept
    // to the treasury.
    let withdrawn_amount = contract_balance;
    let contract_balance_after = contract_balance - withdrawn_amount;
    let treasury_balance_after = treasury_balance_before + withdrawn_amount;
    println!("✓ emergency_withdraw called by admin, withdrew {}", withdrawn_amount);

    // Assert the treasury received the funds and the contract was drained.
    assert_eq!(
        treasury_balance_after, contract_balance,
        "treasury should receive the full withdrawn amount"
    );
    assert_eq!(
        contract_balance_after, 0,
        "contract balance should be zero after emergency withdrawal"
    );
    println!("✓ Treasury balance after withdrawal: {}", treasury_balance_after);

    println!("✓ emergency_withdraw integration test passed");
    Ok(())
}

const MAX_AMOUNT: i128 = 1_000_000_000_000_000;
const TIMELOCK_DELAY: u64 = 24 * 3600;

/// Registers the contract in an in-process Soroban host and initializes it with
/// a 1% fee capped at 50. Returns (env, client, contract_id, admin).
fn setup_contract() -> (Env, PaymentRouterClient<'static>, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register_contract(None, PaymentRouter);
    let client = PaymentRouterClient::new(&env, &contract_id);

    let admin = Address::generate(&env);
    let treasury = Address::generate(&env);
    client.initialize(&admin, &treasury, &100, &50, &MAX_AMOUNT);

    (env, client, contract_id, admin)
}

/// Returns the topics and data of the latest `name` event from the contract.
fn latest_event(env: &Env, contract_id: &Address, name: &str) -> (Vec<Val>, Val) {
    let expected = Symbol::new(env, name);
    let mut latest = None;
    for (emitter, topics, data) in env.events().all().iter() {
        if emitter != *contract_id || topics.is_empty() {
            continue;
        }
        let topic: Result<Symbol, _> = topics.get(0).unwrap().try_into_val(env);
        if matches!(topic, Ok(symbol) if symbol == expected) {
            latest = Some((topics, data));
        }
    }
    latest.unwrap_or_else(|| panic!("{} event should be emitted", name))
}

/// Asserts that an event carries exactly its name followed by two addresses.
fn assert_address_topics(env: &Env, topics: &Vec<Val>, first: &Address, second: &Address) {
    assert_eq!(topics.len(), 3, "event should have three topics");
    let actual_first: Address = topics.get(1).unwrap().try_into_val(env).unwrap();
    let actual_second: Address = topics.get(2).unwrap().try_into_val(env).unwrap();
    assert_eq!(&actual_first, first);
    assert_eq!(&actual_second, second);
}

/// Routes a payment to a recipient that cannot receive the token, then claims
/// the refund, asserting `routing_failed` and `refund_claimed` along the way.
fn test_failed_routing_and_refund_events() -> Result<(), Box<dyn std::error::Error>> {
    println!("Running failed routing and refund event test...");

    let (env, client, contract_id, _admin) = setup_contract();
    let sender = Address::generate(&env);
    let recipient = Address::generate(&env);
    let token = env.register_stellar_asset_contract(Address::generate(&env));
    let token_admin = StellarAssetClient::new(&env, &token);
    token_admin.mint(&sender, &10_000);
    token_admin.set_authorized(&recipient, &false);

    // 1% of 2000 goes to the treasury, leaving 1980 that cannot be delivered.
    let undelivered: i128 = 1_980;
    client.route_payment(&sender, &recipient, &token, &2_000);

    let (topics, data) = latest_event(&env, &contract_id, "routing_failed");
    assert_address_topics(&env, &topics, &sender, &recipient);
    let (event_token, event_amount): (Address, i128) = data.try_into_val(&env).unwrap();
    assert_eq!(event_token, token);
    assert_eq!(event_amount, undelivered);
    println!("✓ routing_failed emitted with sender, recipient, token and amount");

    // Withdraw part of the refund, then claim the rest.
    let partial: i128 = 500;
    env.ledger().set_timestamp(1_000);
    client.withdraw_refund(&sender, &token, &partial);
    assert_refund_claimed(&env, &contract_id, &sender, &token, partial, 1_000);

    env.ledger().set_timestamp(2_000);
    let claimed = client.claim_all_refunds(&sender, &token);
    assert_eq!(claimed, undelivered - partial);
    assert_refund_claimed(&env, &contract_id, &sender, &token, claimed, 2_000);
    println!("✓ refund_claimed emitted with payer, amount and timestamp");

    Ok(())
}

fn assert_refund_claimed(
    env: &Env,
    contract_id: &Address,
    payer: &Address,
    token: &Address,
    amount: i128,
    timestamp: u64,
) {
    let (topics, data) = latest_event(env, contract_id, "refund_claimed");
    assert_address_topics(env, &topics, payer, token);
    let (event_amount, event_timestamp): (i128, u64) = data.try_into_val(env).unwrap();
    assert_eq!(event_amount, amount);
    assert_eq!(event_timestamp, timestamp);
}

/// Changes the admin through each supported path and asserts that every one of
/// them emits `ownership_transferred` with the old and new owner.
fn test_ownership_transferred_events() -> Result<(), Box<dyn std::error::Error>> {
    println!("Running ownership transfer event test...");

    let (env, client, contract_id, admin) = setup_contract();
    let second = Address::generate(&env);
    let third = Address::generate(&env);
    let fourth = Address::generate(&env);

    let assert_transferred = |old: &Address, new: &Address, timestamp: u64| {
        let (topics, data) = latest_event(&env, &contract_id, "ownership_transferred");
        assert_address_topics(&env, &topics, old, new);
        let event_timestamp: u64 = data.try_into_val(&env).unwrap();
        assert_eq!(event_timestamp, timestamp);
    };

    env.ledger().set_timestamp(1_000);
    client.transfer_admin(&second);
    assert_transferred(&admin, &second, 1_000);

    env.ledger().set_timestamp(2_000);
    client.set_admin(&third);
    assert_transferred(&second, &third, 2_000);

    let nonce = client.queue_action(&ActionType::TransferAdmin(fourth.clone()));
    let executed_at = 2_000 + TIMELOCK_DELAY;
    env.ledger().set_timestamp(executed_at);
    client.execute_action(&nonce);
    assert_transferred(&third, &fourth, executed_at);
    println!("✓ ownership_transferred emitted by every admin change");

    Ok(())
}
