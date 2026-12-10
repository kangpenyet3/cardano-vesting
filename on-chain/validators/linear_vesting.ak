//// Linear vesting spending validator.
////
//// A thin wrapper that dispatches on the redeemer and delegates to the
//// reusable logic in ContractsLibrary (`contracts_library/vesting/linear`).
//// The validator carries no
//// parameters: one script address serves every vesting instance, which
//// are distinguished by their datum. See `spec/vesting.md`.

use aiken/crypto.{VerificationKeyHash}
use aiken/interval
use cardano/address.{Script}
use cardano/transaction.{
  DatumHash, InlineDatum, Input, Output, OutputReference, Transaction,
  find_input, placeholder,
}
use contracts_library/vesting/linear
use contracts_library/vesting/types.{
  Cancel, Claim, VestedAsset, VestingDatum, VestingRedeemer,
}
use helpers.{
  beneficiary_script_hash, beneficiary_vkh, continuation_value, datum_data,
  dirty_value, locked_value, locker_vkh, mock_input, mock_output,
  mock_output_reference, mock_vesting_datum, other_address, other_vkh,
  script_address, test_policy_id, test_token_name,
}

validator linear_vesting {
  spend(
    datum: Option<VestingDatum>,
    redeemer: VestingRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(vesting_datum) = datum
    when redeemer is {
      Claim -> {
        expect Some(own_input) = find_input(self.inputs, own_ref)
        linear.validate_claim(vesting_datum, own_input.output, self)
      }
      Cancel -> linear.validate_cancel(vesting_datum, self)
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------
// Schedule used by every test (see helpers.mock_vesting_datum):
//   2_000_000 lovelace + 1_000 VEST, start = 1000, end = 2000,
//   recovery = 3000. At now = 1500 exactly half has vested
//   (500 VEST + 1_000_000 lovelace).

/// Build a claim/cancel transaction around the given inputs/outputs.
fn vesting_tx(
  inputs: List<Input>,
  outputs: List<Output>,
  now: Int,
  signatories: List<VerificationKeyHash>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs,
    outputs,
    validity_range: interval.after(now),
    extra_signatories: signatories,
  }
}

/// The spent vesting input at `own_ref`, carrying `datum` inline.
fn vesting_input(own_ref: OutputReference, datum: VestingDatum) -> Input {
  mock_input(
    own_ref,
    script_address(),
    locked_value(),
    InlineDatum(datum_data(datum)),
  )
}

/// A continuation output holding `token_quantity` VEST and
/// `lovelace_quantity` lovelace, at the vesting address with `datum`.
fn continuation(
  datum: VestingDatum,
  token_quantity: Int,
  lovelace_quantity: Int,
) -> Output {
  mock_output(
    script_address(),
    continuation_value(token_quantity, lovelace_quantity),
    InlineDatum(datum_data(datum)),
  )
}

// --- Claim: before start (vested = 0) ----------------------------------------

test success_claim_before_start_keeps_everything() {
  let datum = mock_vesting_datum()
  let own_ref = mock_output_reference(0)
  let tx = vesting_tx(
    [vesting_input(own_ref, datum)],
    [continuation(datum, 1000, 2000000)],
    500,
    [beneficiary_vkh],
  )
  linear_vesting.spend(Some(datum), Claim, own_ref, tx)
}

test fail_claim_before_start_takes_funds() fail {
  let datum = mock_vesting_datum()
  let own_ref = mock_output_reference(0)
  // One VEST short of the full 1_000 that must stay locked pre-start.
  let tx = vesting_tx(
    [vesting_input(own_ref, datum)],
    [continuation(datum, 999, 2000000)],
    500,
    [beneficiary_vkh],
  )
  linear_vesting.spend(Some(datum), Claim, own_ref, tx)
}

test fail_claim_unbounded_below() fail {
  // No finite lower bound: ContractsLibrary requires a finite lower
  // bound (spec C5), so the claim is rejected even though the
  // continuation keeps the full bundle.
  let datum = mock_vesting_datum()
  let own_ref = mock_output_reference(0)
  let tx = Transaction {
    ..placeholder,
    inputs: [vesting_input(own_ref, datum)],
    outputs: [continuation(datum, 1000, 2000000)],
    extra_signatories: [beneficiary_vkh],
  }
  linear_vesting.spend(Some(datum), Claim, own_ref, tx)
}

// --- Claim: partial (start <= now < end) --------------------------------------

test success_partial_claim_releases_exact_vested() {
  // now = 1500: half vested (500 VEST + 1_000_000 lovelace); the
  // continuation keeps exactly the unvested remainder.
  let datum = mock_vesting_datum()
  let own_ref = mock_output_reference(0)
  let tx = vesting_tx(
    [vesting_input(own_ref, datum)],
    [continuation(datum, 500, 1000000)],
    1500,
    [beneficiary_vkh],
  )
  linear_vesting.spend(Some(datum), Claim, own_ref, tx)
}

test fail_partial_claim_takes_one_too_many() fail {
  // Continuation one VEST short of the required remainder.
  let datum = mock_vesting_datum()
  let own_ref = mock_output_reference(0)
  let tx = vesting_tx(
    [vesting_input(own_ref, datum)],
    [continuation(datum, 499, 1000000)],
    1500,
    [beneficiary_vkh],
  )
  linear_vesting.spend(Some(datum), Claim, own_ref, tx)
}

test fail_claim_by_non_beneficiary() fail {
  let datum = mock_vesting_datum()
  let own_ref = mock_output_reference(0)
  let tx = vesting_tx(
    [vesting_input(own_ref, datum)],
    [continuation(datum, 500, 1000000)],
    1500,
    [other_vkh],
  )
  linear_vesting.spend(Some(datum), Claim, own_ref, tx)
}

test fail_claim_dirty_continuation() fail {
  // Continuation smuggles an unlisted SPAM token (C9/I3a).
  let datum = mock_vesting_datum()
  let own_ref = mock_output_reference(0)
  let tx = vesting_tx(
    [vesting_input(own_ref, datum)],
    [
      mock_output(
        script_address(),
        dirty_value(500, 1000000),
        InlineDatum(datum_data(datum)),
      ),
    ],
    1500,
    [beneficiary_vkh],
  )
  linear_vesting.spend(Some(datum), Claim, own_ref, tx)
}

test fail_claim_continuation_wrong_address() fail {
  // Continuation at a different address is not a continuation (C3).
  let datum = mock_vesting_datum()
  let own_ref = mock_output_reference(0)
  let tx = vesting_tx(
    [vesting_input(own_ref, datum)],
    [
      mock_output(
        other_address(),
        continuation_value(500, 1000000),
        InlineDatum(datum_data(datum)),
      ),
    ],
    1500,
    [beneficiary_vkh],
  )
  linear_vesting.spend(Some(datum), Claim, own_ref, tx)
}

test fail_claim_datum_hash_input() fail {
  // Spent input carries a datum hash instead of an inline datum (C2/R4).
  let datum = mock_vesting_datum()
  let own_ref = mock_output_reference(0)
  let tx = vesting_tx(
    [
      mock_input(
        own_ref,
        script_address(),
        locked_value(),
        DatumHash(
          #"0000000000000000000000000000000000000000000000000000000000000000",
        ),
      ),
    ],
    [continuation(datum, 500, 1000000)],
    1500,
    [beneficiary_vkh],
  )
  linear_vesting.spend(Some(datum), Claim, own_ref, tx)
}

test fail_claim_duplicate_asset_in_datum() fail {
  // Malformed bundle: the same asset listed twice (C0/R7).
  let datum = VestingDatum {
    ..mock_vesting_datum(),
    vesting: [
      VestedAsset { policy: "", name: "", total: 2000000 },
      VestedAsset { policy: test_policy_id, name: test_token_name, total: 1000 },
      VestedAsset { policy: test_policy_id, name: test_token_name, total: 1000 },
    ],
  }
  let own_ref = mock_output_reference(0)
  let tx = vesting_tx(
    [vesting_input(own_ref, datum)],
    [continuation(datum, 1000, 2000000)],
    500,
    [beneficiary_vkh],
  )
  linear_vesting.spend(Some(datum), Claim, own_ref, tx)
}

test fail_claim_malformed_schedule() fail {
  // start_time == end_time: unspendable by design (C0/R7).
  let datum = VestingDatum {
    ..mock_vesting_datum(),
    start_time: 2000,
    end_time: 2000,
  }
  let own_ref = mock_output_reference(0)
  let tx = vesting_tx(
    [vesting_input(own_ref, datum)],
    [continuation(datum, 1000, 2000000)],
    1500,
    [beneficiary_vkh],
  )
  linear_vesting.spend(Some(datum), Claim, own_ref, tx)
}

// --- Claim: multiple inputs, count-preserving continuations (§5.1) -----------

test success_claim_two_inputs_two_continuations() {
  let datum = mock_vesting_datum()
  let ref_a = mock_output_reference(0)
  let ref_b = mock_output_reference(1)
  let tx = vesting_tx(
    [vesting_input(ref_a, datum), vesting_input(ref_b, datum)],
    [continuation(datum, 500, 1000000), continuation(datum, 500, 1000000)],
    1500,
    [beneficiary_vkh],
  )
  linear_vesting.spend(Some(datum), Claim, ref_a, tx)
}

test fail_claim_two_inputs_one_continuation() fail {
  // Merge attempt: one continuation holding 2x the remainder still
  // fails — the count must stay at k = 2 (C4/R2).
  let datum = mock_vesting_datum()
  let ref_a = mock_output_reference(0)
  let ref_b = mock_output_reference(1)
  let tx = vesting_tx(
    [vesting_input(ref_a, datum), vesting_input(ref_b, datum)],
    [continuation(datum, 1000, 2000000)],
    1500,
    [beneficiary_vkh],
  )
  linear_vesting.spend(Some(datum), Claim, ref_a, tx)
}

// --- Claim: full (now >= end_time) -------------------------------------------

test success_full_claim_at_end_no_continuation() {
  let datum = mock_vesting_datum()
  let own_ref = mock_output_reference(0)
  let tx = vesting_tx(
    [vesting_input(own_ref, datum)],
    [],
    2000,
    [beneficiary_vkh],
  )
  linear_vesting.spend(Some(datum), Claim, own_ref, tx)
}

test success_full_claim_after_end_no_continuation() {
  let datum = mock_vesting_datum()
  let own_ref = mock_output_reference(0)
  let tx = vesting_tx(
    [vesting_input(own_ref, datum)],
    [],
    2500,
    [beneficiary_vkh],
  )
  linear_vesting.spend(Some(datum), Claim, own_ref, tx)
}

// --- Claim: script beneficiary -------------------------------------------------

test success_claim_script_beneficiary_via_withdrawal() {
  // Beneficiary is a script credential, invoked via a withdrawal (C1).
  let datum = VestingDatum {
    ..mock_vesting_datum(),
    beneficiary: Script(beneficiary_script_hash),
  }
  let own_ref = mock_output_reference(0)
  let tx = Transaction {
    ..placeholder,
    inputs: [vesting_input(own_ref, datum)],
    outputs: [continuation(datum, 500, 1000000)],
    validity_range: interval.after(1500),
    extra_signatories: [],
    withdrawals: [Pair(Script(beneficiary_script_hash), 0)],
  }
  linear_vesting.spend(Some(datum), Claim, own_ref, tx)
}

test fail_claim_script_beneficiary_without_withdrawal() fail {
  let datum = VestingDatum {
    ..mock_vesting_datum(),
    beneficiary: Script(beneficiary_script_hash),
  }
  let own_ref = mock_output_reference(0)
  let tx = vesting_tx(
    [vesting_input(own_ref, datum)],
    [continuation(datum, 500, 1000000)],
    1500,
    [],
  )
  linear_vesting.spend(Some(datum), Claim, own_ref, tx)
}

// --- Cancel ---------------------------------------------------------------------

test fail_cancel_before_recovery() fail {
  // After end_time but before recovery_time: too early (C7/R6).
  let datum = mock_vesting_datum()
  let own_ref = mock_output_reference(0)
  let tx = vesting_tx([vesting_input(own_ref, datum)], [], 2500, [locker_vkh])
  linear_vesting.spend(Some(datum), Cancel, own_ref, tx)
}

test fail_cancel_exactly_at_recovery() fail {
  // The range must be *strictly* after recovery_time (C7/R6).
  let datum = mock_vesting_datum()
  let own_ref = mock_output_reference(0)
  let tx = vesting_tx([vesting_input(own_ref, datum)], [], 3000, [locker_vkh])
  linear_vesting.spend(Some(datum), Cancel, own_ref, tx)
}

test success_cancel_after_recovery_by_locker() {
  let datum = mock_vesting_datum()
  let own_ref = mock_output_reference(0)
  let tx = vesting_tx([vesting_input(own_ref, datum)], [], 3001, [locker_vkh])
  linear_vesting.spend(Some(datum), Cancel, own_ref, tx)
}

test fail_cancel_after_recovery_by_non_locker() fail {
  let datum = mock_vesting_datum()
  let own_ref = mock_output_reference(0)
  let tx = vesting_tx(
    [vesting_input(own_ref, datum)],
    [],
    3001,
    [beneficiary_vkh],
  )
  linear_vesting.spend(Some(datum), Cancel, own_ref, tx)
}

test fail_cancel_malformed_schedule() fail {
  // end_time == recovery_time: never cancellable (C7/R6).
  let datum = VestingDatum { ..mock_vesting_datum(), recovery_time: 2000 }
  let own_ref = mock_output_reference(0)
  let tx = vesting_tx([vesting_input(own_ref, datum)], [], 3001, [locker_vkh])
  linear_vesting.spend(Some(datum), Cancel, own_ref, tx)
}

// ---------------------------------------------------------------------------
// Tests — the vesting function (ContractsLibrary `linear.vested_quantity`)
// ---------------------------------------------------------------------------

test vested_is_zero_before_start() {
  linear.vested_quantity(1000, 1000, 2000, 999) == 0
}

test vested_is_zero_at_start() {
  linear.vested_quantity(1000, 1000, 2000, 1000) == 0
}

test vested_is_linear_mid_schedule() {
  linear.vested_quantity(1000, 1000, 2000, 1500) == 500
}

test vested_floors_fractional_amounts() {
  // floor(3 * 1 / 2) = 1, never over-releases.
  linear.vested_quantity(3, 0, 2, 1) == 1
}

test vested_is_total_at_and_after_end() {
  linear.vested_quantity(1000, 1000, 2000, 2000) == 1000 && linear.vested_quantity(
    1000,
    1000,
    2000,
    9999,
  ) == 1000
}
