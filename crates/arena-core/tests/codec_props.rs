use arena_core::codec::*;
use proptest::prelude::*;

fn status() -> impl Strategy<Value = Status> {
    prop_oneof![
        Just(Status::Created),
        Just(Status::Started),
        Just(Status::Aborted),
        Just(Status::Mate),
        Just(Status::Resign),
        Just(Status::Stalemate),
        Just(Status::Timeout),
        Just(Status::DrawAgreed),
        Just(Status::Repetition),
        Just(Status::Fifty),
        Just(Status::Insufficient),
        Just(Status::OutOfTime),
        Just(Status::VariantEnd),
        Just(Status::Abandoned),
        Just(Status::NoStart),
    ]
}

fn outcome() -> impl Strategy<Value = Outcome> {
    prop_oneof![
        Just(Outcome::None),
        Just(Outcome::White),
        Just(Outcome::Black),
        Just(Outcome::Draw)
    ]
}

fn moves_clocks() -> impl Strategy<Value = (Vec<u16>, Vec<u32>)> {
    (0usize..200).prop_flat_map(|n| {
        (
            proptest::collection::vec(any::<u16>(), n),
            proptest::collection::vec(any::<u32>(), n),
        )
    })
}

fn header() -> impl Strategy<Value = CreateRec> {
    (
        (
            any::<u64>(),
            any::<u64>(),
            any::<u64>(),
            any::<u32>(),
            any::<u32>(),
        ),
        (
            any::<bool>(),
            any::<u8>(),
            any::<u64>(),
            any::<u8>(),
            any::<u64>(),
        ),
    )
        .prop_map(
            |(
                (game_id, white, black, initial_cs, increment_cs),
                (rated, perf, start_ms, flags, source_id),
            )| CreateRec {
                game_id,
                white,
                black,
                initial_cs,
                increment_cs,
                rated,
                perf,
                start_ms,
                flags,
                source_id,
            },
        )
}

fn create() -> impl Strategy<Value = JournalRec> {
    header().prop_map(JournalRec::Create)
}

fn mv() -> impl Strategy<Value = JournalRec> {
    (
        any::<u64>(),
        any::<u32>(),
        any::<u16>(),
        any::<u32>(),
        any::<u64>(),
    )
        .prop_map(|(game_id, ply, packed_move, clk_after_cs, recv_ms)| {
            JournalRec::Move(MoveRec {
                game_id,
                ply,
                packed_move,
                clk_after_cs,
                recv_ms,
            })
        })
}

fn snapshot() -> impl Strategy<Value = JournalRec> {
    (
        header(),
        moves_clocks(),
        any::<u32>(),
        any::<u32>(),
        status(),
    )
        .prop_map(|(header, (moves, clk_cs), white_cs, black_cs, status)| {
            JournalRec::Snapshot(SnapshotRec {
                header,
                moves,
                clk_cs,
                white_cs,
                black_cs,
                status,
            })
        })
}

fn end() -> impl Strategy<Value = JournalRec> {
    (any::<u64>(), status(), outcome(), any::<u64>()).prop_map(
        |(game_id, status, outcome, end_ms)| {
            JournalRec::End(EndRec {
                game_id,
                status,
                outcome,
                end_ms,
            })
        },
    )
}

fn any_rec() -> impl Strategy<Value = JournalRec> {
    prop_oneof![create(), mv(), snapshot(), end()]
}

fn encoded(rec: &JournalRec) -> Vec<u8> {
    let mut out = Vec::new();
    rec.encode(&mut out).unwrap();
    out
}

proptest! {
    #[test]
    fn record_round_trip(rec in any_rec()) {
        let bytes = encoded(&rec);
        prop_assert_eq!(JournalRec::decode(&bytes).unwrap(), rec);
    }

    #[test]
    fn archive_round_trip((moves, clk) in moves_clocks()) {
        let blob = encode_archive(&moves, &clk).unwrap();
        prop_assert_eq!(decode_archive(&blob).unwrap(), (moves, clk));
    }

    #[test]
    fn arbitrary_bytes_never_panic(bytes in proptest::collection::vec(any::<u8>(), 0..300)) {
        let _ = JournalRec::decode(&bytes);
        let _ = decode_archive(&bytes);
    }

    #[test]
    fn truncated_encodings_error_never_panic(rec in any_rec(), cut in any::<prop::sample::Index>()) {
        let bytes = encoded(&rec);
        let n = cut.index(bytes.len());
        prop_assert!(JournalRec::decode(&bytes[..n]).is_err());
    }

    #[test]
    fn bit_flips_never_panic(rec in any_rec(), at in any::<prop::sample::Index>(), bit in 0u8..8) {
        let mut bytes = encoded(&rec);
        let i = at.index(bytes.len());
        bytes[i] ^= 1 << bit;
        let _ = JournalRec::decode(&bytes);
    }

    #[test]
    fn archive_corruption_never_panics(
        (moves, clk) in moves_clocks(),
        at in any::<prop::sample::Index>(),
        bit in 0u8..8,
        cut in any::<prop::sample::Index>(),
    ) {
        let blob = encode_archive(&moves, &clk).unwrap();
        let n = cut.index(blob.len());
        prop_assert!(decode_archive(&blob[..n]).is_err());
        let mut flipped = blob.clone();
        let i = at.index(flipped.len());
        flipped[i] ^= 1 << bit;
        let _ = decode_archive(&flipped);
    }

    #[test]
    fn trailing_bytes_rejected(rec in any_rec(), extra in 1u8..255) {
        let mut bytes = encoded(&rec);
        bytes.push(extra);
        prop_assert!(JournalRec::decode(&bytes).is_err());
    }
}

#[test]
fn size_caps_enforced() {
    let n = MAX_PLIES + 1;
    assert_eq!(
        encode_archive(&vec![0; n], &vec![0; n]),
        Err(CodecError::TooLarge)
    );
    assert_eq!(encode_archive(&[1], &[]), Err(CodecError::LengthMismatch));
    // a blob that claims more plies than the cap is refused without allocating
    let mut blob = vec![VERSION];
    write_varint(&mut blob, (MAX_PLIES + 1) as u64);
    assert_eq!(decode_archive(&blob), Err(CodecError::TooLarge));
    // a huge claimed count with no data is truncated, not a giant allocation
    let mut blob = vec![VERSION];
    write_varint(&mut blob, u64::MAX);
    assert_eq!(decode_archive(&blob), Err(CodecError::TooLarge));
    assert_eq!(
        decode_archive(&vec![VERSION; MAX_ARCHIVE_BYTES + 1]),
        Err(CodecError::TooLarge)
    );
}

#[test]
fn maximal_archive_and_snapshot_round_trip_within_the_caps() {
    assert_eq!(MAX_PLIES, 18_000);
    assert_eq!(MAX_ARCHIVE_BYTES, 128 * 1024);
    // worst case clock deltas: alternate 0 and u32::MAX (zigzag needs 5 bytes each)
    let m = vec![0x7fffu16; MAX_PLIES];
    let c: Vec<u32> = (0..MAX_PLIES)
        .map(|i| if (i / 2) % 2 == 0 { 0 } else { u32::MAX })
        .collect();
    let blob = encode_archive(&m, &c).unwrap();
    assert!(blob.len() <= MAX_ARCHIVE_BYTES, "{}", blob.len());
    assert_eq!(decode_archive(&blob).unwrap(), (m.clone(), c.clone()));

    let rec = JournalRec::Snapshot(SnapshotRec {
        header: CreateRec {
            game_id: u64::MAX,
            white: u64::MAX,
            black: u64::MAX,
            initial_cs: u32::MAX,
            increment_cs: u32::MAX,
            rated: true,
            perf: 255,
            start_ms: u64::MAX,
            flags: 255,
            source_id: u64::MAX,
        },
        moves: m,
        clk_cs: c,
        white_cs: u32::MAX,
        black_cs: u32::MAX,
        status: Status::Started,
    });
    assert_eq!(JournalRec::decode(&encoded(&rec)).unwrap(), rec);
    // one ply more is refused on both paths
    let n = MAX_PLIES + 1;
    assert_eq!(
        encode_archive(&vec![0; n], &vec![0; n]),
        Err(CodecError::TooLarge)
    );
}

#[test]
fn non_canonical_varints_are_rejected() {
    // End record: version, tag, game_id varint, status, outcome, end_ms
    let canonical = [VERSION, 4, 1, 1, 1, 0];
    assert!(JournalRec::decode(&canonical).is_ok());
    // game_id 1 padded with a zero continuation group
    let padded = [VERSION, 4, 0x81, 0x00, 1, 1, 0];
    assert_eq!(JournalRec::decode(&padded), Err(CodecError::BadVarint));
    // zero padded to two bytes
    let padded_zero = [VERSION, 4, 0x80, 0x00, 1, 1, 0];
    assert_eq!(JournalRec::decode(&padded_zero), Err(CodecError::BadVarint));
    // a plain zero is fine
    assert!(JournalRec::decode(&[VERSION, 4, 0, 1, 1, 0]).is_ok());
    let mut blob = vec![VERSION, 0x80, 0x00];
    assert_eq!(decode_archive(&blob), Err(CodecError::BadVarint));
    blob = vec![VERSION, 0];
    assert_eq!(decode_archive(&blob), Ok((vec![], vec![])));
}

#[test]
fn rejects_bad_headers_and_enums() {
    assert_eq!(JournalRec::decode(&[]), Err(CodecError::Truncated));
    assert_eq!(JournalRec::decode(&[9, 1]), Err(CodecError::BadVersion(9)));
    assert_eq!(
        JournalRec::decode(&[VERSION, 99]),
        Err(CodecError::BadTag(99))
    );
    // varint longer than 10 bytes or overflowing u64
    let mut bad = vec![VERSION, 4];
    bad.extend_from_slice(&[0xff; 10]);
    assert_eq!(JournalRec::decode(&bad), Err(CodecError::BadVarint));
    // unknown status byte in an End record
    assert_eq!(
        JournalRec::decode(&[VERSION, 4, 1, 200, 0, 0]),
        Err(CodecError::BadEnum("status"))
    );
}

#[test]
fn archive_of_a_forty_move_game_is_compact() {
    let moves: Vec<u16> = (0..80).map(|i| 0x1000 + i).collect();
    let clk: Vec<u32> = (0..80u32).map(|i| 18_000 - (i / 2) * 150 + 200).collect();
    let blob = encode_archive(&moves, &clk).unwrap();
    assert!(blob.len() < 400, "{}", blob.len());
}
