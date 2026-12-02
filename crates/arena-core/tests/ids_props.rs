use arena_core::ids::*;
use proptest::prelude::*;
use std::collections::HashSet;

#[test]
fn feistel_is_a_permutation_for_a_few_keys() {
    for key in [0u32, 1, 0xDEAD_BEEF] {
        let seen: HashSet<u32> = (0..COUNTER_SPACE).map(|x| feistel17(key, x)).collect();
        assert_eq!(seen.len(), COUNTER_SPACE as usize);
        assert!(seen.iter().all(|&v| v < COUNTER_SPACE));
    }
}

#[test]
fn keys_give_different_permutations() {
    assert_ne!(feistel17(1, 12345), feistel17(2, 12345));
}

#[test]
fn text_form_is_fixed_width_and_strict() {
    assert_eq!(GameId::new(0).unwrap().to_base62(), "00000000");
    assert_eq!(GameId::parse("00000000").unwrap().get(), 0);
    assert_eq!(GameId::parse("0000000"), Err(IdError::BadLength));
    assert_eq!(GameId::parse("000000000"), Err(IdError::BadLength));
    assert_eq!(GameId::parse("0000000-"), Err(IdError::BadChar));
    assert_eq!(GameId::parse("zzzzzzzz"), Err(IdError::Overflow));
    assert_eq!(GameId::decode("héllo".as_bytes()), Err(IdError::BadLength));
    assert!(GameId::new(MAX_ID + 1).is_none());
    let max = GameId::new(MAX_ID).unwrap();
    assert_eq!(GameId::parse(&max.to_base62()).unwrap(), max);
}

#[test]
fn generator_is_unique_and_survives_counter_wrap_and_clock_regress() {
    let mut g = GameIdGen::new(7);
    let t = EPOCH_2026_UNIX_SECS + 10;
    let mut seen = HashSet::new();
    let mut last_secs = 0;
    for i in 0..(COUNTER_SPACE as u64 + 50) {
        // clock goes backwards after the wrap: still unique and never regresses
        let now = if i > 1000 { t - 5 } else { t };
        let id = g.next(now).unwrap();
        assert!(seen.insert(id));
        assert!(id.secs() >= last_secs);
        last_secs = id.secs();
    }
    assert_eq!(last_secs, 11);
    assert_eq!(
        g.next(EPOCH_2026_UNIX_SECS - 1),
        Err(IdError::TimeOutOfRange)
    );
}

#[test]
fn resume_from_the_maximum_id_never_repeats() {
    let t = EPOCH_2026_UNIX_SECS + 100;
    for key in [0u32, 9, 0xDEAD_BEEF] {
        let mut g = GameIdGen::new(key);
        let mut issued = HashSet::new();
        // fill part of one second, including a backwards clock step
        for i in 0..5000u64 {
            let now = if i > 2500 { t - 3 } else { t };
            assert!(issued.insert(g.next(now).unwrap()));
        }
        // the permuted counter makes the last id issued not the maximum one
        let max = *issued.iter().max().unwrap();
        let mut r = GameIdGen::resume(key, max);
        for now in [t, t - 3, t + 1] {
            for _ in 0..200 {
                let id = r.next(now).unwrap();
                assert!(issued.insert(id), "duplicate {id:?}");
                assert!(id > max);
            }
        }
    }
}

#[test]
fn resume_after_a_full_second_moves_on() {
    let t = EPOCH_2026_UNIX_SECS + 5;
    let mut g = GameIdGen::new(3);
    let mut issued = HashSet::new();
    for _ in 0..COUNTER_SPACE {
        issued.insert(g.next(t).unwrap());
    }
    let max = *issued.iter().max().unwrap();
    let mut r = GameIdGen::resume(3, max);
    assert!(issued.insert(r.next(t).unwrap()));
    assert_eq!(r.next(t + 10).unwrap().secs(), 15);
}

proptest! {
    #[test]
    fn feistel_bijective(key: u32, x in 0u32..COUNTER_SPACE) {
        let y = feistel17(key, x);
        prop_assert!(y < COUNTER_SPACE);
        prop_assert_eq!(feistel17_inv(key, y), x);
        prop_assert_eq!(feistel17(key, feistel17_inv(key, x)), x);
    }

    #[test]
    fn base62_round_trip(raw in 0u64..=MAX_ID) {
        let id = GameId::new(raw).unwrap();
        let text = id.encode();
        prop_assert_eq!(text.len(), ID_LEN);
        prop_assert_eq!(GameId::decode(&text).unwrap(), id);
    }

    #[test]
    fn string_order_equals_numeric_order(a in 0u64..=MAX_ID, b in 0u64..=MAX_ID) {
        let (ia, ib) = (GameId::new(a).unwrap(), GameId::new(b).unwrap());
        prop_assert_eq!(ia.to_base62().cmp(&ib.to_base62()), a.cmp(&b));
    }

    #[test]
    fn decode_never_panics(bytes in proptest::collection::vec(any::<u8>(), 0..16)) {
        let _ = GameId::decode(&bytes);
    }

    #[test]
    fn order_by_id_equals_order_by_time(
        key: u32,
        mut times in proptest::collection::vec(0u64..1_000_000, 2..40),
    ) {
        times.sort_unstable();
        let mut g = GameIdGen::new(key);
        let ids: Vec<GameId> = times
            .iter()
            .map(|t| g.next(EPOCH_2026_UNIX_SECS + t).unwrap())
            .collect();
        for (w, t) in ids.windows(2).zip(times.windows(2)) {
            if t[0] < t[1] {
                prop_assert!(w[0] < w[1]);
                prop_assert!(w[0].to_base62() < w[1].to_base62());
            }
            prop_assert!(w[0].secs() <= w[1].secs());
        }
    }
}
