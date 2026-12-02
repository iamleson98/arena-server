//! Routing across several shard cores: `shard_of` decides the owner, and a handle only works on
//! the shard that issued it, even when another shard has a game in the same slot.

use arena_core::codec::CreateRec;
use arena_server::shard::{
    ConnRef, CreateGame, GameHandle, Input, MoveIn, MoveSpec, Notice, PlayerInit, ShardConfig,
    ShardCore, UciBuf, shard_of,
};
use serde_json::Value;

const SHARDS: u32 = 4;
const WC: ConnRef = ConnRef {
    idx: 1,
    generation: 1,
};
const BC: ConnRef = ConnRef {
    idx: 2,
    generation: 1,
};

fn create(id: u64) -> Input {
    let player = |name: &str, conn| PlayerInit {
        name: name.into(),
        rating: 1500,
        conn: Some(conn),
    };
    Input::CreateGame(Box::new(CreateGame {
        header: CreateRec {
            game_id: id,
            white: 1,
            black: 2,
            initial_cs: 18_000,
            increment_cs: 0,
            rated: true,
            perf: 1,
            start_ms: 0,
            flags: 0,
            source_id: 0,
        },
        white: player("w", WC),
        black: player("b", BC),
    }))
}

fn mv(conn: ConnRef, game: GameHandle, uci: &str) -> Input {
    Input::Move(MoveIn {
        conn,
        game,
        mv: MoveSpec::Uci(UciBuf::new(uci).unwrap()),
        recv_cs: 10,
        lag_claim_cs: None,
        server_rtt_cs: None,
        expected_v: None,
    })
}

fn first_error(fx: &arena_server::shard::Effects) -> Option<String> {
    let frame = fx.frames.first()?;
    let v: Value = serde_json::from_slice(&frame.bytes).ok()?;
    (v["t"] == "err").then(|| v["d"]["c"].as_str().unwrap().to_owned())
}

#[test]
fn games_live_on_their_shard_and_handles_do_not_cross() {
    let mut cores: Vec<ShardCore> = (0..SHARDS)
        .map(|i| {
            ShardCore::new(ShardConfig {
                shard: u16::try_from(i).unwrap(),
                ..ShardConfig::default()
            })
        })
        .collect();
    let ids: Vec<u64> = (0..64).map(|i| 5_000 + i * 7919).collect();
    let mut handles: Vec<(u64, GameHandle)> = Vec::new();
    for &id in &ids {
        let owner = shard_of(id, SHARDS) as usize;
        let fx = cores[owner].step(0, create(id));
        let handle = fx
            .notices
            .iter()
            .find_map(|n| match n {
                Notice::Created { handle, .. } => Some(*handle),
                _ => None,
            })
            .unwrap();
        assert_eq!(usize::from(handle.shard), owner);
        handles.push((id, handle));
    }
    let total: usize = cores.iter().map(ShardCore::games_in_memory).sum();
    assert_eq!(total, ids.len());
    assert!(
        cores.iter().all(|c| c.games_in_memory() >= 5),
        "a shard got almost nothing"
    );

    for &(id, handle) in &handles {
        let owner = usize::from(handle.shard);
        for (i, core) in cores.iter().enumerate() {
            assert_eq!(
                core.handle_of(id).is_some(),
                i == owner,
                "game {id} on shard {i}"
            );
        }
        // Every shard has a game in slot 0, so the foreign handle names a live slot there.
        let other = (owner + 1) % cores.len();
        let before = cores[other].games_in_memory();
        let fx = cores[other].step(5, mv(WC, handle, "e2e4"));
        assert_eq!(first_error(&fx).as_deref(), Some("gone"));
        assert!(fx.journal.is_empty());
        assert_eq!(cores[other].games_in_memory(), before);
        // On the owner it works.
        let fx = cores[owner].step(5, mv(WC, handle, "e2e4"));
        assert_eq!(fx.journal.len(), 1);
    }
}
