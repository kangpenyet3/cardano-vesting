# Linear Vesting

> Spesifikasi ringkas dari `vesting/linear` (ContractsLibrary).
> Dokumen acuan lengkap: `docs/vesting/spec.md` di
> `input-output-hk/contracts-library`.
> Implementasi: validator `on-chain/validators/linear_vesting.ak` adalah
> wrapper tipis atas `contracts_library/vesting/linear` dari package
> `input-output-hk/contracts-library-aiken` v0.2.0 (dependency di
> `on-chain/aiken.toml`).
> Blueprint: `blueprint/plutus.json` (validator `linear_vesting`).

## Ringkasan

Satu instance vesting mengunci sekeranjang aset untuk satu **beneficiary** dan
melepasnya secara linear antara `start_time` dan `end_time`. Kapan pun,
beneficiary boleh menarik porsi yang sudah vested; sisanya tetap terkunci
dengan syarat yang sama. Sebelum `start_time` tidak ada yang bisa diklaim;
pada atau setelah `end_time` semuanya bisa diklaim. Jadwal ditetapkan saat
lock dan tidak pernah berubah. Setelah `recovery_time` (selalu setelah
`end_time`), **locker** boleh menarik kembali sisa yang tidak diklaim.

## Aktor

| Aktor | Peran |
|---|---|
| Locker (grantor) | Membuat UTxO vesting. Setelah `recovery_time` boleh `Cancel` dan menarik sisa. Tidak punya kuasa atas dana yang sudah vested, tidak bisa menarik apa pun sebelum `recovery_time`. |
| Beneficiary | Satu-satunya pihak yang boleh `Claim` sesuai jadwal. Diidentifikasi oleh `Credential` (key, multisig, DAO, atau smart wallet). |

## Datum (inline, CIP-32)

| Field | Tipe | Arti |
|---|---|---|
| `beneficiary` | `Credential` | Yang boleh `Claim` mulai `start_time`. |
| `locker` | `Credential` | Yang boleh `Cancel` setelah `recovery_time`. |
| `vesting` | list `(policy_id, asset_name, total_quantity)` | Kumpulan aset asal. Harus **strictly ascending** berdasarkan `(policy_id, asset_name)` (ada `("", "")` paling dulu) dan setiap `total_quantity >= 0`. |
| `start_time` | POSIX ms | Vesting mulai. |
| `end_time` | POSIX ms | Vesting selesai. |
| `recovery_time` | POSIX ms | Locker boleh recovery. Harus `> end_time`. |

Datum **immutable**: setiap continuation output harus mereproduksi datum
byte-for-byte, di alamat lengkap yang sama (payment + stake credential).

## Redeemer

| Redeemer | Aksi |
|---|---|
| `Claim` | Beneficiary menarik maksimal porsi vested saat ini. |
| `Cancel` | Locker menarik sisa setelah `recovery_time`. |

## Fungsi vesting

```
vested(T, start, end, now) =
    0                                  jika now <= start
    T                                  jika now >= end
    floor(T * (now - start) / (end - start))   selain itu
```

`now` adalah **lower bound** dari validity range transaksi. Sisa yang harus
tetap terkunci per aset: `T - vested(T, start, end, now)`.

## Aturan validator

### `Claim`

- **C0** — Datum sehat: `start_time < end_time`, bundle strictly ascending,
  semua total `>= 0`. (Juga melindungi dari pembagian nol di `vested`.)
- **C1** — Beneficiary terotorisasi: key ada di `extra_signatories`, atau
  script dipanggil lewat withdrawal di transaksi yang sama (withdraw-0).
- **C2** — Input yang dibelanjakan memakai **inline datum** (datum hash
  ditolak); continuation harus mereproduksi datum itu byte-for-byte.
- **C3/C4** — *Count-preserving continuations*: bila `k` input berbagi alamat
  dan datum yang sama persis, transaksi harus membawa minimal `k`
  continuation, **masing-masing** menyimpan minimal `total - vested(now)`
  per aset. Satu output tidak bisa memenuhi beberapa input, dan `k` instance
  tidak bisa digabung menjadi lebih sedikit UTxO.
- **C9** — Continuation bersih: hanya ada dan aset yang terdaftar di
  `vesting`, tanpa reference script.
- **Full claim** (`now >= end_time`): tidak perlu continuation; seluruh
  bundle boleh diambil.
- **Lower bound tak terbatas**: dianggap belum ada yang vested (B3), jadi
  klaim hanya lolos bila continuation menyimpan seluruh bundle.

### `Cancel`

- **C6** — Locker terotorisasi (key atau script, sama seperti C1).
- **C7** — `now > recovery_time` secara **strict** (lower bound tepat di
  `recovery_time` ditolak) dan `start_time < end_time < recovery_time`.
- Tanpa continuation output.

## Transaksi (bentuk off-chain)

### Lock

Output kontrak dengan inline datum `VestingDatum`, value menutup semua total
di `vesting` (+ ada untuk min-UTxO). Validasi lock adalah tanggung jawab
off-chain: `start_time < end_time < recovery_time`, bundle ascending,
datum inline. On-chain tidak memvalidasi lock.

### Claim (parsial)

Satu continuation per instance yang dibelanjakan, di alamat yang sama,
datum sama, menyimpan minimal sisa per aset. Sisa klaim boleh ke mana saja
(biasanya beneficiary).

### Claim (penuh, `now >= end_time`)

Tanpa continuation; seluruh bundle boleh diambil.

### Cancel

Setelah `recovery_time`, locker mengambil sisa. Validity lower bound harus
`> recovery_time` (praktis: `recovery_time + 1` ms atau lebih).

## Invarian

1. **I1** — Klaim hanya oleh beneficiary yang terotorisasi.
2. **I2** — Tidak ada over-release: kumulatif yang ditarik per aset tidak
   pernah melebihi `vested(now)`, bahkan lintas transaksi (aturan
   count-preserving).
3. **I3** — Jadwal dan delegasi tidak bisa diubah di tengah jalan.
4. **I3a** — Continuation bersih (hanya ada + aset terdaftar, tanpa
   reference script).
5. **I4** — Setelah `end_time`, bundle bebas diambil penuh.
6. **I5** — Cancel hanya oleh locker dan hanya setelah `recovery_time`.
7. **I6** — Validator hanya menegaskan tentang input/output-nya sendiri,
   validity range, dan otorisasi — tidak pernah tentang jumlah total
   input/output transaksi.

## Catatan implementasi

- **Validator `linear_vesting` tanpa parameter.** Satu script address untuk
  semua instance; instance dibedakan oleh datum.
- **Implementasi memakai ContractsLibrary upstream.** Validator
  `on-chain/validators/linear_vesting.ak` adalah wrapper tipis yang
  dispatch `Claim`/`Cancel` ke `contracts_library/vesting/linear`
  (`validate_claim`/`validate_cancel`) dari package
  `input-output-hk/contracts-library-aiken` v0.2.0; tipe datum/redeemer
  (`VestingDatum`, `VestingRedeemer`, `VestedAsset`) berasal dari
  `contracts_library/vesting/types`. Tidak ada logika vesting yang
  ditulis ulang di repo ini.
  Bila persetujuan itu datang, modul ini bisa diganti dengan import upstream
  tanpa mengubah validator, datum, atau nama validator di blueprint.
- **Test**: `aiken check` — 27 test (5 fungsi `vested` + 22 validator),
  mencakup klaim sebelum start, klaim parsial tepat-vested, klaim penuh
  tanpa continuation, cancel sebelum/tepat/setelah `recovery_time`, klaim
  oleh non-beneficiary, beneficiary script via withdrawal, datum hash,
  bundle duplikat, jadwal malformed, continuation kotor, alamat salah,
  dan aturan count-preserving dua input (merge attempt ditolak).
