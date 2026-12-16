use super::*;
use soroban_sdk::{
    auth::ContractContext,
    map,
    testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke, MuxedAddress as _},
    vec, IntoVal,
};

struct Fixture {
    e: Env,
    policy: Address,
    account: Address,
    rule: Rule,
    config: Config,
    merchant: MuxedAddress,
}
impl Fixture {
    fn new() -> Self {
        let mut e = Env::default();
        e.set_config(soroban_sdk::testutils::EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        e.mock_all_auths();
        let policy = e.register(OrbitCapPolicy, ());
        let account = Address::generate(&e);
        let rule = map![&e, (symbol_short!("id"), 0u32.into_val(&e))];
        let merchant = MuxedAddress::from(Address::generate(&e));
        let config = Config {
            cfo: Address::generate(&e),
            token: Address::generate(&e),
            allowed_merchants: vec![&e, merchant.clone()],
            max_per_tx: 50,
            rolling_limit: 100,
            period_ledgers: 10,
        };
        OrbitCapPolicyClient::new(&e, &policy).install(&config, &rule, &account);
        Self {
            e,
            policy,
            account,
            rule,
            config,
            merchant,
        }
    }
    fn client(&self) -> OrbitCapPolicyClient<'_> {
        OrbitCapPolicyClient::new(&self.e, &self.policy)
    }
    fn spend(&self, to: &MuxedAddress, amount: i128, name: &str) -> Result<(), Error> {
        let e = &self.e;
        let ctx = Context::Contract(ContractContext {
            contract: self.config.token.clone(),
            fn_name: Symbol::new(e, name),
            args: vec![e, self.account.to_val(), to.to_val(), amount.into_val(e)],
        });
        match self.client().try_enforce(
            &ctx,
            &vec![e, self.config.cfo.to_val()],
            &self.rule,
            &self.account,
        ) {
            Ok(Ok(())) => Ok(()),
            Err(Ok(err)) => Err(err.try_into().unwrap()),
            other => panic!("unexpected {other:?}"),
        }
    }
    fn pay(&self, n: i128) -> Result<(), Error> {
        self.spend(&self.merchant, n, "transfer")
    }
    fn spent(&self) -> i128 {
        self.client().state(&self.account, &0).spent
    }
}
#[test]
fn exact_ceiling() {
    let f = Fixture::new();
    assert_eq!(f.pay(50), Ok(()));
    assert_eq!(f.spent(), 50);
}
#[test]
fn rogue_does_not_debit() {
    let f = Fixture::new();
    assert_eq!(
        f.spend(&Address::generate(&f.e).into(), 1, "transfer"),
        Err(Error::MerchantNotAllowed)
    );
    assert_eq!(f.spent(), 0);
}
#[test]
fn both_mux_types_bind_id_and_base() {
    let f = Fixture::new();
    let mut c = f.config.clone();
    for base in [
        MuxedAddress::generate(&f.e).address(),
        Address::generate(&f.e),
    ] {
        let allowed = MuxedAddress::new(base.clone(), 42);
        c.allowed_merchants = vec![&f.e, allowed.clone()];
        f.client().update_policy(&f.account, &0, &c);
        assert_eq!(f.spend(&allowed, 1, "transfer"), Ok(()));
        assert_eq!(
            f.spend(&MuxedAddress::new(base.clone(), 43), 1, "transfer"),
            Err(Error::MerchantNotAllowed)
        );
        assert_eq!(
            f.spend(&base.into(), 1, "transfer"),
            Err(Error::MerchantNotAllowed)
        );
    }
}
#[test]
fn ceiling_and_invalid_amounts() {
    let f = Fixture::new();
    for n in [51, 0, -1, i128::MAX] {
        assert_eq!(f.pay(n), Err(Error::PerTxLimitExceeded));
    }
}
#[test]
fn exact_sliding_window() {
    let f = Fixture::new();
    f.e.ledger().set_sequence_number(5);
    f.pay(20).unwrap();
    f.pay(30).unwrap();
    f.e.ledger().set_sequence_number(14);
    f.pay(50).unwrap();
    assert_eq!(f.pay(1), Err(Error::RollingBudgetExceeded));
    f.e.ledger().set_sequence_number(15);
    assert_eq!(f.spent(), 50);
    f.pay(50).unwrap();
    assert_eq!(f.pay(1), Err(Error::RollingBudgetExceeded));
}
#[test]
fn rejects_non_transfer_and_wrong_asset() {
    let mut f = Fixture::new();
    for name in ["approve", "transfer_from", "burn"] {
        assert_eq!(
            f.spend(&f.merchant, 1, name),
            Err(Error::OnlyTransferAllowed)
        );
    }
    f.config.token = Address::generate(&f.e);
    assert_eq!(f.pay(1), Err(Error::OnlyTransferAllowed));
}
#[test]
fn freeze_preserves_budget() {
    let f = Fixture::new();
    f.pay(30).unwrap();
    f.client().freeze_agent(&f.account, &0);
    assert_eq!(f.pay(1), Err(Error::AgentFrozen));
    f.client().unfreeze_agent(&f.account, &0);
    f.pay(20).unwrap();
    assert_eq!(f.spent(), 50);
}
#[test]
fn admin_needs_cfo() {
    let f = Fixture::new();
    f.e.mock_auths(&[]);
    assert!(f.client().try_freeze_agent(&f.account, &0).is_err());
    assert!(f.client().try_unfreeze_agent(&f.account, &0).is_err());
    assert!(f
        .client()
        .try_update_policy(&f.account, &0, &f.config)
        .is_err());
    assert!(f.client().try_uninstall(&f.rule, &f.account).is_err());
    assert!(!f.client().state(&f.account, &0).frozen);
}
#[test]
fn editing_limits_and_preview_never_reset_spend() {
    let f = Fixture::new();
    f.pay(50).unwrap();
    let mut c = f.config.clone();
    c.rolling_limit = 55;
    f.client().update_policy(&f.account, &0, &c);
    assert_eq!(f.client().preview(&f.account, &0, &f.merchant, &5), 0);
    assert_eq!(f.pay(6), Err(Error::RollingBudgetExceeded));
    assert_eq!(f.spent(), 50);
}

impl Fixture {
    fn limits(&self, per_tx: i128, rolling: i128) {
        let mut c = self.config.clone();
        c.max_per_tx = per_tx;
        c.rolling_limit = rolling;
        self.client().update_policy(&self.account, &0, &c);
    }

    fn refused_call(&self, function: &str, args: Vec<Val>, signers: Vec<Val>) {
        let before = self.client().state(&self.account, &0);
        let ctx = Context::Contract(ContractContext {
            contract: self.config.token.clone(),
            fn_name: Symbol::new(&self.e, function),
            args,
        });
        let result = self
            .client()
            .try_enforce(&ctx, &signers, &self.rule, &self.account);
        assert!(matches!(result, Err(Ok(err)) if err == Error::OnlyTransferAllowed.into()));
        let after = self.client().state(&self.account, &0);
        assert_eq!(after.spent, before.spent);
        assert_eq!(after.buckets, before.buckets);
    }

    fn authorize(&self, signer: &Address, fn_name: &str, args: Vec<Val>) {
        self.e.mock_auths(&[MockAuth {
            address: signer,
            invoke: &MockAuthInvoke {
                contract: &self.policy,
                fn_name,
                args,
                sub_invokes: &[],
            },
        }]);
    }
}

#[test]
fn same_ledger_total_reaches_i128_max_without_wrapping() {
    let f = Fixture::new();
    f.limits(i128::MAX, i128::MAX);
    f.pay(i128::MAX - 1).unwrap();
    f.pay(1).unwrap();
    assert_eq!(f.pay(1), Err(Error::RollingBudgetExceeded));
    let s = f.client().state(&f.account, &0);
    assert_eq!(s.spent, i128::MAX);
    assert_eq!(s.buckets.len(), 1);
    assert_eq!(s.buckets.get(f.e.ledger().sequence()), Some(i128::MAX));
}

#[test]
fn max_stroops_in_a_later_bucket_cannot_overflow_total() {
    let f = Fixture::new();
    f.limits(i128::MAX, i128::MAX);
    f.e.ledger().set_sequence_number(4);
    f.pay(1).unwrap();
    f.e.ledger().set_sequence_number(13);
    assert_eq!(f.pay(i128::MAX), Err(Error::RollingBudgetExceeded));
    assert_eq!(f.spent(), 1);
    f.e.ledger().set_sequence_number(14);
    f.pay(i128::MAX).unwrap();
    assert_eq!(f.spent(), i128::MAX);
}

#[test]
fn signed_extremes_and_zero_never_create_a_debit_or_credit() {
    let f = Fixture::new();
    f.pay(7).unwrap();
    for n in [i128::MIN, i128::MIN + 1, -1, 0, i128::MAX] {
        assert_eq!(f.pay(n), Err(Error::PerTxLimitExceeded));
        assert_eq!(f.spent(), 7);
    }
}

#[test]
fn reduced_cap_below_maximal_spend_stays_closed_until_expiry() {
    let f = Fixture::new();
    f.limits(i128::MAX, i128::MAX);
    f.e.ledger().set_sequence_number(1);
    f.pay(i128::MAX).unwrap();
    f.limits(1, 1);
    assert_eq!(f.pay(1), Err(Error::RollingBudgetExceeded));
    assert_eq!(f.spent(), i128::MAX);
    f.e.ledger().set_sequence_number(11);
    f.pay(1).unwrap();
    assert_eq!(f.spent(), 1);
}

#[test]
fn ledger_zero_expires_at_period_not_before() {
    let f = Fixture::new();
    f.e.ledger().set_sequence_number(0);
    f.pay(50).unwrap();
    f.e.ledger().set_sequence_number(9);
    assert_eq!(f.spent(), 50);
    f.e.ledger().set_sequence_number(10);
    assert_eq!(f.spent(), 0);
    assert!(f.client().state(&f.account, &0).buckets.is_empty());
}

#[test]
fn adjacent_ledgers_expire_one_at_a_time_even_during_freeze() {
    let f = Fixture::new();
    for (ledger, n) in [(5, 23), (6, 31), (7, 46)] {
        f.e.ledger().set_sequence_number(ledger);
        f.pay(n).unwrap();
    }
    f.client().freeze_agent(&f.account, &0);
    for (ledger, expected) in [(14, 100), (15, 77), (16, 46), (17, 0)] {
        f.e.ledger().set_sequence_number(ledger);
        assert_eq!(f.spent(), expected);
        assert_eq!(f.pay(1), Err(Error::AgentFrozen));
    }
    f.client().unfreeze_agent(&f.account, &0);
    f.pay(50).unwrap();
    assert_eq!(f.spent(), 50);
}

// Compare every result to an independent, fixed-size history. Multiple calls
// in one ledger, skipped ledgers, and rejected attempts share the same trace.
#[test]
fn deterministic_trace_matches_an_independent_sliding_sum() {
    let f = Fixture::new();
    let mut history = [(0u32, 0i128); 48];
    let mut ledger = 0;
    for i in 0..history.len() {
        ledger += [0, 1, 1, 0, 7, 3, 10, 1][i % 8];
        f.e.ledger().set_sequence_number(ledger);
        let n = [50, 25, 26, 25, 51, 0, 1, 47, 49][i % 9];
        let prior: i128 = history[..i]
            .iter()
            .filter(|(at, _)| ledger - at < 10)
            .map(|(_, amount)| amount)
            .sum();
        let expected = if !(1..=50).contains(&n) {
            Err(Error::PerTxLimitExceeded)
        } else if prior + n > 100 {
            Err(Error::RollingBudgetExceeded)
        } else {
            history[i] = (ledger, n);
            Ok(())
        };
        assert_eq!(f.pay(n), expected);
        let state = f.client().state(&f.account, &0);
        assert_eq!(state.spent, prior + history[i].1);
        assert!(state.buckets.len() <= 10);
    }
}

#[test]
fn approval_with_expiration_is_refused_before_payment_checks() {
    let f = Fixture::new();
    f.pay(19).unwrap();
    f.client().freeze_agent(&f.account, &0);
    let e = &f.e;
    f.refused_call(
        "approve",
        vec![
            e,
            f.account.to_val(),
            f.merchant.to_val(),
            1i128.into_val(e),
            100u32.into_val(e),
        ],
        vec![e, f.config.cfo.to_val()],
    );
}

#[test]
fn delegated_transfer_with_four_arguments_is_refused() {
    let f = Fixture::new();
    let e = &f.e;
    f.refused_call(
        "transfer_from",
        vec![
            e,
            f.merchant.to_val(),
            f.account.to_val(),
            f.merchant.to_val(),
            1i128.into_val(e),
        ],
        vec![e, f.config.cfo.to_val()],
    );
}

#[test]
fn burn_with_two_arguments_is_refused() {
    let f = Fixture::new();
    let e = &f.e;
    f.refused_call(
        "burn",
        vec![e, f.account.to_val(), 1i128.into_val(e)],
        vec![e, f.config.cfo.to_val()],
    );
}

#[test]
fn transfer_requires_signer_and_matching_source() {
    let f = Fixture::new();
    let e = &f.e;
    let to = f.merchant.to_val();
    let amount: Val = 1i128.into_val(e);
    f.refused_call("transfer", vec![e, f.account.to_val(), to, amount], vec![e]);
    f.refused_call(
        "transfer",
        vec![e, f.config.cfo.to_val(), to, amount],
        vec![e, f.config.cfo.to_val()],
    );
}

#[test]
fn transfer_requires_exact_arity_and_argument_types() {
    let f = Fixture::new();
    let e = &f.e;
    let from = f.account.to_val();
    let to = f.merchant.to_val();
    let amount: Val = 1i128.into_val(e);
    for args in [
        vec![e],
        vec![e, from, to],
        vec![e, from, to, amount, amount],
        vec![e, from, amount, amount],
        vec![e, from, to, 1u32.into_val(e)],
    ] {
        f.refused_call("transfer", args, vec![e, f.config.cfo.to_val()]);
    }
}

#[test]
fn freeze_and_unfreeze_are_idempotent_for_budget_and_status() {
    let f = Fixture::new();
    f.pay(37).unwrap();
    let before = f.client().state(&f.account, &0);
    for frozen in [true, true, false, false] {
        if frozen {
            f.client().freeze_agent(&f.account, &0);
            assert_eq!(f.pay(1), Err(Error::AgentFrozen));
        } else {
            f.client().unfreeze_agent(&f.account, &0);
            assert_eq!(f.client().preview(&f.account, &0, &f.merchant, &1), 62);
        }
        let after = f.client().state(&f.account, &0);
        assert_eq!(after.frozen, frozen);
        assert_eq!(after.spent, before.spent);
        assert_eq!(after.buckets, before.buckets);
    }
}

#[test]
fn account_cannot_substitute_for_cfo_on_freeze() {
    let f = Fixture::new();
    let args: Vec<Val> = (&f.account, 0u32).into_val(&f.e);
    f.authorize(&f.account, "freeze_agent", args.clone());
    assert!(f.client().try_freeze_agent(&f.account, &0).is_err());
    assert!(!f.client().state(&f.account, &0).frozen);
    f.authorize(&f.config.cfo, "freeze_agent", args);
    f.client().freeze_agent(&f.account, &0);
    assert!(f.client().state(&f.account, &0).frozen);
}

#[test]
fn cfo_cannot_substitute_for_account_on_uninstall() {
    let f = Fixture::new();
    let args: Vec<Val> = (&f.rule, &f.account).into_val(&f.e);
    f.authorize(&f.config.cfo, "uninstall", args.clone());
    assert!(f.client().try_uninstall(&f.rule, &f.account).is_err());
    assert_eq!(f.spent(), 0);
    f.authorize(&f.account, "uninstall", args);
    f.client().uninstall(&f.rule, &f.account);
    assert!(
        matches!(f.client().try_state(&f.account, &0), Err(Ok(err)) if err == Error::MissingRule.into())
    );
}

#[test]
fn unauthenticated_enforcement_cannot_change_state() {
    let f = Fixture::new();
    f.e.mock_auths(&[]);
    let ctx = Context::Contract(ContractContext {
        contract: f.config.token.clone(),
        fn_name: symbol_short!("transfer"),
        args: vec![
            &f.e,
            f.account.to_val(),
            f.merchant.to_val(),
            1i128.into_val(&f.e),
        ],
    });
    assert!(f
        .client()
        .try_enforce(
            &ctx,
            &vec![&f.e, f.config.cfo.to_val()],
            &f.rule,
            &f.account
        )
        .is_err());
    assert_eq!(f.spent(), 0);
}

#[test]
fn updates_preserve_authority_asset_and_period() {
    let f = Fixture::new();
    f.pay(10).unwrap();
    let mut other_cfo = f.config.clone();
    other_cfo.cfo = Address::generate(&f.e);
    let mut other_token = f.config.clone();
    other_token.token = Address::generate(&f.e);
    let mut other_period = f.config.clone();
    other_period.period_ledgers += 1;
    for c in [other_cfo, other_token, other_period] {
        assert!(
            matches!(f.client().try_update_policy(&f.account, &0, &c), Err(Ok(err)) if err == Error::InvalidConfig.into())
        );
        let state = f.client().state(&f.account, &0);
        assert_eq!(state.config.cfo, f.config.cfo);
        assert_eq!(state.config.token, f.config.token);
        assert_eq!(state.config.period_ledgers, 10);
        assert_eq!(state.spent, 10);
    }
}
