//! Rematch slots (`docs/PROTOCOL.md` §7, D-50): two players of a finished game may play it again
//! with the colours swapped. The lobby opens a slot only when the shard says the game's `End`
//! record is committed (`Notice::EndDurable`, passed on by the shard runner after the commit),
//! so the rematch's `Create` can never commit before the old game's `End`. Slots are memory
//! only: a restart forgets them, which is safe because no game exists until its `Create`
//! commits.

use std::sync::Arc;
use std::sync::atomic::Ordering::Relaxed;

use arena_core::codec::FLAG_REMATCH;
use arena_core::game::Color;
use arena_core::ids::GameId;
use bytes::Bytes;

use super::{Cx, Lobby, Out, Party, Peek, Rated, TimeControl, To, Who, frame};
use crate::wire::{self, ErrCode};

/// An open offer of one player.
#[derive(Clone, Debug)]
pub(super) struct Offer {
    user: u64,
    name: Arc<str>,
    hint: i16,
    at_ms: u64,
}

/// The rematch of one finished game.
#[derive(Clone, Debug)]
pub(super) struct Slot {
    gid: [u8; 8],
    /// `[white, black]` of the finished game.
    users: [u64; 2],
    tc: TimeControl,
    rated: bool,
    opened_ms: u64,
    offer: Option<Offer>,
    /// A seat whose offer was declined may not offer again for this game.
    declined: [bool; 2],
}

impl Slot {
    fn seat(&self, user: u64) -> Option<usize> {
        self.users.iter().position(|&u| u == user)
    }
}

fn color(seat: usize) -> Color {
    if seat == 0 {
        Color::White
    } else {
        Color::Black
    }
}

/// The finished game's time control; lobby games always have whole seconds.
fn time_control(initial_cs: u32, increment_cs: u32) -> Option<TimeControl> {
    if !initial_cs.is_multiple_of(100) || !increment_cs.is_multiple_of(100) {
        return None;
    }
    TimeControl::new(initial_cs / 100, increment_cs / 100)
}

/// `rematch` to both players of `slot`.
fn tell_both(slot: &Slot, bytes: &Bytes, out: &mut Vec<Out>) {
    for user in slot.users {
        out.push(Out::Frame {
            to: To::User(user),
            bytes: bytes.clone(),
        });
    }
}

fn offer_over(slot: &Slot, offerer: u64, why: &str, out: &mut Vec<Out>) {
    let Some(seat) = slot.seat(offerer) else {
        return;
    };
    let bytes = frame(|buf| {
        wire::write_rematch(buf, &slot.gid, color(seat), false, None, Some(why));
    });
    tell_both(slot, &bytes, out);
}

/// A game whose `End` record is committed (`Notice::EndDurable`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Finished {
    pub game: u64,
    pub white: u64,
    pub black: u64,
    pub initial_cs: u32,
    pub increment_cs: u32,
    pub rated: bool,
}

impl Lobby {
    pub fn rematch_count(&self) -> usize {
        self.rematches.len()
    }

    /// The game's `End` is committed: opens its rematch slot. Each user keeps only the slot of
    /// their latest game. A slot that cannot be opened (cap, an odd time control) is simply
    /// missing: a later request is answered `no-rematch`.
    pub fn game_ended(&mut self, cx: &Cx, done: Finished) {
        let Finished {
            game,
            white,
            black,
            initial_cs,
            increment_cs,
            rated,
        } = done;
        let (Some(tc), Some(gid)) = (
            time_control(initial_cs, increment_cs),
            GameId::new(game).map(GameId::encode),
        ) else {
            return;
        };
        if white == black || self.rematches.contains_key(&game) {
            return;
        }
        for user in [white, black] {
            if let Some(old) = self.rematch_by_user.get(&user).copied() {
                self.drop_slot(old);
            }
        }
        if self.rematches.len() >= self.cfg.max_rematches {
            self.stats.rematch_lost_total.fetch_add(1, Relaxed);
            self.publish();
            return;
        }
        self.rematches.insert(
            game,
            Slot {
                gid,
                users: [white, black],
                tc,
                rated,
                opened_ms: cx.now_ms,
                offer: None,
                declined: [false; 2],
            },
        );
        self.rematch_by_user.insert(white, game);
        self.rematch_by_user.insert(black, game);
        self.publish();
    }

    fn drop_slot(&mut self, game: u64) -> Option<Slot> {
        let slot = self.rematches.remove(&game)?;
        for user in slot.users {
            if self.rematch_by_user.get(&user) == Some(&game) {
                self.rematch_by_user.remove(&user);
            }
        }
        Some(slot)
    }

    /// The slot of `game` if it is open (inside its window) and `user` played it.
    fn open_slot(&self, cx: &Cx, game: u64, user: u64) -> Result<(&Slot, usize), ErrCode> {
        self.rematches
            .get(&game)
            .filter(|s| cx.now_ms < s.opened_ms.saturating_add(self.cfg.rematch_window_ms))
            .and_then(|s| s.seat(user).map(|seat| (s, seat)))
            .ok_or(ErrCode::NoRematch)
    }

    fn offer_alive(&self, cx: &Cx, offer: &Offer) -> bool {
        cx.now_ms < offer.at_ms.saturating_add(self.cfg.rematch_ttl_ms)
    }

    /// What `user` would accept: the opponent's live offer. `NoOffer` when there is none (or
    /// the only offer is the user's own).
    fn rematch_peek(&self, cx: &Cx, user: u64, game: u64) -> Result<Peek, ErrCode> {
        let (slot, _) = self.open_slot(cx, game, user)?;
        if slot.users.iter().any(|&u| self.live.contains(u)) {
            return Err(ErrCode::AlreadyPlaying);
        }
        let offer = slot
            .offer
            .as_ref()
            .filter(|o| o.user != user && self.offer_alive(cx, o))
            .ok_or(ErrCode::NoOffer)?;
        Ok(Peek {
            creator: offer.user,
            creator_hint: offer.hint,
            perf: slot.tc.perf(),
        })
    }

    /// `rematch-offer`. `Ok(None)`: the offer is stored and both players were told. `Ok(Some)`:
    /// the opponent had offered already, so this accepts; the task reads the two ratings and
    /// calls [`Lobby::rematch_accept`]. Spends the rate.
    pub fn rematch_offer(
        &mut self,
        cx: &Cx,
        who: &Who,
        game: u64,
        out: &mut Vec<Out>,
    ) -> Result<Option<Peek>, ErrCode> {
        self.gate_common(cx, who.user)?;
        match self.rematch_peek(cx, who.user, game) {
            Ok(peek) => return Ok(Some(peek)),
            Err(ErrCode::NoOffer) => {}
            Err(code) => return Err(self.refuse(code)),
        }
        let ttl = self.cfg.rematch_ttl_ms;
        let Some(slot) = self.rematches.get_mut(&game) else {
            return Err(self.refuse(ErrCode::NoRematch));
        };
        let Some(seat) = slot.seat(who.user) else {
            return Err(self.refuse(ErrCode::NoRematch));
        };
        let own_alive = slot
            .offer
            .as_ref()
            .is_some_and(|o| o.user == who.user && cx.now_ms < o.at_ms.saturating_add(ttl));
        if !own_alive && slot.declined[seat] {
            return Err(self.refuse(ErrCode::Cooldown));
        }
        if !own_alive {
            slot.offer = Some(Offer {
                user: who.user,
                name: Arc::clone(&who.name),
                hint: who.hint,
                at_ms: cx.now_ms,
            });
        }
        let at_ms = slot.offer.as_ref().map_or(cx.now_ms, |o| o.at_ms);
        let window_end = slot.opened_ms.saturating_add(self.cfg.rematch_window_ms);
        let left = ttl
            .saturating_sub(cx.now_ms.saturating_sub(at_ms))
            .min(window_end.saturating_sub(cx.now_ms));
        let exp = cx.unix_ms.saturating_add(left);
        let bytes = frame(|buf| {
            wire::write_rematch(buf, &slot.gid, color(seat), true, Some(exp), None);
        });
        tell_both(slot, &bytes, out);
        self.publish();
        Ok(None)
    }

    /// `rematch-accept`, first step: checks the slot and the opponent's offer and spends the
    /// rate; the task reads the two ratings for [`Lobby::rematch_accept`].
    pub fn gate_rematch_accept(&mut self, cx: &Cx, who: &Who, game: u64) -> Result<Peek, ErrCode> {
        self.gate_common(cx, who.user)?;
        self.rematch_peek(cx, who.user, game)
            .map_err(|code| self.refuse(code))
    }

    /// Accepts once: the slot is gone whether or not the game could be created, so a second
    /// accept (another socket, a double click) is `no-rematch`. Colours are swapped; the time
    /// control and the rated flag are those of the finished game.
    pub fn rematch_accept(
        &mut self,
        cx: &Cx,
        who: &Who,
        game: u64,
        offerer: Rated,
        acceptor: Rated,
        out: &mut Vec<Out>,
    ) {
        if let Err(code) = self.rematch_peek(cx, who.user, game) {
            self.refuse(code);
            out.push(Self::refusal(who, code));
            return;
        }
        let Some(slot) = self.drop_slot(game) else {
            return;
        };
        let Some(offer) = slot.offer else {
            return;
        };
        let offerer_party = Party {
            user: offer.user,
            name: offer.name,
            rating: offerer.rating,
        };
        let acceptor_party = Party {
            user: who.user,
            name: Arc::clone(&who.name),
            rating: acceptor.rating,
        };
        // The old black player takes white.
        let (white, black) = if offer.user == slot.users[1] {
            (offerer_party, acceptor_party)
        } else {
            (acceptor_party, offerer_party)
        };
        let source = self.fresh_id();
        if self.make_game(
            cx,
            slot.tc,
            slot.rated,
            white,
            black,
            source,
            FLAG_REMATCH,
            out,
        ) {
            self.stats.rematch_games_total.fetch_add(1, Relaxed);
        } else {
            let code = if slot.users.iter().any(|&u| self.live.contains(u)) {
                ErrCode::AlreadyPlaying
            } else {
                ErrCode::Busy
            };
            self.refuse(code);
            out.push(Self::refusal(who, code));
        }
        self.publish();
    }

    /// `rematch-decline`: the opponent's offer is declined (its maker may not offer this game
    /// again), or the user's own offer is withdrawn. Free: it spends no rate and is answered
    /// even while shedding.
    pub fn rematch_decline(
        &mut self,
        cx: &Cx,
        who: &Who,
        game: u64,
        out: &mut Vec<Out>,
    ) -> Result<(), ErrCode> {
        let offerer = self
            .open_slot(cx, game, who.user)
            .and_then(|(slot, _)| {
                slot.offer
                    .as_ref()
                    .filter(|o| self.offer_alive(cx, o))
                    .map(|o| o.user)
                    .ok_or(ErrCode::NoOffer)
            })
            .map_err(|code| self.refuse(code))?;
        let Some(slot) = self.rematches.get_mut(&game) else {
            return Err(self.refuse(ErrCode::NoRematch));
        };
        slot.offer = None;
        let withdrawn = offerer == who.user;
        if !withdrawn && let Some(seat) = slot.seat(offerer) {
            slot.declined[seat] = true;
        }
        offer_over(
            slot,
            offerer,
            if withdrawn { "cancel" } else { "decline" },
            out,
        );
        self.publish();
        Ok(())
    }

    /// `user` starts or waits for another game (a game was made, a seek or a challenge
    /// succeeded): an open offer of their slot is over.
    pub(super) fn cancel_rematch_offers(&mut self, user: u64, out: &mut Vec<Out>) {
        let Some(slot) = self
            .rematch_by_user
            .get(&user)
            .and_then(|game| self.rematches.get_mut(game))
        else {
            return;
        };
        if let Some(offer) = slot.offer.take() {
            offer_over(slot, offer.user, "playing", out);
        }
    }

    /// Expired offers and slots (told `expired` when an offer was open).
    pub(super) fn sweep_rematches(&mut self, cx: &Cx, out: &mut Vec<Out>) {
        let (window, ttl) = (self.cfg.rematch_window_ms, self.cfg.rematch_ttl_ms);
        let mut dead = Vec::new();
        for (game, slot) in &mut self.rematches {
            let slot_over = cx.now_ms >= slot.opened_ms.saturating_add(window);
            if slot_over {
                dead.push(*game);
            }
            let offer_over_now = slot
                .offer
                .as_ref()
                .is_some_and(|o| slot_over || cx.now_ms >= o.at_ms.saturating_add(ttl));
            if offer_over_now && let Some(offer) = slot.offer.take() {
                offer_over(slot, offer.user, "expired", out);
            }
        }
        for game in dead {
            self.drop_slot(game);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use arena_core::ids::GameIdGen;
    use arena_core::pairing::ColorPref;

    use super::super::{ConnRef, Origin, Req};
    use super::*;
    use crate::config::LobbySection;
    use crate::lobby::{LiveSet, LobbyStats};

    const SEC: u64 = 1_000;
    /// A finished game: 7 (white) against 8 (black), 3 + 2, rated.
    const GAME: u64 = 500;

    fn fixture(tweak: impl FnOnce(&mut LobbySection)) -> (Lobby, Arc<LiveSet>) {
        let mut cfg = LobbySection::default();
        tweak(&mut cfg);
        let live = Arc::new(LiveSet::default());
        let ids = Arc::new(Mutex::new(GameIdGen::new(7)));
        let lobby = Lobby::new(cfg, Arc::clone(&live), ids, Arc::new(LobbyStats::default()));
        (lobby, live)
    }

    fn cx(now_ms: u64) -> Cx {
        Cx {
            now_ms,
            unix_ms: 1_800_000_000_000 + now_ms,
            shedding: false,
        }
    }

    fn who(user: u64) -> Who {
        Who {
            conn: ConnRef {
                idx: user as u32,
                generation: 1,
            },
            user,
            name: format!("u{user}").into(),
            hint: 1500,
            origin: Origin::default(),
        }
    }

    fn rated() -> Rated {
        Rated {
            rating: 1500,
            provisional: false,
        }
    }

    fn finished(game: u64, white: u64, black: u64) -> Finished {
        Finished {
            game,
            white,
            black,
            initial_cs: 18_000,
            increment_cs: 200,
            rated: true,
        }
    }

    /// The game 500 between 7 and 8 was played and its `End` is durable at `now`.
    fn ended(now: u64) -> (Lobby, Arc<LiveSet>) {
        let (mut l, live) = fixture(|_| {});
        l.game_ended(&cx(now), finished(GAME, 7, 8));
        (l, live)
    }

    fn frames(out: &[Out], user: u64) -> Vec<serde_json::Value> {
        out.iter()
            .filter_map(|o| match o {
                Out::Frame { to, bytes } if *to == To::User(user) => {
                    serde_json::from_slice(bytes).ok()
                }
                _ => None,
            })
            .collect()
    }

    fn created(out: &[Out]) -> Vec<&super::super::NewGame> {
        out.iter()
            .filter_map(|o| match o {
                Out::Create(g) => Some(&**g),
                Out::Frame { .. } => None,
            })
            .collect()
    }

    /// `user` offers; returns the frames out and what the call answered.
    fn offer(l: &mut Lobby, now: u64, user: u64) -> (Result<Option<Peek>, ErrCode>, Vec<Out>) {
        let mut out = Vec::new();
        let r = l.rematch_offer(&cx(now), &who(user), GAME, &mut out);
        (r, out)
    }

    fn accept(l: &mut Lobby, now: u64, user: u64) -> Result<Vec<Out>, ErrCode> {
        let peek = l.gate_rematch_accept(&cx(now), &who(user), GAME)?;
        assert_eq!(peek.perf, TimeControl::new(180, 2).unwrap().perf());
        let mut out = Vec::new();
        l.rematch_accept(&cx(now), &who(user), GAME, rated(), rated(), &mut out);
        Ok(out)
    }

    #[test]
    fn an_offer_is_told_to_both_and_an_accept_swaps_the_colours() {
        let (mut l, _) = ended(0);
        assert_eq!(l.rematch_count(), 1);
        let (r, out) = offer(&mut l, SEC, 7);
        assert!(matches!(r, Ok(None)));
        for user in [7, 8] {
            let f = frames(&out, user);
            assert_eq!(f.len(), 1);
            assert_eq!(f[0]["t"], "rematch");
            assert_eq!(f[0]["d"]["by"], "w", "the offerer was white");
            assert_eq!(f[0]["d"]["on"], true);
            assert_eq!(
                f[0]["d"]["g"].as_str().map(str::as_bytes),
                Some(&GameId::new(GAME).unwrap().encode()[..])
            );
            assert_eq!(f[0]["d"]["exp"], 1_800_000_000_000u64 + SEC + 60 * SEC);
        }
        let out = accept(&mut l, 5 * SEC, 8).unwrap();
        let games = created(&out);
        assert_eq!(games.len(), 1);
        let g = games[0];
        assert_eq!((g.white.user, g.black.user), (8, 7), "colours swapped");
        assert_eq!(
            (g.header.initial_cs, g.header.increment_cs, g.header.rated),
            (18_000, 200, true)
        );
        assert_eq!(g.header.flags, FLAG_REMATCH, "a rematch is marked as one");
        assert_eq!(g.white.name.as_ref(), "u8");
        assert_eq!(g.black.name.as_ref(), "u7");
        assert_eq!(l.rematch_count(), 0, "the slot is used up");
    }

    #[test]
    fn a_mutual_offer_accepts() {
        let (mut l, _) = ended(0);
        assert!(matches!(offer(&mut l, SEC, 8), (Ok(None), _)));
        let (r, _) = offer(&mut l, 2 * SEC, 7);
        let peek = r.unwrap().expect("the second offer accepts");
        assert_eq!((peek.creator, peek.creator_hint), (8, 1500));
        let mut out = Vec::new();
        l.rematch_accept(&cx(2 * SEC), &who(7), GAME, rated(), rated(), &mut out);
        let games = created(&out);
        assert_eq!(games.len(), 1);
        assert_eq!((games[0].white.user, games[0].black.user), (8, 7));
    }

    #[test]
    fn a_decline_ends_the_offer_and_blocks_a_second_one_of_the_same_player() {
        let (mut l, _) = ended(0);
        offer(&mut l, SEC, 7).0.unwrap();
        let mut out = Vec::new();
        l.rematch_decline(&cx(2 * SEC), &who(8), GAME, &mut out)
            .unwrap();
        for user in [7, 8] {
            let f = frames(&out, user);
            assert_eq!(
                (
                    f[0]["d"]["on"].clone(),
                    f[0]["d"]["why"].clone(),
                    f[0]["d"]["by"].clone()
                ),
                (false.into(), "decline".into(), "w".into())
            );
        }
        assert_eq!(accept(&mut l, 3 * SEC, 8).err(), Some(ErrCode::NoOffer));
        let (r, out) = offer(&mut l, 4 * SEC, 7);
        assert_eq!(r.err(), Some(ErrCode::Cooldown));
        assert!(out.is_empty());
        let mut counted = 0;
        l.stats.visit(|name, label, value| {
            if name == "arena_lobby_refused_total" && label == Some(("code", "cooldown")) {
                counted = value;
            }
        });
        assert_eq!(counted, 1, "refused_total{{code}} counts cooldown");
        // The opponent may still offer, and the decliner's offer is not blocked by a cooldown.
        assert!(matches!(offer(&mut l, 5 * SEC, 8), (Ok(None), _)));
        let (r, _) = offer(&mut l, 6 * SEC, 7);
        assert!(
            r.unwrap().is_some(),
            "an open offer of the opponent is accepted"
        );
    }

    #[test]
    fn the_advertised_expiry_never_outlives_the_slot_window() {
        let (mut l, _) = ended(0);
        let (r, out) = offer(&mut l, 100 * SEC, 7);
        assert!(matches!(r, Ok(None)));
        let exp = frames(&out, 8)[0]["d"]["exp"].as_u64().unwrap();
        assert_eq!(
            exp,
            1_800_000_000_000 + 100 * SEC + 20 * SEC,
            "20 s left, not 60"
        );
    }

    #[test]
    fn the_offerer_withdraws_with_a_decline_and_may_offer_again() {
        let (mut l, _) = ended(0);
        offer(&mut l, SEC, 7).0.unwrap();
        let mut out = Vec::new();
        l.rematch_decline(&cx(2 * SEC), &who(7), GAME, &mut out)
            .unwrap();
        assert_eq!(frames(&out, 8)[0]["d"]["why"], "cancel");
        assert!(matches!(offer(&mut l, 3 * SEC, 7), (Ok(None), _)));
        let mut out = Vec::new();
        assert_eq!(
            l.rematch_decline(&cx(3 * SEC), &who(9), GAME, &mut out),
            Err(ErrCode::NoRematch)
        );
    }

    #[test]
    fn an_offer_lives_60_seconds_and_a_slot_120() {
        let (mut l, _) = ended(0);
        offer(&mut l, 10 * SEC, 7).0.unwrap();
        // Refused at once after its time even before the sweep, and swept with a frame.
        assert_eq!(
            accept(&mut l, 70 * SEC, 8).err(),
            Some(ErrCode::NoOffer),
            "the offer ended at 70 s"
        );
        let mut out = Vec::new();
        l.wave(&cx(70 * SEC), &mut out);
        assert_eq!(frames(&out, 8)[0]["d"]["why"], "expired");
        assert_eq!(l.rematch_count(), 1, "the slot stays for its window");
        // A new offer works until the window closes.
        assert!(matches!(offer(&mut l, 100 * SEC, 8), (Ok(None), _)));
        let (r, _) = offer(&mut l, 120 * SEC, 8);
        assert_eq!(
            r.err(),
            Some(ErrCode::NoRematch),
            "the window closed at 120 s"
        );
        let mut out = Vec::new();
        l.wave(&cx(121 * SEC), &mut out);
        assert_eq!(frames(&out, 7)[0]["d"]["why"], "expired");
        assert_eq!(l.rematch_count(), 0);
    }

    #[test]
    fn a_seek_a_challenge_or_another_game_cancels_the_offer() {
        let req = Req {
            t: 300,
            i: 0,
            rated: false,
            col: ColorPref::Random,
        };
        for how in ["seek", "challenge", "game"] {
            let (mut l, _) = ended(0);
            offer(&mut l, SEC, 7).0.unwrap();
            let mut out = Vec::new();
            let c = cx(2 * SEC);
            match how {
                // Either player's action counts: the opponent seeks.
                "seek" => {
                    let g = l.gate_seek(&c, &who(8), req).unwrap();
                    l.add_seek(&c, &who(8), g, rated(), &mut out);
                }
                "challenge" => {
                    let g = l.gate_challenge(&c, &who(7), req).unwrap();
                    l.create_challenge(&c, &who(7), None, g, &mut out);
                }
                _ => {
                    let party = |user: u64| Party {
                        user,
                        name: format!("u{user}").into(),
                        rating: 1500,
                    };
                    assert!(l.make_game(
                        &c,
                        TimeControl::new(60, 0).unwrap(),
                        false,
                        party(8),
                        party(9),
                        1,
                        0,
                        &mut out
                    ));
                }
            }
            for user in [7, 8] {
                let f = frames(&out, user);
                assert_eq!(f.len(), 1, "{how}: {out:?}");
                assert_eq!(
                    (f[0]["d"]["on"].clone(), f[0]["d"]["why"].clone()),
                    (false.into(), "playing".into()),
                    "{how}"
                );
            }
            assert_eq!(
                accept(&mut l, 3 * SEC, 8).err(),
                Some(if how == "game" {
                    ErrCode::AlreadyPlaying
                } else {
                    ErrCode::NoOffer
                }),
                "{how}"
            );
        }
    }

    #[test]
    fn two_accepts_make_exactly_one_game() {
        let (mut l, live) = ended(0);
        offer(&mut l, SEC, 7).0.unwrap();
        let first = accept(&mut l, 2 * SEC, 8).unwrap();
        let id = created(&first)[0].header.game_id;
        assert!(live.contains(7) && live.contains(8));
        // A second socket of the same user, or the offerer, finds the slot gone.
        assert_eq!(accept(&mut l, 2 * SEC, 8).err(), Some(ErrCode::NoRematch));
        let (r, _) = offer(&mut l, 2 * SEC, 7);
        assert_eq!(r.err(), Some(ErrCode::NoRematch));
        assert_eq!(live.game_of(7), Some(id));
    }

    #[test]
    fn a_player_in_a_game_cannot_offer_or_accept() {
        let (mut l, live) = ended(0);
        offer(&mut l, SEC, 7).0.unwrap();
        assert!(live.try_begin(900, 8, 9));
        assert_eq!(
            accept(&mut l, 2 * SEC, 8).err(),
            Some(ErrCode::AlreadyPlaying)
        );
        assert_eq!(
            offer(&mut l, 2 * SEC, 7).0.err(),
            Some(ErrCode::AlreadyPlaying)
        );
        live.end(900);
        assert!(accept(&mut l, 3 * SEC, 8).is_ok());
    }

    #[test]
    fn offers_and_accepts_spend_the_rate_and_declines_are_free() {
        let (mut l, _) = fixture(|c| c.rate_per_min = 3);
        l.game_ended(&cx(0), finished(GAME, 7, 8));
        for at in 1..=3 {
            let (r, _) = offer(&mut l, at * SEC, 7);
            assert!(r.is_ok());
        }
        assert_eq!(
            offer(&mut l, 4 * SEC, 7).0.err(),
            Some(ErrCode::RateLimited)
        );
        let mut out = Vec::new();
        assert!(
            l.rematch_decline(&cx(5 * SEC), &who(7), GAME, &mut out)
                .is_ok()
        );
        assert_eq!(
            l.gate_rematch_accept(&cx(6 * SEC), &who(7), GAME).err(),
            Some(ErrCode::RateLimited)
        );
        assert!(
            l.rematch_decline(&cx(7 * SEC), &who(8), GAME, &mut out)
                .is_err()
        );
        // Shedding refuses offers and accepts, not declines.
        let (mut l, _) = ended(0);
        let shed = Cx {
            shedding: true,
            ..cx(SEC)
        };
        assert_eq!(
            l.rematch_offer(&shed, &who(7), GAME, &mut Vec::new()).err(),
            Some(ErrCode::Busy)
        );
    }

    #[test]
    fn no_slot_before_the_end_is_durable_and_only_for_the_two_players() {
        let (mut l, _) = fixture(|_| {});
        assert_eq!(offer(&mut l, 0, 7).0.err(), Some(ErrCode::NoRematch));
        assert_eq!(accept(&mut l, 0, 8).err(), Some(ErrCode::NoRematch));
        l.game_ended(&cx(SEC), finished(GAME, 7, 8));
        assert_eq!(offer(&mut l, 2 * SEC, 9).0.err(), Some(ErrCode::NoRematch));
        assert!(offer(&mut l, 2 * SEC, 7).0.is_ok());
        // A game with a time control the lobby cannot make opens nothing.
        l.game_ended(
            &cx(SEC),
            Finished {
                initial_cs: 150,
                ..finished(GAME + 1, 1, 2)
            },
        );
        l.game_ended(
            &cx(SEC),
            Finished {
                initial_cs: 100,
                ..finished(GAME + 2, 3, 4)
            },
        );
        assert_eq!(l.rematch_count(), 1);
    }

    #[test]
    fn the_slot_cap_holds_and_a_user_keeps_only_the_latest_slot() {
        let (mut l, _) = fixture(|c| c.max_rematches = 2);
        l.game_ended(&cx(0), finished(1, 1, 2));
        l.game_ended(&cx(0), finished(2, 3, 4));
        l.game_ended(&cx(0), finished(3, 5, 6));
        assert_eq!(l.rematch_count(), 2);
        assert_eq!(l.stats.rematch_lost_total.load(Relaxed), 1);
        // User 1 plays again: the old slot is replaced, so the cap is not hit.
        l.game_ended(&cx(SEC), finished(4, 1, 7));
        assert_eq!(l.rematch_count(), 2);
        let mut out = Vec::new();
        assert_eq!(
            l.rematch_offer(&cx(2 * SEC), &who(2), 1, &mut out).err(),
            Some(ErrCode::NoRematch),
            "the opponent's slot of the replaced game is gone too"
        );
        assert!(l.rematch_offer(&cx(2 * SEC), &who(7), 4, &mut out).is_ok());
    }
}
