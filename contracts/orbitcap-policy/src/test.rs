use super::*;
use soroban_sdk::{
    auth::ContractContext,
    map,
    testutils::{Address as _, Ledger, MuxedAddress as _},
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
