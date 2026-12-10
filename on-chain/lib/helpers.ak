//// Test helpers for the linear vesting validator.
////
//// Mock datums, inputs, outputs and transactions used by the tests in
//// `validators/linear_vesting.ak`. Nothing here is on-chain logic.

use aiken/builtin
use aiken/collection/list
use cardano/address.{
  Address, Credential, Script, VerificationKey, from_script,
  from_verification_key,
}
use cardano/assets.{Assets}
use cardano/transaction.{Datum, Input, Output, OutputReference}
use contracts_library/vesting/types.{VestedAsset, VestingDatum}

// --- Test identities (28-byte hashes) ---------------------------------------

pub const beneficiary_vkh =
  #"11111111111111111111111111111111111111111111111111111111"

pub const locker_vkh =
  #"22222222222222222222222222222222222222222222222222222222"

pub const other_vkh =
  #"33333333333333333333333333333333333333333333333333333333"

pub const beneficiary_script_hash =
  #"44444444444444444444444444444444444444444444444444444444"

pub const test_policy_id =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

pub const spam_policy_id =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

/// "VEST" as bytes.
pub const test_token_name = #"56455354"

pub const spam_token_name = #"5350414d"

pub const vesting_script_hash =
  #"99999999999999999999999999999999999999999999999999999999"

/// The address of the vesting script (payment credential only; the
/// validator only ever compares addresses for equality).
pub fn script_address() -> Address {
  from_script(vesting_script_hash)
}

/// An unrelated address, for negative tests.
pub fn other_address() -> Address {
  from_verification_key(other_vkh)
}

// --- Mock datum / value ------------------------------------------------------

/// A well-formed datum: 2_000_000 lovelace + 1_000 VEST vesting linearly
/// from t=1000 to t=2000, recoverable by the locker after t=3000.
/// The vesting list is strictly ascending: ada ("", "") first.
pub fn mock_vesting_datum() -> VestingDatum {
  VestingDatum {
    beneficiary: VerificationKey(beneficiary_vkh),
    locker: VerificationKey(locker_vkh),
    vesting: [
      VestedAsset { policy: "", name: "", total: 2000000 },
      VestedAsset { policy: test_policy_id, name: test_token_name, total: 1000 },
    ],
    start_time: 1000,
    end_time: 2000,
    recovery_time: 3000,
  }
}

/// The full locked bundle matching `mock_vesting_datum`.
pub fn locked_value() -> Assets {
  assets.from_lovelace(2000000)
    |> assets.add(test_policy_id, test_token_name, 1000)
}

/// Encode a `VestingDatum` as Plutus `Data`, following Aiken's canonical
/// encoding: one constructor (index 0) with the fields in declaration
/// order; a `Credential` is constructor 0 (`VerificationKey`) or 1
/// (`Script`). Used to build inline datums in tests.
pub fn datum_data(datum: VestingDatum) -> Data {
  builtin.constr_data(
    0,
    [
      credential_data(datum.beneficiary),
      credential_data(datum.locker),
      builtin.list_data(list.map(datum.vesting, asset_data)),
      builtin.i_data(datum.start_time),
      builtin.i_data(datum.end_time),
      builtin.i_data(datum.recovery_time),
    ],
  )
}

fn credential_data(credential: Credential) -> Data {
  when credential is {
    VerificationKey(vkh) -> builtin.constr_data(0, [builtin.b_data(vkh)])
    Script(script_hash) -> builtin.constr_data(1, [builtin.b_data(script_hash)])
  }
}

fn asset_data(asset: VestedAsset) -> Data {
  builtin.constr_data(
    0,
    [
      builtin.b_data(asset.policy),
      builtin.b_data(asset.name),
      builtin.i_data(asset.total),
    ],
  )
}

/// A continuation value holding `token_quantity` VEST and
/// `lovelace_quantity` lovelace.
pub fn continuation_value(token_quantity: Int, lovelace_quantity: Int) -> Assets {
  assets.from_lovelace(lovelace_quantity)
    |> assets.add(test_policy_id, test_token_name, token_quantity)
}

/// A continuation value holding `token_quantity` VEST and
/// `lovelace_quantity` lovelace, plus one unlisted SPAM token.
pub fn dirty_value(token_quantity: Int, lovelace_quantity: Int) -> Assets {
  continuation_value(token_quantity, lovelace_quantity)
    |> assets.add(spam_policy_id, spam_token_name, 1)
}

// --- Mock transaction pieces -------------------------------------------------

pub fn mock_output_reference(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

pub fn mock_input(
  output_reference: OutputReference,
  address: Address,
  value: Assets,
  datum: Datum,
) -> Input {
  Input {
    output_reference,
    output: Output { address, value, datum, reference_script: None },
  }
}

pub fn mock_output(address: Address, value: Assets, datum: Datum) -> Output {
  Output { address, value, datum, reference_script: None }
}
