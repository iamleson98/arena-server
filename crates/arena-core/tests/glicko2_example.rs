use arena_core::glicko2::*;

fn assert_close(a: f64, b: f64, tol: f64) {
    assert!((a - b).abs() < tol, "{a} vs {b}");
}

#[test]
fn glickman_worked_example() {
    let out = rate_period(
        Glicko {
            rating: 1500.0,
            rd: 200.0,
            sigma: 0.06,
        },
        &[
            Match {
                rating: 1400.0,
                rd: 30.0,
                score: 1.0,
            },
            Match {
                rating: 1550.0,
                rd: 100.0,
                score: 0.0,
            },
            Match {
                rating: 1700.0,
                rd: 300.0,
                score: 0.0,
            },
        ],
        0.5,
    );
    assert_close(out.rating, 1464.06, 0.01);
    assert_close(out.rd, 151.52, 0.01);
    assert_close(out.sigma, 0.05999, 0.00001);
}

#[test]
fn no_matches_only_inflates_rd() {
    let out = rate_period(
        Glicko {
            rating: 1500.0,
            rd: 100.0,
            sigma: 0.06,
        },
        &[],
        TAU,
    );
    assert_close(out.rating, 1500.0, 1e-9);
    assert!(out.rd > 100.0 && out.rd < 101.0);
}

fn established(r: f64, rd: f64) -> Rating {
    Rating {
        mu_display: r,
        rd,
        sigma: 0.06,
        nb: 20,
        last_ms: 0,
    }
}

#[test]
fn pair_update_is_symmetric_and_uses_pre_game_values() {
    let w = established(1600.0, 80.0);
    let b = established(1500.0, 120.0);
    let (uw, ub) = update_pair(&w, &b, Score::Win, 0).unwrap();
    assert_eq!(uw, update(&w, &b, Score::Win, 0).unwrap());
    assert_eq!(ub, update(&b, &w, Score::Loss, 0).unwrap());
    assert!(uw.new.mu_display > w.mu_display);
    assert!(ub.new.mu_display < b.mu_display);
    assert_eq!(uw.change.before, 1600);
    assert_eq!(ub.change.before, 1500);
    assert_eq!(uw.change.delta, uw.new.display() - 1600);
    assert_eq!(uw.new.nb, 21);
}

#[test]
fn draw_between_equals_changes_nothing_but_rd() {
    let a = established(1500.0, 100.0);
    let (ua, ub) = update_pair(&a, &a, Score::Draw, 0).unwrap();
    assert_close(ua.new.mu_display, 1500.0, 1e-6);
    assert_close(ub.new.mu_display, 1500.0, 1e-6);
    assert!(ua.new.rd < 100.0);
}

#[test]
fn inactivity_inflates_rd_by_days() {
    let a = established(1500.0, 60.0);
    assert_close(a.inflated(0).rd, 60.0, 1e-9);
    let later = a.inflated(30 * PERIOD_MS);
    assert!(later.rd > 60.0 && later.rd < RD_MAX);
    assert_close(a.inflated(u64::MAX).rd, RD_MAX, 1e-9);
    assert_close(Rating::initial().inflated(10 * PERIOD_MS).rd, RD_MAX, 1e-9);
}

#[test]
fn clamps_and_floor() {
    let low = established(405.0, 50.0);
    let high = established(2800.0, 50.0);
    let u = update(&low, &high, Score::Loss, 0).unwrap();
    assert!(u.new.mu_display >= RATING_FLOOR);
    let tiny = established(1500.0, RD_MIN);
    let u = update(&tiny, &tiny, Score::Draw, 0).unwrap();
    assert!(u.new.rd >= RD_MIN);
    assert!(Rating::initial().is_provisional());
    assert!(!established(1500.0, 110.0).is_provisional());
}

#[test]
fn period_is_lilas_periods_per_day() {
    let per_day = 86_400_000.0 / PERIOD_MS as f64;
    assert_close(per_day, 0.21436, 1e-6);
}

#[test]
fn invalid_inputs_are_errors_never_nan() {
    let ok = established(1500.0, 80.0);
    let with = |f: fn(&mut Rating)| {
        let mut r = ok;
        f(&mut r);
        update(&r, &ok, Score::Win, 0)
    };
    assert_eq!(
        with(|r| r.mu_display = f64::NAN),
        Err(RatingError::NotFinite("rating"))
    );
    assert_eq!(
        with(|r| r.rd = f64::INFINITY),
        Err(RatingError::NotFinite("rd"))
    );
    assert_eq!(with(|r| r.rd = 0.0), Err(RatingError::OutOfRange("rd")));
    assert_eq!(with(|r| r.rd = -3.0), Err(RatingError::OutOfRange("rd")));
    assert_eq!(
        with(|r| r.rd = RD_MAX + 1.0),
        Err(RatingError::OutOfRange("rd"))
    );
    assert_eq!(
        with(|r| r.sigma = 0.0),
        Err(RatingError::OutOfRange("sigma"))
    );
    assert_eq!(
        with(|r| r.sigma = f64::NAN),
        Err(RatingError::NotFinite("sigma"))
    );
    assert_eq!(
        with(|r| r.mu_display = 99_999.0),
        Err(RatingError::OutOfRange("rating"))
    );
    // the opponent is validated too
    let mut bad = ok;
    bad.rd = f64::NAN;
    assert!(update(&ok, &bad, Score::Draw, 0).is_err());
    assert!(update_pair(&bad, &ok, Score::Draw, 0).is_err());
}

#[test]
fn rating_stays_inside_the_stored_range() {
    let top = established(RATING_MAX, 50.0);
    let weak = established(RATING_FLOOR, 50.0);
    let u = update(&top, &weak, Score::Win, 0).unwrap();
    assert!(u.new.mu_display <= RATING_MAX);
    assert!(u.new.validate().is_ok());
}
