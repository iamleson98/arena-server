use arena_core::pairing::*;
use std::time::Instant;

fn seek(user: u64, rating: i16) -> Seek {
    Seek {
        user,
        rating,
        provisional: false,
        waited_cs: 0,
        color_pref: ColorPref::Random,
        last_color: None,
        ip_hash: 0,
        device_hash: 0,
        last_opponent: None,
        rated: true,
    }
}

fn users(p: &[(u64, u64)]) -> Vec<u64> {
    let mut v: Vec<u64> = p.iter().flat_map(|&(a, b)| [a, b]).collect();
    v.sort_unstable();
    v
}

#[test]
fn window_widens_linearly() {
    assert_eq!(window(0), 50);
    assert_eq!(window(1500), 275);
    assert_eq!(window(3000), 500);
    assert_eq!(window(u64::MAX), 500);
}

#[test]
fn pairs_within_window_only() {
    assert_eq!(pair(&[seek(1, 1500), seek(2, 1550)]).len(), 1);
    assert!(pair(&[seek(1, 1500), seek(2, 1551)]).is_empty());
}

#[test]
fn the_wider_window_decides() {
    let mut a = seek(1, 1900);
    a.waited_cs = 3000; // window 500
    let b = seek(2, 1500); // fresh, window 50, gap 400
    assert_eq!(pair(&[a, b]).len(), 1);
    assert_eq!(pair(&[b, a]).len(), 1);
    let c = seek(3, 1300); // gap 600 is beyond both
    assert!(pair(&[a, c]).is_empty());
    let mut d = seek(4, 1500);
    d.waited_cs = 1000; // window 200, gap 400 still beyond both with a fresh a
    assert!(pair(&[seek(1, 1900), d]).is_empty());
}

#[test]
fn nearest_rating_wins() {
    let p = pair(&[seek(1, 1500), seek(2, 1540), seek(3, 1505)]);
    assert_eq!(p.len(), 1);
    assert_eq!(users(&p), vec![1, 3]);
}

#[test]
fn avoids_last_opponent_either_direction() {
    let mut a = seek(1, 1500);
    a.last_opponent = Some(2);
    assert!(pair(&[a, seek(2, 1500)]).is_empty());
    let p = pair(&[a, seek(2, 1500), seek(3, 1530)]);
    assert_eq!(users(&p), vec![1, 3]);
    let mut b = seek(2, 1500);
    b.last_opponent = Some(1);
    assert!(pair(&[seek(1, 1500), b]).is_empty());
}

#[test]
fn last_opponent_block_lapses_after_a_long_wait() {
    let mut a = seek(1, 1500);
    a.last_opponent = Some(2);
    let mut b = seek(2, 1500);
    b.last_opponent = Some(1);
    a.waited_cs = REMATCH_AFTER_CS - 1;
    b.waited_cs = REMATCH_AFTER_CS - 1;
    assert!(pair(&[a, b]).is_empty());
    // either side's wait is enough, and a two-player pool re-pairs after 60 s
    a.waited_cs = REMATCH_AFTER_CS;
    assert_eq!(pair(&[a, b]).len(), 1);
    b.waited_cs = REMATCH_AFTER_CS;
    a.waited_cs = 0;
    assert_eq!(pair(&[a, b]).len(), 1);
}

#[test]
fn seeks_are_deduplicated_by_user_keeping_the_longest_wait() {
    let mut long = seek(1, 1500);
    long.waited_cs = 3000;
    let fresh = seek(1, 1500);
    // user 1 listed twice: never paired with itself, and only once with user 2
    let p = pair(&[fresh, seek(2, 1550), long]);
    assert_eq!(p.len(), 1);
    assert_eq!(users(&p), vec![1, 2]);
    // the kept seek is the long one: its window (500) reaches a 1900
    let mut far = seek(1, 1900);
    far.waited_cs = 3000;
    let p = pair(&[seek(1, 1900), far, seek(2, 1500)]);
    assert_eq!(p.len(), 1);
}

#[test]
fn identical_hard_colour_requests_never_pair() {
    let mut a = seek(1, 1500);
    let mut b = seek(2, 1500);
    a.color_pref = ColorPref::White;
    b.color_pref = ColorPref::White;
    assert!(pair(&[a, b]).is_empty());
    a.color_pref = ColorPref::Black;
    b.color_pref = ColorPref::Black;
    assert!(pair(&[a, b]).is_empty());
    let c = seek(3, 1500);
    assert_eq!(users(&pair(&[a, b, c])).len(), 2);
}

#[test]
fn rated_same_ip_or_device_refused_but_casual_allowed() {
    let mut a = seek(1, 1500);
    let mut b = seek(2, 1500);
    a.ip_hash = 9;
    b.ip_hash = 9;
    assert!(pair(&[a, b]).is_empty());
    a.ip_hash = 0;
    b.ip_hash = 0;
    a.device_hash = 5;
    b.device_hash = 5;
    assert!(pair(&[a, b]).is_empty());
    a.rated = false;
    b.rated = false;
    assert_eq!(pair(&[a, b]).len(), 1);
    // unknown (0) hashes never match each other
    let (mut c, mut d) = (seek(3, 1500), seek(4, 1500));
    c.ip_hash = 0;
    d.ip_hash = 0;
    assert_eq!(pair(&[c, d]).len(), 1);
}

#[test]
fn refusals_by_the_same_network_rules_are_counted() {
    let on = |user, ip_hash, device_hash| Seek {
        ip_hash,
        device_hash,
        ..seek(user, 1500)
    };
    // Each of the two seeks is served in turn and probes the other: two refusals per pair. One
    // address counts as network even when the device is the same too.
    for (seeks, expected) in [
        ([on(1, 9, 0), on(2, 9, 0)], (2, 0)),
        ([on(1, 8, 5), on(2, 9, 5)], (0, 2)),
        ([on(1, 9, 5), on(2, 9, 5)], (2, 0)),
    ] {
        let mut skipped = Skipped::default();
        assert!(pair_counting(&seeks, &mut skipped).is_empty());
        assert_eq!((skipped.network, skipped.device), expected);
    }
    // Other rules are not counted: one address outside the window, and casual pools.
    let mut skipped = Skipped::default();
    let far = Seek {
        rating: 2000,
        ..on(2, 9, 5)
    };
    assert!(pair_counting(&[on(1, 9, 5), far], &mut skipped).is_empty());
    let casual = |user| Seek {
        rated: false,
        ..on(user, 9, 5)
    };
    assert_eq!(
        pair_counting(&[casual(6), casual(7)], &mut skipped).len(),
        1
    );
    assert_eq!(skipped, Skipped::default());
}

#[test]
fn colour_preferences_and_balance() {
    let mut a = seek(1, 1500);
    let mut b = seek(2, 1500);
    a.color_pref = ColorPref::Black;
    assert_eq!(pair(&[a, b]), vec![(2, 1)]);
    // hint clash (both want white through the balance hint), tie: lower id
    a.color_pref = ColorPref::Random;
    a.last_color = Some(Color::Black);
    b.last_color = Some(Color::Black);
    assert_eq!(pair(&[a, b]), vec![(1, 2)]);
    b.waited_cs = 10; // clash, longer waiter
    a.waited_cs = 0;
    assert_eq!(pair(&[a, b]), vec![(2, 1)]);
    // balance hint: user 1 last played white, so gets black
    let mut a = seek(1, 1500);
    a.last_color = Some(Color::White);
    assert_eq!(pair(&[a, seek(2, 1500)]), vec![(2, 1)]);
    // explicit preference beats the hint
    let mut b = seek(2, 1500);
    b.color_pref = ColorPref::Black;
    a.last_color = Some(Color::Black); // hint says white
    assert_eq!(pair(&[a, b]), vec![(1, 2)]);
    let mut c = seek(2, 1500);
    c.color_pref = ColorPref::White;
    a.last_color = Some(Color::Black);
    assert_eq!(pair(&[a, c]), vec![(2, 1)]);
}

#[test]
fn deterministic_regardless_of_input_order() {
    let seeks: Vec<Seek> = (0..200)
        .map(|i| {
            let mut s = seek(i + 1, 1400 + ((i * 37) % 200) as i16);
            s.waited_cs = (i * 13) % 400;
            s.ip_hash = if i % 5 == 0 { 7 } else { 0 };
            s
        })
        .collect();
    let base = pair(&seeks);
    let mut rev = seeks.clone();
    rev.reverse();
    assert_eq!(base, pair(&rev));
    let mut rot = seeks.clone();
    rot.rotate_left(77);
    assert_eq!(base, pair(&rot));
    assert_eq!(base, pair(&seeks));
    let mut u = users(&base);
    u.dedup();
    assert_eq!(u.len(), base.len() * 2);
}

#[test]
fn self_pair_never() {
    assert!(pair(&[seek(1, 1500), seek(1, 1500)]).is_empty());
    assert!(pair(&[]).is_empty());
}

#[test]
fn pathological_pools_stay_bounded() {
    // 10k seeks, all same rating and same ip: every candidate is rejected, probes are capped.
    let mut all_same: Vec<Seek> = (0..10_000).map(|i| seek(i + 1, 1500)).collect();
    for s in &mut all_same {
        s.ip_hash = 3;
    }
    let t = Instant::now();
    assert!(pair(&all_same).is_empty());
    assert!(t.elapsed().as_secs() < 5);

    let spread: Vec<Seek> = (0..10_000)
        .map(|i| {
            let mut s = seek(i + 1, 800 + ((i * 7919) % 1800) as i16);
            s.waited_cs = (i * 31) % 4000;
            s
        })
        .collect();
    let t = Instant::now();
    let p = pair(&spread);
    assert!(t.elapsed().as_secs() < 5, "took {:?}", t.elapsed());
    assert!(p.len() > 4_000);
    let mut u = users(&p);
    u.dedup();
    assert_eq!(u.len(), p.len() * 2);
}
