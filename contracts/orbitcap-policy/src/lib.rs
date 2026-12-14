#![no_std]
use soroban_sdk::{
    auth::Context, contract, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, symbol_short, Address, Env, Map, MuxedAddress, Symbol, TryFromVal, Val, Vec,
};

// OZ 0.8 passes ContextRule as a symbol map. Keep its wire ABI without
// linking its v28 host: v30 is required to distinguish muxed contracts.
type Rule = Map<Symbol, Val>;
type Key = (Address, u32);

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AgentFrozen = 4101,
    MerchantNotAllowed = 4102,
    PerTxLimitExceeded = 4103,
    RollingBudgetExceeded = 4104,
    OnlyTransferAllowed = 4105,
    InvalidConfig = 4106,
    MissingRule = 4107,
}

#[contracttype]
#[derive(Clone, Debug)]
pub struct Config {
    pub cfo: Address,
    pub token: Address,
    pub allowed_merchants: Vec<MuxedAddress>,
    pub max_per_tx: i128,
    pub rolling_limit: i128,
    pub period_ledgers: u32,
}

#[contracttype]
#[derive(Clone)]
pub struct State {
    pub config: Config,
    pub frozen: bool,
    pub spent: i128,
    pub buckets: Map<u32, i128>,
}

#[contractevent]
pub struct PolicyInstalled {
    #[topic]
    pub account: Address,
    #[topic]
    pub rule_id: u32,
    pub config: Config,
}
#[contractevent]
pub struct SpendAuthorized {
    #[topic]
    pub agent: Address,
    #[topic]
    pub rule_id: u32,
    pub merchant: MuxedAddress,
    pub amount: i128,
    pub remaining_budget: i128,
    pub ledger: u32,
}

macro_rules! change_event {
    ($name:ident) => {
        #[contractevent]
        pub struct $name {
            #[topic]
            pub account: Address,
            #[topic]
            pub rule_id: u32,
            pub cfo: Address,
            pub ledger: u32,
        }
    };
}
change_event!(AgentFrozen);
change_event!(AgentUnfrozen);
change_event!(PolicyUpdated);
change_event!(PolicyRemoved);

fn rule_id(e: &Env, rule: &Rule) -> u32 {
    u32::try_from_val(e, &rule.get(symbol_short!("id")).unwrap()).unwrap()
}

fn validate(e: &Env, c: &Config) {
    if c.max_per_tx <= 0
        || c.rolling_limit < c.max_per_tx
        || c.allowed_merchants.len() > 32
        || !(1..=128).contains(&c.period_ledgers)
    {
        panic_with_error!(e, Error::InvalidConfig);
    }
}

// Each ledger has one bucket, so storage is bounded by the window size.
// The interval is (now - period, now], including at ledger zero.
fn read(e: &Env, key: &Key) -> State {
    let mut s: State = e
        .storage()
        .persistent()
        .get(key)
        .unwrap_or_else(|| panic_with_error!(e, Error::MissingRule));
    let now = e.ledger().sequence();
    while let Some(first) = s.buckets.keys().first() {
        if now - first < s.config.period_ledgers {
            break;
        }
        s.spent -= s.buckets.get(first).unwrap();
        s.buckets.remove(first);
    }
    s
}

fn apply(e: &Env, s: &mut State, merchant: MuxedAddress, amount: i128) -> i128 {
    if s.frozen {
        panic_with_error!(e, Error::AgentFrozen);
    }
    if !s.config.allowed_merchants.contains(&merchant) {
        panic_with_error!(e, Error::MerchantNotAllowed);
    }
    if amount <= 0 || amount > s.config.max_per_tx {
        panic_with_error!(e, Error::PerTxLimitExceeded);
    }
    let remaining = s.config.rolling_limit - s.spent;
    if amount > remaining {
        panic_with_error!(e, Error::RollingBudgetExceeded);
    }
    let now = e.ledger().sequence();
    s.buckets.set(now, s.buckets.get(now).unwrap_or(0) + amount);
    s.spent += amount;
    remaining - amount
}

fn freeze(e: Env, account: Address, rule_id: u32, frozen: bool) {
    let key = (account.clone(), rule_id);
    let mut s = read(&e, &key);
    s.config.cfo.require_auth();
    s.frozen = frozen;
    e.storage().persistent().set(&key, &s);
    let cfo = s.config.cfo;
    let ledger = e.ledger().sequence();
    if frozen {
        AgentFrozen {
            account,
            rule_id,
            cfo,
            ledger,
        }
        .publish(&e);
    } else {
        AgentUnfrozen {
            account,
            rule_id,
            cfo,
            ledger,
        }
        .publish(&e);
    }
}

#[contract]
pub struct OrbitCapPolicy;

#[contractimpl]
impl OrbitCapPolicy {
    pub fn install(e: Env, config: Config, rule: Map<Symbol, Val>, account: Address) {
        account.require_auth();
        let rule_id = rule_id(&e, &rule);
        let key = (account.clone(), rule_id);
        validate(&e, &config);
        if e.storage().persistent().has(&key) {
            panic_with_error!(&e, Error::InvalidConfig);
        }
        e.storage().persistent().set(
            &key,
            &State {
                config: config.clone(),
                frozen: false,
                spent: 0,
                buckets: Map::new(&e),
            },
        );
        PolicyInstalled {
            account,
            rule_id,
            config,
        }
        .publish(&e);
    }

    pub fn uninstall(e: Env, rule: Map<Symbol, Val>, account: Address) {
        account.require_auth();
        let rule_id = rule_id(&e, &rule);
        let key = (account.clone(), rule_id);
        let cfo = read(&e, &key).config.cfo;
        e.storage().persistent().remove(&key);
        PolicyRemoved {
            account,
            rule_id,
            cfo,
            ledger: e.ledger().sequence(),
        }
        .publish(&e);
    }

    pub fn enforce(
        e: Env,
        context: Context,
        signers: Vec<Val>,
        rule: Map<Symbol, Val>,
        account: Address,
    ) {
        account.require_auth();
        let rule_id = rule_id(&e, &rule);
        let key = (account.clone(), rule_id);
        let mut s = read(&e, &key);
        let Context::Contract(call) = context else {
            panic_with_error!(&e, Error::OnlyTransferAllowed)
        };
        if signers.is_empty()
            || call.contract != s.config.token
            || call.fn_name != symbol_short!("transfer")
            || call.args.len() != 3
            || Address::try_from_val(&e, &call.args.get(0).unwrap()).ok() != Some(account.clone())
        {
            panic_with_error!(&e, Error::OnlyTransferAllowed);
        }
        let merchant = MuxedAddress::try_from_val(&e, &call.args.get(1).unwrap())
            .unwrap_or_else(|_| panic_with_error!(&e, Error::OnlyTransferAllowed));
        let amount = i128::try_from_val(&e, &call.args.get(2).unwrap())
            .unwrap_or_else(|_| panic_with_error!(&e, Error::OnlyTransferAllowed));
        let remaining_budget = apply(&e, &mut s, merchant.clone(), amount);
        e.storage().persistent().set(&key, &s);
        SpendAuthorized {
            agent: account,
            rule_id,
            merchant,
            amount,
            remaining_budget,
            ledger: e.ledger().sequence(),
        }
        .publish(&e);
    }

    pub fn state(e: Env, account: Address, rule_id: u32) -> State {
        read(&e, &(account, rule_id))
    }

    pub fn preview(
        e: Env,
        account: Address,
        rule_id: u32,
        merchant: MuxedAddress,
        amount: i128,
    ) -> i128 {
        apply(&e, &mut read(&e, &(account, rule_id)), merchant, amount)
    }

    pub fn freeze_agent(e: Env, account: Address, rule_id: u32) {
        freeze(e, account, rule_id, true);
    }

    pub fn unfreeze_agent(e: Env, account: Address, rule_id: u32) {
        freeze(e, account, rule_id, false);
    }

    pub fn update_policy(e: Env, account: Address, rule_id: u32, config: Config) {
        let key = (account.clone(), rule_id);
        let mut s = read(&e, &key);
        s.config.cfo.require_auth();
        validate(&e, &config);
        // A window change cannot recreate already expired history.
        if config.cfo != s.config.cfo
            || config.token != s.config.token
            || config.period_ledgers != s.config.period_ledgers
        {
            panic_with_error!(&e, Error::InvalidConfig);
        }
        s.config = config;
        e.storage().persistent().set(&key, &s);
        PolicyUpdated {
            account,
            rule_id,
            cfo: s.config.cfo,
            ledger: e.ledger().sequence(),
        }
        .publish(&e);
    }
}
#[cfg(test)]
mod test;
